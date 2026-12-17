import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { ALLOWED_HOSTS, checkTarget, dkUrl, MAX_BYTES } from '../proxy/src/index';
import { fetchWithProxyFallback, openTiff, parseProxyUrl, resetProxyState, viaProxy } from '../src/core/proxy';
import { EU_SERVICES, euServicesAt } from '../src/core/euLidar';
import { glo30Name } from '../src/core/sources';
import { DATA_APIS, proxyOrigin } from '../vite.config';

const SITE = 'https://virupakshshinde-blip.github.io';
const P = 'https://terragrade-proxy.example.workers.dev';

describe('proxy address setting', () => {
  it('accepts only a plain https origin', () => {
    expect(parseProxyUrl(`${P}/`)).toBe(P);
    expect(parseProxyUrl('http://x.dev')).toBe('');
    expect(parseProxyUrl('https://a.dev/path')).toBe('');
    expect(parseProxyUrl('https://u:p@a.dev')).toBe('');
    expect(parseProxyUrl(undefined)).toBe('');
    expect(proxyOrigin(` ${P} `)).toBe(P);
    expect(proxyOrigin('javascript:alert(1)')).toBe('');
  });
});

describe('site side: direct first, proxy as fallback', () => {
  afterEach(() => resetProxyState());
  const ok = (body = 'x') => new Response(body, { status: 200 });

  it('never touches the proxy when the direct request works', async () => {
    const calls: string[] = [];
    await fetchWithProxyFallback('https://service.pdok.nl/a', async (u) => { calls.push(u); return ok(); }, P);
    expect(calls).toEqual(['https://service.pdok.nl/a']);
  });
  it('retries a CORS refusal through the proxy, then goes there first for that host', async () => {
    const calls: string[] = [];
    const f = async (u: string) => { calls.push(u); if (u.startsWith(P)) return ok(); throw new TypeError('Failed to fetch'); };
    await fetchWithProxyFallback('https://data.geopf.fr/a', f, P);
    await fetchWithProxyFallback('https://data.geopf.fr/b', f, P);
    expect(calls).toEqual(['https://data.geopf.fr/a', viaProxy('https://data.geopf.fr/a', P), viaProxy('https://data.geopf.fr/b', P)]);
  });
  it('passes HTTP errors and time-outs through unchanged', async () => {
    const calls: string[] = [];
    const r = await fetchWithProxyFallback('https://x.test/a', async (u) => { calls.push(u); return new Response('', { status: 404 }); }, P);
    expect(r.status).toBe(404);
    await expect(fetchWithProxyFallback('https://x.test/b', async () => { throw new Error('no answer in 20 s'); }, P)).rejects.toThrow(/no answer/);
    expect(calls).toHaveLength(1);
  });
  it('without a proxy behaves exactly like fetch', async () => {
    await expect(fetchWithProxyFallback('https://x.test/a', async () => { throw new TypeError('Failed to fetch'); }, '')).rejects.toThrow(TypeError);
  });
  it('throws the original error when the proxy is down too, and rests it', async () => {
    const calls: string[] = [];
    const f = async (u: string) => { calls.push(u); throw new TypeError(u.startsWith(P) ? 'proxy down' : 'Failed to fetch'); };
    await expect(fetchWithProxyFallback('https://x.test/a', f, P)).rejects.toThrow('Failed to fetch');
    await expect(fetchWithProxyFallback('https://x.test/b', f, P)).rejects.toThrow('Failed to fetch');
    expect(calls.filter((u) => u.startsWith(P))).toHaveLength(1); // second call skipped the resting proxy
  });
  it('opens a GeoTIFF through the proxy when the direct read fails', async () => {
    const t = await openTiff('https://copernicus-dem-30m.s3.amazonaws.com/a.tif', async (u) => { if (!u.startsWith(P)) throw new Error('CORS'); return u; }, P);
    expect(t).toBe(viaProxy('https://copernicus-dem-30m.s3.amazonaws.com/a.tif', P));
  });
});

describe('services that need the proxy', () => {
  it('offers England and Denmark only with a proxy', () => {
    expect(euServicesAt(9.5, 56.2, false).map((s) => s.id)).not.toContain('dk-dhm');
    expect(euServicesAt(9.5, 56.2, true).map((s) => s.id)).toContain('dk-dhm');
    expect(euServicesAt(-1.5, 52.5, false).map((s) => s.id)).not.toContain('uk-ea');
    expect(euServicesAt(-1.5, 52.5, true).map((s) => s.id)).toContain('uk-ea');
  });
  it('sends England through the proxy', () => {
    const uk = EU_SERVICES.find((s) => s.id === 'uk-ea')!;
    expect(uk.url!(430000, 290000, 430300, 290300, 300, 300)).toMatch(/\/fetch\?url=https%3A%2F%2Fenvironment\.data\.gov\.uk/);
  });
  it('names Copernicus GLO-30 tiles', () => {
    expect(glo30Name(30.9, 75.8)).toBe('Copernicus_DSM_COG_10_N30_00_E075_00_DEM');
    expect(glo30Name(-33.2, -70.6)).toBe('Copernicus_DSM_COG_10_S34_00_W071_00_DEM');
  });
});

describe('worker', () => {
  afterEach(() => vi.unstubAllGlobals());
  const env = {};
  const call = (path: string, init: RequestInit & { origin?: string | null } = {}) => {
    const h = new Headers(init.headers);
    if (init.origin !== null) h.set('Origin', init.origin ?? SITE);
    return worker.fetch(new Request(`https://proxy.test${path}`, { method: init.method, headers: h }), env);
  };

  it('allows every terrain host the site reads', () => {
    const skip = ['nominatim.openstreetmap.org', 'rest.isric.org'];
    for (const o of DATA_APIS) { const h = new URL(o).hostname; if (!skip.includes(h)) expect(ALLOWED_HOSTS.has(h), h).toBe(true); }
  });
  it('refuses other hosts, http, credentials and odd ports', () => {
    expect(checkTarget('https://evil.example/x')).toMatch(/host not allowed/);
    expect(checkTarget('http://service.pdok.nl/x')).toBe('only https');
    expect(checkTarget('https://a:b@service.pdok.nl/x')).toBe('bad url');
    expect(checkTarget('https://service.pdok.nl:8443/x')).toBe('bad url');
    expect(checkTarget(null)).toBe('missing url');
  });
  it('refuses requests from other sites or without an origin', async () => {
    expect((await call('/fetch?url=https://service.pdok.nl/x', { origin: 'https://other.site' })).status).toBe(403);
    expect((await call('/fetch?url=https://service.pdok.nl/x', { origin: null })).status).toBe(403);
    expect((await call('/fetch?url=https://evil.example/x')).status).toBe(403);
  });
  it('passes a GET through with Range and adds CORS headers', async () => {
    const seen: { url: string; headers: Headers }[] = [];
    vi.stubGlobal('fetch', async (u: string, init: RequestInit) => {
      seen.push({ url: u, headers: new Headers(init.headers) });
      return new Response('abc', { status: 206, headers: { 'Content-Range': 'bytes 0-2/100', 'Content-Type': 'image/tiff', 'Set-Cookie': 'x=1' } });
    });
    const r = await call('/fetch?url=' + encodeURIComponent('https://copernicus-dem-30m.s3.amazonaws.com/a.tif'), { headers: { Range: 'bytes=0-2', Cookie: 'secret=1' } });
    expect(r.status).toBe(206);
    expect(await r.text()).toBe('abc');
    expect(r.headers.get('Access-Control-Allow-Origin')).toBe(SITE);
    expect(r.headers.get('Content-Range')).toBe('bytes 0-2/100');
    expect(r.headers.get('Set-Cookie')).toBeNull();
    expect(seen[0].headers.get('Range')).toBe('bytes=0-2');
    expect(seen[0].headers.get('Cookie')).toBeNull();
  });
  it('refuses redirects off the list and answers that are too big', async () => {
    vi.stubGlobal('fetch', async () => new Response(null, { status: 302, headers: { Location: 'https://evil.example/x' } }));
    expect((await call('/fetch?url=https://service.pdok.nl/x')).status).toBe(502);
    vi.stubGlobal('fetch', async () => new Response('x', { headers: { 'Content-Length': String(MAX_BYTES + 1) } }));
    expect((await call('/fetch?url=https://service.pdok.nl/x')).status).toBe(413);
  });
  it('answers preflight and health', async () => {
    const pre = await call('/fetch', { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('Access-Control-Allow-Headers')).toBe('Range');
    const h = await call('/health', { origin: null });
    expect(await h.json()).toEqual({ ok: true, denmark: false });
  });
  it('builds the Denmark request with the secret token, inside Denmark only', async () => {
    const e = { DATAFORSYNINGEN_TOKEN: 'tok' };
    const u = dkUrl(new URLSearchParams('bbox=575000,6220000,576000,6221000&w=1000&h=1000'), e)!;
    expect(u).toContain('token=tok');
    expect(u).toContain('COVERAGE=dhm_terraen');
    expect(dkUrl(new URLSearchParams('bbox=100000,6220000,101000,6221000&w=10&h=10'), e)).toBeNull();
    expect(dkUrl(new URLSearchParams('bbox=575000,6220000,585000,6230000&w=10&h=10'), e)).toBeNull(); // 100 km²
    expect((await worker.fetch(new Request('https://proxy.test/dk?bbox=1,2,3,4&w=2&h=2', { headers: { Origin: SITE } }), {})).status).toBe(503);
  });
});

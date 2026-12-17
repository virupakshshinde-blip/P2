// TerraGrade terrain proxy: a small Cloudflare Worker.
//
// The TerraGrade site is static (GitHub Pages), so it can only read terrain services that let a browser in
// directly. This Worker sits in between for the ones that don't:
//   GET /health                       is the proxy up, and which keyed services are configured
//   GET /fetch?url=<terrain URL>      passes a GET through to one of the terrain hosts listed below (Range kept,
//                                     so cloud-optimised GeoTIFFs still read in small pieces) and adds CORS headers
//   GET /dk?bbox=x0,y0,x1,y1&w=&h=    Danish DHM/Terræn lidar from Dataforsyningen; the token is a Worker secret
//
// It is not an open proxy: only https URLs on the listed hosts, only GET/HEAD, only for the allowed site origins,
// and nothing is ever sent upstream except the request URL (no cookies, no headers from the browser but Range).
// Keys are Worker secrets (wrangler secret put ...), never in the repository or in the site.

export interface Env {
  /** Comma-separated site origins allowed to use the proxy. */
  ALLOWED_ORIGINS?: string;
  /** Dataforsyningen token (free account at dataforsyningen.dk). Secret. */
  DATAFORSYNINGEN_TOKEN?: string;
  /** Coverage name on Dataforsyningen's DHM WCS (default dhm_terraen). */
  DK_COVERAGE?: string;
}

/** Terrain hosts the proxy will talk to. Anything else gets 403. */
export const ALLOWED_HOSTS = new Set([
  'elevation.nationalmap.gov', // USGS 3DEP lidar
  'index.nationalmap.gov', // USGS lidar dates
  'canelevation-dem.s3.ca-central-1.amazonaws.com', // NRCan HRDEM
  'service.pdok.nl', // Netherlands AHN
  'data.geopf.fr', // France IGN
  'www.wcs.nrw.de', // Germany NRW
  'servicios.idee.es', // Spain IGN
  'geo.api.vlaanderen.be', // Belgium Flanders
  'data.geo.admin.ch', // Switzerland swisstopo (STAC catalogue)
  'ags.cuzk.gov.cz', // Czechia
  'nz-elevation.s3.ap-southeast-2.amazonaws.com', // New Zealand LINZ
  'cyberjapandata.gsi.go.jp', // Japan GSI
  'services.ga.gov.au', // Australia GA
  'environment.data.gov.uk', // England Environment Agency lidar
  'copernicus-dem-30m.s3.amazonaws.com', // Copernicus GLO-30 (no CORS on the bucket)
  's3.amazonaws.com', // AWS terrain tiles
]);

export const DEFAULT_ORIGINS = ['https://virupakshshinde-blip.github.io', 'http://localhost:5173', 'http://localhost:4180'];

/** Largest answer passed on (bytes). Field-sized requests are far smaller; this stops the proxy being used to pull whole datasets. */
export const MAX_BYTES = 64 * 1024 * 1024;
const CACHE_SECONDS = 7 * 24 * 3600; // terrain changes once a year at most

const allowedOrigins = (env: Env) =>
  (env.ALLOWED_ORIGINS ? env.ALLOWED_ORIGINS.split(',') : DEFAULT_ORIGINS).map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);

function cors(origin: string | null, env: Env): Record<string, string> {
  const h: Record<string, string> = { Vary: 'Origin' };
  if (origin && allowedOrigins(env).includes(origin)) {
    h['Access-Control-Allow-Origin'] = origin;
    h['Access-Control-Allow-Methods'] = 'GET, HEAD, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Range';
    h['Access-Control-Expose-Headers'] = 'Content-Length, Content-Range, Content-Type, Accept-Ranges';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}

const text = (status: number, msg: string, headers: Record<string, string>) =>
  new Response(msg, { status, headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });

/** Checks a requested terrain URL: https, a listed host, no user:password, default port. Returns the URL or an error. */
export function checkTarget(raw: string | null): URL | string {
  if (!raw) return 'missing url';
  let u: URL;
  try { u = new URL(raw); } catch { return 'bad url'; }
  if (u.protocol !== 'https:') return 'only https';
  if (u.username || u.password || u.port) return 'bad url';
  if (!ALLOWED_HOSTS.has(u.hostname)) return `host not allowed: ${u.hostname}`;
  return u;
}

/** Dataforsyningen DHM WCS request for a box in ETRS89 / UTM 32N (EPSG:25832). */
export function dkUrl(q: URLSearchParams, env: Env): string | null {
  const bbox = (q.get('bbox') ?? '').split(',').map(Number);
  const w = Number(q.get('w')), h = Number(q.get('h'));
  if (bbox.length !== 4 || !bbox.every(Number.isFinite) || bbox[2] <= bbox[0] || bbox[3] <= bbox[1]) return null;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 2 || h < 2 || w > 4000 || h > 4000) return null;
  // Denmark in UTM 32N: keeps the proxy from being a way to pull the whole national model
  if (bbox[0] < 380_000 || bbox[2] > 920_000 || bbox[1] < 6_030_000 || bbox[3] > 6_420_000) return null;
  if ((bbox[2] - bbox[0]) * (bbox[3] - bbox[1]) > 25e6) return null; // 25 km²
  const p = new URLSearchParams({
    SERVICE: 'WCS', VERSION: '1.0.0', REQUEST: 'GetCoverage', COVERAGE: env.DK_COVERAGE || 'dhm_terraen',
    CRS: 'EPSG:25832', RESPONSE_CRS: 'EPSG:25832', BBOX: bbox.join(','), WIDTH: String(w), HEIGHT: String(h), FORMAT: 'GTiff',
    token: env.DATAFORSYNINGEN_TOKEN ?? '',
  });
  return `https://api.dataforsyningen.dk/dhm_wcs_DAF?${p}`;
}

async function pass(target: string, req: Request, headers: Record<string, string>): Promise<Response> {
  const up: Record<string, string> = { 'User-Agent': 'TerraGrade-terrain-proxy' };
  const range = req.headers.get('Range');
  if (range && /^bytes=[\d,\s-]+$/.test(range)) up.Range = range;
  const init: RequestInit & { cf?: unknown } = { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers: up, redirect: 'manual', cf: { cacheEverything: true, cacheTtl: CACHE_SECONDS } };
  let r = await fetch(target, init);
  // follow redirects only while they stay on allowed hosts
  for (let hops = 0; r.status >= 300 && r.status < 400 && hops < 3; hops++) {
    const next = checkTarget(new URL(r.headers.get('Location') ?? '', target).toString());
    if (typeof next === 'string') return text(502, `redirect refused (${next})`, headers);
    r = await fetch(next.toString(), init);
  }
  const len = Number(r.headers.get('Content-Length') ?? 0);
  if (len > MAX_BYTES) return text(413, 'answer too large', headers);
  const out = new Headers(headers);
  for (const k of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'Last-Modified', 'ETag']) {
    const v = r.headers.get(k);
    if (v) out.set(k, v);
  }
  out.set('Cache-Control', r.ok ? `public, max-age=${CACHE_SECONDS}` : 'no-store');
  return new Response(r.body, { status: r.status, headers: out });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const origin = req.headers.get('Origin');
    const headers = cors(origin, env);
    if (url.pathname === '/health') {
      return new Response(JSON.stringify({ ok: true, denmark: !!env.DATAFORSYNINGEN_TOKEN }), { headers: { ...headers, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    }
    // browsers always send Origin on these cross-site requests; anything else is not the TerraGrade site
    if (!origin || !allowedOrigins(env).includes(origin)) return text(403, 'origin not allowed', headers);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (req.method !== 'GET' && req.method !== 'HEAD') return text(405, 'GET only', headers);
    try {
      if (url.pathname === '/fetch') {
        const t = checkTarget(url.searchParams.get('url'));
        if (typeof t === 'string') return text(t.startsWith('host') ? 403 : 400, t, headers);
        return await pass(t.toString(), req, headers);
      }
      if (url.pathname === '/dk') {
        if (!env.DATAFORSYNINGEN_TOKEN) return text(503, 'Denmark is not set up on this proxy (no token)', headers);
        const t = dkUrl(url.searchParams, env);
        if (!t) return text(400, 'bad box', headers);
        return await pass(t, req, headers);
      }
      return text(404, 'not found', headers);
    } catch (e) {
      return text(502, `upstream failed: ${(e as Error).message}`, headers);
    }
  },
};

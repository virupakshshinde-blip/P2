// TerraGrade's own small terrain proxy (the Cloudflare Worker in proxy/). It is optional: the site is built with its
// address in VITE_TERRAIN_PROXY, and when that is empty or the proxy is down every request goes straight to the
// terrain service, exactly as before. The proxy is used
//  - as a second try, when a service refuses a direct browser request (no CORS) or the network call fails;
//  - for services that need a key (Denmark), kept on the proxy and never in this site;
//  - for data that is only reachable through it (Copernicus GLO-30, whose bucket has no CORS).

const clean = (s: string) => s.trim().replace(/\/+$/, '');
/** Only a plain https origin is accepted (no path, query or credentials), so a bad build setting can't point requests anywhere odd. */
export const parseProxyUrl = (raw: unknown) => {
  const s = typeof raw === 'string' ? clean(raw) : '';
  return /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(s) ? s : '';
};

export const PROXY_URL = parseProxyUrl(import.meta.env?.VITE_TERRAIN_PROXY);

/** Address of a terrain request sent through the proxy. */
export const viaProxy = (url: string, base = PROXY_URL) => `${base}/fetch?url=${encodeURIComponent(url)}`;

/** Hosts that refused a direct request this session: later requests to them go to the proxy first. */
const blockedHosts = new Set<string>();
/** When the proxy last failed to answer; it is left alone for a few minutes after that. */
let proxyDownAt = -Infinity;
const PROXY_REST_MS = 5 * 60_000;

export const proxyUsable = (base = PROXY_URL) => !!base && Date.now() - proxyDownAt > PROXY_REST_MS;
export const markProxyDown = () => { proxyDownAt = Date.now(); };
/** For tests. */
export const resetProxyState = () => { blockedHosts.clear(); proxyDownAt = -Infinity; };

const hostOf = (url: string) => { try { return new URL(url).host; } catch { return ''; } };
const isProxyUrl = (url: string, base: string) => !!base && url.startsWith(`${base}/`);

/**
 * fetch with the proxy as a fallback. A network-level failure (which is how a browser reports a CORS refusal) is
 * retried once through the proxy; HTTP errors are returned as they are. If the proxy fails too, the original error
 * is thrown, so callers see the same messages they did before the proxy existed.
 */
export async function fetchWithProxyFallback(url: string, doFetch: (u: string) => Promise<Response>, base = PROXY_URL): Promise<Response> {
  const host = hostOf(url);
  const canProxy = proxyUsable(base) && !!host && !isProxyUrl(url, base);
  if (canProxy && blockedHosts.has(host)) {
    try { return await doFetch(viaProxy(url, base)); } catch { markProxyDown(); }
  }
  try {
    return await doFetch(url);
  } catch (e) {
    if (!canProxy || !(e instanceof TypeError)) throw e; // a time-out is not a CORS refusal: don't hide it
    try {
      const r = await doFetch(viaProxy(url, base));
      blockedHosts.add(host);
      return r;
    } catch { markProxyDown(); throw e; }
  }
}

/** Open a cloud-optimised GeoTIFF directly, or through the proxy when the direct read fails. */
export async function openTiff<T>(url: string, open: (u: string) => Promise<T>, base = PROXY_URL): Promise<T> {
  const host = hostOf(url);
  const canProxy = proxyUsable(base) && !!host && !isProxyUrl(url, base);
  if (canProxy && blockedHosts.has(host)) {
    try { return await open(viaProxy(url, base)); } catch { /* try direct below */ }
  }
  try {
    return await open(url);
  } catch (e) {
    if (!canProxy) throw e;
    try { const t = await open(viaProxy(url, base)); blockedHosts.add(host); return t; } catch { throw e; }
  }
}

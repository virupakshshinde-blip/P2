// TerraGrade service worker: keeps the app itself and saved field imagery available with no signal.
// The build (vite.config.ts, offlineApp) fills in the version and the list of built files, and writes this out as sw.js.
/* eslint-disable no-restricted-globals */
const VERSION = __VERSION__;
const SHELL = `tg-shell-${VERSION}`;
const TILES = 'tg-tiles-v1'; // same name as TILE_CACHE in src/core/offline.ts
const PRECACHE = __PRECACHE__;
const TILE_HOSTS = ['server.arcgisonline.com', 'basemap.nationalmap.gov'];
const INDEX = new URL('./index.html', self.registration.scope).href;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(PRECACHE.map((p) => new URL(p, self.registration.scope).href))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('tg-shell-') && k !== SHELL).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

/** The network, but give up after `ms` so a weak signal in the field falls back to the saved copy quickly. */
function fetchSoon(req, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('slow network')), ms);
    fetch(req).then((r) => { clearTimeout(t); resolve(r); }, (err) => { clearTimeout(t); reject(err); });
  });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // map imagery: a tile saved for an offline field comes from the cache; anything else goes to the network as usual
  if (TILE_HOSTS.includes(url.hostname)) {
    e.respondWith(caches.open(TILES).then((c) => c.match(req.url, { ignoreVary: true })).then((hit) => hit || fetch(req)));
    return;
  }
  if (url.origin !== self.location.origin) return;

  // the page: fresh when the network answers within a few seconds, otherwise the saved copy
  if (req.mode === 'navigate') {
    e.respondWith(fetchSoon(req, 4000)
      .then((r) => { if (r.ok && (r.headers.get('Content-Type') || '').includes('text/html')) { const copy = r.clone(); caches.open(SHELL).then((c) => c.put(INDEX, copy)); } return r; })
      .catch(() => caches.match(INDEX, { ignoreVary: true }).then((hit) => hit || Response.error())));
    return;
  }

  // built files have content hashes in their names, so a saved copy is always the right one. ignoreVary: the page asks
  // for module scripts with an Origin header and the precache did not, and some servers answer with Vary: Origin.
  e.respondWith(caches.match(req, { ignoreVary: true }).then((hit) => hit || fetch(req).then((r) => {
    if (r.ok && r.type === 'basic') { const copy = r.clone(); caches.open(SHELL).then((c) => c.put(req, copy)); }
    return r;
  })));
});

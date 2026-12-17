// Fields saved for use with no signal: the elevation grid, the plan settings and the map imagery over the field.
// The grid and settings go in IndexedDB; imagery tiles go in a Cache Storage cache that the service worker answers from.
import type { Grid, Pt } from './grid';
import { validProject, type SavedProject } from './project';

/** Cache Storage name for saved imagery tiles. pwa/sw.js answers tile requests from it, so keep the two in step. */
export const TILE_CACHE = 'tg-tiles-v1';
/** Most imagery tiles saved for one field; past this the closest zoom levels are dropped. */
export const MAX_FIELD_TILES = 1500;
/** Largest elevation grid saved (cells), about 16 MB. */
export const MAX_OFFLINE_CELLS = 4_000_000;

export interface OfflineDataset {
  name: string;
  epsg: number;
  zone: number;
  source: string;
  lidar: unknown;
}

export interface OfflineField {
  name: string;
  savedAt: string;
  project: SavedProject;
  ds: OfflineDataset;
  grid: Grid;
  /** Outline and section lines in the grid's UTM zone, to the millimetre, so the field reopens on exactly the same cells. */
  boundary: Pt[];
  sections: Pt[][];
  tiles: string[];
  /** Highest imagery zoom saved. */
  maxZoom: number;
  bytes: number;
}

/** Slippy-map tile column and row holding a point. */
export function tileXY(lon: number, lat: number, z: number): [number, number] {
  const n = 2 ** z;
  const la = Math.max(-85.0511, Math.min(85.0511, lat)) * Math.PI / 180;
  const x = Math.floor((lon + 180) / 360 * n);
  const y = Math.floor((1 - Math.log(Math.tan(la) + 1 / Math.cos(la)) / Math.PI) / 2 * n);
  return [Math.max(0, Math.min(n - 1, x)), Math.max(0, Math.min(n - 1, y))];
}

/**
 * Tile URLs covering a lon/lat box from zoom `minZoom` up to `maxZoom`, filled into a `{z}/{y}/{x}` template.
 * When that is more than `maxTiles`, the top zoom levels are dropped (each one costs about 4x the one below it).
 */
export function tilesForBox(box: [number, number, number, number], template: string, minZoom: number, maxZoom: number, maxTiles = MAX_FIELD_TILES): { urls: string[]; maxZoom: number } {
  const [w, s, e, n] = box;
  const count = (z: number) => { const [x0, y0] = tileXY(w, n, z), [x1, y1] = tileXY(e, s, z); return (x1 - x0 + 1) * (y1 - y0 + 1); };
  let top = maxZoom, total = 0;
  for (; top >= minZoom; top--) {
    total = 0;
    for (let z = minZoom; z <= top; z++) total += count(z);
    if (total <= maxTiles) break;
  }
  if (top < minZoom) return { urls: [], maxZoom: minZoom - 1 };
  const urls: string[] = [];
  for (let z = minZoom; z <= top; z++) {
    const [x0, y0] = tileXY(w, n, z), [x1, y1] = tileXY(e, s, z);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) urls.push(template.replace('{z}', String(z)).replace('{y}', String(y)).replace('{x}', String(x)));
  }
  return { urls, maxZoom: top };
}

/** Lon/lat box round a ring, grown by `marginM` metres on each side. */
export function boxAround(ring: [number, number][], marginM: number): [number, number, number, number] {
  const lons = ring.map((p) => p[0]), lats = ring.map((p) => p[1]);
  const s = Math.min(...lats), n = Math.max(...lats);
  const dLat = marginM / 111_320, dLon = marginM / (111_320 * Math.max(0.05, Math.cos((s + n) / 2 * Math.PI / 180)));
  return [Math.min(...lons) - dLon, s - dLat, Math.max(...lons) + dLon, n + dLat];
}

const isPt = (p: unknown): p is Pt => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);

/** A stored offline field read back, or null if it is not one TerraGrade wrote (storage can be edited or corrupted). */
export function validOfflineField(x: unknown): OfflineField | null {
  const f = x as OfflineField;
  if (!f || typeof f !== 'object' || typeof f.name !== 'string' || !f.name) return null;
  const project = validProject(f.project);
  if (!project) return null;
  const g = f.grid;
  if (!g || !(g.z instanceof Float32Array) || ![g.w, g.h, g.cell, g.x0, g.yTop].every(Number.isFinite)) return null;
  if (g.w < 1 || g.h < 1 || g.cell <= 0 || g.w * g.h !== g.z.length || g.z.length > MAX_OFFLINE_CELLS) return null;
  const d = f.ds;
  if (!d || typeof d.name !== 'string' || !Number.isInteger(d.zone) || d.zone < 1 || d.zone > 60 || !Number.isInteger(d.epsg) || typeof d.source !== 'string') return null;
  if (!Array.isArray(f.boundary) || f.boundary.length < 3 || !f.boundary.every(isPt)) return null;
  if (!Array.isArray(f.sections) || !f.sections.every((l) => Array.isArray(l) && l.every(isPt))) return null;
  const tiles = Array.isArray(f.tiles) ? f.tiles.filter((t): t is string => typeof t === 'string' && t.startsWith('https://')) : [];
  return { ...f, project, tiles, maxZoom: Number.isFinite(f.maxZoom) ? f.maxZoom : 0, bytes: Number.isFinite(f.bytes) ? f.bytes : 0, savedAt: typeof f.savedAt === 'string' ? f.savedAt : '' };
}

// ---- IndexedDB ----

const DB = 'terragrade';
const STORE = 'offlineFields';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(STORE)) r.result.createObjectStore(STORE, { keyPath: 'name' }); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('this browser blocked offline storage'));
  });
}

async function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = run(t.objectStore(STORE));
      t.oncomplete = () => resolve(req.result);
      t.onerror = t.onabort = () => reject(t.error ?? new Error('offline storage failed'));
    });
  } finally { db.close(); }
}

export async function listOfflineFields(): Promise<OfflineField[]> {
  if (typeof indexedDB === 'undefined') return [];
  const all = await tx<unknown[]>('readonly', (s) => s.getAll());
  return all.map(validOfflineField).filter((f): f is OfflineField => f !== null).sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

export async function putOfflineField(f: OfflineField): Promise<void> {
  await tx('readwrite', (s) => s.put(f));
}

/** Remove a saved field and any of its imagery tiles that no other saved field uses. */
export async function deleteOfflineField(name: string): Promise<void> {
  const all = await listOfflineFields();
  const gone = all.find((f) => f.name === name);
  await tx('readwrite', (s) => s.delete(name));
  if (!gone || typeof caches === 'undefined') return;
  const keep = new Set(all.filter((f) => f.name !== name).flatMap((f) => f.tiles));
  const cache = await caches.open(TILE_CACHE);
  await Promise.all(gone.tiles.filter((u) => !keep.has(u)).map((u) => cache.delete(u)));
}

/**
 * Download imagery tiles into the tile cache, a few at a time, skipping ones already there.
 * Returns how many are now cached and the bytes downloaded.
 */
export async function cacheTiles(urls: string[], onProgress?: (done: number, total: number) => void, parallel = 6): Promise<{ ok: number; failed: number; bytes: number }> {
  const cache = await caches.open(TILE_CACHE);
  let next = 0, done = 0, ok = 0, failed = 0, bytes = 0;
  const worker = async () => {
    while (next < urls.length) {
      const u = urls[next++];
      try {
        if (await cache.match(u)) ok++;
        else {
          const r = await fetch(u, { mode: 'cors', credentials: 'omit' });
          if (r.ok) { const b = await r.blob(); bytes += b.size; await cache.put(u, new Response(b, { headers: { 'Content-Type': r.headers.get('Content-Type') ?? 'image/jpeg' } })); ok++; } else failed++;
        }
      } catch { failed++; }
      onProgress?.(++done, urls.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(parallel, urls.length) }, worker));
  return { ok, failed, bytes };
}

/** Ask the browser not to clear saved fields when the phone runs low on space (it may say no). */
export async function askPersistentStorage(): Promise<boolean> {
  try { return (await navigator.storage?.persist?.()) ?? false; } catch { return false; }
}

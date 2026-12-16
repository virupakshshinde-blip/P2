// Map-wide lidar: USGS 3DEP elevation fetched per map tile (Web Mercator), coloured on the fly with the
// current rendering mode and colour range. Heights are kept per tile so the map can read them back
// under the cursor and for pins, profiles and "Fit to view".
import L from 'leaflet';
import { fromArrayBuffer } from 'geotiff';
import { THREEDEP_URL } from '../core/threedep';
import { pixel, Rendering, shadeArray, Sun } from './render';

export interface LidarStyle { mode: Rendering; low: number; high: number; sun: Sun }

const R = 6378137, HALF = Math.PI * R;
const tileBounds = (x: number, y: number, z: number) => {
  const size = (2 * HALF) / 2 ** z;
  return { x0: -HALF + x * size, y1: HALF - y * size, size };
};

type TileData = { z: Float32Array; x0: number; y1: number; size: number; shade: Float32Array; slope: Float32Array; sun: string; mpp: number };
const cache = new Map<string, TileData | null>();
const pending = new Map<string, Promise<boolean>>();

/** One request fills a 2×2 block of map tiles: the USGS server takes about as long for 512 px as for 256 px. */
async function loadBlock(bx: number, by: number, z: number): Promise<boolean> {
  const b = tileBounds(2 * bx, 2 * by, z), S = 2 * b.size;
  const q = new URLSearchParams({
    bbox: `${b.x0},${b.y1 - S},${b.x0 + S},${b.y1}`, bboxSR: '3857', imageSR: '3857', size: '512,512',
    format: 'tiff', pixelType: 'F32', noData: '-9999', interpolation: 'RSP_BilinearInterpolation', f: 'image',
  });
  try {
    // the USGS server sometimes times out or returns 5xx under load: retry with backoff
    let r: Response | null = null;
    for (let a = 0; a < 4; a++) {
      try { r = await fetch(`${THREEDEP_URL}?${q}`); if (r.ok) break; if (r.status < 500 && r.status !== 429) break; } catch { r = null; }
      await new Promise((ok) => setTimeout(ok, 600 * 2 ** a));
    }
    if (!r || !r.ok) return false;
    const tif = await fromArrayBuffer(await r.arrayBuffer());
    const band = (await (await tif.getImage()).readRasters())[0] as unknown as ArrayLike<number>;
    for (let ty = 0; ty < 2; ty++)
      for (let tx = 0; tx < 2; tx++) {
        const zz = new Float32Array(256 * 256);
        let any = false;
        for (let j = 0; j < 256; j++)
          for (let i = 0; i < 256; i++) {
            const v = band[(ty * 256 + j) * 512 + tx * 256 + i];
            const k = j * 256 + i;
            zz[k] = v < -1000 || v > 9000 ? NaN : v;
            if (zz[k] === zz[k]) any = true;
          }
        const x = 2 * bx + tx, y = 2 * by + ty, tb = tileBounds(x, y, z);
        if (!any) { cache.set(`${z}/${x}/${y}`, null); continue; }
        // ground metres per pixel shrink with latitude in Web Mercator
        const lat = (Math.atan(Math.sinh((tb.y1 - tb.size / 2) / R)) * 180) / Math.PI;
        const mpp = (tb.size / 256) * Math.cos((lat * Math.PI) / 180);
        const { shade, slope } = shadeArray(zz, 256, 256, mpp);
        cache.set(`${z}/${x}/${y}`, { z: zz, ...tb, shade, slope, sun: '', mpp });
      }
    return true;
  } catch { return false; }
}

/** A map tile's heights; `failed` means the server did not answer (as opposed to no lidar there). */
async function loadTile(x: number, y: number, z: number): Promise<{ t: TileData | null; failed: boolean }> {
  const key = `${z}/${x}/${y}`;
  if (cache.has(key)) return { t: cache.get(key)!, failed: false };
  const bkey = `${z}/${x >> 1}/${y >> 1}`;
  let job = pending.get(bkey);
  if (!job) {
    job = loadBlock(x >> 1, y >> 1, z);
    pending.set(bkey, job);
    job.then((ok) => { pending.delete(bkey); if (ok) window.dispatchEvent(new Event('lidar-tile')); });
  }
  const ok = await job;
  // a network failure is not "no lidar here": nothing is cached, so the next try asks again
  return ok ? { t: cache.get(key) ?? null, failed: false } : { t: null, failed: true };
}

/**
 * Make sure lidar is loaded under a line (lat/lon points), even with the lidar layer off: the finest zoom
 * (16 at most) at which the line touches no more than `maxTiles` map tiles. Resolves when they are in.
 */
export async function loadLidarAlong(pts: [number, number][], maxTiles = 32): Promise<void> {
  if (pts.length < 2) return;
  const merc = pts.map(([lat, lon]) => [(lon * Math.PI * R) / 180, R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))]);
  for (let z = 16; z >= 8; z--) {
    const size = (2 * HALF) / 2 ** z, keys = new Map<string, [number, number]>();
    for (let s = 1; s < merc.length; s++) {
      const [ax, ay] = merc[s - 1], [bx, by] = merc[s];
      const n = Math.max(1, Math.ceil((Math.hypot(bx - ax, by - ay) / size) * 4));
      for (let k = 0; k <= n; k++) {
        const x = Math.floor((ax + ((bx - ax) * k) / n + HALF) / size), y = Math.floor((HALF - (ay + ((by - ay) * k) / n)) / size);
        keys.set(`${x}/${y}`, [x, y]);
      }
    }
    if (keys.size > maxTiles && z > 8) continue;
    await Promise.all([...keys.values()].map(([x, y]) => loadTile(x, y, z)));
    return;
  }
}

/** Height (m) under a lat/lon from whatever lidar tiles are loaded, best zoom first. NaN if none. */
export function lidarAt(lat: number, lon: number, maxZ = 16): number {
  const mx = (lon * Math.PI * R) / 180, my = R * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
  for (let z = maxZ; z >= 6; z--) {
    const size = (2 * HALF) / 2 ** z, x = Math.floor((mx + HALF) / size), y = Math.floor((HALF - my) / size);
    const t = cache.get(`${z}/${x}/${y}`);
    if (!t) continue;
    const px = Math.floor(((mx - t.x0) / t.size) * 256), py = Math.floor(((t.y1 - my) / t.size) * 256);
    const v = t.z[Math.min(255, Math.max(0, py)) * 256 + Math.min(255, Math.max(0, px))];
    if (v === v) return v;
  }
  return NaN;
}

/** Colour range for the loaded lidar inside a lat/lon box, for "Fit to view": the 1st to 99th percentile, so one bad pixel cannot stretch it. */
export function lidarRange(b: L.LatLngBounds, z: number): [number, number] | null {
  const vals: number[] = [];
  for (const [key, t] of cache) {
    if (!t || !key.startsWith(`${z}/`)) continue;
    const lon0 = (t.x0 / HALF) * 180, lon1 = ((t.x0 + t.size) / HALF) * 180;
    const lat1 = (Math.atan(Math.sinh(t.y1 / R)) * 180) / Math.PI, lat0 = (Math.atan(Math.sinh((t.y1 - t.size) / R)) * 180) / Math.PI;
    if (!b.intersects(L.latLngBounds([lat0, lon0], [lat1, lon1]))) continue;
    for (let k = 0; k < t.z.length; k += 5) { const v = t.z[k]; if (v === v) vals.push(v); }
  }
  if (vals.length < 20) return null;
  const a = Float32Array.from(vals).sort();
  const lo = a[Math.floor(a.length * 0.01)], hi = a[Math.min(a.length - 1, Math.floor(a.length * 0.99))];
  return lo < hi ? [lo, hi] : null;
}

/** Leaflet layer that paints 3DEP elevation across the map. */
export function makeLidarLayer(style: () => LidarStyle, onTile?: () => void) {
  const Layer = L.GridLayer.extend({
    createTile(coords: L.Coords, done: (e: Error | undefined, t: HTMLElement) => void) {
      const c = document.createElement('canvas');
      c.width = 256; c.height = 256;
      loadTile(coords.x, coords.y, coords.z).then(({ t, failed }) => {
        if (t) paint(c, t, style());
        done(undefined, c);
        onTile?.();
        // the server was busy: try this tile again a few times while it is still on screen
        if (failed) {
          const again = (n: number) => setTimeout(() => {
            if (!c.isConnected) return;
            loadTile(coords.x, coords.y, coords.z).then((r) => { if (r.t) paint(c, r.t, style()); else if (r.failed && n < 3) again(n + 1); });
          }, 4000 * 2 ** n);
          again(0);
        }
      });
      return c;
    },
  });
  const layer = new (Layer as unknown as new (o: L.GridLayerOptions) => L.GridLayer)({ minZoom: 6, maxNativeZoom: 16, maxZoom: 21, zIndex: 250, className: 'lidar-layer' });
  return layer;
}

export function paint(c: HTMLCanvasElement, t: TileData, s: LidarStyle) {
  const sig = `${s.sun.azimuth}/${s.sun.altitude}/${s.sun.exaggerate}`;
  if (t.sun !== sig) { const r = shadeArray(t.z, 256, 256, t.mpp, s.sun); t.shade = r.shade; t.slope = r.slope; t.sun = sig; }
  const ctx = c.getContext('2d')!;
  const img = ctx.createImageData(256, 256), o = img.data;
  for (let k = 0; k < 256 * 256; k++) {
    const v = t.z[k];
    if (v !== v) continue;
    const p = pixel(s.mode, v, t.shade[k], t.slope[k], s.low, s.high);
    o[k * 4] = p[0]; o[k * 4 + 1] = p[1]; o[k * 4 + 2] = p[2]; o[k * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}

/** Repaint the tiles already on the map after a style change, without refetching. */
export function repaint(layer: L.GridLayer, s: LidarStyle) {
  const tiles = (layer as unknown as { _tiles: Record<string, { el: HTMLCanvasElement; coords: L.Coords }> })._tiles;
  for (const k in tiles) {
    const { el, coords } = tiles[k];
    const t = cache.get(`${coords.z}/${coords.x}/${coords.y}`);
    if (t) paint(el, t, s);
  }
}

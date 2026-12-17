// Elevation sources outside the bundled sample: USGS 3DEP (US), NRCan HRDEM 1 m lidar mosaic (Canada),
// national lidar services in Europe (euLidar.ts), and AWS Terrain Tiles as a worldwide fallback (mixed sources, mostly 30 m; not good enough for grading
// volumes but fine to look at a field). Every source is resampled onto a UTM grid in metres.
import proj4 from 'proj4';
import { fromUrl } from 'geotiff';
import type { Grid } from './grid';
import type { LidarInfo } from './lidarDate';
import { fetchThreeDep, fetchWithTimeout, THREEDEP_URL } from './threedep';
import { fetchLidarInfo } from './lidarDate';
import { utmToLonLat } from './utm';
import { euServicesAt, fetchEuService } from './euLidar';
import { openTiff, PROXY_URL, proxyUsable, viaProxy } from './proxy';

export type SourceId = '3dep' | 'hrdem' | 'eu' | 'global';

export interface Loaded {
  grid: Grid;
  source: SourceId;
  info: LidarInfo | null;
  /** Why the better sources were skipped, when a fallback was used. */
  skipped: string[];
}

/** Rough bounding boxes, used only to decide which service to try first. */
export const inConus = (lon: number, lat: number) => lon > -125 && lon < -66.5 && lat > 24.3 && lat < 49.5;
export const inUsOther = (lon: number, lat: number) =>
  (lon > -170 && lon < -129 && lat > 51 && lat < 71.5) || (lon > -161 && lon < -154 && lat > 18.8 && lat < 22.4) || (lon > -67.5 && lon < -65 && lat > 17.8 && lat < 18.6);
export const inCanada = (lon: number, lat: number) => lon > -141.1 && lon < -52.5 && lat > 41.6 && lat < 83.2;

/** Order to try the services in for a field at lon/lat. The worldwide fallback always comes last. */
export function sourceOrder(lon: number, lat: number): SourceId[] {
  const out: SourceId[] = [];
  if (inConus(lon, lat) || inUsOther(lon, lat)) out.push('3dep');
  if (inCanada(lon, lat)) out.push('hrdem');
  if (euServicesAt(lon, lat).length) out.push('eu');
  out.push('global');
  return out;
}

// ---------- Canada: NRCan HRDEM mosaic, 1 m DTM, cloud-optimised GeoTIFFs in EPSG:3979 ----------

export const HRDEM_BASE = 'https://canelevation-dem.s3.ca-central-1.amazonaws.com/hrdem-mosaic-1m';
const LCC3979 = '+proj=lcc +lat_0=49 +lon_0=-95 +lat_1=49 +lat_2=77 +x_0=0 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs';
/** Tiles that exist in the mosaic (column_row); each is 500 km square on a grid anchored at x=-3,000 km, y=0. */
export const HRDEM_TILES = new Set(
  '10_2 10_3 10_4 10_5 11_3 11_4 1_3 1_4 1_5 1_6 1_7 2_3 2_4 2_5 2_6 2_7 2_8 3_3 3_4 3_5 3_6 3_7 3_8 4_3 4_4 4_5 4_6 4_7 5_3 5_4 5_6 5_7 5_8 6_2 6_3 6_5 6_6 6_7 6_8 6_9 7_2 7_3 7_4 7_5 7_6 7_7 7_8 8_1 8_2 8_3 8_4 8_5 8_6 8_7 9_2 9_3 9_4 9_5'.split(' '),
);

/** Which mosaic tile holds an EPSG:3979 point, and that tile's top-left corner. */
export function hrdemTile(x: number, y: number) {
  const c = Math.floor(x / 500_000) + 6, r = Math.floor(y / 500_000) + 3;
  return { id: `${c}_${r}`, x0: (c - 6) * 500_000, yTop: (r - 2) * 500_000 };
}

/** Bilinear sample of a north-up raster (row 0 at yTop). NaN outside or on no-data. */
function bilinear(z: ArrayLike<number>, w: number, h: number, x0: number, yTop: number, res: number, x: number, y: number, nodata: (v: number) => boolean) {
  const fx = (x - x0) / res - 0.5, fy = (yTop - y) / res - 0.5;
  const i = Math.floor(fx), j = Math.floor(fy);
  if (i < 0 || j < 0 || i + 1 >= w || j + 1 >= h) return NaN;
  const a = z[j * w + i], b = z[j * w + i + 1], c = z[(j + 1) * w + i], d = z[(j + 1) * w + i + 1];
  if (nodata(a) || nodata(b) || nodata(c) || nodata(d)) return NaN;
  const tx = fx - i, ty = fy - j;
  return a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
}

/** Empty UTM grid for the box, plus the centre of every cell in lon/lat. */
function utmGrid(x0: number, y0: number, x1: number, y1: number, cell: number) {
  const w = Math.round((x1 - x0) / cell), h = Math.round((y1 - y0) / cell);
  if (w * h > 1_200_000) throw new Error('Area too large: draw a smaller field');
  return { w, h, cell, x0, yTop: y0 + h * cell, z: new Float32Array(w * h).fill(NaN) } as Grid;
}

function forEachCell(g: Grid, zone: number, north: boolean, f: (lon: number, lat: number, k: number) => number) {
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      const [lon, lat] = utmToLonLat(g.x0 + (i + 0.5) * g.cell, g.yTop - (j + 0.5) * g.cell, zone, north);
      g.z[j * g.w + i] = f(lon, lat, j * g.w + i);
    }
}

const coverage = (g: Grid) => { let n = 0; for (let k = 0; k < g.z.length; k++) if (!Number.isNaN(g.z[k])) n++; return n / g.z.length; };

export async function fetchHrdem(x0: number, y0: number, x1: number, y1: number, zone: number, north: boolean, cell: number): Promise<Grid> {
  const g = utmGrid(x0, y0, x1, y1, cell);
  // the box in EPSG:3979, from its corners and edge midpoints
  const toL = proj4('EPSG:4326', LCC3979);
  const ring: [number, number][] = [];
  for (const [x, y] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [(x0 + x1) / 2, y0], [(x0 + x1) / 2, y1], [x0, (y0 + y1) / 2], [x1, (y0 + y1) / 2]]) ring.push(toL.forward(utmToLonLat(x, y, zone, north)) as [number, number]);
  const lx0 = Math.min(...ring.map((p) => p[0])) - 4, lx1 = Math.max(...ring.map((p) => p[0])) + 4;
  const ly0 = Math.min(...ring.map((p) => p[1])) - 4, ly1 = Math.max(...ring.map((p) => p[1])) + 4;
  const t = hrdemTile((lx0 + lx1) / 2, (ly0 + ly1) / 2);
  if (!HRDEM_TILES.has(t.id)) throw new Error('no HRDEM tile here');
  if (hrdemTile(lx0, ly0).id !== t.id || hrdemTile(lx1, ly1).id !== t.id) throw new Error('field crosses an HRDEM tile edge');
  const tif = await openTiff(`${HRDEM_BASE}/${t.id}-mosaic-1m-dtm.tif`, (u) => fromUrl(u, {}));
  // pick the coarsest overview that is still at least as fine as the cell size
  const n = await tif.getImageCount();
  const full = await tif.getImage(0);
  let img = full, res = 1;
  for (let k = 1; k < n; k++) {
    const im = await tif.getImage(k), r = full.getWidth() / im.getWidth();
    if (r <= cell + 1e-6) { img = im; res = r; }
  }
  const W = img.getWidth(), H = img.getHeight();
  const c0 = Math.max(0, Math.floor((lx0 - t.x0) / res)), c1 = Math.min(W, Math.ceil((lx1 - t.x0) / res));
  const r0 = Math.max(0, Math.floor((t.yTop - ly1) / res)), r1 = Math.min(H, Math.ceil((t.yTop - ly0) / res));
  if (c1 <= c0 || r1 <= r0) throw new Error('outside the HRDEM tile');
  const ras = (await img.readRasters({ window: [c0, r0, c1, r1], samples: [0], interleave: true })) as unknown as ArrayLike<number>;
  const w = c1 - c0, h = r1 - r0, wx0 = t.x0 + c0 * res, wyTop = t.yTop - r0 * res;
  forEachCell(g, zone, north, (lon, lat) => {
    const [X, Y] = toL.forward([lon, lat]);
    return bilinear(ras, w, h, wx0, wyTop, res, X, Y, (v) => !(v > -500 && v < 9000));
  });
  if (coverage(g) < 0.5) throw new Error('HRDEM has no lidar for most of this field');
  return g;
}

// ---------- Worldwide: AWS Terrain Tiles (Terrarium PNG, Web Mercator) ----------

export const TERRARIUM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
export const terrariumHeight = (r: number, gg: number, b: number) => r * 256 + gg + b / 256 - 32768;

const lonToX = (lon: number, z: number) => ((lon + 180) / 360) * 2 ** z * 256;
const latToY = (lat: number, z: number) => { const s = Math.sin((lat * Math.PI) / 180); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 2 ** z * 256; };

async function tilePixels(z: number, x: number, y: number): Promise<Uint8ClampedArray> {
  const r = await fetchWithTimeout(`${TERRARIUM}/${z}/${x}/${y}.png`, 20_000);
  if (!r.ok) throw new Error(`terrain tile HTTP ${r.status}`);
  const bmp = await createImageBitmap(await r.blob());
  const cv = new OffscreenCanvas(256, 256), cx = cv.getContext('2d')!;
  cx.drawImage(bmp, 0, 0);
  return cx.getImageData(0, 0, 256, 256).data;
}

// ---------- Worldwide, better: Copernicus GLO-30 (1 arc-second, 2011-2015 TanDEM-X), through the proxy ----------

export const GLO30_BASE = 'https://copernicus-dem-30m.s3.amazonaws.com';
/** GLO-30 tile name for the 1° square whose south-west corner is lat, lon, e.g. Copernicus_DSM_COG_10_N30_00_E075_00_DEM. */
export function glo30Name(lat: number, lon: number) {
  const la = Math.floor(lat), lo = Math.floor(lon);
  const ns = `${la < 0 ? 'S' : 'N'}${String(Math.abs(la)).padStart(2, '0')}`, ew = `${lo < 0 ? 'W' : 'E'}${String(Math.abs(lo)).padStart(3, '0')}`;
  return `Copernicus_DSM_COG_10_${ns}_00_${ew}_00_DEM`;
}

/** GLO-30 for the box. Its bucket doesn't let browsers in, so this only runs when the terrain proxy is set up. */
export async function fetchGlo30(x0: number, y0: number, x1: number, y1: number, zone: number, north: boolean, cell: number): Promise<Grid> {
  if (!PROXY_URL || !proxyUsable()) throw new Error('needs the terrain proxy');
  const g = utmGrid(x0, y0, x1, y1, cell);
  const lls = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => utmToLonLat(x, y, zone, north));
  const pad = 2 / 3600;
  const lo0 = Math.min(...lls.map((p) => p[0])) - pad, lo1 = Math.max(...lls.map((p) => p[0])) + pad;
  const la0 = Math.min(...lls.map((p) => p[1])) - pad, la1 = Math.max(...lls.map((p) => p[1])) + pad;
  const squares: [number, number][] = [];
  for (let la = Math.floor(la0); la <= Math.floor(la1); la++) for (let lo = Math.floor(lo0); lo <= Math.floor(lo1); lo++) squares.push([la, lo]);
  if (squares.length > 4) throw new Error('Area too large for GLO-30');
  const parts = (await Promise.all(squares.map(async ([la, lo]) => {
    const name = glo30Name(la, lo);
    let img;
    try { img = await (await fromUrl(viaProxy(`${GLO30_BASE}/${name}/${name}.tif`), {})).getImage(0); } catch { return null; } // sea: no tile
    const W = img.getWidth(), H = img.getHeight();
    const [bx0, , , byTop] = img.getBoundingBox();
    const [rx, ryNeg] = img.getResolution(), ry = Math.abs(ryNeg);
    const c0 = Math.max(0, Math.floor((lo0 - bx0) / rx)), c1 = Math.min(W, Math.ceil((lo1 - bx0) / rx));
    const r0 = Math.max(0, Math.floor((byTop - la1) / ry)), r1 = Math.min(H, Math.ceil((byTop - la0) / ry));
    if (c1 - c0 < 2 || r1 - r0 < 2) return null;
    const ras = (await img.readRasters({ window: [c0, r0, c1, r1], samples: [0], interleave: true })) as unknown as ArrayLike<number>;
    return { la, lo, ras, w: c1 - c0, h: r1 - r0, ox: bx0 + c0 * rx, oy: byTop - r0 * ry, rx, ry };
  }))).filter((p): p is NonNullable<typeof p> => p !== null);
  if (!parts.length) throw new Error('no GLO-30 tiles here');
  forEachCell(g, zone, north, (lon, lat) => {
    const p = parts.find((q) => lat >= q.la && lat < q.la + 1 && lon >= q.lo && lon < q.lo + 1);
    if (!p) return NaN;
    const fx = (lon - p.ox) / p.rx - 0.5, fy = (p.oy - lat) / p.ry - 0.5;
    const i = Math.max(0, Math.min(p.w - 2, Math.floor(fx))), j = Math.max(0, Math.min(p.h - 2, Math.floor(fy)));
    const tx = Math.min(1, Math.max(0, fx - i)), ty = Math.min(1, Math.max(0, fy - j));
    const a = p.ras[j * p.w + i], b = p.ras[j * p.w + i + 1], c = p.ras[(j + 1) * p.w + i], d = p.ras[(j + 1) * p.w + i + 1];
    if (![a, b, c, d].every((v) => v > -500 && v < 9000)) return NaN;
    return a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
  });
  if (coverage(g) < 0.5) throw new Error('GLO-30 has no data for most of this field');
  return g;
}

export async function fetchGlobal(x0: number, y0: number, x1: number, y1: number, zone: number, north: boolean, cell: number): Promise<Grid> {
  const g = utmGrid(x0, y0, x1, y1, cell);
  const z = 14;
  const lls = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map(([x, y]) => utmToLonLat(x, y, zone, north));
  const px0 = Math.min(...lls.map((p) => lonToX(p[0], z))) - 2, px1 = Math.max(...lls.map((p) => lonToX(p[0], z))) + 2;
  const py0 = Math.min(...lls.map((p) => latToY(p[1], z))) - 2, py1 = Math.max(...lls.map((p) => latToY(p[1], z))) + 2;
  const tx0 = Math.floor(px0 / 256), tx1 = Math.floor(px1 / 256), ty0 = Math.floor(py0 / 256), ty1 = Math.floor(py1 / 256);
  if ((tx1 - tx0 + 1) * (ty1 - ty0 + 1) > 64) throw new Error('Area too large for the worldwide terrain');
  const W = (tx1 - tx0 + 1) * 256, H = (ty1 - ty0 + 1) * 256;
  const hgt = new Float32Array(W * H);
  const jobs: Promise<void>[] = [];
  for (let ty = ty0; ty <= ty1; ty++)
    for (let tx = tx0; tx <= tx1; tx++)
      jobs.push(tilePixels(z, tx, ty).then((d) => {
        for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) {
          const s = (j * 256 + i) * 4;
          hgt[((ty - ty0) * 256 + j) * W + (tx - tx0) * 256 + i] = terrariumHeight(d[s], d[s + 1], d[s + 2]);
        }
      }));
  await Promise.all(jobs);
  // bilinear in mercator pixel space (pixel centres at +0.5)
  forEachCell(g, zone, north, (lon, lat) => bilinear(hgt, W, H, tx0 * 256, -ty0 * 256, 1, lonToX(lon, z), -latToY(lat, z), (v) => v < -1000));
  return g;
}

/** Try each service in turn for the box; return the first that covers the field. */
export async function loadElevation(
  lon: number, lat: number, x0: number, y0: number, x1: number, y1: number, zone: number, epsg: number, cell: number,
  onTry?: (s: SourceId) => void, onProgress?: (s: SourceId, done: number, total: number) => void, only?: SourceId[],
): Promise<Loaded> {
  const north = lat >= 0;
  const errs: string[] = [];
  for (const s of sourceOrder(lon, lat).filter((x) => !only || only.includes(x))) {
    onTry?.(s);
    try {
      if (s === '3dep') {
        const [grid, info] = await Promise.all([
          fetchThreeDep(x0, y0, x1, y1, epsg, cell, { onProgress: (d, t) => onProgress?.(s, d, t) }),
          fetchLidarInfo(lon, lat).catch(() => null),
        ]);
        if (coverage(grid) < 0.5) throw new Error('no 3DEP lidar covers this field');
        return { grid, source: s, info, skipped: errs };
      }
      if (s === 'hrdem') {
        const grid = await fetchHrdem(x0, y0, x1, y1, zone, north, cell);
        return { grid, source: s, info: { project: 'NRCan HRDEM Mosaic, 1 m lidar DTM', collectStart: '', collectEnd: '', quality: 'HRDEM', source: 'Natural Resources Canada' }, skipped: errs };
      }
      if (s === 'eu') {
        const why: string[] = [];
        for (const svc of euServicesAt(lon, lat)) {
          try {
            const grid = await fetchEuService(svc, utmGrid(x0, y0, x1, y1, cell), zone, north);
            if (coverage(grid) < 0.5) throw new Error('no lidar for most of this field');
            return { grid, source: s, info: { project: `${svc.label}, ${svc.country}`, collectStart: '', collectEnd: '', quality: `National lidar ${svc.res} m`, source: svc.country }, skipped: errs };
          } catch (e) { why.push(`${svc.country}: ${(e as Error).message}`); }
        }
        throw new Error(why.join(', ') || 'no national lidar service here');
      }
      const gcell = Math.max(cell, 5);
      if (PROXY_URL) {
        try {
          const grid = await fetchGlo30(x0, y0, x1, y1, zone, north, gcell);
          return { grid, source: s, info: { project: 'Copernicus GLO-30 (TanDEM-X 2011-2015), 30 m surface model', collectStart: '', collectEnd: '', quality: 'Global DEM', source: 'ESA Copernicus / AWS Open Data' }, skipped: errs };
        } catch { /* proxy down or no tile: the open terrain tiles below */ }
      }
      const grid = await fetchGlobal(x0, y0, x1, y1, zone, north, gcell);
      return { grid, source: s, info: { project: 'AWS Terrain Tiles (SRTM, EU-DEM, national DEMs), about 30 m', collectStart: '', collectEnd: '', quality: 'Global DEM', source: 'Mapzen / AWS Open Data' }, skipped: errs };
    } catch (e) {
      errs.push(`${SOURCE_LABEL[s]}: ${(e as Error).message}`);
    }
  }
  throw new Error(errs.join('; '));
}

export const SOURCE_LABEL: Record<SourceId, string> = { '3dep': 'USGS 3DEP lidar', hrdem: 'NRCan HRDEM lidar (Canada)', eu: 'national lidar', global: 'worldwide terrain (not lidar)' };

const tileMemo = new Map<string, Promise<Uint8ClampedArray>>();
function terrainAt(lat: number, lon: number): Promise<number> {
  const z = 14, n = 2 ** z;
  const fx = ((lon + 180) / 360) * n, fy = latToY(lat, z) / 256;
  const key = `${Math.floor(fx)}/${Math.floor(fy)}`;
  let t = tileMemo.get(key);
  if (!t) { t = tilePixels(z, Math.floor(fx), Math.floor(fy)); tileMemo.set(key, t); t.catch(() => tileMemo.delete(key)); }
  return t.then((px) => {
    const i = Math.min(255, Math.floor((fx % 1) * 256)), j = Math.min(255, Math.floor((fy % 1) * 256)), k = (j * 256 + i) * 4;
    return terrariumHeight(px[k], px[k + 1], px[k + 2]);
  });
}

/**
 * Ground height (m) at one point, for pins and the readout when the lidar layer is off:
 * 3DEP lidar in the US if the USGS server answers within a few seconds, else the worldwide terrain tiles.
 */
export async function pointElevation(lat: number, lon: number, tryLidar = true): Promise<{ z: number; lidar: boolean }> {
  const terrain = terrainAt(lat, lon).catch(() => NaN);
  if (tryLidar && (inConus(lon, lat) || inUsOther(lon, lat))) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 4000);
    try {
      const q = new URLSearchParams({ geometry: JSON.stringify({ x: lon, y: lat, spatialReference: { wkid: 4326 } }), geometryType: 'esriGeometryPoint', returnGeometry: 'false', returnCatalogItems: 'false', f: 'json' });
      const r = await fetch(`${THREEDEP_URL.replace(/exportImage$/, 'identify')}?${q}`, { signal: ctl.signal });
      const v = parseFloat((await r.json()).value);
      if (Number.isFinite(v) && v > -1000) return { z: v, lidar: true };
    } catch { /* slow or no answer: use the terrain tiles */ } finally { clearTimeout(timer); }
  }
  return { z: await terrain, lidar: false };
}

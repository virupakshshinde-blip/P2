// Drone and lidar point clouds (LAS 1.0-1.4, LAZ) turned into an elevation grid the rest of TerraGrade can use.
import proj4 from 'proj4';
import type { Grid } from './grid';
import type { DemFile } from './demFile';
import { lonLatToUtm, utmZoneFor } from './utm';

/** The parts of the laz-perf WebAssembly module this reader uses. */
export interface LazModule {
  HEAPU8: Uint8Array;
  _malloc(n: number): number;
  _free(p: number): void;
  LASZip: new () => { open(p: number, n: number): void; getPoint(p: number): void; getCount(): number; getPointLength(): number; getPointFormat(): number; delete(): void };
}

export interface PointCloudOptions {
  /** Loads the LAZ decoder; only needed for compressed files. */
  laz?: () => Promise<LazModule>;
  /** Most grid cells to make (the cell size grows to fit). */
  maxCells?: number;
  /** Called with 0..1 while points are read. */
  onProgress?: (p: number) => void;
}

export interface PointCloudFile extends DemFile {
  points: number;
  used: number;
  ground: boolean;
}

export const MAX_LAS_BYTES = 1024 * 1024 * 1024;
export const MAX_LAZ_BYTES = 400 * 1024 * 1024;

const FT = 0.3048, USFT = 1200 / 3937;
const GROUND = 2, NOISE = new Set([7, 18]);

export interface LasHeader {
  major: number; minor: number;
  format: number; recLen: number; count: number; dataOffset: number;
  scale: [number, number, number]; offset: [number, number, number];
  min: [number, number, number]; max: [number, number, number];
  compressed: boolean;
  vlrs: { user: string; id: number; data: Uint8Array }[];
}

const ascii = (b: Uint8Array) => { let s = ''; for (const c of b) { if (c === 0) break; s += String.fromCharCode(c); } return s.trim(); };

export function readLasHeader(buf: ArrayBuffer): LasHeader {
  if (buf.byteLength < 227) throw new Error('it is too small to be a LAS file');
  const dv = new DataView(buf), u8 = new Uint8Array(buf);
  if (ascii(u8.subarray(0, 4)) !== 'LASF') throw new Error('it is not a LAS or LAZ file');
  const major = dv.getUint8(24), minor = dv.getUint8(25);
  const hsize = dv.getUint16(94, true), dataOffset = dv.getUint32(96, true), nvlr = dv.getUint32(100, true);
  const fbyte = dv.getUint8(104), format = fbyte & 0x3f, recLen = dv.getUint16(105, true);
  let count = dv.getUint32(107, true);
  if (minor >= 4 && hsize >= 255) { const c = Number(dv.getBigUint64(247, true)); if (c > 0) count = c; }
  const f = (o: number) => dv.getFloat64(o, true);
  const scale: [number, number, number] = [f(131), f(139), f(147)], offset: [number, number, number] = [f(155), f(163), f(171)];
  const max: [number, number, number] = [f(179), f(195), f(211)], min: [number, number, number] = [f(187), f(203), f(219)];
  if (format > 10) throw new Error(`point format ${format} is not a LAS point format`);
  if (!scale.every((s) => Number.isFinite(s) && s !== 0)) throw new Error('its coordinate scale is not valid');
  if (!(recLen >= 20 && dataOffset >= hsize && dataOffset <= buf.byteLength)) throw new Error('its header is damaged');
  const vlrs: LasHeader['vlrs'] = [];
  let o = hsize;
  for (let k = 0; k < nvlr && o + 54 <= dataOffset; k++) {
    const len = dv.getUint16(o + 20, true);
    vlrs.push({ user: ascii(u8.subarray(o + 2, o + 18)), id: dv.getUint16(o + 18, true), data: u8.subarray(o + 54, Math.min(o + 54 + len, buf.byteLength)) });
    o += 54 + len;
  }
  // LAS 1.4 extended VLRs (after the points) can hold the coordinate system
  if (minor >= 4 && hsize >= 243) {
    let eo = Number(dv.getBigUint64(235, true));
    const ne = dv.getUint32(243, true);
    for (let k = 0; k < ne && eo > 0 && eo + 60 <= buf.byteLength; k++) {
      const len = Number(dv.getBigUint64(eo + 20, true));
      vlrs.push({ user: ascii(u8.subarray(eo + 2, eo + 18)), id: dv.getUint16(eo + 18, true), data: u8.subarray(eo + 60, Math.min(eo + 60 + len, buf.byteLength)) });
      eo += 60 + len;
    }
  }
  const compressed = (fbyte & 0x80) !== 0 || vlrs.some((v) => v.user === 'laszip encoded' && v.id === 22204);
  return { major, minor, format, recLen, count, dataOffset, scale, offset, min, max, compressed, vlrs };
}

/** What the file says about its coordinate system. */
export interface LasCrs { epsg: number; wkt: string; hUnit: number; vUnit: number }

export function lasCrs(h: LasHeader): LasCrs {
  let epsg = 0, wkt = '', hUnit = 1, vUnit = 0;
  const unit = (code: number) => (code === 9002 ? FT : code === 9003 ? USFT : 1);
  for (const v of h.vlrs) {
    if (v.user !== 'LASF_Projection') continue;
    if (v.id === 34735 && v.data.byteLength >= 8) {
      const d = new DataView(v.data.buffer, v.data.byteOffset, v.data.byteLength);
      const n = d.getUint16(6, true);
      for (let k = 0; k < n && 8 + k * 8 + 8 <= v.data.byteLength; k++) {
        const b = 8 + k * 8, id = d.getUint16(b, true), loc = d.getUint16(b + 2, true), val = d.getUint16(b + 6, true);
        if (loc !== 0) continue;
        if (id === 3072 && val !== 32767) epsg = val;
        else if (id === 2048 && val !== 32767 && !epsg) epsg = val;
        else if (id === 3076) hUnit = unit(val);
        else if (id === 4099) vUnit = unit(val);
      }
    } else if (v.id === 2112) wkt = ascii(v.data);
  }
  if (wkt) {
    // the last authority code in WKT1 (or the first ID in WKT2) names the whole system
    const w1 = [...wkt.matchAll(/AUTHORITY\["EPSG",\s*"?(\d+)"?\]/gi)];
    const w2 = wkt.match(/^\s*(?:PROJCRS|GEOGCRS|COMPOUNDCRS)[\s\S]*?ID\["EPSG",\s*(\d+)\]\s*\]\s*$/i);
    const top = w2 ? Number(w2[1]) : w1.length ? Number(w1[w1.length - 1][1]) : 0;
    if (top && !/^\s*COMPD_CS|^\s*COMPOUNDCRS/i.test(wkt)) epsg = top;
    else if (/^\s*COMPD_CS|^\s*COMPOUNDCRS/i.test(wkt)) {
      const pr = wkt.match(/PROJCS\[[\s\S]*?AUTHORITY\["EPSG",\s*"?(\d+)"?\]\]\s*,\s*VERT_CS/i);
      if (pr) epsg = Number(pr[1]);
    }
    if (/^\s*(PROJCS|PROJCRS)/i.test(wkt) && /UNIT\["(US survey )?f(oo|ee)t/i.test(wkt.replace(/GEOGCS\[[\s\S]*?\]\],/i, ''))) hUnit = /US survey/i.test(wkt) ? USFT : FT;
    const vert = wkt.match(/VERT_CS\[[\s\S]*?UNIT\["([^"]+)"/i);
    if (vert) vUnit = /US survey/i.test(vert[1]) ? USFT : /f(oo|ee)t/i.test(vert[1]) ? FT : 1;
  }
  return { epsg, wkt, hUnit, vUnit: vUnit || hUnit };
}

type ToUtm = (x: number, y: number) => [number, number];

/** How to bring the file's x,y into WGS84 UTM, and which zone. */
function utmTransform(h: LasHeader, crs: LasCrs): { zone: number; north: boolean; toUtm: ToUtm; label: string; exact?: boolean } {
  const e = crs.epsg;
  const zoneOf = (lon: number, lat: number) => ({ zone: utmZoneFor(lon), north: lat >= 0 });
  if ((e > 32600 && e <= 32660) || (e > 32700 && e <= 32760))
    return { zone: e % 100, north: e < 32700, toUtm: (x, y) => [x, y], label: `EPSG ${e}`, exact: true };
  // NAD83 UTM: within a metre or two of WGS84 UTM, close enough to lay over imagery
  if (e >= 26901 && e <= 26923) return { zone: e - 26900, north: true, toUtm: (x, y) => [x, y], label: `EPSG ${e} (NAD83 UTM)`, exact: true };
  const looksGeo = Math.abs(h.min[0]) <= 180 && Math.abs(h.max[0]) <= 180 && Math.abs(h.min[1]) <= 90 && Math.abs(h.max[1]) <= 90 && h.max[0] - h.min[0] < 1;
  if (e === 4326 || e === 4979 || e === 4269 || e === 6318 || (!e && !crs.wkt && looksGeo)) {
    const { zone, north } = zoneOf((h.min[0] + h.max[0]) / 2, (h.min[1] + h.max[1]) / 2);
    return { zone, north, toUtm: (x, y) => lonLatToUtm(x, y, zone, north), label: 'lat/lon' };
  }
  // a WKT description, or an EPSG code proj4 already knows (e.g. 3857 web mercator, used by USGS Entwine tiles)
  const def = crs.wkt || (e && proj4.defs(`EPSG:${e}`) ? `EPSG:${e}` : '');
  if (def) {
    let fwd: (p: [number, number]) => number[];
    try { const t = proj4(def, 'WGS84'); fwd = (p) => t.forward(p); fwd([(h.min[0] + h.max[0]) / 2, (h.min[1] + h.max[1]) / 2]); }
    catch { throw new Error(`its coordinate system${e ? ` (EPSG ${e})` : ''} could not be read; export it in WGS84 UTM`); }
    const c = fwd([(h.min[0] + h.max[0]) / 2, (h.min[1] + h.max[1]) / 2]);
    if (!c.every(Number.isFinite) || Math.abs(c[1]) > 90) throw new Error('its coordinate system puts it off the map; export it in WGS84 UTM');
    const { zone, north } = zoneOf(c[0], c[1]);
    return { zone, north, toUtm: (x, y) => { const p = fwd([x, y]); return lonLatToUtm(p[0], p[1], zone, north); }, label: e ? `EPSG ${e}` : 'its own coordinate system' };
  }
  if (!e) throw new Error('it has no coordinate system; export it from your drone software in WGS84 UTM (e.g. EPSG 32643 for most of India, 32615 for Arkansas)');
  throw new Error(`it uses EPSG ${e} with no description TerraGrade can read; export it in WGS84 UTM`);
}

/**
 * Reprojecting every point with proj4 costs microseconds each, which is minutes for a big drone file. Instead project a
 * lattice over the file's box once and interpolate inside it: the bend of any map projection over one lattice step
 * (at most a few hundred metres) is far below a millimetre.
 */
function latticeTransform(h: LasHeader, f: ToUtm, n = 64): ToUtm {
  const [ax, ay] = h.min, sx = (h.max[0] - ax) / n || 1, sy = (h.max[1] - ay) / n || 1;
  const X = new Float64Array((n + 1) * (n + 1)), Y = new Float64Array((n + 1) * (n + 1));
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) { const [u, v] = f(ax + i * sx, ay + j * sy); X[j * (n + 1) + i] = u; Y[j * (n + 1) + i] = v; }
  return (x, y) => {
    const fi = (x - ax) / sx, fj = (y - ay) / sy;
    if (fi < 0 || fj < 0 || fi > n || fj > n) return f(x, y); // a point outside the header box: do it exactly
    const i = Math.min(n - 1, Math.floor(fi)), j = Math.min(n - 1, Math.floor(fj)), tx = fi - i, ty = fj - j;
    const k = j * (n + 1) + i, k2 = k + n + 1;
    const w00 = (1 - tx) * (1 - ty), w10 = tx * (1 - ty), w01 = (1 - tx) * ty, w11 = tx * ty;
    return [X[k] * w00 + X[k + 1] * w10 + X[k2] * w01 + X[k2 + 1] * w11, Y[k] * w00 + Y[k + 1] * w10 + Y[k2] * w01 + Y[k2 + 1] * w11];
  };
}

/** Calls fn(x, y, z, class, withheld) for every point, decompressing LAZ when needed. */
async function eachPoint(buf: ArrayBuffer, h: LasHeader, opt: PointCloudOptions, fn: (x: number, y: number, z: number, cls: number, withheld: boolean) => void) {
  const [sx, sy, sz] = h.scale, [ox, oy, oz] = h.offset;
  const ext = h.format >= 6;
  const each = (dv: DataView, o: number) => {
    const x = dv.getInt32(o, true) * sx + ox, y = dv.getInt32(o + 4, true) * sy + oy, z = dv.getInt32(o + 8, true) * sz + oz;
    let cls: number, wh: boolean;
    if (ext) { cls = dv.getUint8(o + 16); wh = (dv.getUint8(o + 15) & 4) !== 0; }
    else { const c = dv.getUint8(o + 15); cls = c & 31; wh = (c & 128) !== 0; }
    fn(x, y, z, cls, wh);
  };
  const step = Math.max(1, Math.floor(h.count / 50));
  if (!h.compressed) {
    const n = Math.min(h.count, Math.floor((buf.byteLength - h.dataOffset) / h.recLen));
    if (n < h.count * 0.99) throw new Error(`the file is cut short (${n.toLocaleString()} of ${h.count.toLocaleString()} points)`);
    const dv = new DataView(buf);
    for (let k = 0; k < n; k++) { each(dv, h.dataOffset + k * h.recLen); if (k % step === 0) opt.onProgress?.(k / n); }
    return;
  }
  if (!opt.laz) throw new Error('compressed LAZ files are not supported here');
  if (buf.byteLength > MAX_LAZ_BYTES) throw new Error(`LAZ files over ${MAX_LAZ_BYTES / 1048576} MB are not read; clip it to the field`);
  const m = await opt.laz();
  const src = m._malloc(buf.byteLength);
  let dst = 0;
  const z = new m.LASZip();
  try {
    m.HEAPU8.set(new Uint8Array(buf), src);
    try { z.open(src, buf.byteLength); } catch { throw new Error('the LAZ data could not be opened (damaged file?)'); }
    const n = z.getCount(), len = z.getPointLength();
    dst = m._malloc(len);
    for (let k = 0; k < n; k++) {
      z.getPoint(dst);
      each(new DataView(m.HEAPU8.buffer, dst, len), 0); // HEAPU8 can move when memory grows
      if (k % step === 0) opt.onProgress?.(k / n);
    }
  } finally {
    z.delete();
    if (dst) m._free(dst);
    m._free(src);
  }
}

/**
 * Read a LAS/LAZ point cloud into a UTM elevation grid.
 * Uses ground-classified points (class 2) when the file has them, averaged per cell; otherwise the lowest point
 * in each cell, with lone low spikes pulled up to their neighbours. Noise (classes 7, 18) and withheld points are dropped.
 */
export async function readPointCloud(buf: ArrayBuffer, opt: PointCloudOptions = {}): Promise<PointCloudFile> {
  if (buf.byteLength > MAX_LAS_BYTES) throw new Error(`the file is over ${MAX_LAS_BYTES / 1073741824} GB; clip it to the field first`);
  const h = readLasHeader(buf);
  if (h.count < 3) throw new Error('it has no points');
  const crs = lasCrs(h);
  const t = utmTransform(h, crs);
  const toUtm = t.exact ? t.toUtm : latticeTransform(h, t.toUtm);
  const zs = crs.vUnit;
  const maxCells = opt.maxCells ?? 4_000_000;

  // UTM extent from the header box (edges sampled, since a reprojected box bends)
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (let a = 0; a <= 8; a++) for (let b = 0; b <= 8; b++) {
    if (a > 0 && a < 8 && b > 0 && b < 8) continue;
    const [x, y] = t.toUtm(h.min[0] + ((h.max[0] - h.min[0]) * a) / 8, h.min[1] + ((h.max[1] - h.min[1]) * b) / 8);
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  }
  if (![x0, x1, y0, y1].every(Number.isFinite) || x1 - x0 <= 0 || y1 - y0 <= 0) throw new Error('its bounding box is not valid');
  if ((x1 - x0) * (y1 - y0) > 400e6) throw new Error('it covers more than 400 km²; clip it to the field first');
  const pad = 1;
  x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;

  // fine cell: about one point per cell on average, at least 10 cm
  const spacing = Math.sqrt(((x1 - x0) * (y1 - y0)) / h.count);
  let cell = Math.max(0.1, spacing);
  while (((x1 - x0) / cell) * ((y1 - y0) / cell) > maxCells) cell *= 1.25;
  cell = Math.round(cell * 100) / 100;
  const W = Math.ceil((x1 - x0) / cell), H = Math.ceil((y1 - y0) / cell);
  const gSum = new Float64Array(W * H), gN = new Uint32Array(W * H), low = new Float32Array(W * H).fill(Infinity), allN = new Uint32Array(W * H);
  let used = 0, nGround = 0;
  await eachPoint(buf, h, opt, (x, y, z, cls, wh) => {
    if (wh || NOISE.has(cls) || !Number.isFinite(z)) return;
    const [ux, uy] = toUtm(x, y);
    const i = Math.floor((ux - x0) / cell), j = Math.floor((y1 - uy) / cell);
    if (i < 0 || j < 0 || i >= W || j >= H) return;
    const k = j * W + i, zm = z * zs;
    if (zm < -1000 || zm > 9000) return;
    used++; allN[k]++;
    if (zm < low[k]) low[k] = zm;
    if (cls === GROUND) { gSum[k] += zm; gN[k]++; nGround++; }
  });
  opt.onProgress?.(1);
  if (used < 3) throw new Error('none of its points are usable (all noise or withheld?)');
  const ground = nGround >= Math.max(100, used * 0.005);

  let g: Grid = { w: W, h: H, cell, x0, yTop: y1, z: new Float32Array(W * H) };
  for (let k = 0; k < W * H; k++) g.z[k] = ground ? (gN[k] ? gSum[k] / gN[k] : NaN) : (allN[k] ? low[k] : NaN);
  let cover: Uint8Array = new Uint8Array(W * H);
  for (let k = 0; k < W * H; k++) cover[k] = allN[k] ? 1 : 0;
  // with no ground class, the lowest of about 9 points (3×3 fine cells) is far more likely to be bare soil than any one point
  if (!ground) { ({ g, cover } = blockMin(g, cover, 3)); despike(g); }
  // coarsen until most covered cells have a height (ground points are often sparse under crops)
  for (let pass = 0; pass < 6 && filled(g, cover) < 0.7 && g.w > 4 && g.h > 4; pass++) ({ g, cover } = coarsen(g, cover));
  fillHoles(g, cover, 6);
  const note = `${used.toLocaleString()} points${ground ? `, ${nGround.toLocaleString()} ground` : ', no ground class (lowest point per cell)'}, ${g.w}×${g.h} at ${g.cell.toFixed(2)} m, ${t.label}`;
  return { g, zone: t.zone, epsg: (t.north ? 32600 : 32700) + t.zone, note, points: h.count, used, ground };
}

function filled(g: Grid, cover: Uint8Array) {
  let a = 0, b = 0;
  for (let k = 0; k < cover.length; k++) if (cover[k]) { a++; if (!Number.isNaN(g.z[k])) b++; }
  return a ? b / a : 1;
}

/** Halve the resolution, averaging the cells that have heights. */
function coarsen(g: Grid, cover: Uint8Array): { g: Grid; cover: Uint8Array } {
  const W = Math.ceil(g.w / 2), H = Math.ceil(g.h / 2), z = new Float32Array(W * H), c = new Uint8Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    let s = 0, n = 0, cv = 0;
    for (let b = 0; b < 2; b++) for (let a = 0; a < 2; a++) {
      const ii = 2 * i + a, jj = 2 * j + b;
      if (ii >= g.w || jj >= g.h) continue;
      const k = jj * g.w + ii;
      cv |= cover[k];
      if (!Number.isNaN(g.z[k])) { s += g.z[k]; n++; }
    }
    z[j * W + i] = n ? s / n : NaN; c[j * W + i] = cv;
  }
  return { g: { w: W, h: H, cell: g.cell * 2, x0: g.x0, yTop: g.yTop, z }, cover: c };
}

/** Coarsen by f, keeping the lowest height in each block. */
function blockMin(g: Grid, cover: Uint8Array, f: number): { g: Grid; cover: Uint8Array } {
  const W = Math.ceil(g.w / f), H = Math.ceil(g.h / f), z = new Float32Array(W * H).fill(NaN), c = new Uint8Array(W * H);
  for (let j = 0; j < g.h; j++) for (let i = 0; i < g.w; i++) {
    const k = j * g.w + i, K = Math.floor(j / f) * W + Math.floor(i / f);
    c[K] |= cover[k];
    if (!(g.z[k] >= z[K])) z[K] = Number.isNaN(g.z[k]) ? z[K] : g.z[k];
  }
  return { g: { w: W, h: H, cell: g.cell * f, x0: g.x0, yTop: g.yTop, z }, cover: c };
}

/** Fill small gaps inside the area the points cover from their neighbours; gaps wider than about 2×passes cells stay empty. */
function fillHoles(g: Grid, cover: Uint8Array, passes: number) {
  const { w, h, z } = g;
  for (let p = 0; p < passes; p++) {
    const add: [number, number][] = [];
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
      const k = j * w + i;
      if (!Number.isNaN(z[k])) continue;
      let s = 0, n = 0;
      for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
        const ii = i + a, jj = j + b;
        if ((a || b) && ii >= 0 && jj >= 0 && ii < w && jj < h && !Number.isNaN(z[jj * w + ii])) { s += z[jj * w + ii]; n++; }
      }
      if (n >= 3 && (cover[k] || n >= 5)) add.push([k, s / n]);
    }
    if (!add.length) break;
    for (const [k, v] of add) { z[k] = v; cover[k] = 1; }
  }
}

/** Lowest-point grids catch low noise (multipath, birds' shadows in photogrammetry): pull a cell up to its neighbours' median when it sits well below all of them. */
function despike(g: Grid) {
  const { w, h, z } = g, out = z.slice(), nb: number[] = [];
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const k = j * w + i;
    if (Number.isNaN(z[k])) continue;
    nb.length = 0;
    for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) {
      const ii = i + a, jj = j + b;
      if ((a || b) && ii >= 0 && jj >= 0 && ii < w && jj < h && !Number.isNaN(z[jj * w + ii])) nb.push(z[jj * w + ii]);
    }
    if (nb.length < 4) continue;
    nb.sort((p, q) => p - q);
    if (z[k] < nb[0] - 0.3) out[k] = nb[nb.length >> 1];
  }
  z.set(out);
}

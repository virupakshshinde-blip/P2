// A north-up elevation grid in projected metres (UTM). Row 0 is the northern edge.
export interface Grid {
  w: number;
  h: number;
  cell: number; // cell size, metres
  x0: number; // easting of west edge
  yTop: number; // northing of north edge
  z: Float32Array; // elevation in metres, NaN = no data
}

export type Pt = [number, number];

export function cellCenter(g: Grid, i: number, j: number): Pt {
  return [g.x0 + (i + 0.5) * g.cell, g.yTop - (j + 0.5) * g.cell];
}

export function worldToCell(g: Grid, x: number, y: number): Pt {
  return [(x - g.x0) / g.cell - 0.5, (g.yTop - y) / g.cell - 0.5];
}

/** Bilinear sample at a projected point; NaN outside. */
export function sample(g: Grid, x: number, y: number): number {
  const [fi, fj] = worldToCell(g, x, y);
  const i = Math.floor(fi), j = Math.floor(fj);
  if (i < 0 || j < 0 || i >= g.w - 1 || j >= g.h - 1) {
    const ci = Math.round(fi), cj = Math.round(fj);
    if (ci < 0 || cj < 0 || ci >= g.w || cj >= g.h) return NaN;
    return g.z[cj * g.w + ci];
  }
  const tx = fi - i, ty = fj - j;
  const a = g.z[j * g.w + i], b = g.z[j * g.w + i + 1];
  const c = g.z[(j + 1) * g.w + i], d = g.z[(j + 1) * g.w + i + 1];
  return a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
}

export function pointInPolygon(x: number, y: number, poly: Pt[]): boolean {
  let inside = false;
  for (let k = 0, l = poly.length - 1; k < poly.length; l = k++) {
    const [xi, yi] = poly[k], [xj, yj] = poly[l];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

/** 1 for cells whose centre is inside the polygon and has data. */
export function polygonMask(g: Grid, poly: Pt[]): Uint8Array {
  const m = new Uint8Array(g.w * g.h);
  if (poly.length < 3) return m;
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      const [x, y] = cellCenter(g, i, j);
      const k = j * g.w + i;
      if (!Number.isNaN(g.z[k]) && pointInPolygon(x, y, poly)) m[k] = 1;
    }
  return m;
}

/** Shoelace area in m² (polygon in projected metres). */
export function polygonArea(poly: Pt[]): number {
  let s = 0;
  for (let k = 0, l = poly.length - 1; k < poly.length; l = k++) s += poly[l][0] * poly[k][1] - poly[k][0] * poly[l][1];
  return Math.abs(s) / 2;
}

export function stats(z: ArrayLike<number>, mask?: Uint8Array) {
  let min = Infinity, max = -Infinity, sum = 0, n = 0;
  for (let k = 0; k < z.length; k++) {
    if (mask && !mask[k]) continue;
    const v = z[k];
    if (Number.isNaN(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    n++;
  }
  return { min, max, mean: n ? sum / n : NaN, n };
}

export function decodeSample(s: { w: number; h: number; cell: number; x0: number; yTop: number; baseMm: number; data: string }): Grid {
  const bin = atob(s.data);
  const bytes = new Uint8Array(bin.length);
  for (let k = 0; k < bin.length; k++) bytes[k] = bin.charCodeAt(k);
  const u = new Uint16Array(bytes.buffer);
  const z = new Float32Array(u.length);
  for (let k = 0; k < u.length; k++) z[k] = (u[k] + s.baseMm) / 1000;
  return { w: s.w, h: s.h, cell: s.cell, x0: s.x0, yTop: s.yTop, z };
}

export const M3_TO_YD3 = 1.307950619;
export const M_TO_FT = 3.280839895;

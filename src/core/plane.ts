import { Grid, cellCenter } from './grid';

/** Design plane: z = a + sx*(x - xc) + sy*(y - yc). Slopes are m/m (east, north). */
export interface Plane {
  a: number;
  sx: number;
  sy: number;
  xc: number;
  yc: number;
}

export function planeAt(p: Plane, x: number, y: number): number {
  return p.a + p.sx * (x - p.xc) + p.sy * (y - p.yc);
}

/** Least-squares best-fit plane over masked cells. */
export function fitPlane(g: Grid, mask: Uint8Array): Plane {
  // centroid first, for numerical stability
  let n = 0, xs = 0, ys = 0;
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      if (!mask[j * g.w + i]) continue;
      const [x, y] = cellCenter(g, i, j);
      xs += x; ys += y; n++;
    }
  if (n < 3) throw new Error('Need at least 3 cells inside the boundary');
  const xc = xs / n, yc = ys / n;
  let sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0, sz = 0;
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      const k = j * g.w + i;
      if (!mask[k]) continue;
      const [x, y] = cellCenter(g, i, j);
      const dx = x - xc, dy = y - yc, z = g.z[k];
      sxx += dx * dx; syy += dy * dy; sxy += dx * dy;
      sxz += dx * z; syz += dy * z; sz += z;
    }
  const det = sxx * syy - sxy * sxy;
  const sx = det === 0 ? 0 : (sxz * syy - syz * sxy) / det;
  const sy = det === 0 ? 0 : (syz * sxx - sxz * sxy) / det;
  return { a: sz / n, sx, sy, xc, yc };
}

/** Plane with fixed slopes, passing through the mean of the masked surface. */
export function fixedSlopePlane(g: Grid, mask: Uint8Array, sx: number, sy: number): Plane {
  const p = fitPlane(g, mask);
  // mean of residual with new slopes: centroid is the same, so a = mean(z) still holds
  return { ...p, sx, sy };
}

export interface Earthwork {
  cut: number; // m³
  fill: number; // m³
  area: number; // m²
  maxCut: number; // m
  maxFill: number; // m
  cells: number;
}

export function earthwork(g: Grid, mask: Uint8Array, p: Plane, offset = 0): Earthwork {
  const ca = g.cell * g.cell;
  let cut = 0, fill = 0, maxCut = 0, maxFill = 0, cells = 0;
  for (let j = 0; j < g.h; j++) {
    const y = g.yTop - (j + 0.5) * g.cell;
    for (let i = 0; i < g.w; i++) {
      const k = j * g.w + i;
      if (!mask[k]) continue;
      const x = g.x0 + (i + 0.5) * g.cell;
      const d = g.z[k] - (planeAt(p, x, y) + offset);
      if (d > 0) { cut += d; if (d > maxCut) maxCut = d; }
      else { fill -= d; if (-d > maxFill) maxFill = -d; }
      cells++;
    }
  }
  return { cut: cut * ca, fill: fill * ca, area: cells * ca, maxCut, maxFill, cells };
}

/**
 * Shift the plane up/down so that cut = ratio × fill (ratio 1.2 leaves 20% extra cut
 * for shrinkage). Bisection on the vertical offset; cut - ratio*fill falls as the plane rises.
 */
export function balancePlane(g: Grid, mask: Uint8Array, p: Plane, ratio: number, iters = 40): { plane: Plane; work: Earthwork } {
  let lo = -50, hi = 50;
  for (let it = 0; it < iters; it++) {
    const mid = (lo + hi) / 2;
    const w = earthwork(g, mask, p, mid);
    if (w.cut - ratio * w.fill > 0) lo = mid; else hi = mid;
  }
  const off = (lo + hi) / 2;
  const plane = { ...p, a: p.a + off };
  return { plane, work: earthwork(g, mask, plane) };
}

/** Design minus existing for every cell (positive = fill), NaN outside mask. */
export function cutFillGrid(g: Grid, mask: Uint8Array, p: Plane): Float32Array {
  const out = new Float32Array(g.w * g.h).fill(NaN);
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      const k = j * g.w + i;
      if (!mask[k]) continue;
      const [x, y] = cellCenter(g, i, j);
      out[k] = planeAt(p, x, y) - g.z[k];
    }
  return out;
}

/** Slope summary: percent grade along east and north, main fall direction (degrees, 0 = north, clockwise). */
export function slopeSummary(p: Plane) {
  const mag = Math.hypot(p.sx, p.sy);
  // water flows down-gradient: direction of -grad
  const dir = (Math.atan2(-p.sx, -p.sy) * 180) / Math.PI;
  return { eastPct: p.sx * 100, northPct: p.sy * 100, fallPct: mag * 100, fallDir: (dir + 360) % 360 };
}

export function compassName(deg: number): string {
  const n = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return n[Math.round(deg / 45) % 8];
}

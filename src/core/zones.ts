import { Grid, cellCenter } from './grid';
import { Plane, Earthwork, fitPlane, fixedSlopePlane, planeAt } from './plane';

/** Direction of the strips a field is split into: 'ns' = stacked north to south, 'ew' = side by side west to east. */
export type SplitAxis = 'ns' | 'ew';

/**
 * Split the masked cells into n strips with (close to) equal cell counts.
 * Returns the zone index of every cell, or -1 outside the mask.
 */
export function zoneIds(g: Grid, mask: Uint8Array, n: number, axis: SplitAxis): Int8Array {
  const zone = new Int8Array(g.w * g.h).fill(-1);
  const keys: number[] = [];
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) if (mask[j * g.w + i]) keys.push(axis === 'ns' ? j : i);
  if (!keys.length) return zone;
  const sorted = [...keys].sort((a, b) => a - b);
  // strip limits on the row (or column) index, at count quantiles
  const cuts: number[] = [];
  for (let z = 1; z < n; z++) cuts.push(sorted[Math.min(sorted.length - 1, Math.floor((z * sorted.length) / n))]);
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      const k = j * g.w + i;
      if (!mask[k]) continue;
      const key = axis === 'ns' ? j : i;
      let z = 0;
      while (z < cuts.length && key >= cuts[z]) z++;
      zone[k] = z;
    }
  return zone;
}

export interface ZonedDesign {
  planes: Plane[]; // one per zone, already shifted by the shared balance offset
  zone: Int8Array;
  n: number;
  surface: Float32Array; // design z per cell, NaN outside
  work: Earthwork;
  /** Largest height jump (m) between neighbouring cells in different zones. */
  maxStep: number;
  /** Earthwork and area for each zone. */
  perZone: Earthwork[];
}

/** Earthwork for a design surface (z per cell) shifted by `offset`. */
export function earthworkSurface(g: Grid, mask: Uint8Array, surf: Float32Array, offset = 0): Earthwork {
  const ca = g.cell * g.cell;
  let cut = 0, fill = 0, maxCut = 0, maxFill = 0, cells = 0;
  for (let k = 0; k < surf.length; k++) {
    if (!mask[k]) continue;
    const d = g.z[k] - (surf[k] + offset);
    if (d > 0) { cut += d; if (d > maxCut) maxCut = d; }
    else { fill -= d; if (-d > maxFill) maxFill = -d; }
    cells++;
  }
  return { cut: cut * ca, fill: fill * ca, area: cells * ca, maxCut, maxFill, cells };
}

/**
 * One plane per zone (best fit, or fixed slopes through each zone's mean), then one shared
 * vertical shift for all zones so that total cut = ratio × total fill.
 */
export function designZones(
  g: Grid, mask: Uint8Array, zone: Int8Array, n: number, ratio: number,
  fixed: { sx: number; sy: number } | null = null, iters = 40, balance: 'field' | 'section' = 'field',
): ZonedDesign {
  const planes: Plane[] = [];
  for (let z = 0; z < n; z++) {
    const zm = new Uint8Array(mask.length);
    let c = 0;
    for (let k = 0; k < zm.length; k++) if (zone[k] === z) { zm[k] = 1; c++; }
    if (c < 3) throw new Error(`Zone ${z + 1} has fewer than 3 cells. Use fewer zones.`);
    planes.push(fixed ? fixedSlopePlane(g, zm, fixed.sx, fixed.sy) : fitPlane(g, zm));
  }
  const raw = new Float32Array(g.w * g.h).fill(NaN);
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      const k = j * g.w + i;
      if (zone[k] < 0) continue;
      const [x, y] = cellCenter(g, i, j);
      raw[k] = planeAt(planes[zone[k]], x, y);
    }
  const solve = (m: Uint8Array) => {
    let lo = -50, hi = 50;
    for (let it = 0; it < iters; it++) {
      const mid = (lo + hi) / 2;
      const w = earthworkSurface(g, m, raw, mid);
      if (w.cut - ratio * w.fill > 0) lo = mid; else hi = mid;
    }
    return (lo + hi) / 2;
  };
  // one shared shift, or one per section so every section balances on its own
  const offs: number[] = [];
  if (balance === 'section' && n > 1)
    for (let z = 0; z < n; z++) {
      const zm = new Uint8Array(mask.length);
      for (let k = 0; k < zm.length; k++) if (zone[k] === z && mask[k]) zm[k] = 1;
      offs.push(solve(zm));
    }
  else { const o = solve(mask); for (let z = 0; z < n; z++) offs.push(o); }
  return designFromPlanes(g, mask, zone, n, planes.map((p, z) => ({ ...p, a: p.a + offs[z] })));
}

/** A design from planes that are already set (one per section), e.g. pinned by a shared job link. */
export function designFromPlanes(g: Grid, mask: Uint8Array, zone: Int8Array, n: number, planes: Plane[]): ZonedDesign {
  const surface = new Float32Array(g.w * g.h).fill(NaN);
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      const k = j * g.w + i;
      if (zone[k] < 0) continue;
      const [x, y] = cellCenter(g, i, j);
      surface[k] = planeAt(planes[zone[k]], x, y);
    }
  let maxStep = 0;
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      const k = j * g.w + i;
      if (zone[k] < 0) continue;
      if (i + 1 < g.w && zone[k + 1] >= 0 && zone[k + 1] !== zone[k]) maxStep = Math.max(maxStep, Math.abs(surface[k] - surface[k + 1]));
      if (j + 1 < g.h && zone[k + g.w] >= 0 && zone[k + g.w] !== zone[k]) maxStep = Math.max(maxStep, Math.abs(surface[k] - surface[k + g.w]));
    }
  return {
    planes,
    zone, n, surface, work: earthworkSurface(g, mask, surface), maxStep,
    perZone: Array.from({ length: n }, (_, z) => {
      const zm = new Uint8Array(mask.length);
      for (let k = 0; k < zm.length; k++) if (zone[k] === z && mask[k]) zm[k] = 1;
      return earthworkSurface(g, zm, surface);
    }),
  };
}

/** Design minus existing (positive = fill), NaN outside mask. */
export function cutFillFromSurface(g: Grid, mask: Uint8Array, surf: Float32Array): Float32Array {
  const out = new Float32Array(g.w * g.h).fill(NaN);
  for (let k = 0; k < out.length; k++) if (mask[k]) out[k] = surf[k] - g.z[k];
  return out;
}

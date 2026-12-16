/**
 * Drainage analysis on a grid:
 *  - priority-flood depression filling (Barnes, Lehman & Mulla 2014), grid edges and no-data are outlets
 *  - D8 flow directions on an epsilon-filled surface so flats still drain
 *  - flow accumulation and ponding (depression) summaries
 */

class MinHeap {
  private k: number[] = [];
  private v: number[] = [];
  get size() { return this.k.length; }
  push(key: number, val: number) {
    const k = this.k, v = this.v;
    let i = k.length;
    k.push(key); v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p]; v[i] = v[p]; i = p;
    }
    k[i] = key; v[i] = val;
  }
  pop(): number {
    const k = this.k, v = this.v;
    const top = v[0];
    const lk = k.pop()!, lv = v.pop()!;
    const n = k.length;
    if (n > 0) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= lk) break;
        k[i] = k[c]; v[i] = v[c]; i = c;
      }
      k[i] = lk; v[i] = lv;
    }
    return top;
  }
}

const DI = [1, 1, 0, -1, -1, -1, 0, 1];
const DJ = [0, 1, 1, 1, 0, -1, -1, -1];

/** Returns the filled surface. With eps > 0 each filled cell is raised slightly above its spill neighbour. */
export function priorityFlood(z: ArrayLike<number>, w: number, h: number, eps = 0): Float64Array {
  const n = w * h;
  const f = new Float64Array(n);
  const done = new Uint8Array(n);
  const heap = new MinHeap();
  for (let k = 0; k < n; k++) f[k] = z[k];
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const k = j * w + i;
      if (Number.isNaN(f[k])) { done[k] = 1; continue; }
      let edge = i === 0 || j === 0 || i === w - 1 || j === h - 1;
      if (!edge)
        for (let d = 0; d < 8; d++) if (Number.isNaN(z[(j + DJ[d]) * w + i + DI[d]])) { edge = true; break; }
      if (edge) { heap.push(f[k], k); done[k] = 1; }
    }
  while (heap.size) {
    const c = heap.pop();
    const ci = c % w, cj = (c - ci) / w;
    for (let d = 0; d < 8; d++) {
      const ni = ci + DI[d], nj = cj + DJ[d];
      if (ni < 0 || nj < 0 || ni >= w || nj >= h) continue;
      const nk = nj * w + ni;
      if (done[nk]) continue;
      done[nk] = 1;
      if (f[nk] <= f[c]) f[nk] = f[c] + eps;
      heap.push(f[nk], nk);
    }
  }
  return f;
}

export interface Drainage {
  depth: Float32Array; // ponding depth, m (filled - existing)
  accum: Float32Array; // upslope contributing cells (including self)
  dir: Int8Array; // D8 direction index 0..7, -1 = outlet
  ponds: Pond[];
}

export interface Pond {
  id: number;
  cells: number;
  area: number; // m²
  volume: number; // m³
  maxDepth: number; // m
  ci: number; // centroid column
  cj: number; // centroid row
}

export function analyseDrainage(z: ArrayLike<number>, w: number, h: number, cell: number, minDepth = 0.02, mask?: Uint8Array): Drainage {
  const n = w * h;
  const filled = priorityFlood(z, w, h, 0);
  const fe = priorityFlood(z, w, h, 1e-5);
  const depth = new Float32Array(n);
  for (let k = 0; k < n; k++) depth[k] = Number.isNaN(z[k]) ? NaN : filled[k] - z[k];

  const dir = new Int8Array(n).fill(-1);
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const k = j * w + i;
      if (Number.isNaN(fe[k])) continue;
      let best = -1, bestS = 0;
      for (let d = 0; d < 8; d++) {
        const ni = i + DI[d], nj = j + DJ[d];
        if (ni < 0 || nj < 0 || ni >= w || nj >= h) continue;
        const nk = nj * w + ni;
        if (Number.isNaN(fe[nk])) continue;
        const s = (fe[k] - fe[nk]) / (d % 2 ? Math.SQRT2 : 1);
        if (s > bestS) { bestS = s; best = d; }
      }
      dir[k] = best;
    }

  // accumulate from high to low
  const order: number[] = [];
  for (let k = 0; k < n; k++) if (!Number.isNaN(fe[k])) order.push(k);
  order.sort((a, b) => fe[b] - fe[a]);
  const accum = new Float32Array(n);
  for (const k of order) {
    accum[k] += 1;
    const d = dir[k];
    if (d < 0) continue;
    const i = k % w, j = (k - i) / w;
    accum[(j + DJ[d]) * w + i + DI[d]] += accum[k];
  }

  // label ponds (4-connected cells deeper than minDepth)
  const label = new Int32Array(n);
  const ponds: Pond[] = [];
  const ca = cell * cell;
  for (let k0 = 0; k0 < n; k0++) {
    if (label[k0] || !(depth[k0] > minDepth) || (mask && !mask[k0])) continue;
    const id = ponds.length + 1;
    const p: Pond = { id, cells: 0, area: 0, volume: 0, maxDepth: 0, ci: 0, cj: 0 };
    const stack = [k0];
    label[k0] = id;
    while (stack.length) {
      const k = stack.pop()!;
      const i = k % w, j = (k - i) / w;
      p.cells++; p.volume += depth[k] * ca; p.ci += i; p.cj += j;
      if (depth[k] > p.maxDepth) p.maxDepth = depth[k];
      for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const ni = i + di, nj = j + dj;
        if (ni < 0 || nj < 0 || ni >= w || nj >= h) continue;
        const nk = nj * w + ni;
        if (label[nk] || !(depth[nk] > minDepth) || (mask && !mask[nk])) continue;
        label[nk] = id;
        stack.push(nk);
      }
    }
    p.area = p.cells * ca; p.ci /= p.cells; p.cj /= p.cells;
    ponds.push(p);
  }
  ponds.sort((a, b) => b.volume - a.volume);
  return { depth, accum, dir, ponds };
}

export { DI, DJ };

/**
 * Watersheds inside the field: every cell is labelled by the field outlet its water leaves through
 * (the last in-field cell on its D8 path). Basins under `minCells` get -1.
 */
export function watersheds(dir: Int8Array, w: number, h: number, mask: Uint8Array | null, minCells = 50): { basin: Int32Array; count: number } {
  const n = w * h, basin = new Int32Array(n).fill(-2);
  const outletOf = (k0: number) => {
    const path: number[] = [];
    let k = k0;
    for (let guard = 0; guard < n; guard++) {
      if (basin[k] !== -2) { const b = basin[k]; for (const q of path) basin[q] = b; return; }
      path.push(k);
      const d = dir[k];
      if (d < 0) break;
      const i = k % w, j = (k - i) / w, nk = (j + DJ[d]) * w + i + DI[d];
      if (mask && !mask[nk]) break;
      k = nk;
    }
    const b = path[path.length - 1];
    for (const q of path) basin[q] = b;
  };
  for (let k = 0; k < n; k++) if (basin[k] === -2 && (!mask || mask[k]) && dir[k] !== undefined) outletOf(k);
  const size = new Map<number, number>();
  for (let k = 0; k < n; k++) if (basin[k] >= 0 && (!mask || mask[k])) size.set(basin[k], (size.get(basin[k]) ?? 0) + 1);
  const ids = new Map<number, number>();
  [...size].sort((a, b) => b[1] - a[1]).forEach(([o, c]) => { if (c >= minCells) ids.set(o, ids.size); });
  for (let k = 0; k < n; k++) basin[k] = (!mask || mask[k]) && basin[k] >= 0 ? (ids.get(basin[k]) ?? -1) : -1;
  return { basin, count: ids.size };
}

export type EditKind = 'ditch' | 'dam' | 'culvert' | 'drain';
export interface DrainEdit { kind: EditKind; pts: [number, number][]; depth: number } // pts in grid cell coordinates (i, j)

/** Apply ditches (cut), dams (raise), culverts (open a path at the lower end's height) and drains (outlets) to a copy of z. */
export function applyEdits(z: Float32Array, w: number, h: number, edits: DrainEdit[]): Float32Array {
  const out = Float32Array.from(z);
  const cellsOn = (pts: [number, number][]) => {
    const list: number[] = [];
    for (let s = 0; s + 1 < pts.length; s++) {
      const [a, b] = [pts[s], pts[s + 1]];
      const n = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) * 2));
      for (let t = 0; t <= n; t++) {
        const i = Math.round(a[0] + ((b[0] - a[0]) * t) / n), j = Math.round(a[1] + ((b[1] - a[1]) * t) / n);
        if (i >= 0 && j >= 0 && i < w && j < h) list.push(j * w + i);
      }
    }
    if (pts.length === 1) { const [i, j] = pts[0].map(Math.round); if (i >= 0 && j >= 0 && i < w && j < h) list.push(j * w + i); }
    return list;
  };
  for (const e of edits) {
    const cells = cellsOn(e.pts);
    if (e.kind === 'drain') { for (const k of cells) out[k] = NaN; continue; }
    if (e.kind === 'culvert') {
      const lo = Math.min(...cells.map((k) => out[k]).filter(Number.isFinite));
      for (const k of cells) out[k] = Math.min(out[k], lo);
      continue;
    }
    for (const k of cells) {
      if (!Number.isFinite(out[k])) continue;
      const i = k % w, j = (k - i) / w;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const ni = i + di, nj = j + dj;
        if (ni < 0 || nj < 0 || ni >= w || nj >= h) continue;
        const nk = nj * w + ni;
        if (!Number.isFinite(z[nk])) continue;
        out[nk] = e.kind === 'ditch' ? Math.min(out[nk], z[k] - e.depth) : Math.max(out[nk], z[k] + e.depth);
      }
    }
  }
  return out;
}

export interface Outlet {
  /** Cell where the water leaves the field. */
  i: number;
  j: number;
  /** Field area (m²) that runs straight to this outlet without stopping in a low spot first. */
  area: number;
  /** All field area (m²) that ends up here, counting low spots that fill and spill. */
  total: number;
}

/**
 * Where water leaves the field, and how much of the field drains to each place. Exits closer than `mergeM`
 * are one outlet. Only outlets draining at least `minShare` of the field (and an acre) are kept, biggest first.
 * Water that first runs into a low spot deeper than `minDepth` stands there and is not counted as drained.
 */
export function fieldOutlets(d: Drainage, mask: Uint8Array, w: number, h: number, cell: number, minDepth = 0.03, mergeM = 60, minShare = 0.02): Outlet[] {
  const ca = cell * cell;
  const order: number[] = [];
  let fieldCells = 0;
  for (let k = 0; k < mask.length; k++) if (mask[k]) { order.push(k); fieldCells++; }
  // upstream cells always gather less than the cell below them, so this is a valid upstream-first order
  order.sort((a, b) => d.accum[a] - d.accum[b]);
  const dry = new Float64Array(mask.length), tot = new Float64Array(mask.length);
  const exits: number[] = [];
  for (const k of order) {
    const wet = d.depth[k] > minDepth;
    dry[k] += wet ? 0 : 1; tot[k] += 1;
    if (wet) dry[k] = 0;
    const dd = d.dir[k];
    const i = k % w, j = (k - i) / w;
    const nk = dd < 0 ? -1 : (j + DJ[dd]) * w + i + DI[dd];
    if (nk < 0 || !mask[nk]) { exits.push(k); continue; }
    tot[nk] += tot[k];
    if (d.depth[nk] <= minDepth) dry[nk] += dry[k];
  }
  exits.sort((a, b) => tot[b] - tot[a]);
  const groups: { i: number; j: number; area: number; total: number }[] = [];
  const r2 = (mergeM / cell) ** 2;
  for (const k of exits) {
    const i = k % w, j = (k - i) / w;
    const gp = groups.find((q) => (q.i - i) ** 2 + (q.j - j) ** 2 <= r2);
    if (gp) { gp.area += dry[k] * ca; gp.total += tot[k] * ca; }
    else groups.push({ i, j, area: dry[k] * ca, total: tot[k] * ca });
  }
  const min = Math.max(minShare * fieldCells * ca, 4046.86);
  return groups.filter((q) => q.area >= min).sort((a, b) => b.area - a.area);
}

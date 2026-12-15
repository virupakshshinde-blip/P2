// Optimised design surface: a smooth custom grade instead of one plane.
//
// The surface is a bilinear patchwork over a coarse grid of control points (every `spacing` metres).
// It is found by alternating three steps until they agree:
//   1. pull every control point toward the ground it covers (least squares, so least dirt moved),
//   2. limit the grade between neighbouring points to `maxSlope`,
//   3. make every point drain: walking outward from the outlet(s) in order of height, raise any point
//      that is not at least `minSlope` × distance above the neighbour it drains to.
// Step 3 runs last, so the result never holds water at a control point. A bilinear patch has its lowest
// value at a corner and is straight along its edges, so water on the finished surface can always run
// downhill along patch edges to an outlet. Finally the whole surface is shifted up or down so that
// cut = ratio × fill, which changes no grade.
import { Grid } from './grid';
import type { Earthwork } from './plane';
import { earthworkSurface } from './zones';

export interface OptOptions {
  spacing: number; // metres between control points
  minSlope: number; // m/m: least fall along every flow path
  maxSlope: number; // m/m: steepest grade allowed between control points
  outlet: 'edge' | 'lowest'; // water may leave anywhere on the field edge, or only at its lowest point
  ratio: number; // cut = ratio × fill
  iters?: number;
}

export interface OptResult {
  surface: Float32Array; // design z per cell, NaN outside the field
  work: Earthwork;
  spacing: number; // metres actually used
  nodes: number; // control points inside the field
  steepestPct: number; // steepest grade between control points, %
  flattestPct: number; // least fall along the flow paths, %
  outlet: [number, number] | null; // grid cell (i, j) of the single outlet, when there is one
  offset: number; // balance shift applied, m
}

/** Smallest-first binary heap of node ids keyed by height. */
class Heap {
  private ids: number[] = [];
  constructor(private key: Float64Array) {}
  get size() { return this.ids.length; }
  push(id: number) {
    const a = this.ids, k = this.key;
    a.push(id);
    let c = a.length - 1;
    while (c > 0) { const p = (c - 1) >> 1; if (k[a[p]] <= k[a[c]]) break; [a[p], a[c]] = [a[c], a[p]]; c = p; }
  }
  pop(): number {
    const a = this.ids, k = this.key, top = a[0], last = a.pop()!;
    if (a.length) {
      a[0] = last;
      let p = 0;
      for (;;) {
        const l = 2 * p + 1, r = l + 1;
        let m = p;
        if (l < a.length && k[a[l]] < k[a[m]]) m = l;
        if (r < a.length && k[a[r]] < k[a[m]]) m = r;
        if (m === p) break;
        [a[p], a[m]] = [a[m], a[p]]; p = m;
      }
    }
    return top;
  }
}

export function optimiseSurface(g: Grid, mask: Uint8Array, o: OptOptions): OptResult {
  if (g.w < 3 || g.h < 3) throw new Error('Field too small to optimise');
  const s = Math.max(1, Math.min(Math.round(o.spacing / g.cell), Math.floor((g.w - 1) / 2), Math.floor((g.h - 1) / 2)));
  const NX = Math.ceil((g.w - 1) / s) + 1, NY = Math.ceil((g.h - 1) / s) + 1, N = NX * NY;
  const ni = (a: number) => Math.min(a * s, g.w - 1), nj = (b: number) => Math.min(b * s, g.h - 1);

  // field cells (thinned on very big fields) with their four control points and bilinear weights
  let count = 0;
  for (let k = 0; k < mask.length; k++) if (mask[k] && !Number.isNaN(g.z[k])) count++;
  if (count < 4) throw new Error('Need more of the field inside the elevation data');
  const stride = Math.max(1, Math.ceil(count / 220_000));
  const M = Math.ceil(count / stride);
  const base = new Int32Array(M), wx = new Float32Array(M), wy = new Float32Array(M), zg = new Float32Array(M);
  let m = 0, seen = 0;
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      const k = j * g.w + i;
      if (!mask[k] || Number.isNaN(g.z[k])) continue;
      if (seen++ % stride || m >= M) continue;
      const a = Math.min(Math.floor(i / s), NX - 2), b = Math.min(Math.floor(j / s), NY - 2);
      base[m] = b * NX + a;
      wx[m] = (i - ni(a)) / (ni(a + 1) - ni(a));
      wy[m] = (j - nj(b)) / (nj(b + 1) - nj(b));
      zg[m] = g.z[k];
      m++;
    }
  const used = m;

  const z = new Float64Array(N), den = new Float64Array(N), num = new Float64Array(N);
  const corner = (c: number, q: number) => base[c] + (q & 1) + (q >> 1) * NX;
  const weight = (c: number, q: number) => ((q & 1) ? wx[c] : 1 - wx[c]) * ((q >> 1) ? wy[c] : 1 - wy[c]);
  for (let c = 0; c < used; c++)
    for (let q = 0; q < 4; q++) { const w = weight(c, q); den[corner(c, q)] += w; num[corner(c, q)] += w * zg[c]; }
  const active = new Uint8Array(N);
  let nodes = 0;
  for (let n = 0; n < N; n++) if (den[n] > 1e-6) { active[n] = 1; z[n] = num[n] / den[n]; nodes++; }

  // neighbour distances in metres (the last row/column of control points can be closer)
  const dx = (a: number) => (ni(a + 1) - ni(a)) * g.cell, dy = (b: number) => (nj(b + 1) - nj(b)) * g.cell;
  const neighbours = (n: number, f: (nb: number, d: number) => void) => {
    const a = n % NX, b = (n - a) / NX;
    if (a > 0) f(n - 1, dx(a - 1));
    if (a + 1 < NX) f(n + 1, dx(a));
    if (b > 0) f(n - NX, dy(b - 1));
    if (b + 1 < NY) f(n + NX, dy(b));
  };
  const edgeNode = new Uint8Array(N);
  for (let n = 0; n < N; n++) {
    if (!active[n]) continue;
    const a = n % NX, b = (n - a) / NX;
    let edge = a === 0 || b === 0 || a === NX - 1 || b === NY - 1;
    neighbours(n, (nb) => { if (!active[nb]) edge = true; });
    if (edge) edgeNode[n] = 1;
  }

  const fitStep = () => {
    num.fill(0);
    for (let c = 0; c < used; c++) {
      let v = 0;
      for (let q = 0; q < 4; q++) v += weight(c, q) * z[corner(c, q)];
      const r = zg[c] - v;
      for (let q = 0; q < 4; q++) num[corner(c, q)] += weight(c, q) * r;
    }
    for (let n = 0; n < N; n++) if (active[n]) z[n] += num[n] / den[n];
  };
  const smoothStep = (lambda: number) => {
    const nz = Float64Array.from(z);
    for (let n = 0; n < N; n++) {
      if (!active[n]) continue;
      let s2 = 0, c = 0;
      neighbours(n, (nb) => { if (active[nb]) { s2 += z[nb]; c++; } });
      if (c) nz[n] = z[n] + lambda * (s2 / c - z[n]);
    }
    z.set(nz);
  };
  const clampStep = () => {
    for (let n = 0; n < N; n++) {
      if (!active[n]) continue;
      const a = n % NX, b = (n - a) / NX;
      const pair = (nb: number, d: number) => {
        if (!active[nb]) return;
        const lim = o.maxSlope * d, diff = z[nb] - z[n];
        if (Math.abs(diff) <= lim) return;
        const ex = ((Math.abs(diff) - lim) / 2) * Math.sign(diff);
        z[n] += ex; z[nb] -= ex;
      };
      if (a + 1 < NX) pair(n + 1, dx(a));
      if (b + 1 < NY) pair(n + NX, dy(b));
    }
  };
  let outletNode = -1;
  const parent = new Int32Array(N);
  const drainStep = () => {
    const done = new Uint8Array(N), heap = new Heap(z);
    parent.fill(-1);
    outletNode = -1;
    if (o.outlet === 'lowest') {
      for (let n = 0; n < N; n++) if (edgeNode[n] && (outletNode < 0 || z[n] < z[outletNode])) outletNode = n;
      if (outletNode >= 0) { done[outletNode] = 1; heap.push(outletNode); }
    } else for (let n = 0; n < N; n++) if (edgeNode[n]) { done[n] = 1; heap.push(n); }
    while (heap.size) {
      const n = heap.pop();
      neighbours(n, (nb, d) => {
        if (!active[nb] || done[nb]) return;
        const need = z[n] + o.minSlope * d;
        if (z[nb] < need) z[nb] = need;
        done[nb] = 1; parent[nb] = n;
        heap.push(nb);
      });
    }
  };

  const iters = o.iters ?? 30;
  for (let it = 0; it < iters; it++) {
    fitStep(); fitStep();
    smoothStep(0.15);
    for (let p = 0; p < 3; p++) clampStep();
    drainStep();
  }

  // control points outside the field: copy a neighbour so patches at the edge stay sensible
  for (let pass = 0; pass < 3; pass++)
    for (let n = 0; n < N; n++) {
      if (active[n] || den[n] < 0) continue;
      let s2 = 0, c = 0;
      neighbours(n, (nb) => { if (active[nb] || den[nb] < 0) { s2 += z[nb]; c++; } });
      if (c) { z[n] = s2 / c; den[n] = -1; }
    }

  const surface = new Float32Array(g.w * g.h).fill(NaN);
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      const k = j * g.w + i;
      if (!mask[k]) continue;
      const a = Math.min(Math.floor(i / s), NX - 2), b = Math.min(Math.floor(j / s), NY - 2), n = b * NX + a;
      const tx = (i - ni(a)) / (ni(a + 1) - ni(a)), ty = (j - nj(b)) / (nj(b + 1) - nj(b));
      surface[k] = (1 - tx) * (1 - ty) * z[n] + tx * (1 - ty) * z[n + 1] + (1 - tx) * ty * z[n + NX] + tx * ty * z[n + NX + 1];
    }

  // balance: one shift for the whole surface
  let lo = -50, hi = 50;
  for (let it = 0; it < 44; it++) {
    const mid = (lo + hi) / 2, w = earthworkSurface(g, mask, surface, mid);
    if (w.cut - o.ratio * w.fill > 0) lo = mid; else hi = mid;
  }
  const offset = (lo + hi) / 2;
  for (let k = 0; k < surface.length; k++) if (!Number.isNaN(surface[k])) surface[k] += offset;

  let steep = 0, flat = Infinity;
  for (let n = 0; n < N; n++) {
    if (!active[n]) continue;
    const a = n % NX, b = (n - a) / NX;
    if (a + 1 < NX && active[n + 1]) steep = Math.max(steep, Math.abs(z[n + 1] - z[n]) / dx(a));
    if (b + 1 < NY && active[n + NX]) steep = Math.max(steep, Math.abs(z[n + NX] - z[n]) / dy(b));
    const p = parent[n];
    if (p >= 0) {
      const d = Math.abs(p - n) === 1 ? dx(Math.min(p, n) % NX) : dy(Math.floor(Math.min(p, n) / NX));
      flat = Math.min(flat, (z[n] - z[p]) / d);
    }
  }
  const oa = outletNode >= 0 ? outletNode % NX : -1;
  return {
    surface, work: earthworkSurface(g, mask, surface), spacing: s * g.cell, nodes,
    steepestPct: steep * 100, flattestPct: Number.isFinite(flat) ? flat * 100 : 0,
    outlet: outletNode >= 0 ? [ni(oa), nj((outletNode - oa) / NX)] : null, offset,
  };
}

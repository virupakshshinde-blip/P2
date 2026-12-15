// Subsurface (tile) drainage: a main you draw, laterals at a set spacing on both sides,
// pipe depth kept at the set cover but never flatter than the minimum grade, pipes sized for the
// drainage coefficient with Manning's equation, and a cost from a per-size price list.
import { Grid, Pt, sample, pointInPolygon } from './grid';

export interface TileSpec {
  spacing: number; // m between laterals
  depth: number; // m of cover to the pipe invert
  minGrade: number; // m/m
  dcMmDay: number; // drainage coefficient, mm/day
  n: number; // Manning's n of the pipe (corrugated PE ~0.015)
  lateralMm: number; // lateral pipe size, mm
}

export const PIPE_SIZES_IN = [4, 5, 6, 8, 10, 12, 15, 18, 24, 30];

export interface TileRun {
  kind: 'main' | 'lateral';
  pts: Pt[];
  length: number;
  sizeIn: number; // nominal diameter
  invertStart: number; // m (upstream end)
  invertEnd: number;
  maxCover: number; // deepest ground-to-invert, m
}

export interface TileLayout {
  runs: TileRun[];
  outlet: Pt;
  outletInvert: number;
  drainedArea: number; // m²
  peakFlow: number; // m³/s at the outlet
  lengthBySize: Map<number, number>; // inches -> m
}

/** Full-pipe capacity (m³/s) of a circular pipe, Manning: Q = 0.312/n · D^(8/3) · S^(1/2). */
export const pipeCapacity = (dM: number, slope: number, n: number) => (0.312 / n) * Math.pow(dM, 8 / 3) * Math.sqrt(Math.max(slope, 1e-5));

export function sizeFor(q: number, slope: number, n: number): number {
  for (const s of PIPE_SIZES_IN) if (pipeCapacity(s * 0.0254, slope, n) >= q) return s;
  return PIPE_SIZES_IN[PIPE_SIZES_IN.length - 1];
}

function rayToEdge(p: Pt, u: Pt, poly: Pt[]): number {
  let best = Infinity;
  for (let a = 0, b = poly.length - 1; a < poly.length; b = a++) {
    const [x1, y1] = poly[b], [x2, y2] = poly[a];
    const ex = x2 - x1, ey = y2 - y1;
    const den = u[0] * ey - u[1] * ex;
    if (Math.abs(den) < 1e-12) continue;
    const t = ((x1 - p[0]) * ey - (y1 - p[1]) * ex) / den;
    const s = ((x1 - p[0]) * u[1] - (y1 - p[1]) * u[0]) / den;
    if (t > 1e-6 && s >= 0 && s <= 1 && t < best) best = t;
  }
  return best;
}

/** Lay pipe inverts from the upstream end: at cover depth where the ground allows, but always falling at least minGrade. */
function inverts(g: Grid, pts: Pt[], depth: number, minGrade: number, startMax = Infinity) {
  const step = Math.max(1, g.cell);
  const out: { d: number; inv: number; ground: number }[] = [];
  let prev = NaN, dist = 0;
  for (let s = 0; s + 1 < pts.length; s++) {
    const [ax, ay] = pts[s], [bx, by] = pts[s + 1];
    const L = Math.hypot(bx - ax, by - ay), n = Math.max(1, Math.ceil(L / step));
    for (let k = s === 0 ? 0 : 1; k <= n; k++) {
      const x = ax + ((bx - ax) * k) / n, y = ay + ((by - ay) * k) / n;
      const d = dist + (L * k) / n;
      const gz = sample(g, x, y);
      let inv = (Number.isNaN(gz) ? prev : gz - depth);
      if (Number.isNaN(prev)) inv = Math.min(inv, startMax);
      else inv = Math.min(inv, prev - minGrade * (d - out[out.length - 1].d));
      out.push({ d, inv, ground: gz });
      prev = inv;
    }
    dist += L;
  }
  return out;
}

export function tileLayout(g: Grid, boundary: Pt[], main: Pt[], spec: TileSpec): TileLayout | null {
  if (main.length < 2 || boundary.length < 3) return null;
  // the outlet is the lower end of the main; the main is laid from the upper end
  const z0 = sample(g, main[0][0], main[0][1]), z1 = sample(g, main[main.length - 1][0], main[main.length - 1][1]);
  const m = !(z1 > z0) ? main : [...main].reverse();
  const dc = spec.dcMmDay / 1000 / 86400;
  // laterals: every `spacing` along the main, both sides, to the field edge
  type Lat = { pts: Pt[]; at: number; length: number };
  const lats: Lat[] = [];
  let along = 0;
  for (let s = 0; s + 1 < m.length; s++) {
    const [ax, ay] = m[s], [bx, by] = m[s + 1];
    const L = Math.hypot(bx - ax, by - ay);
    if (L < 1e-6) continue;
    const ux = (bx - ax) / L, uy = (by - ay) / L;
    const first = Math.ceil((along + spec.spacing / 2) / spec.spacing) * spec.spacing - along - spec.spacing / 2;
    for (let t = Math.max(0, first); t <= L; t += spec.spacing) {
      const p: Pt = [ax + ux * t, ay + uy * t];
      if (!pointInPolygon(p[0], p[1], boundary)) continue;
      for (const sgn of [1, -1]) {
        const dir: Pt = [-uy * sgn, ux * sgn];
        const reach = rayToEdge(p, dir, boundary);
        if (!Number.isFinite(reach) || reach < spec.spacing / 2) continue;
        const end: Pt = [p[0] + dir[0] * (reach - 1), p[1] + dir[1] * (reach - 1)];
        lats.push({ pts: [end, p], at: along + t, length: reach - 1 });
      }
    }
    along += L;
  }
  const runs: TileRun[] = [];
  const lengthBySize = new Map<number, number>();
  const add = (sz: number, len: number) => lengthBySize.set(sz, (lengthBySize.get(sz) ?? 0) + len);
  const latSize = Math.round(spec.lateralMm / 25.4);
  const junction: { at: number; inv: number; area: number }[] = [];
  for (const l of lats) {
    const iv = inverts(g, l.pts, spec.depth, spec.minGrade);
    if (!iv.length) continue;
    const maxCover = Math.max(...iv.map((q) => (Number.isNaN(q.ground) ? 0 : q.ground - q.inv)));
    runs.push({ kind: 'lateral', pts: l.pts, length: l.length, sizeIn: latSize, invertStart: iv[0].inv, invertEnd: iv[iv.length - 1].inv, maxCover });
    add(latSize, l.length);
    junction.push({ at: l.at, inv: iv[iv.length - 1].inv, area: l.length * spec.spacing });
  }
  // main: below every lateral that joins it, falling at least minGrade, sized for the area above each point
  const ivm = inverts(g, m, spec.depth, spec.minGrade);
  junction.sort((a, b) => a.at - b.at);
  let ji = 0, areaAbove = 0, lowest = Infinity;
  const mainSizes: { d: number; size: number }[] = [];
  for (let k = 0; k < ivm.length; k++) {
    while (ji < junction.length && junction[ji].at <= ivm[k].d + 1e-6) { lowest = Math.min(lowest, junction[ji].inv - 0.05); areaAbove += junction[ji].area; ji++; }
    if (k > 0) ivm[k].inv = Math.min(ivm[k].inv, ivm[k - 1].inv - spec.minGrade * (ivm[k].d - ivm[k - 1].d));
    if (ivm[k].inv > lowest) ivm[k].inv = lowest;
    const slope = k > 0 ? (ivm[k - 1].inv - ivm[k].inv) / Math.max(1e-6, ivm[k].d - ivm[k - 1].d) : spec.minGrade;
    mainSizes.push({ d: ivm[k].d, size: sizeFor(areaAbove * dc, Math.max(slope, spec.minGrade), spec.n) });
  }
  // split the main into runs of one size
  const pointAt = (d: number): Pt => {
    let acc = 0;
    for (let s = 1; s < m.length; s++) {
      const L = Math.hypot(m[s][0] - m[s - 1][0], m[s][1] - m[s - 1][1]);
      if (acc + L >= d) { const t = (d - acc) / L; return [m[s - 1][0] + (m[s][0] - m[s - 1][0]) * t, m[s - 1][1] + (m[s][1] - m[s - 1][1]) * t]; }
      acc += L;
    }
    return m[m.length - 1];
  };
  let startK = 0;
  for (let k = 1; k <= mainSizes.length; k++) {
    if (k < mainSizes.length && mainSizes[k].size === mainSizes[startK].size) continue;
    const d0 = ivm[startK].d, d1 = ivm[k - 1].d;
    const len = d1 - d0;
    if (len > 0) {
      const pts: Pt[] = [pointAt(d0)];
      let acc = 0;
      for (let s = 1; s < m.length; s++) { acc += Math.hypot(m[s][0] - m[s - 1][0], m[s][1] - m[s - 1][1]); if (acc > d0 && acc < d1) pts.push(m[s]); }
      pts.push(pointAt(d1));
      const seg = ivm.slice(startK, k);
      runs.push({ kind: 'main', pts, length: len, sizeIn: mainSizes[startK].size, invertStart: ivm[startK].inv, invertEnd: ivm[k - 1].inv, maxCover: Math.max(...seg.map((q) => (Number.isNaN(q.ground) ? 0 : q.ground - q.inv))) });
      add(mainSizes[startK].size, len);
    }
    startK = k;
  }
  const last = ivm[ivm.length - 1];
  return { runs, outlet: m[m.length - 1], outletInvert: last.inv, drainedArea: junction.reduce((s, j) => s + j.area, 0), peakFlow: areaAbove * dc, lengthBySize };
}

/** Example installed prices per foot by size (USD). Edit to your contractor's sheet. */
export const EXAMPLE_PRICE_PER_FT: Record<number, number> = { 4: 1.1, 5: 1.5, 6: 2.0, 8: 3.4, 10: 5.2, 12: 7.4, 15: 11, 18: 15.5, 24: 27, 30: 42 };

export function tileCost(lay: TileLayout, pricePerFt: Record<number, number>, installPerFt: number) {
  let pipe = 0, install = 0;
  for (const [sz, m] of lay.lengthBySize) { const ft = m / 0.3048; pipe += ft * (pricePerFt[sz] ?? 0); install += ft * installPerFt; }
  return { pipe, install, total: pipe + install };
}

export function tileGeoJson(lay: TileLayout, toLonLat: (p: Pt) => Pt): string {
  return JSON.stringify({
    type: 'FeatureCollection',
    features: lay.runs.map((r) => ({
      type: 'Feature',
      properties: { kind: r.kind, size_in: r.sizeIn, length_m: +r.length.toFixed(1), invert_start_m: +r.invertStart.toFixed(3), invert_end_m: +r.invertEnd.toFixed(3) },
      geometry: { type: 'LineString', coordinates: r.pts.map(toLonLat).map(([x, y]) => [+x.toFixed(7), +y.toFixed(7)]) },
    })),
  });
}

// Before/after progress check: as-built heights measured after work, compared with the design,
// to show what cut and fill is still left to move.
import type { Grid } from './grid';
import { sample } from './grid';
import { idwGrid, SurveyPoint } from './survey';

/** One as-built height, in the field's UTM metres. */
export interface AsBuilt extends SurveyPoint {
  /** Height accuracy in metres, when the receiver gave one. */
  zAcc?: number;
  id?: string;
}

export interface PointCheck {
  x: number;
  y: number;
  /** As-built height after any datum shift. */
  z: number;
  id?: string;
  /** Ground before work (the elevation the design was made on). */
  original: number;
  design: number;
  /** Design minus as-built: positive = fill still needed, negative = cut still left. */
  remaining: number;
  /** Design minus original: what the plan asked for at this spot. */
  planned: number;
  status: 'ongrade' | 'cut' | 'fill' | 'overcut' | 'overfill' | 'outside';
  /** Share of the planned move done here (0..1+), NaN where the plan barely moves the ground. */
  done: number;
}

export interface ProgressStats {
  n: number;
  inField: number;
  onGrade: number;
  cutLeft: number;
  fillLeft: number;
  /** Dug below grade or built above it. */
  over: number;
  /** Fraction of the field within reach of a measured point. */
  coverage: number;
  checkedArea: number;
  /** Bank volumes (m³) over the checked area only. */
  plannedCut: number;
  plannedFill: number;
  remCut: number;
  remFill: number;
  /** 0..1, NaN when the plan has nothing to move there. */
  pctCut: number;
  pctFill: number;
  pctAll: number;
  maxCutLeft: number;
  maxFillLeft: number;
  radius: number;
  tol: number;
  offset: number;
}

export interface ProgressResult {
  points: PointCheck[];
  /** Design minus as-built per cell (same sign as the cut/fill layer), NaN where nothing was measured. */
  remaining: Float32Array;
  stats: ProgressStats;
}

export interface ProgressOpts {
  /** On-grade tolerance, metres. */
  tol: number;
  /** Added to every as-built height (datum shift), metres. */
  offset?: number;
  /** How far each measured point speaks for, metres. Default: from the point spacing. */
  radius?: number;
}

/** Median distance to the nearest other point (O(n²), fine for field shots and small surveys up to a few thousand). */
export function medianSpacing(pts: { x: number; y: number }[]): number {
  if (pts.length < 2) return NaN;
  const step = Math.max(1, Math.floor(pts.length / 2000));
  const d: number[] = [];
  for (let a = 0; a < pts.length; a += step) {
    let best = Infinity;
    for (let b = 0; b < pts.length; b++) if (a !== b) best = Math.min(best, Math.hypot(pts[a].x - pts[b].x, pts[a].y - pts[b].y));
    if (Number.isFinite(best)) d.push(best);
  }
  d.sort((p, q) => p - q);
  return d[Math.floor(d.length / 2)];
}

/** Default reach of a point: 1.5× the typical spacing, at least 3 cells, at most 60 m. */
export function defaultRadius(pts: { x: number; y: number }[], cell: number): number {
  const s = medianSpacing(pts);
  return Math.min(60, Math.max(3 * cell, Number.isFinite(s) ? 1.5 * s : 20));
}

/**
 * Datum shift that makes as-built heights agree with the original ground where no work was planned:
 * points outside the field, else points where the plan moves less than `tol`.
 * Phone GPS gives heights above the WGS84 ellipsoid, tens of metres off lidar heights, so this matters.
 */
export function autoOffset(g: Grid, mask: Uint8Array, surface: Float32Array, pts: AsBuilt[], tol: number): { offset: number; n: number; from: 'outside' | 'untouched' } | null {
  const outside: number[] = [], untouched: number[] = [];
  const D = { ...g, z: surface };
  for (const p of pts) {
    const o = sample(g, p.x, p.y);
    if (!Number.isFinite(o)) continue;
    const k = cellIndex(g, p.x, p.y);
    if (k < 0 || !mask[k]) { outside.push(o - p.z); continue; }
    const d = sample(D, p.x, p.y);
    if (Number.isFinite(d) && Math.abs(d - o) < tol) untouched.push(o - p.z);
  }
  const med = (v: number[]) => { const s = [...v].sort((a, b) => a - b); return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
  if (outside.length) return { offset: med(outside), n: outside.length, from: 'outside' };
  if (untouched.length >= 3) return { offset: med(untouched), n: untouched.length, from: 'untouched' };
  return null;
}

function cellIndex(g: Grid, x: number, y: number): number {
  const i = Math.floor((x - g.x0) / g.cell), j = Math.floor((g.yTop - y) / g.cell);
  return i < 0 || j < 0 || i >= g.w || j >= g.h ? -1 : j * g.w + i;
}

/**
 * Compare as-built points with the design.
 * Between points, the remaining map keeps the plan's own detail: it interpolates how far the ground has moved
 * (as-built minus original) and takes that off what the plan asked for in each cell. Untouched areas then show
 * the full planned cut/fill, and finished areas come out near zero.
 */
export function checkProgress(g: Grid, mask: Uint8Array, surface: Float32Array, raw: AsBuilt[], opts: ProgressOpts): ProgressResult {
  const tol = opts.tol, offset = opts.offset ?? 0;
  const D = { ...g, z: surface };
  const points: PointCheck[] = [];
  const moved: SurveyPoint[] = [];
  for (const p of raw) {
    const z = p.z + offset;
    const original = sample(g, p.x, p.y), design = sample(D, p.x, p.y);
    const k = cellIndex(g, p.x, p.y);
    const inside = k >= 0 && !!mask[k] && Number.isFinite(original) && Number.isFinite(design);
    if (!inside) {
      points.push({ x: p.x, y: p.y, z, id: p.id, original, design: NaN, remaining: NaN, planned: NaN, status: 'outside', done: NaN });
      continue;
    }
    const remaining = design - z, planned = design - original;
    let status: PointCheck['status'] = Math.abs(remaining) <= tol ? 'ongrade' : remaining > 0 ? 'fill' : 'cut';
    if (status === 'fill' && planned < -tol) status = 'overcut';
    else if (status === 'cut' && planned > tol) status = 'overfill';
    const done = Math.abs(planned) > tol ? (z - original) / (design - original) : NaN;
    points.push({ x: p.x, y: p.y, z, id: p.id, original, design, remaining, planned, status, done });
    moved.push({ x: p.x, y: p.y, z: z - original });
  }
  const inPts = points.filter((q) => q.status !== 'outside');
  const radius = opts.radius ?? defaultRadius(inPts, g.cell);
  const remaining = new Float32Array(g.w * g.h).fill(NaN);
  let checked = 0, total = 0, plannedCut = 0, plannedFill = 0, remCut = 0, remFill = 0, maxCutLeft = 0, maxFillLeft = 0;
  const a = g.cell * g.cell;
  if (moved.length) {
    const mv = idwGrid(moved, { w: g.w, h: g.h, cell: g.cell, x0: g.x0, yTop: g.yTop }, radius);
    for (let k = 0; k < remaining.length; k++) {
      if (!mask[k] || !Number.isFinite(g.z[k]) || !Number.isFinite(surface[k])) continue;
      total++;
      const m = mv.z[k];
      if (!Number.isFinite(m)) continue;
      checked++;
      const plan = surface[k] - g.z[k], rem = plan - m;
      remaining[k] = rem;
      // spots the plan moves by less than the tolerance are on grade already: they count neither way
      if (plan < -tol) plannedCut -= plan * a; else if (plan > tol) plannedFill += plan * a;
      // inside tolerance counts as done, so a finished field reads 100% rather than 97%
      if (rem < -tol) { remCut -= rem * a; maxCutLeft = Math.max(maxCutLeft, -rem); }
      else if (rem > tol) { remFill += rem * a; maxFillLeft = Math.max(maxFillLeft, rem); }
      if (Math.abs(plan) <= tol && Math.abs(rem) > tol) { if (rem < 0) plannedCut -= rem * a; else plannedFill += rem * a; } // ground pushed off grade where none was planned
    }
  } else {
    for (let k = 0; k < remaining.length; k++) if (mask[k] && Number.isFinite(g.z[k]) && Number.isFinite(surface[k])) total++;
  }
  const pct = (left: number, plan: number) => (plan > a * tol ? Math.max(0, Math.min(1, 1 - left / plan)) : NaN);
  const stats: ProgressStats = {
    n: points.length,
    inField: inPts.length,
    onGrade: inPts.filter((q) => q.status === 'ongrade').length,
    cutLeft: inPts.filter((q) => q.status === 'cut').length,
    fillLeft: inPts.filter((q) => q.status === 'fill').length,
    over: inPts.filter((q) => q.status === 'overcut' || q.status === 'overfill').length,
    coverage: total ? checked / total : 0,
    checkedArea: checked * a,
    plannedCut, plannedFill, remCut, remFill,
    pctCut: pct(remCut, plannedCut),
    pctFill: pct(remFill, plannedFill),
    pctAll: pct(remCut + remFill, plannedCut + plannedFill),
    maxCutLeft, maxFillLeft, radius, tol, offset,
  };
  return { points, remaining, stats };
}

export const STATUS_TEXT: Record<PointCheck['status'], string> = {
  ongrade: 'on grade', cut: 'cut left', fill: 'fill left', overcut: 'cut too deep', overfill: 'filled too high', outside: 'outside field',
};

export function progressCsv(r: ProgressResult, epsg: number, toLonLat: (x: number, y: number) => [number, number]): string {
  const f = (v: number, d: number) => (Number.isFinite(v) ? v.toFixed(d) : '');
  return [
    'id,lat,lon,easting_m,northing_m,epsg,asbuilt_m,original_m,design_m,remaining_m,planned_m,pct_done,status',
    ...r.points.map((p, n) => {
      const [lon, lat] = toLonLat(p.x, p.y);
      return [JSON.stringify(p.id ?? String(n + 1)), f(lat, 7), f(lon, 7), f(p.x, 2), f(p.y, 2), epsg, f(p.z, 3), f(p.original, 3), f(p.design, 3), f(p.remaining, 3), f(p.planned, 3),
        Number.isFinite(p.done) ? Math.round(p.done * 100) : '', STATUS_TEXT[p.status]].join(',');
    }),
  ].join('\n');
}

/**
 * Average recent GPS heights, weighted by 1/accuracy², over the last `windowMs`.
 * Only samples taken within `jumpM` of the newest position count, so walking to the next spot starts a fresh average.
 */
export function averageHeight(samples: { z: number; acc: number; t: number; x?: number; y?: number }[], windowMs = 8000, jumpM = 1): { z: number; acc: number } | null {
  if (!samples.length) return null;
  const last = samples[samples.length - 1];
  let sw = 0, sz = 0, n = 0, best = Infinity;
  for (const s of samples) {
    if (last.t - s.t > windowMs || !Number.isFinite(s.z)) continue;
    if (s.x !== undefined && last.x !== undefined && Math.hypot(s.x - last.x, (s.y ?? 0) - (last.y ?? 0)) > jumpM) continue;
    const acc = Math.max(0.01, Number.isFinite(s.acc) ? s.acc : 10);
    const w = 1 / acc ** 2;
    sw += w; sz += s.z * w; n++; best = Math.min(best, acc);
  }
  if (!n) return null;
  // GPS height errors are strongly correlated over seconds: credit at most 2x from averaging
  return { z: sz / sw, acc: Math.max(best / 2, Math.sqrt(1 / sw) * Math.sqrt(n) / Math.min(Math.sqrt(n), 2)) };
}

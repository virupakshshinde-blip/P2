import { Grid } from './grid';
import { balancePlane, fitPlane, fixedSlopePlane, Plane, Earthwork } from './plane';
import { designZones } from './zones';

/** Published vertical accuracy (non-vegetated RMSEz, metres) for USGS lidar quality levels. */
export const QL_RMSE: Record<string, number> = { 'QL 0': 0.05, 'QL 1': 0.1, 'QL 2': 0.1, 'QL 3': 0.2, Survey: 0.03, HRDEM: 0.15, 'Global DEM': 3, Unknown: 0.15 };

export function mulberry32(seed: number) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussian(rand: () => number) {
  let u = 0;
  while (u === 0) u = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rand());
}

/**
 * Spatially correlated noise: Gaussian values on a coarse lattice (spacing = corrLen),
 * bilinearly interpolated to the grid, rescaled to the target standard deviation.
 */
export function correlatedNoise(w: number, h: number, cell: number, sigma: number, corrLen: number, rand: () => number): Float32Array {
  const step = Math.max(1, Math.round(corrLen / cell));
  const cw = Math.ceil(w / step) + 2, ch = Math.ceil(h / step) + 2;
  const coarse = new Float32Array(cw * ch);
  for (let k = 0; k < coarse.length; k++) coarse[k] = gaussian(rand);
  const out = new Float32Array(w * h);
  let ss = 0;
  for (let j = 0; j < h; j++) {
    const fj = j / step, j0 = Math.floor(fj), ty = fj - j0;
    for (let i = 0; i < w; i++) {
      const fi = i / step, i0 = Math.floor(fi), tx = fi - i0;
      const a = coarse[j0 * cw + i0], b = coarse[j0 * cw + i0 + 1];
      const c = coarse[(j0 + 1) * cw + i0], d = coarse[(j0 + 1) * cw + i0 + 1];
      const v = a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
      out[j * w + i] = v;
      ss += v * v;
    }
  }
  const s = Math.sqrt(ss / (w * h)) || 1;
  for (let k = 0; k < out.length; k++) out[k] *= sigma / s;
  return out;
}

export interface Band {
  runs: number;
  cutMean: number;
  cutP05: number;
  cutP95: number;
  fillP05: number;
  fillP95: number;
  sigma: number;
}

export interface BandOptions {
  rmse: number; // total vertical RMSE, m
  corrLen?: number; // correlation length of the error, m (default 30)
  correlatedShare?: number; // share of variance that is spatially correlated (default 0.8; lidar DEM error is mostly in patches)
  runs?: number;
  seed?: number;
  /** Split into zones (multi-plane design); each run refits every zone. */
  zones?: { zone: Int8Array; n: number; balance?: 'field' | 'section' } | null;
  fixedSlopes?: { sx: number; sy: number } | null;
  /** Any other design method: returns the balanced earthwork for a (perturbed) ground. */
  solve?: (g: Grid) => Earthwork;
}

function pct(sorted: number[], p: number) {
  const k = (sorted.length - 1) * p;
  const lo = Math.floor(k), hi = Math.ceil(k);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (k - lo);
}

/**
 * Monte Carlo error band on cut/fill volumes. Each run perturbs the surface with
 * lidar-like error, refits and rebalances the design, and records the volumes.
 * A constant bias does not change balanced volumes, so only random and correlated error is simulated.
 */
export function volumeBand(g: Grid, mask: Uint8Array, ratio: number, opt: BandOptions): Band {
  const runs = opt.runs ?? 30;
  const corrLen = opt.corrLen ?? 30;
  const share = opt.correlatedShare ?? 0.8;
  const rand = mulberry32(opt.seed ?? 42);
  const sCorr = opt.rmse * Math.sqrt(share), sWhite = opt.rmse * Math.sqrt(1 - share);
  const solve = (gr: Grid) => {
    if (opt.solve) return opt.solve(gr);
    if (opt.zones && opt.zones.n > 1) return designZones(gr, mask, opt.zones.zone, opt.zones.n, ratio, opt.fixedSlopes ?? null, 32, opt.zones.balance ?? 'field').work;
    const p: Plane = opt.fixedSlopes ? fixedSlopePlane(gr, mask, opt.fixedSlopes.sx, opt.fixedSlopes.sy) : fitPlane(gr, mask);
    return balancePlane(gr, mask, p, ratio, 32).work;
  };
  const cuts: number[] = [], fills: number[] = [];
  const z2 = new Float32Array(g.z.length);
  const g2: Grid = { ...g, z: z2 };
  for (let r = 0; r < runs; r++) {
    const corr = correlatedNoise(g.w, g.h, g.cell, sCorr, corrLen, rand);
    for (let k = 0; k < z2.length; k++) z2[k] = g.z[k] + corr[k] + sWhite * gaussian(rand);
    const work = solve(g2);
    cuts.push(work.cut);
    fills.push(work.fill);
  }
  cuts.sort((a, b) => a - b);
  fills.sort((a, b) => a - b);
  // Added noise also roughens the surface, which inflates every run's volumes a little.
  // So we keep the spread of the runs but centre it on the estimate from the unperturbed surface.
  const base = solve(g);
  const cutMean = cuts.reduce((s, v) => s + v, 0) / runs;
  const fillMean = fills.reduce((s, v) => s + v, 0) / runs;
  return {
    runs,
    cutMean: base.cut,
    cutP05: Math.max(0, base.cut + pct(cuts, 0.05) - cutMean),
    cutP95: base.cut + pct(cuts, 0.95) - cutMean,
    fillP05: Math.max(0, base.fill + pct(fills, 0.05) - fillMean),
    fillP95: base.fill + pct(fills, 0.95) - fillMean,
    sigma: opt.rmse,
  };
}

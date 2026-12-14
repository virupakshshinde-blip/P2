/**
 * Simple rain-and-runoff cellular model (not a full shallow-water solver).
 * Each step: add rain, remove infiltration, then move water between 4-neighbours in
 * proportion to the water-surface head difference. Water leaving the grid edge is counted as runoff.
 * Mass is conserved: rain = stored + infiltrated + runoff.
 */
export interface RainState {
  w: number;
  h: number;
  cell: number;
  z: Float32Array;
  water: Float32Array; // depth, m
  rained: number; // m³
  infiltrated: number; // m³
  runoff: number; // m³
  time: number; // s
}

export function createRain(z: Float32Array, w: number, h: number, cell: number): RainState {
  return { w, h, cell, z, water: new Float32Array(w * h), rained: 0, infiltrated: 0, runoff: 0, time: 0 };
}

/** Downsample a grid by an integer factor (mean of valid cells). */
export function downsample(z: Float32Array, w: number, h: number, f: number) {
  const W = Math.floor(w / f), H = Math.floor(h / f);
  const out = new Float32Array(W * H);
  for (let j = 0; j < H; j++)
    for (let i = 0; i < W; i++) {
      let s = 0, n = 0;
      for (let b = 0; b < f; b++)
        for (let a = 0; a < f; a++) {
          const v = z[(j * f + b) * w + i * f + a];
          if (!Number.isNaN(v)) { s += v; n++; }
        }
      out[j * W + i] = n ? s / n : NaN;
    }
  return { z: out, w: W, h: H };
}

/**
 * Advance the model.
 * @param rainRate  m/s (25 mm/h = 6.94e-6)
 * @param infilRate m/s
 */
export function stepRain(s: RainState, dt: number, rainRate: number, infilRate: number, alpha = 0.2) {
  const { w, h, z, water } = s;
  const ca = s.cell * s.cell;
  const n = w * h;
  const delta = new Float32Array(n);
  let rained = 0, inf = 0, runoff = 0;
  for (let k = 0; k < n; k++) {
    if (Number.isNaN(z[k])) continue;
    water[k] += rainRate * dt;
    rained += rainRate * dt;
    const loss = Math.min(water[k], infilRate * dt);
    water[k] -= loss;
    inf += loss;
  }
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const k = j * w + i;
      const wk = water[k];
      if (!(wk > 0) || Number.isNaN(z[k])) continue;
      const H = z[k] + wk;
      let o0 = 0, o1 = 0, o2 = 0, o3 = 0, edge = 0;
      const nb = [i + 1 < w ? k + 1 : -1, i > 0 ? k - 1 : -1, j + 1 < h ? k + w : -1, j > 0 ? k - w : -1];
      const outs = [0, 0, 0, 0];
      for (let d = 0; d < 4; d++) {
        const m = nb[d];
        if (m < 0 || Number.isNaN(z[m])) { edge += alpha * wk * 0.5; continue; }
        const dh = H - (z[m] + water[m]);
        if (dh > 0) outs[d] = alpha * Math.min(dh, wk);
      }
      [o0, o1, o2, o3] = outs;
      let tot = o0 + o1 + o2 + o3 + edge;
      const scale = tot > wk ? wk / tot : 1;
      tot *= scale;
      delta[k] -= tot;
      for (let d = 0; d < 4; d++) if (outs[d] > 0) delta[nb[d]] += outs[d] * scale;
      runoff += edge * scale;
    }
  for (let k = 0; k < n; k++) if (!Number.isNaN(z[k])) water[k] = Math.max(0, water[k] + delta[k]);
  s.rained += rained * ca;
  s.infiltrated += inf * ca;
  s.runoff += runoff * ca;
  s.time += dt;
}

export function storedVolume(s: RainState) {
  let v = 0;
  for (let k = 0; k < s.water.length; k++) v += s.water[k];
  return v * s.cell * s.cell;
}

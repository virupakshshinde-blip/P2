/**
 * Rain and runoff on a field: 2D shallow-water "local inertial" scheme (Bates, Horritt & Fewtrell 2010),
 * the same family of model used by LISFLOOD-FP. Water depth lives in cells, flow (m²/s) on the faces
 * between them. Manning friction, uniform rain, a constant soak-in rate, and free outflow wherever water
 * leaves the field. Water volume is tracked so rain = stored + soaked in + run off.
 */
export interface FlowInput {
  z: Float32Array; // ground, m (NaN = no data)
  w: number;
  h: number;
  cell: number; // m
  mask?: Uint8Array | null; // cells that take part (the field); others are outside
  rainMmH: number;
  stormMin: number;
  durationMin: number; // total simulated time (storm plus drain-down)
  soakMmH: number;
  n?: number; // Manning's n
  frameEverySec?: number;
}

export interface FlowFrame { t: number; depth: Float32Array }

export interface FlowResult {
  frames: FlowFrame[];
  hydro: { t: number; q: number }[]; // outflow, m³/s
  rained: number; // m³
  soaked: number;
  runoff: number;
  stored: number;
  peakQ: number;
  peakT: number; // s
  maxDepth: Float32Array;
  /** Area (m²) and volume (m³) of water deeper than 1.5 cm at the end. */
  endWetArea: number;
  endWetVolume: number;
  steps: number;
}

const G = 9.81;

export function simulateFlow(inp: FlowInput, onFrame?: (f: FlowFrame, progress: number) => void): FlowResult {
  const { z, w, h, cell } = inp;
  const N = w * h, dx = cell, area = dx * dx;
  const n = inp.n ?? 0.035, n2 = n * n;
  const act = new Uint8Array(N);
  for (let k = 0; k < N; k++) act[k] = !Number.isNaN(z[k]) && (!inp.mask || inp.mask[k]) ? 1 : 0;
  const d = new Float64Array(N); // depth
  const qx = new Float64Array(N); // flow across the east face of cell k
  const qy = new Float64Array(N); // flow across the south face of cell k
  const ox = new Float64Array(N), oy = new Float64Array(N); // edge outflow east/west, south/north (m²/s, positive out)
  const maxDepth = new Float32Array(N);
  const rain = inp.rainMmH / 1000 / 3600, soak = inp.soakMmH / 1000 / 3600;
  const tEnd = inp.durationMin * 60, tStorm = inp.stormMin * 60;
  const every = inp.frameEverySec ?? 60;
  let t = 0, nextFrame = 0, steps = 0;
  let rained = 0, soaked = 0, runoff = 0;
  const frames: FlowFrame[] = [], hydro: { t: number; q: number }[] = [];
  let peakQ = 0, peakT = 0;
  let activeCells = 0;
  for (let k = 0; k < N; k++) activeCells += act[k];
  const outCellsSlope = Math.sqrt(0.001); // free outflow uses a gentle 0.1% energy slope

  // a face between two active cells
  const faceQ = (q: number, ka: number, kb: number, dt: number) => {
    const ea = z[ka] + d[ka], eb = z[kb] + d[kb];
    const hf = Math.max(ea, eb) - Math.max(z[ka], z[kb]);
    if (hf <= 1e-4) return 0;
    const s = (eb - ea) / dx;
    let qn = (q - G * hf * dt * s) / (1 + (G * dt * n2 * Math.abs(q)) / Math.pow(hf, 7 / 3));
    const cap = hf * Math.sqrt(G * hf); // never faster than the shallow-water wave
    if (qn > cap) qn = cap; else if (qn < -cap) qn = -cap;
    return qn;
  };
  // free outflow from a cell across an edge of the field
  const edgeQ = (k: number) => (d[k] > 1e-4 ? (Math.pow(d[k], 5 / 3) * outCellsSlope) / n : 0);

  const frame = () => {
    const depth = new Float32Array(N);
    for (let k = 0; k < N; k++) depth[k] = d[k];
    const f = { t, depth };
    frames.push(f);
    onFrame?.(f, Math.min(1, t / tEnd));
  };

  while (t < tEnd) {
    let hmax = 0.01;
    for (let k = 0; k < N; k++) if (d[k] > hmax) hmax = d[k];
    let dt = Math.min(10, (0.7 * dx) / Math.sqrt(G * hmax));
    if (t < tStorm && t + dt > tStorm) dt = tStorm - t;
    if (t + dt > tEnd) dt = tEnd - t;
    if (dt <= 0) break;

    // 1. update face flows
    for (let j = 0; j < h; j++)
      for (let i = 0; i < w; i++) {
        const k = j * w + i;
        if (!act[k]) { qx[k] = 0; qy[k] = 0; continue; }
        const e = i + 1 < w && act[k + 1] ? k + 1 : -1;
        const s = j + 1 < h && act[k + w] ? k + w : -1;
        qx[k] = e >= 0 ? faceQ(qx[k], k, e, dt) : 0;
        qy[k] = s >= 0 ? faceQ(qy[k], k, s, dt) : 0;
        // free outflow where the field ends (east/west in ox, south/north in oy)
        const westOut = i === 0 || !act[k - 1], eastOut = e < 0, northOut = j === 0 || !act[k - w], southOut = s < 0;
        ox[k] = (westOut ? edgeQ(k) : 0) + (eastOut ? edgeQ(k) : 0);
        oy[k] = (northOut ? edgeQ(k) : 0) + (southOut ? edgeQ(k) : 0);
      }
    // 2. keep depths positive: scale the outflows of any cell that would run dry
    for (let k = 0; k < N; k++) {
      if (!act[k]) continue;
      const i = k % w;
      let out = ox[k] + oy[k];
      if (qx[k] > 0) out += qx[k];
      if (qy[k] > 0) out += qy[k];
      if (i > 0 && qx[k - 1] < 0) out -= qx[k - 1];
      if (k >= w && qy[k - w] < 0) out -= qy[k - w];
      const avail = d[k] * area;
      if (out * dt * dx > avail && out > 0) {
        const f = avail / (out * dt * dx);
        ox[k] *= f; oy[k] *= f;
        if (qx[k] > 0) qx[k] *= f;
        if (qy[k] > 0) qy[k] *= f;
        if (i > 0 && qx[k - 1] < 0) qx[k - 1] *= f;
        if (k >= w && qy[k - w] < 0) qy[k - w] *= f;
      }
    }
    // 3. move water, add rain, take soak-in
    const r = t < tStorm ? rain : 0;
    let outStep = 0;
    for (let k = 0; k < N; k++) {
      if (!act[k]) continue;
      const i = k % w;
      const net = -qx[k] - qy[k] + (i > 0 ? qx[k - 1] : 0) + (k >= w ? qy[k - w] : 0) - ox[k] - oy[k];
      outStep += (ox[k] + oy[k]) * dx * dt;
      let nd = d[k] + (net * dt) / dx + r * dt;
      const loss = Math.min(Math.max(nd, 0), soak * dt);
      nd -= loss;
      soaked += loss * area;
      d[k] = nd < 0 ? 0 : nd;
      if (d[k] > maxDepth[k]) maxDepth[k] = d[k];
    }
    rained += r * dt * area * activeCells;
    runoff += outStep;
    const q = outStep / dt;
    if (q > peakQ) { peakQ = q; peakT = t + dt; }
    t += dt;
    steps++;
    if (t >= nextFrame) {
      hydro.push({ t, q });
      frame();
      nextFrame += every;
    }
  }
  if (!frames.length || frames[frames.length - 1].t < t) frame();
  let stored = 0, wetA = 0, wetV = 0;
  for (let k = 0; k < N; k++) {
    if (!act[k]) continue;
    stored += d[k] * area;
    if (d[k] > 0.015) { wetA += area; wetV += d[k] * area; }
  }
  return { frames, hydro, rained, soaked, runoff, stored, peakQ, peakT, maxDepth, endWetArea: wetA, endWetVolume: wetV, steps };
}

/** NRCS hydrologic soil groups: minimum infiltration rates (TR-55), in mm/h (lower end of each range). */
export const SOIL_GROUPS: Record<string, { mmH: number; label: string }> = {
  A: { mmH: 7.6, label: 'A: sand, loamy sand (0.30 in/h)' },
  B: { mmH: 3.8, label: 'B: silt loam, loam (0.15 in/h)' },
  C: { mmH: 1.3, label: 'C: sandy clay loam (0.05 in/h)' },
  D: { mmH: 0.5, label: 'D: clay, high water table (0.02 in/h)' },
};

/** Mean of valid cells in blocks of f×f, and the share of each block inside the mask. */
export function coarsen(z: Float32Array, w: number, h: number, f: number, mask?: Uint8Array | null) {
  const W = Math.floor(w / f), H = Math.floor(h / f);
  const out = new Float32Array(W * H), m = new Uint8Array(W * H);
  for (let j = 0; j < H; j++)
    for (let i = 0; i < W; i++) {
      let s = 0, c = 0, inside = 0;
      for (let b = 0; b < f; b++)
        for (let a = 0; a < f; a++) {
          const k = (j * f + b) * w + i * f + a;
          const v = z[k];
          if (!Number.isNaN(v)) { s += v; c++; }
          if (!mask || mask[k]) inside++;
        }
      out[j * W + i] = c ? s / c : NaN;
      m[j * W + i] = inside * 2 >= f * f ? 1 : 0;
    }
  return { z: out, mask: m, w: W, h: H };
}

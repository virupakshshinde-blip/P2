import { Grid, Pt, worldToCell, polygonMask } from './grid';
import { priorityFlood } from './drainage';

/** Cells under a polyline, as a 4-connected chain (no diagonal gaps water could slip through). */
export function lineCells(g: Grid, line: Pt[]): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  let pi = -1, pj = -1;
  const add = (i: number, j: number) => {
    if (i < 0 || j < 0 || i >= g.w || j >= g.h) return;
    const k = j * g.w + i;
    if (!seen.has(k)) { seen.add(k); out.push(k); }
  };
  for (let s = 0; s + 1 < line.length; s++) {
    const [ai, aj] = worldToCell(g, line[s][0], line[s][1]);
    const [bi, bj] = worldToCell(g, line[s + 1][0], line[s + 1][1]);
    const steps = Math.ceil(Math.hypot(bi - ai, bj - aj) * 3) + 1;
    for (let t = 0; t <= steps; t++) {
      const i = Math.round(ai + ((bi - ai) * t) / steps), j = Math.round(aj + ((bj - aj) * t) / steps);
      if (pi >= 0 && i !== pi && j !== pj) add(i, pj); // fill the diagonal corner
      add(i, j);
      pi = i; pj = j;
    }
  }
  return out;
}

export interface DamSpec { crest: number; topWidth: number; sideSlope: number } // m, m, run per rise

export interface ValleyDam {
  /** Water level the dam really holds: the crest, or lower if water goes round the end first. */
  level: number;
  spillsAroundEnd: boolean;
  /** The pool runs off the edge of the loaded elevation, so the real pool may be larger and the level lower. */
  reachesGridEdge: boolean;
  storage: number; // m³
  area: number; // m²
  maxDepth: number;
  water: Uint8Array; // cells under water
  damLength: number; // m
  damFill: number; // m³ of earth in the dam
  maxHeight: number; // m, tallest point of the dam above ground
}

/**
 * Valley (embankment) dam drawn across a draw. Dam cells are raised to the crest, the surface is
 * priority-flooded, and the pool that sits against the dam is what it holds. If the ground at either
 * end of the dam is lower than the crest, water spills round the end first, and the pool stops there.
 */
export function valleyDam(g: Grid, line: Pt[], spec: DamSpec, freeboard = 0.3): ValleyDam {
  const cells = lineCells(g, line);
  const z2 = Float32Array.from(g.z);
  const ca = g.cell * g.cell;
  let damFill = 0, maxHeight = 0;
  for (const k of cells) {
    if (Number.isNaN(z2[k])) continue;
    const h = spec.crest - z2[k];
    if (h > 0) { damFill += (spec.topWidth * h + spec.sideSlope * h * h) * g.cell; maxHeight = Math.max(maxHeight, h); }
    z2[k] = Math.max(z2[k], spec.crest);
  }
  let damLength = 0;
  for (let s = 1; s < line.length; s++) damLength += Math.hypot(line[s][0] - line[s - 1][0], line[s][1] - line[s - 1][1]);
  const f = priorityFlood(z2, g.w, g.h, 0);
  const onDam = new Uint8Array(g.w * g.h);
  for (const k of cells) onDam[k] = 1;
  // pool: wet cells touching the dam; keep the deepest such pool
  const wet = (k: number) => !onDam[k] && !Number.isNaN(g.z[k]) && f[k] - z2[k] > 0.005;
  const label = new Int32Array(g.w * g.h).fill(-1);
  let best = { id: -1, vol: 0, level: -Infinity };
  let id = 0;
  for (const k0 of cells) {
    const i0 = k0 % g.w;
    for (const s0 of [i0 + 1 < g.w ? k0 + 1 : -1, i0 > 0 ? k0 - 1 : -1, k0 + g.w < g.w * g.h ? k0 + g.w : -1, k0 - g.w]) {
      if (s0 < 0 || !wet(s0) || label[s0] >= 0) continue;
      let vol = 0;
      const st = [s0];
      label[s0] = id;
      while (st.length) {
        const k = st.pop()!;
        vol += (f[k] - z2[k]) * ca;
        const i = k % g.w;
        for (const m of [i + 1 < g.w ? k + 1 : -1, i > 0 ? k - 1 : -1, k + g.w < g.w * g.h ? k + g.w : -1, k - g.w]) {
          if (m < 0 || label[m] >= 0 || !wet(m)) continue;
          label[m] = id;
          st.push(m);
        }
      }
      if (vol > best.vol) best = { id, vol, level: f[s0] };
      id++;
    }
  }
  const water = new Uint8Array(g.w * g.h);
  if (best.id < 0) return { level: NaN, spillsAroundEnd: false, reachesGridEdge: false, storage: 0, area: 0, maxDepth: 0, water, damLength, damFill, maxHeight };
  // fill only up to the working level (crest less freeboard) if the pool would reach higher
  const level = Math.min(best.level, spec.crest - freeboard);
  let storage = 0, area = 0, maxDepth = 0, edge = false;
  for (let k = 0; k < water.length; k++) {
    if (label[k] !== best.id) continue;
    const i = k % g.w, j = (k - i) / g.w;
    if (i === 0 || j === 0 || i === g.w - 1 || j === g.h - 1) edge = true;
    const d = level - g.z[k];
    if (d <= 0.005) continue;
    water[k] = 1; storage += d * ca; area += ca; maxDepth = Math.max(maxDepth, d);
  }
  return { level, spillsAroundEnd: best.level < spec.crest - 1e-3 && !edge, reachesGridEdge: edge, storage, area, maxDepth, water, damLength, damFill, maxHeight };
}

export interface RingPit {
  floor: number; // m, dug floor
  crest: number; // m, bank top
  level: number; // m, working water level (crest less freeboard)
  storage: number; // m³
  area: number; // m² of water surface (inside the ring)
  dug: number; // m³ excavated
  bank: number; // m³ in the bank
  perimeter: number; // m
}

/**
 * Ring reservoir (tailwater pit or storage pond): dig the inside down `dig` metres below its average
 * ground, and build a bank round it from the spoil. The bank height is solved so it uses the spoil
 * (allowing `shrink` for compaction).
 */
export function ringPit(g: Grid, ring: Pt[], dig: number, spec: Omit<DamSpec, 'crest'>, freeboard = 0.3, shrink = 1.2): RingPit {
  const inside = polygonMask(g, ring);
  const ca = g.cell * g.cell;
  let sum = 0, n = 0;
  for (let k = 0; k < inside.length; k++) if (inside[k]) { sum += g.z[k]; n++; }
  const mean = n ? sum / n : NaN;
  const floor = mean - dig;
  let dug = 0;
  for (let k = 0; k < inside.length; k++) if (inside[k]) dug += Math.max(0, g.z[k] - floor) * ca;
  const ringLine = [...ring, ring[0]];
  let perimeter = 0;
  for (let s = 1; s < ringLine.length; s++) perimeter += Math.hypot(ringLine[s][0] - ringLine[s - 1][0], ringLine[s][1] - ringLine[s - 1][1]);
  const cells = lineCells(g, ringLine);
  const ground = cells.map((k) => g.z[k]).filter((v) => !Number.isNaN(v));
  const bankVol = (crest: number) => ground.reduce((s, z0) => { const h = Math.max(0, crest - z0); return s + (spec.topWidth * h + spec.sideSlope * h * h); }, 0) * (perimeter / Math.max(1, ground.length));
  const avail = dug / shrink;
  let lo = Math.min(...ground), hi = lo + 20;
  for (let it = 0; it < 50; it++) { const mid = (lo + hi) / 2; if (bankVol(mid) > avail) hi = mid; else lo = mid; }
  const crest = (lo + hi) / 2;
  const level = crest - freeboard;
  let storage = 0;
  for (let k = 0; k < inside.length; k++) if (inside[k]) storage += Math.max(0, level - Math.min(g.z[k], floor)) * ca;
  return { floor, crest, level, storage, area: n * ca, dug, bank: bankVol(crest), perimeter };
}

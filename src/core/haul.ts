import { Grid, Pt } from './grid';

export interface Haul {
  cut: number; // m³ to dig
  fill: number; // m³ to place
  /** Average haul distance (m) per m³ of cut, from a block-by-block nearest-first matching of cut to fill. */
  distance: number;
  /** Block size used, m. */
  block: number;
}

/**
 * Haul estimate for a design surface (z per cell). The field is split into square blocks;
 * cut and fill inside a block cancel and travel half a block. The rest is matched block to
 * block, closest pairs first (a greedy answer to the transport problem, close to the
 * shortest total haul for field levelling). Leftover cut (the ratio excess) is spread in place.
 */
export function haulEstimate(g: Grid, mask: Uint8Array, surf: Float32Array, block = 20): Haul {
  const ca = g.cell * g.cell;
  // keep to about 1,200 blocks: the pairing below grows with the square of the block count
  let n = 0;
  for (let k = 0; k < mask.length; k++) n += mask[k];
  block = Math.max(block, Math.sqrt((n * ca) / 1200));
  const b = Math.max(1, Math.round(block / g.cell));
  const bw = Math.ceil(g.w / b), bh = Math.ceil(g.h / b);
  const cutB = new Float64Array(bw * bh), fillB = new Float64Array(bw * bh);
  const sx = new Float64Array(bw * bh), sy = new Float64Array(bw * bh), sn = new Float64Array(bw * bh);
  let cut = 0, fill = 0;
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      const k = j * g.w + i;
      if (!mask[k]) continue;
      const d = (g.z[k] - surf[k]) * ca;
      const kb = Math.floor(j / b) * bw + Math.floor(i / b);
      sx[kb] += g.x0 + (i + 0.5) * g.cell; sy[kb] += g.yTop - (j + 0.5) * g.cell; sn[kb]++;
      if (d > 0) { cut += d; cutB[kb] += d; } else { fill -= d; fillB[kb] -= d; }
    }
  let work = 0; // m³·m
  const half = (b * g.cell) / 2;
  const src: number[] = [], dst: number[] = [];
  const net = new Float64Array(bw * bh);
  for (let kb = 0; kb < net.length; kb++) {
    if (!sn[kb]) continue;
    work += Math.min(cutB[kb], fillB[kb]) * half;
    net[kb] = cutB[kb] - fillB[kb];
    if (net[kb] > 0) src.push(kb); else if (net[kb] < 0) dst.push(kb);
  }
  const pos = (kb: number): Pt => [sx[kb] / sn[kb], sy[kb] / sn[kb]];
  const np = src.length * dst.length;
  const dist = new Float64Array(np), order = new Uint32Array(np);
  let p = 0;
  for (const a of src) { const pa = pos(a); for (const c of dst) { const pc = pos(c); dist[p] = Math.hypot(pa[0] - pc[0], pa[1] - pc[1]); order[p] = p; p++; } }
  order.sort((u, v) => dist[u] - dist[v]);
  const nd = dst.length;
  for (let q = 0; q < np; q++) {
    const o = order[q], a = src[Math.floor(o / nd)], c = dst[o % nd];
    const v = Math.min(net[a], -net[c]);
    if (v <= 0) continue;
    work += v * dist[o];
    net[a] -= v; net[c] += v;
  }
  return { cut, fill, distance: cut > 0 ? work / cut : 0, block: b * g.cell };
}

export interface HaulRates {
  /** Cost to dig, carry the first 100 m and spread, per m³ of cut. */
  perM3: number;
  /** Extra cost per m³ for every further 100 m of haul. */
  per100m: number;
  /** Machine output in m³ per hour, for a time estimate. */
  m3PerHour: number;
}

export function haulCost(h: Haul, r: HaulRates) {
  const extra = Math.max(0, h.distance - 100) / 100;
  const unit = r.perM3 + r.per100m * extra;
  return { unit, total: unit * h.cut, hours: r.m3PerHour > 0 ? h.cut / r.m3PerHour : NaN };
}

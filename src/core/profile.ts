import { Grid, Pt, sample } from './grid';

export interface ProfilePoint { d: number; x: number; y: number; ground: number; design: number }

/** Ground and design heights every `step` metres along a polyline. */
export function profile(g: Grid, design: Float32Array | null, line: Pt[], step = g.cell): ProfilePoint[] {
  const out: ProfilePoint[] = [];
  const dg = design ? { ...g, z: design } : null;
  let base = 0;
  for (let s = 0; s + 1 < line.length; s++) {
    const [ax, ay] = line[s], [bx, by] = line[s + 1];
    const L = Math.hypot(bx - ax, by - ay);
    const n = Math.max(1, Math.ceil(L / step));
    for (let k = s === 0 ? 0 : 1; k <= n; k++) {
      const t = k / n, x = ax + (bx - ax) * t, y = ay + (by - ay) * t;
      out.push({ d: base + L * t, x, y, ground: sample(g, x, y), design: dg ? sample(dg, x, y) : NaN });
    }
    base += L;
  }
  return out;
}

/** Overall and steepest grade (percent) along the ground, between valid samples at least `span` metres apart. */
export function profileStats(p: ProfilePoint[], span = 10) {
  const v = p.filter((q) => !Number.isNaN(q.ground));
  if (v.length < 2) return null;
  const first = v[0], last = v[v.length - 1];
  let steep = 0;
  for (let a = 0, b = 0; a < v.length; a++) {
    while (b < v.length && v[b].d - v[a].d < span) b++;
    if (b >= v.length) break;
    steep = Math.max(steep, Math.abs((v[b].ground - v[a].ground) / (v[b].d - v[a].d)));
  }
  let lo = Infinity, hi = -Infinity;
  for (const q of v) { lo = Math.min(lo, q.ground); hi = Math.max(hi, q.ground); }
  return {
    length: last.d - first.d, grade: ((last.ground - first.ground) / (last.d - first.d)) * 100, steepest: steep * 100, min: lo, max: hi,
    start: first.ground, end: last.ground,
  };
}

/** Distance along the line at each of its points. */
export function vertexDistances(line: Pt[]): number[] {
  const out = [0];
  for (let k = 1; k < line.length; k++) out.push(out[k - 1] + Math.hypot(line[k][0] - line[k - 1][0], line[k][1] - line[k - 1][1]));
  return out;
}

/** Grade (percent) of the ground from each point of the line to the next, from the nearest readings to its ends. */
export function legGrades(p: ProfilePoint[], verts: number[]): number[] {
  const v = p.filter((q) => !Number.isNaN(q.ground));
  const out: number[] = [];
  for (let k = 1; k < verts.length; k++) {
    const leg = v.filter((q) => q.d >= verts[k - 1] - 1e-6 && q.d <= verts[k] + 1e-6);
    if (leg.length < 2) { out.push(NaN); continue; }
    const a = leg[0], b = leg[leg.length - 1];
    out.push(b.d > a.d ? ((b.ground - a.ground) / (b.d - a.d)) * 100 : NaN);
  }
  return out;
}

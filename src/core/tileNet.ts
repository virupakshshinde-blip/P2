// Targeted tile as one connected network: pipe up every draw that drains enough of the field, every draw
// joined into a single system that leaves the field at one outlet, each pipe laid at cover depth but never
// flatter than the minimum grade (so it runs deeper where the ground is flat or rises), and sized for the
// area above it. Plus the drying model behind "After a big rain".
import { Grid, Pt, pointInPolygon } from './grid';
import { sizeFor, type TileLayout, type TileRun, type TileSpec } from './tile';
import { simplify } from './levees';

export interface TileEdits {
  /** Where the system leaves the field (snapped to the field edge); default: where the most water leaves. */
  outletAt?: Pt | null;
  /** Areas to keep pipe out of. */
  noTile?: Pt[][];
  /** Pipes cut out: the pipe at each point and everything above it. */
  erase?: Pt[];
  /** Pipes drawn by hand, upper end first or not (they are laid downhill). */
  extra?: { kind: 'main' | 'lateral'; pts: Pt[] }[];
}

export interface TileNet extends TileLayout {
  /** Share of the pipe length deeper than `deepLimit`. */
  deepShare: number;
  deepLimit: number;
  /** Pipes that reach neither the outlet nor another pipe. */
  loose: number;
  /** Branches (pipe lines) in the system. */
  lines: number;
  /** Arrows along the pipes, pointing the way the water runs (compass degrees). */
  arrows: { pt: Pt; hdg: number }[];
}

const D8I = [1, 1, 0, -1, -1, -1, 0, 1];
const D8J = [0, 1, 1, 1, 0, -1, -1, -1];

/**
 * Lay out targeted tile. `dir`/`accum` are D8 directions and flow accumulation over the grid; `minAreaM2`
 * is how much field must drain to a draw before it gets pipe (smaller = more draws).
 */
export function targetedNetwork(
  g: Grid, mask: Uint8Array, dir: Int8Array, accum: Float32Array, spec: TileSpec, minAreaM2: number, edits: TileEdits = {}, deepLimit = 6.5 * 0.3048,
): TileNet | null {
  const { w, h, cell } = g, n = w * h, ca = cell * cell;
  const cx = (k: number) => g.x0 + ((k % w) + 0.5) * cell, cy = (k: number) => g.yTop - (Math.floor(k / w) + 0.5) * cell;
  // downstream cell inside the field, and the field's own accumulation (water from outside is not the tile's job)
  const nxt = new Int32Array(n).fill(-1);
  const order: number[] = [];
  for (let k = 0; k < n; k++) {
    if (!mask[k]) continue;
    order.push(k);
    const d = dir[k];
    if (d < 0) continue;
    const i = (k % w) + D8I[d], j = Math.floor(k / w) + D8J[d];
    if (i >= 0 && j >= 0 && i < w && j < h && mask[j * w + i]) nxt[k] = j * w + i;
  }
  order.sort((a, b) => accum[a] - accum[b]);
  const acc = new Float64Array(n);
  for (const k of order) { acc[k] += 1; if (nxt[k] >= 0) acc[nxt[k]] += acc[k]; }
  const blocked = (k: number) => (edits.noTile ?? []).some((p) => p.length >= 3 && pointInPolygon(cx(k), cy(k), p));
  const thr = Math.max(4, minAreaM2 / ca);
  const ch = new Uint8Array(n);
  for (const k of order) if (acc[k] >= thr && !blocked(k)) ch[k] = 1;
  // cut-out pipes: the nearest channel cell to each erase point and everything above it
  if (edits.erase?.length) {
    const ups = new Map<number, number[]>();
    for (const k of order) if (ch[k] && nxt[k] >= 0 && ch[nxt[k]]) { const a = ups.get(nxt[k]); if (a) a.push(k); else ups.set(nxt[k], [k]); }
    for (const [ex, ey] of edits.erase) {
      let best = -1, bd = (12 + 2 * cell) ** 2;
      for (const k of order) { if (!ch[k]) continue; const d2 = (cx(k) - ex) ** 2 + (cy(k) - ey) ** 2; if (d2 < bd) { bd = d2; best = k; } }
      const st = best >= 0 ? [best] : [];
      while (st.length) { const k = st.pop()!; if (!ch[k]) continue; ch[k] = 0; st.push(...(ups.get(k) ?? [])); }
    }
  }

  // graph nodes: channel cells first, then pipe laid along connectors and hand-drawn lines
  const X: number[] = [], Y: number[] = [], Z: number[] = [], own: number[] = [], next: number[] = [], kindMain: boolean[] = [];
  const nodeOf = new Int32Array(n).fill(-1), cellOf: number[] = [];
  for (const k of order) if (ch[k]) { nodeOf[k] = X.length; cellOf.push(k); X.push(cx(k)); Y.push(cy(k)); Z.push(g.z[k]); own.push(0); next.push(-1); kindMain.push(true); }
  // tile drains the ground beside it (half the spacing each side), not the whole watershed above
  const perCell = spec.spacing / cell;
  for (const k of order) {
    if (!ch[k]) continue;
    const a = nodeOf[k], b = nxt[k] >= 0 ? nodeOf[nxt[k]] : -1;
    next[a] = b;
    own[a] = perCell * (dir[k] % 2 ? Math.SQRT2 : 1);
  }
  const groundAt = (x: number, y: number) => {
    const i = Math.round((x - g.x0) / cell - 0.5), j = Math.round((g.yTop - y) / cell - 0.5);
    return i >= 0 && j >= 0 && i < w && j < h ? g.z[j * w + i] : NaN;
  };
  const addPath = (pts: Pt[], main: boolean, ownEach: number) => {
    const ids: number[] = [];
    for (let s = 0; s + 1 < pts.length; s++) {
      const [ax, ay] = pts[s], [bx, by] = pts[s + 1], L = Math.hypot(bx - ax, by - ay), m = Math.max(1, Math.ceil(L / cell));
      for (let t = s === 0 ? 0 : 1; t <= m; t++) {
        const x = ax + ((bx - ax) * t) / m, y = ay + ((by - ay) * t) / m;
        const z = groundAt(x, y);
        ids.push(X.length); X.push(x); Y.push(y); Z.push(Number.isNaN(z) ? (Z[Z.length - 1] ?? 0) : z); own.push(ownEach); next.push(-1); kindMain.push(main);
      }
    }
    for (let q = 0; q + 1 < ids.length; q++) next[ids[q]] = ids[q + 1];
    return ids;
  };
  const nChannel = X.length;
  // trees: each channel node's lowest node (where it leaves the field or stops)
  const root = new Int32Array(nChannel).fill(-1);
  const findRoot = (a: number): number => { const path: number[] = []; let r = a; while (next[r] >= 0 && root[r] < 0) { path.push(r); r = next[r]; } if (root[r] >= 0) r = root[r]; for (const p of path) root[p] = r; root[r] = r; return r; };
  for (let a = 0; a < nChannel; a++) findRoot(a);
  const treeFlow = new Map<number, number>();
  // a tree's size: the field area that drains through its low end
  for (let a = 0; a < nChannel; a++) if (root[a] === a) treeFlow.set(a, acc[cellOf[a]]);
  // the outlet: the user's spot on the field edge, else where the biggest tree leaves the field
  let outletNode = -1;
  const edge = (k: number) => { const i = k % w, j = Math.floor(k / w); return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([di, dj]) => { const a = i + di, b = j + dj; return a < 0 || b < 0 || a >= w || b >= h || !mask[b * w + a]; }); };
  if (edits.outletAt) {
    const [ox, oy] = edits.outletAt;
    let best = -1, bd = Infinity;
    for (const k of order) if (edge(k)) { const d2 = (cx(k) - ox) ** 2 + (cy(k) - oy) ** 2; if (d2 < bd) { bd = d2; best = k; } }
    if (best >= 0) { outletNode = X.length; X.push(cx(best)); Y.push(cy(best)); Z.push(g.z[best]); own.push(0); next.push(-1); kindMain.push(true); }
  } else {
    let bf = -1;
    for (const [r, f] of treeFlow) if (nxt[cellOf[r]] < 0 && f > bf) { bf = f; outletNode = r; }
  }
  if (outletNode < 0) return null;
  // join every other tree to the system: its low end to the nearest pipe already joined (biggest trees first)
  const joined = new Set<number>();
  const joinedList: number[] = [];
  const join = (a: number) => { if (!joined.has(a)) { joined.add(a); joinedList.push(a); } };
  const markTree = (r: number) => { for (let a = 0; a < nChannel; a++) if (root[a] === r) join(a); };
  if (outletNode < nChannel) markTree(outletNode); else join(outletNode);
  const diag = Math.hypot(w, h) * cell, maxJoin = edits.outletAt ? Infinity : Math.max(150, diag * 0.45);
  let loose = 0;
  const others = [...treeFlow.keys()].filter((r) => r !== outletNode).sort((a, b) => (treeFlow.get(b) ?? 0) - (treeFlow.get(a) ?? 0));
  for (const r of others) {
    let best = -1, bd = Infinity;
    for (const a of joinedList) { const d2 = (X[a] - X[r]) ** 2 + (Y[a] - Y[r]) ** 2; if (d2 < bd) { bd = d2; best = a; } }
    if (best < 0 || Math.sqrt(bd) > maxJoin) { loose++; continue; }
    // a straight connector from the tree's low end to that pipe, unless it would cross ground kept free of tile
    const L = Math.sqrt(bd), m = Math.max(1, Math.ceil(L / cell));
    let crosses = false;
    for (let t = 1; t < m && !crosses; t++) {
      const x = X[r] + ((X[best] - X[r]) * t) / m, y = Y[r] + ((Y[best] - Y[r]) * t) / m;
      crosses = (edits.noTile ?? []).some((pg) => pg.length >= 3 && pointInPolygon(x, y, pg));
    }
    if (crosses) { loose++; continue; }
    let prev = r;
    const added: number[] = [];
    for (let t = 1; t < m; t++) {
      const x = X[r] + ((X[best] - X[r]) * t) / m, y = Y[r] + ((Y[best] - Y[r]) * t) / m, z = groundAt(x, y);
      const id = X.length; X.push(x); Y.push(y); Z.push(Number.isNaN(z) ? Z[prev] : z); own.push(perCell); next.push(-1); kindMain.push(true);
      next[prev] = id; prev = id; added.push(id);
    }
    next[prev] = best;
    markTree(r);
    added.forEach(join);
  }
  // hand-drawn pipes: laid downhill, joined at their low end to the nearest pipe if one is close
  for (const e of edits.extra ?? []) {
    if (e.pts.length < 2) continue;
    const zA = groundAt(...e.pts[0]), zB = groundAt(...e.pts[e.pts.length - 1]);
    const pts = zA >= zB || Number.isNaN(zB) ? e.pts : [...e.pts].reverse();
    const ids = addPath(pts, e.kind === 'main', spec.spacing / cell);
    const low = ids[ids.length - 1];
    let best = -1, bd = (15 + 2 * cell) ** 2;
    for (const a of joinedList) { const d2 = (X[a] - X[low]) ** 2 + (Y[a] - Y[low]) ** 2; if (d2 < bd) { bd = d2; best = a; } }
    if (best >= 0) { next[low] = best; ids.forEach(join); } else loose++;
  }
  // only what reaches the outlet is the system
  const N = X.length;
  const inSys = new Uint8Array(N);
  for (let a = 0; a < N; a++) { let r = a, guard = 0; while (next[r] >= 0 && guard++ < N) r = next[r]; if (r === outletNode) inSys[a] = 1; }
  inSys[outletNode] = 1;
  // walk downhill: flow and pipe inverts (cover depth, but always falling at least the minimum grade)
  const indeg = new Int32Array(N);
  for (let a = 0; a < N; a++) if (inSys[a] && next[a] >= 0) indeg[next[a]]++;
  const indeg0 = Int32Array.from(indeg);
  const flow = new Float64Array(N), cap = new Float64Array(N).fill(Infinity), inv = new Float64Array(N);
  const queue: number[] = [];
  for (let a = 0; a < N; a++) if (inSys[a] && indeg[a] === 0) queue.push(a);
  const heads = queue.length;
  const topo: number[] = [];
  while (queue.length) {
    const a = queue.shift()!;
    topo.push(a);
    flow[a] += Math.max(0, own[a]);
    inv[a] = Math.min(Z[a] - spec.depth, cap[a]);
    const b = next[a];
    if (b < 0) continue;
    const L = Math.hypot(X[b] - X[a], Y[b] - Y[a]);
    flow[b] += flow[a];
    cap[b] = Math.min(cap[b], inv[a] - spec.minGrade * L);
    if (--indeg[b] === 0) queue.push(b);
  }
  if (topo.length < 2) return null;
  const dc = spec.dcMmDay / 1000 / 86400;
  const size = new Int32Array(N);
  let deepLen = 0, total = 0;
  const lengthBySize = new Map<number, number>();
  for (const a of topo) {
    const b = next[a];
    if (b < 0) continue;
    const L = Math.hypot(X[b] - X[a], Y[b] - Y[a]);
    const slope = Math.max(spec.minGrade, (inv[a] - inv[b]) / Math.max(L, 1e-6));
    size[a] = Math.max(Math.round(spec.lateralMm / 25.4), sizeFor(flow[a] * ca * dc, slope, spec.n));
    lengthBySize.set(size[a], (lengthBySize.get(size[a]) ?? 0) + L);
    total += L;
    if (Z[a] - inv[a] > deepLimit || Z[b] - inv[b] > deepLimit) deepLen += L;
  }
  // runs: from each head down to where it meets pipe already drawn, split where the size changes
  const runs: TileRun[] = [];
  const drawn = new Uint8Array(N);
  const arrows: { pt: Pt; hdg: number }[] = [];
  for (const a0 of topo) {
    if (drawn[a0]) continue;
    let a = a0, cur: { ids: number[]; size: number } | null = null;
    const flush = () => {
      if (!cur || cur.ids.length < 2) return;
      const pts = cur.ids.map((q): Pt => [X[q], Y[q]]);
      let L = 0, maxCover = 0;
      for (let q = 1; q < pts.length; q++) L += Math.hypot(pts[q][0] - pts[q - 1][0], pts[q][1] - pts[q - 1][1]);
      for (const q of cur.ids) maxCover = Math.max(maxCover, Z[q] - inv[q]);
      runs.push({ kind: kindMain[cur.ids[0]] ? 'main' : 'lateral', pts: smoothLine(simplify(pts, cell * 2.5)), length: L, sizeIn: cur.size, invertStart: inv[cur.ids[0]], invertEnd: inv[cur.ids[cur.ids.length - 1]], maxCover });
    };
    while (a >= 0) {
      const b = next[a];
      if (b < 0) { if (cur) cur.ids.push(a); break; }
      if (!cur || cur.size !== size[a]) { flush(); cur = { ids: cur ? [cur.ids[cur.ids.length - 1]] : [a], size: size[a] }; if (cur.ids[0] !== a) cur.ids.push(a); }
      else cur.ids.push(a);
      const stop = drawn[a];
      drawn[a] = 1;
      if (stop) break;
      a = b;
    }
    flush();
  }
  // arrows about every 140 m down each branch, pointing the way the water runs
  const marked = new Uint8Array(N);
  for (const a0 of topo) {
    if (indeg0[a0] !== 0) continue;
    let a = a0, run = 70;
    while (a >= 0 && next[a] >= 0 && !marked[a]) {
      marked[a] = 1;
      const b = next[a], L = Math.hypot(X[b] - X[a], Y[b] - Y[a]);
      run += L;
      if (run >= 140) { run = 0; arrows.push({ pt: [(X[a] + X[b]) / 2, (Y[a] + Y[b]) / 2], hdg: (Math.atan2(X[b] - X[a], Y[b] - Y[a]) * 180) / Math.PI }); }
      a = b;
    }
  }
  const outPt: Pt = [X[outletNode], Y[outletNode]];
  return {
    runs, outlet: outPt, outletInvert: inv[outletNode], drainedArea: flow[outletNode] * ca, peakFlow: flow[outletNode] * ca * dc,
    lengthBySize, outlets: [{ pt: outPt, flow: flow[outletNode] * ca * dc }],
    deepShare: total ? deepLen / total : 0, deepLimit, loose, lines: heads, arrows,
  };
}

/** Round off the stair-steps of a grid-traced line (two passes of corner cutting, ends kept). */
function smoothLine(p: Pt[]): Pt[] {
  let q = p;
  for (let it = 0; it < 2 && q.length > 2; it++) {
    const o: Pt[] = [q[0]];
    for (let k = 0; k + 1 < q.length; k++) {
      const [ax, ay] = q[k], [bx, by] = q[k + 1];
      if (k > 0) o.push([0.75 * ax + 0.25 * bx, 0.75 * ay + 0.25 * by]);
      if (k + 2 < q.length) o.push([0.25 * ax + 0.75 * bx, 0.25 * ay + 0.75 * by]);
    }
    o.push(q[q.length - 1]);
    q = o;
  }
  return q;
}

/** Distance (m) from every field cell to the nearest pipe, up to `cap` (chamfer distance on the grid). */
export function pipeDistance(g: Grid, mask: Uint8Array, runs: TileRun[], cap: number): Float32Array {
  const { w, h, cell } = g, n = w * h;
  const d = new Float32Array(n).fill(Infinity);
  for (const r of runs)
    for (let s = 1; s < r.pts.length; s++) {
      const [ax, ay] = r.pts[s - 1], [bx, by] = r.pts[s], m = Math.max(1, Math.ceil((Math.hypot(bx - ax, by - ay) / cell) * 2));
      for (let t = 0; t <= m; t++) {
        const i = Math.round((ax + ((bx - ax) * t) / m - g.x0) / cell - 0.5), j = Math.round((g.yTop - (ay + ((by - ay) * t) / m)) / cell - 0.5);
        if (i >= 0 && j >= 0 && i < w && j < h) d[j * w + i] = 0;
      }
    }
  const a = cell, b = cell * Math.SQRT2;
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    const k = j * w + i; let v = d[k];
    if (i > 0) v = Math.min(v, d[k - 1] + a);
    if (j > 0) { v = Math.min(v, d[k - w] + a); if (i > 0) v = Math.min(v, d[k - w - 1] + b); if (i < w - 1) v = Math.min(v, d[k - w + 1] + b); }
    d[k] = v;
  }
  for (let j = h - 1; j >= 0; j--) for (let i = w - 1; i >= 0; i--) {
    const k = j * w + i; let v = d[k];
    if (i < w - 1) v = Math.min(v, d[k + 1] + a);
    if (j < h - 1) { v = Math.min(v, d[k + w] + a); if (i < w - 1) v = Math.min(v, d[k + w + 1] + b); if (i > 0) v = Math.min(v, d[k + w - 1] + b); }
    d[k] = Math.min(v, cap);
  }
  for (let k = 0; k < n; k++) if (!mask[k]) d[k] = NaN;
  return d;
}

/** Drainable porosity (share of soil volume that drains) by texture, rule-of-thumb values. */
export const DRAINABLE: Record<string, number> = {
  Sand: 0.2, 'Loamy sand': 0.15, 'Sandy loam': 0.12, Loam: 0.08, 'Silt loam': 0.07, Silt: 0.07, 'Sandy clay loam': 0.06,
  'Clay loam': 0.05, 'Silty clay loam': 0.045, 'Sandy clay': 0.04, 'Silty clay': 0.035, Clay: 0.03,
};

/**
 * "After a big rain": hours until the water table is a foot below the surface. The ground gives up its drainable
 * porosity over that foot; without tile only evaporation and deep seepage take it (about 3.3 mm a day), with tile the
 * pipe also takes the drainage coefficient, fastest beside the pipe and fading to nothing past half the spacing.
 */
export function dryingTimes(dist: Float32Array, soil: string, dcMmDay: number, spacing: number) {
  const water = 300 * (DRAINABLE[soil] ?? 0.07); // mm to drain from the top foot
  const natural = 3.3; // mm/day
  const noTile = (water / natural) * 24, tiled = (water / (natural + dcMmDay)) * 24;
  const half = spacing / 2;
  const t = new Float32Array(dist.length);
  let inZone = 0, cells = 0;
  for (let k = 0; k < dist.length; k++) {
    const d = dist[k];
    if (Number.isNaN(d)) { t[k] = NaN; continue; }
    cells++;
    if (d <= half) { inZone++; t[k] = tiled * (0.6 + 0.8 * (d / half)); } else t[k] = noTile;
  }
  return { t, tiledHours: tiled, noTileHours: noTile, cover: cells ? inZone / cells : 0 };
}

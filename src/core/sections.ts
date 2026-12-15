import { Grid, Pt, worldToCell } from './grid';

/**
 * Split the field into sections along lines the user draws (UTM metres).
 * Lines run on past their ends to the edge of the field. Line cells become barriers, the rest is labelled by 4-connected flood fill,
 * barrier cells then join a neighbouring section, and slivers under `minCells`
 * merge into their largest neighbour. Returns section ids (-1 outside) and the count.
 */
export function sectionIds(g: Grid, mask: Uint8Array, lines: Pt[][], minCells = 25): { zone: Int8Array; n: number } {
  const n = g.w * g.h;
  const wall = new Uint8Array(n);
  // a line that stops short of the edge would split nothing, so both ends run on to the grid edge
  const reach = Math.hypot(g.w, g.h) * g.cell;
  const extend = (l: Pt[]): Pt[] => {
    if (l.length < 2) return l;
    const out = l.map((q) => [q[0], q[1]] as Pt);
    const push = (a: Pt, b: Pt): Pt => { const d = Math.hypot(a[0] - b[0], a[1] - b[1]) || 1; return [a[0] + ((a[0] - b[0]) / d) * reach, a[1] + ((a[1] - b[1]) / d) * reach]; };
    out.unshift(push(l[0], l[1]));
    out.push(push(l[l.length - 1], l[l.length - 2]));
    return out;
  };
  for (const line of lines.map(extend))
    for (let s = 0; s + 1 < line.length; s++) {
      const [ai, aj] = worldToCell(g, line[s][0], line[s][1]);
      const [bi, bj] = worldToCell(g, line[s + 1][0], line[s + 1][1]);
      const steps = Math.ceil(Math.hypot(bi - ai, bj - aj) * 3) + 1;
      for (let t = 0; t <= steps; t++) {
        const i = Math.round(ai + ((bi - ai) * t) / steps), j = Math.round(aj + ((bj - aj) * t) / steps);
        if (i >= 0 && j >= 0 && i < g.w && j < g.h) wall[j * g.w + i] = 1;
      }
    }
  const lab = new Int32Array(n).fill(-1);
  const sizes: number[] = [];
  for (let k0 = 0; k0 < n; k0++) {
    if (!mask[k0] || wall[k0] || lab[k0] >= 0) continue;
    const id = sizes.length;
    let c = 0;
    const st = [k0];
    lab[k0] = id;
    while (st.length) {
      const k = st.pop()!;
      c++;
      const i = k % g.w;
      for (const m of [i + 1 < g.w ? k + 1 : -1, i > 0 ? k - 1 : -1, k + g.w < n ? k + g.w : -1, k - g.w]) {
        if (m < 0 || !mask[m] || wall[m] || lab[m] >= 0) continue;
        lab[m] = id;
        st.push(m);
      }
    }
    sizes.push(c);
  }
  // barrier cells (and anything unlabelled) take a neighbour's label, repeated until stable
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    for (let k = 0; k < n; k++) {
      if (!mask[k] || lab[k] >= 0) continue;
      const i = k % g.w;
      for (const m of [i + 1 < g.w ? k + 1 : -1, i > 0 ? k - 1 : -1, k + g.w < n ? k + g.w : -1, k - g.w]) {
        if (m >= 0 && lab[m] >= 0) { lab[k] = lab[m]; sizes[lab[m]]++; changed = true; break; }
      }
    }
    if (!changed) break;
  }
  // merge slivers into the neighbour they touch most
  const order = sizes.map((s, id) => [s, id]).sort((a, b) => a[0] - b[0]);
  const remap = sizes.map((_, id) => id);
  const find = (x: number): number => (remap[x] === x ? x : (remap[x] = find(remap[x])));
  for (const [, id] of order) {
    if (sizes[find(id)] >= minCells || sizes.length < 2) continue;
    const touch = new Map<number, number>();
    for (let k = 0; k < n; k++) {
      if (lab[k] < 0 || find(lab[k]) !== find(id)) continue;
      const i = k % g.w;
      for (const m of [i + 1 < g.w ? k + 1 : -1, i > 0 ? k - 1 : -1, k + g.w < n ? k + g.w : -1, k - g.w]) {
        if (m < 0 || lab[m] < 0) continue;
        const o = find(lab[m]);
        if (o !== find(id)) touch.set(o, (touch.get(o) ?? 0) + 1);
      }
    }
    if (!touch.size) continue;
    const to = [...touch.entries()].sort((a, b) => b[1] - a[1])[0][0];
    sizes[to] += sizes[find(id)];
    remap[find(id)] = to;
  }
  // renumber 0..n-1, ordered north-west first so numbering reads naturally
  const firstSeen = new Map<number, number>();
  const zone = new Int8Array(n).fill(-1);
  for (let k = 0; k < n; k++) {
    if (lab[k] < 0) continue;
    const r = find(lab[k]);
    if (!firstSeen.has(r)) firstSeen.set(r, firstSeen.size);
    zone[k] = Math.min(127, firstSeen.get(r)!);
  }
  return { zone, n: firstSeen.size };
}

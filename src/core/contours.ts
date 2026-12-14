/** Marching-squares contour segments. Coordinates are in cell units (i = column, j = row, cell centres at integers). */
export interface Segment {
  level: number;
  a: [number, number];
  b: [number, number];
}

export function contourLevels(min: number, max: number, interval: number): number[] {
  const out: number[] = [];
  if (!(interval > 0) || !Number.isFinite(min) || !Number.isFinite(max)) return out;
  for (let v = Math.ceil(min / interval) * interval; v <= max; v += interval) out.push(+v.toFixed(6));
  return out;
}

export function contours(z: ArrayLike<number>, w: number, h: number, levels: number[], mask?: Uint8Array): Segment[] {
  const segs: Segment[] = [];
  const lerp = (v0: number, v1: number, lv: number) => (lv - v0) / (v1 - v0);
  for (let j = 0; j < h - 1; j++)
    for (let i = 0; i < w - 1; i++) {
      const k = j * w + i;
      if (mask && !(mask[k] && mask[k + 1] && mask[k + w] && mask[k + w + 1])) continue;
      const tl = z[k], tr = z[k + 1], bl = z[k + w], br = z[k + w + 1];
      if (Number.isNaN(tl + tr + bl + br)) continue;
      const lo = Math.min(tl, tr, bl, br), hi = Math.max(tl, tr, bl, br);
      for (const lv of levels) {
        if (lv < lo || lv > hi) continue;
        let c = 0;
        if (tl >= lv) c |= 8;
        if (tr >= lv) c |= 4;
        if (br >= lv) c |= 2;
        if (bl >= lv) c |= 1;
        if (c === 0 || c === 15) continue;
        const top: [number, number] = [i + lerp(tl, tr, lv), j];
        const right: [number, number] = [i + 1, j + lerp(tr, br, lv)];
        const bottom: [number, number] = [i + lerp(bl, br, lv), j + 1];
        const left: [number, number] = [i, j + lerp(tl, bl, lv)];
        const add = (a: [number, number], b: [number, number]) => segs.push({ level: lv, a, b });
        switch (c) {
          case 1: case 14: add(left, bottom); break;
          case 2: case 13: add(bottom, right); break;
          case 3: case 12: add(left, right); break;
          case 4: case 11: add(top, right); break;
          case 6: case 9: add(top, bottom); break;
          case 7: case 8: add(left, top); break;
          case 5: add(left, top); add(bottom, right); break;
          case 10: add(top, right); add(left, bottom); break;
        }
      }
    }
  return segs;
}

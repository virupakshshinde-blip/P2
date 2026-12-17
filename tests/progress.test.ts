import { describe, it, expect } from 'vitest';
import { checkProgress, autoOffset, averageHeight, progressCsv, defaultRadius } from '../src/core/progress';
import { parseSurveyCsv } from '../src/core/survey';
import { shotsCsv } from '../src/core/fieldMode';
import type { Grid } from '../src/core/grid';

// 40 x 40 cells of 2 m; ground slopes 0..0.78 m west to east, design flat at 0.4 m
const w = 40, h = 40, cell = 2;
const g: Grid = { w, h, cell, x0: 0, yTop: 80, z: Float32Array.from({ length: w * h }, (_, k) => (k % w) * 0.02) };
const surface = new Float32Array(w * h).fill(0.4);
const mask = new Uint8Array(w * h).fill(1);
const grid = (fn: (x: number, y: number) => number, step = 8) => {
  const p = [];
  for (let y = 4; y < 80; y += step) for (let x = 4; x < 80; x += step) p.push({ x, y, z: fn(x, y) });
  return p;
};
const orig = (x: number) => (x - 1) / cell * 0.02; // bilinear sample at cell-centre spacing

describe('progress check', () => {
  it('reads 0% when nothing has moved and 100% when the field is on grade', () => {
    const before = checkProgress(g, mask, surface, grid((x) => orig(x)), { tol: 0.03 });
    expect(before.stats.pctAll).toBeLessThan(0.01);
    expect(before.stats.coverage).toBeGreaterThan(0.95);
    // with nothing moved, remaining equals the plan cell for cell
    expect(before.remaining[5 * w + 3]).toBeCloseTo(0.4 - 3 * 0.02, 3);
    const after = checkProgress(g, mask, surface, grid(() => 0.4), { tol: 0.03 });
    expect(after.stats.pctAll).toBeGreaterThan(0.95);
    expect(after.stats.onGrade).toBe(after.stats.inField);
    expect(after.stats.remCut + after.stats.remFill).toBeLessThan(0.05 * (after.stats.plannedCut + after.stats.plannedFill));
  });
  it('splits cut and fill, and flags spots dug too deep', () => {
    // east half (cut) finished, west half (fill) untouched; one spot dug 10 cm too deep
    const pts = grid((x) => (x > 40 ? 0.4 : orig(x)));
    pts.push({ x: 70, y: 40, z: 0.3 });
    const r = checkProgress(g, mask, surface, pts, { tol: 0.03 });
    expect(r.stats.pctCut).toBeGreaterThan(0.8);
    expect(r.stats.pctFill).toBeLessThan(0.2);
    expect(r.points.find((p) => p.x === 70 && p.y === 40)!.status).toBe('overcut');
    expect(r.points.find((p) => p.x === 4 && p.y === 4)!.status).toBe('fill');
  });
  it('leaves cells out of reach of any point unchecked', () => {
    const r = checkProgress(g, mask, surface, [{ x: 10, y: 70, z: 0.4 }, { x: 14, y: 70, z: 0.4 }], { tol: 0.03, radius: 6 });
    expect(r.stats.coverage).toBeLessThan(0.05);
    expect(Number.isNaN(r.remaining[(h - 1) * w + (w - 1)])).toBe(true);
    expect(r.points.every((p) => p.status === 'ongrade')).toBe(true);
  });
  it('marks points off the field as outside and finds the datum shift from them', () => {
    const m2 = new Uint8Array(w * h);
    for (let k = 0; k < w * h; k++) if (k % w < 30) m2[k] = 1;
    // receiver reads 30 m low everywhere (ellipsoid vs lidar heights)
    const pts = [...grid((x) => orig(x) - 30)];
    const off = autoOffset(g, m2, surface, pts, 0.03)!;
    expect(off.from).toBe('outside');
    expect(off.offset).toBeCloseTo(30, 1);
    const r = checkProgress(g, m2, surface, pts, { tol: 0.03, offset: off.offset });
    expect(r.points.some((p) => p.status === 'outside')).toBe(true);
    expect(r.stats.pctAll).toBeLessThan(0.1);
  });
  it('averages GPS heights and writes a CSV', () => {
    const a = averageHeight([{ z: 50, acc: 0.01, t: -20000 }, { z: 10, acc: 0.02, t: 0 }, { z: 10.1, acc: 0.5, t: 1000 }])!;
    expect(a.z).toBeCloseTo(10, 2);
    // a sample from the last spot, a few metres back, is left out
    const b = averageHeight([{ z: 12, acc: 0.02, t: 0, x: 0, y: 0 }, { z: 10, acc: 0.02, t: 1000, x: 5, y: 0 }])!;
    expect(b.z).toBeCloseTo(10, 3);
    const r = checkProgress(g, mask, surface, [{ x: 10, y: 10, z: 0.4, id: 'A1' }], { tol: 0.03 });
    const csv = progressCsv(r, 32615, (x, y) => [x / 1000, y / 1000]).split('\n');
    expect(csv[0]).toContain('remaining_m');
    expect(csv[1]).toMatch(/^"A1",.*on grade$/);
    expect(defaultRadius([{ x: 0, y: 0 }, { x: 10, y: 0 }], 2)).toBeCloseTo(15);
  });
  it('re-imports its own field-points CSV with measured heights', () => {
    const csv = shotsCsv([{ n: 1, t: 0, lat: 35.1, lon: -90.2, x: 3, y: 4, acc: 2, ground: 10, design: 9.5, z: 9.6, zAcc: 0.02 },
      { n: 2, t: 0, lat: 35.2, lon: -90.3, x: 3, y: 4, acc: 2, ground: 10, design: 9.5 },
      { n: 3, t: 0, lat: 35.3, lon: -90.4, x: 3, y: 4, acc: 2, ground: 10, design: 9.5, z: 9.7 },
      { n: 4, t: 0, lat: 35.4, lon: -90.5, x: 3, y: 4, acc: 2, ground: 10, design: 9.5, z: 9.8 }], 32615);
    const p = parseSurveyCsv(csv);
    expect(p.geographic).toBe(true);
    expect(p.points).toHaveLength(3);
    expect(p.points[0]).toEqual({ x: -90.2, y: 35.1, z: 9.6 });
  });
});

import { describe, expect, test } from 'vitest';
import { polygonMask, type Grid, type Pt } from '../src/core/grid';
import { analyseDrainage, fieldOutlets, DI, DJ } from '../src/core/drainage';
import { targetedNetwork, pipeDistance, dryingTimes } from '../src/core/tileNet';
import { paddies } from '../src/core/levees';
import { haulEstimate } from '../src/core/haul';
import { blockPlan } from '../src/core/threedep';
import { vertexDistances, legGrades, profile } from '../src/core/profile';

// rolling field: two knobs, two low spots, draws running several ways
function field(n = 260, cell = 2): Grid {
  const z = new Float32Array(n * n);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const X = i * cell - 260, Y = 260 - j * cell;
    let v = 371 + 0.0008 * X - 0.0006 * Y + 5.5 * Math.exp(-((X - 60) ** 2 + (Y - 90) ** 2) / (2 * 60 ** 2)) - 1.2 * Math.exp(-((X + 120) ** 2 + (Y + 50) ** 2) / (2 * 50 ** 2));
    v += 0.6 * Math.sin(X / 70) * Math.cos(Y / 90);
    z[j * n + i] = v;
  }
  return { w: n, h: n, cell, x0: 0, yTop: n * cell, z };
}
const g = field();
const ring: Pt[] = [[30, 30], [490, 30], [490, 490], [30, 490]];
const mask = polygonMask(g, ring);
const d = analyseDrainage(g.z, g.w, g.h, g.cell, 0.03, mask);
const spec = { spacing: 27.4, depth: 0.91, minGrade: 0.001, dcMmDay: 9.5, n: 0.015, lateralMm: 101.6 };

describe('field parity pass', () => {
  test('outlets: a handful, each draining real area, biggest first', () => {
    const o = fieldOutlets(d, mask, g.w, g.h, g.cell);
    expect(o.length).toBeGreaterThan(0);
    expect(o.length).toBeLessThan(12);
    for (let k = 1; k < o.length; k++) expect(o[k - 1].area).toBeGreaterThanOrEqual(o[k].area);
    const field = mask.reduce((s, v) => s + v, 0) * 4;
    expect(o.reduce((s, q) => s + q.area, 0)).toBeLessThanOrEqual(field);
  });
  test('targeted tile is one system with one outlet', () => {
    const t = targetedNetwork(g, mask, d.dir, d.accum, spec, 4000)!;
    expect(t).not.toBeNull();
    expect(t.outlets).toHaveLength(1);
    expect(t.runs.length).toBeGreaterThan(2);
    expect(t.lines).toBeGreaterThan(1);
    expect(t.deepShare).toBeGreaterThanOrEqual(0);
    expect(t.deepShare).toBeLessThanOrEqual(1);
    expect(t.arrows.length).toBeGreaterThan(0);
    // fewer draws with a bigger threshold
    const few = targetedNetwork(g, mask, d.dir, d.accum, spec, 40000)!;
    const len = (x: typeof t) => [...x.lengthBySize.values()].reduce((a, b) => a + b, 0);
    expect(len(few)).toBeLessThan(len(t));
    // pipe falls at least the minimum grade from every upper end to the outlet
    for (const r of t.runs) expect(r.invertStart).toBeGreaterThanOrEqual(r.invertEnd - 1e-6);
  });
  test('a moved outlet and a no-tile area are honoured', () => {
    const t = targetedNetwork(g, mask, d.dir, d.accum, spec, 4000, { outletAt: [30, 260], noTile: [[[200, 200], [330, 200], [330, 330], [200, 330]]] })!;
    expect(Math.abs(t.outlet[0] - 31)).toBeLessThan(4);
    for (const r of t.runs) for (const [x, y] of r.pts) expect(x > 205 && x < 325 && y > 205 && y < 325 && r.kind === 'main' && r.pts.length > 50).toBe(false);
  });
  test('drying: tiled ground dries faster, coverage between 0 and 1', () => {
    const t = targetedNetwork(g, mask, d.dir, d.accum, spec, 4000)!;
    const dist = pipeDistance(g, mask, t.runs, 200);
    const dr = dryingTimes(dist, 'Silt loam', 9.5, 27.4);
    expect(dr.tiledHours).toBeLessThan(dr.noTileHours);
    expect(dr.noTileHours / 24).toBeGreaterThan(5);
    expect(dr.cover).toBeGreaterThan(0);
    expect(dr.cover).toBeLessThan(1);
  });
  test('paddies split the field between levees', () => {
    const p = paddies(g, g.z, mask, 0.25 * 0.3048);
    expect(p.count).toBeGreaterThan(5);
    expect(p.avgArea).toBeGreaterThan(0);
  });
  test('haul stays quick and sensible on a big field', () => {
    const surf = new Float32Array(g.z.length).fill(372);
    const t0 = performance.now();
    const h = haulEstimate(g, mask, surf);
    expect(performance.now() - t0).toBeLessThan(1500);
    expect(h.distance).toBeGreaterThan(0);
  });
  test('lidar requests are cut into 512 px pieces that tile the box exactly', () => {
    const plan = blockPlan(1300, 700);
    expect(plan).toHaveLength(3 * 2);
    expect(plan.reduce((s, b) => s + b.w * b.h, 0)).toBe(1300 * 700);
    expect(Math.max(...plan.map((b) => Math.max(b.w, b.h)))).toBeLessThanOrEqual(512);
  });
  test('profile legs: one grade per leg, point distances add up', () => {
    const line: Pt[] = [[40, 40], [400, 40], [400, 300]];
    const v = vertexDistances(line);
    expect(v).toEqual([0, 360, 620]);
    const gr = legGrades(profile(g, null, line, 2), v);
    expect(gr).toHaveLength(2);
    expect(gr.every(Number.isFinite)).toBe(true);
  });
});
void DI; void DJ;

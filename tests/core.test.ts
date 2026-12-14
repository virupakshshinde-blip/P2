import { describe, it, expect } from 'vitest';
import { Grid, polygonMask, polygonArea, pointInPolygon, sample, decodeSample } from '../src/core/grid';
import { fitPlane, balancePlane, earthwork, slopeSummary } from '../src/core/plane';
import { contours, contourLevels } from '../src/core/contours';
import { priorityFlood, analyseDrainage } from '../src/core/drainage';
import { createRain, stepRain, storedVolume } from '../src/core/rain';
import { parseSurveyCsv, idwGrid, compareToGrid, convexHull } from '../src/core/survey';
import { volumeBand } from '../src/core/uncertainty';
import { ageWarning, parseIndex } from '../src/core/lidarDate';
import { lonLatToUtm, utmToLonLat, utmZoneFor } from '../src/core/utm';
import { SAMPLE_DEM } from '../src/data/sampleDem';

function makeGrid(w: number, h: number, f: (x: number, y: number) => number, cell = 1): Grid {
  const z = new Float32Array(w * h);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) z[j * w + i] = f(i * cell + cell / 2, -(j * cell + cell / 2));
  return { w, h, cell, x0: 0, yTop: 0, z };
}
const all = (g: Grid) => new Uint8Array(g.w * g.h).fill(1);

describe('plane fit', () => {
  it('recovers an exact plane', () => {
    const g = makeGrid(50, 40, (x, y) => 10 + 0.002 * x - 0.001 * y);
    const p = fitPlane(g, all(g));
    expect(p.sx).toBeCloseTo(0.002, 9);
    expect(p.sy).toBeCloseTo(-0.001, 9);
    const w = earthwork(g, all(g), p);
    expect(w.cut).toBeLessThan(1e-3); // float32 rounding only
    expect(w.fill).toBeLessThan(1e-3);
  });
  it('balances cut to ratio × fill', () => {
    const g = makeGrid(60, 60, (x, y) => 5 + 0.3 * Math.sin(x / 9) * Math.cos(y / 7) + 0.001 * x);
    const { work } = balancePlane(g, all(g), fitPlane(g, all(g)), 1.2);
    expect(work.cut / work.fill).toBeCloseTo(1.2, 4);
  });
  it('cut equals fill at ratio 1 for a symmetric bump', () => {
    const g = makeGrid(41, 41, (x, y) => Math.cos(((x - 20.5) / 41) * Math.PI * 2) * Math.cos(((y + 20.5) / 41) * Math.PI * 2));
    const { work } = balancePlane(g, all(g), fitPlane(g, all(g)), 1);
    expect(Math.abs(work.cut - work.fill) / work.cut).toBeLessThan(1e-6);
  });
  it('box volume: a 1 m step over half a 10×10 field', () => {
    const g = makeGrid(10, 10, (x) => (x < 5 ? 1 : 0));
    const p = { a: 0.5, sx: 0, sy: 0, xc: 5, yc: -5 };
    const w = earthwork(g, all(g), p);
    expect(w.cut).toBeCloseTo(25, 6);
    expect(w.fill).toBeCloseTo(25, 6);
  });
  it('reports fall direction toward the low side', () => {
    expect(Math.round(slopeSummary({ a: 0, sx: 0, sy: 0.001, xc: 0, yc: 0 }).fallDir)).toBe(180);
    expect(Math.round(slopeSummary({ a: 0, sx: 0.001, sy: 0, xc: 0, yc: 0 }).fallDir)).toBe(270);
  });
});

describe('geometry', () => {
  it('polygon area and mask', () => {
    const sq: [number, number][] = [[0, 0], [10, 0], [10, -10], [0, -10]];
    expect(polygonArea(sq)).toBe(100);
    expect(pointInPolygon(5, -5, sq)).toBe(true);
    expect(pointInPolygon(15, -5, sq)).toBe(false);
    const g = makeGrid(20, 20, () => 1);
    const m = polygonMask(g, sq);
    expect(m.reduce((s, v) => s + v, 0)).toBe(100);
  });
  it('bilinear sample', () => {
    const g = makeGrid(10, 10, (x, y) => x + 2 * y);
    expect(sample(g, 3.25, -4.75)).toBeCloseTo(3.25 - 9.5, 5);
  });
  it('UTM round trip and zone', () => {
    expect(utmZoneFor(-90.02)).toBe(15);
    const [x, y] = lonLatToUtm(-90.02, 35.7, 15);
    const [lon, lat] = utmToLonLat(x, y, 15);
    expect(lon).toBeCloseTo(-90.02, 7);
    expect(lat).toBeCloseTo(35.7, 7);
  });
});

describe('contours', () => {
  it('levels and a straight contour on a ramp', () => {
    expect(contourLevels(0.05, 0.31, 0.1)).toEqual([0.1, 0.2, 0.3]);
    const w = 10, h = 5, z = new Float32Array(w * h);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) z[j * w + i] = i;
    const segs = contours(z, w, h, [4.5]);
    expect(segs.length).toBe(h - 1);
    for (const s of segs) { expect(s.a[0]).toBeCloseTo(4.5); expect(s.b[0]).toBeCloseTo(4.5); }
  });
});

describe('drainage', () => {
  it('fills a pit to its spill level', () => {
    const w = 5, h = 5, z = new Float32Array(w * h).fill(2);
    z[12] = 0; // centre pit
    const f = priorityFlood(z, w, h);
    expect(f[12]).toBe(2);
    const d = analyseDrainage(z, w, h, 1, 0.01);
    expect(d.ponds.length).toBe(1);
    expect(d.ponds[0].volume).toBeCloseTo(2);
  });
  it('flow accumulates down a slope', () => {
    const w = 6, h = 6, z = new Float32Array(w * h);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) z[j * w + i] = i; // drains west
    const d = analyseDrainage(z, w, h, 1);
    expect(d.ponds.length).toBe(0);
    const total = Array.from({ length: h }, (_, j) => d.accum[j * w]).reduce((s, v) => s + v, 0);
    expect(total).toBe(w * h);
  });
});

describe('rain model', () => {
  it('conserves mass and ponds water in a bowl', () => {
    const w = 21, h = 21, z = new Float32Array(w * h);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) z[j * w + i] = 0.01 * ((i - 10) ** 2 + (j - 10) ** 2);
    const s = createRain(z, w, h, 1);
    for (let t = 0; t < 400; t++) stepRain(s, 10, 1e-5, 2e-6);
    const balance = s.rained - s.infiltrated - s.runoff - storedVolume(s);
    expect(Math.abs(balance)).toBeLessThan(1e-3 * s.rained);
    expect(s.water[10 * w + 10]).toBeGreaterThan(s.water[0]);
  });
});

describe('survey import', () => {
  it('parses headers, ids and lat/lon', () => {
    const a = parseSurveyCsv('Point,Easting,Northing,Elevation\n1,100,200,50.1\n2,110,200,50.3\nbad,row\n');
    expect(a.points).toEqual([{ x: 100, y: 200, z: 50.1 }, { x: 110, y: 200, z: 50.3 }]);
    expect(a.skipped).toBe(1);
    const b = parseSurveyCsv('lat,lon,elev\n35.7,-90.02,70');
    expect(b.geographic).toBe(true);
    expect(b.points[0]).toEqual({ x: -90.02, y: 35.7, z: 70 });
    const c = parseSurveyCsv('1 ft\n'.replace(' ft', ',2,3'), 0.3048);
    expect(c.points[0].z).toBeCloseTo(0.9144);
  });
  it('IDW reproduces a plane closely and compares to a grid', () => {
    const pts = [] as { x: number; y: number; z: number }[];
    for (let x = 0; x <= 40; x += 5) for (let y = -40; y <= 0; y += 5) pts.push({ x, y, z: 1 + 0.01 * x });
    const g = idwGrid(pts, { w: 40, h: 40, cell: 1, x0: 0, yTop: 0 }, 8);
    expect(g.z[20 * 40 + 20]).toBeCloseTo(1 + 0.01 * 20.5, 1);
    const cmp = compareToGrid(pts, g)!;
    expect(Math.abs(cmp.bias)).toBeLessThan(0.02);
    expect(convexHull(pts.map((p) => [p.x, p.y] as [number, number])).length).toBe(4);
  });
});

describe('uncertainty band', () => {
  it('band widens with lidar error and contains the base estimate', () => {
    const g = makeGrid(60, 60, (x, y) => 5 + 0.2 * Math.sin(x / 11) + 0.15 * Math.cos(y / 8), 2);
    const m = all(g);
    const base = balancePlane(g, m, fitPlane(g, m), 1.2).work.cut;
    const small = volumeBand(g, m, 1.2, { rmse: 0.02, runs: 20 });
    const big = volumeBand(g, m, 1.2, { rmse: 0.15, runs: 20 });
    expect(big.cutP95 - big.cutP05).toBeGreaterThan(small.cutP95 - small.cutP05);
    expect(big.cutP05).toBeLessThanOrEqual(base);
    expect(big.cutP95).toBeGreaterThanOrEqual(base);
  });
});

describe('lidar date warning', () => {
  it('parses index results and grades age', () => {
    const info = parseIndex({ results: [
      { layerName: 'Lidar Point Cloud', attributes: { project: 'OLD', collect_start: '1/29/2014', collect_end: '1/30/2014', ql: 'QL 2' } },
      { layerName: 'Lidar Point Cloud', attributes: { project: 'NEW', collect_start: '12/5/2023', collect_end: '2/14/2024', ql: 'QL 1' } },
    ] })!;
    expect(info.project).toBe('NEW');
    expect(info.collectEnd).toBe('2024-02-14');
    expect(ageWarning(info, new Date('2025-01-01')).level).toBe('ok');
    expect(ageWarning(info, new Date('2029-01-01')).level).toBe('old');
    expect(ageWarning({ ...info, collectEnd: '2014-01-30' }, new Date('2026-12-15')).level).toBe('very-old');
  });
});

describe('sample data', () => {
  it('decodes the bundled 3DEP clip', () => {
    const g = decodeSample(SAMPLE_DEM);
    expect(g.z.length).toBe(390 * 420);
    let mn = Infinity, mx = -Infinity;
    for (const v of g.z) { mn = Math.min(mn, v); mx = Math.max(mx, v); }
    expect(mn).toBeGreaterThan(69);
    expect(mx).toBeLessThan(73);
  });
});

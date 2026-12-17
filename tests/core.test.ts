import { describe, it, expect } from 'vitest';
import { Grid, polygonMask, polygonArea, pointInPolygon, sample, decodeSample } from '../src/core/grid';
import { fitPlane, balancePlane, earthwork, slopeSummary } from '../src/core/plane';
import { contours, contourLevels } from '../src/core/contours';
import { priorityFlood, analyseDrainage } from '../src/core/drainage';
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

// ---- next stage: multi-plane, machine export, soil, haul ----
import { zoneIds, designZones, earthworkSurface } from '../src/core/zones';
import { haulEstimate, haulCost } from '../src/core/haul';
import { parseSoilGrids, textureClass, suggestedRatio } from '../src/core/soil';
import { asciiGrid, landXml, laserSheet } from '../src/core/machine';

describe('multi-plane design', () => {
  it('one zone matches the single balanced plane', () => {
    const g = makeGrid(40, 30, (x, y) => 5 + 0.003 * x + 0.0005 * y + 0.05 * Math.sin(x / 4) * Math.cos(y / 5));
    const m = all(g);
    const single = balancePlane(g, m, fitPlane(g, m), 1.2);
    const z = designZones(g, m, zoneIds(g, m, 1, 'ns'), 1, 1.2);
    expect(z.work.cut).toBeCloseTo(single.work.cut, 3);
    expect(z.maxStep).toBe(0);
  });
  it('splits into equal strips and fits each one', () => {
    // two different slopes north and south of the middle: two planes fit far better than one
    const g = makeGrid(40, 40, (x, y) => (y > -20 ? 10 + 0.01 * x : 10 - 0.01 * x));
    const m = all(g);
    const ids = zoneIds(g, m, 2, 'ns');
    const counts = [0, 0];
    ids.forEach((v) => counts[v]++);
    expect(counts[0]).toBe(800);
    expect(counts[1]).toBe(800);
    const two = designZones(g, m, ids, 2, 1);
    const one = designZones(g, m, zoneIds(g, m, 1, 'ns'), 1, 1);
    expect(two.work.cut).toBeLessThan(one.work.cut * 0.05);
    expect(two.planes[0].sx).toBeCloseTo(0.01, 4);
    expect(two.planes[1].sx).toBeCloseTo(-0.01, 4);
  });
  it('balances the whole field to the ratio', () => {
    const g = makeGrid(50, 50, (x, y) => 3 + 0.002 * x + 0.04 * Math.sin(x / 3 + y / 7));
    const m = all(g);
    const d = designZones(g, m, zoneIds(g, m, 3, 'ew'), 3, 1.3);
    expect(d.work.cut / d.work.fill).toBeCloseTo(1.3, 2);
    expect(earthworkSurface(g, m, d.surface).cut).toBeCloseTo(d.work.cut, 6);
  });
});

describe('haul', () => {
  it('matches cut to the nearest fill', () => {
    // west half 10 cm high, east half 10 cm low, flat design at 0; 10 m blocks
    const g = makeGrid(20, 10, (x) => (x < 10 ? 0.1 : -0.1));
    const surf = new Float32Array(200).fill(0);
    const h = haulEstimate(g, all(g), surf, 10);
    expect(h.cut).toBeCloseTo(10, 4);
    expect(h.fill).toBeCloseTo(10, 4);
    expect(h.distance).toBeCloseTo(10, 4);
    // mixed cut and fill inside one block only travel half a block
    const g2 = makeGrid(10, 10, (x) => (x < 5 ? 0.1 : -0.1));
    expect(haulEstimate(g2, all(g2), new Float32Array(100), 10).distance).toBeCloseTo(5, 4);
    const c = haulCost({ ...h, distance: 300 }, { perM3: 50, per100m: 10, m3PerHour: 5 });
    expect(c.unit).toBeCloseTo(70, 6);
    expect(c.total).toBeCloseTo(700, 3);
    expect(c.hours).toBeCloseTo(2, 6);
  });
});

describe('soil', () => {
  const layer = (name: string, v: number[]) => ({ name, unit_measure: { d_factor: 10 }, depths: ['0-5cm', '5-15cm', '15-30cm'].map((label, n) => ({ label, values: { mean: v[n] } })) });
  it('parses SoilGrids and weights by depth', () => {
    const t = parseSoilGrids({ properties: { layers: [layer('clay', [500, 500, 500]), layer('sand', [200, 200, 200]), layer('silt', [300, 300, 300])] } })!;
    expect(t.clay).toBeCloseTo(50, 6);
    expect(textureClass(t)).toBe('Clay');
    expect(suggestedRatio('Clay')).toBe(1.3);
    expect(parseSoilGrids({})).toBeNull();
  });
  it('classifies textures', () => {
    expect(textureClass({ clay: 3, sand: 92, silt: 5 })).toBe('Sand');
    expect(textureClass({ clay: 18, sand: 40, silt: 42 })).toBe('Loam');
    expect(textureClass({ clay: 15, sand: 20, silt: 65 })).toBe('Silt loam');
    expect(textureClass({ clay: 32, sand: 30, silt: 38 })).toBe('Clay loam');
    expect(textureClass({ clay: 45, sand: 5, silt: 50 })).toBe('Silty clay');
  });
});

describe('machine export', () => {
  const g = makeGrid(5, 4, (x, y) => 1 + 0.01 * x + 0.02 * y);
  const surf = Float32Array.from(g.z);
  surf[0] = NaN;
  it('writes an ESRI ASCII grid', () => {
    const t = asciiGrid(g, surf).trim().split('\n');
    expect(t[0]).toBe('ncols 5');
    expect(t[3]).toBe('yllcorner -4.000');
    expect(t.length).toBe(6 + 4);
    expect(t[6].split(' ')[0]).toBe('-9999');
  });
  it('writes a LandXML TIN without the missing corner', () => {
    const r = landXml(g, surf, 1, 32615);
    expect(r.points).toBe(19);
    expect(r.faces).toBe(2 * (4 * 3) - 2);
    expect(r.xml).toContain('epsgCode="32615"');
    expect(r.xml).toMatch(/<P id="1">-0\.500 1\.500 /); // northing easting elevation
  });
  it('writes a laser sheet per plane', () => {
    const s = laserSheet([fitPlane(g, all(g))], 32615, 'Test');
    expect(s).toContain('East-west grade (X):      1.000 %');
    expect(s).toContain('North-south grade (Y):    2.000 %');
  });
});

// ---- CutSheetRX-level workspace: sections, stakes, units, projects ----
import { sectionIds } from '../src/core/sections';
import { stakeGrid, stakesCsv } from '../src/core/stakes';
import { units } from '../src/core/units';
import { ringsFromGeoJson, ringsFromKml, saveProject, listProjects, deleteProject, SavedProject } from '../src/core/project';

describe('sections drawn with lines', () => {
  const g = makeGrid(60, 60, () => 1);
  const m = all(g);
  it('two crossing lines make four sections', () => {
    const s = sectionIds(g, m, [[[-5, -30], [65, -30]], [[30, 5], [30, -65]]]);
    expect(s.n).toBe(4);
    const counts = new Map<number, number>();
    s.zone.forEach((z) => counts.set(z, (counts.get(z) ?? 0) + 1));
    expect(counts.get(-1)).toBeUndefined(); // every cell in the field gets a section
    for (const c of counts.values()) expect(c).toBeGreaterThan(800);
  });
  it('a line that stops short is carried on to the field edge', () => {
    expect(sectionIds(g, m, [[[20, -30], [40, -30]]]).n).toBe(2);
  });
  it('balances each section on its own when asked', () => {
    const gg = makeGrid(60, 60, (x, y) => (y > -30 ? 10 + 0.01 * x : 12 - 0.02 * x) + 0.03 * Math.sin(x / 3));
    const s = sectionIds(gg, all(gg), [[[-5, -30], [65, -30]]]);
    const d = designZones(gg, all(gg), s.zone, s.n, 1.25, null, 40, 'section');
    for (const w of d.perZone) expect(w.cut / w.fill).toBeCloseTo(1.25, 2);
  });
});

describe('cut sheet stakes', () => {
  it('places stakes inside the boundary with row letters and cut values', () => {
    const g = makeGrid(100, 100, (x) => 5 + 0.01 * x);
    const design = new Float32Array(100 * 100).fill(5.5);
    const boundary: [number, number][] = [[0, 0], [100, 0], [100, -100], [0, -100]];
    const r = stakeGrid(g, boundary, design, null, 20);
    expect(r.stakes.length).toBe(25);
    const a1 = r.stakes.find((s) => s.id === 'A1')!;
    expect(a1.x).toBe(10); expect(a1.y).toBe(-10);
    expect(a1.cut).toBeCloseTo(5 + 0.1 - 5.5, 4);
    expect(r.stakes.find((s) => s.id === 'E5')).toBeTruthy();
    const csv = stakesCsv(r.stakes, (x, y) => [x, y], 32615, 'ft').split('\n');
    expect(csv[1]).toContain('cut_fill_ft');
    expect(csv[2].startsWith('A1,1,10.00,-10.00')).toBe(true);
  });
});

describe('units', () => {
  it('formats US and metric', () => {
    const us = units('us'), me = units('metric');
    expect(us.vol(0.764554858 * 1000)).toBe('1,000');
    expect(us.depth(0.3048)).toBe('1.00 ft');
    expect(us.area(4046.8564224 * 2)).toBe('2.0');
    expect(me.depth(0.123)).toBe('12 cm');
    expect(me.area(25000)).toBe('2.50');
    expect(us.toMetres(100)).toBeCloseTo(30.48, 6);
  });
});

describe('projects and boundary import', () => {
  it('reads GeoJSON and KML polygons', () => {
    const r = ringsFromGeoJson({ type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'MultiPolygon', coordinates: [[[[0, 0], [1, 0], [1, 1], [0, 0]]], [[[5, 5], [6, 5], [6, 6], [5, 6], [5, 5]]]] } }] });
    expect(r.length).toBe(2);
    expect(r[1].length).toBe(4); // closing point dropped
    const k = ringsFromKml('<kml><Polygon><outerBoundaryIs><LinearRing><coordinates>-90,35,0 -89.9,35,0 -89.9,35.1,0 -90,35,0</coordinates></LinearRing></outerBoundaryIs></Polygon></kml>');
    expect(k[0]).toEqual([[-90, 35], [-89.9, 35], [-89.9, 35.1]]);
  });
  it('saves, lists and deletes projects', () => {
    const mem: Record<string, string> = {};
    const store = { getItem: (k: string) => mem[k] ?? null, setItem: (k: string, v: string) => { mem[k] = v; } };
    const p: SavedProject = { name: 'A', savedAt: '2026-12-15', source: 'sample', boundary: [[0, 0], [1, 0], [1, 1]], sections: [], ratio: 1.2, balance: 'section', slopeMode: 'best', fixE: 0, fixN: 0, units: 'us', stakeSpacing: 30.48 };
    saveProject(p, store);
    saveProject({ ...p, name: 'B' }, store);
    saveProject({ ...p, ratio: 1.3 }, store);
    const l = listProjects(store);
    expect(l.map((q) => q.name)).toEqual(['A', 'B']);
    expect(l[0].ratio).toBe(1.3);
    expect(deleteProject('A', store).map((q) => q.name)).toEqual(['B']);
  });
});

// ---- shallow-water rain model ----
import { simulateFlow, coarsen } from '../src/core/flow';

describe('shallow-water flow', () => {
  it('conserves water on a sloping field and drains it off the low edge', () => {
    const g = makeGrid(40, 30, (x) => 10 - 0.005 * x, 2);
    const r = simulateFlow({ z: g.z, w: g.w, h: g.h, cell: 2, rainMmH: 50, stormMin: 30, durationMin: 90, soakMmH: 2, frameEverySec: 300 });
    const balance = r.stored + r.soaked + r.runoff;
    expect(Math.abs(balance - r.rained) / r.rained).toBeLessThan(1e-6);
    expect(r.runoff).toBeGreaterThan(0.5 * r.rained);
    expect(r.peakQ).toBeGreaterThan(0);
    expect(r.peakT).toBeLessThanOrEqual(30 * 60 + 600);
  });
  it('holds water in a bowl', () => {
    const g = makeGrid(30, 30, (x, y) => 5 + 0.002 * ((x - 30) ** 2 + (y + 30) ** 2), 2);
    const r = simulateFlow({ z: g.z, w: g.w, h: g.h, cell: 2, rainMmH: 40, stormMin: 30, durationMin: 60, soakMmH: 0 });
    expect(r.runoff / r.rained).toBeLessThan(0.05);
    expect(Math.abs(r.stored + r.runoff - r.rained) / r.rained).toBeLessThan(1e-6);
    expect(r.endWetArea).toBeGreaterThan(0);
    // deepest water at the bottom of the bowl
    let km = 0; r.maxDepth.forEach((v, k) => { if (v > r.maxDepth[km]) km = k; });
    expect(Math.abs((km % 30) - 14.5)).toBeLessThan(2.5);
  });
  it('coarsens a grid and its mask', () => {
    const c = coarsen(new Float32Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]), 4, 4, 2, new Uint8Array([1, 1, 0, 0, 1, 1, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1]));
    expect(Array.from(c.z)).toEqual([3.5, 5.5, 11.5, 13.5]);
    expect(Array.from(c.mask)).toEqual([1, 0, 1, 1]);
  });
});

// ---- levees and profile ----
import { contourLevees, chain, simplify } from '../src/core/levees';
import { profile, profileStats } from '../src/core/profile';

describe('rice levees', () => {
  it('lays straight levees across an even slope at the set drop', () => {
    // 200 m x 100 m field falling 0.2% to the east: 0.4 m of fall, so 0.05 m drop gives 7-8 levees
    const g = makeGrid(100, 50, (x) => 10 - 0.002 * x, 2);
    const lv = contourLevees(g, g.z, all(g), 0.05);
    expect(lv.length).toBeGreaterThanOrEqual(7);
    expect(lv.length).toBeLessThanOrEqual(8);
    for (const l of lv) {
      expect(l.length).toBeGreaterThan(90); // crosses the 100 m wide field north to south
      const xs = l.pts.map((p) => p[0]);
      expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(1); // straight north-south
      expect(l.pts.length).toBeLessThanOrEqual(3); // simplified
    }
    // successive levees are 25 m apart (0.05 m / 0.2%)
    const xs = lv.map((l) => l.pts[0][0]).sort((a, b) => a - b);
    expect(xs[1] - xs[0]).toBeCloseTo(25, 0);
  });
  it('chains segments and simplifies lines', () => {
    const c = chain([{ level: 1, a: [0, 0], b: [1, 0] }, { level: 1, a: [2, 0], b: [1, 0] }, { level: 1, a: [2, 0], b: [3, 1] }]);
    expect(c.length).toBe(1);
    expect(c[0].pts.length).toBe(4);
    expect(simplify([[0, 0], [1, 0.01], [2, 0], [3, 0]], 0.1)).toEqual([[0, 0], [3, 0]]);
  });
});

describe('elevation profile', () => {
  it('samples ground and design along a line', () => {
    const g = makeGrid(50, 50, (x) => 1 + 0.01 * x);
    const design = new Float32Array(2500).fill(1.2);
    const p = profile(g, design, [[5, -25], [45, -25]], 1);
    expect(p.length).toBe(41);
    expect(p[0].ground).toBeCloseTo(1.05, 4);
    expect(p[40].d).toBeCloseTo(40, 6);
    expect(p[10].design).toBeCloseTo(1.2, 6);
    const s = profileStats(p)!;
    expect(s.grade).toBeCloseTo(1, 4);
    expect(s.steepest).toBeCloseTo(1, 4);
  });
});

// ---- pond design ----
import { valleyDam, ringPit, lineCells } from '../src/core/pond';

describe('pond design', () => {
  // a V-shaped draw running south (y falls), banks rising 2% to each side, 0.5% down-valley
  const valley = makeGrid(80, 100, (x, y) => 10 + 0.02 * Math.abs(x - 80) + 0.005 * (y + 200), 2);
  it('holds water behind a valley dam up to the working level', () => {
    const d = valleyDam(valley, [[20, -120], [140, -120]], { crest: 10.95, topWidth: 3, sideSlope: 3 }, 0.3);
    expect(d.spillsAroundEnd).toBe(false);
    expect(d.reachesGridEdge).toBe(false);
    expect(d.level).toBeCloseTo(10.65, 5);
    expect(d.storage).toBeGreaterThan(0);
    expect(d.maxDepth).toBeGreaterThan(0.2);
    expect(d.damFill).toBeGreaterThan(0);
    expect(d.damLength).toBeCloseTo(120, 6);
    // water only upstream (north) of the dam
    let south = 0; d.water.forEach((v, k) => { if (v && Math.floor(k / 80) > 61) south++; });
    expect(south).toBe(0);
  });
  it('spills round the end of a dam that is too short', () => {
    const d = valleyDam(valley, [[60, -120], [100, -120]], { crest: 11.5, topWidth: 3, sideSlope: 3 }, 0.3);
    expect(d.spillsAroundEnd).toBe(true);
    expect(d.level).toBeLessThan(11.2);
  });
  it('balances a ring pit bank with its spoil', () => {
    const flat = makeGrid(60, 60, () => 5, 2);
    const r = ringPit(flat, [[30, -30], [90, -30], [90, -90], [30, -90]], 1.5, { topWidth: 3, sideSlope: 3 }, 0.3, 1.2);
    expect(r.floor).toBeCloseTo(3.5, 6);
    expect(r.bank).toBeCloseTo(r.dug / 1.2, -1);
    expect(r.crest).toBeGreaterThan(5);
    expect(r.storage).toBeGreaterThan(r.dug * 0.9);
  });
  it('rasterises lines without diagonal gaps', () => {
    const g = makeGrid(20, 20, () => 0);
    const c = lineCells(g, [[0.5, -0.5], [19.5, -19.5]]);
    for (let n = 1; n < c.length; n++) {
      const a = c[n - 1], b = c[n];
      expect(Math.abs((a % 20) - (b % 20)) + Math.abs(Math.floor(a / 20) - Math.floor(b / 20))).toBe(1);
    }
  });
});

// ---- tile drainage ----
import { tileLayout, pipeCapacity, sizeFor, tileCost, EXAMPLE_PRICE_PER_FT } from '../src/core/tile';

describe('tile drainage', () => {
  // 200 m square field falling 0.1% to the south; main runs north to south down the middle
  const g = makeGrid(100, 100, (x, y) => 10 + 0.001 * (y + 200), 2);
  const field: [number, number][] = [[0, 0], [200, 0], [200, -200], [0, -200]];
  const spec = { spacing: 20, depth: 1, minGrade: 0.001, dcMmDay: 9.5, n: 0.015, lateralMm: 100 };
  it('lays laterals both sides of the main to the field edge', () => {
    const lay = tileLayout(g, field, [[100, -2], [100, -198]], spec)!;
    const lats = lay.runs.filter((r) => r.kind === 'lateral');
    expect(lats.length).toBe(20); // 10 stations x 2 sides
    for (const l of lats) expect(l.length).toBeCloseTo(99, 0);
    expect(lay.drainedArea).toBeCloseTo(20 * 99 * 20, -2);
    // outlet at the low (south) end, pipe falling all the way
    expect(lay.outlet[1]).toBeCloseTo(-198, 6);
    const mains = lay.runs.filter((r) => r.kind === 'main');
    for (const r of mains) expect(r.invertEnd).toBeLessThan(r.invertStart);
    // main grows as it collects laterals
    expect(Math.max(...mains.map((r) => r.sizeIn))).toBeGreaterThanOrEqual(mains[0].sizeIn);
    expect(lay.peakFlow).toBeCloseTo(lay.drainedArea * 9.5 / 1000 / 86400, 9);
  });
  it('lays laterals the same whichever end the main is drawn from', () => {
    const a = tileLayout(g, field, [[100, -2], [100, -198]], spec)!, b = tileLayout(g, field, [[100, -198], [100, -2]], spec)!;
    expect(b.outlet).toEqual(a.outlet);
    expect(b.runs.filter((r) => r.kind === 'lateral').length).toBe(20);
  });
  it('sizes pipes with Manning and costs them', () => {
    expect(pipeCapacity(0.1016, 0.001, 0.015)).toBeCloseTo((0.312 / 0.015) * 0.1016 ** (8 / 3) * Math.sqrt(0.001), 9);
    expect(sizeFor(0.001, 0.001, 0.015)).toBe(4);
    expect(sizeFor(0.05, 0.001, 0.015)).toBeGreaterThan(6);
    const lay = tileLayout(g, field, [[100, -2], [100, -198]], spec)!;
    const c = tileCost(lay, EXAMPLE_PRICE_PER_FT, 0.5);
    expect(c.total).toBeCloseTo(c.pipe + c.install, 6);
    expect(c.pipe).toBeGreaterThan(0);
  });
});

import { hrdemTile, HRDEM_TILES, sourceOrder, terrariumHeight } from '../src/core/sources';
describe('elevation sources', () => {
  it('finds the HRDEM tile from the published grid', () => {
    expect(hrdemTile(1_600_000, -10)).toMatchObject({ id: '9_2', x0: 1_500_000, yTop: 0 });
    expect(hrdemTile(-2_400_000, 100)).toMatchObject({ id: '1_3', x0: -2_500_000, yTop: 500_000 });
    expect(hrdemTile(2_600_000, 600_000)).toMatchObject({ id: '11_4', yTop: 1_000_000 });
    expect(HRDEM_TILES.size).toBe(58);
  });
  it('tries the right services in order', () => {
    expect(sourceOrder(-90, 35.7)).toEqual(['3dep', 'global']);
    expect(sourceOrder(-80.25, 43.55)).toEqual(['3dep', 'hrdem', 'global']);
    expect(sourceOrder(-106.6, 52.1)).toEqual(['hrdem', 'global']);
    expect(sourceOrder(1.5, 45)).toEqual(['eu', 'global']);
    expect(sourceOrder(78, 21)).toEqual(['global']);
  });
  it('decodes Terrarium heights', () => {
    expect(terrariumHeight(128, 0, 0)).toBe(0);
    expect(terrariumHeight(128, 100, 128)).toBeCloseTo(100.5);
  });
});

import { describe, it, expect } from 'vitest';
import shp from 'shpjs';
import { Grid, polygonMask } from '../src/core/grid';
import { fitPlane, balancePlane } from '../src/core/plane';
import { optimiseSurface } from '../src/core/optimise';
import { analyseDrainage } from '../src/core/drainage';
import { designDxf } from '../src/core/dxf';
import { designShapefiles, crc32, utmPrj } from '../src/core/shp';
import { dataQuality } from '../src/core/quality';

function makeGrid(w: number, h: number, f: (x: number, y: number) => number, cell = 1): Grid {
  const z = new Float32Array(w * h);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) z[j * w + i] = f(i * cell + cell / 2, -(j * cell + cell / 2));
  return { w, h, cell, x0: 500000, yTop: 4000000, z };
}
const all = (g: Grid) => new Uint8Array(g.w * g.h).fill(1);

describe('optimised surface', () => {
  // a ridge with a hollow in it: one plane fits it badly, a custom surface far better
  const g = makeGrid(120, 100, (x, y) => 100 - 0.012 * Math.abs(x - 60) + 0.004 * y - 0.25 * Math.exp(-((x - 30) ** 2 + (y + 50) ** 2) / 120), 2);
  const mask = all(g);
  const opt = { spacing: 20, minSlope: 0.001, maxSlope: 0.02, outlet: 'edge' as const, ratio: 1.2 };
  const r = optimiseSurface(g, mask, opt);

  it('moves much less dirt than the best plane', () => {
    const plane = balancePlane(g, mask, fitPlane(g, mask), 1.2).work;
    expect(r.work.cut).toBeLessThan(plane.cut * 0.5);
  });
  it('balances cut to ratio × fill', () => {
    expect(r.work.cut / r.work.fill).toBeCloseTo(1.2, 2);
  });
  it('drains: no water stands on the design', () => {
    const d = analyseDrainage(Float32Array.from(r.surface, (v, k) => (mask[k] ? v : NaN)), g.w, g.h, g.cell, 0.003, mask);
    let wet = 0;
    for (let k = 0; k < d.depth.length; k++) if (d.depth[k] > 0.003) wet++;
    expect(wet).toBe(0);
    expect(r.flattestPct).toBeGreaterThanOrEqual(0.1 - 1e-6);
  });
  it('respects the steepest grade (allowing the drainage pass a small overshoot)', () => {
    expect(r.steepestPct).toBeLessThan(2.2);
  });
  it('drains to one outlet when asked', () => {
    const one = optimiseSurface(g, mask, { ...opt, outlet: 'lowest' });
    expect(one.outlet).not.toBeNull();
    const d = analyseDrainage(Float32Array.from(one.surface, (v, k) => (mask[k] ? v : NaN)), g.w, g.h, g.cell, 0.003, mask);
    expect(d.ponds.length).toBe(0);
  });
});

describe('machine-control exports', () => {
  const g = makeGrid(30, 20, (x, y) => 10 + 0.01 * x + 0.002 * y, 2);
  const boundary: [number, number][] = [[500002, 3999998], [500058, 3999998], [500058, 3999962], [500002, 3999962]];
  const mask = polygonMask(g, boundary);
  const surf = Float32Array.from(g.z, (v, k) => (mask[k] ? v - 0.05 : NaN));

  it('writes a DXF with faces, contours and the boundary', () => {
    const r = designDxf(g, surf, mask, boundary, 2, 0.1);
    expect(r.faces).toBeGreaterThan(50);
    expect(r.contours).toBeGreaterThan(3);
    expect(r.dxf).toContain('AC1009');
    expect(r.dxf.match(/\r\n3DFACE\r\n/g)!.length).toBe(r.faces);
    expect(r.dxf.trim().endsWith('EOF')).toBe(true);
  });

  it('writes shapefiles that a reader can open', async () => {
    const r = designShapefiles(g, surf, mask, boundary, 3, 32615, 'test');
    expect(r.points).toBeGreaterThan(10);
    const out = await shp(r.zip.buffer as ArrayBuffer);
    const layers = Array.isArray(out) ? out : [out];
    const pts = layers.find((l) => (l as { fileName?: string }).fileName?.includes('design_points'))!;
    const bnd = layers.find((l) => (l as { fileName?: string }).fileName?.includes('boundary'))!;
    expect(pts.features.length).toBe(r.points);
    const p0 = pts.features[0];
    expect(p0.geometry.type).toBe('Point');
    // reprojected to lon/lat through the .prj: UTM 15N near 500000 E is about 93° W
    expect((p0.geometry as { coordinates: number[] }).coordinates[0]).toBeCloseTo(-93, 0);
    expect(p0.properties!.CUT_M).toBeCloseTo(0.05, 3);
    expect(bnd.features[0].geometry.type).toBe('Polygon');
  });

  it('crc32 and projection helpers', () => {
    expect(crc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);
    expect(utmPrj(32615)).toContain('Central_Meridian",-93.0');
    expect(utmPrj(32755)).toContain('False_Northing",10000000.0');
    expect(utmPrj(3857)).toBeNull();
  });
});

describe('data quality', () => {
  const base = { inUs: true, cell: 1, gapShare: 0, rmse: 0.1, band: { cutP05: 900, cutP95: 1100, cutMean: 1000 }, fmtDepth: (m: number) => `${m} m`, fmtVol: (v: number) => String(v), volUnit: 'm³', today: new Date('2026-12-15') };
  it('rates fresh QL1 lidar as good', () => {
    const q = dataQuality({ ...base, source: '3dep', lidar: { project: 'x', collectStart: '2024-01-01', collectEnd: '2024-02-01', quality: 'QL 1', source: '' } });
    expect(q.rating).toBe('Good');
  });
  it('flags a fallback to rough terrain as poor', () => {
    const q = dataQuality({ ...base, source: 'global', lidar: null, cell: 3 });
    expect(q.rating).toBe('Poor');
    expect(q.items[0].note).toMatch(/did not answer/);
  });
  it('flags old lidar and gaps', () => {
    const q = dataQuality({ ...base, source: '3dep', gapShare: 0.05, lidar: { project: 'x', collectStart: '2020-04-01', collectEnd: '2020-04-30', quality: 'QL 2', source: '' } });
    expect(q.rating).toBe('Fair');
  });
});

import { ringsFromFile } from '../src/core/project';
import { pdfSafe } from '../src/core/report';
import { targetedLayout } from '../src/core/tile';
import { DI, DJ } from '../src/core/drainage';

describe('repair pass', () => {
  it('writes a .prj for NAD83 UTM, so the sample field round-trips through its own shapefile', async () => {
    expect(utmPrj(26915)).toContain('North_American_1983');
    expect(utmPrj(26915)).toContain('Central_Meridian",-93.0');
    expect(utmPrj(25832)).toContain('ETRS_1989');
    const g = makeGrid(60, 60, (x, y) => 50 + 0.001 * x + 0.002 * y, 2);
    const boundary: [number, number][] = [[500010, 3999990], [500110, 3999990], [500110, 3999890], [500010, 3999890]];
    const mask = polygonMask(g, boundary);
    const r = designShapefiles(g, g.z, mask, boundary, 4, 26915, 'nad');
    const rings = await ringsFromFile(new File([r.zip as BlobPart], 'nad.zip'));
    expect(rings.length).toBe(1);
    expect(rings[0][0][0]).toBeCloseTo(-93, 0);
    expect(rings[0][0][1]).toBeCloseTo(36.1, 0);
  });
  it('refuses a boundary file in metres instead of loading it off the globe', async () => {
    const gj = JSON.stringify({ type: 'Polygon', coordinates: [[[769100, 3954580], [769800, 3954580], [769800, 3955300], [769100, 3954580]]] });
    await expect(ringsFromFile(new File([gj], 'f.geojson'))).rejects.toThrow(/latitude/);
  });
  it('spells out symbols the PDF fonts cannot draw', () => {
    expect(pdfSafe('about ₹83,177 at ₹1.97/yd³')).toBe('about Rs 83,177 at Rs 1.97/yd³');
    expect(pdfSafe('Cut 2.0 ft · ±4%')).toBe('Cut 2.0 ft · ±4%');
  });
  it('marks every place a targeted tile system leaves the field', () => {
    // two valleys draining off opposite edges
    const g = makeGrid(80, 60, (x, y) => 10 + 0.02 * Math.min(Math.abs(x - 40), Math.abs(x - 120)) + (x < 80 ? -0.002 * y : 0.002 * y), 2);
    const mask = all(g);
    const d = analyseDrainage(g.z, g.w, g.h, g.cell, 0.03, mask);
    const lay = targetedLayout(g, mask, d.dir, d.accum, DI, DJ, { spacing: 20, depth: 1, minGrade: 0.001, dcMmDay: 9.5, n: 0.015, lateralMm: 100 }, 1000)!;
    expect(lay.outlets!.length).toBeGreaterThanOrEqual(2);
    expect(lay.outlets![0].flow).toBeGreaterThanOrEqual(lay.outlets![1].flow);
    expect(lay.peakFlow).toBeCloseTo(lay.outlets![0].flow, 9);
  });
});

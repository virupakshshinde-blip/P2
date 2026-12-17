import { describe, expect, it } from 'vitest';
import { tileXY, tilesForBox, boxAround, validOfflineField, MAX_OFFLINE_CELLS } from '../src/core/offline';
import { CSP } from '../vite.config';

const T = 'https://t.example/{z}/{y}/{x}';

describe('imagery tiles for an offline field', () => {
  it('finds the standard slippy-map tile', () => {
    expect(tileXY(0, 0, 1)).toEqual([1, 1]);
    expect(tileXY(-180, 85, 3)).toEqual([0, 0]);
    expect(tileXY(179.999, -85, 3)).toEqual([7, 7]);
    // Osceola, Arkansas at zoom 15 (the OSM formula, x = (lon+180)/360·2^z, y = (1 − asinh(tan φ)/π)/2·2^z)
    expect(tileXY(-89.95, 35.71, 15)).toEqual([8196, 12900]);
  });
  it('covers the box at every zoom and fills the template', () => {
    const box = boxAround([[-94.61, 43.67], [-94.6, 43.67], [-94.6, 43.68], [-94.61, 43.68]], 150);
    const { urls, maxZoom } = tilesForBox(box, T, 12, 19);
    expect(maxZoom).toBe(19);
    expect(urls.every((u) => /^https:\/\/t\.example\/\d+\/\d+\/\d+$/.test(u))).toBe(true);
    for (let z = 12; z <= 19; z++) expect(urls.some((u) => u.startsWith(`https://t.example/${z}/`))).toBe(true);
    expect(new Set(urls).size).toBe(urls.length);
  });
  it('drops the closest zooms when a big field would need too many tiles', () => {
    const box = boxAround([[-94.7, 43.6], [-94.6, 43.6], [-94.6, 43.7], [-94.7, 43.7]], 150); // about 8 x 11 km
    const r = tilesForBox(box, T, 12, 19, 1500);
    expect(r.urls.length).toBeLessThanOrEqual(1500);
    expect(r.maxZoom).toBeLessThan(19);
    expect(r.maxZoom).toBeGreaterThanOrEqual(14);
  });
  it('grows the box by the margin in metres', () => {
    const [w, s, e, n] = boxAround([[10, 50], [10.001, 50.001]], 100);
    expect((n - s) * 111_320).toBeCloseTo(200 + 0.001 * 111_320, 0);
    expect(w).toBeLessThan(10); expect(e).toBeGreaterThan(10.001);
  });
});

describe('offline fields read back from storage', () => {
  const project = { name: 'North 40', savedAt: '2026-12-17', source: 'live', boundary: [[0, 0], [1, 0], [1, 1]], sections: [], ratio: 1.2, balance: 'section', slopeMode: 'best', fixE: 0, fixN: 0, units: 'us', stakeSpacing: 30 };
  const good = {
    name: 'North 40', savedAt: '2026-12-17T10:00:00Z', project,
    ds: { name: 'Field', epsg: 26915, zone: 15, source: '3dep', lidar: null },
    grid: { w: 2, h: 2, cell: 1, x0: 0, yTop: 2, z: new Float32Array(4) },
    boundary: [[0, 0], [2, 0], [2, 2]], sections: [], tiles: ['https://t.example/1/1/1', 'javascript:alert(1)'], maxZoom: 19, bytes: 1000,
  };
  it('keeps a good record and drops non-https tile URLs', () => {
    const f = validOfflineField(good);
    expect(f?.name).toBe('North 40');
    expect(f?.tiles).toEqual(['https://t.example/1/1/1']);
  });
  it('rejects tampered records', () => {
    expect(validOfflineField(null)).toBeNull();
    expect(validOfflineField({ ...good, grid: { ...good.grid, w: 3 } })).toBeNull();
    expect(validOfflineField({ ...good, grid: { ...good.grid, z: [0, 0, 0, 0] } })).toBeNull();
    expect(validOfflineField({ ...good, ds: { ...good.ds, zone: 99 } })).toBeNull();
    expect(validOfflineField({ ...good, project: { ...project, units: '<img>' } })).toBeNull();
    expect(validOfflineField({ ...good, boundary: [[0, 0], [1, 'x'], [2, 2]] })).toBeNull();
    const big = Math.ceil(Math.sqrt(MAX_OFFLINE_CELLS)) + 1;
    expect(validOfflineField({ ...good, grid: { w: big, h: big, cell: 1, x0: 0, yTop: 0, z: new Float32Array(big * big) } })).toBeNull();
  });
});

describe('installable app', () => {
  it('lets the page load its own manifest and service worker under the CSP', () => {
    expect(CSP).toContain("manifest-src 'self'");
    expect(CSP).toMatch(/worker-src 'self'/);
  });
});

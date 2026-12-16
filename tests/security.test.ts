import { describe, expect, it } from 'vitest';
import { ringsFromGeoJson, ringsFromKml, listProjects, validProject, MAX_RINGS } from '../src/core/project';
import { readDemFile } from '../src/core/demFile';
import { CSP } from '../vite.config';

describe('untrusted boundary files', () => {
  it('ignores malformed GeoJSON instead of crashing', () => {
    expect(ringsFromGeoJson(null)).toEqual([]);
    expect(ringsFromGeoJson({ type: 'Polygon', coordinates: null })).toEqual([]);
    expect(ringsFromGeoJson({ type: 'MultiPolygon', coordinates: [null, 5, 'x'] })).toEqual([]);
    expect(ringsFromGeoJson({ type: 'Polygon', coordinates: [[[0, 0], 'bad', [1, 0], [1, 'NaN'], [1, 1]]] })).toEqual([[[0, 0], [1, 0], [1, 1]]]);
    expect(ringsFromGeoJson({ type: 'FeatureCollection', features: 'nope' })).toEqual([]);
  });
  it('survives deeply nested input', () => {
    let o: unknown = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1]]] };
    for (let k = 0; k < 100_000; k++) o = [o];
    expect(ringsFromGeoJson(o)).toEqual([]);
  });
  it('stops at the polygon limit', () => {
    const poly = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1]]] };
    expect(() => ringsFromGeoJson(new Array(MAX_RINGS + 1).fill(poly))).toThrow(/polygons/);
  });
  it('scans KML in linear time, even with no closing tags', () => {
    const t0 = Date.now();
    expect(ringsFromKml('<outerBoundaryIs>'.repeat(200_000))).toEqual([]);
    expect(ringsFromKml('<outerBoundaryIs><coordinates>'.repeat(100_000))).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe('saved projects read back from storage', () => {
  const good = { name: 'A', savedAt: 'x', source: 'sample', boundary: [[0, 0], [1, 0], [1, 1]], sections: [], ratio: 1.2, balance: 'section', slopeMode: 'best', fixE: 0, fixN: 0, units: 'us', stakeSpacing: 30 };
  it('keeps good entries and drops tampered ones', () => {
    const bad = [null, 5, { ...good, name: 7 }, { ...good, boundary: [[0, 0], [999, 0], [1, 1]] }, { ...good, units: '<img>' }, { ...good, stakeSpacing: 'x' }];
    const store = { getItem: () => JSON.stringify([good, ...bad]) };
    expect(listProjects(store).map((p) => p.name)).toEqual(['A']);
    expect(listProjects({ getItem: () => '{"not":"a list"}' })).toEqual([]);
    expect(listProjects({ getItem: () => 'not json' })).toEqual([]);
    expect(validProject(good)).not.toBeNull();
  });
});

describe('uploaded GeoTIFF', () => {
  it('rejects files that are not GeoTIFFs with a clear message', async () => {
    await expect(readDemFile(new TextEncoder().encode('hello').buffer as ArrayBuffer)).rejects.toThrow(/not a GeoTIFF/);
  });
});

describe('content security policy', () => {
  it('allows no inline or eval script and no plugins', () => {
    const script = CSP.split('; ').find((d) => d.startsWith('script-src'))!;
    expect(script).toBe("script-src 'self' 'wasm-unsafe-eval'");
    expect(CSP).toContain("object-src 'none'");
    expect(CSP).not.toMatch(/'unsafe-eval'/);
  });
});

import { describe, it, expect } from 'vitest';
import { farmRow, sortFarm, farmTotals, farmBounds, farmCsv, validSummary } from '../src/core/farm';
import { validProject, saveProject, listProjects, SavedProject } from '../src/core/project';
import { units } from '../src/core/units';

// a 200 m x 100 m box near Osceola, Arkansas (about 2 ha), built from metres per degree at that latitude
const lat0 = 35.7, lon0 = -89.97;
const dLat = 1 / 110_950, dLon = 1 / (111_320 * Math.cos((lat0 * Math.PI) / 180));
const box = (w: number, h: number, ox = 0): [number, number][] => [
  [lon0 + ox * dLon, lat0], [lon0 + (ox + w) * dLon, lat0], [lon0 + (ox + w) * dLon, lat0 + h * dLat], [lon0 + ox * dLon, lat0 + h * dLat],
];
const proj = (name: string, boundary: [number, number][], summary?: SavedProject['summary']): SavedProject => ({
  name, savedAt: '2026-12-17T10:00:00.000Z', source: 'live', boundary, sections: [], ratio: 1.3, balance: 'field',
  slopeMode: 'best', fixE: 0, fixN: 0, units: 'us', stakeSpacing: 30, summary,
});
const sum = (cut: number, wet = 0) => ({ cut, fill: cut / 1.3, maxCut: 0.3, maxFill: 0.25, relief: 1.2, outlets: 2, wet, elevation: '3DEP QL1' });

class Mem { m = new Map<string, string>(); getItem(k: string) { return this.m.get(k) ?? null; } setItem(k: string, v: string) { this.m.set(k, v); } }

describe('farm view', () => {
  it('measures each field from its saved outline', () => {
    const r = farmRow(proj('North 40', box(200, 100)));
    expect(r.area).toBeGreaterThan(19_900); expect(r.area).toBeLessThan(20_100);
    expect(r.perimeter).toBeGreaterThan(595); expect(r.perimeter).toBeLessThan(605);
    expect(r.sections).toBe(1);
    expect(Number.isNaN(r.cutPerHa)).toBe(true);
  });
  it('works out cut per hectare and standing-water share', () => {
    const r = farmRow(proj('A', box(200, 100), sum(600, 1000)));
    expect(r.cutPerHa).toBeCloseTo(300, -1);
    expect(r.wetShare).toBeCloseTo(0.05, 2);
  });
  it('sorts both ways and keeps fields without results last', () => {
    const rows = [proj('Small', box(100, 100), sum(100)), proj('Old', box(300, 300)), proj('Big', box(300, 100), sum(2000))].map(farmRow);
    expect(sortFarm(rows, 'cut', true).map((r) => r.name)).toEqual(['Big', 'Small', 'Old']);
    expect(sortFarm(rows, 'cut', false).map((r) => r.name)).toEqual(['Small', 'Big', 'Old']);
    expect(sortFarm(rows, 'area', true)[0].name).toBe('Old');
    expect(sortFarm(rows, 'name', false).map((r) => r.name)).toEqual(['Big', 'Old', 'Small']);
  });
  it('totals area for all fields and volumes for fields with results', () => {
    const t = farmTotals([proj('A', box(100, 100), sum(100)), proj('B', box(100, 100))].map(farmRow));
    expect(t.fields).toBe(2); expect(t.withResults).toBe(1); expect(t.cut).toBe(100);
    expect(t.area).toBeGreaterThan(19_900);
  });
  it('fits a box round every field', () => {
    const b = farmBounds([farmRow(proj('A', box(100, 100))), farmRow(proj('B', box(100, 100, 1000)))])!;
    expect(b[0]).toBeCloseTo(lat0); expect(b[2]).toBeCloseTo(lon0); expect(b[3]).toBeGreaterThan(lon0 + 1000 * dLon);
    expect(farmBounds([])).toBeNull();
  });
  it('writes a CSV in the units on screen, safe to open in a spreadsheet', () => {
    const rows = [proj('=HYPERLINK("x")', box(200, 100), sum(764.554858)), proj('Plain, field', box(100, 100))].map(farmRow);
    const csv = farmCsv(rows, units('us')).trim().split('\n');
    expect(csv[0]).toContain('Cut (yd³)');
    expect(csv[1].startsWith(`"'=HYPERLINK(""x"")"`)).toBe(true);
    expect(csv[1].split(',')[4]).toBe('1000'); // 764.55 m³ = 1000 yd³
    expect(csv[2].startsWith('"Plain, field"')).toBe(true);
    expect(farmCsv(rows, units('metric'))).toContain('Cut (m³)');
  });
  it('keeps the summary through save and load, and drops a damaged one', () => {
    const st = new Mem();
    saveProject(proj('A', box(100, 100), sum(500, 20)), st);
    expect(listProjects(st)[0].summary?.cut).toBe(500);
    expect(validProject({ ...proj('B', box(100, 100)), summary: { cut: 'lots' } })?.summary).toBeUndefined();
    expect(validSummary({ ...sum(10), wet: -1 })).toBeUndefined();
    expect(validProject(proj('C', box(100, 100)))?.summary).toBeUndefined();
  });
});

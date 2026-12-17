// Farm view: every saved field side by side, so a grower can see where the dirt work and the water problems are.
import type { LonLat, SavedProject } from './project';
import type { Units } from './units';
import { lonLatToUtm, utmZoneFor } from './utm';
import { polygonArea } from './grid';

/** Results worked out when a field was saved, so the farm table needs no elevation download. All metres. */
export interface FieldSummary {
  cut: number; // m³
  fill: number; // m³
  maxCut: number; // m
  maxFill: number; // m
  relief: number; // m, highest minus lowest ground in the field
  outlets: number;
  wet: number; // m² where water stands after rain
  elevation: string; // where the heights came from
}

const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v);

/** A summary read back from storage, or undefined if it is missing or damaged. */
export function validSummary(x: unknown): FieldSummary | undefined {
  const s = x as FieldSummary;
  if (!s || typeof s !== 'object') return undefined;
  if (![s.cut, s.fill, s.maxCut, s.maxFill, s.relief, s.outlets, s.wet].every(num)) return undefined;
  if ([s.cut, s.fill, s.relief, s.outlets, s.wet].some((v) => v < 0)) return undefined;
  return { cut: s.cut, fill: s.fill, maxCut: s.maxCut, maxFill: s.maxFill, relief: s.relief, outlets: s.outlets, wet: s.wet, elevation: typeof s.elevation === 'string' ? s.elevation.slice(0, 200) : '' };
}

export interface FarmRow {
  name: string;
  savedAt: string;
  ring: LonLat[];
  area: number; // m²
  perimeter: number; // m
  centre: LonLat;
  sections: number;
  summary?: FieldSummary;
  /** Cut per hectare, m³/ha; NaN without a summary. */
  cutPerHa: number;
  /** Share of the field where water stands, 0..1; NaN without a summary. */
  wetShare: number;
}

/** Field outline in metres (the UTM zone of its first corner), for area and length. */
function ringMetres(ring: LonLat[]) {
  const zone = utmZoneFor(ring[0][0]);
  return ring.map(([lon, lat]) => lonLatToUtm(lon, lat, zone, ring[0][1] >= 0));
}

export function farmRow(p: SavedProject): FarmRow {
  const m = ringMetres(p.boundary);
  const area = polygonArea(m);
  let perimeter = 0;
  for (let k = 0; k < m.length; k++) {
    const a = m[k], b = m[(k + 1) % m.length];
    perimeter += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  const lon = p.boundary.reduce((s, q) => s + q[0], 0) / p.boundary.length;
  const lat = p.boundary.reduce((s, q) => s + q[1], 0) / p.boundary.length;
  const s = p.summary;
  return {
    name: p.name, savedAt: p.savedAt, ring: p.boundary, area, perimeter, centre: [lon, lat],
    sections: p.sections.length + 1, summary: s,
    cutPerHa: s && area > 0 ? s.cut / (area / 1e4) : NaN,
    wetShare: s && area > 0 ? Math.min(1, s.wet / area) : NaN,
  };
}

export type FarmSort = 'name' | 'area' | 'cut' | 'fill' | 'cutPerHa' | 'maxCut' | 'relief' | 'wet' | 'savedAt';

const KEY: Record<FarmSort, (r: FarmRow) => number | string> = {
  name: (r) => r.name.toLowerCase(),
  area: (r) => r.area,
  cut: (r) => r.summary?.cut ?? NaN,
  fill: (r) => r.summary?.fill ?? NaN,
  cutPerHa: (r) => r.cutPerHa,
  maxCut: (r) => r.summary?.maxCut ?? NaN,
  relief: (r) => r.summary?.relief ?? NaN,
  wet: (r) => r.wetShare,
  savedAt: (r) => r.savedAt,
};

/** Sorted copy. Fields with no saved results always go last, whichever way the column runs. */
export function sortFarm(rows: FarmRow[], by: FarmSort, desc: boolean): FarmRow[] {
  const f = KEY[by];
  return [...rows].sort((a, b) => {
    const x = f(a), y = f(b);
    const xn = typeof x === 'number' && Number.isNaN(x), yn = typeof y === 'number' && Number.isNaN(y);
    if (xn || yn) return xn === yn ? 0 : xn ? 1 : -1;
    const c = x < y ? -1 : x > y ? 1 : 0;
    return desc ? -c : c;
  });
}

export interface FarmTotals {
  fields: number;
  area: number;
  /** Fields that have saved results, and the totals over just those. */
  withResults: number;
  cut: number;
  fill: number;
  wet: number;
}

export function farmTotals(rows: FarmRow[]): FarmTotals {
  const t: FarmTotals = { fields: rows.length, area: 0, withResults: 0, cut: 0, fill: 0, wet: 0 };
  for (const r of rows) {
    t.area += r.area;
    if (!r.summary) continue;
    t.withResults++; t.cut += r.summary.cut; t.fill += r.summary.fill; t.wet += r.summary.wet;
  }
  return t;
}

/** Box round all the fields, as [south, north, west, east] (the map's goto order). */
export function farmBounds(rows: { ring: LonLat[] }[]): [number, number, number, number] | null {
  let s = Infinity, n = -Infinity, w = Infinity, e = -Infinity;
  for (const r of rows) for (const [lon, lat] of r.ring) { s = Math.min(s, lat); n = Math.max(n, lat); w = Math.min(w, lon); e = Math.max(e, lon); }
  return Number.isFinite(s) ? [s, n, w, e] : null;
}

const csvCell = (v: string | number) => {
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s) && typeof v === 'string') s = `'${s}`; // a field name must not run as a spreadsheet formula
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** The comparison table as CSV, in the units on screen. */
export function farmCsv(rows: FarmRow[], U: Units): string {
  const us = U.sys === 'us';
  const vol = (m3: number) => Math.round(us ? m3 / 0.764554858 : m3);
  const dep = (m: number) => +U.depthValue(m).toFixed(2);
  const per = us ? 'yd³/ac' : 'm³/ha';
  const head = ['Field', `Area (${U.areaUnit})`, `Perimeter (${U.distUnit})`, 'Sections', `Cut (${U.volUnit})`, `Fill (${U.volUnit})`, `Cut per area (${per})`,
    `Deepest cut (${U.depthUnit})`, `Deepest fill (${U.depthUnit})`, `Relief (${U.depthUnit})`, 'Outlets', 'Standing water (%)', 'Elevation', 'Latitude', 'Longitude', 'Saved'];
  const lines = [head.map(csvCell).join(',')];
  for (const r of rows) {
    const s = r.summary;
    const cpa = us ? r.cutPerHa / 0.764554858 / 2.4710538 : r.cutPerHa;
    lines.push([
      r.name, U.area(r.area), Math.round(us ? r.perimeter / 0.3048 : r.perimeter), r.sections,
      s ? vol(s.cut) : '', s ? vol(s.fill) : '', s ? Math.round(cpa) : '',
      s ? dep(s.maxCut) : '', s ? dep(s.maxFill) : '', s ? dep(s.relief) : '', s ? s.outlets : '', s ? (r.wetShare * 100).toFixed(1) : '',
      s?.elevation ?? '', +r.centre[1].toFixed(6), +r.centre[0].toFixed(6), r.savedAt.slice(0, 10),
    ].map(csvCell).join(','));
  }
  return lines.join('\n') + '\n';
}

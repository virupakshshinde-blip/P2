// Saving projects in the browser, and importing field boundaries (GeoJSON, KML, zipped shapefile).
import type { UnitSystem } from './units';
import { validSummary, type FieldSummary } from './farm';

export type LonLat = [number, number];

export interface SavedProject {
  name: string;
  savedAt: string;
  source: 'sample' | 'live';
  boundary: LonLat[];
  sections: LonLat[][];
  ratio: number;
  balance: 'section' | 'field';
  slopeMode: 'best' | 'fixed';
  fixE: number;
  fixN: number;
  units: UnitSystem;
  stakeSpacing: number; // metres
  /** Volumes and water results at save time, for the farm view. Older saves have none. */
  summary?: FieldSummary;
}

// Storage key kept from the app's earlier name so projects saved before the rename still open.
const KEY = 'p2.projects.v1';

/** Limits on imported boundary files, so a huge or hostile file gives a clear message instead of freezing the tab. */
export const MAX_BOUNDARY_BYTES = 50 * 1024 * 1024;
export const MAX_RINGS = 10_000;
export const MAX_RING_POINTS = 200_000;

const isLonLat = (p: unknown): p is LonLat => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]) && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;

/** A saved project read back from storage, or null if it is not one TerraGrade wrote (storage can be edited or corrupted). */
export function validProject(x: unknown): SavedProject | null {
  const q = x as SavedProject;
  if (!q || typeof q !== 'object' || typeof q.name !== 'string' || !q.name || q.name.length > 200) return null;
  if (!Array.isArray(q.boundary) || q.boundary.length < 3 || q.boundary.length > MAX_RING_POINTS || !q.boundary.every(isLonLat)) return null;
  if (!Array.isArray(q.sections) || !q.sections.every((l) => Array.isArray(l) && l.every(isLonLat))) return null;
  if (![q.ratio, q.fixE, q.fixN, q.stakeSpacing].every(Number.isFinite) || q.stakeSpacing <= 0) return null;
  if (q.balance !== 'section' && q.balance !== 'field') return null;
  if (q.slopeMode !== 'best' && q.slopeMode !== 'fixed') return null;
  if (q.units !== 'us' && q.units !== 'metric') return null;
  return { ...q, savedAt: typeof q.savedAt === 'string' ? q.savedAt : '', source: q.source === 'live' ? 'live' : 'sample', summary: validSummary(q.summary) };
}

export function listProjects(store: Pick<Storage, 'getItem'> = localStorage): SavedProject[] {
  try {
    const all: unknown = JSON.parse(store.getItem(KEY) || '[]');
    return Array.isArray(all) ? all.map(validProject).filter((p): p is SavedProject => p !== null) : [];
  } catch { return []; }
}

export function saveProject(p: SavedProject, store: Pick<Storage, 'getItem' | 'setItem'> = localStorage): SavedProject[] {
  const all = listProjects(store).filter((q) => q.name !== p.name);
  all.unshift(p);
  store.setItem(KEY, JSON.stringify(all.slice(0, 50)));
  return listProjects(store);
}

export function deleteProject(name: string, store: Pick<Storage, 'getItem' | 'setItem'> = localStorage): SavedProject[] {
  store.setItem(KEY, JSON.stringify(listProjects(store).filter((q) => q.name !== name)));
  return listProjects(store);
}

/** Outer rings of every polygon in a GeoJSON object, as lon/lat. */
export function ringsFromGeoJson(gj: unknown): LonLat[][] {
  const out: LonLat[][] = [];
  // the file is untrusted: check every level is the shape GeoJSON promises, and stop at sane sizes and depths
  const ring = (r: unknown) => {
    if (out.length >= MAX_RINGS) throw new Error(`more than ${MAX_RINGS} polygons`);
    if (Array.isArray(r)) out.push(clean(r as unknown[]));
  };
  const geom = (g: unknown, depth: number) => {
    const x = g as { type?: unknown; coordinates?: unknown; geometries?: unknown };
    if (!x || typeof x !== 'object' || depth > 32) return;
    if (x.type === 'Polygon' && Array.isArray(x.coordinates)) ring(x.coordinates[0]);
    else if (x.type === 'MultiPolygon' && Array.isArray(x.coordinates)) for (const p of x.coordinates) { if (Array.isArray(p)) ring(p[0]); }
    else if (x.type === 'GeometryCollection' && Array.isArray(x.geometries)) for (const y of x.geometries) geom(y, depth + 1);
  };
  const walk = (o: unknown, depth: number) => {
    if (depth > 32) return;
    if (Array.isArray(o)) { for (const y of o) walk(y, depth + 1); return; }
    const x = o as { type?: unknown; features?: unknown; geometry?: unknown };
    if (!x || typeof x !== 'object') return;
    if (x.type === 'FeatureCollection') { if (Array.isArray(x.features)) for (const y of x.features) walk(y, depth + 1); }
    else if (x.type === 'Feature') geom(x.geometry, depth + 1);
    else geom(x, depth + 1);
  };
  walk(gj, 0);
  return out.filter((r) => r.length >= 3);
}

function clean(ring: unknown[]): LonLat[] {
  if (ring.length > MAX_RING_POINTS) throw new Error(`a polygon has more than ${MAX_RING_POINTS} corners`);
  const r = ring.filter((p): p is unknown[] => Array.isArray(p)).map((p) => [Number(p[0]), Number(p[1])] as LonLat).filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (r.length > 1 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1]) r.pop();
  return r;
}

/** Polygon outer rings from KML text (Polygon > outerBoundaryIs > coordinates). */
export function ringsFromKml(text: string): LonLat[][] {
  // a plain linear scan (not one big regex), so a hostile file can't make the search take forever
  const out: LonLat[][] = [];
  const low = text.toLowerCase();
  let at = 0;
  for (;;) {
    const ob = low.indexOf('<outerboundaryis', at);
    if (ob < 0) break;
    const c0 = low.indexOf('<coordinates>', ob);
    if (c0 < 0) break;
    const c1 = low.indexOf('</coordinates>', c0);
    if (c1 < 0) break;
    at = c1 + 14;
    if (out.length >= MAX_RINGS) throw new Error(`more than ${MAX_RINGS} polygons`);
    const ring = text.slice(c0 + 13, c1).trim().split(/\s+/).map((t) => t.split(',').map(Number)).filter((a) => a.length >= 2 && a.every(Number.isFinite)).map((a) => [a[0], a[1]] as LonLat);
    if (ring.length >= 3) out.push(clean(ring));
  }
  return out;
}

export async function ringsFromFile(f: File): Promise<LonLat[][]> {
  const name = f.name.toLowerCase();
  if (f.size > MAX_BOUNDARY_BYTES) throw new Error(`the file is ${(f.size / 1048576).toFixed(0)} MB; boundary files over ${MAX_BOUNDARY_BYTES / 1048576} MB are not read`);
  let rings: LonLat[][];
  if (name.endsWith('.zip')) {
    const shp = (await import('shpjs')).default as (b: ArrayBuffer) => Promise<unknown>;
    rings = ringsFromGeoJson(await shp(await f.arrayBuffer()));
  } else {
    const text = await f.text();
    rings = name.endsWith('.kml') || text.trimStart().startsWith('<') ? ringsFromKml(text) : ringsFromGeoJson(JSON.parse(text));
  }
  // metres read as degrees put the field off the globe: say so rather than load nonsense
  if (rings.some((r) => r.some(([lon, lat]) => !(Math.abs(lon) <= 180 && Math.abs(lat) <= 90))))
    throw new Error(name.endsWith('.zip') ? 'the shapefile is not in latitude/longitude and has no .prj file; add the .prj to the zip' : 'the coordinates are not latitude/longitude (WGS 84)');
  return rings;
}

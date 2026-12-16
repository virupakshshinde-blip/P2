// Saving projects in the browser, and importing field boundaries (GeoJSON, KML, zipped shapefile).
import type { UnitSystem } from './units';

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
}

const KEY = 'p2.projects.v1';

export function listProjects(store: Pick<Storage, 'getItem'> = localStorage): SavedProject[] {
  try { return JSON.parse(store.getItem(KEY) || '[]') as SavedProject[]; } catch { return []; }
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
  const geom = (g: { type: string; coordinates: unknown; geometries?: unknown[] } | null) => {
    if (!g) return;
    if (g.type === 'Polygon') out.push(clean((g.coordinates as LonLat[][])[0]));
    else if (g.type === 'MultiPolygon') for (const p of g.coordinates as LonLat[][][]) out.push(clean(p[0]));
    else if (g.type === 'GeometryCollection') for (const x of g.geometries ?? []) geom(x as never);
  };
  const walk = (o: unknown) => {
    if (Array.isArray(o)) { o.forEach(walk); return; }
    const x = o as { type?: string; features?: unknown[]; geometry?: unknown };
    if (!x || typeof x !== 'object') return;
    if (x.type === 'FeatureCollection') x.features?.forEach(walk);
    else if (x.type === 'Feature') geom(x.geometry as never);
    else geom(x as never);
  };
  walk(gj);
  return out.filter((r) => r.length >= 3);
}

function clean(ring: LonLat[]): LonLat[] {
  const r = ring.map((p) => [+p[0], +p[1]] as LonLat);
  if (r.length > 1 && r[0][0] === r[r.length - 1][0] && r[0][1] === r[r.length - 1][1]) r.pop();
  return r;
}

/** Polygon outer rings from KML text (Polygon > outerBoundaryIs > coordinates). */
export function ringsFromKml(text: string): LonLat[][] {
  const out: LonLat[][] = [];
  const re = /<outerBoundaryIs>[\s\S]*?<coordinates>([\s\S]*?)<\/coordinates>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const ring = m[1].trim().split(/\s+/).map((t) => t.split(',').map(Number)).filter((a) => a.length >= 2 && a.every(Number.isFinite)).map((a) => [a[0], a[1]] as LonLat);
    if (ring.length >= 3) out.push(clean(ring));
  }
  return out;
}

export async function ringsFromFile(f: File): Promise<LonLat[][]> {
  const name = f.name.toLowerCase();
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

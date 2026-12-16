/** Lidar collection dates and quality from the USGS 3DEP Elevation Index, plus an age warning. */
export interface LidarInfo {
  project: string;
  collectStart: string; // ISO date
  collectEnd: string;
  quality: string; // e.g. "QL 1"
  source: string;
}

export const INDEX_URL = 'https://index.nationalmap.gov/arcgis/rest/services/3DEPElevationIndex/MapServer/identify';

function iso(us: string): string {
  // "12/5/2023" -> "2023-12-05"
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(us || '');
  if (!m) return '';
  return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
}

/** Pick the newest point-cloud project from an identify response. */
export function parseIndex(json: { results?: { layerName: string; attributes: Record<string, string> }[] }): LidarInfo | null {
  const rows = (json.results || []).filter((r) => /lidar point cloud|dem - source/i.test(r.layerName) && r.attributes.collect_end);
  if (!rows.length) return null;
  rows.sort((a, b) => iso(b.attributes.collect_end).localeCompare(iso(a.attributes.collect_end)));
  const a = rows[0].attributes;
  return { project: a.project, collectStart: iso(a.collect_start), collectEnd: iso(a.collect_end), quality: a.ql || 'Unknown', source: 'USGS 3DEP Elevation Index' };
}

export async function fetchLidarInfo(lon: number, lat: number): Promise<LidarInfo | null> {
  const d = 0.01;
  const q = new URLSearchParams({
    geometry: `${lon},${lat}`, geometryType: 'esriGeometryPoint', sr: '4326', layers: 'all', tolerance: '1',
    mapExtent: `${lon - d},${lat - d},${lon + d},${lat + d}`, imageDisplay: '400,400,96', returnGeometry: 'false', f: 'json',
  });
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15_000);
  try {
    const r = await fetch(`${INDEX_URL}?${q}`, { signal: ctl.signal });
    if (!r.ok) throw new Error(`Elevation index HTTP ${r.status}`);
    return parseIndex(await r.json());
  } finally { clearTimeout(t); }
}

export interface AgeWarning {
  years: number;
  level: 'ok' | 'old' | 'very-old';
  message: string;
}

/** Fields change: tillage, past levelling and settling move the surface. Flag data older than 3 or 7 years. */
export function ageWarning(info: LidarInfo | null, today: Date = new Date()): AgeWarning {
  if (!info || !info.collectEnd) return { years: NaN, level: 'old', message: 'Lidar flight date unknown. Check the field before trusting volumes.' };
  const end = new Date(info.collectEnd + 'T00:00:00');
  const years = (today.getTime() - end.getTime()) / (365.25 * 864e5);
  const y = years.toFixed(1);
  if (years > 7) return { years, level: 'very-old', message: `Lidar is ${y} years old (flown ${info.collectEnd}). The field has probably changed; survey before you grade.` };
  if (years > 3) return { years, level: 'old', message: `Lidar is ${y} years old (flown ${info.collectEnd}). Spot-check with a survey if the field was worked since.` };
  return { years, level: 'ok', message: `Lidar flown ${info.collectEnd} (${y} years ago), ${info.quality}.` };
}

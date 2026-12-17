import { Grid, Pt, sample } from './grid';

export interface SurveyPoint {
  x: number;
  y: number;
  z: number;
}

export interface ParsedSurvey {
  points: SurveyPoint[];
  geographic: boolean; // true when x/y look like lon/lat degrees
  skipped: number;
}

const XN = ['x', 'e', 'east', 'easting', 'lon', 'long', 'longitude'];
const YN = ['y', 'n', 'north', 'northing', 'lat', 'latitude'];
const ZN = ['z', 'elev', 'elevation', 'h', 'height', 'alt', 'altitude', 'z_m', 'elev_m', 'elevation_m', 'measured_z_m', 'asbuilt_m'];

/** Parse CSV/TSV text of x,y,z points. Header optional; extra columns (point id, code) are tolerated. */
export function parseSurveyCsv(text: string, zScale = 1): ParsedSurvey {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!lines.length) return { points: [], geographic: false, skipped: 0 };
  const sep = lines[0].includes('\t') ? '\t' : lines[0].includes(';') && !lines[0].includes(',') ? ';' : ',';
  const split = (l: string) => l.split(sep).map((c) => c.trim().replace(/^"|"$/g, ''));
  let xi = 0, yi = 1, zi = 2, start = 0;
  const head = split(lines[0]).map((c) => c.toLowerCase());
  if (head.some((c) => Number.isNaN(parseFloat(c)))) {
    const find = (names: string[], d: number) => {
      const k = head.findIndex((c) => names.includes(c));
      return k >= 0 ? k : d;
    };
    xi = find(XN, 0); yi = find(YN, 1); zi = find(ZN, 2);
    // a lat + lon pair wins over loose names like "n" (a point number in TerraGrade's own field CSV)
    const la = head.findIndex((c) => c === 'lat' || c === 'latitude'), lo = head.findIndex((c) => ['lon', 'long', 'longitude'].includes(c));
    if (la >= 0 && lo >= 0) { xi = lo; yi = la; }
    // "lat,lon" order in header: x should be lon
    start = 1;
  } else {
    // headerless: if 4+ numeric columns, assume id,x,y,z
    const cols = split(lines[0]);
    if (cols.length >= 4) { xi = 1; yi = 2; zi = 3; }
  }
  const points: SurveyPoint[] = [];
  let skipped = 0;
  for (let k = start; k < lines.length; k++) {
    const c = split(lines[k]);
    const x = parseFloat(c[xi]), y = parseFloat(c[yi]), z = parseFloat(c[zi]);
    if ([x, y, z].some((v) => !Number.isFinite(v))) { skipped++; continue; }
    points.push({ x, y, z: z * zScale });
  }
  const geographic = points.length > 0 && points.every((p) => Math.abs(p.x) <= 180 && Math.abs(p.y) <= 90);
  return { points, geographic, skipped };
}

/** Inverse-distance-weighted grid from points (power 2, k nearest within radius), bucketed for speed. */
export function idwGrid(points: SurveyPoint[], template: Omit<Grid, 'z'>, radius: number, k = 8): Grid {
  const { w, h, cell, x0, yTop } = template;
  const bs = Math.max(radius, cell);
  const buckets = new Map<string, SurveyPoint[]>();
  for (const p of points) {
    const key = `${Math.floor(p.x / bs)},${Math.floor(p.y / bs)}`;
    const b = buckets.get(key);
    if (b) b.push(p); else buckets.set(key, [p]);
  }
  const z = new Float32Array(w * h).fill(NaN);
  const near: [number, number][] = [];
  for (let j = 0; j < h; j++) {
    const y = yTop - (j + 0.5) * cell;
    for (let i = 0; i < w; i++) {
      const x = x0 + (i + 0.5) * cell;
      near.length = 0;
      const bx = Math.floor(x / bs), by = Math.floor(y / bs);
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const b = buckets.get(`${bx + dx},${by + dy}`);
          if (!b) continue;
          for (const p of b) {
            const d2 = (p.x - x) ** 2 + (p.y - y) ** 2;
            if (d2 <= radius * radius) near.push([d2, p.z]);
          }
        }
      if (!near.length) continue;
      near.sort((a, b) => a[0] - b[0]);
      let sw = 0, sz = 0;
      for (let q = 0; q < Math.min(k, near.length); q++) {
        const [d2, pz] = near[q];
        if (d2 < 1e-6) { sw = 1; sz = pz; break; }
        const wt = 1 / d2;
        sw += wt; sz += wt * pz;
      }
      z[j * w + i] = sz / sw;
    }
  }
  return { ...template, z };
}

/** Compare survey elevations with the lidar grid: bias (lidar − survey) and RMSE, after removing nothing. */
export function compareToGrid(points: SurveyPoint[], g: Grid) {
  const res: number[] = [];
  for (const p of points) {
    const v = sample(g, p.x, p.y);
    if (!Number.isNaN(v)) res.push(v - p.z);
  }
  if (!res.length) return null;
  const mean = res.reduce((s, v) => s + v, 0) / res.length;
  const rmse = Math.sqrt(res.reduce((s, v) => s + v * v, 0) / res.length);
  const sd = Math.sqrt(res.reduce((s, v) => s + (v - mean) ** 2, 0) / res.length);
  return { n: res.length, bias: mean, rmse, sd };
}

/** Bounding grid template around points with a margin. */
export function templateFor(points: Pt[], cell: number, margin = 10): Omit<Grid, 'z'> {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (const [x, y] of points) {
    minX = Math.min(minX, x); maxX = Math.max(maxX, x);
    minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
  const x0 = Math.floor((minX - margin) / cell) * cell;
  const yTop = Math.ceil((maxY + margin) / cell) * cell;
  const w = Math.ceil((maxX + margin - x0) / cell);
  const h = Math.ceil((yTop - (minY - margin)) / cell);
  return { w, h, cell, x0, yTop };
}

/** Convex hull (monotone chain) — used as a default boundary for survey-only fields. */
export function convexHull(pts: Pt[]): Pt[] {
  const p = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o: Pt, a: Pt, b: Pt) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower: Pt[] = [], upper: Pt[] = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

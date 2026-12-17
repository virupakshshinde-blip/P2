// National lidar terrain models in Europe, read straight from each country's open map service as a GeoTIFF.
// Each service is asked for the field's box in its own national grid; the answer is resampled onto the UTM grid.
// A service that fails (outside its country, no data yet, offline or not allowing browser requests) is skipped
// and the loader falls through to the next source, ending at the worldwide 30 m terrain.
import proj4 from 'proj4';
import { fromArrayBuffer } from 'geotiff';
import type { Grid } from './grid';
import { fetchWithTimeout } from './threedep';
import { utmToLonLat } from './utm';

export interface EuService {
  id: string;
  country: string;
  label: string;
  /** Native cell size of the model, metres. */
  res: number;
  /** Projection of the national grid (proj4 string). */
  crs: string;
  /** Rough country box, used only to choose which services to try. */
  covers: (lon: number, lat: number) => boolean;
  /** GeoTIFF request for a box in the national grid, w x h pixels. */
  url: (x0: number, y0: number, x1: number, y1: number, w: number, h: number) => string;
  /** Biggest image the service hands out in one request. */
  maxPx: number;
}

const UTM = (zone: number) => `+proj=utm +zone=${zone} +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs`;
const RD = '+proj=sterea +lat_0=52.15616055555555 +lon_0=5.38763888888889 +k=0.9999079 +x_0=155000 +y_0=463000 +ellps=bessel +towgs84=565.417,50.3319,465.552,-0.398957,0.343988,-1.8774,4.0725 +units=m +no_defs';
const L93 = '+proj=lcc +lat_0=46.5 +lon_0=3 +lat_1=49 +lat_2=44 +x_0=700000 +y_0=6600000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs';

const box = (a: number, b: number, c: number, d: number) => (lon: number, lat: number) => lon > a && lon < c && lat > b && lat < d;
const f = (v: number) => v.toFixed(2);

export const EU_SERVICES: EuService[] = [
  {
    id: 'nl-ahn', country: 'Netherlands', label: 'AHN 0.5 m lidar DTM (PDOK)', res: 0.5, crs: RD, maxPx: 4000,
    covers: box(3.2, 50.7, 7.3, 53.6),
    url: (x0, y0, x1, y1) => `https://service.pdok.nl/rws/ahn/wcs/v1_0?service=WCS&version=2.0.1&request=GetCoverage&coverageId=dtm_05m&format=image/tiff&subset=x(${f(x0)},${f(x1)})&subset=y(${f(y0)},${f(y1)})`,
  },
  {
    id: 'fr-ign', country: 'France', label: 'IGN RGE ALTI 1 m / LiDAR HD DTM', res: 1, crs: L93, maxPx: 2048,
    covers: box(-5.2, 42.3, 8.3, 51.1),
    url: (x0, y0, x1, y1, w, h) => `https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap&LAYERS=ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES&STYLES=&CRS=EPSG:2154&BBOX=${f(x0)},${f(y0)},${f(x1)},${f(y1)}&WIDTH=${w}&HEIGHT=${h}&FORMAT=image/geotiff`,
  },
  {
    id: 'de-nrw', country: 'Germany (North Rhine-Westphalia)', label: 'DGM1 1 m lidar DTM (Geobasis NRW)', res: 1, crs: UTM(32), maxPx: 4000,
    covers: box(5.85, 50.3, 9.47, 52.54),
    url: (x0, y0, x1, y1) => `https://www.wcs.nrw.de/geobasis/wcs_nw_dgm?SERVICE=WCS&VERSION=2.0.1&REQUEST=GetCoverage&COVERAGEID=nw_dgm&FORMAT=image/tiff&SUBSET=x(${f(x0)},${f(x1)})&SUBSET=y(${f(y0)},${f(y1)})`,
  },
  {
    id: 'es-ign', country: 'Spain', label: 'IGN MDT05 5 m (from PNOA lidar)', res: 5, crs: UTM(30), maxPx: 4000,
    covers: box(-9.4, 35.9, 3.4, 43.9),
    url: (x0, y0, x1, y1) => `https://servicios.idee.es/wcs-inspire/mdt?SERVICE=WCS&VERSION=2.0.1&REQUEST=GetCoverage&COVERAGEID=Elevacion25830_5&FORMAT=image/tiff&SUBSET=x(${f(x0)},${f(x1)})&SUBSET=y(${f(y0)},${f(y1)})`,
  },
];

/** Services whose country box holds the point, best resolution first. */
export const euServicesAt = (lon: number, lat: number) => EU_SERVICES.filter((s) => s.covers(lon, lat)).sort((a, b) => a.res - b.res);

export const validHeight = (v: number) => Number.isFinite(v) && v > -500 && v < 9000;

/** Bilinear sample of a north-up raster (row 0 at yTop). NaN outside or on no-data. */
export function sampleBilinear(z: ArrayLike<number>, w: number, h: number, x0: number, yTop: number, rx: number, ry: number, x: number, y: number) {
  const fx = (x - x0) / rx - 0.5, fy = (yTop - y) / ry - 0.5;
  const i = Math.max(0, Math.min(w - 2, Math.floor(fx))), j = Math.max(0, Math.min(h - 2, Math.floor(fy)));
  if (fx < -0.5 || fy < -0.5 || fx > w - 0.5 || fy > h - 0.5 || w < 2 || h < 2) return NaN;
  const a = z[j * w + i], b = z[j * w + i + 1], c = z[(j + 1) * w + i], d = z[(j + 1) * w + i + 1];
  if (!validHeight(a) || !validHeight(b) || !validHeight(c) || !validHeight(d)) return NaN;
  const tx = Math.min(1, Math.max(0, fx - i)), ty = Math.min(1, Math.max(0, fy - j));
  return a * (1 - tx) * (1 - ty) + b * tx * (1 - ty) + c * (1 - tx) * ty + d * tx * ty;
}

/** Field box (UTM) to a padded box in the service's grid, plus the pixel size to ask for. */
export function requestBox(s: EuService, x0: number, y0: number, x1: number, y1: number, zone: number, north: boolean, cell: number) {
  const tr = proj4('EPSG:4326', s.crs);
  const pts: [number, number][] = [];
  for (const [x, y] of [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [(x0 + x1) / 2, y0], [(x0 + x1) / 2, y1], [x0, (y0 + y1) / 2], [x1, (y0 + y1) / 2]])
    pts.push(tr.forward(utmToLonLat(x, y, zone, north)) as [number, number]);
  const res0 = Math.max(s.res, cell);
  const pad = 3 * res0;
  let bx0 = Math.min(...pts.map((p) => p[0])) - pad, bx1 = Math.max(...pts.map((p) => p[0])) + pad;
  let by0 = Math.min(...pts.map((p) => p[1])) - pad, by1 = Math.max(...pts.map((p) => p[1])) + pad;
  // snap to the native grid so the service needs no resampling
  bx0 = Math.floor(bx0 / s.res) * s.res; by0 = Math.floor(by0 / s.res) * s.res; bx1 = Math.ceil(bx1 / s.res) * s.res; by1 = Math.ceil(by1 / s.res) * s.res;
  const res = Math.max(res0, (bx1 - bx0) / s.maxPx, (by1 - by0) / s.maxPx);
  return { bx0, by0, bx1, by1, w: Math.max(2, Math.round((bx1 - bx0) / res)), h: Math.max(2, Math.round((by1 - by0) / res)), tr };
}

export async function fetchEuService(s: EuService, g: Grid, zone: number, north: boolean): Promise<Grid> {
  const x0 = g.x0, x1 = g.x0 + g.w * g.cell, y1 = g.yTop, y0 = g.yTop - g.h * g.cell;
  const { bx0, by0, bx1, by1, w, h, tr } = requestBox(s, x0, y0, x1, y1, zone, north, g.cell);
  const r = await fetchWithTimeout(s.url(bx0, by0, bx1, by1, w, h), 45_000);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const type = r.headers.get('content-type') ?? '';
  if (/xml|html|json|text/i.test(type)) throw new Error('the service sent an error page, not terrain');
  const tif = await fromArrayBuffer(await r.arrayBuffer());
  const img = await tif.getImage(0);
  const W = img.getWidth(), H = img.getHeight();
  // georeferencing from the file when it has it, else the box that was asked for
  let ox = bx0, oy = by1, rx = (bx1 - bx0) / W, ry = (by1 - by0) / H;
  try { const [a, , , d] = img.getBoundingBox(); const [sx, sy] = img.getResolution(); ox = a; oy = d; rx = Math.abs(sx); ry = Math.abs(sy); } catch { /* use the request box */ }
  const nd = img.getGDALNoData();
  const ras = (await img.readRasters({ samples: [0], interleave: true })) as unknown as ArrayLike<number>;
  const z = nd == null ? ras : Float32Array.from(ras as ArrayLike<number>, (v) => (v === nd ? NaN : v));
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      const [X, Y] = tr.forward(utmToLonLat(g.x0 + (i + 0.5) * g.cell, g.yTop - (j + 0.5) * g.cell, zone, north));
      g.z[j * g.w + i] = sampleBilinear(z, W, H, ox, oy, rx, ry, X, Y);
    }
  return g;
}

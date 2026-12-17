// National lidar terrain models (Europe, New Zealand, Japan, Australia), read straight from each country's open map service as a GeoTIFF.
// Each service is asked for the field's box in its own national grid; the answer is resampled onto the UTM grid.
// A service that fails (outside its country, no data yet, offline or not allowing browser requests) is skipped
// and the loader falls through to the next source, ending at the worldwide 30 m terrain.
import proj4 from 'proj4';
import { fromArrayBuffer, fromUrl } from 'geotiff';
import type { Grid } from './grid';
import { fetchWithTimeout } from './threedep';
import { utmToLonLat } from './utm';
import { openTiff, PROXY_URL, viaProxy } from './proxy';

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
  /** GeoTIFF request for a box in the national grid, w x h pixels. Services without one use `tiles`. */
  url?: (x0: number, y0: number, x1: number, y1: number, w: number, h: number) => string;
  /** Tiled services: find the cloud-optimised GeoTIFFs covering a box (in the national grid). */
  tiles?: (x0: number, y0: number, x1: number, y1: number, res: number) => Promise<TileRef[]>;
  /** Services with their own reader (for example web map tiles holding heights). */
  sampler?: (x0: number, y0: number, x1: number, y1: number) => Promise<Sampler>;
  /** Biggest image the service hands out in one request. */
  maxPx: number;
  /** Only reachable through TerraGrade's terrain proxy (the service needs a key); skipped when no proxy is set up. */
  needsProxy?: boolean;
}

const UTM = (zone: number) => `+proj=utm +zone=${zone} +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs`;
const RD = '+proj=sterea +lat_0=52.15616055555555 +lon_0=5.38763888888889 +k=0.9999079 +x_0=155000 +y_0=463000 +ellps=bessel +towgs84=565.417,50.3319,465.552,-0.398957,0.343988,-1.8774,4.0725 +units=m +no_defs';
const L93 = '+proj=lcc +lat_0=46.5 +lon_0=3 +lat_1=49 +lat_2=44 +x_0=700000 +y_0=6600000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs';

export type Sampler = (X: number, Y: number) => number;

/** One cloud-optimised GeoTIFF tile and its extent in the national grid. */
export interface TileRef { href: string; x0: number; y0: number; x1: number; y1: number }

const BL72 = '+proj=lcc +lat_0=90 +lon_0=4.36748666666667 +lat_1=51.1666672333333 +lat_2=49.8333339 +x_0=150000.013 +y_0=5400088.438 +ellps=intl +towgs84=-106.869,52.2978,-103.724,0.3366,-0.457,1.8422,-1.2747 +units=m +no_defs';
const KROVAK = '+proj=krovak +lat_0=49.5 +lon_0=24.8333333333333 +alpha=30.2881397527778 +k=0.9999 +x_0=0 +y_0=0 +ellps=bessel +towgs84=589,76,480,0,0,0,0 +units=m +no_defs';
const LV95 = '+proj=somerc +lat_0=46.9524055555556 +lon_0=7.43958333333333 +k_0=1 +x_0=2600000 +y_0=1200000 +ellps=bessel +towgs84=674.374,15.056,405.346,0,0,0,0 +units=m +no_defs';

const NZTM = '+proj=tmerc +lat_0=0 +lon_0=173 +k=0.9996 +x_0=1600000 +y_0=10000000 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs';
const ALBERS_AU = '+proj=aea +lat_0=0 +lon_0=132 +lat_1=-18 +lat_2=-36 +x_0=0 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs';
const MERC = 'EPSG:3857';
/** OSGB36 / British National Grid, with the standard 7-parameter shift (good to a couple of metres; OSTN15 is finer). */
const BNG = '+proj=tmerc +lat_0=49 +lon_0=-2 +k=0.9996012717 +x_0=400000 +y_0=-100000 +ellps=airy +towgs84=446.448,-125.157,542.06,0.15,0.247,0.842,-20.489 +units=m +no_defs';
export const EA_WCS = 'https://environment.data.gov.uk/spatialdata/lidar-composite-digital-terrain-model-dtm-1m/wcs';
export const EA_COVERAGE = '13787b9a-26a4-4775-8523-806d13af58fc__Lidar_Composite_Elevation_DTM_1m';
/** Rough box round England. The composite covers England only; in Wales or Scotland it answers with no data and the loader moves on. */
export const inEngland = (lon: number, lat: number) => lat > 49.85 && lat < 55.82 && lon > -5.8 && lon < 1.8;

export const NZ_DEM = 'https://nz-elevation.s3.ap-southeast-2.amazonaws.com/new-zealand/new-zealand/dem_1m/2193';
const TOPO50_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
/** NZ Topo50 map sheet (24 x 36 km in NZTM) holding a point, e.g. BQ31 for Wellington. */
export function topo50Sheet(x: number, y: number) {
  const col = Math.floor((x - 1_012_000) / 24_000) + 1, idx = 16 + Math.floor((6_234_000 - y) / 36_000);
  if (col < 1 || col > 99 || idx < 0 || idx >= 24 * 24) return null;
  const x0 = 1_012_000 + (col - 1) * 24_000, y1 = 6_234_000 - (idx - 16) * 36_000;
  return { id: `${TOPO50_LETTERS[Math.floor(idx / 24)]}${TOPO50_LETTERS[idx % 24]}${String(col).padStart(2, '0')}`, x0, y0: y1 - 36_000, x1: x0 + 24_000, y1 };
}
/** LINZ national 1 m lidar DEM: one cloud-optimised GeoTIFF per Topo50 sheet on AWS Open Data. */
export async function nzTiles(x0: number, y0: number, x1: number, y1: number): Promise<TileRef[]> {
  const out = new Map<string, TileRef>();
  for (const [x, y] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1], [(x0 + x1) / 2, (y0 + y1) / 2]]) {
    const t = topo50Sheet(x, y);
    if (t) out.set(t.id, { href: `${NZ_DEM}/${t.id}.tiff`, x0: t.x0, y0: t.y0, x1: t.x1, y1: t.y1 });
  }
  return [...out.values()];
}

/** Japan GSI elevation tile PNG: 24-bit value in 0.01 m steps, two's complement; 2^23 means no data. */
export function gsiHeight(r: number, g: number, b: number) {
  const v = r * 65536 + g * 256 + b;
  if (v === 8388608) return NaN;
  return (v > 8388608 ? v - 16777216 : v) * 0.01;
}
const MERC_HALF = 20037508.342789244;
/** Reader for GSI's web-map height tiles (z15, about 5 m) over a box in Web Mercator metres. */
export const gsiSampler = (layer: string, z: number) => async (x0: number, y0: number, x1: number, y1: number): Promise<Sampler> => {
  const n = 2 ** z, size = (2 * MERC_HALF) / n, px = size / 256;
  const tx0 = Math.floor((x0 + MERC_HALF) / size), tx1 = Math.floor((x1 + MERC_HALF) / size);
  const ty0 = Math.floor((MERC_HALF - y1) / size), ty1 = Math.floor((MERC_HALF - y0) / size);
  if ((tx1 - tx0 + 1) * (ty1 - ty0 + 1) > 64) throw new Error('field too large for GSI tiles');
  const W = (tx1 - tx0 + 1) * 256, H = (ty1 - ty0 + 1) * 256;
  const z2 = new Float32Array(W * H).fill(NaN);
  let got = 0;
  const jobs: Promise<void>[] = [];
  for (let ty = ty0; ty <= ty1; ty++)
    for (let tx = tx0; tx <= tx1; tx++)
      jobs.push((async () => {
        const r = await fetchWithTimeout(`https://cyberjapandata.gsi.go.jp/xyz/${layer}/${z}/${tx}/${ty}.png`, 20_000).catch(() => null);
        if (!r?.ok) return; // GSI answers 404 where it has no data
        const bmp = await createImageBitmap(await r.blob());
        const cv = new OffscreenCanvas(256, 256), cx = cv.getContext('2d')!;
        cx.drawImage(bmp, 0, 0);
        const d = cx.getImageData(0, 0, 256, 256).data;
        for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) {
          const k = (j * 256 + i) * 4;
          z2[((ty - ty0) * 256 + j) * W + (tx - tx0) * 256 + i] = d[k + 3] === 0 ? NaN : gsiHeight(d[k], d[k + 1], d[k + 2]);
        }
        got++;
      })());
  await Promise.all(jobs);
  if (!got) throw new Error('no GSI tiles here');
  const ox = tx0 * size - MERC_HALF, oy = MERC_HALF - ty0 * size;
  return (X, Y) => sampleBilinear(z2, W, H, ox, oy, px, px, X, Y);
};

export const SWISS_STAC = 'https://data.geo.admin.ch/api/stac/v0.9/collections/ch.swisstopo.swissalti3d/items';

/** swissALTI3D: 1 km COG tiles listed by the federal STAC catalogue; newest tile per square, 0.5 m or 2 m. */
export async function swissTiles(x0: number, y0: number, x1: number, y1: number, res: number): Promise<TileRef[]> {
  const inv = proj4(LV95, 'EPSG:4326');
  const ll = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map((p) => inv.forward(p) as [number, number]);
  const bbox = [Math.min(...ll.map((p) => p[0])), Math.min(...ll.map((p) => p[1])), Math.max(...ll.map((p) => p[0])), Math.max(...ll.map((p) => p[1]))].map((v) => v.toFixed(6)).join(',');
  const r = await fetchWithTimeout(`${SWISS_STAC}?bbox=${bbox}&limit=100`, 20_000);
  if (!r.ok) throw new Error(`catalogue HTTP ${r.status}`);
  const items = (await r.json()).features as { id: string; assets: Record<string, { href: string; 'eo:gsd'?: number; type?: string }> }[];
  const best = new Map<string, { year: number; href: string }>();
  for (const it of items ?? []) {
    const m = /_(\d{4})_(\d{4})-(\d{4})$/.exec(it.id);
    if (!m) continue;
    const tifs = Object.values(it.assets).filter((a) => /\.tif$/i.test(a.href));
    const want = res >= 2 ? 2 : 0.5;
    const a = tifs.find((t) => t['eo:gsd'] === want || new RegExp(`_${want}_2056_`).test(t.href)) ?? tifs[0];
    if (!a) continue;
    const key = `${m[2]}-${m[3]}`, year = +m[1];
    if ((best.get(key)?.year ?? -1) < year) best.set(key, { year, href: a.href });
  }
  return [...best.entries()].map(([k, v]) => { const [e, n] = k.split('-').map(Number); return { href: v.href, x0: e * 1000, y0: n * 1000, x1: e * 1000 + 1000, y1: n * 1000 + 1000 }; });
}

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
    id: 'be-vl', country: 'Belgium (Flanders and Brussels)', label: 'DHMV II 1 m lidar DTM (Digitaal Vlaanderen)', res: 1, crs: BL72, maxPx: 4000,
    covers: (lon, lat) => lat > 50.67 && lat < 51.51 && lon > 2.53 && lon < 5.92,
    url: (x0, y0, x1, y1) => `https://geo.api.vlaanderen.be/DHMV/wcs?SERVICE=WCS&VERSION=2.0.1&REQUEST=GetCoverage&COVERAGEID=DHMVII_DTM_1m&FORMAT=image/tiff&SUBSET=x(${f(x0)},${f(x1)})&SUBSET=y(${f(y0)},${f(y1)})`,
  },
  {
    id: 'ch-alti3d', country: 'Switzerland', label: 'swissALTI3D 0.5 m lidar DTM (swisstopo)', res: 0.5, crs: LV95, maxPx: 4000,
    covers: box(5.95, 45.81, 10.5, 47.81),
    tiles: swissTiles,
  },
  {
    id: 'cz-dmr5g', country: 'Czechia', label: 'DMR 5G lidar DTM (ČÚZK)', res: 2, crs: KROVAK, maxPx: 4000,
    covers: box(12.09, 48.55, 18.86, 51.06),
    url: (x0, y0, x1, y1, w, h) => `https://ags.cuzk.gov.cz/arcgis2/rest/services/dmr5g/ImageServer/exportImage?bbox=${f(x0)},${f(y0)},${f(x1)},${f(y1)}&bboxSR=5514&imageSR=5514&size=${w},${h}&format=tiff&pixelType=F32&noData=-9999&interpolation=RSP_BilinearInterpolation&renderingRule=${encodeURIComponent('{"rasterFunction":"None"}')}&f=image`,
  },
  {
    id: 'nz-linz', country: 'New Zealand', label: 'LINZ national 1 m lidar DEM', res: 1, crs: NZTM, maxPx: 4000,
    covers: box(166, -47.5, 179, -34),
    tiles: nzTiles,
  },
  {
    id: 'jp-gsi5a', country: 'Japan', label: 'GSI DEM5A 5 m (airborne laser)', res: 5, crs: MERC, maxPx: 4000,
    covers: box(122.9, 24, 146, 45.6),
    sampler: gsiSampler('dem5a_png', 15),
  },
  {
    id: 'jp-gsi5b', country: 'Japan', label: 'GSI DEM5B 5 m (photogrammetry)', res: 5, crs: MERC, maxPx: 4000,
    covers: box(122.9, 24, 146, 45.6),
    sampler: gsiSampler('dem5b_png', 15),
  },
  {
    id: 'au-ga5m', country: 'Australia', label: 'Geoscience Australia 5 m lidar DEM', res: 5, crs: ALBERS_AU, maxPx: 4000,
    covers: box(112, -44, 154, -10),
    url: (x0, y0, x1, y1, w, h) => `https://services.ga.gov.au/gis/services/DEM_LiDAR_5m_2025/MapServer/WCSServer?SERVICE=WCS&VERSION=1.0.0&REQUEST=GetCoverage&COVERAGE=1&CRS=EPSG:3577&RESPONSE_CRS=EPSG:3577&BBOX=${f(x0)},${f(y0)},${f(x1)},${f(y1)}&WIDTH=${w}&HEIGHT=${h}&FORMAT=GeoTIFF`,
  },
  {
    // The EA service doesn't let browsers in (no CORS), so it is read through the proxy.
    id: 'uk-ea', country: 'England', label: 'Environment Agency 1 m lidar composite DTM', res: 1, crs: BNG, maxPx: 2000, needsProxy: true,
    covers: inEngland,
    url: (x0, y0, x1, y1) => viaProxy(`${EA_WCS}?service=WCS&version=2.0.1&request=GetCoverage&coverageId=${EA_COVERAGE}&format=image/tiff&subset=E(${f(x0)},${f(x1)})&subset=N(${f(y0)},${f(y1)})`),
  },
  {
    // Danish elevation model (DHM/Terræn, 0.4 m lidar), asked for at 1 m. Dataforsyningen needs a token, which lives on the proxy.
    id: 'dk-dhm', country: 'Denmark', label: 'DHM/Terræn 0.4 m lidar DTM (Klimadatastyrelsen)', res: 1, crs: UTM(32), maxPx: 2000, needsProxy: true,
    covers: (lon, lat) => lat > 54.5 && lat < 57.8 && lon > 8 && lon < 12.7 || (lat > 54.95 && lat < 55.35 && lon > 14.65 && lon < 15.2),
    url: (x0, y0, x1, y1, w, h) => `${PROXY_URL}/dk?bbox=${f(x0)},${f(y0)},${f(x1)},${f(y1)}&w=${w}&h=${h}`,
  },
  {
    id: 'es-ign', country: 'Spain', label: 'IGN MDT05 5 m (from PNOA lidar)', res: 5, crs: UTM(30), maxPx: 4000,
    covers: box(-9.4, 35.9, 3.4, 43.9),
    url: (x0, y0, x1, y1) => `https://servicios.idee.es/wcs-inspire/mdt?SERVICE=WCS&VERSION=2.0.1&REQUEST=GetCoverage&COVERAGEID=Elevacion25830_5&FORMAT=image/tiff&SUBSET=x(${f(x0)},${f(x1)})&SUBSET=y(${f(y0)},${f(y1)})`,
  },
];

/** Services whose country box holds the point, best resolution first. Key-only services need the proxy. */
export const euServicesAt = (lon: number, lat: number, proxy = !!PROXY_URL) =>
  EU_SERVICES.filter((s) => s.covers(lon, lat) && (proxy || !s.needsProxy)).sort((a, b) => a.res - b.res);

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

async function tiledSampler(s: EuService, bx0: number, by0: number, bx1: number, by1: number, res: number): Promise<Sampler> {
  const refs = await s.tiles!(bx0, by0, bx1, by1, res);
  if (!refs.length) throw new Error('no tiles here');
  if (refs.length > 16) throw new Error('field too large for tiled lidar');
  const parts = await Promise.all(refs.map(async (t0) => {
    let t = t0;
    return (async () => {
    let img;
    try { img = await (await openTiff(t.href, (u) => fromUrl(u, {}))).getImage(0); } catch { return null; } // missing tile (sea, no survey)
    const W = img.getWidth(), H = img.getHeight();
    // the file's own georeferencing wins over the nominal tile extent
    try { const [a, b, c, d] = img.getBoundingBox(); if (c > a && d > b) t = { ...t, x0: a, y0: b, x1: c, y1: d }; } catch { /* keep the nominal extent */ }
    const rx = (t.x1 - t.x0) / W, ry = (t.y1 - t.y0) / H;
    const c0 = Math.max(0, Math.floor((Math.max(bx0, t.x0) - t.x0) / rx)), c1 = Math.min(W, Math.ceil((Math.min(bx1, t.x1) - t.x0) / rx));
    const r0 = Math.max(0, Math.floor((t.y1 - Math.min(by1, t.y1)) / ry)), r1 = Math.min(H, Math.ceil((t.y1 - Math.max(by0, t.y0)) / ry));
    if (c1 - c0 < 2 || r1 - r0 < 2) return null;
    const ras = (await img.readRasters({ window: [c0, r0, c1, r1], samples: [0], interleave: true })) as unknown as ArrayLike<number>;
    return { t, ras, w: c1 - c0, h: r1 - r0, ox: t.x0 + c0 * rx, oy: t.y1 - r0 * ry, rx, ry };
  })(); }));
  const ok = parts.filter((p): p is NonNullable<typeof p> => p !== null);
  if (!ok.length) throw new Error('no tiles here');
  return (X, Y) => {
    for (const p of ok) if (X >= p.t.x0 && X < p.t.x1 && Y > p.t.y0 && Y <= p.t.y1) {
      const v = sampleBilinear(p.ras, p.w, p.h, p.ox, p.oy, p.rx, p.ry, X, Y);
      if (!Number.isNaN(v)) return v;
    }
    return NaN;
  };
}

export async function fetchEuService(s: EuService, g: Grid, zone: number, north: boolean): Promise<Grid> {
  const x0 = g.x0, x1 = g.x0 + g.w * g.cell, y1 = g.yTop, y0 = g.yTop - g.h * g.cell;
  const { bx0, by0, bx1, by1, w, h, tr } = requestBox(s, x0, y0, x1, y1, zone, north, g.cell);
  const sample = s.sampler ? await s.sampler(bx0, by0, bx1, by1) : s.tiles ? await tiledSampler(s, bx0, by0, bx1, by1, Math.max(s.res, g.cell)) : await wholeSampler(s, bx0, by0, bx1, by1, w, h);
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      const [X, Y] = tr.forward(utmToLonLat(g.x0 + (i + 0.5) * g.cell, g.yTop - (j + 0.5) * g.cell, zone, north));
      g.z[j * g.w + i] = sample(X, Y);
    }
  return g;
}

async function wholeSampler(s: EuService, bx0: number, by0: number, bx1: number, by1: number, w: number, h: number): Promise<Sampler> {
  const r = await fetchWithTimeout(s.url!(bx0, by0, bx1, by1, w, h), 45_000);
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
  return (X, Y) => sampleBilinear(z, W, H, ox, oy, rx, ry, X, Y);
}

import { fromArrayBuffer } from 'geotiff';
import type { Grid } from './grid';
import { lonLatToUtm, utmToLonLat, utmZoneFor } from './utm';

export interface DemFile { g: Grid; zone: number; epsg: number; note: string }

/** Limits on an uploaded GeoTIFF, checked before any pixels are read, so a huge or malformed file gets a clear message instead of freezing or crashing the tab. */
export const MAX_DEM_BYTES = 1024 * 1024 * 1024;
export const MAX_DEM_PIXELS = 150_000_000;

/** Read the user's own GeoTIFF DEM (drone, survey, CartoDEM download). Accepts WGS84 lat/lon or WGS84 UTM north/south. */
export async function readDemFile(buf: ArrayBuffer, maxCells = 4_000_000): Promise<DemFile> {
  if (buf.byteLength > MAX_DEM_BYTES) throw new Error(`the file is over ${MAX_DEM_BYTES / 1073741824} GB; clip it to the field first`);
  let tif: Awaited<ReturnType<typeof fromArrayBuffer>>;
  try { tif = await fromArrayBuffer(buf); } catch { throw new Error('it is not a GeoTIFF'); }
  const im = await tif.getImage();
  const keys = (im.getGeoKeys?.() ?? {}) as Record<string, number>;
  const code = keys.ProjectedCSTypeGeoKey ?? keys.GeographicTypeGeoKey ?? 0;
  const w = im.getWidth(), h = im.getHeight();
  if (!(Number.isInteger(w) && Number.isInteger(h) && w > 1 && h > 1)) throw new Error('the image has no usable size');
  if (w * h > MAX_DEM_PIXELS) throw new Error(`it is ${w}×${h} pixels, more than a browser tab can hold; clip it to the field or save it at a coarser cell size`);
  let ox: number, oy: number, rx: number, ry: number;
  try { [ox, oy] = im.getOrigin(); [rx, ry] = im.getResolution(); } catch { throw new Error('it has no map position (not georeferenced)'); }
  if (![ox, oy, rx, ry].every(Number.isFinite) || rx === 0 || ry === 0) throw new Error('its map position is not valid');
  const geographic = code === 4326 || code === 4979 || (code === 0 && Math.abs(ox) <= 180 && Math.abs(oy) <= 90 && Math.abs(rx) < 1);
  const utmN = code > 32600 && code <= 32660, utmS = code > 32700 && code <= 32760;
  if (!geographic && !utmN && !utmS) throw new Error(`this file uses EPSG ${code || 'unknown'}; save it as WGS84 lat/lon or WGS84 UTM (e.g. EPSG 32643 for most of India)`);
  const ras = (await im.readRasters({ samples: [0], interleave: true })) as unknown as ArrayLike<number>;
  const nod = im.getGDALNoData();
  const val = (i: number, j: number) => {
    if (i < 0 || j < 0 || i >= w || j >= h) return NaN;
    const v = ras[j * w + i];
    return v === nod || !Number.isFinite(v) || v < -1000 || v > 9000 ? NaN : v;
  };
  if (utmN || utmS) {
    if (!(rx > 0 && ry < 0)) throw new Error('its pixel size is not valid for a north-up UTM grid');
    let step = 1;
    while ((w / step) * (h / step) > maxCells) step++;
    const W = Math.floor(w / step), H = Math.floor(h / step), z = new Float32Array(W * H);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) z[j * W + i] = val(i * step, j * step);
    const zone = code % 100;
    return { g: { w: W, h: H, cell: rx * step, x0: ox, yTop: oy, z }, zone, epsg: code, note: `${W}×${H} at ${(rx * step).toFixed(2)} m` };
  }
  // lat/lon raster: resample into UTM at about its own resolution
  const lon0 = ox, lat1 = oy, lon1 = ox + rx * w, lat0 = oy + ry * h;
  if (!(rx > 0 && ry < 0 && lon0 >= -180 && lon1 <= 180 && lat0 >= -90 && lat1 <= 90)) throw new Error('its latitude/longitude extent is not valid');
  const zone = utmZoneFor((lon0 + lon1) / 2);
  const c = [lonLatToUtm(lon0, lat0, zone), lonLatToUtm(lon1, lat0, zone), lonLatToUtm(lon0, lat1, zone), lonLatToUtm(lon1, lat1, zone)];
  const xs = c.map((p) => p[0]), ys = c.map((p) => p[1]);
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  let cell = Math.max(0.25, Math.abs(rx) * 111320 * Math.cos(((lat0 + lat1) / 2) * Math.PI / 180));
  while (((x1 - x0) / cell) * ((y1 - y0) / cell) > maxCells) cell *= 1.25;
  const W = Math.ceil((x1 - x0) / cell), H = Math.ceil((y1 - y0) / cell), z = new Float32Array(W * H);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const [lon, lat] = utmToLonLat(x0 + (i + 0.5) * cell, y1 - (j + 0.5) * cell, zone, lat0 >= 0);
    z[j * W + i] = val(Math.floor((lon - ox) / rx), Math.floor((lat - oy) / ry));
  }
  return { g: { w: W, h: H, cell, x0, yTop: y1, z }, zone, epsg: (lat0 >= 0 ? 32600 : 32700) + zone, note: `${W}×${H} at ${cell.toFixed(2)} m (from lat/lon)` };
}

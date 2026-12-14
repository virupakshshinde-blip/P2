import { fromArrayBuffer } from 'geotiff';
import type { Grid } from './grid';

export const THREEDEP_URL = 'https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/exportImage';

/** Fetch USGS 3DEP elevation for a UTM box, already projected to that UTM zone (metres). */
export async function fetchThreeDep(x0: number, y0: number, x1: number, y1: number, epsg: number, cell: number): Promise<Grid> {
  const w = Math.round((x1 - x0) / cell), h = Math.round((y1 - y0) / cell);
  if (w * h > 1_200_000) throw new Error('Area too large: draw a smaller field or use a coarser cell size');
  const q = new URLSearchParams({
    bbox: `${x0},${y0},${x0 + w * cell},${y0 + h * cell}`, bboxSR: String(epsg), imageSR: String(epsg), size: `${w},${h}`,
    format: 'tiff', pixelType: 'F32', noData: '-9999', interpolation: 'RSP_BilinearInterpolation', f: 'image',
  });
  const r = await fetch(`${THREEDEP_URL}?${q}`);
  if (!r.ok) throw new Error(`3DEP HTTP ${r.status}`);
  const tif = await fromArrayBuffer(await r.arrayBuffer());
  const img = await tif.getImage();
  const rasters = await img.readRasters();
  const band = rasters[0] as unknown as ArrayLike<number>;
  const z = new Float32Array(w * h);
  for (let k = 0; k < z.length; k++) { const v = band[k]; z[k] = v < -1000 || v > 9000 ? NaN : v; }
  return { w, h, cell, x0, yTop: y0 + h * cell, z };
}

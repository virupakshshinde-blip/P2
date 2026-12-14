import type { Grid } from '../core/grid';

export type Layer = 'elevation' | 'cutfill' | 'ponding' | 'hillshade';

export function hillshade(g: Grid, exaggerate = 30): Float32Array {
  const { w, h, z, cell } = g;
  const out = new Float32Array(w * h);
  // light from the north-west, 45° up
  const az = (315 * Math.PI) / 180, alt = Math.PI / 4;
  const lx = Math.sin(az) * Math.cos(alt), ly = Math.cos(az) * Math.cos(alt), lz = Math.sin(alt);
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const k = j * w + i;
      const zl = z[j * w + Math.max(0, i - 1)], zr = z[j * w + Math.min(w - 1, i + 1)];
      const zu = z[Math.max(0, j - 1) * w + i], zd = z[Math.min(h - 1, j + 1) * w + i];
      const dzdx = ((zr - zl) / (2 * cell)) * exaggerate, dzdy = ((zu - zd) / (2 * cell)) * exaggerate;
      const nx = -dzdx, ny = -dzdy, nz = 1;
      const len = Math.hypot(nx, ny, nz);
      const v = (nx * lx + ny * ly + nz * lz) / len;
      out[k] = Number.isNaN(v) ? 0.5 : Math.max(0, v);
    }
  return out;
}

type RGB = [number, number, number];
function lerpStops(stops: RGB[], t: number): RGB {
  t = Math.min(1, Math.max(0, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(t)), f = t - i;
  const a = stops[i], b = stops[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

// low = deep blue-green, high = warm sand/brown
export const ELEV_STOPS: RGB[] = [[22, 64, 110], [33, 128, 141], [94, 178, 120], [214, 210, 112], [196, 126, 60], [128, 64, 34]];
// fill (positive design − existing) blue, cut red-brown
export const CUT: RGB = [178, 58, 38];
export const FILL: RGB = [32, 102, 178];

export function elevColor(t: number): RGB { return lerpStops(ELEV_STOPS, t); }

export function cutFillColor(d: number, range: number): RGB {
  const t = Math.min(1, Math.abs(d) / range);
  const c = d > 0 ? FILL : CUT;
  const white: RGB = [246, 244, 238];
  return [white[0] + (c[0] - white[0]) * t, white[1] + (c[1] - white[1]) * t, white[2] + (c[2] - white[2]) * t];
}

export interface RenderInput {
  g: Grid;
  layer: Layer;
  shade: Float32Array;
  mask: Uint8Array | null;
  zmin: number;
  zmax: number;
  cutfill: Float32Array | null;
  cfRange: number;
  depth: Float32Array | null;
}

export function renderImage(r: RenderInput): ImageData {
  const { g, layer, shade } = r;
  const img = new ImageData(g.w, g.h);
  const d = img.data;
  for (let k = 0; k < g.w * g.h; k++) {
    const s = 0.55 + 0.45 * shade[k];
    let c: RGB;
    const inside = !r.mask || r.mask[k];
    if (Number.isNaN(g.z[k])) { d[k * 4 + 3] = 0; continue; }
    if (layer === 'hillshade') {
      const v = 70 + 170 * shade[k];
      c = [v, v * 0.98, v * 0.94];
    } else if (layer === 'elevation') {
      c = elevColor((g.z[k] - r.zmin) / Math.max(1e-6, r.zmax - r.zmin)).map((v) => v * s) as RGB;
    } else if (layer === 'cutfill' && r.cutfill && !Number.isNaN(r.cutfill[k])) {
      c = cutFillColor(r.cutfill[k], r.cfRange).map((v) => v * (0.8 + 0.2 * shade[k])) as RGB;
    } else if (layer === 'ponding' && r.depth) {
      const v = 90 + 150 * shade[k];
      c = [v, v * 0.98, v * 0.94];
      const dep = r.depth[k];
      if (dep > 0.005) {
        const t = Math.min(1, dep / 0.25);
        c = [c[0] * (1 - t) + 20 * t, c[1] * (1 - t) + 90 * t, c[2] * (1 - t) + 200 * t];
        c = [c[0] * 0.6 + 20 * 0.4, c[1] * 0.6 + 110 * 0.4, c[2] * 0.6 + 220 * 0.4];
      }
    } else {
      const v = 70 + 170 * shade[k];
      c = [v, v, v];
    }
    if (!inside && layer !== 'hillshade') c = c.map((v) => v * 0.55 + 40) as RGB;
    d[k * 4] = c[0]; d[k * 4 + 1] = c[1]; d[k * 4 + 2] = c[2]; d[k * 4 + 3] = 255;
  }
  return img;
}

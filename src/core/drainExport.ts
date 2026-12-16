// "Export drainage": the drainage lines, outlets and standing water of a field as GeoJSON (WGS84),
// ready for Google Earth, QGIS or a drainage contractor's software.
import type { Grid, Pt } from './grid';
import { DI, DJ, type Drainage, type Outlet } from './drainage';
import { contours } from './contours';
import { chain } from './levees';

/** Channels as polylines in cell units: every channel cell traced downhill from its head until it leaves the field or joins one already traced. */
export function channelLines(d: Drainage, mask: Uint8Array, w: number, h: number, minCells: number): { pts: Pt[]; cells: number }[] {
  const ch = (k: number) => mask[k] && d.accum[k] >= minCells;
  const hasUp = new Uint8Array(w * h);
  for (let k = 0; k < w * h; k++) {
    if (!ch(k) || d.dir[k] < 0) continue;
    const i = k % w, j = (k - i) / w, ni = i + DI[d.dir[k]], nj = j + DJ[d.dir[k]];
    if (ni >= 0 && nj >= 0 && ni < w && nj < h) hasUp[nj * w + ni] = 1;
  }
  const done = new Uint8Array(w * h);
  const heads: number[] = [];
  for (let k = 0; k < w * h; k++) if (ch(k) && !hasUp[k]) heads.push(k);
  const out: { pts: Pt[]; cells: number }[] = [];
  for (const k0 of heads) {
    const pts: Pt[] = [];
    let k = k0, last = k0;
    for (;;) {
      const i = k % w, j = (k - i) / w;
      pts.push([i, j]);
      last = k;
      if (done[k]) break;
      done[k] = 1;
      const dd = d.dir[k];
      if (dd < 0) break;
      const ni = i + DI[dd], nj = j + DJ[dd];
      if (ni < 0 || nj < 0 || ni >= w || nj >= h) break;
      const nk = nj * w + ni;
      if (!mask[nk]) break;
      k = nk;
    }
    if (pts.length >= 2) out.push({ pts, cells: d.accum[last] });
  }
  return out;
}

export function drainageGeoJson(
  g: Grid, d: Drainage, mask: Uint8Array, outlets: Outlet[], minCells: number, toLonLat: (p: Pt) => Pt, us: boolean,
): string {
  const cellToWorld = ([i, j]: Pt): Pt => [g.x0 + (i + 0.5) * g.cell, g.yTop - (j + 0.5) * g.cell];
  const ll = (p: Pt) => { const [x, y] = toLonLat(cellToWorld(p)); return [+x.toFixed(7), +y.toFixed(7)]; };
  const ca = g.cell * g.cell;
  const area = (m2: number) => (us ? +(m2 / 4046.8564).toFixed(2) : +(m2 / 1e4).toFixed(3));
  const aKey = us ? 'acres' : 'hectares';
  const features: object[] = [];
  for (const c of channelLines(d, mask, g.w, g.h, minCells))
    features.push({ type: 'Feature', properties: { kind: 'drainage line', [`drains_${aKey}`]: area(c.cells * ca) }, geometry: { type: 'LineString', coordinates: c.pts.map(ll) } });
  outlets.forEach((o, n) => features.push({
    type: 'Feature', properties: { kind: 'outlet', outlet: n + 1, [`drains_${aKey}`]: area(o.area), [`all_upstream_${aKey}`]: area(o.total) },
    geometry: { type: 'Point', coordinates: ll([o.i, o.j]) },
  }));
  // standing water: the 3 cm depth line around each low spot
  const dep = new Float32Array(d.depth.length);
  for (let k = 0; k < dep.length; k++) dep[k] = mask[k] ? d.depth[k] : 0;
  for (const r of chain(contours(dep, g.w, g.h, [0.03])))
    if (r.pts.length >= 4) features.push({ type: 'Feature', properties: { kind: 'standing water edge' }, geometry: { type: 'LineString', coordinates: r.pts.map(ll) } });
  return JSON.stringify({ type: 'FeatureCollection', features });
}

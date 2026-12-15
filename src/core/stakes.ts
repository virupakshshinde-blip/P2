import { Grid, Pt, sample, pointInPolygon } from './grid';

export interface Stake {
  id: string; // row letter + column number, e.g. C7
  row: number;
  col: number;
  x: number; // UTM
  y: number;
  existing: number; // m
  design: number; // m
  cut: number; // existing - design, m (+ cut, - fill)
  section: number; // 0-based
}

const letters = (r: number) => {
  let s = '';
  r += 1;
  while (r > 0) { const m = (r - 1) % 26; s = String.fromCharCode(65 + m) + s; r = Math.floor((r - 1) / 26); }
  return s;
};

/**
 * Stake grid for the cut sheet: stations every `spacing` metres, aligned to the field's
 * north-west corner, kept only inside the boundary. Rows are letters from north, columns numbers from west.
 */
export function stakeGrid(g: Grid, boundary: Pt[], design: Float32Array, zone: Int8Array | null, spacing: number): { stakes: Stake[]; rows: number; cols: number; x0: number; y0: number } {
  const xs = boundary.map((p) => p[0]), ys = boundary.map((p) => p[1]);
  const minX = Math.min(...xs), maxX = Math.max(...xs), maxY = Math.max(...ys), minY = Math.min(...ys);
  const x0 = minX + spacing / 2, y0 = maxY - spacing / 2;
  const cols = Math.max(1, Math.floor((maxX - minX) / spacing)), rows = Math.max(1, Math.floor((maxY - minY) / spacing));
  const dg: Grid = { ...g, z: design };
  const stakes: Stake[] = [];
  for (let r = 0; r <= rows; r++)
    for (let c = 0; c <= cols; c++) {
      const x = x0 + c * spacing, y = y0 - r * spacing;
      if (!pointInPolygon(x, y, boundary)) continue;
      const e = sample(g, x, y), d = sample(dg, x, y);
      if (Number.isNaN(e) || Number.isNaN(d)) continue;
      let section = 0;
      if (zone) {
        const i = Math.round((x - g.x0) / g.cell - 0.5), j = Math.round((g.yTop - y) / g.cell - 0.5);
        section = Math.max(0, zone[j * g.w + i] ?? 0);
      }
      stakes.push({ id: `${letters(r)}${c + 1}`, row: r, col: c, x, y, existing: e, design: d, cut: e - d, section });
    }
  return { stakes, rows: rows + 1, cols: cols + 1, x0, y0 };
}

/** Stake list for the field crew: id, UTM, lat/lon, existing, design and cut(+)/fill(−), in metres and the display unit. */
export function stakesCsv(stakes: Stake[], toLonLat: (x: number, y: number) => [number, number], epsg: number, depthUnit: 'ft' | 'cm'): string {
  const f = depthUnit === 'ft' ? 1 / 0.3048 : 100;
  const rows = [`# EPSG:${epsg}; cut_fill > 0 means cut`, `stake,section,easting_m,northing_m,lat,lon,existing_m,design_m,cut_fill_m,cut_fill_${depthUnit}`];
  for (const s of stakes) {
    const [lon, lat] = toLonLat(s.x, s.y);
    rows.push([s.id, s.section + 1, s.x.toFixed(2), s.y.toFixed(2), lat.toFixed(7), lon.toFixed(7), s.existing.toFixed(3), s.design.toFixed(3), s.cut.toFixed(3), (s.cut * f).toFixed(depthUnit === 'ft' ? 2 : 1)].join(','));
  }
  return rows.join('\n');
}

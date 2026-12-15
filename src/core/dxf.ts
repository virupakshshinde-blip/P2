// DXF (AutoCAD R12, ASCII) of the design for machine-control and CAD software: the design surface as
// 3D faces, design contours as 3D polylines at their height, and the field boundary on the design.
// R12 is the oldest and most widely read DXF flavour; Trimble Business Center, Topcon Magnet Office,
// Leica Infinity and AutoCAD all import it. Coordinates are UTM metres in the field's zone.
import { Grid, Pt, cellCenter, sample } from './grid';
import { contours, contourLevels } from './contours';
import { chain } from './levees';

const LAYERS: [string, number][] = [['DESIGN_SURFACE', 8], ['DESIGN_CONTOURS', 3], ['FIELD_BOUNDARY', 2]];

function header(): string[] {
  const out = ['0', 'SECTION', '2', 'HEADER', '9', '$ACADVER', '1', 'AC1009', '9', '$INSUNITS', '70', '6', '0', 'ENDSEC'];
  out.push('0', 'SECTION', '2', 'TABLES', '0', 'TABLE', '2', 'LAYER', '70', String(LAYERS.length));
  for (const [name, colour] of LAYERS) out.push('0', 'LAYER', '2', name, '70', '0', '62', String(colour), '6', 'CONTINUOUS');
  out.push('0', 'ENDTAB', '0', 'ENDSEC');
  return out;
}

const f3 = (v: number) => v.toFixed(3);

function polyline3d(layer: string, pts: [number, number, number][], closed: boolean): string[] {
  const out = ['0', 'POLYLINE', '8', layer, '66', '1', '10', '0', '20', '0', '30', '0', '70', String(8 + (closed ? 1 : 0))];
  for (const [x, y, z] of pts) out.push('0', 'VERTEX', '8', layer, '10', f3(x), '20', f3(y), '30', f3(z), '70', '32');
  out.push('0', 'SEQEND', '8', layer);
  return out;
}

export interface DxfResult { dxf: string; faces: number; contours: number }

/**
 * @param step   control spacing of the surface mesh, in cells
 * @param interval contour interval, m
 */
export function designDxf(g: Grid, surf: Float32Array, mask: Uint8Array, boundary: Pt[], step: number, interval: number): DxfResult {
  const out = header();
  out.push('0', 'SECTION', '2', 'ENTITIES');
  const s = Math.max(1, Math.round(step));
  const cols = Math.floor((g.w - 1) / s) + 1, rows = Math.floor((g.h - 1) / s) + 1;
  const at = (c: number, r: number): [number, number, number] | null => {
    const i = c * s, j = r * s, z = surf[j * g.w + i];
    if (Number.isNaN(z)) return null;
    const [x, y] = cellCenter(g, i, j);
    return [x, y, z];
  };
  let faces = 0;
  for (let r = 0; r + 1 < rows; r++)
    for (let c = 0; c + 1 < cols; c++) {
      const a = at(c, r), b = at(c + 1, r), d = at(c, r + 1), e = at(c + 1, r + 1);
      if (!a || !b || !d || !e) continue;
      for (const [p, q, t] of [[a, d, b], [b, d, e]] as [number, number, number][][]) {
        out.push('0', '3DFACE', '8', 'DESIGN_SURFACE',
          '10', f3(p[0]), '20', f3(p[1]), '30', f3(p[2]),
          '11', f3(q[0]), '21', f3(q[1]), '31', f3(q[2]),
          '12', f3(t[0]), '22', f3(t[1]), '32', f3(t[2]),
          '13', f3(t[0]), '23', f3(t[1]), '33', f3(t[2]));
        faces++;
      }
    }
  let lo = Infinity, hi = -Infinity;
  for (let k = 0; k < surf.length; k++) if (mask[k] && !Number.isNaN(surf[k])) { lo = Math.min(lo, surf[k]); hi = Math.max(hi, surf[k]); }
  let nCont = 0;
  if (lo < hi && interval > 0 && (hi - lo) / interval <= 400) {
    const toUtm = (p: Pt): [number, number] => [g.x0 + (p[0] + 0.5) * g.cell, g.yTop - (p[1] + 0.5) * g.cell];
    for (const line of chain(contours(surf, g.w, g.h, contourLevels(lo, hi, interval), mask))) {
      if (line.pts.length < 2) continue;
      out.push(...polyline3d('DESIGN_CONTOURS', line.pts.map((p) => { const [x, y] = toUtm(p); return [x, y, line.level]; }), false));
      nCont++;
    }
  }
  if (boundary.length >= 3) {
    const ring = boundary.map(([x, y]): [number, number, number] => {
      const z = sample({ ...g, z: surf }, x, y);
      return [x, y, Number.isNaN(z) ? sample(g, x, y) || 0 : z];
    });
    out.push(...polyline3d('FIELD_BOUNDARY', ring, true));
  }
  out.push('0', 'ENDSEC', '0', 'EOF');
  return { dxf: out.join('\r\n') + '\r\n', faces, contours: nCont };
}

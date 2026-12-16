// Exports for grading machines and survey software. Open formats only:
// LandXML 1.2 TIN surface (Trimble, Topcon, Leica, Civil 3D import it), ESRI ASCII grid,
// and a plain-text laser setup sheet (two-axis grade + reference height per plane).
import { Grid, cellCenter } from './grid';
import { Plane, slopeSummary, compassName } from './plane';

/** ESRI ASCII grid (.asc) of any per-cell values (NaN = no data). */
export function asciiGrid(g: Grid, v: Float32Array, decimals = 3): string {
  const lines = [
    `ncols ${g.w}`, `nrows ${g.h}`,
    `xllcorner ${g.x0.toFixed(3)}`, `yllcorner ${(g.yTop - g.h * g.cell).toFixed(3)}`,
    `cellsize ${g.cell}`, 'NODATA_value -9999',
  ];
  for (let j = 0; j < g.h; j++) {
    const row: string[] = [];
    for (let i = 0; i < g.w; i++) { const z = v[j * g.w + i]; row.push(Number.isNaN(z) ? '-9999' : z.toFixed(decimals)); }
    lines.push(row.join(' '));
  }
  return lines.join('\n') + '\n';
}

/**
 * Design surface as a LandXML 1.2 TIN. Vertices every `step` cells; each square of four
 * vertices inside the field becomes two triangles. Points are "northing easting elevation".
 */
export function landXml(g: Grid, surf: Float32Array, step: number, epsg: number, name = 'TerraGrade design'): { xml: string; points: number; faces: number } {
  const s = Math.max(1, Math.round(step));
  const cols = Math.floor((g.w - 1) / s) + 1, rows = Math.floor((g.h - 1) / s) + 1;
  const id = new Int32Array(cols * rows);
  const pts: string[] = [];
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const i = c * s, j = r * s, z = surf[j * g.w + i];
      if (Number.isNaN(z)) continue;
      const [x, y] = cellCenter(g, i, j);
      pts.push(`<P id="${pts.length + 1}">${y.toFixed(3)} ${x.toFixed(3)} ${z.toFixed(3)}</P>`);
      id[r * cols + c] = pts.length;
    }
  const faces: string[] = [];
  for (let r = 0; r + 1 < rows; r++)
    for (let c = 0; c + 1 < cols; c++) {
      const a = id[r * cols + c], b = id[r * cols + c + 1], d = id[(r + 1) * cols + c], e = id[(r + 1) * cols + c + 1];
      if (a && b && d && e) { faces.push(`<F>${a} ${d} ${b}</F>`, `<F>${b} ${d} ${e}</F>`); }
    }
  const now = new Date();
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<LandXML xmlns="http://www.landxml.org/schema/LandXML-1.2" version="1.2" date="${now.toISOString().slice(0, 10)}" time="${now.toISOString().slice(11, 19)}">
<Units><Metric areaUnit="squareMeter" linearUnit="meter" volumeUnit="cubicMeter" temperatureUnit="celsius" pressureUnit="milliBars" angularUnit="decimal degrees" directionUnit="decimal degrees"/></Units>
<CoordinateSystem epsgCode="${epsg}" name="EPSG:${epsg}"/>
<Application name="TerraGrade field grading planner" version="0.2"/>
<Surfaces><Surface name="${name}"><Definition surfType="TIN">
<Pnts>
${pts.join('\n')}
</Pnts>
<Faces>
${faces.join('\n')}
</Faces>
</Definition></Surface></Surfaces>
</LandXML>
`;
  return { xml, points: pts.length, faces: faces.length };
}

/** Laser setup sheet: per plane, the grade in each axis, main fall, and design height at its centre. */
export function laserSheet(planes: Plane[], epsg: number, fieldName: string, feet = false): string {
  const out = [`TerraGrade laser setup sheet: ${fieldName}`, `Coordinates: EPSG:${epsg} (UTM metres). Grades in percent; + means rising to the east / north.`, ''];
  planes.forEach((p, n) => {
    const s = slopeSummary(p);
    out.push(
      `Plane ${n + 1}`,
      `  Reference point (E, N):   ${p.xc.toFixed(2)}, ${p.yc.toFixed(2)}`,
      `  Design height there:      ${p.a.toFixed(3)} m${feet ? ` (${(p.a / 0.3048).toFixed(2)} ft)` : ''}`,
      `  East-west grade (X):      ${s.eastPct.toFixed(3)} %`,
      `  North-south grade (Y):    ${s.northPct.toFixed(3)} %`,
      `  Main fall:                ${s.fallPct.toFixed(3)} % toward ${compassName(s.fallDir)} (${s.fallDir.toFixed(1)}° from north)`,
      '',
    );
  });
  out.push('Set the laser over a benchmark, enter the two grades with the X axis aligned east-west, and set the', 'receiver so the blade sits at the design height at the reference point. Check against a survey first.');
  return out.join('\n');
}

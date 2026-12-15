import { Grid, Pt, cellCenter, M3_TO_YD3 } from './grid';
import { Plane, Earthwork, slopeSummary, compassName } from './plane';
import type { Band } from './uncertainty';

/** Cell-by-cell CSV: easting, northing, existing, design, cut(+)/fill(−) in metres. */
export function gridCsv(g: Grid, mask: Uint8Array, surf: Float32Array | null, epsg: number): string {
  const rows = [`# EPSG:${epsg}; cut_fill_m > 0 means cut`, "easting_m,northing_m,existing_m,design_m,cut_fill_m"];
  for (let j = 0; j < g.h; j++)
    for (let i = 0; i < g.w; i++) {
      const k = j * g.w + i;
      if (!mask[k]) continue;
      const [x, y] = cellCenter(g, i, j);
      const z = g.z[k];
      if (surf) {
        const d = surf[k];
        rows.push(`${x.toFixed(2)},${y.toFixed(2)},${z.toFixed(3)},${d.toFixed(3)},${(z - d).toFixed(3)}`);
      } else rows.push(`${x.toFixed(2)},${y.toFixed(2)},${z.toFixed(3)},,`);
    }
  return rows.join('\n');
}

export interface Summary {
  fieldName: string;
  epsg: number;
  area: number;
  ratio: number;
  /** One plane per zone (one for a single-plane design). */
  planes: Plane[];
  /** Largest step between zones, m (0 for one plane). */
  maxStep: number;
  work: Earthwork;
  band: Band | null;
  lidar: string;
  ponds: number;
  pondVolume: number;
  soil?: string | null;
  haul?: string | null;
}

export function summaryLines(s: Summary): [string, string][] {
  const slope = (p: Plane) => { const sl = slopeSummary(p); return `${sl.fallPct.toFixed(3)}% toward ${compassName(sl.fallDir)} (E ${sl.eastPct.toFixed(3)}%, N ${sl.northPct.toFixed(3)}%)`; };
  const yd = (m3: number) => `${Math.round(m3 * M3_TO_YD3).toLocaleString('en-US')} yd³ (${Math.round(m3).toLocaleString('en-US')} m³)`;
  const lines: [string, string][] = [
    ['Field', s.fieldName],
    ['Area', `${(s.area / 4046.8564).toFixed(2)} ac (${(s.area / 1e4).toFixed(2)} ha)`],
    ['Measured in', `UTM, EPSG:${s.epsg}`],
    ['Cut', yd(s.work.cut)],
    ['Fill', yd(s.work.fill)],
    ['Cut/fill ratio', `${(s.work.cut / Math.max(s.work.fill, 1e-9)).toFixed(2)} (target ${s.ratio.toFixed(2)})`],
    ['Average cut depth', `${((s.work.cut / s.work.area) * 100).toFixed(1)} cm over the field`],
    ['Max cut / fill', `${(s.work.maxCut * 100).toFixed(0)} cm / ${(s.work.maxFill * 100).toFixed(0)} cm`],
  ];
  if (s.planes.length === 1) lines.push(['Design slope', slope(s.planes[0])]);
  else {
    s.planes.forEach((p, n) => lines.push([`Plane ${n + 1} slope`, slope(p)]));
    lines.push(['Largest step between planes', `${(s.maxStep * 100).toFixed(0)} cm`]);
  }
  if (s.band) lines.push(['Cut, 90% range', `${Math.round(s.band.cutP05 * M3_TO_YD3).toLocaleString('en-US')} to ${Math.round(s.band.cutP95 * M3_TO_YD3).toLocaleString('en-US')} yd³ (lidar error ±${(s.band.sigma * 100).toFixed(0)} cm RMSE, ${s.band.runs} runs)`]);
  lines.push(['Lidar', s.lidar]);
  if (s.soil) lines.push(['Soil', s.soil]);
  if (s.haul) lines.push(['Haul', s.haul]);
  lines.push(['Ponding today', `${s.ponds} low spots, ${Math.round(s.pondVolume).toLocaleString('en-US')} m³ storage`]);
  return lines;
}

export function boundaryGeoJson(poly: Pt[], toLonLat: (p: Pt) => Pt, s: Summary | null): string {
  const ring = poly.map(toLonLat);
  if (ring.length) ring.push(ring[0]);
  const props: Record<string, unknown> = { name: s?.fieldName ?? 'Field' };
  if (s) {
    props.area_m2 = +s.area.toFixed(1);
    props.cut_m3 = +s.work.cut.toFixed(1);
    props.fill_m3 = +s.work.fill.toFixed(1);
    props.cut_yd3 = +(s.work.cut * M3_TO_YD3).toFixed(0);
    props.fill_yd3 = +(s.work.fill * M3_TO_YD3).toFixed(0);
    props.planes = s.planes.map((p) => ({
      slope_east_pct: +(p.sx * 100).toFixed(4),
      slope_north_pct: +(p.sy * 100).toFixed(4),
      design_elev_at_ref_m: +p.a.toFixed(3),
      ref_utm: [+p.xc.toFixed(2), +p.yc.toFixed(2)],
    }));
    props.utm_epsg = s.epsg;
    if (s.band) { props.cut_p05_m3 = +s.band.cutP05.toFixed(0); props.cut_p95_m3 = +s.band.cutP95.toFixed(0); }
  }
  return JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: props, geometry: { type: 'Polygon', coordinates: [ring] } }] }, null, 2);
}

export async function pdfReport(s: Summary, mapPng: string | null): Promise<Blob> {
  const { jsPDF } = await import('jspdf');
  const doc = new jsPDF({ unit: 'mm', format: 'letter' });
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(18);
  doc.text('P2 earthwork report', 15, 20);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  doc.text(`Generated ${new Date().toLocaleString()}. Planning estimate only; verify with a survey before grading.`, 15, 26);
  let y = 36;
  doc.setFontSize(10.5);
  for (const [k, v] of summaryLines(s)) {
    doc.setFont('helvetica', 'bold');
    doc.text(k, 15, y);
    doc.setFont('helvetica', 'normal');
    const wrapped = doc.splitTextToSize(v, 125);
    doc.text(wrapped, 62, y);
    y += 6 * wrapped.length;
  }
  if (mapPng && y < 220) {
    const props = doc.getImageProperties(mapPng);
    const wmm = 185, hmm = Math.min(150, 262 - (y + 4), (wmm * props.height) / props.width);
    doc.addImage(mapPng, 'PNG', 15, y + 4, (hmm * props.width) / props.height, hmm);
  }
  doc.setFontSize(8);
  doc.text('Elevation: USGS 3DEP (public domain). Imagery: USGS The National Map. Cut/fill: least-squares plane(s) balanced to the target ratio.', 15, 270);
  return doc.output('blob');
}

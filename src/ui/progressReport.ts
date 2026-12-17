// Progress check PDF: how much of the planned cut and fill is done, a map of what is left, and every measured point.
import type { Units } from '../core/units';
import type { ProgressResult } from '../core/progress';
import { STATUS_TEXT } from '../core/progress';
import { pdfSafe } from '../core/report';

export interface ProgressReportInput {
  fieldName: string;
  location: string;
  epsg: number;
  units: Units;
  designLabel: string;
  source: string;
  result: ProgressResult;
  datumNote: string;
  heightNote: string | null;
  mapJpg: string | null;
}

const TEAL: [number, number, number] = [11, 93, 99];
const CUT: [number, number, number] = [143, 42, 24];
const FILL: [number, number, number] = [23, 78, 140];
const OK: [number, number, number] = [35, 120, 60];
const OVER: [number, number, number] = [190, 110, 0];
export const STATUS_RGB: Record<string, [number, number, number]> = { ongrade: OK, cut: CUT, fill: FILL, overcut: OVER, overfill: OVER, outside: [120, 124, 128] };

export async function progressPdf(r: ProgressReportInput): Promise<Blob> {
  const { jsPDF } = await import('jspdf');
  const doc = new jsPDF({ unit: 'mm', format: 'letter' });
  const U = r.units, s = r.result.stats;
  const W = 215.9, M = 14;
  const date = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  const header = (title: string) => {
    doc.setFillColor(...TEAL); doc.rect(0, 0, W, 20, 'F');
    doc.setTextColor(255, 255, 255);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(15); doc.text(title, M, 13);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(9);
    doc.text(pdfSafe(`${r.fieldName}  ·  ${date}`), W - M, 9, { align: 'right' });
    doc.text(`${r.location}  ·  EPSG:${r.epsg}  ·  ${U.sys === 'us' ? 'US units (ft, yd³, ac)' : 'Metric (cm, m³, ha)'}`, W - M, 14, { align: 'right' });
    doc.setTextColor(20, 22, 26);
  };
  const pct = (v: number) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : 'n/a');

  header('Progress check');
  let y = 30;
  // three big numbers
  const boxW = (W - 2 * M - 8) / 3;
  const big: [string, string, string, [number, number, number]][] = [
    ['Done overall', pct(s.pctAll), `${pct(s.coverage)} of the field checked`, TEAL],
    ['Cut left', `${U.vol(s.remCut)} ${U.volUnit}`, `of ${U.vol(s.plannedCut)} planned here · ${pct(s.pctCut)} done`, CUT],
    ['Fill left', `${U.vol(s.remFill)} ${U.volUnit}`, `of ${U.vol(s.plannedFill)} planned here · ${pct(s.pctFill)} done`, FILL],
  ];
  big.forEach(([label, val, sub, col], n) => {
    const x = M + n * (boxW + 4);
    doc.setDrawColor(210, 214, 214); doc.setLineWidth(0.3); doc.roundedRect(x, y, boxW, 24, 2, 2);
    doc.setFontSize(8.5); doc.setTextColor(90, 96, 98); doc.text(label.toUpperCase(), x + 4, y + 6);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(17); doc.setTextColor(...col); doc.text(pdfSafe(val), x + 4, y + 15);
    doc.setFont('helvetica', 'normal'); doc.setFontSize(7.5); doc.setTextColor(90, 96, 98); doc.text(pdfSafe(sub), x + 4, y + 21);
  });
  doc.setTextColor(20, 22, 26);
  y += 31;

  const rows: [string, string][] = [
    ['Design', r.designLabel],
    ['Before-work ground', r.source],
    ['As-built points', `${s.n} measured, ${s.inField} in the field: ${s.onGrade} on grade, ${s.cutLeft} with cut left, ${s.fillLeft} with fill left${s.over ? `, ${s.over} past grade` : ''}`],
    ['On grade means', `within ±${U.depth(s.tol)} of the design`],
    ['Most left', `cut ${U.depth(s.maxCutLeft)}, fill ${U.depth(s.maxFillLeft)}`],
    ['Checked area', `${U.area(s.checkedArea)} ${U.areaUnit}: within ${U.dist(s.radius)} of a measured point. The rest of the field is not judged.`],
    ['Heights', r.datumNote],
  ];
  if (r.heightNote) rows.push(['Warning', r.heightNote]);
  doc.setFontSize(9);
  for (const [k, v] of rows) {
    const lines = doc.splitTextToSize(pdfSafe(v), W - 2 * M - 42);
    doc.setFont('helvetica', 'bold'); doc.text(k, M, y);
    doc.setFont('helvetica', 'normal'); doc.text(lines, M + 42, y);
    y += 4.4 * lines.length + 1.2;
  }
  y += 2;
  if (r.mapJpg) {
    const img = doc.getImageProperties(r.mapJpg);
    const maxW = W - 2 * M, maxH = 262 - y - 14;
    let w = maxW, h = (img.height / img.width) * w;
    if (h > maxH) { h = maxH; w = (img.width / img.height) * h; }
    doc.addImage(r.mapJpg, 'JPEG', M + (maxW - w) / 2, y, w, h);
    y += h + 4;
  }
  // legend
  doc.setFontSize(8);
  let lx = M;
  const key = (rgb: [number, number, number], t: string, dot = true) => {
    doc.setFillColor(...rgb);
    if (dot) doc.circle(lx + 1.6, y - 1, 1.6, 'F'); else doc.rect(lx, y - 2.6, 3.2, 3.2, 'F');
    doc.setTextColor(20, 22, 26); doc.text(t, lx + 4.5, y); lx += doc.getTextWidth(t) + 10;
  };
  key([178, 58, 38], 'Cut left', false); key([32, 102, 178], 'Fill left', false); key([150, 150, 150], 'Not checked', false);
  key(OK, 'On grade'); key(CUT, 'Cut left'); key(FILL, 'Fill left'); key(OVER, 'Past grade');

  // point table
  const pts = r.result.points;
  if (pts.length) {
    doc.addPage(); header('Measured points');
    const cols: [string, number, 'left' | 'right'][] = [['Point', 16, 'left'], ['As-built', 26, 'right'], ['Before', 26, 'right'], ['Design', 26, 'right'], ['Left to move', 30, 'right'], ['Done', 16, 'right'], ['Status', 40, 'left']];
    let ty = 30;
    const head = () => {
      doc.setFont('helvetica', 'bold'); doc.setFontSize(8.5);
      let x = M;
      for (const [t, w, al] of cols) { doc.text(t, al === 'right' ? x + w - 2 : x, ty, { align: al }); x += w; }
      doc.setDrawColor(180, 184, 184); doc.line(M, ty + 1.5, W - M, ty + 1.5);
      doc.setFont('helvetica', 'normal'); ty += 5.5;
    };
    head();
    pts.forEach((p, n) => {
      if (ty > 262) { doc.addPage(); header('Measured points'); ty = 30; head(); }
      const left = !Number.isFinite(p.remaining) ? '' : Math.abs(p.remaining) <= s.tol ? 'on grade' : `${p.remaining > 0 ? 'fill' : 'cut'} ${U.depth(Math.abs(p.remaining))}`;
      const cells = [p.id ?? String(n + 1), U.elev(p.z), Number.isFinite(p.original) ? U.elev(p.original) : '', Number.isFinite(p.design) ? U.elev(p.design) : '', left,
        Number.isFinite(p.done) ? `${Math.round(Math.max(0, Math.min(1.5, p.done)) * 100)}%` : '', STATUS_TEXT[p.status]];
      let x = M;
      cols.forEach(([, w, al], c) => {
        if (c === 6) { doc.setTextColor(...STATUS_RGB[p.status]); doc.setFont('helvetica', 'bold'); }
        doc.text(pdfSafe(cells[c]), al === 'right' ? x + w - 2 : x, ty, { align: al });
        doc.setTextColor(20, 22, 26); doc.setFont('helvetica', 'normal');
        x += w;
      });
      ty += 4.6;
    });
  }
  const n = doc.getNumberOfPages();
  for (let k = 1; k <= n; k++) {
    doc.setPage(k);
    doc.setFontSize(7.5); doc.setTextColor(110, 116, 118);
    doc.text('TerraGrade progress check. Compares measured heights with the design; only as good as the receiver and the before-work lidar.', M, 272);
    doc.text(`Page ${k} of ${n}`, W - M, 272, { align: 'right' });
  }
  return doc.output('blob');
}

// Before/after drainage report: the same storm on the existing ground and on the design, side by side.
import type { Grid } from '../core/grid';
import { coarsen, FlowResult, SOIL_GROUPS } from '../core/flow';
import { analyseDrainage } from '../core/drainage';
import type { Units } from '../core/units';
import { runFlow } from './runFlow';
import { pdfSafe } from '../core/report';

export interface DrainReportInput {
  g: Grid;
  mask: Uint8Array;
  design: Float32Array; // design z per cell, NaN outside the field
  fieldName: string;
  location: string;
  designLabel: string;
  units: Units;
  rainInH: number;
  stormMin: number;
  afterMin: number;
  soil: keyof typeof SOIL_GROUPS;
  onProgress?: (text: string, p: number) => void;
}

interface Still { area: number; volume: number; deepest: number; ponds: number }

/** Water left in hollows once everything that can drain has drained (depression storage). */
function stillWater(z: Float32Array, g: Grid, mask: Uint8Array): Still {
  // water leaves wherever it reaches the field edge, as in the storm model
  const d = analyseDrainage(Float32Array.from(z, (v, k) => (mask[k] ? v : NaN)), g.w, g.h, g.cell, 0.03, mask);
  let area = 0, volume = 0, deepest = 0;
  for (let k = 0; k < mask.length; k++) {
    if (!mask[k] || !(d.depth[k] > 0.03)) continue;
    area += g.cell * g.cell; volume += d.depth[k] * g.cell * g.cell; deepest = Math.max(deepest, d.depth[k]);
  }
  return { area, volume, deepest, ponds: d.ponds.filter((p) => p.area >= 100).length };
}

/** Map of the deepest water during the storm over a grey hillshade; same colour scale for both maps. */
function depthMap(z: Float32Array, depth: Float32Array, mask: Uint8Array | null, w: number, h: number, cell: number, maxD: number): string {
  const scale = Math.max(1, Math.floor(600 / Math.max(w, h)));
  const cv = document.createElement('canvas');
  cv.width = w * scale; cv.height = h * scale;
  const cx = cv.getContext('2d')!;
  const img = cx.createImageData(w, h), o = img.data;
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const k = j * w + i, q = k * 4;
      if ((mask && !mask[k]) || Number.isNaN(z[k])) { o[q] = o[q + 1] = o[q + 2] = 255; o[q + 3] = 255; continue; }
      const zx = (z[Math.min(k + 1, j * w + w - 1)] - z[Math.max(k - 1, j * w)]) / (2 * cell);
      const zy = (z[Math.min(k + w, (h - 1) * w + i)] - z[Math.max(k - w, i)]) / (2 * cell);
      const sh = Math.max(0, Math.min(1, 0.75 + (-zx + zy) * 6)) || 0.75;
      let r = 200 * sh, gg = 196 * sh, b = 186 * sh;
      const d = depth[k];
      if (d > 0.015) {
        const t = Math.min(1, d / Math.max(maxD, 0.02));
        r = 190 - 170 * t; gg = 220 - 150 * t; b = 250 - 90 * t;
      }
      o[q] = r; o[q + 1] = gg; o[q + 2] = b; o[q + 3] = 255;
    }
  const small = document.createElement('canvas');
  small.width = w; small.height = h;
  small.getContext('2d')!.putImageData(img, 0, 0);
  cx.imageSmoothingEnabled = false;
  cx.drawImage(small, 0, 0, w * scale, h * scale);
  return cv.toDataURL('image/png');
}

export async function drainageReportPdf(inp: DrainReportInput): Promise<Blob> {
  const { g, mask, units: U } = inp;
  const progress = inp.onProgress ?? (() => {});
  const designFull = Float32Array.from(inp.design, (v, k) => (Number.isNaN(v) ? g.z[k] : v));

  progress('Finding where water stands…', 0.02);
  const stillBefore = stillWater(g.z, g, mask), stillAfter = stillWater(designFull, g, mask);

  // storm on a coarser grid (at most 200 cells on the long side), clipped to the field
  const f = Math.max(1, Math.ceil(Math.max(g.w, g.h) / 200));
  const before = coarsen(g.z, g.w, g.h, f, mask), after = coarsen(designFull, g.w, g.h, f, mask);
  const input = (z: Float32Array) => ({
    z, w: before.w, h: before.h, cell: g.cell * f, mask: before.mask,
    rainMmH: inp.rainInH * 25.4, stormMin: inp.stormMin, durationMin: inp.stormMin + inp.afterMin,
    soakMmH: SOIL_GROUPS[inp.soil].mmH, frameEverySec: 600,
  });
  const rB: FlowResult = await runFlow(input(before.z), (p) => progress('Raining on the existing ground (1 of 2)…', 0.05 + p * 0.45));
  const rA: FlowResult = await runFlow(input(after.z), (p) => progress('Raining on the design (2 of 2)…', 0.5 + p * 0.45));
  progress('Writing the report…', 0.97);

  const cellA = (g.cell * f) ** 2;
  const over1in = (r: FlowResult) => { let n = 0; for (let k = 0; k < r.maxDepth.length; k++) if (before.mask[k] && r.maxDepth[k] > 0.0254) n++; return n * cellA; };
  const deepest = (r: FlowResult) => { let m = 0; for (let k = 0; k < r.maxDepth.length; k++) if (before.mask[k]) m = Math.max(m, r.maxDepth[k]); return m; };
  const maxD = Math.max(deepest(rB), deepest(rA));
  const mapB = depthMap(before.z, rB.maxDepth, before.mask, before.w, before.h, g.cell * f, maxD);
  const mapA = depthMap(after.z, rA.maxDepth, before.mask, before.w, before.h, g.cell * f, maxD);

  const { jsPDF } = await import('jspdf');
  const doc = new jsPDF({ unit: 'mm', format: 'letter' });
  const W = 215.9, M = 14;
  const TEAL: [number, number, number] = [11, 93, 99];
  const date = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
  doc.setFillColor(...TEAL); doc.rect(0, 0, W, 20, 'F');
  doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(15);
  doc.text('Drainage: before and after', M, 13);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(9);
  doc.text(pdfSafe(`${inp.fieldName}  ·  ${date}`), W - M, 9, { align: 'right' });
  doc.text(inp.location, W - M, 14, { align: 'right' });
  doc.setTextColor(20, 22, 26);

  let y = 28;
  doc.setFontSize(10);
  const inH = (v: number) => (U.sys === 'us' ? `${(v / 0.0254).toFixed(2)} in` : `${(v * 1000).toFixed(0)} mm`);
  doc.text(`Design: ${inp.designLabel}.`, M, y); y += 5;
  doc.text(`Storm: ${U.sys === 'us' ? `${inp.rainInH.toFixed(2)} in/h` : `${(inp.rainInH * 25.4).toFixed(0)} mm/h`} for ${inp.stormMin} min, then ${inp.afterMin} min of drain-down. Soil ${SOIL_GROUPS[inp.soil].label}.`, M, y); y += 8;

  // maps
  const mw = (W - 2 * M - 6) / 2, mh = Math.min(88, (mw * before.h) / before.w), mwUsed = (mh * before.w) / before.h;
  doc.setFont('helvetica', 'bold');
  doc.text('Existing ground', M, y); doc.text('Design', M + mw + 6, y);
  doc.setFont('helvetica', 'normal');
  y += 2;
  doc.addImage(mapB, 'PNG', M, y, mwUsed, mh); doc.addImage(mapA, 'PNG', M + mw + 6, y, mwUsed, mh);
  y += mh + 4;
  // legend
  for (let s = 0; s < 40; s++) { const t = s / 39; doc.setFillColor(190 - 170 * t, 220 - 150 * t, 250 - 90 * t); doc.rect(M + s * 1.5, y, 1.6, 3, 'F'); }
  doc.setFontSize(8);
  doc.text(`Deepest water during the storm: blue from ${inH(0.015)} to ${inH(maxD)}. Same scale on both maps.`, M + 64, y + 2.6);
  y += 10;

  // table
  const rows: [string, string, string][] = [
    ['Left standing in hollows (no rain soaking in)', `${U.area(stillBefore.area)} ${U.areaUnit}, ${U.vol(stillBefore.volume)} ${U.volUnit}`, `${U.area(stillAfter.area)} ${U.areaUnit}, ${U.vol(stillAfter.volume)} ${U.volUnit}`],
    ['Deepest hollow', U.depth(stillBefore.deepest), U.depth(stillAfter.deepest)],
    ['Ponds bigger than 100 m²', String(stillBefore.ponds), String(stillAfter.ponds)],
    ['Rain that fell', `${U.vol(rB.rained)} ${U.volUnit}`, `${U.vol(rA.rained)} ${U.volUnit}`],
    ['Ran off the field', `${U.vol(rB.runoff)} ${U.volUnit}`, `${U.vol(rA.runoff)} ${U.volUnit}`],
    ['Soaked in', `${U.vol(rB.soaked)} ${U.volUnit}`, `${U.vol(rA.soaked)} ${U.volUnit}`],
    ['Still on the field at the end', `${U.vol(rB.stored)} ${U.volUnit}`, `${U.vol(rA.stored)} ${U.volUnit}`],
    ['Area ever over 1 inch deep', `${U.area(over1in(rB))} ${U.areaUnit}`, `${U.area(over1in(rA))} ${U.areaUnit}`],
    [`Wet at the end (over ${inH(0.015)})`, `${U.area(rB.endWetArea)} ${U.areaUnit}`, `${U.area(rA.endWetArea)} ${U.areaUnit}`],
    ['Deepest water during the storm', inH(deepest(rB)), inH(deepest(rA))],
    ['Peak outflow', U.sys === 'us' ? `${(rB.peakQ * 35.3147).toFixed(1)} cfs at ${Math.round(rB.peakT / 60)} min` : `${rB.peakQ.toFixed(2)} m³/s at ${Math.round(rB.peakT / 60)} min`,
      U.sys === 'us' ? `${(rA.peakQ * 35.3147).toFixed(1)} cfs at ${Math.round(rA.peakT / 60)} min` : `${rA.peakQ.toFixed(2)} m³/s at ${Math.round(rA.peakT / 60)} min`],
  ];
  const c1 = M, c2 = M + 92, c3 = M + 140;
  doc.setFillColor(...TEAL); doc.rect(M, y - 4, W - 2 * M, 6, 'F');
  doc.setTextColor(255, 255, 255); doc.setFontSize(9); doc.setFont('helvetica', 'bold');
  doc.text('', c1 + 2, y); doc.text('Existing', c2, y); doc.text('Design', c3, y);
  doc.setTextColor(20, 22, 26); doc.setFont('helvetica', 'normal');
  y += 6;
  rows.forEach(([a, b, c], n) => {
    if (n % 2) { doc.setFillColor(240, 243, 243); doc.rect(M, y - 4, W - 2 * M, 6, 'F'); }
    doc.text(a, c1 + 2, y); doc.text(b, c2, y); doc.text(c, c3, y);
    y += 6;
  });

  // hydrograph and notes on page 2
  doc.setFontSize(7.5); doc.setTextColor(110, 116, 118);
  doc.text('TerraGrade field grading planner. Planning estimate, not an engineering design.', M, 272);
  doc.text('Page 1 of 2', W - M, 272, { align: 'right' });
  doc.setTextColor(20, 22, 26); doc.setFontSize(10);
  doc.addPage();
  doc.setFillColor(...TEAL); doc.rect(0, 0, W, 12, 'F');
  doc.setTextColor(255, 255, 255); doc.setFont('helvetica', 'bold'); doc.setFontSize(11);
  doc.text('Drainage: before and after (continued)', M, 8);
  doc.setTextColor(20, 22, 26); doc.setFontSize(10);
  y = 24;
  doc.setFont('helvetica', 'bold'); doc.text('Water leaving the field', M, y); doc.setFont('helvetica', 'normal');
  y += 3;
  const gx = M + 10, gw = W - 2 * M - 14, gh = 70;
  const tMax = Math.max(...rB.hydro.map((p) => p.t), ...rA.hydro.map((p) => p.t), 1);
  const qMax = Math.max(rB.peakQ, rA.peakQ, 1e-6);
  doc.setDrawColor(170, 176, 178); doc.rect(gx, y, gw, gh);
  const line = (r: FlowResult, col: [number, number, number]) => {
    doc.setDrawColor(...col); doc.setLineWidth(0.5);
    for (let k = 1; k < r.hydro.length; k++) {
      const a = r.hydro[k - 1], b = r.hydro[k];
      doc.line(gx + (a.t / tMax) * gw, y + gh - (a.q / qMax) * gh, gx + (b.t / tMax) * gw, y + gh - (b.q / qMax) * gh);
    }
  };
  line(rB, [150, 150, 150]); line(rA, [31, 111, 209]);
  doc.setLineWidth(0.2); doc.setFontSize(7.5);
  doc.text('0', gx - 3, y + gh); doc.text(`${Math.round(tMax / 60)} min`, gx + gw, y + gh + 4, { align: 'right' });
  doc.text(U.sys === 'us' ? `${(qMax * 35.3147).toFixed(1)} cfs` : `${qMax.toFixed(2)} m³/s`, gx + 1, y + 3);
  doc.setTextColor(150, 150, 150); doc.text('existing', gx + gw - 30, y + 4);
  doc.setTextColor(31, 111, 209); doc.text('design', gx + gw - 14, y + 4);
  doc.setTextColor(20, 22, 26);
  y += gh + 9;

  doc.setFontSize(8);
  const notes = [
    'How this was worked out: rain falls evenly, soaks in at the soil rate, and runs downhill by a 2D shallow-water model (local inertial, Bates et al. 2010; Manning n 0.035).',
    `Water leaves freely wherever it reaches the field edge. The storm runs on ${g.cell * f} m cells; hollows are traced on the full ${g.cell} m grid.`,
    'Planning estimate from public elevation data, not an engineering design. Check outlets, culverts and neighbours before you grade.',
  ];
  for (const n of notes) { doc.text(doc.splitTextToSize(n, W - 2 * M), M, y); y += 8; }
  doc.setFontSize(7.5); doc.setTextColor(110, 116, 118);
  doc.text('TerraGrade field grading planner. Planning estimate, not an engineering design.', M, 272);
  doc.text('Page 2 of 2', W - M, 272, { align: 'right' });
  return doc.output('blob');
}

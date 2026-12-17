import type { Grid, Pt } from '../core/grid';
import type { Segment } from '../core/contours';
import type { Stake } from '../core/stakes';
import type { Units } from '../core/units';

/** Render the field (analysis image + boundary + sections + stakes) to a PNG data URL for the report. */
export function fieldSnapshot(o: {
  g: Grid; img: ImageData; boundary: Pt[]; edges: Segment[]; stakes: Stake[]; units: Units; sectionLabels: { i: number; j: number; n: number }[]; width?: number;
  /** Measured points drawn on top, in UTM metres, each with its own colour. */
  dots?: { x: number; y: number; color: string }[];
}): string | null {
  const { g, boundary } = o;
  if (boundary.length < 3) return null;
  const xs = boundary.map((p) => (p[0] - g.x0) / g.cell), ys = boundary.map((p) => (g.yTop - p[1]) / g.cell);
  const pad = 6;
  const i0 = Math.max(0, Math.floor(Math.min(...xs)) - pad), i1 = Math.min(g.w, Math.ceil(Math.max(...xs)) + pad);
  const j0 = Math.max(0, Math.floor(Math.min(...ys)) - pad), j1 = Math.min(g.h, Math.ceil(Math.max(...ys)) + pad);
  const W = o.width ?? 1600, s = W / (i1 - i0), H = Math.round((j1 - j0) * s);
  const off = document.createElement('canvas');
  off.width = g.w; off.height = g.h;
  off.getContext('2d')!.putImageData(o.img, 0, 0);
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#eef0ee'; ctx.fillRect(0, 0, W, H);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, i0, j0, i1 - i0, j1 - j0, 0, 0, W, H);
  const P = (ci: number, cj: number): [number, number] => [(ci - i0) * s, (cj - j0) * s];
  // section outlines
  ctx.strokeStyle = '#ffffff'; ctx.lineWidth = 3; ctx.beginPath();
  for (const e of o.edges) { const a = P(e.a[0] + 0.5, e.a[1] + 0.5), b = P(e.b[0] + 0.5, e.b[1] + 0.5); ctx.moveTo(...a); ctx.lineTo(...b); }
  ctx.stroke();
  // boundary
  ctx.beginPath();
  boundary.forEach((p, n) => { const q = P((p[0] - g.x0) / g.cell, (g.yTop - p[1]) / g.cell); if (n) ctx.lineTo(...q); else ctx.moveTo(...q); });
  ctx.closePath();
  ctx.lineWidth = 5; ctx.strokeStyle = '#ffffff'; ctx.stroke();
  ctx.lineWidth = 2; ctx.strokeStyle = '#14161a'; ctx.stroke();
  // stakes
  const spacingPx = o.stakes.length > 1 ? Math.min(...o.stakes.slice(1).map((st, k) => Math.hypot(st.x - o.stakes[k].x, st.y - o.stakes[k].y)).filter((d) => d > 0)) / g.cell * s : 0;
  const showText = spacingPx >= 44;
  ctx.font = `600 ${Math.max(11, Math.min(18, spacingPx / 4))}px Helvetica, Arial, sans-serif`;
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  for (const st of o.stakes) {
    const [x, y] = P((st.x - g.x0) / g.cell - 0.5 + 0.5, (g.yTop - st.y) / g.cell - 0.5 + 0.5);
    ctx.fillStyle = '#14161a'; ctx.beginPath(); ctx.arc(x, y, 2.5, 0, Math.PI * 2); ctx.fill();
    if (showText) {
      const v = Math.abs(o.units.depthValue(st.cut));
      const t = `${st.cut > 0 ? 'C' : 'F'}${o.units.sys === 'us' ? v.toFixed(2) : v.toFixed(0)}`;
      ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.strokeText(t, x, y - 11);
      ctx.fillStyle = st.cut > 0 ? '#8f2a18' : '#174e8c'; ctx.fillText(t, x, y - 11);
    }
  }
  for (const d of o.dots ?? []) {
    const [x, y] = P((d.x - g.x0) / g.cell, (g.yTop - d.y) / g.cell);
    ctx.lineWidth = Math.max(2, W / 600); ctx.strokeStyle = '#ffffff'; ctx.fillStyle = d.color;
    ctx.beginPath(); ctx.arc(x, y, Math.max(6, W / 140), 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }
  // section numbers
  ctx.font = '700 26px Helvetica, Arial, sans-serif';
  for (const l of o.sectionLabels) {
    const [x, y] = P(l.i + 0.5, l.j + 0.5);
    ctx.fillStyle = 'rgba(20,22,26,0.8)'; ctx.beginPath(); ctx.arc(x, y, 20, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#fff'; ctx.fillText(String(l.n), x, y + 1);
  }
  // north arrow + scale bar
  ctx.fillStyle = 'rgba(255,255,255,0.9)'; ctx.fillRect(W - 52, 12, 40, 52);
  ctx.fillStyle = '#14161a'; ctx.font = '700 22px Helvetica, Arial, sans-serif'; ctx.fillText('N', W - 32, 30);
  ctx.beginPath(); ctx.moveTo(W - 32, 40); ctx.lineTo(W - 40, 58); ctx.lineTo(W - 24, 58); ctx.closePath(); ctx.fill();
  const metres = [20, 50, 100, 200, 500, 1000].find((m) => (m / g.cell) * s > 140) ?? 1000;
  const px = (metres / g.cell) * s;
  ctx.fillStyle = 'rgba(255,255,255,0.9)'; ctx.fillRect(12, H - 48, px + 24, 36);
  ctx.fillStyle = '#14161a'; ctx.fillRect(24, H - 22, px, 6);
  ctx.font = '600 16px Helvetica, Arial, sans-serif'; ctx.textAlign = 'left';
  ctx.fillText(o.units.dist(metres), 24, H - 34);
  return c.toDataURL('image/jpeg', 0.88);
}

import { useEffect, useRef, useState } from 'react';
import type { Grid, Pt } from '../core/grid';
import type { Segment } from '../core/contours';
import type { Drainage } from '../core/drainage';
import { DI, DJ } from '../core/drainage';
import { renderImage, RenderInput } from './render';

export interface FieldCanvasProps extends RenderInput {
  boundary: Pt[];
  editing: boolean;
  onBoundary: (p: Pt[]) => void;
  segs: Segment[];
  drainage: Drainage | null;
  showFlow: boolean;
  surveyPts: Pt[];
  readout: (x: number, y: number) => string;
  canvasRef?: React.MutableRefObject<HTMLCanvasElement | null>;
}

export function FieldCanvas(p: FieldCanvasProps) {
  const wrap = useRef<HTMLDivElement>(null);
  const cv = useRef<HTMLCanvasElement | null>(null);
  const [size, setSize] = useState({ w: 600, h: 500 });
  const [hover, setHover] = useState<string>('');
  const [drag, setDrag] = useState<number | null>(null);
  const { g } = p;

  useEffect(() => {
    const el = wrap.current!;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: Math.max(320, Math.min(el.clientWidth * (g.h / g.w), window.innerHeight * 0.78)) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [g.w, g.h]);

  const scale = Math.min(size.w / g.w, size.h / g.h);
  const ox = (size.w - g.w * scale) / 2, oy = (size.h - g.h * scale) / 2;
  // UTM -> screen (edge-based cell coordinates)
  const toScreen = (x: number, y: number): Pt => [ox + ((x - g.x0) / g.cell) * scale, oy + ((g.yTop - y) / g.cell) * scale];
  const toWorld = (sx: number, sy: number): Pt => [g.x0 + ((sx - ox) / scale) * g.cell, g.yTop - ((sy - oy) / scale) * g.cell];

  useEffect(() => {
    const c = cv.current!;
    if (p.canvasRef) p.canvasRef.current = c;
    const dpr = window.devicePixelRatio || 1;
    c.width = size.w * dpr; c.height = size.h * dpr;
    c.style.width = size.w + 'px'; c.style.height = size.h + 'px';
    const ctx = c.getContext('2d')!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#e9ece9';
    ctx.fillRect(0, 0, size.w, size.h);
    const off = document.createElement('canvas');
    off.width = g.w; off.height = g.h;
    off.getContext('2d')!.putImageData(renderImage(p), 0, 0);
    ctx.imageSmoothingEnabled = scale < 1.5;
    ctx.drawImage(off, ox, oy, g.w * scale, g.h * scale);

    // contours
    if (p.segs.length) {
      ctx.strokeStyle = 'rgba(20,22,26,0.55)';
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      for (const s of p.segs) {
        ctx.moveTo(ox + (s.a[0] + 0.5) * scale, oy + (s.a[1] + 0.5) * scale);
        ctx.lineTo(ox + (s.b[0] + 0.5) * scale, oy + (s.b[1] + 0.5) * scale);
      }
      ctx.stroke();
    }

    // flow lines
    const d = p.drainage;
    if (d && p.showFlow) {
      const thr = Math.max(4, 6000 / (g.cell * g.cell));
      ctx.strokeStyle = 'rgba(16,86,190,0.85)';
      ctx.lineCap = 'round';
      for (let j = 0; j < g.h; j++)
        for (let i = 0; i < g.w; i++) {
          const k = j * g.w + i;
          const a = d.accum[k];
          if (a < thr || d.dir[k] < 0) continue;
          if (p.mask && !p.mask[k]) continue;
          ctx.lineWidth = Math.min(4, 0.6 + Math.log10(a / thr) * 1.6);
          ctx.beginPath();
          ctx.moveTo(ox + (i + 0.5) * scale, oy + (j + 0.5) * scale);
          ctx.lineTo(ox + (i + 0.5 + DI[d.dir[k]]) * scale, oy + (j + 0.5 + DJ[d.dir[k]]) * scale);
          ctx.stroke();
        }
      ctx.font = '600 12px system-ui, sans-serif';
      d.ponds.filter((pd) => pd.area >= 100).slice(0, 8).forEach((pd, n) => {
        const x = ox + (pd.ci + 0.5) * scale, y = oy + (pd.cj + 0.5) * scale;
        ctx.fillStyle = '#fff';
        ctx.strokeStyle = '#0b3d91';
        ctx.lineWidth = 3;
        const t = `P${n + 1}`;
        ctx.strokeText(t, x + 4, y - 4);
        ctx.fillStyle = '#0b3d91';
        ctx.fillText(t, x + 4, y - 4);
      });
    }

    // survey points
    if (p.surveyPts.length) {
      ctx.fillStyle = '#ffcf33';
      ctx.strokeStyle = '#14161a';
      ctx.lineWidth = 1;
      for (const [x, y] of p.surveyPts) {
        const [sx, sy] = toScreen(x, y);
        ctx.beginPath(); ctx.arc(sx, sy, 2.6, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      }
    }

    // boundary
    if (p.boundary.length) {
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = '#ffffff';
      ctx.setLineDash(p.editing ? [6, 4] : []);
      ctx.beginPath();
      p.boundary.forEach(([x, y], n) => { const [sx, sy] = toScreen(x, y); if (n) ctx.lineTo(sx, sy); else ctx.moveTo(sx, sy); });
      if (!p.editing) ctx.closePath();
      ctx.stroke();
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = '#14161a';
      ctx.stroke();
      ctx.setLineDash([]);
      if (p.editing)
        for (const [x, y] of p.boundary) {
          const [sx, sy] = toScreen(x, y);
          ctx.fillStyle = '#fff'; ctx.strokeStyle = '#0b5d63'; ctx.lineWidth = 2;
          ctx.beginPath(); ctx.arc(sx, sy, 6, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        }
    }

    // scale bar
    const meters = [50, 100, 200, 500, 1000].find((m) => (m / g.cell) * scale > 70) ?? 1000;
    const px = (meters / g.cell) * scale;
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.fillRect(10, size.h - 34, px + 20, 24);
    ctx.fillStyle = '#14161a';
    ctx.fillRect(20, size.h - 18, px, 4);
    ctx.font = '12px system-ui, sans-serif';
    ctx.fillText(`${meters} m`, 20, size.h - 22);
    // north arrow
    ctx.font = '700 14px system-ui, sans-serif';
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.fillRect(size.w - 32, 10, 22, 26);
    ctx.fillStyle = '#14161a';
    ctx.fillText('N', size.w - 26, 28);
  });

  const pos = (e: React.PointerEvent) => {
    const r = cv.current!.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top] as Pt;
  };
  const nearest = (sx: number, sy: number) => {
    let best = -1, bd = 12;
    p.boundary.forEach(([x, y], n) => { const [bx, by] = toScreen(x, y); const dd = Math.hypot(bx - sx, by - sy); if (dd < bd) { bd = dd; best = n; } });
    return best;
  };

  return (
    <div ref={wrap} className="canvas-wrap">
      <canvas
        ref={cv}
        className={p.editing ? 'editing' : ''}
        aria-label="Field map. In edit mode, click to add boundary corners and drag corners to move them."
        onPointerDown={(e) => {
          if (!p.editing) return;
          const [sx, sy] = pos(e);
          const n = nearest(sx, sy);
          if (n >= 0) { setDrag(n); (e.target as HTMLCanvasElement).setPointerCapture(e.pointerId); return; }
          p.onBoundary([...p.boundary, toWorld(sx, sy)]);
        }}
        onPointerMove={(e) => {
          const [sx, sy] = pos(e);
          const [x, y] = toWorld(sx, sy);
          setHover(p.readout(x, y));
          if (drag !== null) { const b = [...p.boundary]; b[drag] = [x, y]; p.onBoundary(b); }
        }}
        onPointerUp={() => setDrag(null)}
        onPointerLeave={() => setHover('')}
      />
      {hover && <div className="readout">{hover}</div>}
    </div>
  );
}

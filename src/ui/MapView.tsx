import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type { Grid, Pt } from '../core/grid';
import type { Segment } from '../core/contours';
import type { Drainage, Pond } from '../core/drainage';
import { DI, DJ } from '../core/drainage';
import type { Stake } from '../core/stakes';
import type { Units } from '../core/units';
import type { Levee } from '../core/levees';
import { lonLatToUtm, utmToLonLat } from '../core/utm';
import { renderImage, RenderInput } from './render';

export type DrawMode = 'none' | 'boundary' | 'sections' | 'profile' | 'pond' | 'tile';
export type Basemap = 'esri' | 'usgs' | 'none';

const BASEMAPS: Record<Exclude<Basemap, 'none'>, { url: string; attribution: string; maxNative: number }> = {
  esri: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Imagery © Esri, Maxar, Earthstar Geographics',
    maxNative: 19,
  },
  usgs: {
    url: 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}',
    attribution: 'Imagery: USGS The National Map',
    maxNative: 16,
  },
};

export interface MapViewProps extends Omit<RenderInput, 'shade'> {
  shade: Float32Array;
  zone: number;
  segs: Segment[];
  drainage: Drainage | null;
  showFlow: boolean;
  boundary: Pt[];
  sectionLines: Pt[][];
  /** Outline of each section (cell-unit segments), drawn over the overlay. */
  sectionEdges: Segment[];
  stakes: Stake[];
  stakeSpacing: number;
  showStakes: boolean;
  surveyPts: Pt[];
  units: Units;
  mode: DrawMode;
  onBoundary: (b: Pt[]) => void;
  onSectionLines: (l: Pt[][]) => void;
  readout: (x: number, y: number) => string;
  /** Changes when a new field loads, so the map re-centres. */
  fitKey: string;
  basemap: Basemap;
  opacity: number;
  ponds: Pond[];
  levees: Levee[];
  pondLine: Pt[];
  pondRing: boolean;
  pondWater: Uint8Array | null;
  onPondLine: (l: Pt[]) => void;
  profileLine: Pt[];
  onProfileLine: (l: Pt[]) => void;
  tileMain: Pt[];
  tileRuns: { kind: 'main' | 'lateral'; pts: Pt[]; sizeIn: number }[];
  tileOutlet: Pt | null;
  onTileMain: (l: Pt[]) => void;
  /** Move the map here (lat, lon); key changes trigger the move. */
  goto: { lat: number; lon: number; z: number; key: number } | null;
}

/** Main colour by nominal size (inches). */
const TILE_COLOURS: Record<number, string> = { 4: '#1a6dff', 5: '#1a6dff', 6: '#2ad17a', 8: '#ffd400', 10: '#ff9a1a', 12: '#ff4d1a', 15: '#e0115f', 18: '#b100e8', 24: '#6a00ff', 30: '#222' };

/** Map workspace: satellite imagery with the elevation analysis drawn on top, plus drawing tools. */
export function MapView(p: MapViewProps) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const base = useRef<L.TileLayer | null>(null);
  const overlay = useRef<L.GridLayer | null>(null);
  const vectors = useRef<L.LayerGroup | null>(null);
  const stakeLayer = useRef<L.LayerGroup | null>(null);
  const [hover, setHover] = useState('');
  const [moves, setMoves] = useState(0); // bumps on every pan/zoom so stake labels follow the view
  const [draft, setDraft] = useState<Pt[]>([]); // section line being drawn
  const live = useRef(p);
  live.current = p;
  const finishLine = (d: Pt[]) => {
    const q = live.current;
    if (q.mode === 'sections') q.onSectionLines([...q.sectionLines, d]);
    else if (q.mode === 'profile') q.onProfileLine(d);
    else if (q.mode === 'pond') q.onPondLine(d);
    else if (q.mode === 'tile') q.onTileMain(d);
  };

  const toLL = (q: Pt): L.LatLngTuple => { const [lon, lat] = utmToLonLat(q[0], q[1], p.zone); return [lat, lon]; };
  const toUtm = (ll: L.LatLng): Pt => lonLatToUtm(ll.lng, ll.lat, live.current.zone);

  // pixel colours for the whole grid, rebuilt when the layer or data change
  const img = useMemo(() => {
    const im = renderImage({ g: p.g, layer: p.layer, shade: p.shade, mask: p.mask, zmin: p.zmin, zmax: p.zmax, cutfill: p.cutfill, cfRange: p.cfRange, depth: p.depth });
    // on the map, let the imagery show outside the field
    if (p.mask) {
      const a = p.layer === 'cutfill' ? 0 : 110;
      for (let k = 0; k < p.mask.length; k++) if (!p.mask[k]) im.data[k * 4 + 3] = Math.min(im.data[k * 4 + 3], a);
    }
    return im;
  }, [p.g, p.layer, p.shade, p.mask, p.zmin, p.zmax, p.cutfill, p.cfRange, p.depth]);
  // flow segments in cell units, only for well-drained channels
  const flowSegs = useMemo(() => {
    const d = p.drainage, g = p.g;
    if (!d || !p.showFlow) return [] as { i: number; j: number; d: number; w: number }[];
    const thr = Math.max(4, 6000 / (g.cell * g.cell));
    const out: { i: number; j: number; d: number; w: number }[] = [];
    for (let j = 0; j < g.h; j++)
      for (let i = 0; i < g.w; i++) {
        const k = j * g.w + i;
        if (d.accum[k] < thr || d.dir[k] < 0 || (p.mask && !p.mask[k])) continue;
        out.push({ i, j, d: d.dir[k], w: Math.min(4, 0.8 + Math.log10(d.accum[k] / thr) * 1.6) });
      }
    return out;
  }, [p.drainage, p.showFlow, p.g, p.mask]);

  // create the map once
  useEffect(() => {
    const m = L.map(el.current!, { zoomControl: false, doubleClickZoom: false, preferCanvas: true, maxZoom: 21, zoomSnap: 0.25, wheelPxPerZoomLevel: 120 });
    m.attributionControl.setPrefix(false);
    L.control.zoom({ position: 'bottomright' }).addTo(m);
    L.control.scale({ imperial: true, metric: true, position: 'bottomright' }).addTo(m);
    vectors.current = L.layerGroup().addTo(m);
    stakeLayer.current = L.layerGroup().addTo(m);
    map.current = m;
    m.on('moveend', () => setMoves((v) => v + 1));
    m.on('mousemove', (e: L.LeafletMouseEvent) => { const [x, y] = toUtm(e.latlng); setHover(live.current.readout(x, y)); });
    m.on('mouseout', () => setHover(''));
    m.on('click', (e: L.LeafletMouseEvent) => {
      const q = live.current, pt = toUtm(e.latlng);
      if (q.mode === 'boundary') q.onBoundary([...q.boundary, pt]);
      else if (q.mode === 'sections' || q.mode === 'profile' || q.mode === 'pond' || q.mode === 'tile') setDraft((d) => [...d, pt]);
    });
    m.on('dblclick', () => {
      if (live.current.mode !== 'sections' && live.current.mode !== 'profile' && live.current.mode !== 'pond' && live.current.mode !== 'tile') return;
      setDraft((d) => { if (d.length >= 2) finishLine(d); return []; });
    });
    return () => { m.remove(); map.current = null; };
  }, []);

  // basemap
  useEffect(() => {
    const m = map.current!;
    base.current?.remove();
    base.current = null;
    if (p.basemap !== 'none') {
      const b = BASEMAPS[p.basemap];
      base.current = L.tileLayer(b.url, { maxZoom: 21, maxNativeZoom: b.maxNative, attribution: b.attribution, crossOrigin: true }).addTo(m);
      base.current.bringToBack();
    }
  }, [p.basemap]);

  // fit to a newly loaded field
  useEffect(() => {
    const m = map.current!, g = p.g;
    const pts = p.boundary.length >= 3 ? p.boundary : [[g.x0, g.yTop], [g.x0 + g.w * g.cell, g.yTop - g.h * g.cell]] as Pt[];
    m.fitBounds(L.latLngBounds(pts.map(toLL)), { padding: [20, 20] });
  }, [p.fitKey]);

  // analysis overlay as a tile layer: each tile maps its pixels to UTM with an affine fit
  useEffect(() => {
    const m = map.current!;
    overlay.current?.remove();
    const g = p.g, segs = p.segs, edges = p.sectionEdges, data = img.data, pw = p.pondWater;
    const Layer = L.GridLayer.extend({
      createTile(coords: L.Coords) {
        const c = document.createElement('canvas');
        c.width = 256; c.height = 256;
        const ctx = c.getContext('2d')!;
        const nwP = coords.scaleBy(L.point(256, 256));
        const ll = (dx: number, dy: number) => m.unproject(nwP.add(L.point(dx, dy)), coords.z);
        const a = toUtm(ll(0, 0)), b = toUtm(ll(256, 0)), d = toUtm(ll(0, 256));
        const ux = [(b[0] - a[0]) / 256, (b[1] - a[1]) / 256], uy = [(d[0] - a[0]) / 256, (d[1] - a[1]) / 256];
        // quick reject when the tile misses the grid
        const gx1 = g.x0 + g.w * g.cell, gy0 = g.yTop - g.h * g.cell;
        const tx = [a[0], b[0], d[0], b[0] + d[0] - a[0]], ty = [a[1], b[1], d[1], b[1] + d[1] - a[1]];
        if (Math.max(...tx) < g.x0 || Math.min(...tx) > gx1 || Math.max(...ty) < gy0 || Math.min(...ty) > g.yTop) return c;
        const out = ctx.createImageData(256, 256), o = out.data;
        const smooth = g.cell / Math.hypot(ux[0], ux[1]) > 2.5;
        for (let py = 0; py < 256; py++)
          for (let px = 0; px < 256; px++) {
            const x = a[0] + (px + 0.5) * ux[0] + (py + 0.5) * uy[0], y = a[1] + (px + 0.5) * ux[1] + (py + 0.5) * uy[1];
            const fi = (x - g.x0) / g.cell - 0.5, fj = (g.yTop - y) / g.cell - 0.5;
            const i = Math.floor(fi), j = Math.floor(fj);
            if (i < -1 || j < -1 || i >= g.w || j >= g.h) continue;
            const t = (py * 256 + px) * 4;
            if (pw) {
              const ci = Math.min(g.w - 1, Math.max(0, Math.round(fi))), cj = Math.min(g.h - 1, Math.max(0, Math.round(fj)));
              if (pw[cj * g.w + ci]) { o[t] = 31; o[t + 1] = 111; o[t + 2] = 209; o[t + 3] = 235; continue; }
            }
            if (!smooth) {
              const ci = Math.min(g.w - 1, Math.max(0, Math.round(fi))), cj = Math.min(g.h - 1, Math.max(0, Math.round(fj)));
              const s = (cj * g.w + ci) * 4;
              o[t] = data[s]; o[t + 1] = data[s + 1]; o[t + 2] = data[s + 2]; o[t + 3] = data[s + 3];
              continue;
            }
            // zoomed in: blend the four nearest cells so the map is not blocky
            const tx = fi - i, ty = fj - j;
            const i0 = Math.max(0, i), i1 = Math.min(g.w - 1, i + 1), j0 = Math.max(0, j), j1 = Math.min(g.h - 1, j + 1);
            const s00 = (j0 * g.w + i0) * 4, s10 = (j0 * g.w + i1) * 4, s01 = (j1 * g.w + i0) * 4, s11 = (j1 * g.w + i1) * 4;
            for (let ch = 0; ch < 4; ch++)
              o[t + ch] = (data[s00 + ch] * (1 - tx) + data[s10 + ch] * tx) * (1 - ty) + (data[s01 + ch] * (1 - tx) + data[s11 + ch] * tx) * ty;
          }
        ctx.putImageData(out, 0, 0);
        // cell coords -> tile pixel (inverse of the affine)
        const det = ux[0] * uy[1] - ux[1] * uy[0];
        const toPx = (ci: number, cj: number): [number, number] => {
          const x = g.x0 + (ci + 0.5) * g.cell - a[0], y = g.yTop - (cj + 0.5) * g.cell - a[1];
          return [(x * uy[1] - y * uy[0]) / det, (y * ux[0] - x * ux[1]) / det];
        };
        const pxPerCell = g.cell / Math.hypot(ux[0], ux[1]);
        const inTile = (q: [number, number]) => q[0] > -8 && q[1] > -8 && q[0] < 264 && q[1] < 264;
        const drawSegs = (list: Segment[], style: string, width: number) => {
          ctx.strokeStyle = style; ctx.lineWidth = width; ctx.beginPath();
          for (const s of list) {
            const q1 = toPx(s.a[0], s.a[1]), q2 = toPx(s.b[0], s.b[1]);
            if (!inTile(q1) && !inTile(q2)) continue;
            ctx.moveTo(q1[0], q1[1]); ctx.lineTo(q2[0], q2[1]);
          }
          ctx.stroke();
        };
        if (segs.length && pxPerCell > 0.35) drawSegs(segs, 'rgba(20,22,26,0.55)', 0.9);
        if (edges.length) drawSegs(edges, 'rgba(255,255,255,0.95)', 2.2);
        const fl = flowSegsRef.current;
        if (fl.length && pxPerCell > 0.2) {
          ctx.strokeStyle = 'rgba(16,86,190,0.9)'; ctx.lineCap = 'round';
          for (const f of fl) {
            const q1 = toPx(f.i, f.j);
            if (!inTile(q1)) continue;
            const q2 = toPx(f.i + DI[f.d], f.j + DJ[f.d]);
            ctx.lineWidth = f.w; ctx.beginPath(); ctx.moveTo(q1[0], q1[1]); ctx.lineTo(q2[0], q2[1]); ctx.stroke();
          }
        }
        return c;
      },
    });
    const layer = new (Layer as unknown as new (o: L.GridLayerOptions) => L.GridLayer)({ opacity: p.opacity, maxZoom: 21, zIndex: 300 });
    layer.addTo(m);
    overlay.current = layer;
  }, [img, p.segs, p.sectionEdges, flowSegs, p.pondWater]);
  const flowSegsRef = useRef(flowSegs);
  flowSegsRef.current = flowSegs;

  useEffect(() => { overlay.current?.setOpacity(p.opacity); }, [p.opacity]);
  useEffect(() => { if (p.goto) map.current?.setView([p.goto.lat, p.goto.lon], p.goto.z); }, [p.goto?.key]);

  // vectors: boundary, section lines, draft line, survey points, pond labels
  useEffect(() => {
    const v = vectors.current!;
    v.clearLayers();
    const editing = p.mode === 'boundary';
    if (p.boundary.length) {
      const ll = p.boundary.map(toLL);
      if (editing) L.polyline(ll, { color: '#ffffff', weight: 3, dashArray: '6 5' }).addTo(v);
      else L.polygon(ll, { color: '#ffffff', weight: 3, fill: false, interactive: false }).addTo(v);
      if (editing)
        p.boundary.forEach((q, n) => {
          const mk = L.marker(toLL(q), { draggable: true, icon: L.divIcon({ className: 'vtx', iconSize: [14, 14] }) }).addTo(v);
          mk.on('dragend', () => { const b = [...live.current.boundary]; b[n] = toUtm(mk.getLatLng()); live.current.onBoundary(b); });
          mk.on('contextmenu', () => live.current.onBoundary(live.current.boundary.filter((_, k) => k !== n)));
        });
    }
    for (const l of p.levees) L.polyline(l.pts.map(toLL), { color: '#ff8c1a', weight: 2.5, interactive: false }).addTo(v);
    for (const line of p.sectionLines) L.polyline(line.map(toLL), { color: '#ffcf33', weight: 3, interactive: false }).addTo(v);
    if (p.pondLine.length >= 2) {
      const pts = p.pondLine.map(toLL);
      (p.pondRing ? L.polygon(pts, { color: '#7a4a1f', weight: 5, fill: false, interactive: false }) : L.polyline(pts, { color: '#7a4a1f', weight: 6, interactive: false })).addTo(v);
    }
    if (p.tileRuns.length) {
      for (const r of p.tileRuns) if (r.kind === 'lateral') L.polyline(r.pts.map(toLL), { color: '#7fe3ff', weight: 1.5, opacity: 0.9, interactive: false }).addTo(v);
      for (const r of p.tileRuns)
        if (r.kind === 'main') L.polyline(r.pts.map(toLL), { color: TILE_COLOURS[r.sizeIn] ?? '#ff3df0', weight: 3 + Math.min(5, r.sizeIn / 4), interactive: false }).bindTooltip(`${r.sizeIn}" main`).addTo(v);
    } else if (p.tileMain.length >= 2) L.polyline(p.tileMain.map(toLL), { color: '#1a6dff', weight: 4, interactive: false }).addTo(v);
    if (p.tileOutlet) L.marker(toLL(p.tileOutlet), { interactive: false, icon: L.divIcon({ className: 'pond-tag', html: 'Out', iconSize: [28, 16] }) }).addTo(v);
    if (p.profileLine.length >= 2) {
      L.polyline(p.profileLine.map(toLL), { color: '#00e0ff', weight: 3, interactive: false }).addTo(v);
      L.marker(toLL(p.profileLine[0]), { interactive: false, icon: L.divIcon({ className: 'pond-tag', html: 'A', iconSize: [16, 16] }) }).addTo(v);
      L.marker(toLL(p.profileLine[p.profileLine.length - 1]), { interactive: false, icon: L.divIcon({ className: 'pond-tag', html: 'B', iconSize: [16, 16] }) }).addTo(v);
    }
    if (draft.length) L.polyline(draft.map(toLL), { color: '#ffcf33', weight: 3, dashArray: '6 5' }).addTo(v);
    for (const q of p.surveyPts) L.circleMarker(toLL(q), { radius: 3, color: '#14161a', weight: 1, fillColor: '#ffcf33', fillOpacity: 1, interactive: false }).addTo(v);
    if (p.showFlow)
      p.ponds.forEach((pd, n) => {
        const x = p.g.x0 + (pd.ci + 0.5) * p.g.cell, y = p.g.yTop - (pd.cj + 0.5) * p.g.cell;
        L.marker(toLL([x, y]), { interactive: false, icon: L.divIcon({ className: 'pond-tag', html: `P${n + 1}`, iconSize: [26, 16] }) }).addTo(v);
      });
  }, [p.boundary, p.sectionLines, draft, p.mode, p.surveyPts, p.zone, p.ponds, p.showFlow, p.g, p.levees, p.profileLine, p.pondLine, p.pondRing, p.tileMain, p.tileRuns, p.tileOutlet]);

  // stake labels, only when there is room to read them
  useEffect(() => {
    const s = stakeLayer.current!, m = map.current!;
    s.clearLayers();
    if (!p.showStakes || !p.stakes.length) return;
    const c = m.getCenter();
    const mPerPx = (40075016.686 * Math.cos((c.lat * Math.PI) / 180)) / 2 ** (m.getZoom() + 8);
    if (p.stakeSpacing / mPerPx < 38) return;
    const view = m.getBounds().pad(0.2);
    for (const st of p.stakes) {
      if (!view.contains(toLL([st.x, st.y]))) continue;
      const cut = st.cut > 0;
      const v = Math.abs(p.units.depthValue(st.cut));
      const txt = p.units.sys === 'us' ? v.toFixed(2) : v.toFixed(0);
      L.marker(toLL([st.x, st.y]), {
        interactive: false,
        icon: L.divIcon({ className: `stake ${cut ? 'c' : 'f'}`, html: `<b>${cut ? 'C' : 'F'}</b>${txt}`, iconSize: [46, 18], iconAnchor: [23, 9] }),
      }).addTo(s);
    }
  }, [p.stakes, p.showStakes, moves, p.stakeSpacing, p.units, p.zone]);

  useEffect(() => { setDraft([]); }, [p.mode]);
  useEffect(() => { el.current?.classList.toggle('drawing', p.mode !== 'none'); }, [p.mode]);

  return (
    <div className="mapview">
      <div ref={el} className="mapview-map" aria-label="Field map. Draw tools add points where you click." />
      {hover && <div className="readout">{hover}</div>}
      {(p.mode === 'sections' || p.mode === 'profile' || p.mode === 'pond' || p.mode === 'tile') && (
        <div className="draw-hint">
          {p.mode === 'sections' ? 'Click points along a split line (it runs on to the field edge), double-click or press Finish line.'
            : p.mode === 'tile' ? 'Click along the tile main, from the top of the field down to the outlet, then Finish line.'
            : p.mode === 'pond' ? (p.pondRing ? 'Click the corners of the reservoir, then Finish line.' : 'Click along the dam, across the draw from bank to bank, then Finish line.')
            : 'Click points along the profile line, double-click or press Finish line.'}
          {draft.length >= 2 && <button className="primary" onClick={() => { finishLine(draft); setDraft([]); }}>Finish line</button>}
          {draft.length > 0 && <button onClick={() => setDraft([])}>Cancel line</button>}
        </div>
      )}
      {p.mode === 'boundary' && <div className="draw-hint">Click the field corners. Drag a corner to move it, right-click to delete it.</div>}
    </div>
  );
}

/** Ask the Map for a lat/lon or place name. Lat,lon is parsed locally; names go to OpenStreetMap Nominatim. */
export async function geocode(q: string): Promise<[number, number] | null> {
  const m = /^\s*(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)\s*$/.exec(q);
  if (m) return [+m[1], +m[2]];
  const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(q)}`);
  if (!r.ok) throw new Error(`search HTTP ${r.status}`);
  const j = (await r.json()) as { lat: string; lon: string }[];
  return j.length ? [+j[0].lat, +j[0].lon] : null;
}

import { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import type { Pt } from '../core/grid';
import type { Segment } from '../core/contours';
import type { Drainage, Pond } from '../core/drainage';
import { DI, DJ } from '../core/drainage';
import type { Stake } from '../core/stakes';
import type { Units } from '../core/units';
import type { Levee } from '../core/levees';
import { lonLatToUtm, utmToLonLat } from '../core/utm';
import { renderImage, RenderInput } from './render';
import { pointElevation } from '../core/sources';
import { makeLidarLayer, repaint, lidarAt, LidarStyle } from './lidarLayer';

// markers here are labels, not controls: keep them out of the Tab order and the screen-reader button list
L.Marker.mergeOptions({ keyboard: false });

export type DrawMode = 'none' | 'boundary' | 'sections' | 'profile' | 'pond' | 'tile' | 'ditch' | 'dam' | 'culvert' | 'drain' | 'well'
  | 'tmain' | 'tlat' | 'tnot' | 'tout' | 'terase';
/** Tile edit tools: draw a main or lateral, keep tile out of an area, move the outlet, take a pipe out. */
export type TileTool = 'tmain' | 'tlat' | 'tnot' | 'tout' | 'terase';
const TILE_TOOLS: [TileTool, string, string][] = [
  ['tmain', 'Main', 'Draw a main: tap points along it, double-click the last one'],
  ['tlat', 'Lateral', 'Draw a lateral: tap points along it, double-click the last one'],
  ['tout', 'Outlet', 'Tap the field edge where the tile should leave the field'],
  ['tnot', 'No tile', 'Draw round an area to keep tile out of it, double-click to close'],
  ['terase', 'Remove', 'Tap a pipe to take it out, with the pipe above it'],
];
export type Basemap = 'esri' | 'usgs' | 'none';

export const BASEMAPS: Record<Exclude<Basemap, 'none'>, { url: string; attribution: string; maxNative: number }> = {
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
  segsDesign?: Segment[];
  flowArea?: number;
  drainage: Drainage | null;
  showFlow: boolean;
  /** Animate water running downhill over the field. */
  flowAnim?: boolean;
  /** Hours until each cell dries after a big rain, and the hour to show (layer 'wet'). */
  /** live phone position for stake-out: lat, lon, accuracy in metres */
  gps?: { lat: number; lon: number; acc: number } | null;
  dryT?: Float32Array | null;
  wetHour?: number;
  /** Tile edit toolbar on the map. */
  tileEditing?: boolean;
  onTileTool?: (t: DrawMode) => void;
  onTileEdit?: (t: TileTool, pts: Pt[]) => void;
  onTileUndo?: () => void;
  tileUndoable?: boolean;
  onTileDone?: () => void;
  /** Little arrows along the tile, the way the water runs. */
  tileArrows?: { pt: Pt; hdg: number }[];
  /** Areas kept free of tile. */
  tileNoTile?: Pt[][];
  /** Big arrows down the design slope (cut/fill), with the grade. */
  fallArrows?: { pt: Pt; hdg: number; label: string }[];
  /** Where water leaves the field, with the area that drains there. */
  outlets?: { pt: Pt; label: string }[];
  boundary: Pt[];
  sectionLines: Pt[][];
  /** Outline of each section (cell-unit segments), drawn over the overlay. */
  sectionEdges: Segment[];
  stakes: Stake[];
  stakeSpacing: number;
  showStakes: boolean;
  surveyPts: Pt[];
  /** As-built points of a progress check, coloured by what is left there. */
  checkPts?: { pt: Pt; color: string; label: string }[];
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
  /** Point on the profile under the pointer in the chart. */
  profileHover?: Pt | null;
  /** Drawing a profile adds to the end of the current one. */
  profileAppend?: boolean;
  onProfileLine: (l: Pt[]) => void;
  tileMain: Pt[];
  tileRuns: { kind: 'main' | 'lateral'; pts: Pt[]; sizeIn: number }[];
  tileOutlets: Pt[];
  onTileMain: (l: Pt[]) => void;
  /** Move the map here (lat, lon); key changes trigger the move. */
  goto: { lat: number; lon: number; z: number; key: number; bbox?: [number, number, number, number]; pad?: { tl: [number, number]; br: [number, number] } } | null;
  /** Map-wide lidar: 0 = off. */
  lidarOpacity: number;
  lidarStyle: LidarStyle;
  blend: boolean;
  satellite: boolean;
  counties: boolean;
  roads: boolean;
  onFinishBoundary: () => void;
  onCancelBoundary: () => void;
  onEditLine: (kind: 'ditch' | 'dam' | 'culvert' | 'drain' | 'well', pts: Pt[]) => void;
  edits: { kind: string; pts: Pt[] }[];
  well: Pt | null;
  onMap?: (m: L.Map) => void;
  /** Extra text for the bottom readout (design, cut/fill) at a UTM point. */
  fieldInfo: (x: number, y: number) => string;
  /** Farm view: every saved field outlined (lon/lat), coloured, labelled; hi = the one under the pointer in the table. */
  farm?: { name: string; ring: [number, number][]; colour: string; label: string; hi: boolean }[];
  onFarmPick?: (name: string) => void;
  onFarmHover?: (name: string) => void;
}

/** Main colour by nominal size (inches). */
export const TILE_COLOURS: Record<number, string> = { 4: '#ffd23f', 5: '#ff9f1c', 6: '#7ee03a', 8: '#3ad7e0', 10: '#ff3b3b', 12: '#c13bff', 15: '#ffffff', 18: '#ffffff', 24: '#ffffff', 30: '#ffffff' };
const EDIT_COLOURS: Record<string, string> = { ditch: '#3aa0ff', dam: '#b5651d', culvert: '#ffd23f', drain: '#ff3b3b', well: '#3aa0ff' };

/** Map workspace: satellite imagery with the elevation analysis drawn on top, plus drawing tools. */
export function MapView(p: MapViewProps) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const base = useRef<L.TileLayer | null>(null);
  const overlay = useRef<L.GridLayer | null>(null);
  const vectors = useRef<L.LayerGroup | null>(null);
  const stakeLayer = useRef<L.LayerGroup | null>(null);
  const farmLayer = useRef<L.LayerGroup | null>(null);
  const [hover, setHover] = useState('');
  const [pins, setPins] = useState<{ lat: number; lon: number; z: number }[]>([]);
  const lidar = useRef<L.GridLayer | null>(null);
  const refs = useRef<Record<string, L.TileLayer>>({});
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
    else if (q.mode === 'tmain' || q.mode === 'tlat' || q.mode === 'tnot') q.onTileEdit?.(q.mode, d);
    else if (q.mode === 'ditch' || q.mode === 'dam' || q.mode === 'culvert') q.onEditLine(q.mode, d);
  };
  const LINE_MODES: DrawMode[] = ['sections', 'profile', 'pond', 'tile', 'ditch', 'dam', 'culvert', 'tmain', 'tlat', 'tnot'];
  const fmtElev = (zm: number) => `${(zm * 3.280839895).toFixed(2)} ft (${zm.toFixed(2)} m)`;
  const heightAt = (ll: L.LatLng) => {
    const q = live.current, [x, y] = toUtm(ll);
    const gx = (x - q.g.x0) / q.g.cell, gy = (q.g.yTop - y) / q.g.cell;
    if (gx >= 0 && gy >= 0 && gx < q.g.w && gy < q.g.h) { const v = q.g.z[Math.floor(gy) * q.g.w + Math.floor(gx)]; if (v === v) return v; }
    return lidarAt(ll.lat, ll.lng);
  };

  const toLL = (q: Pt): L.LatLngTuple => { const [lon, lat] = utmToLonLat(q[0], q[1], p.zone); return [lat, lon]; };
  const toUtm = (ll: L.LatLng): Pt => lonLatToUtm(ll.lng, ll.lat, live.current.zone);

  // pixel colours for the whole grid, rebuilt when the layer or data change
  const img = useMemo(() => {
    const im = renderImage({ g: p.g, layer: p.layer, shade: p.shade, mask: p.mask, zmin: p.zmin, zmax: p.zmax, cutfill: p.cutfill, cfRange: p.cfRange, depth: p.depth, slope: p.slope, basins: p.basins, dryT: p.dryT, wetHour: p.wetHour });
    // with no field drawn there is nothing of ours to show: the map-wide lidar layer covers the view
    if (!p.mask) im.data.fill(0);
    // on the map, let the imagery show outside the field
    else {
      const a = 0;
      for (let k = 0; k < p.mask.length; k++) if (!p.mask[k]) im.data[k * 4 + 3] = Math.min(im.data[k * 4 + 3], a);
    }
    return im;
  }, [p.g, p.layer, p.shade, p.mask, p.zmin, p.zmax, p.cutfill, p.cfRange, p.depth, p.slope, p.basins, p.dryT, p.wetHour]);
  // flow segments in cell units, only for well-drained channels
  const flowSegs = useMemo(() => {
    const d = p.drainage, g = p.g;
    if (!d || !p.showFlow) return [] as { i: number; j: number; d: number; w: number }[];
    const thr = Math.max(4, (p.flowArea ?? 6000) / (g.cell * g.cell));
    const out: { i: number; j: number; d: number; w: number }[] = [];
    for (let j = 0; j < g.h; j++)
      for (let i = 0; i < g.w; i++) {
        const k = j * g.w + i;
        // no lines across standing water: it pools there rather than running through
        if (d.accum[k] < thr || d.dir[k] < 0 || (p.mask && !p.mask[k]) || d.depth[k] > 0.03) continue;
        out.push({ i, j, d: d.dir[k], w: Math.min(4, 0.8 + Math.log10(d.accum[k] / thr) * 1.6) });
      }
    return out;
  }, [p.drainage, p.showFlow, p.g, p.mask, p.flowArea]);

  // create the map once
  useEffect(() => {
    const m = L.map(el.current!, { zoomControl: false, doubleClickZoom: false, preferCanvas: true, maxZoom: 21, zoomSnap: 0.25, wheelPxPerZoomLevel: 120 });
    m.attributionControl.setPrefix(false);
    L.control.zoom({ position: 'topright' }).addTo(m);
    const Locate = L.Control.extend({
      onAdd() {
        const b = L.DomUtil.create('a', 'leaflet-locate');
        b.href = '#'; b.title = 'My location'; b.setAttribute('role', 'button');
        b.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2.5"/><path d="M12 2v3M12 19v3M2 12h3M19 12h3"/></svg>';
        L.DomEvent.on(b, 'click', (e) => { L.DomEvent.stop(e); navigator.geolocation?.getCurrentPosition((p) => m.setView([p.coords.latitude, p.coords.longitude], 16)); });
        const wrap = L.DomUtil.create('div', 'leaflet-bar'); wrap.appendChild(b); return wrap;
      },
    });
    new Locate({ position: 'topright' }).addTo(m);
    L.control.scale({ imperial: true, metric: true, position: 'bottomright' }).addTo(m);
    m.createPane('lidarPane').style.zIndex = '250';
    m.createPane('refPane').style.zIndex = '420';
    m.getPane('refPane')!.style.pointerEvents = 'none';
    live.current.onMap?.(m);
    vectors.current = L.layerGroup().addTo(m);
    stakeLayer.current = L.layerGroup().addTo(m);
    farmLayer.current = L.layerGroup().addTo(m);
    map.current = m;
    // the map shrinks when the profile strip opens: keep Leaflet's size in step
    const ro = new ResizeObserver(() => m.invalidateSize({ pan: false }));
    ro.observe(el.current!);
    m.on('moveend', () => setMoves((v) => v + 1));
    let idle = 0, seq = 0;
    m.on('mousemove', (e: L.LeafletMouseEvent) => {
      const v = heightAt(e.latlng), [x, y] = toUtm(e.latlng), extra = live.current.fieldInfo(x, y);
      const where = `${e.latlng.lat.toFixed(5)}, ${e.latlng.lng.toFixed(5)}${extra ? ' · ' + extra : ''}`;
      setHover(`${v === v ? fmtElev(v) : '…'} · ${where}`);
      clearTimeout(idle);
      if (v === v) return;
      // nothing loaded under the cursor: ask the elevation services once the mouse rests
      const mine = ++seq, { lat, lng } = e.latlng;
      idle = window.setTimeout(() => pointElevation(lat, lng, false).then((r) => { if (mine === seq) setHover(`${r.z === r.z ? fmtElev(r.z) : 'no elevation here'} · ${where}`); }), 300);
    });
    m.on('mouseout', () => setHover(''));
    m.on('click', (e: L.LeafletMouseEvent) => {
      const q = live.current, pt = toUtm(e.latlng);
      // a double-click also sends two clicks on the same spot: don't add those as extra corners
      const tol = (4 * 156543.03 * Math.cos((e.latlng.lat * Math.PI) / 180)) / 2 ** m.getZoom(); // 4 screen pixels, in metres
      const same = (a?: Pt) => !!a && Math.hypot(a[0] - pt[0], a[1] - pt[1]) < tol;
      if (q.mode === 'boundary') { if (!same(q.boundary[q.boundary.length - 1])) q.onBoundary([...q.boundary, pt]); }
      else if (LINE_MODES.includes(q.mode)) setDraft((d) => (same(d[d.length - 1]) ? d : [...d, pt]));
      else if (q.mode === 'drain' || q.mode === 'well') q.onEditLine(q.mode, [pt]);
      else if (q.mode === 'tout' || q.mode === 'terase') q.onTileEdit?.(q.mode, [pt]);
      else if (q.mode === 'none') {
        const { lat, lng } = e.latlng, v = heightAt(e.latlng);
        const add = (z: number) => setPins((ps) => [...ps.slice(-9), { lat, lon: lng, z }]);
        if (v === v) add(v);
        else pointElevation(lat, lng).then((r) => { if (r.z === r.z) add(r.z); });
      }
    });
    m.on('contextmenu', () => { if (live.current.mode === 'none') setPins([]); });
    m.on('dblclick', () => {
      const q = live.current;
      if (q.mode === 'boundary') { if (q.boundary.length >= 3) q.onFinishBoundary(); return; }
      if (!LINE_MODES.includes(q.mode)) return;
      setDraft((d) => { if (d.length >= 2) finishLine(d); return []; });
    });
    return () => { ro.disconnect(); m.remove(); map.current = null; };
  }, []);

  // basemap
  useEffect(() => {
    const m = map.current!;
    base.current?.remove();
    base.current = null;
    if (p.basemap !== 'none' && p.satellite) {
      const b = BASEMAPS[p.basemap];
      base.current = L.tileLayer(b.url, { maxZoom: 21, maxNativeZoom: b.maxNative, attribution: b.attribution, crossOrigin: true }).addTo(m);
      base.current.bringToBack();
    }
  }, [p.basemap, p.satellite]);

  // reference overlays: roads and place labels from Esri, county lines from the US Census TIGERweb service
  useEffect(() => {
    const m = map.current!;
    const want: Record<string, boolean> = { roads: p.roads, labels: p.roads, counties: p.counties };
    const make: Record<string, () => L.TileLayer> = {
      roads: () => L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}', { pane: 'refPane', maxZoom: 21, maxNativeZoom: 19 }),
      labels: () => L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}', { pane: 'refPane', maxZoom: 21, maxNativeZoom: 19 }),
      counties: () => {
        const T = L.TileLayer.extend({
          getTileUrl(c: L.Coords) {
            const size = 40075016.68557849 / 2 ** c.z, x0 = -20037508.342789244 + c.x * size, y1 = 20037508.342789244 - c.y * size;
            return `https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/State_County/MapServer/export?bbox=${x0},${y1 - size},${x0 + size},${y1}&bboxSR=3857&imageSR=3857&size=256,256&format=png32&transparent=true&f=image`;
          },
        });
        return new (T as unknown as new (u: string, o: L.TileLayerOptions) => L.TileLayer)('', { pane: 'refPane', maxZoom: 21, minZoom: 4 });
      },
    };
    for (const k of Object.keys(make)) {
      if (want[k] && !refs.current[k]) refs.current[k] = make[k]().addTo(m);
      if (!want[k] && refs.current[k]) { refs.current[k].remove(); delete refs.current[k]; }
    }
  }, [p.roads, p.counties]);

  // map-wide lidar
  const styleRef = useRef(p.lidarStyle);
  styleRef.current = p.lidarStyle;
  useEffect(() => {
    const m = map.current!;
    if (p.lidarOpacity > 0 && !lidar.current) lidar.current = makeLidarLayer(() => styleRef.current).addTo(m);
    if (p.lidarOpacity <= 0 && lidar.current) { lidar.current.remove(); lidar.current = null; }
    lidar.current?.setOpacity(p.lidarOpacity);
  }, [p.lidarOpacity]);
  useEffect(() => { if (lidar.current) repaint(lidar.current, p.lidarStyle); }, [p.lidarStyle]);
  useEffect(() => {
    const m = map.current!;
    m.getContainer().classList.toggle('blend', p.blend);
  }, [p.blend]);

  // fit to a newly loaded field; with no field yet, start on the whole world
  const firstFit = useRef(true);
  useEffect(() => {
    const m = map.current!, g = p.g;
    if (firstFit.current && p.boundary.length < 3) { firstFit.current = false; m.setView([30, -30], 3); return; }
    firstFit.current = false;
    const pts = p.boundary.length >= 3 ? p.boundary : [[g.x0, g.yTop], [g.x0 + g.w * g.cell, g.yTop - g.h * g.cell]] as Pt[];
    m.fitBounds(L.latLngBounds(pts.map(toLL)), { padding: [20, 20] });
  }, [p.fitKey]);

  // analysis overlay as a tile layer: each tile maps its pixels to UTM with an affine fit
  useEffect(() => {
    const m = map.current!;
    imgRef.current = img;
    const key = [p.g, p.segs, p.segsDesign, p.sectionEdges, flowSegs, p.pondWater, p.layer];
    const prev = overlayKey.current;
    // rain playback only changes the picture: repaint the tiles in place so the map never blinks
    if (overlay.current && p.layer === 'wet' && prev && prev.length === key.length && prev.every((v, k) => v === key[k])) {
      const tiles = (overlay.current as unknown as { _tiles: Record<string, { el: HTMLCanvasElement; coords: L.Coords }> })._tiles;
      for (const t of Object.values(tiles)) paintRef.current?.(t.el, t.coords);
      return;
    }
    overlayKey.current = key;
    overlay.current?.remove();
    const g = p.g, segs = p.segs, segs2 = p.segsDesign ?? [], cfMode = p.layer === 'cutfill', edges = p.sectionEdges, pw = p.pondWater;
    const paint = (c: HTMLCanvasElement, coords: L.Coords) => {
        const data = imgRef.current.data;
        const ctx = c.getContext('2d')!;
        ctx.clearRect(0, 0, 256, 256);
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
        if (segs.length && pxPerCell > 0.35) drawSegs(segs, cfMode ? 'rgba(255,255,255,0.75)' : 'rgba(20,22,26,0.55)', 0.9);
        if (segs2.length && pxPerCell > 0.35) drawSegs(segs2, 'rgba(255,170,60,0.9)', 1.1);
        if (edges.length) drawSegs(edges, 'rgba(255,255,255,0.95)', 2.2);
        const fl = flowSegsRef.current;
        if (fl.length && pxPerCell > 0.2) {
          ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineCap = 'round';
          for (const f of fl) {
            const q1 = toPx(f.i, f.j);
            if (!inTile(q1)) continue;
            const q2 = toPx(f.i + DI[f.d], f.j + DJ[f.d]);
            ctx.lineWidth = f.w; ctx.beginPath(); ctx.moveTo(q1[0], q1[1]); ctx.lineTo(q2[0], q2[1]); ctx.stroke();
          }
        }
        return c;
    };
    paintRef.current = paint;
    const Layer = L.GridLayer.extend({
      createTile(coords: L.Coords) {
        const c = document.createElement('canvas');
        c.width = 256; c.height = 256;
        return paint(c, coords);
      },
    });
    const layer = new (Layer as unknown as new (o: L.GridLayerOptions) => L.GridLayer)({ opacity: p.opacity, maxZoom: 21, zIndex: 300 });
    layer.addTo(m);
    overlay.current = layer;
  }, [img, p.segs, p.segsDesign, p.sectionEdges, flowSegs, p.pondWater]);
  const flowSegsRef = useRef(flowSegs);
  const imgRef = useRef(img);
  const overlayKey = useRef<unknown[] | null>(null);
  const paintRef = useRef<((c: HTMLCanvasElement, coords: L.Coords) => HTMLCanvasElement) | null>(null);
  flowSegsRef.current = flowSegs;

  useEffect(() => { overlay.current?.setOpacity(p.opacity); }, [p.opacity]);
  useEffect(() => {
    const q = p.goto, m = map.current;
    if (!q || !m) return;
    // a town or county comes with its outline box: fit that, so Ames opens on Ames and not on half the state
    if (q.bbox) m.fitBounds(L.latLngBounds([q.bbox[0], q.bbox[2]], [q.bbox[1], q.bbox[3]]), { maxZoom: 17, ...(q.pad ? { paddingTopLeft: q.pad.tl, paddingBottomRight: q.pad.br } : {}) });
    else m.setView([q.lat, q.lon], q.z);
  }, [p.goto?.key]);

  // farm view: all saved fields. Clickable only while nothing is being drawn, so drawing over a saved field still works.
  useEffect(() => {
    const v = farmLayer.current!;
    v.clearLayers();
    const live_ = p.mode === 'none';
    for (const f of p.farm ?? []) {
      const poly = L.polygon(f.ring.map(([lon, lat]) => [lat, lon] as L.LatLngTuple), {
        color: f.colour, weight: f.hi ? 4 : 2, opacity: 1, fillColor: f.colour, fillOpacity: f.hi ? 0.28 : 0.1,
        interactive: live_, bubblingMouseEvents: false,
      }).addTo(v);
      poly.bindTooltip(`<b>${esc(f.name)}</b><br>${esc(f.label)}`, { permanent: true, direction: 'center', className: `farm-lbl${f.hi ? ' hi' : ''}`, interactive: false });
      if (live_) {
        poly.on('click', () => live.current.onFarmPick?.(f.name));
        poly.on('mouseover', () => live.current.onFarmHover?.(f.name));
        poly.on('mouseout', () => live.current.onFarmHover?.(''));
      }
    }
  }, [p.farm, p.mode]);

  // vectors: boundary, section lines, draft line, survey points, pond labels
  useEffect(() => {
    const v = vectors.current!;
    v.clearLayers();
    const editing = p.mode === 'boundary';
    if (p.boundary.length) {
      const ll = p.boundary.map(toLL);
      if (editing) L.polyline(ll, { color: '#ffd23f', weight: 2.5, dashArray: '6 5' }).addTo(v);
      else {
        L.polygon(ll, { color: '#ffd23f', weight: 2.5, fill: false, interactive: false }).addTo(v);
        ll.forEach((q, n) => L.marker(q, { interactive: false, icon: L.divIcon({ className: 'vnum', html: String(n + 1), iconSize: [18, 18] }) }).addTo(v));
      }
      if (editing)
        p.boundary.forEach((q, n) => {
          const mk = L.marker(toLL(q), { draggable: true, icon: L.divIcon({ className: 'vnum', html: String(n + 1), iconSize: [18, 18] }) }).addTo(v);
          mk.on('dragend', () => { const b = [...live.current.boundary]; b[n] = toUtm(mk.getLatLng()); live.current.onBoundary(b); });
          mk.on('contextmenu', () => live.current.onBoundary(live.current.boundary.filter((_, k) => k !== n)));
        });
    }
    for (const l of p.levees) L.polyline(l.pts.map(toLL), { color: '#ffffff', weight: 2, opacity: 0.95, interactive: false }).addTo(v);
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
    for (const z of p.tileNoTile ?? []) L.polygon(z.map(toLL), { color: '#ff5a4f', weight: 2, dashArray: '5 4', fillColor: '#ff5a4f', fillOpacity: 0.12, interactive: false }).addTo(v);
    for (const a of p.tileArrows ?? []) L.marker(toLL(a.pt), { interactive: false, icon: L.divIcon({ className: 'tile-arrow', iconSize: [0, 0], html: `<svg width="14" height="14" viewBox="-7 -7 14 14" style="transform:rotate(${a.hdg}deg)"><path d="M0,-5 L4.5,3.5 L0,1.5 L-4.5,3.5 Z" fill="#fff" stroke="#141817" stroke-width="1"/></svg>` }) }).addTo(v);
    p.tileOutlets.forEach((o, n) => L.marker(toLL(o), { interactive: false, icon: L.divIcon({ className: 'outlet-pin', iconSize: [0, 0], html: `<i></i><span>${p.tileOutlets.length > 1 ? `Outlet ${n + 1}` : 'Outlet'}</span>` }) }).addTo(v));
    if (p.profileLine.length >= 2) {
      L.polyline(p.profileLine.map(toLL), { color: '#ffffff', weight: 2.5, opacity: 0.95, dashArray: '7 5', interactive: false }).addTo(v);
      p.profileLine.forEach((q, n) => L.marker(toLL(q), { interactive: false, icon: L.divIcon({ className: 'pnum', html: String(n + 1), iconSize: [18, 18] }) }).addTo(v));
    }
    for (const e of p.edits) {
      if (e.pts.length === 1) L.circleMarker(toLL(e.pts[0]), { radius: 6, color: '#fff', weight: 2, fillColor: EDIT_COLOURS[e.kind], fillOpacity: 1, interactive: false }).addTo(v);
      else L.polyline(e.pts.map(toLL), { color: EDIT_COLOURS[e.kind], weight: e.kind === 'dam' ? 6 : 4, interactive: false }).addTo(v);
    }
    if (p.well) L.marker(toLL(p.well), { interactive: false, icon: L.divIcon({ className: 'pond-tag', html: 'Well', iconSize: [34, 16] }) }).addTo(v);
    for (const q of pins) L.marker([q.lat, q.lon], { interactive: false, icon: L.divIcon({ className: 'pin', html: `<span>${p.units.sys === 'us' ? `${(q.z * 3.280839895).toFixed(2)} ft` : `${q.z.toFixed(2)} m`}</span><i></i>`, iconSize: [0, 0] }) }).addTo(v);
    if (draft.length) {
      L.polyline(draft.map(toLL), { color: '#ffffff', weight: 2.5, dashArray: '6 5' }).addTo(v);
      draft.forEach((q, n) => L.marker(toLL(q), { interactive: false, icon: L.divIcon({ className: 'vnum', html: String(n + 1), iconSize: [18, 18] }) }).addTo(v));
    }
    for (const q of p.checkPts ?? []) L.circleMarker(toLL(q.pt), { radius: 5, color: '#ffffff', weight: 1.5, fillColor: q.color, fillOpacity: 1 }).bindTooltip(q.label, { direction: 'top' }).addTo(v);
    for (const q of p.surveyPts) L.circleMarker(toLL(q), { radius: 3, color: '#14161a', weight: 1, fillColor: '#ffcf33', fillOpacity: 1, interactive: false }).addTo(v);
    for (const a of p.fallArrows ?? [])
      L.marker(toLL(a.pt), { interactive: false, icon: L.divIcon({ className: 'fall-arrow', iconSize: [0, 0], html: `<svg width="44" height="44" viewBox="-22 -22 44 44" style="transform:rotate(${a.hdg}deg)"><path d="M0,-19 L9,-5 L3,-5 L3,17 L-3,17 L-3,-5 L-9,-5 Z" fill="#fff" stroke="#141817" stroke-width="2" stroke-linejoin="round"/></svg><span>${a.label}</span>` }) }).addTo(v);
    for (const o of p.outlets ?? []) L.marker(toLL(o.pt), { interactive: false, icon: L.divIcon({ className: 'outlet-tag', html: `<i></i>${o.label}`, iconSize: [0, 0] }) }).addTo(v);
    if (p.showFlow && p.flowAnim)
      p.ponds.forEach((pd, n) => {
        const x = p.g.x0 + (pd.ci + 0.5) * p.g.cell, y = p.g.yTop - (pd.cj + 0.5) * p.g.cell;
        L.marker(toLL([x, y]), { interactive: false, icon: L.divIcon({ className: 'pond-tag', html: `P${n + 1}`, iconSize: [26, 16] }) }).addTo(v);
      });
  }, [p.boundary, p.sectionLines, draft, p.mode, p.surveyPts, p.checkPts, p.zone, p.ponds, p.showFlow, p.g, p.levees, p.profileLine, p.pondLine, p.pondRing, p.tileMain, p.tileRuns, p.tileOutlets, p.edits, p.well, pins, p.units, p.outlets, p.flowAnim, p.fallArrows, p.tileArrows, p.tileNoTile]);

  // "Flow": specks of water running down the flow directions, gathering in channels and stopping in low spots
  useEffect(() => {
    const m = map.current, d = p.drainage, mask = p.mask, g = p.g;
    if (!m || !p.flowAnim || !d || !mask) return;
    const host = m.getContainer();
    const cv = document.createElement('canvas');
    cv.className = 'flow-anim';
    host.appendChild(cv);
    const ctx = cv.getContext('2d')!;
    const seeds: number[] = [];
    for (let k = 0; k < mask.length; k++) if (mask[k]) seeds.push(k);
    if (!seeds.length) { cv.remove(); return; }
    const N = Math.round(Math.min(5000, Math.max(900, seeds.length / 40)));
    const fi = new Float32Array(N), fj = new Float32Array(N), age = new Uint16Array(N), life = new Uint16Array(N);
    const spawn = (n: number) => { const k = seeds[(Math.random() * seeds.length) | 0]; fi[n] = (k % g.w) + Math.random() - 0.5; fj[n] = Math.floor(k / g.w) + Math.random() - 0.5; age[n] = 0; life[n] = 80 + ((Math.random() * 160) | 0); };
    for (let n = 0; n < N; n++) { spawn(n); age[n] = (Math.random() * life[n]) | 0; }
    // grid cell -> screen pixel, as an affine map from three corners (fine over one field)
    let A = [0, 0, 0, 0, 0, 0], dpr = 1;
    const setup = () => {
      dpr = window.devicePixelRatio || 1;
      const sz = m.getSize();
      cv.width = sz.x * dpr; cv.height = sz.y * dpr; cv.style.width = `${sz.x}px`; cv.style.height = `${sz.y}px`;
      const px = (i: number, j: number) => m.latLngToContainerPoint(toLL([g.x0 + (i + 0.5) * g.cell, g.yTop - (j + 0.5) * g.cell]));
      const o = px(0, 0), a = px(g.w, 0), b = px(0, g.h);
      A = [o.x, (a.x - o.x) / g.w, (b.x - o.x) / g.h, o.y, (a.y - o.y) / g.w, (b.y - o.y) / g.h];
      ctx.clearRect(0, 0, cv.width, cv.height);
    };
    setup();
    let hidden = false;
    const onZs = () => { hidden = true; cv.style.opacity = '0'; };
    const onMe = () => { setup(); hidden = false; cv.style.opacity = '1'; };
    m.on('zoomstart movestart', onZs); m.on('moveend zoomend resize', onMe);
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      if (hidden) return;
      ctx.globalCompositeOperation = 'destination-out';
      ctx.fillStyle = 'rgba(0,0,0,0.13)';
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.globalCompositeOperation = 'source-over';
      ctx.strokeStyle = 'rgba(235,248,255,0.85)';
      ctx.lineWidth = 1.4 * dpr; ctx.lineCap = 'round';
      ctx.beginPath();
      for (let n = 0; n < N; n++) {
        const i = Math.round(fi[n]), j = Math.round(fj[n]), k = j * g.w + i;
        if (++age[n] > life[n] || i < 0 || j < 0 || i >= g.w || j >= g.h || !mask[k]) { spawn(n); continue; }
        const dd = d.dir[k];
        if (dd < 0 || d.depth[k] > 0.03) { if (Math.random() < 0.05) spawn(n); continue; } // standing water: the speck stays
        const ti = i + DI[dd], tj = j + DJ[dd];
        const sp = 0.18 + 0.35 * Math.min(1, Math.log10(d.accum[k] + 1) / 3);
        const vx = ti - fi[n], vy = tj - fj[n], L0 = Math.hypot(vx, vy) || 1;
        const x0 = fi[n], y0 = fj[n];
        fi[n] += (vx / L0) * sp; fj[n] += (vy / L0) * sp;
        ctx.moveTo((A[0] + A[1] * x0 + A[2] * y0) * dpr, (A[3] + A[4] * x0 + A[5] * y0) * dpr);
        ctx.lineTo((A[0] + A[1] * fi[n] + A[2] * fj[n]) * dpr, (A[3] + A[4] * fi[n] + A[5] * fj[n]) * dpr);
      }
      ctx.stroke();
    };
    raf = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(raf); m.off('zoomstart movestart', onZs); m.off('moveend zoomend resize', onMe); cv.remove(); };
  }, [p.flowAnim, p.drainage, p.mask, p.g, p.zone]);

  // where the pointer is on the profile chart, shown on the map
  const hoverDot = useRef<L.CircleMarker | null>(null);
  useEffect(() => {
    const m = map.current; if (!m) return;
    if (!p.profileHover) { hoverDot.current?.remove(); hoverDot.current = null; return; }
    const ll = toLL(p.profileHover);
    if (!hoverDot.current) hoverDot.current = L.circleMarker(ll, { radius: 6, color: '#141817', weight: 2, fillColor: '#ffffff', fillOpacity: 1, interactive: false }).addTo(m);
    else hoverDot.current.setLatLng(ll);
  }, [p.profileHover, p.zone]);

  // stake-out: where the phone is, with its accuracy circle; the map follows
  const gpsDot = useRef<{ dot: L.CircleMarker; ring: L.Circle } | null>(null);
  useEffect(() => {
    const m = map.current; if (!m) return;
    if (!p.gps) { gpsDot.current?.dot.remove(); gpsDot.current?.ring.remove(); gpsDot.current = null; return; }
    const ll = L.latLng(p.gps.lat, p.gps.lon);
    if (!gpsDot.current) {
      gpsDot.current = {
        ring: L.circle(ll, { radius: p.gps.acc, color: '#3b82f6', weight: 1, fillOpacity: 0.12, interactive: false }).addTo(m),
        dot: L.circleMarker(ll, { radius: 8, color: '#ffffff', weight: 3, fillColor: '#2563eb', fillOpacity: 1, interactive: false }).addTo(m),
      };
      m.setView(ll, Math.max(m.getZoom(), 18));
    } else {
      gpsDot.current.dot.setLatLng(ll); gpsDot.current.ring.setLatLng(ll).setRadius(p.gps.acc);
      if (!m.getBounds().pad(-0.25).contains(ll)) m.panTo(ll);
    }
  }, [p.gps]);

  // stake labels, only when there is room to read them
  useEffect(() => {
    const s = stakeLayer.current!, m = map.current!;
    s.clearLayers();
    if (!p.showStakes || !p.stakes.length) return;
    const c = m.getCenter();
    const mPerPx = (40075016.686 * Math.cos((c.lat * Math.PI) / 180)) / 2 ** (m.getZoom() + 8);
    if (p.stakeSpacing / mPerPx < 54) return; // labels are 46 px wide: hide them until they stop touching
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

  // "Add points" on a profile carries on from its last point
  useEffect(() => { setDraft(p.mode === 'profile' && p.profileAppend && p.profileLine.length >= 2 ? [p.profileLine[p.profileLine.length - 1]] : []); }, [p.mode]);
  useEffect(() => { el.current?.classList.toggle('drawing', p.mode !== 'none'); }, [p.mode]);

  return (
    <div className="mapview">
      <div ref={el} className="mapview-map" aria-label="Field map. Draw tools add points where you click." />
      <div className="readout">{hover || (pins.length ? `Pinned: ${fmtElev(pins[pins.length - 1].z)} · ${pins[pins.length - 1].lat.toFixed(5)}, ${pins[pins.length - 1].lon.toFixed(5)}` : 'Move over the map to read the ground height')}</div>
      {p.mode === 'boundary' && (
        <div className="draw-hint">
          <span>{p.boundary.length < 3 ? `Tap the field corners (${p.boundary.length + 1} of 3+) · double-click the last one` : `${p.boundary.length} corners · double-click or Done to calculate`}</span>
          <button disabled={!p.boundary.length} onClick={() => p.onBoundary(p.boundary.slice(0, -1))}>Undo</button>
          <button onClick={p.onCancelBoundary}>Cancel</button>
          <button className="primary" disabled={p.boundary.length < 3} onClick={p.onFinishBoundary}>Done</button>
        </div>
      )}
      {p.tileEditing && (
        <div className="tile-bar">
          <div className="tools">{TILE_TOOLS.map(([m, label]) => <button key={m} className={p.mode === m ? 'on' : ''} aria-pressed={p.mode === m} onClick={() => { setDraft([]); p.onTileTool?.(p.mode === m ? 'none' : m); }}>{label}</button>)}</div>
          <div className="row">
            <span>{TILE_TOOLS.find((t) => t[0] === p.mode)?.[2] ?? 'Tap a pipe tool, then the map. The layout updates as you go.'}{draft.length ? ` · ${draft.length} point${draft.length > 1 ? 's' : ''}` : ''}</span>
            <button aria-label="Undo" title="Undo" disabled={!draft.length && !p.tileUndoable} onClick={() => (draft.length ? setDraft((d) => d.slice(0, -1)) : p.onTileUndo?.())}>↶</button>
            <button className="primary" onClick={() => { if (draft.length >= 2) finishLine(draft); setDraft([]); p.onTileDone?.(); }}>Done</button>
          </div>
        </div>
      )}
      {!p.tileEditing && (LINE_MODES.includes(p.mode) || p.mode === 'drain' || p.mode === 'well') && (
        <div className="draw-hint">
          <span>{p.mode === 'drain' ? 'Tap where water leaves the field (a drain or inlet)' : p.mode === 'well' ? 'Tap where the well is' : draft.length === 0 ? `Tap the map to place point 1${p.mode === 'pond' ? (p.pondRing ? ' of the reservoir' : ' of the dam') : p.mode === 'tile' ? ' of the main (top end first)' : p.mode === 'ditch' ? ' of the ditch' : p.mode === 'dam' ? ' of the dam' : p.mode === 'culvert' ? ' of the culvert' : p.mode === 'sections' ? ' of the split line (draw it right across the field)' : ''}` : `${draft.length} point${draft.length > 1 ? 's' : ''} · double-click or Done to finish`}</span>
          <button disabled={!draft.length} onClick={() => setDraft((d) => d.slice(0, -1))}>Undo</button>
          <button onClick={() => setDraft([])}>Clear</button>
          <button className="primary" disabled={draft.length < 2 && LINE_MODES.includes(p.mode)} onClick={() => { if (draft.length >= 2) finishLine(draft); setDraft([]); }}>Done</button>
        </div>
      )}
    </div>
  );
}

/** Ask the Map for a lat/lon or place name. Lat,lon is parsed locally; names go to OpenStreetMap Nominatim. */
export async function geocode(q: string): Promise<Place | null> {
  const m = /^\s*(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)\s*$/.exec(q);
  if (m) return Math.abs(+m[1]) <= 90 && Math.abs(+m[2]) <= 180 ? { name: q, lat: +m[1], lon: +m[2], zoom: 16 } : null;
  const j = await suggest(q);
  return j[0] ?? null;
}

export interface Place { name: string; lat: number; lon: number; zoom: number; bbox?: [number, number, number, number] }

/** OpenStreetMap's Nominatim allows at most one request a second per app: queue calls so TerraGrade never sends them faster. */
const NOMINATIM_GAP_MS = 1100;
let nominatimNext = 0;
async function nominatimSlot(): Promise<void> {
  const now = Date.now(), at = Math.max(now, nominatimNext);
  nominatimNext = at + NOMINATIM_GAP_MS;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

/** Place suggestions for the Go to box (OpenStreetMap Nominatim). */
export async function suggest(q: string): Promise<Place[]> {
  q = q.trim().slice(0, 200);
  if (!q) return [];
  await nominatimSlot();
  const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=5&q=${encodeURIComponent(q)}`);
  if (!r.ok) throw new Error(`search HTTP ${r.status}`);
  const j: unknown = await r.json();
  if (!Array.isArray(j)) return [];
  // the reply is outside data: keep only well-formed places, as plain text and finite numbers
  return (j as { lat?: unknown; lon?: unknown; display_name?: unknown; class?: unknown; type?: unknown; boundingbox?: unknown }[]).flatMap((p) => {
    const lat = Number(p?.lat), lon = Number(p?.lon);
    if (!(Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180)) return [];
    const bb = Array.isArray(p.boundingbox) ? p.boundingbox.map(Number) : undefined;
    return [{
      name: String(p.display_name ?? `${lat}, ${lon}`).slice(0, 300), lat, lon,
      zoom: p.type === 'country' ? 5 : p.type === 'state' ? 7 : p.class === 'place' || p.type === 'administrative' ? 12 : 15,
      bbox: bb && bb.length === 4 && bb.every(Number.isFinite) ? (bb as [number, number, number, number]) : undefined,
    }];
  });
}

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

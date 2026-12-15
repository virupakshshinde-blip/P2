import { useEffect, useMemo, useRef, useState } from 'react';
import { Grid, Pt, decodeSample, polygonMask, polygonArea, sample, stats } from './core/grid';
import { slopeSummary, compassName } from './core/plane';
import { contours, contourLevels, Segment } from './core/contours';
import { analyseDrainage } from './core/drainage';
import { volumeBand, Band, QL_RMSE } from './core/uncertainty';
import { parseSurveyCsv, idwGrid, compareToGrid, templateFor, convexHull } from './core/survey';
import { ageWarning, LidarInfo } from './core/lidarDate';
import { loadElevation, SOURCE_LABEL } from './core/sources';
import { lonLatToUtm, utmToLonLat, utmZoneFor, utmEpsg } from './core/utm';
import { gridCsv, boundaryGeoJson, Summary } from './core/export';
import { zoneIds, designZones, cutFillFromSurface } from './core/zones';
import { sectionIds } from './core/sections';
import { stakeGrid, stakesCsv } from './core/stakes';
import { haulEstimate, haulCost } from './core/haul';
import { fetchSoil, textureClass, suggestedRatio, Texture, TEXTURE_CLASSES } from './core/soil';
import { asciiGrid, landXml, laserSheet } from './core/machine';
import { units as makeUnits, UnitSystem } from './core/units';
import { listProjects, saveProject, deleteProject, ringsFromFile, SavedProject, LonLat } from './core/project';
import { cutSheetPdf } from './core/report';
import { contourLevees, leveesGeoJson, leveesKml } from './core/levees';
import { profile, profileStats, ProfilePoint } from './core/profile';
import { valleyDam, ringPit } from './core/pond';
import { tileLayout, tileCost, tileGeoJson, EXAMPLE_PRICE_PER_FT, PIPE_SIZES_IN } from './core/tile';
import { SAMPLE_DEM } from './data/sampleDem';
import { Icon, IconName } from './ui/icons';
import { MapView, DrawMode, Basemap, geocode } from './ui/MapView';
import { View3D } from './ui/View3D';
import { hillshade, Layer, renderImage } from './ui/render';
import { fieldSnapshot } from './ui/snapshot';

interface Dataset {
  name: string;
  g: Grid;
  epsg: number;
  zone: number;
  source: 'sample' | '3dep' | 'hrdem' | 'global' | 'survey';
  lidar: LidarInfo | null;
  key: string;
}

let dsCounter = 0;
function sampleDataset(): { ds: Dataset; boundary: Pt[] } {
  return {
    ds: { name: SAMPLE_DEM.name, g: decodeSample(SAMPLE_DEM), epsg: SAMPLE_DEM.epsg, zone: SAMPLE_DEM.utmZone, source: 'sample', lidar: SAMPLE_DEM.lidar, key: `sample-${dsCounter++}` },
    boundary: SAMPLE_DEM.boundary,
  };
}

/** Round UTM to the millimetre so a saved field reopens with exactly the same cells. */
const mm = (p: Pt): Pt => [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000];
const fmt = (v: number) => Math.round(v).toLocaleString('en-US');

// In the hosted demo (a claude.ai artifact) files go through the viewer's `downloads` capability;
// everywhere else a normal browser download is used.
type ClaudeHost = { use: (n: string) => Promise<{ save: (r: { filename: string; data: Blob | string }) => Promise<unknown> } | null> };
async function download(name: string, data: Blob | string, type = 'text/plain'): Promise<string | null> {
  const host = (window as unknown as { claude?: ClaudeHost }).claude;
  if (host?.use) {
    const dl = await host.use('downloads').catch(() => null);
    if (!dl) return 'Downloads are not available in this view. Use Copy GeoJSON, or run the app locally.';
    try {
      await dl.save({ filename: name.replace(/\.geojson$/, '.json'), data });
      return null;
    } catch (e) {
      const code = (e as { code?: string }).code;
      return code === 'declined' ? null : `Download failed (${code ?? 'unknown'}).`;
    }
  }
  const blob = typeof data === 'string' ? new Blob([data], { type }) : data;
  const url = URL.createObjectURL(blob);
  const el = document.createElement('a');
  el.href = url; el.download = name;
  document.body.appendChild(el); el.click(); el.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  return null;
}

/** Edges between cells of different sections, as segments in cell-centre units. */
function zoneEdges(zone: Int8Array, w: number, h: number): Segment[] {
  const out: Segment[] = [];
  for (let j = 0; j < h; j++)
    for (let i = 0; i < w; i++) {
      const k = j * w + i, z = zone[k];
      if (z < 0) continue;
      if (i + 1 < w && zone[k + 1] >= 0 && zone[k + 1] !== z) out.push({ level: 0, a: [i + 0.5, j - 0.5], b: [i + 0.5, j + 0.5] });
      if (j + 1 < h && zone[k + w] >= 0 && zone[k + w] !== z) out.push({ level: 0, a: [i - 0.5, j + 0.5], b: [i + 0.5, j + 0.5] });
    }
  return out;
}

function zoneCentres(zone: Int8Array, n: number, w: number) {
  const si = new Float64Array(n), sj = new Float64Array(n), c = new Float64Array(n);
  for (let k = 0; k < zone.length; k++) { const z = zone[k]; if (z < 0) continue; si[z] += k % w; sj[z] += Math.floor(k / w); c[z]++; }
  return Array.from({ length: n }, (_, z) => ({ i: si[z] / Math.max(1, c[z]), j: sj[z] / Math.max(1, c[z]), n: z + 1 }));
}

export default function App() {
  const init = useMemo(sampleDataset, []);
  const [ds, setDs] = useState<Dataset>(init.ds);
  const [boundary, setBoundary] = useState<Pt[]>(init.boundary);
  const [sectionLines, setSectionLines] = useState<Pt[][]>([]);
  const [strips, setStrips] = useState(1);
  const [stripAxis, setStripAxis] = useState<'ns' | 'ew'>('ns');
  const [mode, setMode] = useState<DrawMode>('none');
  const [tab, setTab] = useState<'map' | '3d'>('map');
  const [basemap, setBasemap] = useState<Basemap>('esri');
  const [opacity, setOpacity] = useState(0.85);
  const [layer, setLayer] = useState<Layer>('cutfill');
  const [interval, setIntervalM] = useState(0.1);
  const [showFlow, setShowFlow] = useState(false);
  const [unitSys, setUnitSys] = useState<UnitSystem>('us');
  const U = useMemo(() => makeUnits(unitSys), [unitSys]);
  const [ratio, setRatio] = useState(1.2);
  const [balance, setBalance] = useState<'section' | 'field'>('section');
  const [slopeMode, setSlopeMode] = useState<'best' | 'fixed'>('best');
  const [fixE, setFixE] = useState(0);
  const [fixN, setFixN] = useState(-0.1);
  const [rmse, setRmse] = useState(QL_RMSE[init.ds.lidar?.quality ?? 'Unknown'] ?? 0.1);
  const [corrLen, setCorrLen] = useState(30);
  const [band, setBand] = useState<Band | null>(null);
  const [bandBusy, setBandBusy] = useState(false);
  const [stakeSpacing, setStakeSpacing] = useState(100 * 0.3048); // metres
  const [showStakes, setShowStakes] = useState(true);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string>('');
  const [survey, setSurvey] = useState<Pt[]>([]);
  const [surveyCmp, setSurveyCmp] = useState<ReturnType<typeof compareToGrid>>(null);
  const [surveyFt, setSurveyFt] = useState(false);
  const [soil, setSoil] = useState<Texture | null>(null);
  const [soilClass, setSoilClass] = useState<string>('');
  const [soilBusy, setSoilBusy] = useState(false);
  const [currency, setCurrency] = useState('$');
  const [perM3, setPerM3] = useState(2.5);
  const [per100m, setPer100m] = useState(0.6);
  const [m3PerHour, setM3PerHour] = useState(120);
  const [tinStep, setTinStep] = useState(5);
  const [query, setQuery] = useState('');
  const [goto, setGoto] = useState<{ lat: number; lon: number; z: number; key: number } | null>(null);
  const [projects, setProjects] = useState<SavedProject[]>(() => { try { return listProjects(); } catch { return []; } });
  const [projectName, setProjectName] = useState('');
  const [panel, setPanel] = useState<string>('design');
  const [leveeOn, setLeveeOn] = useState(false);
  const [leveeSrc, setLeveeSrc] = useState<'design' | 'existing'>('existing');
  const [leveeDrop, setLeveeDrop] = useState(0.2 * 0.3048);
  const [profileLine, setProfileLine] = useState<Pt[]>([]);
  const [pondType, setPondType] = useState<'valley' | 'ring'>('valley');
  const [pondLine, setPondLine] = useState<Pt[]>([]);
  const [damHeight, setDamHeight] = useState(3 * 0.3048 * 2); // m above the lowest ground on the dam line
  const [pitDig, setPitDig] = useState(1.5);
  const [damTop, setDamTop] = useState(10 * 0.3048);
  const [damSlope, setDamSlope] = useState(3);
  const [freeboard, setFreeboard] = useState(1 * 0.3048);
  const [tileMain, setTileMain] = useState<Pt[]>([]);
  const [tileSpacing, setTileSpacing] = useState(60 * 0.3048);
  const [tileDepth, setTileDepth] = useState(3 * 0.3048);
  const [tileGrade, setTileGrade] = useState(0.1); // %
  const [tileDc, setTileDc] = useState(9.5); // mm/day (3/8 in/day)
  const [tileLat, setTileLat] = useState(4); // inches
  const [tileInstall, setTileInstall] = useState(0.9); // per ft
  const [tilePrices, setTilePrices] = useState<Record<number, number>>({ ...EXAMPLE_PRICE_PER_FT });
  const { g } = ds;

  // soil belongs to a field: forget it when a different field is loaded
  useEffect(() => { setSoil(null); setSoilClass(''); setProfileLine([]); setPondLine([]); setTileMain([]); }, [ds]);

  const shade = useMemo(() => hillshade(g), [g]);
  const closed = boundary.length >= 3 && mode !== 'boundary';
  const mask = useMemo(() => (closed ? polygonMask(g, boundary) : null), [g, boundary, closed]);
  const maskCount = useMemo(() => (mask ? mask.reduce((s, v) => s + v, 0) : 0), [mask]);
  const zs = useMemo(() => stats(g.z, mask && maskCount ? mask : undefined), [g, mask, maskCount]);
  const toLonLat = (p: Pt) => utmToLonLat(p[0], p[1], ds.zone) as Pt;

  const zoneInfo = useMemo(() => {
    if (!mask || maskCount < 10) return null;
    if (sectionLines.length) return { ...sectionIds(g, mask, sectionLines), balance };
    return { zone: zoneIds(g, mask, strips, stripAxis), n: strips, balance };
  }, [g, mask, maskCount, sectionLines, strips, stripAxis, balance]);

  const designRes = useMemo(() => {
    if (!mask || !zoneInfo) return { d: null, err: '' };
    try {
      return { d: designZones(g, mask, zoneInfo.zone, zoneInfo.n, ratio, slopeMode === 'fixed' ? { sx: fixE / 100, sy: fixN / 100 } : null, 40, balance), err: '' };
    } catch (e) { return { d: null, err: (e as Error).message }; }
  }, [g, mask, zoneInfo, ratio, slopeMode, fixE, fixN, balance]);
  const design = designRes.d;

  const cutfill = useMemo(() => (design && mask ? cutFillFromSurface(g, mask, design.surface) : null), [g, mask, design]);
  const edges = useMemo(() => (design && design.n > 1 ? zoneEdges(design.zone, g.w, g.h) : []), [design, g]);
  const centres = useMemo(() => (design && design.n > 1 ? zoneCentres(design.zone, design.n, g.w) : []), [design, g]);
  const stakeInfo = useMemo(() => (design && closed ? stakeGrid(g, boundary, design.surface, design.zone, stakeSpacing) : null), [design, closed, g, boundary, stakeSpacing]);
  const levees = useMemo(() => {
    if (!leveeOn || !mask) return [];
    const surf = leveeSrc === 'design' && design ? design.surface : g.z;
    return contourLevees(g, surf, mask, leveeDrop, 60);
  }, [leveeOn, mask, leveeSrc, design, g, leveeDrop]);
  const leveeLen = levees.reduce((s, l) => s + l.length, 0);
  const prof = useMemo(() => (profileLine.length >= 2 ? profile(g, design?.surface ?? null, profileLine, Math.max(g.cell, 1)) : null), [g, design, profileLine]);
  const profStats = prof ? profileStats(prof) : null;
  const pond = useMemo(() => {
    if (pondType === 'valley' && pondLine.length >= 2) {
      let low = Infinity;
      for (const [x, y] of pondLine) low = Math.min(low, sample(g, x, y));
      // lowest ground along the whole line, not only at its points
      for (let s = 1; s < pondLine.length; s++) for (let t = 0; t <= 50; t++) { const x = pondLine[s - 1][0] + (pondLine[s][0] - pondLine[s - 1][0]) * t / 50, y = pondLine[s - 1][1] + (pondLine[s][1] - pondLine[s - 1][1]) * t / 50; const z = sample(g, x, y); if (z < low) low = z; }
      if (!Number.isFinite(low)) return null;
      return { kind: 'valley' as const, crest: low + damHeight, r: valleyDam(g, pondLine, { crest: low + damHeight, topWidth: damTop, sideSlope: damSlope }, freeboard) };
    }
    if (pondType === 'ring' && pondLine.length >= 3) return { kind: 'ring' as const, r: ringPit(g, pondLine, pitDig, { topWidth: damTop, sideSlope: damSlope }, freeboard, ratio) };
    return null;
  }, [pondType, pondLine, g, damHeight, damTop, damSlope, freeboard, pitDig, ratio]);
  const tile = useMemo(() => {
    if (!closed || tileMain.length < 2) return null;
    return tileLayout(g, boundary, tileMain, { spacing: tileSpacing, depth: tileDepth, minGrade: tileGrade / 100, dcMmDay: tileDc, n: 0.015, lateralMm: tileLat * 25.4 });
  }, [closed, g, boundary, tileMain, tileSpacing, tileDepth, tileGrade, tileDc, tileLat]);
  const tileMoney = useMemo(() => (tile ? tileCost(tile, tilePrices, tileInstall) : null), [tile, tilePrices, tileInstall]);
  const tileTotalLen = tile ? [...tile.lengthBySize.values()].reduce((a, b) => a + b, 0) : 0;
  const pondWater = useMemo(() => {
    if (!pond) return null;
    if (pond.kind === 'valley') return pond.r.water;
    return polygonMask(g, pondLine);
  }, [pond, g, pondLine]);
  const acft = (m3: number) => (U.sys === 'us' ? `${(m3 / 1233.48).toFixed(1)} acre-ft` : `${fmt(m3)} m³`);
  const haul = useMemo(() => (design && mask ? haulEstimate(g, mask, design.surface) : null), [g, mask, design]);
  const cost = haul ? haulCost(haul, { perM3, per100m, m3PerHour }) : null;
  const soilName = soilClass || (soil ? textureClass(soil) : '');
  const cfRange = useMemo(() => (design ? Math.max(0.05, Math.min(0.6, Math.max(design.work.maxCut, design.work.maxFill) * 0.8)) : 0.3), [design]);
  const drainage = useMemo(() => analyseDrainage(g.z, g.w, g.h, g.cell, 0.03, mask ?? undefined), [g, mask]);
  const bigPonds = drainage.ponds.filter((p) => p.area >= 100);
  const pondVol = drainage.ponds.reduce((s, p) => s + p.volume, 0);

  const segs = useMemo(() => {
    if (layer === 'cutfill' && cutfill) return contours(cutfill, g.w, g.h, [0], mask ?? undefined);
    if (layer === 'elevation' || layer === 'hillshade' || layer === 'ponding') return contours(g.z, g.w, g.h, contourLevels(zs.min, zs.max, interval), mask && maskCount ? mask : undefined);
    return [];
  }, [layer, cutfill, g, mask, maskCount, zs.min, zs.max, interval]);

  // error band, recomputed (debounced) when the design inputs change
  useEffect(() => {
    setBand(null);
    if (!mask || !zoneInfo) return;
    setBandBusy(true);
    const t = setTimeout(() => {
      try {
        setBand(volumeBand(g, mask, ratio, { rmse, corrLen, runs: 24, fixedSlopes: slopeMode === 'fixed' ? { sx: fixE / 100, sy: fixN / 100 } : null, zones: zoneInfo }));
      } catch { setBand(null); }
      setBandBusy(false);
    }, 600);
    return () => { clearTimeout(t); setBandBusy(false); };
  }, [g, mask, zoneInfo, ratio, rmse, corrLen, slopeMode, fixE, fixN]);

  const warn = ds.source === 'survey' ? null
    : ds.source === 'global' ? { years: NaN, level: 'very-old' as const, message: 'Worldwide terrain, not lidar (mostly 30 m, heights good to a few metres). Fine for a first look; do not price earthwork from it. Import a survey.' }
    : ds.source === 'hrdem' ? { years: NaN, level: 'old' as const, message: 'NRCan HRDEM 1 m lidar. Flight dates vary by project and are not read here; check the CanElevation index before trusting volumes.' }
    : ageWarning(ds.lidar);
  const area = closed ? polygonArea(boundary) : 0;
  const centre: Pt | null = closed ? [boundary.reduce((s, p) => s + p[0], 0) / boundary.length, boundary.reduce((s, p) => s + p[1], 0) / boundary.length] : null;
  const centreLL = centre ? toLonLat(centre) : null;
  const lidarText = ds.source === 'survey' ? 'Survey points (no lidar)' : ds.lidar ? `${ds.lidar.project}, ${ds.lidar.quality}${ds.lidar.collectEnd ? `, flown ${ds.lidar.collectStart} to ${ds.lidar.collectEnd}` : ''}` : 'Unknown';
  const money = (v: number) => `${currency}${fmt(v)}`;
  const haulText = haul && cost ? `${U.vol(haul.cut)} ${U.volUnit} moved an average ${U.dist(haul.distance)}; about ${money(cost.total)} at ${currency}${(cost.unit * (U.sys === 'us' ? 0.764554858 : 1)).toFixed(2)}/${U.volUnit}${Number.isFinite(cost.hours) ? `, ${fmt(cost.hours)} machine hours` : ''}` : '';
  const soilText = soilName ? `${soilName}${soil && !soilClass ? ` (SoilGrids 0-30 cm: clay ${soil.clay.toFixed(0)}%, sand ${soil.sand.toFixed(0)}%, silt ${soil.silt.toFixed(0)}%)` : ''}; suggested ratio ${suggestedRatio(soilName).toFixed(2)}` : '';

  const summary: Summary | null = design ? {
    fieldName: ds.name, epsg: ds.epsg, area, ratio, planes: design.planes, maxStep: design.maxStep, work: design.work, band,
    lidar: lidarText, ponds: drainage.ponds.length, pondVolume: pondVol, soil: soilText || null, haul: haulText || null,
  } : null;

  const readout = (x: number, y: number) => {
    const z = sample(g, x, y);
    if (Number.isNaN(z)) return '';
    let s = `Ground ${U.elev(z)}`;
    if (design && mask) {
      const dz = sample({ ...g, z: design.surface }, x, y);
      if (!Number.isNaN(dz)) { const d = z - dz; s += ` · design ${U.elev(dz)} · ${d > 0 ? 'cut' : 'fill'} ${U.depth(Math.abs(d))}`; }
    }
    return s;
  };

  /** Fetch live 3DEP for a lon/lat ring and make it the current field. */
  async function loadLive(ring: LonLat[], name?: string): Promise<boolean> {
    setBusy(true);
    setMsg('Loading elevation for this field…');
    try {
      const lon = ring.reduce((s, p) => s + p[0], 0) / ring.length, lat = ring.reduce((s, p) => s + p[1], 0) / ring.length;
      const zone = utmZoneFor(lon), epsg = utmEpsg(zone, lat >= 0);
      const utm = ring.map(([x, y]) => mm(lonLatToUtm(x, y, zone)));
      const xs = utm.map((p) => p[0]), ys = utm.map((p) => p[1]);
      const m = 30;
      const x0 = Math.floor(Math.min(...xs) - m), x1 = Math.ceil(Math.max(...xs) + m), y0 = Math.floor(Math.min(...ys) - m), y1 = Math.ceil(Math.max(...ys) + m);
      const cells1 = (x1 - x0) * (y1 - y0);
      const cell = cells1 <= 400_000 ? 1 : cells1 <= 1_600_000 ? 2 : cells1 <= 3_600_000 ? 3 : 5;
      const got = await loadElevation(lon, lat, x0, y0, x1, y1, zone, epsg, cell, (s) => setMsg(`Loading ${SOURCE_LABEL[s]} for this field…`));
      const grid = got.grid, lidar = got.info;
      setDs({ name: name || `Field at ${lat.toFixed(4)}, ${lon.toFixed(4)}`, g: grid, epsg, zone, source: got.source, lidar, key: `live-${dsCounter++}` });
      setBoundary(utm);
      setRmse(QL_RMSE[lidar?.quality ?? 'Unknown'] ?? 0.15);
      setSurvey([]); setSurveyCmp(null);
      setMsg(`Loaded ${SOURCE_LABEL[got.source]}: ${grid.w}×${grid.h} cells at ${grid.cell} m in UTM zone ${zone}.${got.source === 'global' ? ' This is not lidar: heights are good to a few metres, so use it to look at the field, not to price the dirt. Import a survey for real numbers.' : ''}`);
      return true;
    } catch (e) {
      setMsg(`Could not load live elevation (${(e as Error).message}). This happens offline or inside a sandboxed page. The sample field and survey import still work.`);
      return false;
    } finally {
      setBusy(false);
    }
  }

  /** Is every corner on the elevation we already have? Then no download is needed. */
  const onCurrentGrid = (ring: Pt[]) => ring.every(([x, y]) => !Number.isNaN(sample(g, x, y)));

  function finishBoundary() {
    setMode('none');
    if (boundary.length < 3) return;
    setSectionLines([]);
    if (ds.source === 'survey' || onCurrentGrid(boundary)) return;
    loadLive(boundary.map(toLonLat) as LonLat[]);
  }

  async function useRing(ring: LonLat[], name?: string) {
    const lon = ring[0][0], lat = ring[0][1];
    const z = utmZoneFor(lon);
    const inSample = (() => {
      if (z !== SAMPLE_DEM.utmZone) return false;
      const s = sampleDataset();
      return ring.every(([x, y]) => { const [e, n] = lonLatToUtm(x, y, z); return !Number.isNaN(sample(s.ds.g, e, n)); });
    })();
    setSectionLines([]);
    if (inSample) {
      const s = sampleDataset();
      setDs({ ...s.ds, name: name || s.ds.name });
      setBoundary(ring.map(([x, y]) => mm(lonLatToUtm(x, y, SAMPLE_DEM.utmZone))));
      return true;
    }
    return loadLive(ring, name);
  }

  async function onBoundaryFile(f: File) {
    try {
      const rings = await ringsFromFile(f);
      if (!rings.length) { setMsg('No polygon found in that file.'); return; }
      const ring = rings.sort((a, b) => b.length - a.length)[0];
      await useRing(ring, f.name.replace(/\.[^.]+$/, ''));
      if (rings.length > 1) setMsg(`That file has ${rings.length} polygons; using the one with the most corners.`);
    } catch (e) { setMsg(`Could not read ${f.name} (${(e as Error).message}).`); }
  }

  async function onSearch() {
    if (!query.trim()) return;
    try {
      const r = await geocode(query);
      if (r) setGoto({ lat: r[0], lon: r[1], z: 16, key: Date.now() });
      else setMsg('No place found for that search.');
    } catch (e) { setMsg(`Search failed (${(e as Error).message}). Type lat, lon instead.`); }
  }

  function onGps() {
    if (!navigator.geolocation) { setMsg('This browser has no location service.'); return; }
    navigator.geolocation.getCurrentPosition(
      (p) => setGoto({ lat: p.coords.latitude, lon: p.coords.longitude, z: 17, key: Date.now() }),
      (e) => setMsg(`Location not available (${e.message}).`), { enableHighAccuracy: true, timeout: 10000 });
  }

  function currentProject(name: string): SavedProject {
    return {
      name, savedAt: new Date().toISOString(), source: ds.source === 'sample' ? 'sample' : 'live',
      boundary: boundary.map(toLonLat) as LonLat[], sections: sectionLines.map((l) => l.map(toLonLat) as LonLat[]),
      ratio, balance, slopeMode, fixE, fixN, units: unitSys, stakeSpacing,
    };
  }

  async function openProject(pr: SavedProject) {
    setRatio(pr.ratio); setBalance(pr.balance); setSlopeMode(pr.slopeMode); setFixE(pr.fixE); setFixN(pr.fixN); setUnitSys(pr.units); setStakeSpacing(pr.stakeSpacing);
    setProjectName(pr.name);
    const ok = await useRing(pr.boundary, pr.name);
    if (ok) {
      const z = utmZoneFor(pr.boundary[0][0]);
      setSectionLines(pr.sections.map((l) => l.map(([x, y]) => mm(lonLatToUtm(x, y, z)))));
      setMsg(`Opened ${pr.name}.`);
    }
  }

  async function onSurveyFile(f: File, useAsSurface: boolean) {
    const text = await f.text();
    const parsed = parseSurveyCsv(text, surveyFt ? 0.3048 : 1);
    if (parsed.points.length < 3) { setMsg('No x,y,z rows found in that file.'); return; }
    let zone = ds.zone;
    let pts = parsed.points;
    if (parsed.geographic) {
      zone = useAsSurface ? utmZoneFor(pts[0].x) : ds.zone;
      pts = pts.map((p) => { const [x, y] = lonLatToUtm(p.x, p.y, zone); return { x, y, z: p.z }; });
    } else if (surveyFt) {
      pts = pts.map((p) => ({ x: p.x * 0.3048, y: p.y * 0.3048, z: p.z }));
    }
    const xy = pts.map((p) => [p.x, p.y] as Pt);
    if (useAsSurface) {
      const hull = convexHull(xy);
      const spacing = Math.sqrt(polygonArea(hull) / pts.length);
      const cell = Math.max(1, Math.min(5, Math.round(spacing / 3)));
      const t = templateFor(xy, cell, 5);
      const grid = idwGrid(pts, t, Math.max(spacing * 2.5, cell * 3));
      setDs({ name: `Survey: ${f.name}`, g: grid, epsg: parsed.geographic ? utmEpsg(zone) : ds.epsg, zone, source: 'survey', lidar: null, key: `survey-${dsCounter++}` });
      setBoundary(hull);
      setSectionLines([]);
      setRmse(QL_RMSE.Survey);
      setSurvey(xy);
      setSurveyCmp(null);
      setMsg(`Built a ${cell} m surface from ${pts.length} survey points${parsed.skipped ? ` (${parsed.skipped} rows skipped)` : ''}.`);
    } else {
      setSurvey(xy);
      const cmp = compareToGrid(pts, g);
      setSurveyCmp(cmp);
      setMsg(cmp ? `Compared ${cmp.n} survey points with the lidar.` : 'None of the survey points fall on this elevation grid. Check the coordinate system (UTM metres or lat/lon).');
    }
  }

  async function loadSoil() {
    if (!centreLL) return;
    setSoilBusy(true);
    try {
      const t = await fetchSoil(centreLL[0], centreLL[1]);
      setSoil(t); setSoilClass('');
      setMsg(`SoilGrids topsoil at the field centre: ${textureClass(t)}.`);
    } catch (e) {
      setMsg(`Could not load SoilGrids (${(e as Error).message}). Pick the soil texture by hand instead.`);
    } finally { setSoilBusy(false); }
  }

  async function save(name: string, data: Blob | string, type?: string) { const e = await download(name, data, type); if (e) setMsg(e); }

  async function exportPdf() {
    if (!design || !stakeInfo || !mask || !cutfill) return;
    const img = renderImage({ g, layer: 'cutfill', shade, mask, zmin: zs.min, zmax: zs.max, cutfill, cfRange, depth: drainage.depth });
    const png = fieldSnapshot({ g, img, boundary, edges, stakes: stakeInfo.stakes, units: U, sectionLabels: centres });
    const notes: [string, string][] = [['Lidar', lidarText]];
    if (soilText) notes.push(['Soil', soilText]);
    if (haulText) notes.push(['Haul', haulText]);
    if (pond) notes.push(['Pond', pond.kind === 'valley' ? `Valley dam ${U.dist(pond.r.damLength)} long holds ${acft(pond.r.storage)} at ${U.elev(pond.r.level)}${pond.r.spillsAroundEnd ? ' (spills round the end first)' : ''}; ${U.vol(pond.r.damFill)} ${U.volUnit} of fill` : `Ring reservoir holds ${acft(pond.r.storage)}; ${U.vol(pond.r.dug)} ${U.volUnit} dug`]);
    if (leveeOn && levees.length) notes.push(['Rice levees', `${levees.length} levees at ${U.depth(leveeDrop)} drop, ${U.dist(leveeLen)} in all`]);
    if (tile && tileMoney) notes.push(['Tile drainage', `${U.dist(tileTotalLen)} of pipe (${[...tile.lengthBySize].sort((a, b) => a[0] - b[0]).map(([sz, m]) => `${sz}" ${U.dist(m)}`).join(', ')}), about ${money(tileMoney.total)}; outlet invert ${U.elev(tile.outletInvert)}, peak ${(tile.peakFlow * 35.3147).toFixed(2)} cfs`]);
    notes.push(['Ponding today', `${drainage.ponds.length} low spots deeper than 3 cm, ${U.vol(pondVol)} ${U.volUnit} of storage before they spill`]);
    const blob = await cutSheetPdf({
      fieldName: projectName || ds.name, location: centreLL ? `${centreLL[1].toFixed(5)}, ${centreLL[0].toFixed(5)}` : '', epsg: ds.epsg, units: U, ratio, balance,
      work: design.work, area, band, sections: design.planes.map((p, k) => ({ plane: p, work: design.perZone[k] })), maxStep: design.maxStep,
      stakes: stakeInfo.stakes, stakeRows: stakeInfo.rows, stakeCols: stakeInfo.cols, stakeSpacing, mapPng: png, notes,
    });
    await save('p2-cut-sheet.pdf', blob, 'application/pdf');
  }

  const sl = design && design.n === 1 ? slopeSummary(design.planes[0]) : null;
  const bandText = band ? `${U.vol(band.cutP05)}–${U.vol(band.cutP95)}` : bandBusy ? 'working…' : '—';
  const P = (id: string, title: string, body: React.ReactNode, sub?: string) => (
    <section className={`panel ${panel === id ? 'open' : ''}`}>
      <button className="panel-head" aria-expanded={panel === id} onClick={() => setPanel(panel === id ? '' : id)}>
        <span>{title}</span>{sub && <em>{sub}</em>}
      </button>
      {panel === id && <div className="panel-body">{body}</div>}
    </section>
  );

  const go = (id: string) => { setTab('map'); setPanel(id); };
  const rail: { id: string; label: string; icon: IconName; on: boolean; act: () => void; dis?: boolean }[] = [
    { id: 'field', label: 'Field', icon: 'field', on: panel === 'field' && tab === 'map', act: () => go('field') },
    { id: 'draw', label: 'Draw', icon: 'draw', on: mode === 'boundary', act: () => { go('field'); setBoundary([]); setSectionLines([]); setMode('boundary'); } },
    { id: 'design', label: 'Design', icon: 'plane', on: panel === 'design' && tab === 'map', act: () => go('design') },
    { id: 'split', label: 'Split', icon: 'split', on: mode === 'sections', dis: !closed, act: () => { go('sections'); setStrips(1); setMode(mode === 'sections' ? 'none' : 'sections'); } },
    { id: 'stakes', label: 'Stakes', icon: 'stakes', on: panel === 'stakes' && tab === 'map', act: () => { go('stakes'); setShowStakes(true); } },
    { id: 'profile', label: 'Profile', icon: 'profile', on: mode === 'profile', act: () => { setTab('map'); setProfileLine([]); setMode(mode === 'profile' ? 'none' : 'profile'); } },
    { id: 'levees', label: 'Levees', icon: 'levee', on: panel === 'levees' && tab === 'map', act: () => go('levees') },
    { id: 'pond', label: 'Pond', icon: 'pond', on: panel === 'pond' && tab === 'map', act: () => go('pond') },
    { id: 'tile', label: 'Tile', icon: 'tile', on: panel === 'tile' && tab === 'map', act: () => go('tile') },
    { id: 'rain', label: '3D rain', icon: 'rain', on: tab === '3d', act: () => setTab(tab === '3d' ? 'map' : '3d') },
    { id: 'export', label: 'Export', icon: 'export', on: panel === 'export' && tab === 'map', act: () => go('export') },
  ];
  const srcChip = ds.source === 'sample' ? 'Sample · 3DEP lidar' : ds.source === '3dep' ? '3DEP lidar' : ds.source === 'hrdem' ? 'HRDEM lidar' : ds.source === 'global' ? '30 m terrain' : 'Survey';

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden>P2</span>
          <div className="brand-text">
            <h1>{projectName || ds.name}</h1>
            <p>
              <span className={`chip ${warn?.level ?? 'ok'}`} title={warn?.message ?? ''}>{srcChip}{ds.lidar?.quality && ds.source !== 'global' ? ` · ${ds.lidar.quality}` : ''}{warn && Number.isFinite(warn.years) ? ` · ${warn.years.toFixed(1)} yr old` : ''}</span>
              <span className="muted">UTM {ds.zone} · {g.cell} m cells</span>
            </p>
          </div>
        </div>
        <div className="search">
          <Icon name="search" />
          <input aria-label="Search a place or lat, lon" placeholder="Search a place, or lat, lon" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && onSearch()} />
          <button className="icon" onClick={onGps} title="Go to my location" aria-label="Go to my location"><Icon name="gps" /></button>
        </div>
        <div className="head-tools">
          <nav className="seg" role="tablist" aria-label="View">
            <button role="tab" aria-selected={tab === 'map'} className={tab === 'map' ? 'on' : ''} onClick={() => setTab('map')}>Map</button>
            <button role="tab" aria-selected={tab === '3d'} className={tab === '3d' ? 'on' : ''} onClick={() => setTab('3d')}>3D + rain</button>
          </nav>
          <div className="seg" role="radiogroup" aria-label="Units">
            <button className={unitSys === 'us' ? 'on' : ''} onClick={() => setUnitSys('us')}>ft · yd³</button>
            <button className={unitSys === 'metric' ? 'on' : ''} onClick={() => setUnitSys('metric')}>m · m³</button>
          </div>
        </div>
      </header>

      <div className="shell">
        <nav className="rail" aria-label="Tools">
          {rail.map((r) => (
            <button key={r.id} className={r.on ? 'on' : ''} disabled={r.dis} onClick={r.act} title={r.label}>
              <Icon name={r.icon} /><span>{r.label}</span>
            </button>
          ))}
        </nav>

        <main className="stage">
          {tab === 'map' && (
            <>
              <MapView
                g={g} zone={ds.zone} layer={layer} shade={shade} mask={mask} zmin={zs.min} zmax={zs.max} cutfill={cutfill} cfRange={cfRange} depth={drainage.depth}
                segs={segs} drainage={drainage} showFlow={showFlow} boundary={boundary} sectionLines={sectionLines} sectionEdges={edges}
                stakes={stakeInfo?.stakes ?? []} stakeSpacing={stakeSpacing} showStakes={showStakes} surveyPts={survey} units={U} mode={mode}
                levees={levees} pondLine={pondLine} pondRing={pondType === 'ring'} pondWater={pondWater} onPondLine={(l) => { setPondLine(l); setMode('none'); }}
                tileMain={tileMain} tileRuns={tile?.runs ?? []} tileOutlet={tile?.outlet ?? null} onTileMain={(l) => { setTileMain(l); setMode('none'); }}
                profileLine={profileLine} onProfileLine={(l) => { setProfileLine(l); setMode('none'); }}
                onBoundary={setBoundary} onSectionLines={setSectionLines} readout={readout} fitKey={ds.key} basemap={basemap} opacity={opacity}
                ponds={bigPonds.slice(0, 8)} goto={goto}
              />
              <div className="dock">
                <div className="seg small" role="radiogroup" aria-label="Map layer">
                  {(['cutfill', 'elevation', 'ponding', 'hillshade'] as Layer[]).map((l) => (
                    <button key={l} className={layer === l ? 'on' : ''} onClick={() => setLayer(l)}>{{ cutfill: 'Cut / fill', elevation: 'Elevation', ponding: 'Ponding', hillshade: 'Relief' }[l]}</button>
                  ))}
                </div>
                <Legend layer={layer} zmin={zs.min} zmax={zs.max} cfRange={cfRange} U={U} />
                <div className="dock-row">
                  <label className="tog"><input type="checkbox" checked={showFlow} onChange={(e) => setShowFlow(e.target.checked)} /> Flow</label>
                  <label className="tog"><input type="checkbox" checked={showStakes} onChange={(e) => setShowStakes(e.target.checked)} /> Stakes</label>
                  <label>Contours <select value={interval} onChange={(e) => setIntervalM(+e.target.value)}>
                    {(U.sys === 'us' ? [0.1, 0.2, 0.5, 1] : [0.03, 0.05, 0.1, 0.2, 0.5].map((v) => v / 0.3048)).map((ft) => +(ft * 0.3048).toFixed(4)).map((v) => <option key={v} value={v}>{U.sys === 'us' ? `${(v / 0.3048).toFixed(1)} ft` : `${Math.round(v * 100)} cm`}</option>)}
                  </select></label>
                </div>
                <div className="dock-row">
                  <label>Imagery <select value={basemap} onChange={(e) => setBasemap(e.target.value as Basemap)}>
                    <option value="esri">Esri satellite</option><option value="usgs">USGS (US)</option><option value="none">None</option>
                  </select></label>
                  <label className="grow">Overlay <input type="range" min={0} max={1} step={0.05} value={opacity} onChange={(e) => setOpacity(+e.target.value)} /></label>
                </div>
              </div>
              {(mode === 'boundary' || mode === 'sections') && (
                <div className="modebar">
                  {mode === 'boundary' && <>
                    <span>Drawing field · {boundary.length} corners</span>
                    <button onClick={() => setBoundary((b) => b.slice(0, -1))} disabled={!boundary.length}>Undo</button>
                    <button onClick={() => { setMode('none'); }}>Cancel</button>
                    <button className="primary" disabled={boundary.length < 3 || busy} onClick={finishBoundary}>{busy ? 'Loading…' : 'Finish field'}</button>
                  </>}
                  {mode === 'sections' && <>
                    <span>Splitting · {sectionLines.length} lines · {design?.n ?? 1} sections</span>
                    <button disabled={!sectionLines.length} onClick={() => setSectionLines((l) => l.slice(0, -1))}>Remove last line</button>
                    <button className="primary" onClick={() => setMode('none')}>Done</button>
                  </>}
                </div>
              )}
              {prof && profStats && (
                <div className="profile">
                  <div className="row wrap">
                    <b>Profile A–B</b>
                    <span className="small muted">{U.dist(profStats.length)} long · overall grade {profStats.grade.toFixed(3)}% · steepest {profStats.steepest.toFixed(2)}% · ground {U.elev(profStats.min)} to {U.elev(profStats.max)}</span>
                    <span className="grow" />
                    <button onClick={() => save('p2-profile.csv', ['distance_m,easting_m,northing_m,ground_m,design_m,cut_fill_m', ...prof.map((q) => [q.d.toFixed(2), q.x.toFixed(2), q.y.toFixed(2), q.ground.toFixed(3), Number.isNaN(q.design) ? '' : q.design.toFixed(3), Number.isNaN(q.design) ? '' : (q.ground - q.design).toFixed(3)].join(','))].join('\n'), 'text/csv')}>CSV</button>
                    <button className="icon" aria-label="Close profile" onClick={() => setProfileLine([])}><Icon name="close" /></button>
                  </div>
                  <ProfileChart p={prof} U={U} />
                </div>
              )}
              {msg && <div className="toast" role="status">{msg}<button className="icon" aria-label="Dismiss" onClick={() => setMsg('')}><Icon name="close" /></button></div>}
            </>
          )}
          {tab === "3d" && <div className="stage-scroll"><View3D g={g} mask={mask} design={design?.surface ?? null} cutfill={cutfill} units={U} /></div>}
        </main>

        <aside className="side">
          {warn && warn.level !== 'ok' && <div className={`note ${warn.level}`}>{warn.message}</div>}
          <div className="kpis">
            <div><span>Cut</span><strong>{design ? U.vol(design.work.cut) : '—'}</strong><em>{U.volUnit}</em></div>
            <div><span>Fill</span><strong>{design ? U.vol(design.work.fill) : '—'}</strong><em>{U.volUnit}</em></div>
            <div><span>Area</span><strong>{closed ? U.area(area) : '—'}</strong><em>{U.areaUnit}</em></div>
            <div className="wide accent"><span>Cut, 90% range from lidar error</span><strong className="mid">{bandText}</strong><em>{U.volUnit} · lidar ±{U.depth(rmse)}</em></div>
            <div className="wide">
              {design && design.n > 1
                ? <><span>Design</span><strong className="mid">{design.n} sections</strong><em>{balance === 'section' ? 'each balanced' : 'balanced together'} · largest step {U.depth(design.maxStep)}</em></>
                : <><span>Design fall</span><strong className="mid">{sl ? `${sl.fallPct.toFixed(3)}%` : '—'}</strong><em>{sl ? `toward ${compassName(sl.fallDir)}` : 'draw a field'}</em></>}
            </div>
          </div>

          {P('field', 'Field', (
            <div className="stack-v">
              <button onClick={() => { const s = sampleDataset(); setDs(s.ds); setBoundary(s.boundary); setSectionLines([]); setRmse(0.1); setSurvey([]); setSurveyCmp(null); setMsg(''); setProjectName(''); }}>Load sample field (Arkansas, 1 m lidar)</button>
              <p className="muted small">Or use <b>Draw field</b> above the map: click the corners on the imagery and press Finish. Elevation loads by itself: USGS 3DEP 1 m lidar in the US, NRCan HRDEM 1 m lidar in Canada, and a 30 m worldwide terrain model everywhere else (a first look only).</p>
              <label className="file">Import boundary (KML, GeoJSON, zipped shapefile) <input type="file" accept=".kml,.geojson,.json,.zip" onChange={(e) => e.target.files?.[0] && onBoundaryFile(e.target.files[0])} /></label>
              <p className="muted small">UTM zone {ds.zone} (EPSG:{ds.epsg}), {g.cell} m cells, {fmt(maskCount)} cells in the field.</p>
              {ds.lidar && <p className="small">Elevation: <b>{ds.lidar.project}</b>, {ds.lidar.quality}{ds.lidar.collectEnd ? `, flown ${ds.lidar.collectStart} to ${ds.lidar.collectEnd}` : ''}.</p>}
            </div>
          ), ds.source === 'sample' ? 'sample' : ds.source === 'survey' ? 'survey' : ds.source === 'global' ? 'worldwide DEM' : 'live lidar')}

          {P('design', 'Design', (
            <div className="stack-v">
              <label>Cut/fill ratio <input type="number" step={0.05} min={0.5} max={3} value={ratio} onChange={(e) => setRatio(Math.min(3, Math.max(0.5, +e.target.value || 1)))} /></label>
              <p className="muted small">1.20 means 20% more cut than fill, to allow for soil shrinking when it is moved and packed.</p>
              <div className="row" role="radiogroup" aria-label="Slope">
                <label><input type="radio" checked={slopeMode === 'best'} onChange={() => setSlopeMode('best')} /> Best fit</label>
                <label><input type="radio" checked={slopeMode === 'fixed'} onChange={() => setSlopeMode('fixed')} /> Set grades</label>
              </div>
              {slopeMode === 'fixed' && (
                <div className="row">
                  <label>East % <input type="number" step={0.01} value={fixE} onChange={(e) => setFixE(+e.target.value)} /></label>
                  <label>North % <input type="number" step={0.01} value={fixN} onChange={(e) => setFixN(+e.target.value)} /></label>
                </div>
              )}
              {designRes.err && <p className="small warn">{designRes.err}</p>}
              {design && (
                <table className="mini">
                  <thead><tr><th>Sec</th><th>Cut</th><th>Fill</th><th>Fall</th><th>Max C / F</th></tr></thead>
                  <tbody>{design.planes.map((p, k) => { const s = slopeSummary(p); const w = design.perZone[k]; return (
                    <tr key={k}><td>{k + 1}</td><td>{U.vol(w.cut)}</td><td>{U.vol(w.fill)}</td><td>{s.fallPct.toFixed(3)}% {compassName(s.fallDir)}</td><td>{U.depth(w.maxCut)} / {U.depth(w.maxFill)}</td></tr>); })}</tbody>
                </table>
              )}
              <p className="muted small">Volumes in {U.volUnit}.</p>
            </div>
          ))}

          {P('sections', 'Sections', (
            <div className="stack-v">
              <p className="small">Press <b>Split into sections</b> above the map and draw lines across the field. Each section gets its own plane.</p>
              <div className="row" role="radiogroup" aria-label="Balance">
                <label><input type="radio" checked={balance === 'section'} onChange={() => setBalance('section')} /> Balance each section</label>
                <label><input type="radio" checked={balance === 'field'} onChange={() => setBalance('field')} /> Balance whole field</label>
              </div>
              {sectionLines.length > 0
                ? <div className="row wrap"><span className="small">{sectionLines.length} split line{sectionLines.length > 1 ? 's' : ''}, {design?.n ?? 0} sections.</span><button onClick={() => setSectionLines([])}>Clear lines</button></div>
                : (
                  <div className="row wrap">
                    <label>Or quick strips <select value={strips} onChange={(e) => setStrips(+e.target.value)}>{[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>{n}</option>)}</select></label>
                    {strips > 1 && <select aria-label="Strip direction" value={stripAxis} onChange={(e) => setStripAxis(e.target.value as 'ns' | 'ew')}><option value="ns">north to south</option><option value="ew">west to east</option></select>}
                  </div>
                )}
              {design && design.n > 1 && <p className="small">Largest step between sections: <b>{U.depth(design.maxStep)}</b>. Sections meet at a step unless you balance the whole field and pick lines along natural breaks.</p>}
            </div>
          ), design && design.n > 1 ? `${design.n} sections` : 'one plane')}

          {P('stakes', 'Cut sheet stakes', (
            <div className="stack-v">
              <label>Stake spacing <input type="number" min={U.sys === 'us' ? 25 : 5} step={U.sys === 'us' ? 25 : 5} value={Math.round(U.sys === 'us' ? stakeSpacing / 0.3048 : stakeSpacing)} onChange={(e) => setStakeSpacing(Math.max(5, U.toMetres(+e.target.value || 100)))} /> {U.distUnit}</label>
              <p className="small">{stakeInfo ? `${stakeInfo.stakes.length} stakes, rows A, B, C… from north and columns from west. Zoom in to read the values on the map.` : 'Draw a field first.'}</p>
              <div className="row wrap">
                <button className="primary" disabled={!stakeInfo} onClick={exportPdf}>Cut sheet PDF</button>
                <button disabled={!stakeInfo} onClick={() => stakeInfo && save('p2-stakes.csv', stakesCsv(stakeInfo.stakes, (x, y) => utmToLonLat(x, y, ds.zone) as [number, number], ds.epsg, U.sys === 'us' ? 'ft' : 'cm'), 'text/csv')}>Stakes CSV</button>
              </div>
            </div>
          ), stakeInfo ? `${stakeInfo.stakes.length} stakes` : '')}

          {P('levees', 'Rice levees', (
            <div className="stack-v">
              <label><input type="checkbox" checked={leveeOn} onChange={(e) => setLeveeOn(e.target.checked)} /> Lay levees on the map</label>
              <div className="row wrap">
                <label>Along <select value={leveeSrc} onChange={(e) => setLeveeSrc(e.target.value as 'design' | 'existing')}><option value="existing">existing ground (contour levees)</option><option value="design" disabled={!design}>graded surface (straight levees)</option></select></label>
                <label>Drop <select value={leveeDrop} onChange={(e) => setLeveeDrop(+e.target.value)}>
                  {(U.sys === 'us' ? [0.1, 0.15, 0.2, 0.25, 0.3].map((f) => f * 0.3048) : [0.03, 0.05, 0.07, 0.1]).map((v) => <option key={v} value={v}>{U.sys === 'us' ? `${(v / 0.3048).toFixed(2)} ft` : `${Math.round(v * 100)} cm`}</option>)}
                </select></label>
              </div>
              {leveeOn && <p className="small">{levees.length} levees, {U.dist(leveeLen)} in all ({U.sys === 'us' ? `${(leveeLen / 0.3048 / Math.max(area / 4046.8564, 1e-9)).toFixed(0)} ft per acre` : `${(leveeLen / Math.max(area / 1e4, 1e-9)).toFixed(0)} m per ha`}).</p>}
              <div className="row wrap">
                <button disabled={!levees.length} onClick={() => save('p2-levees.geojson', leveesGeoJson(levees, toLonLat, U.sys === 'us' ? 'ft' : 'm'), 'application/geo+json')}>Levees GeoJSON</button>
                <button disabled={!levees.length} onClick={() => save('p2-levees.kml', leveesKml(levees, toLonLat), 'application/vnd.google-earth.kml+xml')}>Levees KML</button>
              </div>
              <p className="muted small">Each levee follows a contour, so every paddy holds water at one level. On a graded plane they come out straight and parallel. Traced on lightly smoothed lidar; ditch banks and roads are skipped, and pieces under {U.dist(60)} are dropped.</p>
            </div>
          ), leveeOn ? `${levees.length} levees` : '')}

          {P('pond', 'Pond', (
            <div className="stack-v">
              <div className="row" role="radiogroup" aria-label="Pond type">
                <label><input type="radio" checked={pondType === 'valley'} onChange={() => { setPondType('valley'); setPondLine([]); }} /> Valley dam</label>
                <label><input type="radio" checked={pondType === 'ring'} onChange={() => { setPondType('ring'); setPondLine([]); }} /> Ring reservoir</label>
              </div>
              <div className="row wrap">
                {mode === 'pond' ? <button className="primary" onClick={() => setMode('none')}>Cancel drawing</button> : <button onClick={() => { setPondLine([]); setMode('pond'); }}>{pondType === 'valley' ? 'Draw the dam' : 'Draw the reservoir'}</button>}
                {pondLine.length > 0 && <button onClick={() => setPondLine([])}>Clear</button>}
              </div>
              <div className="row wrap">
                {pondType === 'valley'
                  ? <label>Dam height <input type="number" min={0.5} step={0.5} value={+(U.sys === 'us' ? damHeight / 0.3048 : damHeight).toFixed(1)} onChange={(e) => setDamHeight(U.toMetres(+e.target.value || 1))} /> {U.distUnit}</label>
                  : <label>Dig depth <input type="number" min={0.3} step={0.5} value={+(U.sys === 'us' ? pitDig / 0.3048 : pitDig).toFixed(1)} onChange={(e) => setPitDig(U.toMetres(+e.target.value || 1))} /> {U.distUnit}</label>}
                <label>Top width <input type="number" min={1} step={1} value={+(U.sys === 'us' ? damTop / 0.3048 : damTop).toFixed(1)} onChange={(e) => setDamTop(U.toMetres(+e.target.value || 3))} /> {U.distUnit}</label>
                <label>Side slope <input type="number" min={1} max={6} step={0.5} value={damSlope} onChange={(e) => setDamSlope(+e.target.value || 3)} /> : 1</label>
                <label>Freeboard <input type="number" min={0} step={0.5} value={+(U.sys === 'us' ? freeboard / 0.3048 : freeboard).toFixed(1)} onChange={(e) => setFreeboard(U.toMetres(+e.target.value))} /> {U.distUnit}</label>
              </div>
              {pond?.kind === 'valley' && (Number.isNaN(pond.r.level) ? <p className="small warn">No water would stand against this dam. Draw it across a draw, from bank to bank.</p> : (
                <table className="mini"><tbody>
                  <tr><th>Holds</th><td><b>{acft(pond.r.storage)}</b> over {U.area(pond.r.area)} {U.areaUnit}, up to {U.depth(pond.r.maxDepth)} deep</td></tr>
                  <tr><th>Water level</th><td>{U.elev(pond.r.level)} {pond.r.spillsAroundEnd ? <b className="warn">· spills round the end of the dam before the crest; lengthen the dam</b> : pond.r.reachesGridEdge ? <span className="warn">· the pool runs past the loaded area, so it may be bigger</span> : `· crest ${U.elev(pond.crest)} less freeboard`}</td></tr>
                  <tr><th>Dam</th><td>{U.dist(pond.r.damLength)} long, up to {U.depth(pond.r.maxHeight)} high, {U.vol(pond.r.damFill)} {U.volUnit} of fill</td></tr>
                </tbody></table>))}
              {pond?.kind === 'ring' && (
                <table className="mini"><tbody>
                  <tr><th>Holds</th><td><b>{acft(pond.r.storage)}</b> over {U.area(pond.r.area)} {U.areaUnit}</td></tr>
                  <tr><th>Floor / bank top</th><td>{U.elev(pond.r.floor)} / {U.elev(pond.r.crest)} (water to {U.elev(pond.r.level)})</td></tr>
                  <tr><th>Earthwork</th><td>{U.vol(pond.r.dug)} {U.volUnit} dug, {U.vol(pond.r.bank)} {U.volUnit} in a {U.dist(pond.r.perimeter)} bank (spoil ÷ {ratio.toFixed(2)} for packing)</td></tr>
                </tbody></table>
              )}
              <p className="muted small">{pondType === 'valley' ? 'The dam is raised into the lidar surface and the surface is flooded, so the pool stops where water would really spill: over the crest, or round the end of the dam if the bank there is lower. Put the spillway at the lower end.' : 'The inside is dug out and the spoil builds the bank, so the bank height balances with the digging.'}</p>
            </div>
          ), pond ? acft(pond.r.storage) : '')}

          {P('tile', 'Tile drainage', (
            <div className="stack-v">
              <div className="row wrap">
                {mode === 'tile' ? <button className="primary" onClick={() => setMode('none')}>Cancel drawing</button> : <button disabled={!closed} onClick={() => { setTileMain([]); setMode('tile'); }}>Draw the main</button>}
                {tileMain.length > 0 && <button onClick={() => setTileMain([])}>Clear</button>}
              </div>
              <div className="row wrap">
                <label>Lateral spacing <input type="number" min={5} step={5} value={+(U.sys === 'us' ? tileSpacing / 0.3048 : tileSpacing).toFixed(0)} onChange={(e) => setTileSpacing(U.toMetres(Math.max(5, +e.target.value || 60)))} /> {U.distUnit}</label>
                <label>Depth <input type="number" min={1} step={0.5} value={+(U.sys === 'us' ? tileDepth / 0.3048 : tileDepth).toFixed(1)} onChange={(e) => setTileDepth(U.toMetres(Math.max(0.3, +e.target.value || 3)))} /> {U.distUnit}</label>
                <label>Min grade <input type="number" min={0.05} step={0.05} value={tileGrade} onChange={(e) => setTileGrade(Math.max(0.02, +e.target.value || 0.1))} /> %</label>
                <label>Drainage coefficient <select value={tileDc} onChange={(e) => setTileDc(+e.target.value)}>
                  {[[6.4, '1/4 in/day (6 mm)'], [9.5, '3/8 in/day (10 mm)'], [12.7, '1/2 in/day (13 mm)'], [19, '3/4 in/day (19 mm)'], [25.4, '1 in/day (25 mm)']].map(([v, t]) => <option key={v} value={v}>{t}</option>)}
                </select></label>
                <label>Laterals <select value={tileLat} onChange={(e) => setTileLat(+e.target.value)}>{[3, 4, 5, 6].map((v) => <option key={v} value={v}>{v}"</option>)}</select></label>
                <label>Install {currency}<input type="number" min={0} step={0.1} value={tileInstall} onChange={(e) => setTileInstall(Math.max(0, +e.target.value))} />/ft</label>
              </div>
              {!closed && <p className="small warn">Draw or load a field first.</p>}
              {tile && tileMoney && (
                <>
                  <table className="mini"><tbody>
                    <tr><th>Pipe</th><td><b>{U.dist(tileTotalLen)}</b> · {tile.runs.filter((r) => r.kind === 'lateral').length} laterals draining {U.area(tile.drainedArea)} {U.areaUnit}</td></tr>
                    {[...tile.lengthBySize].sort((a, b) => a[0] - b[0]).map(([sz, m]) => (
                      <tr key={sz}><th>{sz}"</th><td>{U.dist(m)} · {currency}<input className="price" type="number" min={0} step={0.1} value={tilePrices[sz] ?? 0} onChange={(e) => setTilePrices({ ...tilePrices, [sz]: Math.max(0, +e.target.value) })} />/ft</td></tr>
                    ))}
                    <tr><th>Cost</th><td><b>{money(tileMoney.total)}</b> ({money(tileMoney.pipe)} pipe + {money(tileMoney.install)} install)</td></tr>
                    <tr><th>Outlet</th><td>invert {U.elev(tile.outletInvert)}, {U.depth(Math.max(0, sample(g, tile.outlet[0], tile.outlet[1]) - tile.outletInvert))} below ground · peak {U.sys === 'us' ? `${(tile.peakFlow * 35.3147).toFixed(2)} cfs` : `${(tile.peakFlow * 1000).toFixed(1)} L/s`}</td></tr>
                    <tr><th>Deepest cut</th><td>{U.depth(Math.max(...tile.runs.map((r) => r.maxCover)))}{Math.max(...tile.runs.map((r) => r.maxCover)) > tileDepth * 2 ? <span className="warn"> · deep because the ground is too flat for the minimum grade; split the field with a second main or find a lower outlet</span> : ''}</td></tr>
                  </tbody></table>
                  <div className="row wrap">
                    <button onClick={() => save('p2-tile.geojson', tileGeoJson(tile, toLonLat), 'application/geo+json')}>Tile GeoJSON</button>
                  </div>
                </>
              )}
              <p className="muted small">Draw the main from the top of the field to the outlet; laterals run square to it on both sides out to the field edge. Pipes sit at the set depth but never flatter than the minimum grade, and the main is sized for the drained area with Manning's equation (n 0.015, corrugated plastic). Prices are examples only: type in your contractor's. Laid on today's ground, so redo it after grading.</p>
              <p className="muted small">Sizes: {PIPE_SIZES_IN.join('", ')}".</p>
            </div>
          ), tile && tileMoney ? money(tileMoney.total) : '')}

          {P('soilhaul', 'Soil and haul cost', (
            <div className="stack-v">
              <button disabled={!closed || soilBusy} onClick={loadSoil}>{soilBusy ? 'Loading…' : 'Look up topsoil (SoilGrids, worldwide)'}</button>
              {soil && <p className="small">0-30 cm: clay {soil.clay.toFixed(0)}%, sand {soil.sand.toFixed(0)}%, silt {soil.silt.toFixed(0)}% ({textureClass(soil)}). 250 m map, so check on the ground.</p>}
              <label>Texture <select value={soilName} onChange={(e) => setSoilClass(e.target.value)}>
                <option value="">—</option>
                {TEXTURE_CLASSES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select></label>
              {soilName && <p className="small">Suggested cut/fill ratio for {soilName.toLowerCase()}: <b>{suggestedRatio(soilName).toFixed(2)}</b>. <button className="link" onClick={() => setRatio(suggestedRatio(soilName))}>Use it</button></p>}
              <hr />
              <div className="row wrap">
                <label>Currency <select value={currency} onChange={(e) => setCurrency(e.target.value)}>{['$', '₹', '€', '£'].map((c) => <option key={c}>{c}</option>)}</select></label>
                <label>Machine m³/hour <input type="number" min={1} value={m3PerHour} onChange={(e) => setM3PerHour(+e.target.value)} /></label>
                <label>Cost per m³ (first 100 m) <input type="number" min={0} step={0.1} value={perM3} onChange={(e) => setPerM3(+e.target.value)} /></label>
                <label>Extra per m³ per 100 m <input type="number" min={0} step={0.1} value={per100m} onChange={(e) => setPer100m(+e.target.value)} /></label>
              </div>
              {haulText && <p className="small">{haulText}.</p>}
              <p className="muted small">Rates are examples; enter your contractor's. Haul distance matches each 20 m block of cut to the nearest fill.</p>
            </div>
          ))}

          {P('drain', 'Drainage today', (
            <div className="stack-v small">
              <p>{drainage.ponds.length ? `${drainage.ponds.length} low spots deeper than 3 cm hold ${U.vol(pondVol)} ${U.volUnit} of water before they spill. ${bigPonds.length} cover 100 m² or more.` : 'No low spots deeper than 3 cm inside the boundary.'}</p>
              <ol className="ponds">{bigPonds.slice(0, 8).map((p, n) => <li key={p.id}>P{n + 1}: {U.area(p.area)} {U.areaUnit}, up to {U.depth(p.maxDepth)}, {U.vol(p.volume)} {U.volUnit}</li>)}</ol>
              <p className="muted">Turn on Flow lines to see where water runs. Lidar can't see culverts or pipes, so drains under roads show up as ponds.</p>
            </div>
          ), `${bigPonds.length} ponds`)}

          {P('survey', 'Survey points', (
            <div className="stack-v">
              <p className="muted small">CSV with x,y,z or easting,northing,elevation (UTM metres), or lat,lon,elev. A point-id column is fine.</p>
              <label><input type="checkbox" checked={surveyFt} onChange={(e) => setSurveyFt(e.target.checked)} /> Values are in US feet</label>
              <label className="file">Compare with lidar <input type="file" accept=".csv,.txt" onChange={(e) => e.target.files?.[0] && onSurveyFile(e.target.files[0], false)} /></label>
              <label className="file">Use as the surface <input type="file" accept=".csv,.txt" onChange={(e) => e.target.files?.[0] && onSurveyFile(e.target.files[0], true)} /></label>
              <button onClick={() => {
                const s = sampleDataset(); let seed = 7; const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.06;
                const rows = ['id,easting,northing,elevation'];
                let id = 1;
                for (let x = 769130; x < 769820; x += 60) for (let y = 3954600; y < 3955330; y += 60) { const z = sample(s.ds.g, x, y) - 0.04 + r(); rows.push(`${id++},${x},${y},${z.toFixed(3)}`); }
                const f = new File([rows.join('\n')], 'sample-survey.csv');
                if (ds.source === 'sample') onSurveyFile(f, false);
                else setMsg('The sample survey only fits the sample field. Load the sample field first.');
              }}>Try a sample survey</button>
              {surveyCmp && <p className="small">Lidar minus survey at {surveyCmp.n} points: bias {U.depth(surveyCmp.bias, true)}, RMSE {U.depth(surveyCmp.rmse)}. <button className="link" onClick={() => setRmse(Math.max(0.01, surveyCmp.sd))}>Use {U.depth(surveyCmp.sd)} as the error</button></p>}
            </div>
          ))}

          {P('error', 'Error band', (
            <div className="stack-v">
              <label>Vertical error (RMSE, cm) <input type="number" min={1} max={50} value={Math.round(rmse * 100)} onChange={(e) => setRmse(Math.max(0.01, +e.target.value / 100))} /></label>
              <label>Error patch size (m) <input type="number" min={5} max={200} value={corrLen} onChange={(e) => setCorrLen(+e.target.value)} /></label>
              <p className="muted small">24 runs add lidar-like error (mostly in patches, some random), refit and rebalance, and report the 5th to 95th percentile of cut. The default comes from the lidar quality level.</p>
            </div>
          ))}

          {P('export', 'Export', (
            <div className="stack-v">
              <div className="row wrap">
                <button className="primary" disabled={!stakeInfo} onClick={exportPdf}>Cut sheet PDF</button>
                <button disabled={!mask} onClick={() => mask && save('p2-cutfill.csv', gridCsv(g, mask, design?.surface ?? null, ds.epsg), 'text/csv')}>Cell CSV</button>
                <button disabled={!closed} onClick={() => save('p2-field.geojson', boundaryGeoJson(boundary, toLonLat, summary), 'application/geo+json')}>GeoJSON</button>
              </div>
              <p className="small"><b>For grading machines</b></p>
              <label>LandXML point spacing (cells) <input type="number" min={1} max={50} value={tinStep} onChange={(e) => setTinStep(Math.max(1, +e.target.value))} /></label>
              <div className="row wrap">
                <button disabled={!design} onClick={() => { if (design) { const r = landXml(g, design.surface, tinStep, ds.epsg); save('p2-design.xml', r.xml, 'application/xml'); setMsg(`LandXML: ${fmt(r.points)} points, ${fmt(r.faces)} triangles.`); } }}>Design surface (LandXML)</button>
                <button disabled={!design} onClick={() => design && save('p2-design.asc', asciiGrid(g, design.surface))}>Design grid (.asc)</button>
                <button disabled={!cutfill} onClick={() => cutfill && save('p2-cutfill.asc', asciiGrid(g, cutfill.map((v) => -v)))}>Cut/fill grid (.asc)</button>
                <button disabled={!design} onClick={() => design && save('p2-laser-setup.txt', laserSheet(design.planes, ds.epsg, projectName || ds.name))}>Laser setup sheet</button>
              </div>
              <p className="muted small">LandXML loads into Trimble, Topcon, Leica and most CAD tools (set the project to EPSG:{ds.epsg}). Grids are positive for cut. In the hosted demo you confirm each download.</p>
            </div>
          ))}

          {P('projects', 'Projects', (
            <div className="stack-v">
              <div className="row">
                <input aria-label="Project name" placeholder="Project name" value={projectName} onChange={(e) => setProjectName(e.target.value)} />
                <button className="primary" disabled={!closed || !projectName.trim()} onClick={() => { try { setProjects(saveProject(currentProject(projectName.trim()))); setMsg(`Saved ${projectName.trim()} in this browser.`); } catch { setMsg('This browser blocked saving.'); } }}>Save</button>
              </div>
              {projects.length ? (
                <ul className="projects">{projects.map((pr) => (
                  <li key={pr.name}><button className="link" onClick={() => openProject(pr)}>{pr.name}</button> <span className="muted small">{new Date(pr.savedAt).toLocaleDateString()}</span> <button className="link danger" onClick={() => setProjects(deleteProject(pr.name))}>Delete</button></li>
                ))}</ul>
              ) : <p className="muted small">Saved projects stay in this browser. Elevation reloads when you open one.</p>}
            </div>
          ), projects.length ? `${projects.length} saved` : '')}
          <p className="credits">Elevation: USGS 3DEP, NRCan HRDEM, AWS Terrain Tiles. Imagery: Esri or USGS. Soil: ISRIC SoilGrids (CC BY 4.0). Search: OpenStreetMap. Planning estimates only; check with a survey before moving dirt.</p>
        </aside>
      </div>
    </div>
  );
}

function Legend({ layer, zmin, zmax, cfRange, U }: { layer: Layer; zmin: number; zmax: number; cfRange: number; U: ReturnType<typeof makeUnits> }) {
  if (layer === 'cutfill')
    return <div className="legend">Cut <span className="ramp cf" /> Fill <span>full colour at ±{U.depth(cfRange)} · black line = no change</span></div>;
  if (layer === 'elevation')
    return <div className="legend">{U.elev(zmin)} <span className="ramp elev" /> {U.elev(zmax)} · relief {U.depth(zmax - zmin)}</div>;
  if (layer === 'ponding') return <div className="legend"><span className="sw water" /> Standing water if the field filled to its spill points (deeper = darker)</div>;
  return <div className="legend">Shaded relief, heights × 30</div>;
}

function ProfileChart({ p, U }: { p: ProfilePoint[]; U: ReturnType<typeof makeUnits> }) {
  const W = 900, H = 200, L = 56, R = 10, T = 10, B = 26;
  const v = p.filter((q) => !Number.isNaN(q.ground));
  if (v.length < 2) return null;
  let lo = Infinity, hi = -Infinity;
  for (const q of v) { lo = Math.min(lo, q.ground, Number.isNaN(q.design) ? q.ground : q.design); hi = Math.max(hi, q.ground, Number.isNaN(q.design) ? q.ground : q.design); }
  const pad = Math.max(0.05, (hi - lo) * 0.1); lo -= pad; hi += pad;
  const dMax = v[v.length - 1].d;
  const x = (d: number) => L + ((W - L - R) * d) / dMax, y = (z: number) => T + ((H - T - B) * (hi - z)) / (hi - lo);
  const gPath = v.map((q, k) => `${k ? 'L' : 'M'}${x(q.d).toFixed(1)},${y(q.ground).toFixed(1)}`).join('');
  const dv = v.filter((q) => !Number.isNaN(q.design));
  const dPath = dv.map((q, k) => `${k ? 'L' : 'M'}${x(q.d).toFixed(1)},${y(q.design).toFixed(1)}`).join('');
  const bars = dv.map((q) => { const c = q.ground > q.design; return <line key={q.d} x1={x(q.d)} x2={x(q.d)} y1={y(q.ground)} y2={y(q.design)} stroke={c ? '#b23a26' : '#2066b2'} strokeOpacity={0.35} strokeWidth={Math.max(1, (W - L - R) / dv.length)} />; });
  const ticks = [lo + pad, (lo + hi) / 2, hi - pad];
  return (
    <svg className="profile-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Elevation profile: ground and design along the line">
      {bars}
      <path d={gPath} fill="none" stroke="#e0b07a" strokeWidth={2} />
      {dPath && <path d={dPath} fill="none" stroke="#3cc6c0" strokeWidth={2} strokeDasharray="6 4" />}
      {ticks.map((t) => <g key={t}><line x1={L} x2={W - R} y1={y(t)} y2={y(t)} stroke="currentColor" opacity={0.1} /><text x={L - 6} y={y(t) + 4} fontSize={11} textAnchor="end" fill="currentColor" opacity={0.7}>{U.elev(t)}</text></g>)}
      <text x={L} y={H - 6} fontSize={11} fill="currentColor" opacity={0.7}>A</text>
      <text x={W - R} y={H - 6} fontSize={11} textAnchor="end" fill="currentColor" opacity={0.7}>B · {U.dist(dMax)}</text>
      <text x={L + 40} y={H - 6} fontSize={11} fill="currentColor" opacity={0.7}>Ground (brown) · design (dashed) · red = cut, blue = fill</text>
    </svg>
  );
}

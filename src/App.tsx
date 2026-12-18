import { useEffect, useMemo, useRef, useState } from 'react';
import { Grid, Pt, decodeSample, pointInPolygon, polygonMask, polygonArea, sample, stats } from './core/grid';
import { slopeSummary } from './core/plane';
import { contours, contourLevels, Segment } from './core/contours';
import { analyseDrainage, watersheds, applyEdits, EditKind, DI, DJ, fieldOutlets } from './core/drainage';
import { Band, QL_RMSE } from './core/uncertainty';
import { readDemFile, MAX_DEM_BYTES } from './core/demFile';
import { runPointCloud } from './ui/runPointCloud';
import { parseSurveyCsv, idwGrid, compareToGrid, templateFor, convexHull } from './core/survey';
import { ageWarning, LidarInfo } from './core/lidarDate';
import { loadElevation, SOURCE_LABEL, inConus, inUsOther } from './core/sources';
import { lonLatToUtm, utmToLonLat, utmZoneFor, utmEpsg } from './core/utm';
import { gridCsv, boundaryGeoJson, Summary } from './core/export';
import { zoneIds, designZones, designFromPlanes, cutFillFromSurface } from './core/zones';
import { encodeJob, decodeJob, jobUrl, volumeDrift, MAX_QR_CHARS, Job } from './core/jobLink';
import { qrMatrix, qrPath } from './core/qr';
import type { Plane } from './core/plane';
import { sectionIds } from './core/sections';
import { stakeGrid, stakesCsv } from './core/stakes';
import { averageFix, compass, findStake, shotsCsv, Fix, Shot } from './core/fieldMode';
import { FIX_LABEL, GnssFix, receiverGround } from './core/nmea';
import { connectReceiver, receiverSupport, ReceiverLink, Transport } from './core/receiver';
import { haulEstimate, haulCost } from './core/haul';
import { fetchSoil, textureClass, suggestedRatio, Texture, TEXTURE_CLASSES } from './core/soil';
import { asciiGrid, landXml, laserSheet } from './core/machine';
import { optimiseSurface, OptOptions } from './core/optimise';
import { designDxf } from './core/dxf';
import { designShapefiles } from './core/shp';
import { dataQuality } from './core/quality';
import { drainageReportPdf } from './ui/drainReport';
import { drainageGeoJson } from './core/drainExport';
import BandWorker from './ui/bandWorker?worker&inline';
import { units as makeUnits, UnitSystem } from './core/units';
import { listProjects, saveProject, deleteProject, ringsFromFile, SavedProject, LonLat } from './core/project';
import { OfflineField, listOfflineFields, putOfflineField, deleteOfflineField, cacheTiles, tilesForBox, boxAround, askPersistentStorage, MAX_OFFLINE_CELLS } from './core/offline';
import { cutSheetPdf } from './core/report';
import { farmRow, farmBounds, farmCsv, FieldSummary } from './core/farm';
import { FarmView, farmColour } from './ui/FarmView';
import { contourLevees, leveesGeoJson, leveesKml, simplify, paddies } from './core/levees';
import { profile, profileStats, ProfilePoint, vertexDistances, legGrades } from './core/profile';
import { valleyDam, ringPit } from './core/pond';
import { tileLayout, tileCost, tileGeoJson, EXAMPLE_PRICE_PER_FT, parallelMain, valleyMain, SOIL_SPACING_FT, spacingQuality } from './core/tile';
import { targetedNetwork, pipeDistance, dryingTimes, TileNet, TileEdits, DRAINABLE } from './core/tileNet';
import { SAMPLE_DEM } from './data/sampleDem';
import type { Map as LMap } from 'leaflet';
import { MapView, BASEMAPS, DrawMode, Basemap, geocode, suggest, Place, TILE_COLOURS, TileTool } from './ui/MapView';
import { lidarRange, lidarAt, loadLidarAlong } from './ui/lidarLayer';
import { View3D } from './ui/View3D';
import { Layer, renderImage, Rendering, RENDERINGS, renderingLayer, shadeArray, Sun, DEFAULT_SUN } from './ui/render';

type FieldTab = 'drainage' | 'cutfill' | 'levees' | 'pond' | 'tile';
import { fieldSnapshot } from './ui/snapshot';
import { ProgressPanel, useProgressCheck, STATUS_COLOR } from './ui/ProgressPanel';
import { progressPdf } from './ui/progressReport';
import { averageHeight } from './core/progress';
const NO_EDGES: never[] = [];
const NO_CHECKS: never[] = [];

interface Dataset {
  name: string;
  g: Grid;
  epsg: number;
  zone: number;
  source: 'sample' | '3dep' | 'hrdem' | 'eu' | 'global' | 'survey' | 'upload';
  lidar: LidarInfo | null;
  key: string;
}

let dsCounter = 0;
const SOURCE_NAME: Record<string, string> = { sample: 'sample lidar', '3dep': 'USGS lidar', hrdem: 'NRCan lidar', eu: 'national lidar', global: 'worldwide terrain', survey: 'a survey', upload: 'an elevation file' };
/** Survey uploads above these sizes get a message instead of freezing the tab. */
const MAX_SURVEY_BYTES = 100 * 1024 * 1024;
const MAX_SURVEY_POINTS = 2_000_000;
function sampleDataset(): { ds: Dataset; boundary: Pt[] } {
  return {
    ds: { name: SAMPLE_DEM.name, g: decodeSample(SAMPLE_DEM), epsg: SAMPLE_DEM.epsg, zone: SAMPLE_DEM.utmZone, source: 'sample', lidar: SAMPLE_DEM.lidar, key: `sample-${dsCounter++}` },
    boundary: SAMPLE_DEM.boundary,
  };
}

/** Round UTM to the millimetre so a saved field reopens with exactly the same cells. */
const mm = (p: Pt): Pt => [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000];
/** A field outline to the decimetre, to tell whether it has already been downloaded. */
/** First (best) source's reason a download failed, in plain words. */
const friendlyErr = (m: string) => m.split('; ')[0]
  .replace(/Failed to fetch|NetworkError[^;]*|Load failed/i, 'could not reach the server (offline, or blocked by this network)')
  .replace(/HTTP 5\d\d/, (x) => `the server is busy (${x})`);
const ringKey = (r: Pt[]) => r.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(';');
const fmt = (v: number) => Math.round(v).toLocaleString('en-US');
/** Contour intervals offered, in metres: tenths of a foot in US units, round centimetres in metric. */
const CONTOUR_US = [0.1, 0.2, 0.25, 0.5, 1].map((f) => +(f * 0.3048).toFixed(5));
const CONTOUR_M = [0.03, 0.05, 0.1, 0.2, 0.5];
const YD3 = 0.764554858; // m³ in a cubic yard
const nearest = (list: number[], v: number) => list.reduce((b, x) => (Math.abs(x - v) < Math.abs(b - v) ? x : b), list[0]);

/** Save a file with a normal browser download. */
async function download(name: string, data: Blob | string, type = 'text/plain'): Promise<string | null> {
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

/** GPS accuracy in sensible units: cm or hundredths of a foot when it is small. */
function accText(m: number, U: { sys: string; dist: (m: number) => string }): string {
  if (!Number.isFinite(m)) return '?';
  if (U.sys === 'us') return m < 1 ? `${(m / 0.3048).toFixed(2)} ft` : U.dist(m);
  return m < 1 ? `${Math.max(1, Math.round(m * 100))} cm` : U.dist(m);
}

export default function App() {
  const init = useMemo(sampleDataset, []);
  const [ds, setDs] = useState<Dataset>(init.ds);
  const [boundary, setBoundary] = useState<Pt[]>([]); // open on an empty map: the user finds and draws their own field
  const [sectionLines, setSectionLines] = useState<Pt[][]>([]);
  const [strips, setStrips] = useState(1);
  const [stripAxis, setStripAxis] = useState<'ns' | 'ew'>('ns');
  const [mode, setMode] = useState<DrawMode>('none');
  const [tab, setTab] = useState<'map' | '3d'>('map');
  const [barPos, setBarPos] = useState<{ x: number; y: number } | null>(() => { try { const v = JSON.parse(localStorage.getItem('tg.toolbar.pos') ?? 'null'); return v && typeof v.x === 'number' && typeof v.y === 'number' ? { x: Math.min(v.x, window.innerWidth - 60), y: Math.min(v.y, window.innerHeight - 100) } : null; } catch { return null; } });
  const [basemap, setBasemap] = useState<Basemap>('esri');
  const [opacity, setOpacity] = useState(0.85);
  const [interval, setIntervalM] = useState(0.06096);
  const [showFlow, setShowFlow] = useState(false);
  const [unitSys, setUnitSys] = useState<UnitSystem>('us');
  const U = useMemo(() => makeUnits(unitSys), [unitSys]);
  // keep the contour interval on one of the choices the new unit system offers
  useEffect(() => { setIntervalM((v) => nearest(unitSys === 'us' ? CONTOUR_US : CONTOUR_M, v)); }, [unitSys]);
  const [ratio, setRatio] = useState(1.2);
  const [designKind, setDesignKind] = useState<'plane' | 'optimised'>('plane');
  const [optMinPct, setOptMinPct] = useState(0.1); // least fall, %
  const [optMaxPct, setOptMaxPct] = useState(2); // steepest grade, %
  const [optDetail, setOptDetail] = useState<'fine' | 'normal' | 'smooth'>('normal');
  const [optOutlet, setOptOutlet] = useState<'edge' | 'lowest'>('edge');
  const [drainBusy, setDrainBusy] = useState('');
  const [balance, setBalance] = useState<'section' | 'field'>('section');
  const [slopeMode, setSlopeMode] = useState<'best' | 'fixed'>('best');
  const [fixE, setFixE] = useState(0);
  const [fixN, setFixN] = useState(-0.1);
  const setSlopeHeading = (pct: number, hdg: number) => { const h = (hdg * Math.PI) / 180; setFixE(-pct * Math.sin(h)); setFixN(-pct * Math.cos(h)); setSlopeMode('fixed'); };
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
  const [goto, setGoto] = useState<{ lat: number; lon: number; z: number; key: number; bbox?: [number, number, number, number]; pad?: { tl: [number, number]; br: [number, number] } } | null>(null);
  const [projects, setProjects] = useState<SavedProject[]>(() => { try { return listProjects(); } catch { return []; } });
  const [projectName, setProjectName] = useState('');
  const [offline, setOffline] = useState<OfflineField[]>([]);
  const [offlineBusy, setOfflineBusy] = useState('');
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    listOfflineFields().then(setOffline).catch(() => setOffline([]));
    const on = () => setOnline(navigator.onLine);
    window.addEventListener('online', on); window.addEventListener('offline', on);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', on); };
  }, []);
  const [farmOpen, setFarmOpen] = useState(false);
  const [farmHover, setFarmHover] = useState('');
  const [panel, setPanel] = useState<string>('design');
  const [leveeOn, setLeveeOn] = useState(false);
  const [leveeSrc, setLeveeSrc] = useState<'design' | 'existing'>('existing');
  const [leveeDrop, setLeveeDrop] = useState(0.25 * 0.3048);
  const [profileLine, setProfileLine] = useState<Pt[]>([]);
  const [pondType, setPondType] = useState<'valley' | 'ring'>('valley');
  const [pondLine, setPondLine] = useState<Pt[]>([]);
  const [damHeight, setDamHeight] = useState(3 * 0.3048 * 2); // m above the lowest ground on the dam line
  const [pitDig, setPitDig] = useState(1.5);
  const [damTop, setDamTop] = useState(10 * 0.3048);
  const [damSlope, setDamSlope] = useState(3);
  const [freeboard, setFreeboard] = useState(1 * 0.3048);
  const [tileMain, setTileMain] = useState<Pt[]>([]);
  const [tileSpacing, setTileSpacing] = useState(90 * 0.3048);
  const [tileDepth, setTileDepth] = useState(3 * 0.3048);
  const [tileGrade, setTileGrade] = useState(0.1); // %
  const [tileDc, setTileDc] = useState(9.5); // mm/day (3/8 in/day)
  const [tileLat, setTileLat] = useState(4); // inches
  const [tileInstall, setTileInstall] = useState(0.9); // per ft
  const [tilePrices, setTilePrices] = useState<Record<number, number>>({ ...EXAMPLE_PRICE_PER_FT });
  const [rendering, setRendering] = useState<Rendering>('elevflat');
  const [lidarOp, setLidarOp] = useState(0);
  const [sun, setSun] = useState<Sun>(DEFAULT_SUN);
  const [sunOpen, setSunOpen] = useState(false);
  const [range, setRange] = useState<[number, number] | null>(null); // colour range, metres
  const [autoFit, setAutoFit] = useState(true); // colour range follows the view until the user types a range
  const [blend, setBlend] = useState(true);
  const [satellite, setSatellite] = useState(true);
  const [lidarLayerOn, setLidarLayerOn] = useState(true);
  const [counties, setCounties] = useState(false);
  const [roads, setRoads] = useState(false);
  const [fieldTab, setFieldTab] = useState<FieldTab>('drainage');
  const [fieldOp, setFieldOp] = useState(0.7);
  const [edits, setEdits] = useState<{ kind: EditKind; pts: Pt[] }[]>([]);
  const [detail, setDetail] = useState<'coarse' | 'normal' | 'fine'>('normal');
  const [watershedOn, setWatershedOn] = useState(false);
  const [flowOn, setFlowOn] = useState(false);
  const [stakeOn, setStakeOn] = useState(false);
  const [gps, setGps] = useState<{ lat: number; lon: number; acc: number } | null>(null);
  const [gpsErr, setGpsErr] = useState('');
  const fixes = useRef<Fix[]>([]);
  const heights = useRef<{ z: number; acc: number; t: number; x: number; y: number }[]>([]);
  const [target, setTarget] = useState(''); // stake id to walk to; '' = nearest
  const [shots, setShots] = useState<Shot[]>([]);
  const [follow, setFollow] = useState(true);
  // a job opened from a shared link: its planes stay pinned until the user changes the design
  const [pinned, setPinned] = useState<{ zone: number; planes: Plane[]; armed: boolean; key?: string } | null>(null);
  const [job, setJob] = useState<Job | null>(null);
  const [share, setShare] = useState<{ url: string; qr: boolean[][] | null; name: string } | null>(null);
  const [smooth, setSmooth] = useState(true);
  useEffect(() => {
    fixes.current = []; heights.current = []; phoneFix.current = null;
    if (!stakeOn) { setGps(null); setGpsErr(''); return; }
    if (!navigator.geolocation) { setGpsErr('This browser has no GPS access.'); return; }
    try { (navigator as Navigator & { wakeLock?: { request(t: string): Promise<unknown> } }).wakeLock?.request('screen').catch(() => {}); } catch { /* optional */ }
    const id = navigator.geolocation.watchPosition(
      (p) => {
        setGpsErr('');
        const fx = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy };
        phoneFix.current = fx;
        if (rcvLiveRef.current) return; // receiver in charge; phone GPS keeps running as the fallback
        const [x, y] = lonLatToUtm(fx.lon, fx.lat, zoneRef.current);
        fixes.current = [...fixes.current.slice(-30), { x, y, acc: fx.acc, t: p.timestamp || Date.now() }];
        if (p.coords.altitude != null) heights.current = [...heights.current.slice(-30), { z: p.coords.altitude, acc: p.coords.altitudeAccuracy ?? NaN, t: p.timestamp || Date.now(), x, y }];
        setGps(fx);
      },
      (e) => setGpsErr(e.code === 1 ? 'Location is blocked. Allow location for this site in your browser settings.' : 'Waiting for a GPS fix…'),
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
    return () => navigator.geolocation.clearWatch(id);
  }, [stakeOn]);
  const zoneRef = useRef(ds.zone); zoneRef.current = ds.zone;
  // ---- external GNSS / RTK receiver (Bluetooth or USB, NMEA) ----
  const rcvLink = useRef<ReceiverLink | null>(null);
  const phoneFix = useRef<{ lat: number; lon: number; acc: number } | null>(null);
  const [rcvName, setRcvName] = useState('');
  const [rcvFix, setRcvFix] = useState<GnssFix | null>(null);
  const rcvAt = useRef(0);
  const [rcvErr, setRcvErr] = useState('');
  const [rcvBusy, setRcvBusy] = useState(false);
  const [rcvOpen, setRcvOpen] = useState(false);
  const [baud, setBaud] = useState(() => +(localStorage.getItem('tg.rtk.baud') ?? '') || 115200);
  const [antennaH, setAntennaH] = useState(() => { const v = parseFloat(localStorage.getItem('tg.rtk.antenna') ?? ''); return Number.isFinite(v) ? v : 2; });
  useEffect(() => { localStorage.setItem('tg.rtk.antenna', String(antennaH)); }, [antennaH]);
  useEffect(() => { localStorage.setItem('tg.rtk.baud', String(baud)); }, [baud]);
  /** lidar ground − receiver ground at each spot the user matched; empty = receiver heights not used for cut/fill */
  const [htMatch, setHtMatch] = useState<number[]>([]);
  const htShift = htMatch.length ? htMatch.reduce((a, b) => a + b, 0) / htMatch.length : null;
  const [now, setNow] = useState(Date.now());
  useEffect(() => { if (!rcvName) return; const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, [rcvName]);
  const rcvLive = !!rcvName && !!rcvFix && rcvFix.kind !== 'none' && now - rcvAt.current < 3000;
  const rcvLiveRef = useRef(false);
  useEffect(() => {
    if (rcvLiveRef.current !== rcvLive) {
      fixes.current = []; // don't average phone and receiver fixes together
      if (!rcvLive) setGps(phoneFix.current); // receiver went quiet: back to the phone's last fix
    }
    rcvLiveRef.current = rcvLive;
  }, [rcvLive]);
  const linkReceiver = async (t: Transport) => {
    setRcvErr(''); setRcvBusy(true);
    try {
      await rcvLink.current?.close();
      const link = await connectReceiver(t, (f) => {
        rcvAt.current = Date.now(); setNow(rcvAt.current);
        setRcvFix(f);
        if (f.kind === 'none') return;
        const [x, y] = lonLatToUtm(f.lon, f.lat, zoneRef.current);
        if (!rcvLiveRef.current) { rcvLiveRef.current = true; fixes.current = []; }
        fixes.current = [...fixes.current.slice(-30), { x, y, acc: f.acc, t: Date.now() }];
        setGps({ lat: f.lat, lon: f.lon, acc: f.acc });
        setGpsErr('');
      }, (why) => {
        rcvLink.current = null; setRcvName(''); setRcvFix(null); rcvLiveRef.current = false; fixes.current = []; setGps(phoneFix.current);
        if (why) { setRcvErr(why); setMsg(`${why} Back on phone GPS.`); }
      }, baud);
      rcvLink.current = link; setRcvName(link.name); setRcvOpen(false);
      setMsg(`${link.name} linked. Waiting for its first position…`);
    } catch (e) {
      const err = e as Error;
      if (err.name !== 'NotFoundError') setRcvErr(err.message || String(e)); // NotFoundError = user closed the picker
    } finally { setRcvBusy(false); }
  };
  const unlinkReceiver = () => { void rcvLink.current?.close(); };
  useEffect(() => { if (!stakeOn) { void rcvLink.current?.close(); setHtMatch([]); } }, [stakeOn]);
  useEffect(() => () => { void rcvLink.current?.close(); }, []);
  useEffect(() => { if (stakeOn && follow && gps) mapRef.current?.panTo([gps.lat, gps.lon], { animate: true }); }, [gps, follow, stakeOn]);
  const [leveeStyle, setLeveeStyle] = useState<'curved' | 'straight'>('curved');
  const [leveeMore, setLeveeMore] = useState(false);
  const [pondMore, setPondMore] = useState(false);
  const [well, setWell] = useState<Pt | null>(null);
  const [tilePattern, setTilePattern] = useState<'parallel' | 'herringbone' | 'targeted' | 'custom'>('targeted');
  const [tileSoil, setTileSoil] = useState('Silt loam');
  const [tileMore, setTileMore] = useState(false);
  const [tileCover, setTileCover] = useState(0.62); // 0 = only the main draws, 1 = every little draw
  const [tileEdits, setTileEdits] = useState<TileEdits>({});
  const [tileHist, setTileHist] = useState<TileEdits[]>([]);
  const [tileEditing, setTileEditing] = useState(false);
  const [rainHour, setRainHour] = useState(0);
  const [rainPlay, setRainPlay] = useState(false);
  const [rainTile, setRainTile] = useState(true);
  const [contExisting, setContExisting] = useState(true);
  const [contDesign, setContDesign] = useState(true);
  const [cfMore, setCfMore] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({ map: true, tools: true, layers: true, quality: true, offline: !navigator.onLine });
  const [collapsed, setCollapsed] = useState(false);
  const [sugg, setSugg] = useState<Place[]>([]);
  const picked = useRef(''); // the place last searched or picked: don't offer suggestions for it again
  const [legendOpen, setLegendOpen] = useState(true);
  const [help, setHelp] = useState(false);
  const [news, setNews] = useState(false);
  const mapRef = useRef<LMap | null>(null);
  const { g } = ds;

  // soil belongs to a field: forget it when a different field is loaded. A profile line is kept (moved to the new UTM zone).
  const zoneWas = useRef(ds.zone);
  useEffect(() => {
    const z0 = zoneWas.current; zoneWas.current = ds.zone;
    if (z0 !== ds.zone) setProfileLine((l) => l.map(([x, y]) => mm(lonLatToUtm(...utmToLonLat(x, y, z0), ds.zone))));
    setSoil(null); setSoilClass(''); setPondLine([]); setTileMain([]); setEdits([]); setWell(null); setRange(null);
    if (ds.source !== 'survey') { setSurvey([]); setSurveyCmp(null); } // survey dots belong to the field they were compared with
  }, [ds]);

  
  const slopeShade = useMemo(() => shadeArray(g.z, g.w, g.h, g.cell, sun), [g, sun]);
  const shade = slopeShade.shade;
  const closed = boundary.length >= 3 && mode !== 'boundary';
  const rawMask = useMemo(() => (closed ? polygonMask(g, boundary) : null), [g, boundary, closed]);
  const rawCount = useMemo(() => (rawMask ? rawMask.reduce((s, v) => s + v, 0) : 0), [rawMask]);
  const area = closed ? polygonArea(boundary) : 0;
  // share of the drawn field that has elevation under it: a field drawn away from the loaded data has none
  const coverage = closed && area > 0 ? Math.min(1, (rawCount * g.cell * g.cell) / area) : 0;
  // enough of the field has elevation under it to work with; until then nothing is worked out from the wrong ground
  const fieldOk = closed && rawCount >= 10 && coverage >= 0.5;
  const mask = fieldOk ? rawMask : null;
  const maskCount = fieldOk ? rawCount : 0;
  const zs = useMemo(() => stats(g.z, mask && maskCount ? mask : undefined), [g, mask, maskCount]);
  const toLonLat = (p: Pt) => utmToLonLat(p[0], p[1], ds.zone) as Pt;
  const lo = range ? range[0] : zs.min, hi = range ? range[1] : zs.max;
  const layer: Layer = fieldTab === 'cutfill' ? 'cutfill' : fieldTab === 'drainage' && watershedOn ? 'watershed' : fieldTab === 'drainage' ? 'ponding' : fieldTab === 'tile' ? 'wet' : renderingLayer(rendering);

  const zoneInfo = useMemo(() => {
    if (!mask || maskCount < 10) return null;
    if (sectionLines.length) return { ...sectionIds(g, mask, sectionLines), balance };
    return { zone: zoneIds(g, mask, strips, stripAxis), n: strips, balance };
  }, [g, mask, maskCount, sectionLines, strips, stripAxis, balance]);

  const optOpts = useMemo((): OptOptions | null => {
    if (designKind !== 'optimised' || !mask) return null;
    const side = Math.sqrt(maskCount * g.cell * g.cell);
    const spacing = Math.min(60, Math.max(10, side / 20)) * { fine: 0.6, normal: 1, smooth: 1.8 }[optDetail];
    return { spacing: Math.max(spacing, 3 * g.cell), minSlope: optMinPct / 100, maxSlope: Math.max(optMaxPct, optMinPct * 2) / 100, outlet: optOutlet, ratio };
  }, [designKind, mask, maskCount, g.cell, optDetail, optMinPct, optMaxPct, optOutlet, ratio]);
  const optRes = useMemo(() => {
    if (!optOpts || !mask || maskCount < 10) return null;
    try { return { r: optimiseSurface(g, mask, optOpts), err: '' }; } catch (e) { return { r: null, err: (e as Error).message }; }
  }, [optOpts, g, mask, maskCount]);
  const designRes = useMemo(() => {
    if (!mask || !zoneInfo) return { d: null, err: '' };
    if (designKind === 'optimised') {
      const r = optRes?.r;
      if (!r) return { d: null, err: optRes?.err ?? '' };
      const zone = new Int8Array(mask.length).map((_, k) => (mask[k] ? 0 : -1));
      return { d: { planes: [], zone, n: 1, surface: r.surface, work: r.work, maxStep: 0, perZone: [r.work] }, err: '' };
    }
    if (pinned && pinned.planes.length && pinned.zone === ds.zone && pinned.planes.length === zoneInfo.n) return { d: designFromPlanes(g, mask, zoneInfo.zone, zoneInfo.n, pinned.planes), err: '' };
    try {
      return { d: designZones(g, mask, zoneInfo.zone, zoneInfo.n, ratio, slopeMode === 'fixed' ? { sx: fixE / 100, sy: fixN / 100 } : null, 40, balance), err: '' };
    } catch (e) { return { d: null, err: (e as Error).message }; }
  }, [g, mask, zoneInfo, ratio, slopeMode, fixE, fixN, balance, designKind, optRes, pinned, ds.zone]);
  const design = designRes.d;

  const cutfill = useMemo(() => (design && mask ? cutFillFromSurface(g, mask, design.surface) : null), [g, mask, design]);
  const prog = useProgressCheck(g, mask, design?.surface ?? null, ds.key);
  const [progOpen, setProgOpen] = useState(false);
  const [progBusy, setProgBusy] = useState(false);
  const progOnMap = !!prog.result && prog.show && fieldTab === 'cutfill';
  const checkPts = useMemo(() => (progOnMap ? prog.mapPts.map((q) => ({ pt: q.pt, color: q.color,
    label: `Point ${q.id ?? ''}: ${Number.isFinite(q.remaining) ? (Math.abs(q.remaining) <= prog.tol ? 'on grade' : `${q.remaining > 0 ? 'fill' : 'cut'} ${U.depth(Math.abs(q.remaining))} left`) : 'outside the field'}` })) : NO_CHECKS),
  [progOnMap, prog.mapPts, prog.tol, U]);
  const edges = useMemo(() => (design && design.n > 1 ? zoneEdges(design.zone, g.w, g.h) : []), [design, g]);
  const centres = useMemo(() => (design && design.n > 1 ? zoneCentres(design.zone, design.n, g.w) : []), [design, g]);
  const stakeInfo = useMemo(() => (design && fieldOk ? stakeGrid(g, boundary, design.surface, design.zone, stakeSpacing) : null), [design, fieldOk, g, boundary, stakeSpacing]);
  // a paddy layout on rolling ground turns into hundreds of rings: ask for a bigger drop instead
  const leveeTooMany = (zs.max - zs.min) / leveeDrop > 400;
  const leveeSteep = (zs.max - zs.min) / leveeDrop > 60;
  const levees = useMemo(() => {
    if (!leveeOn || !mask || leveeTooMany) return [];
    const surf = leveeSrc === 'design' && design ? design.surface : g.z;
    const ls = contourLevees(g, surf, mask, leveeDrop, 60);
    return leveeStyle === 'straight' ? ls.map((l) => ({ ...l, pts: simplify(l.pts, 25) })) : ls;
  }, [leveeOn, mask, leveeSrc, design, g, leveeDrop, leveeStyle, leveeTooMany]);
  const leveeLen = levees.reduce((s, l) => s + l.length, 0);
  const paddy = useMemo(() => (leveeOn && mask && levees.length ? paddies(g, leveeSrc === 'design' && design ? design.surface : g.z, mask, leveeDrop) : null), [leveeOn, mask, levees, g, leveeSrc, design, leveeDrop]);
  // off the loaded field, read the ground from lidar map tiles: fetched along the line (even with the lidar layer off)
  // and refreshed as they arrive
  const [lidarTick, setLidarTick] = useState(0);
  const [profLoading, setProfLoading] = useState(false);
  useEffect(() => {
    if (profileLine.length < 2) return;
    const on = () => setLidarTick((t) => t + 1);
    window.addEventListener('lidar-tile', on);
    let live = true;
    setProfLoading(true);
    loadLidarAlong(profileLine.map(([x, y]) => { const [lon, lat] = utmToLonLat(x, y, ds.zone); return [lat, lon] as [number, number]; }))
      .finally(() => { if (live) { setProfLoading(false); setLidarTick((t) => t + 1); } });
    return () => { live = false; window.removeEventListener('lidar-tile', on); };
  }, [profileLine, ds.zone]);
  const [profHover, setProfHover] = useState<Pt | null>(null);
  const addingProfile = useRef(false); // "Add points" carries on from the end of the line
  const profVerts = useMemo(() => vertexDistances(profileLine), [profileLine]);
  const prof = useMemo(() => {
    if (profileLine.length < 2) return null;
    const len = profVerts[profVerts.length - 1];
    const pts = profile(g, design?.surface ?? null, profileLine, Math.max(g.cell, 1, len / 1500));
    let tiles = 0;
    for (const q of pts) if (Number.isNaN(q.ground)) { const [lon, lat] = utmToLonLat(q.x, q.y, ds.zone); q.ground = lidarAt(lat, lon); tiles++; }
    return Object.assign(pts, { fromTiles: tiles > pts.length / 2 });
  }, [g, design, profileLine, profVerts, ds.zone, lidarTick]);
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
  const editCells = useMemo(() => edits.map((e) => ({ kind: e.kind, depth: e.kind === 'ditch' ? 0.6 : 0.9, pts: e.pts.map(([x, y]) => [(x - g.x0) / g.cell - 0.5, (g.yTop - y) / g.cell - 0.5] as [number, number]) })), [edits, g]);
  const zDrain = useMemo(() => (editCells.length ? applyEdits(g.z, g.w, g.h, editCells) : g.z), [g, editCells]);
  const drainage = useMemo(() => analyseDrainage(zDrain, g.w, g.h, g.cell, 0.03, mask ?? undefined), [zDrain, g, mask]);
  const sheds = useMemo(() => (watershedOn ? watersheds(drainage.dir, g.w, g.h, mask) : null), [watershedOn, drainage, g, mask]);
  const outlets = useMemo(() => (mask ? fieldOutlets(drainage, mask, g.w, g.h, g.cell) : []), [drainage, mask, g]);
  const flowStats = useMemo(() => {
    if (!mask) return null;
    let wet = 0, vol = 0;
    for (let k = 0; k < mask.length; k++) if (mask[k] && drainage.depth[k] > 0.03) { wet++; vol += drainage.depth[k] * g.cell * g.cell; }
    return { outlets: outlets.length, wet: wet * g.cell * g.cell, vol };
  }, [drainage, mask, g, outlets]);
  // tile: targeted = one network up the draws to one outlet; custom = that plus the user's edits
  const tileMinArea = area * 10 ** (-0.6 - 1.8 * tileCover); // coverage slider: 25% of the field down to 0.4%
  const tile = useMemo((): TileNet | null => {
    if (!fieldOk || !mask || fieldTab !== 'tile') return null;
    const spec = { spacing: tileSpacing, depth: tileDepth, minGrade: tileGrade / 100, dcMmDay: tileDc, n: 0.015, lateralMm: tileLat * 25.4 };
    if (tilePattern === 'targeted' || tilePattern === 'custom')
      return targetedNetwork(g, mask, drainage.dir, drainage.accum, spec, tileMinArea, tilePattern === 'custom' ? tileEdits : {});
    const main = tilePattern === 'parallel' ? parallelMain(g, boundary) : valleyMain(g, mask, drainage.dir, drainage.accum, DI, DJ);
    if (main.length < 2) return null;
    const lay = tileLayout(g, boundary, main, { ...spec, angle: tilePattern === 'herringbone' ? 45 : 90 });
    if (!lay) return null;
    const deep = 6.5 * 0.3048, tot = lay.runs.reduce((a, r) => a + r.length, 0);
    return { ...lay, deepLimit: deep, deepShare: tot ? lay.runs.filter((r) => r.maxCover > deep).reduce((a, r) => a + r.length, 0) / tot : 0, loose: 0, lines: lay.runs.filter((r) => r.kind === 'lateral').length, arrows: [] };
  }, [fieldOk, mask, fieldTab, g, boundary, tileSpacing, tileDepth, tileGrade, tileDc, tileLat, tilePattern, drainage, tileMinArea, tileEdits]);
  const drying = useMemo(() => (tile && mask ? dryingTimes(pipeDistance(g, mask, tile.runs, tileSpacing * 2), tileSoil, tileDc, tileSpacing) : null), [tile, mask, g, tileSpacing, tileSoil, tileDc]);
  const noTileDry = useMemo(() => (drying ? drying.t.map((v) => (Number.isNaN(v) ? v : drying.noTileHours)) : null), [drying]);
  const rainMax = drying ? Math.ceil(drying.noTileHours / 24) * 24 : 24;
  useEffect(() => {
    if (!rainPlay) return;
    const t = setInterval(() => setRainHour((h) => { if (h >= rainMax) { setRainPlay(false); return rainMax; } return Math.min(rainMax, h + rainMax / 160); }), 60);
    return () => clearInterval(t);
  }, [rainPlay, rainMax]);
  const hrs = (h: number) => (h < 48 ? `${Math.round(h)} h` : `${(h / 24).toFixed(1)} days`);
  const tileMoney = useMemo(() => (tile ? tileCost(tile, tilePrices, tileInstall) : null), [tile, tilePrices, tileInstall]);
  const tileTotalLen = tile ? [...tile.lengthBySize.values()].reduce((a, b) => a + b, 0) : 0;
  const bigPonds = drainage.ponds.filter((p) => p.area >= 100);
  const pondVol = drainage.ponds.reduce((s, p) => s + p.volume, 0);

  // like the original, existing contours are drawn even on rolling ground; only past ~200 lines do they turn into a smear
  const tooDense = (zs.max - zs.min) / interval > 200;
  const segs = useMemo(() => {
    const m = mask && maskCount ? mask : undefined;
    if (layer === 'cutfill' && cutfill) return contExisting && !tooDense ? contours(g.z, g.w, g.h, contourLevels(zs.min, zs.max, interval), m) : [];
    if (rendering === 'contour2' || rendering === 'contour5') return contours(g.z, g.w, g.h, contourLevels(zs.min, zs.max, (rendering === 'contour2' ? 2 : 5) * 0.3048), m);
    return [];
  }, [layer, cutfill, g, mask, maskCount, zs.min, zs.max, interval, rendering, contExisting, tooDense]);
  const segsDesign = useMemo(() => (layer === 'cutfill' && design && contDesign ? contours(design.surface, g.w, g.h, contourLevels(zs.min, zs.max, interval), mask ?? undefined) : []), [layer, design, contDesign, g, zs.min, zs.max, interval, mask]);

  // error band, recomputed (debounced, in a worker) when the design inputs change
  useEffect(() => {
    setBand(null);
    if (!mask || !zoneInfo) return;
    setBandBusy(true);
    let wk: Worker | null = null;
    const t = setTimeout(() => {
      wk = new BandWorker();
      wk.onmessage = (e: MessageEvent<{ band?: Band; error?: string }>) => { setBand(e.data.band ?? null); setBandBusy(false); wk?.terminate(); };
      wk.onerror = () => { setBand(null); setBandBusy(false); wk?.terminate(); };
      wk.postMessage({
        g, mask, ratio, optimise: optOpts,
        opt: { rmse, corrLen, runs: optOpts ? 12 : 24, fixedSlopes: slopeMode === 'fixed' ? { sx: fixE / 100, sy: fixN / 100 } : null, zones: zoneInfo },
      });
    }, 600);
    return () => { clearTimeout(t); wk?.terminate(); setBandBusy(false); };
  }, [g, mask, zoneInfo, ratio, rmse, corrLen, slopeMode, fixE, fixN, optOpts]);

  const warn = ds.source === 'survey' || ds.source === 'upload' ? null
    : ds.source === 'global' ? { years: NaN, level: 'very-old' as const, message: 'Worldwide terrain, not lidar (mostly 30 m, heights good to a few metres). Fine for a first look; do not price earthwork from it. Import a survey.' }
    : ds.source === 'eu' ? { years: NaN, level: 'old' as const, message: `${ds.lidar?.project ?? 'National lidar'}. Flight dates vary by area and are not read here; check the national portal for the survey year before trusting volumes.` }
    : ds.source === 'hrdem' ? { years: NaN, level: 'old' as const, message: 'NRCan HRDEM 1 m lidar. Flight dates vary by project and are not read here; check the CanElevation index before trusting volumes.' }
    : ageWarning(ds.lidar);
  const centre: Pt | null = closed ? [boundary.reduce((s, p) => s + p[0], 0) / boundary.length, boundary.reduce((s, p) => s + p[1], 0) / boundary.length] : null;
  const centreLL = centre ? toLonLat(centre) : null;
  const lidarText = ds.source === 'survey' ? 'Survey points (no lidar)' : ds.source === 'upload' ? 'Your own elevation file' : ds.lidar ? `${ds.lidar.project}, ${ds.lidar.quality}${ds.lidar.collectEnd ? `, flown ${ds.lidar.collectStart} to ${ds.lidar.collectEnd}` : ''}` : 'Unknown';
  const money = (v: number) => `${currency}${fmt(v)}`;
  const haulText = haul && cost ? `${U.vol(haul.cut)} ${U.volUnit} moved an average ${U.dist(haul.distance)}; about ${money(cost.total)} at ${currency}${(cost.unit * (U.sys === 'us' ? 0.764554858 : 1)).toFixed(2)}/${U.volUnit}${Number.isFinite(cost.hours) ? `, ${fmt(cost.hours)} machine hours` : ''}` : '';
  const soilText = soilName ? `${soilName}${soil && !soilClass ? ` (SoilGrids 0-30 cm: clay ${soil.clay.toFixed(0)}%, sand ${soil.sand.toFixed(0)}%, silt ${soil.silt.toFixed(0)}%)` : ''}; suggested ratio ${suggestedRatio(soilName).toFixed(2)}` : '';

  const summary: Summary | null = design ? {
    fieldName: ds.name, epsg: ds.epsg, area, ratio, planes: design.planes, maxStep: design.maxStep, work: design.work, band,
    lidar: lidarText, ponds: drainage.ponds.length, pondVolume: pondVol, soil: soilText || null, haul: haulText || null,
  } : null;

  const fieldInfo = (x: number, y: number) => {
    if (!design || !mask) return '';
    const z = sample(g, x, y), dz = sample({ ...g, z: design.surface }, x, y);
    if (Number.isNaN(z) || Number.isNaN(dz)) return '';
    const d = z - dz;
    return `${d > 0 ? 'Cut' : 'Fill'} ${U.depth(Math.abs(d))} (design ${U.sys === 'us' ? (dz / 0.3048).toFixed(2) : dz.toFixed(2)})`;
  };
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

  // the loader works from the latest shapes, even if the user moves a corner while the lidar downloads
  const bRef = useRef(boundary); bRef.current = boundary;
  const sRef = useRef(sectionLines); sRef.current = sectionLines;
  const dsRef = useRef(ds); dsRef.current = ds;
  const loadingRef = useRef(false);
  const tried = useRef(new Set<string>());
  const [loadFail, setLoadFail] = useState<{ key: string; err: string } | null>(null);
  const [loadNote, setLoadNote] = useState('');
  const [fallback, setFallback] = useState(''); // why lidar was not used, when a coarser source was
  const pendingName = useRef('');

  /** Download elevation for the field as drawn and make it the current dataset. `only` limits the sources tried. */
  async function loadLive(name?: string, only?: ('3dep' | 'hrdem' | 'eu' | 'global')[]): Promise<boolean> {
    const ring0 = bRef.current, zone0 = dsRef.current.zone;
    if (ring0.length < 3 || loadingRef.current) return false;
    const key = ringKey(ring0);
    tried.current.add(key);
    loadingRef.current = true;
    setBusy(true); setLoadFail(null); setLoadNote('Downloading lidar…');
    try {
      const ll = ring0.map(([x, y]) => utmToLonLat(x, y, zone0));
      const lon = ll.reduce((s, p) => s + p[0], 0) / ll.length, lat = ll.reduce((s, p) => s + p[1], 0) / ll.length;
      const zone = utmZoneFor(lon), epsg = utmEpsg(zone, lat >= 0);
      const utm = ll.map(([x, y]) => lonLatToUtm(x, y, zone));
      const xs = utm.map((p) => p[0]), ys = utm.map((p) => p[1]);
      const m = 30;
      const x0 = Math.floor(Math.min(...xs) - m), x1 = Math.ceil(Math.max(...xs) + m), y0 = Math.floor(Math.min(...ys) - m), y1 = Math.ceil(Math.max(...ys) + m);
      const cells1 = (x1 - x0) * (y1 - y0);
      const cell = cells1 <= 400_000 ? 1 : cells1 <= 1_600_000 ? 2 : cells1 <= 3_600_000 ? 3 : Math.ceil(Math.sqrt(cells1 / 1_000_000)); // big areas: coarser cells, about 1 M of them
      const got = await loadElevation(lon, lat, x0, y0, x1, y1, zone, epsg, cell,
        (s) => setLoadNote(`Downloading ${SOURCE_LABEL[s]}…`),
        (s, d, t) => t > 1 && setLoadNote(`Downloading ${SOURCE_LABEL[s]}… ${d} of ${t} pieces`), only);
      const grid = got.grid, lidar = got.info;
      // keep the user's latest outline, moved into the new UTM zone if it changed
      const conv = (p: Pt): Pt => (zone === zone0 ? p : mm(lonLatToUtm(...utmToLonLat(p[0], p[1], zone0), zone)));
      const b = bRef.current.length >= 3 ? bRef.current.map(conv) : utm.map(mm);
      tried.current.add(ringKey(b));
      setDs({ name: name || `Field at ${lat.toFixed(4)}, ${lon.toFixed(4)}`, g: grid, epsg, zone, source: got.source, lidar, key: `live-${dsCounter++}` });
      setBoundary(b);
      setSectionLines(sRef.current.map((l) => l.map(conv)));
      setRmse(QL_RMSE[lidar?.quality ?? 'Unknown'] ?? 0.15);
      setSurvey([]); setSurveyCmp(null);
      setFallback(got.skipped.length ? got.skipped.join('; ') : '');
      if (got.source === 'global') setMsg('This is worldwide terrain, not lidar: heights are good to a few metres, so use it to look at the field, not to price the dirt. Import a survey for real numbers.');
      return true;
    } catch (e) {
      setLoadFail({ key, err: (e as Error).message });
      return false;
    } finally {
      loadingRef.current = false;
      setBusy(false); setLoadNote('');
    }
  }

  // a closed outline that the loaded elevation does not cover gets its own download, however it was closed
  // (Done, double-click, switching tools, moving a corner, an imported file), once per shape
  const bKey = closed ? ringKey(boundary) : '';
  const needLoad = closed && ds.source !== 'survey' && ds.source !== 'upload' && coverage < 0.9;
  useEffect(() => {
    if (!needLoad || busy || loadingRef.current || tried.current.has(bKey)) return;
    loadLive(pendingName.current || undefined).then(() => { pendingName.current = ''; });
  }, [needLoad, bKey, busy]);
  const retryLoad = (only?: ('3dep' | 'hrdem' | 'eu' | 'global')[]) => { tried.current.delete(bKey); loadLive(pendingName.current || undefined, only); };

  function finishBoundary() {
    setMode('none');
    if (boundary.length < 3) return;
    setSectionLines([]);
  }

  async function useRing(ring: LonLat[], name?: string) {
    const lon = ring[0][0];
    const z = utmZoneFor(lon);
    const inSample = (() => {
      if (z !== SAMPLE_DEM.utmZone) return false;
      const s = sampleDataset();
      return ring.every(([x, y]) => { const [e, n] = lonLatToUtm(x, y, z); return !Number.isNaN(sample(s.ds.g, e, n)); });
    })();
    setSectionLines([]);
    setMode('none');
    if (inSample) {
      const s = sampleDataset();
      setDs({ ...s.ds, name: name || s.ds.name });
      setBoundary(ring.map(([x, y]) => mm(lonLatToUtm(x, y, SAMPLE_DEM.utmZone))));
      setMsg(`${name || 'Field'} loaded on the built-in sample lidar.`);
      return true;
    }
    // show the outline straight away (in the current zone's coordinates) and download under it
    const b = ring.map(([x, y]) => mm(lonLatToUtm(x, y, ds.zone)));
    bRef.current = b;
    setBoundary(b);
    pendingName.current = name ?? '';
    const ok = await loadLive(name);
    pendingName.current = '';
    return ok;
  }

  async function onBoundaryFile(f: File) {
    try {
      const rings = await ringsFromFile(f);
      if (!rings.length) { setMsg('No polygon found in that file.'); return; }
      const ring = rings.sort((a, b) => b.length - a.length)[0];
      const ok = await useRing(ring, f.name.replace(/\.[^.]+$/, ''));
      if (ok && rings.length > 1) setMsg(`That file has ${rings.length} polygons; using the one with the most corners.`);
    } catch (e) { setMsg(`Could not read ${f.name} (${(e as Error).message}).`); }
  }

  useEffect(() => {
    const q = query.trim();
    if (q.length < 3 || /^-?\d/.test(q) || q === picked.current) { setSugg([]); return; }
    const t = setTimeout(() => { suggest(q).then((r) => { if (picked.current !== q) setSugg(r); }).catch(() => setSugg([])); }, 350);
    return () => clearTimeout(t);
  }, [query]);
  async function onSearch() {
    setSugg([]);
    picked.current = query.trim();
    if (!query.trim()) return;
    try {
      const r = await geocode(query);
      if (r) setGoto({ lat: r.lat, lon: r.lon, z: r.zoom, bbox: r.bbox, key: Date.now() });
      else setMsg('No place found for that search. Try a town and state, or type lat, lon.');
    } catch (e) { setMsg(`Search failed (${(e as Error).message}). Type lat, lon instead.`); }
  }

  function currentProject(name: string): SavedProject {
    // results go with the save so the farm view can compare fields without downloading elevation again
    const summary: FieldSummary | undefined = fieldOk && design ? {
      cut: design.work.cut, fill: design.work.fill, maxCut: design.work.maxCut, maxFill: design.work.maxFill,
      relief: Number.isFinite(zs.max - zs.min) ? zs.max - zs.min : 0, outlets: flowStats?.outlets ?? 0, wet: flowStats?.wet ?? 0, elevation: lidarText,
    } : undefined;
    return {
      name, savedAt: new Date().toISOString(), source: ds.source === 'sample' ? 'sample' : 'live',
      boundary: boundary.map(toLonLat) as LonLat[], sections: sectionLines.map((l) => l.map(toLonLat) as LonLat[]),
      ratio, balance, slopeMode, fixE, fixN, units: unitSys, stakeSpacing, summary,
    };
  }
  function saveCurrent(name: string) {
    try { setProjects(saveProject(currentProject(name))); setProjectName(name); setMsg(`Saved ${name} in this browser.`); } catch { setMsg('This browser blocked saving.'); }
  }

  /** Save the open field for use with no signal: settings, elevation grid, and map imagery over the field. */
  async function saveOffline(name: string) {
    if (!closed || offlineBusy) return;
    if (g.w * g.h > MAX_OFFLINE_CELLS) { setMsg(`This field's elevation is too big to keep offline (${fmt(g.w * g.h)} cells, limit ${fmt(MAX_OFFLINE_CELLS)}). Draw a smaller field.`); return; }
    const pr = currentProject(name);
    const zone = ds.zone;
    setOfflineBusy('Saving the plan…');
    try {
      setProjects(saveProject(pr));
      let tiles: string[] = [], maxZoom = 0, bytes = g.z.byteLength, failed = 0;
      if (basemap !== 'none') {
        const b = BASEMAPS[basemap];
        const t = tilesForBox(boxAround(pr.boundary, 150), b.url, 12, b.maxNative);
        maxZoom = t.maxZoom;
        const got = await cacheTiles(t.urls, (d, n) => setOfflineBusy(`Saving map imagery… ${d} of ${n}`));
        tiles = t.urls; bytes += got.bytes; failed = got.failed;
      }
      const f: OfflineField = {
        name, savedAt: pr.savedAt, project: pr,
        ds: { name: ds.name, epsg: ds.epsg, zone, source: ds.source, lidar: ds.lidar },
        grid: { ...g, z: new Float32Array(g.z) }, boundary: boundary.map(mm), sections: sectionLines.map((l) => l.map(mm)),
        tiles, maxZoom, bytes,
      };
      await putOfflineField(f);
      setOffline(await listOfflineFields());
      const kept = await askPersistentStorage();
      setMsg(`${name} is saved for offline use${tiles.length ? ` with ${fmt(tiles.length - failed)} imagery tiles (zoom up to ${maxZoom})` : ''}.${failed ? ` ${fmt(failed)} imagery tiles did not download; save again with signal to fill them in.` : ''}${kept ? '' : ' The browser may clear it if the phone runs short of space; installing TerraGrade to the home screen makes that less likely.'}`);
    } catch (e) {
      setMsg(`Could not save ${name} for offline use (${(e as Error).message}).`);
    } finally { setOfflineBusy(''); }
  }

  /** Open a field saved for offline use, with no download. */
  function openOffline(f: OfflineField) {
    const pr = f.project;
    setRatio(pr.ratio); setBalance(pr.balance); setSlopeMode(pr.slopeMode); setFixE(pr.fixE); setFixN(pr.fixN); setUnitSys(pr.units); setStakeSpacing(pr.stakeSpacing);
    setProjectName(f.name);
    setMode('none');
    const b = f.boundary.map(mm);
    tried.current.add(ringKey(b));
    bRef.current = b;
    setDs({ name: f.ds.name, g: f.grid, epsg: f.ds.epsg, zone: f.ds.zone, source: f.ds.source as Dataset['source'], lidar: (f.ds.lidar as LidarInfo | null) ?? null, key: `offline-${dsCounter++}` });
    setBoundary(b);
    setSectionLines(f.sections.map((l) => l.map(mm)));
    setRmse(QL_RMSE[(f.ds.lidar as LidarInfo | null)?.quality ?? 'Unknown'] ?? 0.15);
    setSurvey([]); setSurveyCmp(null); setLoadFail(null);
    setMsg(`Opened ${f.name} from the copy saved on this device.`);
  }

  async function removeOffline(name: string) {
    try { await deleteOfflineField(name); setOffline(await listOfflineFields()); } catch (e) { setMsg(`Could not remove ${name} (${(e as Error).message}).`); }
  }

  async function openProject(pr: SavedProject) {
    // a copy saved for offline use opens with no download, as long as it is the same outline
    const off = offline.find((f) => f.name === pr.name && JSON.stringify(f.project.boundary) === JSON.stringify(pr.boundary));
    if (off) { openOffline({ ...off, project: { ...off.project, ...pr } }); return; }
    setRatio(pr.ratio); setBalance(pr.balance); setSlopeMode(pr.slopeMode); setFixE(pr.fixE); setFixN(pr.fixN); setUnitSys(pr.units); setStakeSpacing(pr.stakeSpacing);
    setProjectName(pr.name);
    const ok = await useRing(pr.boundary, pr.name);
    if (ok) {
      const z = utmZoneFor(pr.boundary[0][0]);
      setSectionLines(pr.sections.map((l) => l.map(([x, y]) => mm(lonLatToUtm(x, y, z)))));
      setMsg(`Opened ${pr.name}.`);
    }
  }

  // ---- shareable job links
  const designKey = `${ds.key}|${ringKey(boundary)}|${JSON.stringify(sectionLines)}|${ratio}|${balance}|${slopeMode}|${fixE}|${fixN}|${strips}|${stripAxis}|${designKind}`;
  useEffect(() => {
    if (!pinned) return;
    if (pinned.armed && !pinned.key) { if (fieldOk) setPinned({ ...pinned, key: designKey }); return; }
    if (pinned.key && pinned.key !== designKey) { setPinned(null); setJob(null); setMsg('The design was changed, so it no longer matches the shared job.'); }
  }, [pinned, designKey, fieldOk]);

  function currentJob(): Job {
    const name = projectName.trim() || ds.name;
    return {
      ...currentProject(name), design: designKind, strips, stripAxis,
      ...(designKind === 'optimised' ? { opt: { minPct: optMinPct, maxPct: optMaxPct, detail: optDetail, outlet: optOutlet } } : {}),
      ...(design && designKind === 'plane' && design.planes.length ? { pin: { zone: ds.zone, planes: design.planes } } : {}),
      ...(design ? { check: { cut: design.work.cut, fill: design.work.fill, source: ds.source } } : {}),
    };
  }

  async function shareJob() {
    if (!design || !fieldOk) return;
    try {
      const j = currentJob();
      const url = jobUrl(await encodeJob(j));
      setShare({ url, name: j.name, qr: url.length <= MAX_QR_CHARS ? qrMatrix(url) : null });
    } catch (e) { setMsg(`Could not make the link (${(e as Error).message}).`); }
  }

  async function openJob(j: Job) {
    setStakeOn(false); setPinned(null);
    setRatio(j.ratio); setBalance(j.balance); setSlopeMode(j.slopeMode); setFixE(j.fixE); setFixN(j.fixN); setUnitSys(j.units); setStakeSpacing(j.stakeSpacing);
    setDesignKind(j.design); setStrips(j.strips); setStripAxis(j.stripAxis);
    if (j.opt) { setOptMinPct(j.opt.minPct); setOptMaxPct(j.opt.maxPct); setOptDetail(j.opt.detail); setOptOutlet(j.opt.outlet); }
    setProjectName(j.name); setJob(j); setFieldTab('cutfill');
    setGoto({ lat: j.boundary.reduce((a, p) => a + p[1], 0) / j.boundary.length, lon: j.boundary.reduce((a, p) => a + p[0], 0) / j.boundary.length, z: 16, key: Date.now() });
    // keep it on this phone too, so it is in Projects after the link is gone
    try { setProjects(saveProject({ ...j, savedAt: j.savedAt || new Date().toISOString() })); } catch { /* storage blocked: the link still works */ }
    setMsg(`Opening the shared job ${j.name}…`);
    const ok = await useRing(j.boundary, j.name);
    if (!ok) { setMsg(`Could not load ground heights for ${j.name}. Check the signal and open the link again.`); return; }
    const z = utmZoneFor(j.boundary[0][0]);
    setSectionLines(j.sections.map((l) => l.map(([x, y]) => mm(lonLatToUtm(x, y, z)))));
    setPinned({ zone: j.pin?.zone ?? ds.zone, planes: j.pin?.planes ?? [], armed: true });
    if (window.innerWidth < 820) setCollapsed(true);
    setStakeOn(true);
    setMsg(`Opened ${j.name} in field mode.`);
  }

  // a job link opens on load, and again if another one is pasted into this tab
  const openJobRef = useRef(openJob); openJobRef.current = openJob;
  useEffect(() => {
    const read = () => decodeJob(location.hash).then((j) => {
      if (j instanceof Error) setMsg(`Could not open the job link: ${j.message}.`);
      else if (j) openJobRef.current(j);
    });
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);
  const drift = job && design ? volumeDrift(job.check, design.work.cut, design.work.fill) : 0;

  async function onDemFile(f: File) {
    try {
      if (f.size > MAX_DEM_BYTES) { setMsg(`Could not read that file: it is over ${MAX_DEM_BYTES / 1073741824} GB; clip it to the field first.`); return; }
      setMsg(`Reading ${f.name}…`);
      const cloud = /\.la[sz]$/i.test(f.name);
      const r = cloud
        ? await runPointCloud(await f.arrayBuffer(), (p) => setMsg(`Reading ${f.name}… ${Math.round(p * 100)}%`))
        : await readDemFile(await f.arrayBuffer());
      const xy: Pt[] = [];
      const st = Math.max(1, Math.floor(Math.sqrt((r.g.w * r.g.h) / 40000)));
      for (let j = 0; j < r.g.h; j += st) for (let i = 0; i < r.g.w; i += st)
        if (!Number.isNaN(r.g.z[j * r.g.w + i])) xy.push([r.g.x0 + (i + 0.5) * r.g.cell, r.g.yTop - (j + 0.5) * r.g.cell]);
      if (xy.length < 10) { setMsg('That file has no usable heights.'); return; }
      tried.current.clear();
      setDs({ name: f.name.replace(/\.[^.]+$/, ''), g: r.g, epsg: r.epsg, zone: r.zone, source: 'upload', lidar: null, key: `upload-${dsCounter++}` });
      setBoundary(convexHull(xy));
      setSectionLines([]);
      // a 30 m satellite DEM (CartoDEM, Copernicus, SRTM) is good to metres, a drone DEM to centimetres
      const sat = r.g.cell >= 10;
      setRmse(sat ? 2 : r.g.cell > 2 ? 0.3 : 0.05);
      setIntervalM(sat ? 0.3048 : r.g.cell > 2 ? 0.1524 : 0.06096); // lines closer than the data's error are noise
      setMsg(`Loaded your ${cloud ? 'point cloud' : 'elevation file'}: ${r.note}.${sat ? ' Cells this coarse mean a satellite DEM, good to about ±2 m: fine for a first look, not for pricing dirt.' : ''} The field outline is the file's edge; draw a new one inside it if you like.`);
    } catch (e) {
      setMsg(`Could not read that file: ${(e as Error).message}`);
    }
  }

  async function onSurveyFile(f: File, useAsSurface: boolean) {
    try { await readSurveyFile(f, useAsSurface); } catch (e) { setMsg(`Could not read ${f.name} (${(e as Error).message}).`); }
  }

  async function readSurveyFile(f: File, useAsSurface: boolean) {
    if (f.size > MAX_SURVEY_BYTES) { setMsg(`That file is ${(f.size / 1048576).toFixed(0)} MB; survey files over ${MAX_SURVEY_BYTES / 1048576} MB are not read.`); return; }
    const text = await f.text();
    const parsed = parseSurveyCsv(text, surveyFt ? 0.3048 : 1);
    if (parsed.points.length < 3) { setMsg('No x,y,z rows found in that file.'); return; }
    if (parsed.points.length > MAX_SURVEY_POINTS) { setMsg(`That file has ${fmt(parsed.points.length)} points; TerraGrade reads up to ${fmt(MAX_SURVEY_POINTS)}. Thin it first.`); return; }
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

  // notes clear themselves: problems stay up longer than plain news
  useEffect(() => {
    if (!msg) return;
    const t = setTimeout(() => setMsg(''), /^(Could not|No |None |Search failed|Location not|This browser)/.test(msg) ? 30000 : 12000);
    return () => clearTimeout(t);
  }, [msg]);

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
    if (tile && tileMoney) notes.push(['Tile drainage', `${U.dist(tileTotalLen)} of pipe (${[...tile.lengthBySize].sort((a, b) => a[0] - b[0]).map(([sz, m]) => `${sz}" ${U.dist(m)}`).join(', ')}), about ${money(tileMoney.total)}; ${tile.outlets && tile.outlets.length > 1 ? `${tile.outlets.length} outlets, the biggest` : 'outlet'} invert ${U.elev(tile.outletInvert)}, peak ${U.sys === 'us' ? `${(tile.peakFlow * 35.3147).toFixed(2)} cfs` : `${(tile.peakFlow * 1000).toFixed(1)} L/s`}`]);
    notes.push(['Ponding today', `${drainage.ponds.length} low spots deeper than 3 cm, ${U.vol(pondVol)} ${U.volUnit} of storage before they spill`]);
    const blob = await cutSheetPdf({
      fieldName: projectName || ds.name, location: centreLL ? `${centreLL[1].toFixed(5)}, ${centreLL[0].toFixed(5)}` : '', epsg: ds.epsg, units: U, ratio, balance,
      work: design.work, area, band, sections: design.planes.map((p, k) => ({ plane: p, work: design.perZone[k] })), maxStep: design.maxStep,
      stakes: stakeInfo.stakes, stakeRows: stakeInfo.rows, stakeCols: stakeInfo.cols, stakeSpacing, mapPng: png, notes,
      jobQr: await encodeJob(currentJob()).then((h) => { const u = jobUrl(h); return u.length <= MAX_QR_CHARS ? qrMatrix(u) : null; }).catch(() => null),
    });
    await save(`${fileBase}-cut-sheet.pdf`, blob, 'application/pdf');
  }

  async function exportProgressPdf() {
    const r = prog.result;
    if (!r || !mask || !design) return;
    setProgBusy(true);
    try {
      const img = renderImage({ g, layer: 'cutfill', shade, mask, zmin: zs.min, zmax: zs.max, cutfill: r.remaining, cfRange, depth: drainage.depth });
      const jpg = fieldSnapshot({ g, img, boundary, edges, stakes: [], units: U, sectionLabels: [], dots: r.points.map((p) => ({ x: p.x, y: p.y, color: STATUS_COLOR[p.status] })) });
      const s = r.stats;
      const zAccs = prog.set?.pts.map((p) => p.zAcc).filter((v): v is number => Number.isFinite(v)).sort((a, b) => a - b) ?? [];
      const zMed = zAccs.length ? zAccs[Math.floor(zAccs.length / 2)] : NaN;
      const blob = await progressPdf({
        fieldName: projectName || ds.name, location: centreLL ? `${centreLL[1].toFixed(5)}, ${centreLL[0].toFixed(5)}` : '', epsg: ds.epsg, units: U,
        designLabel: designKind === 'optimised' ? 'Optimised surface' : design.n > 1 ? `${design.n} sections, each its own plane` : `Plane, ${fallNow.pct.toFixed(3)}% toward ${fallNow.hdg.toFixed(1)}°`,
        source: lidarText, result: r,
        datumNote: prog.datum === 'auto' ? (prog.auto ? `Shifted ${U.depth(prog.auto.offset, true)} to match the lidar at ${prog.auto.n} untouched point${prog.auto.n > 1 ? 's' : ''}.` : 'Asked to match the lidar, but no untouched points were found: used as measured.')
          : prog.datum === 'manual' ? `Shifted ${U.depth(prog.manual, true)} by hand.` : `Used as measured (${prog.set?.label ?? ''}).`,
        heightNote: prog.set?.phone && Number.isFinite(zMed) && zMed > 0.1 ? `GPS heights are only good to about ±${U.depth(zMed)}; use an RTK receiver or a survey to judge grade.` : s.coverage < 0.6 ? `Only ${Math.round(s.coverage * 100)}% of the field is near a measured point.` : null,
        mapJpg: jpg,
      });
      await save(`${fileBase}-progress.pdf`, blob, 'application/pdf');
    } catch (e) { setMsg(`Could not make the progress report (${(e as Error).message}).`); }
    finally { setProgBusy(false); }
  }

  const sl = design && design.n === 1 && design.planes.length ? slopeSummary(design.planes[0]) : null;
  const fileBase = (projectName || ds.name || 'terragrade').replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40) || 'terragrade';
  function exportDxf() {
    if (!design || !mask) return;
    const step = Math.max(1, Math.round(Math.max(tinStep, 5 / g.cell)));
    const r = designDxf(g, design.surface, mask, boundary, step, interval);
    save(`${fileBase}-design.dxf`, r.dxf, 'application/dxf');
    setMsg(`DXF: ${fmt(r.faces)} surface faces, ${fmt(r.contours)} contours at ${U.depth(interval)}, and the field boundary. UTM metres, EPSG:${ds.epsg}.`);
  }
  function exportShp() {
    if (!design || !mask) return;
    try {
      const step = Math.max(1, Math.round(Math.max(tinStep, 5 / g.cell)));
      const r = designShapefiles(g, design.surface, mask, boundary, step, ds.epsg, fileBase);
      save(`${fileBase}-shapefiles.zip`, new Blob([r.zip as BlobPart], { type: 'application/zip' }));
      setMsg(`Shapefiles: ${fmt(r.points)} design points (existing, design and cut in metres) and the boundary, zipped.`);
    } catch (e) { setMsg(`Could not write the shapefiles (${(e as Error).message}).`); }
  }
  async function exportDrainReport() {
    if (!design || !mask) return;
    setDrainBusy('Starting…');
    try {
      const label = designKind === 'optimised' && optRes?.r
        ? `optimised surface, least fall ${optRes.r.flattestPct.toFixed(2)}%, steepest ${optRes.r.steepestPct.toFixed(2)}%`
        : design.n > 1 ? `${design.n} planes` : `plane, ${fallNow.pct.toFixed(3)}% toward ${fallNow.hdg.toFixed(0)}°`;
      const blob = await drainageReportPdf({
        g, mask, design: design.surface, fieldName: projectName || ds.name, location: centreLL ? `${centreLL[1].toFixed(5)}, ${centreLL[0].toFixed(5)}` : '',
        designLabel: `${label}, cut:fill ${ratio.toFixed(2)}`, units: U, rainInH: 2, stormMin: 60, afterMin: 60, soil: 'C',
        onProgress: (t, p) => setDrainBusy(`${t} ${Math.round(p * 100)}%`),
      });
      await save(`${fileBase}-drainage-before-after.pdf`, blob, 'application/pdf');
    } catch (e) { setMsg(`Could not make the drainage report (${(e as Error).message}).`); }
    setDrainBusy('');
  }
  const quality = useMemo(() => {
    if (!fieldOk || !mask || !maskCount || busy) return null;
    let gaps = 0;
    for (let k = 0; k < mask.length; k++) if (mask[k] && Number.isNaN(g.z[k])) gaps++;
    const ll = centreLL;
    return dataQuality({
      source: ds.source, lidar: ds.lidar, inUs: !!ll && (inConus(ll[0], ll[1]) || inUsOther(ll[0], ll[1])), cell: g.cell,
      gapShare: gaps / maskCount, rmse, band: band ? { cutP05: band.cutP05, cutP95: band.cutP95, cutMean: band.cutMean } : null,
      fmtDepth: (m) => U.depth(m), fmtVol: (v) => U.vol(v), volUnit: U.volUnit,
    });
  }, [fieldOk, mask, maskCount, busy, g, ds.source, ds.lidar, centreLL?.[0], centreLL?.[1], rmse, band, U]);
  const bandText = band ? `${U.vol(band.cutP05)}–${U.vol(band.cutP95)}` : bandBusy ? 'working…' : '—';
  // farm view: every saved field on the map and in one table
  const farmRows = useMemo(() => projects.map(farmRow), [projects]);
  const farmMap = useMemo(() => (farmOpen ? farmRows.map((r) => ({
    name: r.name, ring: r.ring, colour: farmColour(r.cutPerHa), hi: r.name === farmHover,
    label: `${U.area(r.area)} ${U.areaUnit}${r.summary ? ` · cut ${U.vol(r.summary.cut)} ${U.volUnit}` : ''}`,
  })) : undefined), [farmOpen, farmRows, farmHover, U]);
  // keep the fields clear of the side panel and the farm table when fitting the map to them
  const farmPad = () => {
    const phone = window.innerWidth <= 820;
    return { tl: [phone || collapsed ? 70 : 390, 20] as [number, number], br: [!phone && fieldOk && legendOpen ? 320 : 60, Math.round(window.innerHeight * (phone ? 0.6 : 0.48)) + 50] as [number, number] };
  };
  function fitFarm() {
    const b = farmBounds(farmRows);
    if (b) setGoto({ lat: (b[0] + b[1]) / 2, lon: (b[2] + b[3]) / 2, z: 14, bbox: b, pad: farmPad(), key: Date.now() });
  }
  function zoomFarm(name: string) {
    const r = farmRows.find((q) => q.name === name), b = r && farmBounds([r]);
    if (b) setGoto({ lat: (b[0] + b[1]) / 2, lon: (b[2] + b[3]) / 2, z: 16, bbox: b, pad: farmPad(), key: Date.now() });
  }
  const P = (id: string, title: string, body: React.ReactNode, sub?: string) => (
    <section className={`panel ${panel === id ? 'open' : ''}`}>
      <button className="panel-head" aria-expanded={panel === id} onClick={() => setPanel(panel === id ? '' : id)}>
        <span>{title}</span>{sub && <em>{sub}</em>}
      </button>
      {panel === id && <div className="panel-body">{body}</div>}
    </section>
  );

  const sec = (id: string, title: string, body: React.ReactNode, extra?: React.ReactNode) => (
    <section className="sec">
      <button className="sec-head" aria-expanded={!!open[id]} onClick={() => setOpen({ ...open, [id]: !open[id] })}>
        <span>{title}</span>{extra}<i className={open[id] ? 'chev up' : 'chev'} />
      </button>
      {open[id] && <div className="sec-body">{body}</div>}
    </section>
  );
  const ft = (m: number) => (U.sys === 'us' ? m / 0.3048 : m);
  const fromU = (v: number) => (U.sys === 'us' ? v * 0.3048 : v);
  const unitLbl = U.sys === 'us' ? 'ft' : 'm';
  const fitToView = () => {
    const m = mapRef.current;
    const r = m && lidarOp > 0 && lidarLayerOn ? lidarRange(m.getBounds(), Math.min(16, Math.round(m.getZoom()))) : null;
    setRange(r ?? (fieldOk ? [zs.min, zs.max] : [225 * 0.3048, 250 * 0.3048]));
  };
  // keep the map scale in the bottom-right stack, above Imperial/Metric, so the two never overlap
  useEffect(() => {
    const t = setInterval(() => {
      const sc = document.querySelector('.leaflet-control-scale'), st = document.querySelector('.br-stack');
      if (sc && st) { if (sc.parentElement !== st) st.prepend(sc); clearInterval(t); }
    }, 200);
    return () => clearInterval(t);
  }, []);
  const fitRef = useRef(fitToView); fitRef.current = fitToView;
  useEffect(() => {
    if (!autoFit) return;
    let t = 0;
    const go = () => { clearTimeout(t); t = window.setTimeout(() => fitRef.current(), 250); };
    go();
    const m = mapRef.current;
    m?.on('moveend', go);
    window.addEventListener('lidar-tile', go);
    return () => { clearTimeout(t); m?.off('moveend', go); window.removeEventListener('lidar-tile', go); };
  }, [autoFit, lidarOp > 0, lidarLayerOn, ds, mapRef.current]);
  const fieldAcres = U.area(area);
  const cutPerArea = design && area ? design.work.cut / (U.sys === 'us' ? area / 4046.8564 : area / 1e4) : 0;
  const fallNow = sl ? { pct: sl.fallPct, hdg: ((sl.fallDir % 360) + 360) % 360 } : { pct: Math.hypot(fixE, fixN), hdg: ((Math.atan2(-fixE, -fixN) * 180) / Math.PI + 360) % 360 };
  // several best-fit planes have several slopes: don't show one made-up slope for all of them
  const multiBest = !!design && design.n > 1 && slopeMode === 'best';
  // big arrows down each design plane, as on a printed grading plan
  const fallArrows = useMemo(() => {
    if (!design || !mask || fieldTab !== 'cutfill' || !design.planes.length) return [];
    const cellPt = (i: number, j: number): Pt => [g.x0 + (i + 0.5) * g.cell, g.yTop - (j + 0.5) * g.cell];
    let si = 0, sj = 0, c = 0;
    if (design.n === 1) for (let k = 0; k < mask.length; k++) if (mask[k]) { si += k % g.w; sj += Math.floor(k / g.w); c++; }
    const spots = design.n === 1 ? [{ i: si / c, j: sj / c, n: 1 }] : centres;
    return spots.map((q) => { const s2 = slopeSummary(design.planes[q.n - 1]); return { pt: cellPt(q.i, q.j), hdg: s2.fallDir, label: `${s2.fallPct.toFixed(2)}%` }; });
  }, [design, mask, fieldTab, g, centres]);
  const goTab = (t: FieldTab) => { setFieldTab(t); if (t === 'levees') setLeveeOn(true); setMode('none'); };
  const tileSizes = tile ? [...tile.lengthBySize].sort((a, b) => a[0] - b[0]) : [];
  const flownText = ds.lidar?.collectEnd ? `${new Date(ds.lidar.collectStart + 'T00:00:00').toLocaleString('en-US', { month: 'short', year: 'numeric' })} – ${new Date(ds.lidar.collectEnd + 'T00:00:00').toLocaleString('en-US', { month: 'short', year: 'numeric' })}` : '';

  return (
    <div className={`app csx ${stakeOn ? 'staking' : ''} ${collapsed ? 'collapsed' : ''} ${tab === 'map' && (mode === 'profile' || profileLine.length > 0) ? 'with-prof' : ''}`}>
      {tab === 'map' && (
        <div className="stage">
          <MapView
            g={g} zone={ds.zone} layer={layer} shade={shade} mask={mask} zmin={lo} zmax={hi} cutfill={progOnMap ? prog.result!.remaining : cutfill} cfRange={cfRange} depth={drainage.depth}
            checkPts={checkPts}
            slope={slopeShade.slope} basins={sheds?.basin ?? null}
            segs={segs} segsDesign={segsDesign} flowArea={detail === 'coarse' ? 20000 : detail === 'fine' ? 1500 : 6000} drainage={drainage} fallArrows={fallArrows} showFlow={closed && fieldTab === 'drainage'} flowAnim={closed && fieldTab === 'drainage' && flowOn} outlets={closed && fieldTab === 'drainage' && !watershedOn ? outlets.map((o) => ({ pt: [g.x0 + (o.i + 0.5) * g.cell, g.yTop - (o.j + 0.5) * g.cell] as Pt, label: `${U.area(o.area)} ${U.areaUnit}` })) : []} boundary={boundary} sectionLines={fieldTab === 'cutfill' ? sectionLines : []} sectionEdges={fieldTab === 'cutfill' ? edges : NO_EDGES}
            stakes={stakeInfo?.stakes ?? []} stakeSpacing={stakeSpacing} showStakes={showStakes && fieldTab === 'cutfill' && !progOnMap} surveyPts={survey} units={U} mode={mode}
            levees={fieldTab === 'levees' ? levees : []} pondLine={fieldTab === 'pond' ? pondLine : []} pondRing={pondType === 'ring'} pondWater={fieldTab === 'pond' ? pondWater : null} onPondLine={(l) => { setPondLine(l); setMode('none'); }}
            tileMain={[]} tileRuns={tile?.runs ?? []} tileOutlets={tile ? tile.outlets?.map((o) => o.pt) ?? [tile.outlet] : []} onTileMain={() => setMode('none')}
            tileArrows={tile?.arrows ?? []} tileNoTile={fieldTab === 'tile' && tilePattern === 'custom' ? tileEdits.noTile ?? [] : []}
            gps={gps}
            dryT={fieldTab === 'tile' && drying ? (rainTile ? drying.t : noTileDry) : null} wetHour={rainHour}
            tileEditing={fieldTab === 'tile' && tileEditing} onTileTool={setMode} tileUndoable={tileHist.length > 0}
            onTileUndo={() => { setTileEdits(tileHist[tileHist.length - 1] ?? {}); setTileHist((h) => h.slice(0, -1)); }}
            onTileDone={() => { setTileEditing(false); setMode('none'); }}
            onTileEdit={(t: TileTool, pts: Pt[]) => {
              setTileHist((h) => [...h, tileEdits]);
              setTileEdits((e) => t === 'tmain' || t === 'tlat' ? { ...e, extra: [...(e.extra ?? []), { kind: t === 'tmain' ? 'main' : 'lateral', pts }] }
                : t === 'tnot' ? { ...e, noTile: [...(e.noTile ?? []), pts] } : t === 'tout' ? { ...e, outletAt: pts[0] } : { ...e, erase: [...(e.erase ?? []), pts[0]] });
            }}
            profileLine={profileLine} onProfileLine={(l) => { setProfileLine((o) => (o.length >= 2 && addingProfile.current ? [...o, ...l.slice(1)] : l)); addingProfile.current = false; setMode('none'); }} profileHover={profHover} profileAppend={addingProfile.current}
            onBoundary={setBoundary} onSectionLines={setSectionLines} readout={readout} fieldInfo={fieldInfo} fitKey={ds.key} basemap={basemap} opacity={fieldOp}
            ponds={bigPonds.slice(0, 8)} goto={goto}
            lidarOpacity={lidarLayerOn ? lidarOp : 0} lidarStyle={{ mode: rendering, low: lo, high: hi, sun }} blend={blend} satellite={satellite} counties={counties} roads={roads}
            onFinishBoundary={finishBoundary} onCancelBoundary={() => { setBoundary([]); setMode('none'); }}
            onEditLine={(kind, pts) => { if (kind === 'well') setWell(pts[0]); else setEdits((e) => [...e, { kind, pts }]); setMode('none'); }}
            edits={fieldTab === 'drainage' ? edits : []} well={fieldTab === 'levees' ? well : null} onMap={(m) => { mapRef.current = m; }}
            farm={farmMap} onFarmPick={zoomFarm} onFarmHover={setFarmHover}
          />

          <nav className={`lbar ${barPos ? 'moved' : ''}`} aria-label="Toolbar" style={barPos ? { left: barPos.x, top: barPos.y } : undefined}>
            <button className="lbar-grip" title="Drag to move the toolbar (double-click to put it back)" aria-label="Move toolbar"
              onDoubleClick={() => { setBarPos(null); localStorage.removeItem('tg.toolbar.pos'); }}
              onPointerDown={(e) => {
                const nav = (e.currentTarget.parentElement as HTMLElement); const r = nav.getBoundingClientRect();
                const dx = e.clientX - r.left, dy = e.clientY - r.top; e.currentTarget.setPointerCapture(e.pointerId);
                const move = (ev: PointerEvent) => {
                  const x = Math.max(0, Math.min(window.innerWidth - r.width, ev.clientX - dx));
                  const y = Math.max(0, Math.min(window.innerHeight - r.height, ev.clientY - dy));
                  setBarPos({ x, y });
                };
                const up = (ev: PointerEvent) => {
                  window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up);
                  const x = Math.max(0, Math.min(window.innerWidth - r.width, ev.clientX - dx));
                  const y = Math.max(0, Math.min(window.innerHeight - r.height, ev.clientY - dy));
                  localStorage.setItem('tg.toolbar.pos', JSON.stringify({ x, y }));
                };
                window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
              }}>⠿</button>
            <button className={!collapsed ? 'on' : ''} title={collapsed ? 'Show panel' : 'Hide panel'} aria-label={collapsed ? 'Show panel' : 'Hide panel'} onClick={() => setCollapsed(!collapsed)}>☰</button>
            <i />
            <button className={mode === 'boundary' ? 'on' : ''} title="Draw field area" aria-label="Draw field area" onClick={() => { setCollapsed(false); setBoundary([]); setSectionLines([]); setMode('boundary'); setMsg(''); }}>⬚</button>
            <button className={mode === 'profile' ? 'on' : ''} title="Draw elevation profile" aria-label="Draw elevation profile" onClick={() => { addingProfile.current = false; setProfileLine([]); setMode(mode === 'profile' ? 'none' : 'profile'); }}>⟋</button>
            <button className={farmOpen ? 'on' : ''} title="Farm view: all saved fields" aria-label="Farm view" aria-pressed={farmOpen} onClick={() => { if (!farmOpen) { if (window.innerWidth <= 820) setCollapsed(true); fitFarm(); } setFarmOpen(!farmOpen); }}>⊞</button>
            <i />
            {([['cutfill', '◩', 'Cut / fill'], ['drainage', '≋', 'Drainage'], ['levees', '⌇', 'Levees'], ['pond', '◍', 'Pond'], ['tile', '▦', 'Tile']] as const).map(([t, ic, name]) => (
              <button key={t} disabled={!closed} className={closed && fieldTab === t ? 'on' : ''} title={closed ? name : `${name} (draw a field first)`} aria-label={name} onClick={() => { goTab(t); setCollapsed(false); }}>{ic}</button>
            ))}
            <i />
            <button disabled={!fieldOk} title="View in 3D" aria-label="View in 3D" onClick={() => setTab('3d')}>⬡</button>
            <button disabled={!fieldOk} className={legendOpen ? 'on' : ''} title="Legend" aria-label="Legend" onClick={() => setLegendOpen(!legendOpen)}>◧</button>
          </nav>
          <aside className={`csx-panel ${collapsed ? 'hide' : ''}`} aria-label="Controls">
            <div className="csx-head">
              <span className="logo" aria-hidden>TG</span><b>TerraGrade</b><span className="muted small">field grading</span>
              <button className="icon sq" aria-label="Collapse panel" onClick={() => setCollapsed(true)}>‹</button>
            </div>
            <div className="csx-scroll">
              {sec('map', 'Map', (
                <>
                  <div className="lbl">Go to</div>
                  <div className="goto">
                    <div className="goto-in">
                      <input aria-label="Go to" maxLength={200} placeholder="Town, county, address, or lat, long" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && onSearch()} />
                      {query && <button className="icon x" aria-label="Clear" onClick={() => { setQuery(''); setSugg([]); }}>×</button>}
                    </div>
                    <button onClick={onSearch}>Go</button>
                    {sugg.length > 0 && (
                      <ul className="sugg">{sugg.map((q) => <li key={q.name}><button onClick={() => { picked.current = q.name.split(',')[0]; setQuery(q.name.split(',')[0]); setSugg([]); setGoto({ lat: q.lat, lon: q.lon, z: q.zoom, bbox: q.bbox, key: Date.now() }); }}>{q.name}</button></li>)}</ul>
                    )}
                  </div>
                  <div className="lbl">Rendering</div>
                  <select className="full" value={rendering} onChange={(e) => setRendering(e.target.value as Rendering)}>
                    {RENDERINGS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}
                  </select>
                  <div className="lbl row-sb"><span>Lidar</span><span className="mono">{lidarOp > 0 ? `${Math.round(lidarOp * 100)}%` : 'off'}</span></div>
                  <input className="full" type="range" min={0} max={1} step={0.02} value={lidarOp} onChange={(e) => setLidarOp(+e.target.value)} />
                  <button className="sub-head" aria-expanded={sunOpen} onClick={() => setSunOpen(!sunOpen)}><span>Relief &amp; shadows</span><i className={sunOpen ? 'chev up' : 'chev r'} /></button>
                  {sunOpen && (
                    <div className="sun">
                      <div className="row-sb small"><span>Sun direction</span><span className="mono">{sun.azimuth}°</span></div>
                      <input className="full" type="range" min={0} max={359} value={sun.azimuth} onChange={(e) => setSun({ ...sun, azimuth: +e.target.value })} />
                      <div className="row-sb small"><span>Sun height</span><span className="mono">{sun.altitude}°</span></div>
                      <input className="full" type="range" min={5} max={85} value={sun.altitude} onChange={(e) => setSun({ ...sun, altitude: +e.target.value })} />
                      <div className="row-sb small"><span>Exaggeration</span><span className="mono">×{sun.exaggerate}</span></div>
                      <input className="full" type="range" min={1} max={30} value={sun.exaggerate} onChange={(e) => setSun({ ...sun, exaggerate: +e.target.value })} />
                    </div>
                  )}
                  <div className="lbl">Color range, {unitLbl}</div>
                  <div className="range-row">
                    <label className="stack"><span>Low</span><input type="number" step={U.sys === 'us' ? 1 : 0.5} value={+ft(lo).toFixed(1)} onChange={(e) => { setAutoFit(false); setRange([fromU(+e.target.value), hi]); }} /></label>
                    <label className="stack"><span>High</span><input type="number" step={U.sys === 'us' ? 1 : 0.5} value={+ft(hi).toFixed(1)} onChange={(e) => { setAutoFit(false); setRange([lo, fromU(+e.target.value)]); }} /></label>
                    <button className={autoFit ? 'on' : ''} title="Fit the colours to what is on screen, and keep fitting as you move" onClick={() => { setAutoFit(true); fitToView(); }}>Fit to view</button>
                  </div>
                  <div className="ramp-bar" />
                  <div className="row-sb small mono muted"><span>{ft(lo).toFixed(0)}</span><span>{ft(hi).toFixed(0)}</span></div>
                </>
              ))}

              {sec('tools', 'Tools', (
                <div className="tools">
                  <button className={mode === 'profile' ? 'on-out' : ''} onClick={() => { addingProfile.current = false; setProfileLine([]); setMode(mode === 'profile' ? 'none' : 'profile'); }}><span className="ti">⟋</span> Draw elevation profile</button>
                  <button className={mode === 'boundary' ? 'on-out' : ''} onClick={() => { setBoundary([]); setSectionLines([]); setMode('boundary'); setMsg(''); }}><span className="ti">⬚</span> Draw field area</button>
                  <label className="tool-file"><span className="ti">⇪</span> Import boundary<input type="file" accept=".kml,.geojson,.json,.zip" onChange={(e) => e.target.files?.[0] && onBoundaryFile(e.target.files[0])} /></label>
                  <label className="tool-file" title="Drone or lidar point cloud (LAS, LAZ) or a GeoTIFF DEM from a drone, survey or Bhuvan CartoDEM"><span className="ti">▦</span> Load elevation file<input type="file" accept=".tif,.tiff,.las,.laz" aria-label="Load elevation file" onChange={(e) => e.target.files?.[0] && onDemFile(e.target.files[0])} /></label>
                  {!closed && mode !== 'boundary' && <button onClick={() => { const s = sampleDataset(); setDs(s.ds); setBoundary(s.boundary); setSectionLines([]); setMode('none'); }}><span className="ti">◫</span> Load sample field</button>}
                </div>
              ))}

              {sec('offline', 'Offline in the field', (
                <div className="stack-v offline">
                  {!online && <p className="small warn-text">No signal. Fields saved below open and work fully; new fields and live lidar wait for signal.</p>}
                  {online && <p className="muted small">Save the open field while you have signal and it works with none: elevation, design, stakes and field mode, with map imagery over the field. Add TerraGrade to the phone's home screen (browser menu) so it opens without the browser.</p>}
                  <button className="primary" disabled={!fieldOk || !!offlineBusy || busy || ds.source === 'sample' || !online} title={ds.source === 'sample' ? 'The sample field is built in and already works offline' : !fieldOk ? 'Draw or open a field first' : ''} onClick={() => saveOffline(projectName.trim() || ds.name)}>{offlineBusy || `⬇ Save ${projectName.trim() || 'this field'} for offline`}</button>
                  {offline.length > 0 ? (
                    <ul className="projects">{offline.map((f) => (
                      <li key={f.name}><button className="link" onClick={() => openOffline(f)}>{f.name}</button> <span className="muted small">{(f.bytes / 1048576).toFixed(1)} MB · {new Date(f.savedAt).toLocaleDateString()}</span> <button className="link danger" onClick={() => removeOffline(f.name)}>Remove</button></li>
                    ))}</ul>
                  ) : <p className="muted small">No fields saved on this device yet.</p>}
                </div>
              ), offline.length ? <em className="sec-n">{offline.length}</em> : null)}

              {(closed || busy) && (
                <section className="sec field">
                  <div className="sec-head static"><span>Field</span><button className="info" title="Area, elevation range and relief of the field you drew" aria-label="About the field">i</button></div>
                  {busy ? (
                    <div className="sec-body"><div className="progress"><i /></div><p className="small muted">{loadNote || 'Downloading lidar…'}</p></div>
                  ) : !fieldOk ? (
                    <div className="sec-body load-fail">
                      <div className="field-big"><b className="mono">{fieldAcres}</b> <span>{U.areaUnit}</span></div>
                      <p className="small" title={loadFail?.err}><b>No elevation for this field yet.</b> {loadFail ? <>The download failed: {friendlyErr(loadFail.err)}.</> : 'It is outside the elevation loaded so far.'}</p>
                      <button className="blue big" onClick={() => retryLoad()}>↻ Download lidar again</button>
                      {centreLL && (inConus(centreLL[0], centreLL[1]) || inUsOther(centreLL[0], centreLL[1])) && <button onClick={() => retryLoad(['global'])}>Use worldwide terrain instead (not lidar)</button>}
                      <p className="small muted">Nothing is worked out until the field has its own ground heights, so no numbers here come from another place.</p>
                    </div>
                  ) : (
                    <div className="sec-body">
                      <div className="field-big"><b className="mono">{fieldAcres}</b> <span>{U.areaUnit}</span> <em>{U.elev(zs.min).replace(/ (ft|m)$/, '')} to {U.elev(zs.max)}</em></div>
                      <div className="muted small">{U.depth(zs.max - zs.min)} relief</div>
                      {coverage < 0.97 && <p className="small warn-text">{Math.round((1 - coverage) * 100)}% of the field has no elevation data (water, or outside the lidar); that part is left out.</p>}
                      {ds.source === 'global' && fallback && <p className="small warn-text">USGS lidar was not used ({friendlyErr(loadFail ? loadFail.err : fallback)}), so this is worldwide terrain. <button className="link" onClick={() => retryLoad(['3dep'])}>Try lidar again</button></p>}
                      <div className="tabs5" role="tablist">
                        {(['drainage', 'cutfill', 'levees', 'pond', 'tile'] as FieldTab[]).map((t) => (
                          <button key={t} role="tab" aria-selected={fieldTab === t} className={fieldTab === t ? 'on' : ''} onClick={() => goTab(t)}>{{ drainage: 'Drainage', cutfill: 'Cut / Fill', levees: 'Levees', pond: 'Pond', tile: 'Tile' }[t]}</button>
                        ))}
                      </div>

                      {fieldTab === 'drainage' && (
                        <div className="tabbody">
                          <p className="small muted">{flowStats ? `${flowStats.outlets} outlet${flowStats.outlets === 1 ? '' : 's'} · water stands on ${U.area(flowStats.wet)} ${U.areaUnit} (${U.vol(flowStats.vol)} ${U.volUnit})` : ''}</p>
                          <button className="blue big" aria-pressed={flowOn} onClick={() => setFlowOn(!flowOn)}>≋ {flowOn ? 'Stop flow' : 'Flow'}</button>
                          <div className="row-sb"><span className="small">Detail</span>
                            <select value={detail} onChange={(e) => setDetail(e.target.value as 'coarse' | 'normal' | 'fine')}><option value="coarse">Coarse</option><option value="normal">Normal</option><option value="fine">Fine</option></select>
                            <button className="info" title="How finely flow lines are traced: Fine shows small channels too">i</button></div>
                          <div className="row-sb"><span className="small">Watersheds</span>
                            <div className="seg2"><button className={!watershedOn ? 'on' : ''} onClick={() => setWatershedOn(false)}>Off</button><button className={watershedOn ? 'on' : ''} onClick={() => setWatershedOn(true)}>On</button></div>
                            <button className="info" title="Colours the field by which outlet each part drains to">i</button></div>
                          {watershedOn && sheds && <p className="small muted">{sheds.count} watersheds drain out of the field.</p>}
                          <div className="add4">
                            {(['ditch', 'dam', 'culvert', 'drain'] as const).map((k) => <button key={k} className={mode === k ? 'on' : ''} onClick={() => setMode(mode === k ? 'none' : k)}>+ {k[0].toUpperCase() + k.slice(1)}</button>)}
                          </div>
                          {edits.length > 0 && <div className="row-sb small"><span>{edits.length} change{edits.length > 1 ? 's' : ''} to the ground</span><span><button className="link" onClick={() => setEdits((e) => e.slice(0, -1))}>Undo</button> · <button className="link" onClick={() => setEdits([])}>Clear</button></span></div>}
                          {bigPonds.length > 0 && <ol className="ponds small">{bigPonds.slice(0, 5).map((q, n) => <li key={q.id}>P{n + 1}: {U.area(q.area)} {U.areaUnit}, up to {U.depth(q.maxDepth)}</li>)}</ol>}
                          <div className="row2">
                            <button className="blue" onClick={() => setTab('3d')}>⬡ View in 3D</button>
                            <button onClick={() => mask && save(`${fileBase}-drainage.geojson`, drainageGeoJson(g, drainage, mask, outlets, Math.max(4, (detail === 'coarse' ? 20000 : detail === 'fine' ? 1500 : 6000) / (g.cell * g.cell)), toLonLat, U.sys === 'us'), 'application/geo+json')}>Export drainage</button>
                          </div>
                          <button className="green" disabled={!design || !!drainBusy} title={design ? 'Rain on the existing ground and on the design, compared in a PDF' : 'Set up a design in Cut / Fill first'} onClick={exportDrainReport}>{drainBusy ? 'Working…' : '⇩ Before / after report (PDF)'}</button>
                          {drainBusy && <p className="small muted">{drainBusy}</p>}
                          {!drainBusy && design && <p className="small muted">2 in/h for an hour on {designKind === 'optimised' ? 'the optimised surface' : 'the plane design'} vs today's ground.</p>}
                        </div>
                      )}

                      {fieldTab === 'cutfill' && (
                        <div className="tabbody">
                          <button className={stakeOn ? 'primary wide' : 'wide'} onClick={() => { if (!stakeOn && window.innerWidth < 820) setCollapsed(true); setStakeOn(!stakeOn); }}>{stakeOn ? '■ Stop stake-out' : '📍 Stake out with GPS'}</button>
                          <button className="wide" disabled={!design} title="A link that opens this design in field mode on the operator's phone" onClick={shareJob}>🔗 Share job link</button>
                          <div className="seg2 wide" role="radiogroup" aria-label="Design type">
                            <button className={designKind === 'plane' ? 'on' : ''} onClick={() => setDesignKind('plane')}>Plane</button>
                            <button className={designKind === 'optimised' ? 'on' : ''} onClick={() => setDesignKind('optimised')}>Optimised</button>
                          </div>
                          <div className="cf2">
                            <div><span>Cut</span><b className="cut mono">{design ? U.vol(design.work.cut) : '—'}</b><em>{U.volUnit}</em></div>
                            <div><span>Fill</span><b className="fill mono">{design ? U.vol(design.work.fill) : '—'}</b><em>{U.volUnit}</em></div>
                          </div>
                          <table className="kv"><tbody>
                            <tr><th>Area</th><td className="mono">{fieldAcres} {U.areaUnit}</td></tr>
                            <tr><th>Cut per {U.sys === 'us' ? 'acre' : 'ha'}</th><td className="mono">{U.vol(cutPerArea)} {U.volUnit}/{U.sys === 'us' ? 'ac' : 'ha'}</td></tr>
                            <tr><th>Cut : fill</th><td className="mono">{ratio.toFixed(2)}</td></tr>
                            <tr><th>Max cut / fill</th><td className="mono">{design ? `${ft(design.work.maxCut).toFixed(2)} / ${ft(design.work.maxFill).toFixed(2)} ${unitLbl}` : '—'}</td></tr>
                            <tr><th>Error band (cut)</th><td className="mono">{bandText}</td></tr>
                          </tbody></table>
                          <button className="blue big" onClick={() => setTab('3d')}>⬡ View in 3D</button>
                          {designKind === 'plane' ? (<>
                          <div className="row">
                            <button className={`green grow ${slopeMode === 'best' ? '' : 'dim'}`} onClick={() => setSlopeMode('best')}>Best fit</button>
                            {slopeMode === 'fixed' && <button className="icon sq" title="Back to best fit" onClick={() => setSlopeMode('best')}>↶</button>}
                          </div>
                          <div className="range-row">
                            <label className="stack"><span>Slope %</span><input type="number" step={0.01} placeholder={multiBest ? 'per section' : ''} value={multiBest ? '' : +fallNow.pct.toFixed(3)} onChange={(e) => setSlopeHeading(+e.target.value, fallNow.hdg)} /></label>
                            <label className="stack"><span>Heading °</span><input type="number" step={1} placeholder={multiBest ? 'per section' : ''} value={multiBest ? '' : +fallNow.hdg.toFixed(1)} onChange={(e) => setSlopeHeading(fallNow.pct, +e.target.value)} /></label>
                          </div>
                          </>) : (<>
                          <div className="range-row">
                            <label className="stack"><span>Least fall %</span><input type="number" step={0.01} min={0} max={1} value={optMinPct} onChange={(e) => setOptMinPct(Math.min(1, Math.max(0, +e.target.value || 0)))} /></label>
                            <label className="stack"><span>Steepest %</span><input type="number" step={0.1} min={0.1} max={10} value={optMaxPct} onChange={(e) => setOptMaxPct(Math.min(10, Math.max(0.1, +e.target.value || 2)))} /></label>
                          </div>
                          <div className="row-sb"><span className="small">Smoothness</span>
                            <select value={optDetail} onChange={(e) => setOptDetail(e.target.value as 'fine' | 'normal' | 'smooth')}><option value="fine">Follows the ground</option><option value="normal">Normal</option><option value="smooth">Smooth</option></select>
                            <button className="info" title="How closely the design bends with the ground. Smoother is easier to build but moves more dirt.">i</button></div>
                          <div className="row-sb"><span className="small">Drains to</span>
                            <select value={optOutlet} onChange={(e) => setOptOutlet(e.target.value as 'edge' | 'lowest')}><option value="edge">Any field edge</option><option value="lowest">One outlet (lowest edge)</option></select>
                            <button className="info" title="Where water may leave. One outlet makes the whole field run to its lowest edge point, which usually needs more fill.">i</button></div>
                          {optRes?.r && <p className="small muted">Custom surface from {optRes.r.nodes} control points every {U.dist(optRes.r.spacing)}. Steepest {optRes.r.steepestPct.toFixed(2)}%, least fall {optRes.r.flattestPct.toFixed(2)}%. Every spot drains{optRes.r.outlet ? ' to one outlet' : ' to the field edge'}.</p>}
                          </>)}
                          <div className="row-sb"><span className="small">Cut : fill ratio</span><input type="number" step={0.05} min={0.5} max={3} value={ratio} onChange={(e) => setRatio(Math.min(3, Math.max(0.5, +e.target.value || 1)))} /></div>
                          <div className="row-sb"><span className="small">Contours</span>
                            <select value={interval} onChange={(e) => setIntervalM(+e.target.value)}>
                              {(U.sys === 'us' ? CONTOUR_US : CONTOUR_M).map((v) => <option key={v} value={v}>{U.sys === 'us' ? `${(v / 0.3048).toFixed(2)} ft` : `${Math.round(v * 100)} cm`}</option>)}
                            </select></div>
                          <div className="row-sb small"><label><input type="checkbox" checked={contExisting} onChange={(e) => setContExisting(e.target.checked)} /> Existing</label><label><input type="checkbox" checked={contDesign} onChange={(e) => setContDesign(e.target.checked)} /> Design</label></div>
                          {contExisting && tooDense && <p className="small muted">Existing contours are too dense at {U.depth(interval)}. Try a larger interval.</p>}
                          <div className="row-sb"><span className="small">For the grader</span>
                            <span className="row">
                              <button disabled={!design} onClick={() => { if (design) { const r = landXml(g, design.surface, tinStep, ds.epsg); save(`${fileBase}-design.xml`, r.xml, 'application/xml'); setMsg(`LandXML: ${fmt(r.points)} points, ${fmt(r.faces)} triangles.`); } }}>LandXML</button>
                              <button disabled={!design} onClick={exportDxf}>DXF</button>
                              <button disabled={!design} onClick={exportShp}>SHP</button>
                            </span></div>
                          {designRes.err && <p className="small warn">{designRes.err}</p>}
                          <button className="more" aria-expanded={progOpen} onClick={() => setProgOpen(!progOpen)}>{progOpen ? '▾' : '▸'} Progress check (after work){prog.result ? ` · ${Number.isFinite(prog.result.stats.pctAll) ? Math.round(prog.result.stats.pctAll * 100) : '—'}% done` : ''}</button>
                          {progOpen && design && <ProgressPanel pc={prog} shots={shots} U={U} zone={ds.zone} epsg={ds.epsg} fileBase={fileBase} busy={progBusy}
                            onMsg={setMsg} onSave={(n, d, t) => save(n, d, t)} onPdf={exportProgressPdf} toLonLat={(x, y) => utmToLonLat(x, y, ds.zone) as [number, number]} />}
                          <button className="more" onClick={() => setCfMore(!cfMore)}>{cfMore ? '▾' : '▸'} More options</button>
                          {cfMore && <div className="extras">          {P('sections', 'Sections', (
            <div className="stack-v">
              <p className="small">Draw lines across the field to split it. Each section gets its own plane.</p>
              <button className={mode === 'sections' ? 'on-out' : ''} disabled={designKind !== 'plane'} onClick={() => setMode(mode === 'sections' ? 'none' : 'sections')}>{mode === 'sections' ? 'Stop drawing' : '✎ Draw a split line'}</button>
              {designKind !== 'plane' && <p className="small muted">Sections are for plane designs. The optimised surface already bends to the ground.</p>}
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
                <button disabled={!stakeInfo} onClick={() => stakeInfo && save(`${fileBase}-stakes.csv`, stakesCsv(stakeInfo.stakes, (x, y) => utmToLonLat(x, y, ds.zone) as [number, number], ds.epsg, U.sys === 'us' ? 'ft' : 'cm'), 'text/csv')}>Stakes CSV</button>
              </div>
            </div>
          ), stakeInfo ? `${stakeInfo.stakes.length} stakes` : '')}
          {P('error', 'Error band', (
            <div className="stack-v">
              <label>Vertical error (RMSE, cm) <input type="number" min={1} max={50} value={Math.round(rmse * 100)} onChange={(e) => setRmse(Math.max(0.01, +e.target.value / 100))} /></label>
              <label>Error patch size (m) <input type="number" min={5} max={200} value={corrLen} onChange={(e) => setCorrLen(+e.target.value)} /></label>
              <p className="muted small">{optOpts ? 12 : 24} runs add lidar-like error (mostly in patches, some random), refit and rebalance, and report the 5th to 95th percentile of cut. The default comes from the lidar quality level.</p>
            </div>
          ))}
          {P('soilhaul', 'Soil and haul cost', (
            <div className="stack-v">
              <button disabled={!fieldOk || soilBusy} onClick={loadSoil}>{soilBusy ? 'Loading…' : 'Look up topsoil (SoilGrids, worldwide)'}</button>
              {soil && <p className="small">0-30 cm: clay {soil.clay.toFixed(0)}%, sand {soil.sand.toFixed(0)}%, silt {soil.silt.toFixed(0)}% ({textureClass(soil)}). 250 m map, so check on the ground.</p>}
              <label>Texture <select value={soilName} onChange={(e) => setSoilClass(e.target.value)}>
                <option value="">—</option>
                {TEXTURE_CLASSES.map((c) => <option key={c} value={c}>{c}</option>)}
              </select></label>
              {soilName && <p className="small">Suggested cut/fill ratio for {soilName.toLowerCase()}: <b>{suggestedRatio(soilName).toFixed(2)}</b>. <button className="link" onClick={() => setRatio(suggestedRatio(soilName))}>Use it</button></p>}
              <hr />
              <div className="row wrap">
                <label>Currency <select value={currency} onChange={(e) => setCurrency(e.target.value)}>{['$', '₹', '€', '£'].map((c) => <option key={c}>{c}</option>)}</select></label>
                {U.sys === 'us' ? (<>
                  <label>Machine yd³/hour <input type="number" min={1} value={Math.round(m3PerHour / YD3)} onChange={(e) => setM3PerHour(Math.max(1, +e.target.value) * YD3)} /></label>
                  <label>Cost per yd³ (first 328 ft) <input type="number" min={0} step={0.05} value={+(perM3 * YD3).toFixed(2)} onChange={(e) => setPerM3(Math.max(0, +e.target.value) / YD3)} /></label>
                  <label>Extra per yd³ per 328 ft <input type="number" min={0} step={0.05} value={+(per100m * YD3).toFixed(2)} onChange={(e) => setPer100m(Math.max(0, +e.target.value) / YD3)} /></label>
                </>) : (<>
                  <label>Machine m³/hour <input type="number" min={1} value={Math.round(m3PerHour)} onChange={(e) => setM3PerHour(Math.max(1, +e.target.value))} /></label>
                  <label>Cost per m³ (first 100 m) <input type="number" min={0} step={0.1} value={+perM3.toFixed(2)} onChange={(e) => setPerM3(Math.max(0, +e.target.value))} /></label>
                  <label>Extra per m³ per 100 m <input type="number" min={0} step={0.1} value={+per100m.toFixed(2)} onChange={(e) => setPer100m(Math.max(0, +e.target.value))} /></label>
                </>)}
              </div>
              {haulText && <p className="small">{haulText}.</p>}
              <p className="muted small">Rates are examples; enter your contractor's. Haul distance matches each {U.sys === 'us' ? '66 ft' : '20 m'} block of cut to the nearest fill.</p>
            </div>
          ))}
          {P('survey', 'Survey points', (
            <div className="stack-v">
              <p className="muted small">CSV with x,y,z or easting,northing,elevation (UTM metres), or lat,lon,elev. A point-id column is fine.</p>
              <label><input type="checkbox" checked={surveyFt} onChange={(e) => setSurveyFt(e.target.checked)} /> Values are in US feet</label>
              <label className="file">Compare with lidar <input type="file" accept=".csv,.txt" onChange={(e) => e.target.files?.[0] && onSurveyFile(e.target.files[0], false)} /></label>
              <label className="file">Use as the surface <input type="file" accept=".csv,.txt" onChange={(e) => e.target.files?.[0] && onSurveyFile(e.target.files[0], true)} /></label>
              <p className="muted small"><b>Your own elevation file.</b> A drone or lidar point cloud (LAS or LAZ: ground-classified points are used when present), or a GeoTIFF DEM from a drone, survey or Bhuvan CartoDEM in WGS84 lat/lon or UTM.</p>
              <label className="file">Load elevation file (LAS, LAZ, GeoTIFF) <input type="file" accept=".tif,.tiff,.las,.laz" onChange={(e) => e.target.files?.[0] && onDemFile(e.target.files[0])} /></label>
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
          {P('export', 'Export', (
            <div className="stack-v">
              <div className="row wrap">
                <button className="primary" disabled={!stakeInfo} onClick={exportPdf}>Cut sheet PDF</button>
                <button disabled={!mask} onClick={() => mask && save(`${fileBase}-cutfill.csv`, gridCsv(g, mask, design?.surface ?? null, ds.epsg), 'text/csv')}>Cell CSV</button>
                <button disabled={!closed} onClick={() => save(`${fileBase}-field.geojson`, boundaryGeoJson(boundary, toLonLat, summary), 'application/geo+json')}>GeoJSON</button>
              </div>
              <p className="small"><b>For grading machines</b></p>
              <label>LandXML point spacing (cells) <input type="number" min={1} max={50} value={tinStep} onChange={(e) => setTinStep(Math.max(1, +e.target.value))} /></label>
              <div className="row wrap">
                <button disabled={!design} onClick={() => { if (design) { const r = landXml(g, design.surface, tinStep, ds.epsg); save(`${fileBase}-design.xml`, r.xml, 'application/xml'); setMsg(`LandXML: ${fmt(r.points)} points, ${fmt(r.faces)} triangles.`); } }}>Design surface (LandXML)</button>
                <button disabled={!design} onClick={() => design && save(`${fileBase}-design.asc`, asciiGrid(g, design.surface))}>Design grid (.asc)</button>
                <button disabled={!cutfill} onClick={() => cutfill && save(`${fileBase}-cutfill.asc`, asciiGrid(g, cutfill.map((v) => -v)))}>Cut/fill grid (.asc)</button>
                <button disabled={!design || !design.planes.length} title={design && !design.planes.length ? 'An optimised surface is not a plane: use LandXML or DXF' : ''} onClick={() => design && save(`${fileBase}-laser-setup.txt`, laserSheet(design.planes, ds.epsg, projectName || ds.name, U.sys === 'us'))}>Laser setup sheet</button>
                <button disabled={!design} onClick={exportDxf}>Design DXF</button>
                <button disabled={!design} onClick={exportShp}>Shapefiles (.zip)</button>
              </div>
              <p className="muted small">Trimble Field Level II .gps files use a closed format with no public spec, so TerraGrade does not write them. Load the LandXML or DXF into Trimble Business Center or WM-Form and send it to the display from there.</p>
              <p className="muted small">LandXML loads into Trimble, Topcon, Leica and most CAD tools (set the project to EPSG:{ds.epsg}). Grids are positive for cut.</p>
            </div>
          ))}
          {P('projects', 'Projects', (
            <div className="stack-v">
              <div className="row">
                <input aria-label="Project name" maxLength={100} placeholder="Project name" value={projectName} onChange={(e) => setProjectName(e.target.value)} />
                <button className="primary" disabled={!closed || !projectName.trim()} onClick={() => saveCurrent(projectName.trim())}>Save</button>
              </div>
              {projects.length ? (
                <ul className="projects">{projects.map((pr) => (
                  <li key={pr.name}><button className="link" onClick={() => openProject(pr)}>{pr.name}</button> <span className="muted small">{new Date(pr.savedAt).toLocaleDateString()}</span> <button className="link danger" onClick={() => setProjects(deleteProject(pr.name))}>Delete</button></li>
                ))}</ul>
              ) : <p className="muted small">Saved projects stay in this browser. Elevation reloads when you open one.</p>}
              <button disabled={!design || !fieldOk} title="A link that opens this design in field mode on the operator's phone" onClick={shareJob}>🔗 Share job link with an operator</button>
            </div>
          ), projects.length ? `${projects.length} saved` : '')}
          <p className="credits">Elevation: USGS 3DEP, NRCan HRDEM, AWS Terrain Tiles. Imagery: Esri or USGS. Soil: ISRIC SoilGrids (CC BY 4.0). Search: OpenStreetMap. Planning estimates only; check with a survey before moving dirt.</p>
</div>}
                        </div>
                      )}

                      {fieldTab === 'levees' && (
                        <div className="tabbody">
                          <div className="seg2 wide"><button className={leveeStyle === 'curved' ? 'on' : ''} onClick={() => setLeveeStyle('curved')}>Curved</button><button className={leveeStyle === 'straight' ? 'on' : ''} onClick={() => setLeveeStyle('straight')}>Straight</button></div>
                          <div className="row-sb small"><span>Drop between levees</span><span className="mono">{U.sys === 'us' ? `${(leveeDrop / 0.3048).toFixed(2)} ft` : `${Math.round(leveeDrop * 100)} cm`}</span></div>
                          <input className="full" type="range" min={0.03} max={0.6096} step={0.00762} value={leveeDrop} onChange={(e) => setLeveeDrop(+e.target.value)} />
                          {leveeTooMany ? <p className="small muted">{`This field falls ${U.depth(zs.max - zs.min)}, which is too much for levees ${U.depth(leveeDrop)} apart. Raise the drop between levees.`}</p>
                            : levees.length ? (<>
                              <div className="big-line"><b className="mono">{levees.length}</b> levees <b className="mono">{longDist(leveeLen, U)}</b> total</div>
                              {paddy && <div className="big-line sm"><b className="mono">{paddy.count}</b> paddies · {U.area(paddy.avgArea)} {U.areaUnit} avg</div>}
                              {leveeSteep && <p className="small warn-text">This field falls {U.depth(zs.max - zs.min)}: that many levees is a lot of dirt work. Rice paddies suit flatter ground.</p>}
                            </>) : <p className="small muted">Laying out levees…</p>}
                          <button className={`green big ${mode === 'well' ? 'on-out' : ''}`} onClick={() => setMode(mode === 'well' ? 'none' : 'well')}>{mode === 'well' ? 'Tap the map where the well is' : well ? '✎ Move the well' : '✎ Mark the well'}</button>
                          {well && <p className="small muted">{(() => { const z = sample(g, well[0], well[1]); return Number.isNaN(z) ? 'Well marked off the loaded ground.' : `Well marked at ${U.elev(z)}${z < (zs.min + zs.max) / 2 ? '. That is in the lower half of the field, so the paddies above it need water piped uphill.' : '. Water runs from it down through the paddies.'}`; })()}</p>}
                          <button className="more" onClick={() => setLeveeMore(!leveeMore)}>{leveeMore ? '▾' : '▸'} More options</button>
                          {leveeMore && (
                            <div className="stack-v">
                              <label>Along <select value={leveeSrc} onChange={(e) => setLeveeSrc(e.target.value as 'design' | 'existing')}><option value="existing">existing ground</option><option value="design" disabled={!design}>graded surface</option></select></label>
                              <button disabled={!levees.length} onClick={() => save(`${fileBase}-levees.kml`, leveesKml(levees, toLonLat), 'application/vnd.google-earth.kml+xml')}>Levees KML</button>
                            </div>
                          )}
                          <div className="row">
                            <button className="blue grow" onClick={() => setTab('3d')}>⬡ View in 3D</button>
                            <button className="grow" disabled={!levees.length} onClick={() => save(`${fileBase}-levees.geojson`, leveesGeoJson(levees, toLonLat, U.sys === 'us' ? 'ft' : 'm'), 'application/geo+json')}>Export levees</button>
                          </div>
                        </div>
                      )}

                      {fieldTab === 'pond' && (
                        <div className="tabbody">
                          <div className="seg2 wide"><button className={pondType === 'ring' ? 'on' : ''} onClick={() => { setPondType('ring'); setPondLine([]); }}>Ring dam</button><button className={pondType === 'valley' ? 'on' : ''} onClick={() => { setPondType('valley'); setPondLine([]); }}>Valley dam</button></div>
                          <button className="green big" onClick={() => { setPondLine([]); setMode(mode === 'pond' ? 'none' : 'pond'); }}>{mode === 'pond' ? 'Cancel' : pondType === 'valley' ? 'Draw the dam' : 'Draw the ring'}</button>
                          <p className="small muted center">Estimate only. Dams and big reservoirs need engineering and often a state permit.</p>
              <button className="more" onClick={() => setPondMore(!pondMore)}>{pondMore ? '▾' : '▸'} More options</button>
              {pondMore && <div className="row wrap">
                {pondType === 'valley'
                  ? <label>Dam height <input type="number" min={0.5} step={0.5} value={+(U.sys === 'us' ? damHeight / 0.3048 : damHeight).toFixed(1)} onChange={(e) => setDamHeight(U.toMetres(+e.target.value || 1))} /> {U.distUnit}</label>
                  : <label>Dig depth <input type="number" min={0.3} step={0.5} value={+(U.sys === 'us' ? pitDig / 0.3048 : pitDig).toFixed(1)} onChange={(e) => setPitDig(U.toMetres(+e.target.value || 1))} /> {U.distUnit}</label>}
                <label>Top width <input type="number" min={1} step={1} value={+(U.sys === 'us' ? damTop / 0.3048 : damTop).toFixed(1)} onChange={(e) => setDamTop(U.toMetres(+e.target.value || 3))} /> {U.distUnit}</label>
                <label>Side slope <input type="number" min={1} max={6} step={0.5} value={damSlope} onChange={(e) => setDamSlope(+e.target.value || 3)} /> : 1</label>
                <label>Freeboard <input type="number" min={0} step={0.5} value={+(U.sys === 'us' ? freeboard / 0.3048 : freeboard).toFixed(1)} onChange={(e) => setFreeboard(U.toMetres(+e.target.value))} /> {U.distUnit}</label>
              </div>}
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
              
                          {pondLine.length > 0 && <button className="danger-out" onClick={() => setPondLine([])}>{pondType === 'ring' ? 'Clear reservoir' : 'Clear dam'}</button>}
                        </div>
                      )}

                      {fieldTab === 'tile' && (
                        <div className="tabbody">
                          <div className="seg4">
                            {(['parallel', 'herringbone', 'targeted', 'custom'] as const).map((t) => <button key={t} className={tilePattern === t ? 'on' : ''} onClick={() => { setTilePattern(t); if (t !== 'custom') { setTileEditing(false); setMode('none'); } }}>{t[0].toUpperCase() + t.slice(1)}</button>)}
                          </div>
                          <button className={tileEditing ? 'on-out' : ''} onClick={() => { if (tileEditing) { setTileEditing(false); setMode('none'); } else { setTilePattern('custom'); setTileEditing(true); setMode('none'); } }}>✎ {tileEditing ? 'Done editing' : 'Edit this layout'}</button>
                          <div className="row-sb"><span className="small">Soil</span>
                            <select className="grow" value={tileSoil} onChange={(e) => { setTileSoil(e.target.value); setTileSpacing((SOIL_SPACING_FT[e.target.value] ?? 90) * 0.3048); }}>
                              {Object.keys(SOIL_SPACING_FT).map((k) => <option key={k}>{k}</option>)}
                            </select></div>
                          <div className="row-sb small"><span>Spacing</span><span className="mono">{U.dist(tileSpacing)} · {spacingQuality(tileSpacing / 0.3048, tileSoil)}</span></div>
                          <input className="full" type="range" min={20 * 0.3048} max={200 * 0.3048} step={5 * 0.3048} value={tileSpacing} onChange={(e) => setTileSpacing(+e.target.value)} />
                          {(tilePattern === 'targeted' || tilePattern === 'custom') && <>
                            <div className="row-sb small"><span>Coverage</span><span className="mono">{tileCover < 0.25 ? 'Main draws' : tileCover < 0.5 ? 'More draws' : tileCover < 0.8 ? 'Most draws' : 'Every draw'}</span></div>
                            <input className="full" type="range" min={0} max={1} step={0.02} value={tileCover} onChange={(e) => setTileCover(+e.target.value)} aria-label="Coverage: how many draws get tile" />
                          </>}
                          {tile && tileMoney ? (
                            <>
                              <div className="big-line"><b className="mono">{longDist(tileTotalLen, U)}</b> of tile <b className="mono">{tile.lines}</b> {tilePattern === 'parallel' || tilePattern === 'herringbone' ? 'laterals' : 'lines'}</div>
                              <div className="big-line sm"><b className="mono">{money(tileMoney.total)}</b> · {currency}{fmt(tileMoney.total / Math.max(1e-9, U.sys === 'us' ? area / 4046.8564 : area / 1e4))}/{U.areaUnit} <button className="info" title={`Pipe at the example prices per size, plus ${currency}${tileInstall.toFixed(2)}/ft to install. Change them under More options.`}>i</button></div>
                              <div className="sizes">{tileSizes.map(([sz, m]) => <span key={sz}><i style={{ background: TILE_COLOURS[sz] ?? '#fff' }} />{sz}" {longDist(m, U)}</span>)}</div>
                              {tile.deepShare > 0.005 && <div className="warn-row"><i />{Math.round(tile.deepShare * 100)}% deeper than {U.sys === 'us' ? '6.5 ft' : '2 m'}</div>}
                              {tile.loose > 0 && <div className="warn-row"><i />{tile.loose} {tile.loose === 1 ? "main doesn't" : "mains don't"} touch an outlet or main</div>}
                              {drying && (
                                <div className="rain-box">
                                  <div className="row-sb">
                                    <button className="play" aria-label={rainPlay ? 'Pause' : 'Play'} onClick={() => { if (rainHour >= rainMax) setRainHour(0); setRainPlay(!rainPlay); }}>{rainPlay ? '❚❚' : '▶'}</button>
                                    <div className="grow">
                                      <div className="row-sb small"><span>After a big rain</span><span className="mono">{hrs(rainHour)}</span></div>
                                      <input className="full" type="range" min={0} max={rainMax} step={1} value={rainHour} onChange={(e) => { setRainPlay(false); setRainHour(+e.target.value); }} aria-label="Hours after the rain" />
                                    </div>
                                  </div>
                                  <div className="seg2 wide"><button className={rainTile ? 'on' : ''} onClick={() => setRainTile(true)}>With tile</button><button className={!rainTile ? 'on' : ''} onClick={() => setRainTile(false)}>Without</button></div>
                                  <p className="small">Tiled ground dries in <b>{hrs(drying.tiledHours)}</b> · <b>{hrs(drying.noTileHours)}</b> with no tile · tile covers {Math.round(drying.cover * 100)}% <button className="info" title={`Time for the water table to drop a foot below the surface. ${tileSoil} gives up about ${Math.round((DRAINABLE[tileSoil] ?? 0.07) * 100)}% of its volume as it drains; with no tile only evaporation and seepage take it (about 1/8 in a day), with tile the pipe also takes your drainage coefficient, out to half the spacing either side.`}>i</button></p>
                                </div>
                              )}
                            </>
                          ) : <p className="small muted">{tilePattern === 'custom' ? 'Press Edit this layout and draw a main, or pick Targeted.' : 'No draw here drains enough of the field for tile. Move Coverage right.'}</p>}
                          <button className="more" onClick={() => setTileMore(!tileMore)}>{tileMore ? '▾' : '▸'} More options</button>
                          {tileMore && (
                            <div className="stack-v">
                              <label>Depth <input type="number" min={1} step={0.5} value={+ft(tileDepth).toFixed(1)} onChange={(e) => setTileDepth(fromU(Math.max(0.3, +e.target.value || 3)))} /> {unitLbl}</label>
                              <label>Min grade <input type="number" min={0.05} step={0.05} value={tileGrade} onChange={(e) => setTileGrade(Math.max(0.02, +e.target.value || 0.1))} /> %</label>
                              <label>Drainage coefficient <select value={tileDc} onChange={(e) => setTileDc(+e.target.value)}>{[[6.4, '1/4 in/day'], [9.5, '3/8 in/day'], [12.7, '1/2 in/day'], [19, '3/4 in/day'], [25.4, '1 in/day']].map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select></label>
                              <label>Laterals <select value={tileLat} onChange={(e) => setTileLat(+e.target.value)}>{[3, 4, 5, 6].map((v) => <option key={v} value={v}>{v}"</option>)}</select></label>
                              <label>Install {currency}<input type="number" min={0} step={0.1} value={tileInstall} onChange={(e) => setTileInstall(Math.max(0, +e.target.value))} />/ft</label>
                              {tile && <p className="small muted">Outlet flow {U.sys === 'us' ? `${(tile.peakFlow * 35.3147).toFixed(2)} cfs` : `${(tile.peakFlow * 1000).toFixed(1)} L/s`}, invert {U.depth(Math.max(0, sample(g, tile.outlet[0], tile.outlet[1]) - tile.outletInvert))} below ground.</p>}
                            </div>
                          )}
                          <div className="row2">
                            <button className="blue" onClick={() => setTab('3d')}>⬡ View in 3D</button>
                            <button disabled={!tile} onClick={() => tile && save(`${fileBase}-tile.geojson`, tileGeoJson(tile, toLonLat), 'application/geo+json')}>Export tile</button>
                          </div>
                          <p className="small muted">An idea to talk over with a drainage contractor, not a design to install from. Soil and spacing are general rules of thumb.</p>
                        </div>
                      )}
                      <button className="danger-out" onClick={() => { setBoundary([]); setSectionLines([]); setMode('none'); setSurvey([]); setSurveyCmp(null); setMsg(''); }}>Clear area</button>
                    </div>
                  )}
                </section>
              )}

              {quality && sec('quality', 'Data quality', (
                <div className="dq-body">
                  <ul className="dq-list">
                    {quality.items.map((it) => (
                      <li key={it.label} className={it.level}>
                        <i aria-hidden="true" />
                        <div><span className="small muted">{it.label}</span><b className="small">{it.value}</b>{it.note && <em className="small">{it.note}</em>}</div>
                      </li>
                    ))}
                  </ul>
                  {!band && bandBusy && <p className="small muted">Working out the yardage error…</p>}
                  <p className="small">{quality.advice}</p>
                </div>
              ), <b className={`dq-badge ${quality.rating.toLowerCase()}`}>{quality.rating}</b>)}

              {sec('layers', 'Layers', (
                <div className="checks">
                  <label><input type="checkbox" checked={blend} onChange={(e) => setBlend(e.target.checked)} /> Blend into imagery</label>
                  <label><input type="checkbox" checked={satellite} onChange={(e) => setSatellite(e.target.checked)} /> Satellite imagery</label>
                  <label><input type="checkbox" checked={lidarLayerOn} onChange={(e) => { setLidarLayerOn(e.target.checked); if (e.target.checked && lidarOp === 0) setLidarOp(0.7); }} /> Lidar layer</label>
                  <label><input type="checkbox" checked={counties} onChange={(e) => setCounties(e.target.checked)} /> County lines</label>
                  <label><input type="checkbox" checked={roads} onChange={(e) => setRoads(e.target.checked)} /> Roads &amp; labels</label>
                </div>
              ))}
              <div className="csx-foot">
                <button className="link-plain" onClick={() => setHelp(!help)}>Help &amp; data sources <span className="info">i</span></button>
                <button className="ver" aria-expanded={news} onClick={() => setNews(!news)}>v5.1 · What's new</button>
              </div>
              {news && (
                <ul className="small muted help news">
                  <li><b>Big fields load.</b> Lidar comes down in pieces with progress and retries; if it fails you are told why and can try again.</li>
                  <li><b>Elevation profile.</b> Distance, fall, grade per leg and a design line along the bottom of the map.</li>
                  <li><b>Drainage.</b> Outlets with acres drained, standing water, animated flow and a drainage export.</li>
                  <li><b>Tile.</b> Targeted network to one outlet, hand edits, sizes, cost and a drying-after-rain playback.</li>
                  <li><b>3D.</b> Imagery on the ground, soil sides, sensible height stretch and video recording.</li>
                </ul>
              )}
              {help && <p className="small muted help">Elevation: USGS 3DEP lidar (US), NRCan HRDEM (Canada), AWS Terrain Tiles elsewhere. Imagery: Esri World Imagery. County lines: US Census TIGERweb. Search: OpenStreetMap Nominatim. Soil: ISRIC SoilGrids. Planning estimates only; check with a survey before moving dirt. Click the map to pin a height, right-click to clear pins.</p>}
              {msg && <div className="note-msg" role="status">{msg} <button className="link" onClick={() => setMsg('')}>OK</button></div>}
            </div>
          </aside>

          {farmOpen && (
            <FarmView rows={farmRows} U={U} current={projects.some((q) => q.name === projectName) ? projectName : ''} hover={farmHover} onHover={setFarmHover}
              onZoom={zoomFarm} onFitAll={fitFarm} onClose={() => setFarmOpen(false)}
              onOpen={(n) => { const pr = projects.find((q) => q.name === n); if (pr) openProject(pr); }}
              onDelete={(n) => setProjects(deleteProject(n))}
              onCsv={() => save('farm-fields.csv', farmCsv(farmRows, U), 'text/csv')}
              onSave={closed ? saveCurrent : null} defaultName={projectName || `Field ${projects.length + 1}`} />
          )}
          {fieldOk && legendOpen && <LegendCard layer={layer} rendering={rendering} lo={lo} hi={hi} cfRange={cfRange} U={U} design={design} progress={progOnMap ? prog.result!.stats : null} ratio={ratio} fall={fallNow} interval={interval} sheds={sheds?.count ?? 0} onClose={() => setLegendOpen(false)} custom={designKind === 'optimised' && optRes?.r ? `optimised, least fall ${optRes.r.flattestPct.toFixed(2)}%` : multiBest && design ? `${design.n} sections, each its own plane` : undefined} />}
          {fieldOk && !legendOpen && <button className="legend-open" onClick={() => setLegendOpen(true)}>Legend ‹</button>}
          {!fieldOk && lidarOp > 0 && lidarLayerOn && <LegendCard layer="elevation" rendering={rendering} lo={lo} hi={hi} cfRange={cfRange} U={U} design={null} ratio={ratio} fall={fallNow} interval={interval} sheds={0} onClose={() => setLidarOp(0)} />}

          {closed && (
            <div className="op-pill">
              <span>{layer === 'cutfill' ? 'Cut/fill' : 'Elevation'}</span>
              <input type="range" min={0} max={1} step={0.02} value={fieldOp} onChange={(e) => setFieldOp(+e.target.value)} />
              <b className="mono">{Math.round(fieldOp * 100)}%</b>
            </div>
          )}
          {stakeOn && (() => {
            let body: React.ReactNode;
            if (!gps) body = <div className="so-msg">{gpsErr || 'Waiting for a GPS fix…'}</div>;
            else {
              const raw = lonLatToUtm(gps.lon, gps.lat, ds.zone);
              const av = smooth ? averageFix(fixes.current) : null;
              const [x, y] = av ? [av.x, av.y] : raw;
              const acc = av ? av.acc : gps.acc;
              const lidarZ = sample(g, x, y);
              const rf = rcvLive ? rcvFix! : null;
              const rtk = !!rf && (rf.kind === 'rtk-fixed' || rf.kind === 'rtk-float');
              const rcvZ = rf && Number.isFinite(rf.alt) ? receiverGround(rf, antennaH) : NaN;
              const useRcvZ = rtk && htShift != null && Number.isFinite(rcvZ);
              const ground = useRcvZ && !Number.isNaN(lidarZ) ? rcvZ + htShift! : lidarZ;
              const des = design ? sample({ ...g, z: design.surface }, x, y) : NaN;
              const inField = closed && pointInPolygon(x, y, boundary);
              const d = ground - des;
              const tgt = stakeInfo ? findStake(stakeInfo.stakes, x, y, target || undefined) : null;
              const record = () => {
                const [lon, lat] = utmToLonLat(x, y, ds.zone);
                const near = stakeInfo ? findStake(stakeInfo.stakes, x, y) : null;
                // receiver: its own ground height under the pole (antenna removed, not lidar-matched; the progress check finds its own datum shift)
                const hz = rf && Number.isFinite(rcvZ) ? { z: rcvZ, acc: rf.vacc } : averageHeight(heights.current);
                setShots((l) => [...l, {
                  n: l.length + 1, t: Date.now(), lat, lon, x, y, acc, ground, design: des, stake: near && near.dist < stakeSpacing / 2 ? near.stake.id : undefined,
                  z: hz?.z, zAcc: hz?.acc,
                  fix: rf ? rf.kind : 'phone', rcvGround: rf && Number.isFinite(rcvZ) ? rcvZ + (htShift ?? 0) : undefined, antenna: rf ? antennaH : undefined, lidar: lidarZ,
                }]);
              };
              const matchHere = () => {
                setHtMatch((l) => [...l, lidarZ - rcvZ]);
                setMsg(htMatch.length ? `Height matched at ${htMatch.length + 1} spots. Cut/fill now uses the receiver's heights.` : 'Receiver heights matched to the lidar here. Cut/fill now uses the receiver. Match a few more spots across the field to average out lidar error.');
              };
              const spread = htMatch.length > 1 ? Math.max(...htMatch) - Math.min(...htMatch) : 0;
              body = <>
                {!inField || Number.isNaN(ground)
                  ? <div className="so-msg">You are outside the field{centre ? ` · ${U.dist(Math.hypot(x - centre[0], y - centre[1]))} from its centre` : ''}</div>
                  : <>
                      {Number.isNaN(des) ? <div className="so-big">{U.elev(ground)}</div>
                        : Math.abs(d) < 0.015 ? <div className="so-big ongrade">ON GRADE</div>
                        : <div className={`so-big ${d >= 0 ? 'cut' : 'fill'}`}>{d >= 0 ? 'CUT' : 'FILL'} {U.depth(Math.abs(d))}</div>}
                      <div className="so-row"><span>{useRcvZ ? 'Ground (receiver)' : 'Ground'} <b>{U.elev(ground)}</b></span>{!Number.isNaN(des) && <span>Design <b>{U.elev(des)}</b></span>}</div>
                      {rtk && Number.isFinite(rcvZ) && (
                        <div className="so-ht">
                          {useRcvZ
                            ? <span>Heights from receiver, matched at {htMatch.length} spot{htMatch.length > 1 ? 's' : ''}{htMatch.length > 1 ? ` (spread ${accText(spread, U)})` : ''} · lidar here {U.elev(lidarZ)}</span>
                            : <span>Cut/fill uses lidar (±10 cm or so). Match the receiver to it on flat, untouched ground to grade from the receiver.</span>}
                          <span className="row">
                            <button disabled={rf!.kind !== 'rtk-fixed'} title={rf!.kind !== 'rtk-fixed' ? 'Wait for RTK fixed' : 'Use this spot to tie receiver heights to the lidar'} onClick={matchHere}>{useRcvZ ? 'Match here too' : 'Match heights here'}</button>
                            {useRcvZ && <button className="link" onClick={() => setHtMatch([])}>Use lidar</button>}
                          </span>
                        </div>
                      )}
                    </>}
                {tgt && (
                  <div className="so-nav">
                    <span className="so-arrow" style={{ transform: `rotate(${tgt.bearing}deg)` }} aria-hidden>↑</span>
                    <span>{tgt.dist < Math.max(1, acc) ? <b>At stake {tgt.stake.id}</b> : <>Stake <b>{tgt.stake.id}</b> {U.dist(tgt.dist)} {compass(tgt.bearing)}</>}
                      <small> · {tgt.stake.cut >= 0 ? 'cut' : 'fill'} {U.depth(Math.abs(tgt.stake.cut))}</small></span>
                    <select value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Stake to walk to">
                      <option value="">Auto</option>
                      {stakeInfo!.stakes.map((s) => <option key={s.id} value={s.id}>{s.id}</option>)}
                    </select>
                  </div>
                )}
                <div className="so-btns">
                  <button className="primary" onClick={record}>Record point</button>
                  <button disabled={!shots.length} onClick={() => save(`${fileBase}-field-points.csv`, shotsCsv(shots, ds.epsg), 'text/csv')}>Save {shots.length || ''} CSV</button>
                </div>
              </>;
            }
            return (
              <div className="stakeout field-mode" role="status" aria-live="polite">
                {job && (
                  <div className="so-job">
                    <span>Job <b>{job.name}</b>{job.savedAt ? ` · shared ${new Date(job.savedAt).toLocaleDateString()}` : ''}{pinned?.planes.length ? ' · designer\'s grades' : ''}</span>
                    {drift > 0.05 && <small className="warn-text">This phone's ground heights give {U.vol(design!.work.cut)} {U.volUnit} of cut; the designer had {U.vol(job.check!.cut)} ({Math.round(drift * 100)}% apart{job.check!.source !== ds.source ? `, ${SOURCE_NAME[job.check!.source] ?? job.check!.source} there, ${SOURCE_NAME[ds.source]} here` : ''}). Check a few stakes before you trust it.</small>}
                  </div>
                )}
                {body}
                <div className="so-foot">
                  <span>{gps ? <>
                    {rcvLive && rcvFix ? <b className={`fixq fix-${rcvFix.kind}`}>{FIX_LABEL[rcvFix.kind]}</b> : <b className={`fixq ${gps.acc <= 0.1 ? 'fix-rtk-fixed' : 'fix-phone'}`}>{rcvName ? 'Phone GPS (receiver silent)' : gps.acc <= 0.1 ? 'External GPS' : 'Phone GPS'}</b>}
                    {` ±${accText(rcvLive && rcvFix ? rcvFix.acc : gps.acc, U)}`}
                    {rcvLive && rcvFix ? ` · ${rcvFix.sats} sats${Number.isFinite(rcvFix.age) ? ` · corr ${rcvFix.age.toFixed(0)} s` : ''}` : ''}
                    {smooth && fixes.current.length > 1 ? ' · averaged' : ''}
                    {!rcvLive && gps.acc > 5 ? ' · find spots, not set grade' : ''}
                    {rcvLive && rcvFix && rcvFix.kind === 'rtk-float' ? ' · float: not grade-ready yet' : ''}
                    {rcvLive && rcvFix && rcvFix.kind !== 'rtk-fixed' && rcvFix.kind !== 'rtk-float' ? ' · no RTK corrections' : ''}
                    {!rcvLive ? (heights.current.length ? ` · height ±${accText(averageHeight(heights.current)?.acc ?? NaN, U)}` : ' · no height') : ''}
                  </> : ''}</span>
                  <span className="row">
                    <label><input type="checkbox" checked={smooth} onChange={(e) => setSmooth(e.target.checked)} /> Average</label>
                    <label><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Follow</label>
                    <button className="link" onClick={() => setRcvOpen((v) => !v)} aria-expanded={rcvOpen}>{rcvName ? 'Receiver ▾' : 'RTK receiver ▸'}</button>
                    <button className="link" onClick={() => setStakeOn(false)}>Stop</button>
                  </span>
                </div>
                {rcvOpen && (() => {
                  const sup = receiverSupport();
                  const toM = (v: number) => (U.sys === 'us' ? v * 0.3048 : v);
                  const fromM = (m: number) => (U.sys === 'us' ? m / 0.3048 : m);
                  return (
                    <div className="rcv-panel">
                      {rcvName ? (
                        <div className="row-sb">
                          <span><b>{rcvName}</b>{rcvFix ? <> · {FIX_LABEL[rcvFix.kind]}{rcvFix.kind !== 'none' && ` ±${accText(rcvFix.acc, U)} · ${rcvFix.sats} sats${rcvFix.fromGst ? '' : ' (est.)'}`}</> : ' · no data yet'}</span>
                          <button onClick={unlinkReceiver}>Disconnect</button>
                        </div>
                      ) : (
                        <>
                          <div className="row2">
                            <button className="primary" disabled={rcvBusy || !sup.serial} onClick={() => linkReceiver('serial')} title="Emlid Reach and most receivers: pair it in the phone's Bluetooth settings first. Also USB on a laptop.">Bluetooth / USB</button>
                            <button disabled={rcvBusy || !sup.ble} onClick={() => linkReceiver('ble')} title="Receivers with a Bluetooth LE serial bridge (e.g. ArduSimple BT/BLE)">Bluetooth LE</button>
                          </div>
                          {!sup.serial && !sup.ble && <p className="small warn-text">This browser can't talk to a receiver directly (Safari and iPhone can't). Use Chrome on Android or a laptop, or let the receiver's app feed the phone's location (Android mock location); it then shows here as External GPS.</p>}
                          <label className="small">USB baud <select value={baud} onChange={(e) => setBaud(+e.target.value)}>{[9600, 38400, 57600, 115200, 230400, 460800].map((b) => <option key={b} value={b}>{b}</option>)}</select></label>
                        </>
                      )}
                      <label className="small">Antenna height (ground to antenna phase centre) <input type="number" step={U.sys === 'us' ? 0.01 : 0.001} min={0} max={10} value={+fromM(antennaH).toFixed(3)} onChange={(e) => { const v = parseFloat(e.target.value); if (Number.isFinite(v) && v >= 0) setAntennaH(toM(v)); }} /> {U.sys === 'us' ? 'ft' : 'm'}</label>
                      {rcvErr && <p className="small warn-text">{rcvErr}</p>}
                      <p className="small muted">The receiver needs its own RTK corrections (base station, NTRIP in its app, or LoRa). Set it to send NMEA GGA (and GST for real accuracy figures) at 1–10 Hz. If it drops, field mode goes back to phone GPS.</p>
                    </div>
                  );
                })()}
              </div>
            );
          })()}
          {share && (
            <div className="share-dlg" role="dialog" aria-modal="true" aria-label="Share job link" onClick={(e) => { if (e.target === e.currentTarget) setShare(null); }}>
              <div className="share-box">
                <div className="row-sb"><b>Share {share.name}</b><button className="icon" aria-label="Close" onClick={() => setShare(null)}>✕</button></div>
                <p className="small muted">The operator opens this on their phone and lands in field mode on this design: the outline, sections, grades and stake grid. Ground heights download on the phone, so it needs signal the first time.</p>
                {share.qr ? (
                  <svg className="share-qr" viewBox={`-4 -4 ${share.qr.length + 8} ${share.qr.length + 8}`} role="img" aria-label="QR code of the job link" shapeRendering="crispEdges">
                    <rect x={-4} y={-4} width={share.qr.length + 8} height={share.qr.length + 8} fill="#fff" />
                    <path d={qrPath(share.qr)} fill="#000" />
                  </svg>
                ) : <p className="small warn-text">This field's outline is too detailed for a QR code ({share.url.length.toLocaleString()} characters). Send the link instead.</p>}
                <input className="share-url" readOnly value={share.url} aria-label="Job link" onFocus={(e) => e.currentTarget.select()} />
                <div className="row2">
                  <button className="primary" onClick={() => navigator.clipboard?.writeText(share.url).then(() => setMsg('Job link copied.'), () => setMsg('This browser blocked copying. Select the link and copy it by hand.'))}>Copy link</button>
                  {typeof navigator.share === 'function' && <button onClick={() => navigator.share({ title: `TerraGrade job: ${share.name}`, url: share.url }).catch(() => {})}>Send…</button>}
                </div>
                <p className="small muted">The job sits after the # in the link, which browsers do not send to any server. Anyone with the link can open the field, so send it only to your crew.</p>
              </div>
            </div>
          )}
          <div className="br-stack">
            {fieldOk && design && !stakeOn && <button className="primary field-go" onClick={() => { if (window.innerWidth < 820) setCollapsed(true); setStakeOn(true); }}>📍 Field mode</button>}
            {!online && <div className="flown warn-pill" title={offline.length ? 'Saved fields open from the Projects panel. New fields and live lidar need signal.' : 'No fields are saved for offline use. Save one from the Projects panel when you have signal.'}>Offline{offline.length ? ` · ${offline.length} saved field${offline.length > 1 ? 's' : ''}` : ''}</div>}
            <div className="unit-tog"><button className={unitSys === 'us' ? 'on' : ''} onClick={() => setUnitSys('us')}>Imperial</button><button className={unitSys === 'metric' ? 'on' : ''} onClick={() => setUnitSys('metric')}>Metric</button></div>
            {fieldOk && !busy && flownText && <div className="flown">Lidar flown <b>{flownText}</b> · {ds.lidar?.quality}</div>}
            {warn && warn.level !== 'ok' && <div className="flown warn-pill" title={warn.message}>{Number.isFinite(warn.years) ? `${warn.years.toFixed(1)} years old` : ds.source === 'global' ? 'Not lidar' : 'Date unknown'}</div>}
          </div>

          {(mode === 'profile' || profileLine.length > 0) && (
            <div className="profile-strip">
              <div className="prof-bar">
                {prof && profStats ? (
                  <span className="prof-stats">
                    <span><i>Length</i> {longDist(profStats.length, U)}</span>
                    <span><i>Start</i> {U.elev(profStats.start)}</span>
                    <span><i>End</i> {U.elev(profStats.end)}</span>
                    <span><i>Fall</i> {U.depth(Math.abs(profStats.start - profStats.end)).replace(/ (ft|cm)$/, '')} {U.depthUnit} ({profStats.grade >= 0 ? '+' : ''}{profStats.grade.toFixed(3)}%)</span>
                    <span><i>Low / high</i> {U.elev(profStats.min).replace(/ (ft|m)$/, '')} / {U.elev(profStats.max)}</span>
                    <span className="muted">{prof.fromTiles ? 'from loaded map tiles (zoom in for finer detail)' : `from the field's elevation (${g.cell} m)`}</span>
                  </span>
                ) : (
                  <span className="small muted">{profileLine.length >= 2 ? (profLoading ? 'Reading lidar along the line…' : 'No lidar along this line here (outside 3DEP coverage, or the server did not answer).') : mode === 'profile' ? `Tap to place point ${profileLine.length + 1} · double-click to finish` : ''}</span>
                )}
                <span className="row">
                  <button disabled={profileLine.length < 2} onClick={() => { addingProfile.current = true; setMode('profile'); }}>Add points</button>
                  <button disabled={!prof || !profStats} onClick={() => prof && save(`${fileBase}-profile.csv`, ['distance_m,easting_m,northing_m,ground_m,design_m,cut_fill_m', ...prof.map((q) => [q.d.toFixed(2), q.x.toFixed(2), q.y.toFixed(2), Number.isNaN(q.ground) ? '' : q.ground.toFixed(3), Number.isNaN(q.design) ? '' : q.design.toFixed(3), Number.isNaN(q.design) || Number.isNaN(q.ground) ? '' : (q.ground - q.design).toFixed(3)].join(','))].join('\n'), 'text/csv')}>Save CSV</button>
                  <button onClick={() => { setProfileLine([]); setProfHover(null); setMode('none'); }}>Close</button>
                </span>
              </div>
              {prof && profStats && <ProfileChart p={prof} U={U} verts={profVerts} grades={legGrades(prof, profVerts)} onHover={(q) => setProfHover(q ? [q.x, q.y] : null)} />}
            </div>
          )}
        </div>
      )}
      {tab === '3d' && <div className="stage"><View3D g={g} zone={ds.zone} fileBase={fileBase} mask={mask} design={design?.surface ?? null} cutfill={cutfill} units={U} onBack={() => setTab('map')} start={fieldTab === 'cutfill' && design ? 'design' : 'existing'} /></div>}
    </div>
  );
}

function LegendCard({ layer, rendering, lo, hi, cfRange, U, design, ratio, fall, interval, sheds, onClose, custom, progress }: {
  layer: Layer; rendering: Rendering; lo: number; hi: number; cfRange: number; U: ReturnType<typeof makeUnits>; progress?: { remCut: number; remFill: number } | null;
  design: { work: { cut: number; fill: number } } | null; ratio: number; fall: { pct: number; hdg: number }; interval: number; sheds: number; onClose: () => void; custom?: string;
}) {
  const f = (m: number) => (U.sys === 'us' ? (m / 0.3048).toFixed(1) : m.toFixed(2));
  const unit = U.sys === 'us' ? 'ft' : 'm';
  let body: React.ReactNode;
  if (layer === 'cutfill' && progress) {
    body = (<>
      <b className="mono">Left: cut {U.vol(progress.remCut)} · fill {U.vol(progress.remFill)} {U.volUnit}</b>
      <div className="ramp-bar cf" />
      <div className="row-sb mono small"><span>Fill {f(cfRange)} {unit}</span><span>0</span><span>Cut {f(cfRange)} {unit}</span></div>
      <div className="small lg-keys"><i className="dot" style={{ background: STATUS_COLOR.ongrade }} /> on grade <i className="dot" style={{ background: STATUS_COLOR.cut }} /> cut left <i className="dot" style={{ background: STATUS_COLOR.fill }} /> fill left <i className="dot" style={{ background: STATUS_COLOR.overcut }} /> past grade</div>
      <div className="small">Gray: not near a measured point</div>
    </>);
  } else if (layer === 'cutfill' && design) {
    body = (<>
      <b className="mono">Cut {U.vol(design.work.cut)} · Fill {U.vol(design.work.fill)} {U.volUnit}</b>
      <div className="ramp-bar cf" />
      <div className="row-sb mono small"><span>Fill {f(cfRange)} {unit}</span><span>0</span><span>Cut {f(cfRange)} {unit}</span></div>
      <div className="small">{custom ?? `${fall.pct.toFixed(3)}% toward ${fall.hdg.toFixed(1)}°`} · ratio {ratio.toFixed(2)}</div>
      <div className="small">Contours {U.sys === 'us' ? `${(interval / 0.3048).toFixed(2)} ft` : `${Math.round(interval * 100)} cm`}: <i className="ln w" /> existing <i className="ln o" /> design</div>
    </>);
  } else if (layer === 'watershed') {
    body = (<><b className="mono">Watersheds</b><div className="small">{sheds} areas, each coloured by the outlet it drains to</div></>);
  } else if (layer === 'ponding') {
    body = (<><b className="mono">Elevation, {unit}</b><div className="ramp-bar" /><div className="row-sb mono small"><span>{f(lo)}</span><span>{f(hi)}</span></div><div className="small lg-keys"><i className="ln w" /> drainage <i className="sq-w" /> standing water <i className="sq-o" /> outlet</div></>);
  } else if (rendering === 'slope') {
    body = (<><b className="mono">Slope, %</b><div className="ramp-bar" /><div className="row-sb mono small"><span>0</span><span>6+</span></div></>);
  } else if (rendering === 'relief') {
    body = (<><b className="mono">Shaded relief</b><div className="ramp-bar gray" /></>);
  } else {
    body = (<><b className="mono">Elevation, {unit}</b><div className="ramp-bar" /><div className="row-sb mono small"><span>{f(lo)}</span><span>{f(hi)}</span></div></>);
  }
  return <div className="legend-card"><button className="icon lc-x" aria-label="Hide legend" onClick={onClose}>›</button>{body}</div>;
}

/** A long distance: miles (or km) past half a mile, else feet (or metres). */
function longDist(m: number, U: ReturnType<typeof makeUnits>) {
  if (U.sys === 'us') return m >= 804.672 ? `${(m / 1609.344).toFixed(2)} mi` : U.dist(m);
  return m >= 1000 ? `${(m / 1000).toFixed(2)} km` : U.dist(m);
}
/** A round step that gives about `n` ticks over `span`. */
function niceStep(span: number, n: number) {
  const raw = span / n, p = 10 ** Math.floor(Math.log10(raw)), f = raw / p;
  return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * p;
}

function ProfileChart({ p, U, verts, grades, onHover }: { p: ProfilePoint[]; U: ReturnType<typeof makeUnits>; verts: number[]; grades: number[]; onHover?: (q: ProfilePoint | null) => void }) {
  const host = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(900);
  const [hov, setHov] = useState<ProfilePoint | null>(null);
  useEffect(() => {
    const el = host.current; if (!el) return;
    const ro = new ResizeObserver(() => setW(Math.max(300, el.clientWidth)));
    ro.observe(el); return () => ro.disconnect();
  }, []);
  const H = 128, L = 44, R = 14, T = 26, B = 20;
  const v = p.filter((q) => !Number.isNaN(q.ground));
  if (v.length < 2) return null;
  const us = U.sys === 'us', toU = (m: number) => (us ? m / 0.3048 : m);
  let lo = Infinity, hi = -Infinity;
  for (const q of v) { lo = Math.min(lo, q.ground, Number.isNaN(q.design) ? q.ground : q.design); hi = Math.max(hi, q.ground, Number.isNaN(q.design) ? q.ground : q.design); }
  const pad = Math.max(0.05, (hi - lo) * 0.08); lo -= pad; hi += pad;
  const dMax = verts[verts.length - 1] || v[v.length - 1].d;
  const x = (d: number) => L + ((W - L - R) * d) / dMax, y = (z: number) => T + ((H - T - B) * (hi - z)) / (hi - lo);
  // ground as a filled area, broken where there is no reading
  let gPath = '', area = '', run: ProfilePoint[] = [];
  const flush = () => {
    if (run.length > 1) {
      const line = run.map((q, k) => `${k ? 'L' : 'M'}${x(q.d).toFixed(1)},${y(q.ground).toFixed(1)}`).join('');
      gPath += line; area += `${line}L${x(run[run.length - 1].d).toFixed(1)},${H - B}L${x(run[0].d).toFixed(1)},${H - B}Z`;
    }
    run = [];
  };
  for (const q of p) { if (Number.isNaN(q.ground)) flush(); else run.push(q); }
  flush();
  let dPath = '', pen = false;
  for (const q of p) { if (Number.isNaN(q.design)) { pen = false; continue; } dPath += `${pen ? 'L' : 'M'}${x(q.d).toFixed(1)},${y(q.design).toFixed(1)}`; pen = true; }
  const ys = niceStep(toU(hi) - toU(lo), 3), yt: number[] = [];
  for (let t = Math.ceil(toU(lo) / ys) * ys; t <= toU(hi); t += ys) yt.push(t);
  const miles = us ? dMax >= 804.672 : dMax >= 1000, du = us ? (miles ? 1609.344 : 0.3048) : miles ? 1000 : 1;
  const xs = niceStep(dMax / du, Math.max(4, Math.min(16, Math.floor(W / 80)))), xt: number[] = [];
  for (let t = 0; t <= dMax / du + 1e-9; t += xs) xt.push(t);
  const xLabel = (t: number, k: number) => (miles ? `${t.toFixed(xs < 1 ? 1 : 0)}${k === 0 ? (us ? ' mi' : ' km') : ''}` : `${Math.round(t).toLocaleString('en-US')}${k === 0 ? (us ? ' ft' : ' m') : ''}`);
  const move = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect(), d = ((e.clientX - r.left - L) / (W - L - R)) * dMax;
    let best: ProfilePoint | null = null;
    for (const q of v) if (!best || Math.abs(q.d - d) < Math.abs(best.d - d)) best = q;
    setHov(best); onHover?.(best);
  };
  return (
    <div ref={host} className="prof-host">
      <svg className="profile-chart" width={W} height={H} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Elevation profile along the line" onMouseMove={move} onMouseLeave={() => { setHov(null); onHover?.(null); }}>
        {yt.map((t) => <g key={t}><line x1={L} x2={W - R} y1={y(us ? t * 0.3048 : t)} y2={y(us ? t * 0.3048 : t)} stroke="currentColor" opacity={0.08} /><text x={L - 6} y={y(us ? t * 0.3048 : t) + 4} fontSize={10} textAnchor="end" fill="currentColor" opacity={0.6}>{+t.toFixed(2)}</text></g>)}
        {xt.map((t, k) => <text key={t} x={x(t * du)} y={H - 5} fontSize={10} textAnchor={k === 0 ? 'start' : 'middle'} fill="currentColor" opacity={0.6}>{xLabel(t, k)}</text>)}
        <path d={area} fill="#4f9a6e" fillOpacity={0.32} />
        <path d={gPath} fill="none" stroke="#8fd1a6" strokeWidth={1.6} />
        {dPath && <path d={dPath} fill="none" stroke="#f08a3c" strokeWidth={1.6} strokeDasharray="5 4" />}
        {dPath && <text x={W - R} y={T - 4} fontSize={10} textAnchor="end" fill="#f08a3c">- - design</text>}
        {verts.map((d, k) => (
          <g key={k}>
            <line x1={x(d)} x2={x(d)} y1={T - 6} y2={H - B} stroke="currentColor" opacity={0.35} strokeDasharray="3 3" />
            <circle cx={x(d)} cy={T - 14} r={7} fill="#f2f4f3" />
            <text x={x(d)} y={T - 10.5} fontSize={9} fontWeight={700} textAnchor="middle" fill="#141817">{k + 1}</text>
          </g>
        ))}
        {grades.map((gr, k) => Number.isFinite(gr) && x(verts[k + 1]) - x(verts[k]) > 46 && <text key={`g${k}`} x={(x(verts[k]) + x(verts[k + 1])) / 2} y={T - 10.5} fontSize={10} textAnchor="middle" fill="currentColor" opacity={0.75}>{gr >= 0 ? '+' : ''}{gr.toFixed(2)}%</text>)}
        {hov && (
          <g pointerEvents="none">
            <line x1={x(hov.d)} x2={x(hov.d)} y1={T} y2={H - B} stroke="#fff" opacity={0.6} />
            <circle cx={x(hov.d)} cy={y(hov.ground)} r={3.5} fill="#fff" />
            <text x={Math.min(W - R - 4, Math.max(L + 4, x(hov.d) + 8))} y={T + 12} fontSize={11} textAnchor={x(hov.d) > W - 190 ? 'end' : 'start'} fill="#fff">{longDist(hov.d, U)} · {U.elev(hov.ground)}{Number.isNaN(hov.design) ? '' : ` · design ${U.elev(hov.design)}`}</text>
          </g>
        )}
      </svg>
    </div>
  );
}

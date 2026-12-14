import { useEffect, useMemo, useRef, useState } from 'react';
import { Grid, Pt, decodeSample, polygonMask, polygonArea, sample, stats, M3_TO_YD3, cellCenter } from './core/grid';
import { fitPlane, fixedSlopePlane, balancePlane, cutFillGrid, planeAt, slopeSummary, compassName } from './core/plane';
import { contours, contourLevels } from './core/contours';
import { analyseDrainage } from './core/drainage';
import { volumeBand, Band, QL_RMSE } from './core/uncertainty';
import { parseSurveyCsv, idwGrid, compareToGrid, templateFor, convexHull } from './core/survey';
import { ageWarning, fetchLidarInfo, LidarInfo } from './core/lidarDate';
import { fetchThreeDep } from './core/threedep';
import { lonLatToUtm, utmToLonLat, utmZoneFor, utmEpsg } from './core/utm';
import { gridCsv, boundaryGeoJson, pdfReport, Summary, summaryLines } from './core/export';
import { SAMPLE_DEM } from './data/sampleDem';
import { FieldCanvas } from './ui/FieldCanvas';
import { View3D } from './ui/View3D';
import { MapPicker } from './ui/MapPicker';
import { hillshade, Layer } from './ui/render';

interface Dataset {
  name: string;
  g: Grid;
  epsg: number;
  zone: number;
  source: 'sample' | '3dep' | 'survey';
  lidar: LidarInfo | null;
}

function sampleDataset(): { ds: Dataset; boundary: Pt[] } {
  return {
    ds: { name: SAMPLE_DEM.name, g: decodeSample(SAMPLE_DEM), epsg: SAMPLE_DEM.epsg, zone: SAMPLE_DEM.utmZone, source: 'sample', lidar: SAMPLE_DEM.lidar },
    boundary: SAMPLE_DEM.boundary,
  };
}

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

export default function App() {
  const init = useMemo(sampleDataset, []);
  const [ds, setDs] = useState<Dataset>(init.ds);
  const [boundary, setBoundary] = useState<Pt[]>(init.boundary);
  const [editing, setEditing] = useState(false);
  const [tab, setTab] = useState<'field' | '3d' | 'map'>('field');
  const [layer, setLayer] = useState<Layer>('cutfill');
  const [interval, setIntervalM] = useState(0.1);
  const [showFlow, setShowFlow] = useState(true);
  const [ratio, setRatio] = useState(1.2);
  const [slopeMode, setSlopeMode] = useState<'best' | 'fixed'>('best');
  const [fixE, setFixE] = useState(0);
  const [fixN, setFixN] = useState(-0.1);
  const [rmse, setRmse] = useState(QL_RMSE[init.ds.lidar?.quality ?? 'Unknown'] ?? 0.1);
  const [corrLen, setCorrLen] = useState(30);
  const [band, setBand] = useState<Band | null>(null);
  const [bandBusy, setBandBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string>('');
  const [survey, setSurvey] = useState<Pt[]>([]);
  const [surveyCmp, setSurveyCmp] = useState<ReturnType<typeof compareToGrid>>(null);
  const [surveyFt, setSurveyFt] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const { g } = ds;

  const shade = useMemo(() => hillshade(g), [g]);
  const closed = boundary.length >= 3 && !editing;
  const mask = useMemo(() => (closed ? polygonMask(g, boundary) : null), [g, boundary, closed]);
  const maskCount = useMemo(() => (mask ? mask.reduce((s, v) => s + v, 0) : 0), [mask]);
  const zs = useMemo(() => stats(g.z, mask && maskCount ? mask : undefined), [g, mask, maskCount]);

  const design = useMemo(() => {
    if (!mask || maskCount < 10) return null;
    const p0 = slopeMode === 'best' ? fitPlane(g, mask) : fixedSlopePlane(g, mask, fixE / 100, fixN / 100);
    return balancePlane(g, mask, p0, ratio);
  }, [g, mask, maskCount, ratio, slopeMode, fixE, fixN]);

  const cutfill = useMemo(() => (design && mask ? cutFillGrid(g, mask, design.plane) : null), [g, mask, design]);
  const designSurface = useMemo(() => {
    if (!design || !mask) return null;
    const out = new Float32Array(g.w * g.h).fill(NaN);
    for (let j = 0; j < g.h; j++) for (let i = 0; i < g.w; i++) { const k = j * g.w + i; if (mask[k]) { const [x, y] = cellCenter(g, i, j); out[k] = planeAt(design.plane, x, y); } }
    return out;
  }, [g, mask, design]);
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
    if (!mask || maskCount < 10) return;
    setBandBusy(true);
    const t = setTimeout(() => {
      const b = volumeBand(g, mask, ratio, { rmse, corrLen, runs: 24, fixedSlopes: slopeMode === 'fixed' ? { sx: fixE / 100, sy: fixN / 100 } : null });
      setBand(b);
      setBandBusy(false);
    }, 500);
    return () => { clearTimeout(t); setBandBusy(false); };
  }, [g, mask, maskCount, ratio, rmse, corrLen, slopeMode, fixE, fixN]);

  const warn = ds.source === 'survey' ? null : ageWarning(ds.lidar);
  const toLonLat = (p: Pt) => utmToLonLat(p[0], p[1], ds.zone) as Pt;
  const area = closed ? polygonArea(boundary) : 0;

  const summary: Summary | null = design ? {
    fieldName: ds.name, epsg: ds.epsg, area, ratio, plane: design.plane, work: design.work, band,
    lidar: ds.source === 'survey' ? 'Survey points (no lidar)' : ds.lidar ? `${ds.lidar.project}, ${ds.lidar.quality}, flown ${ds.lidar.collectStart} to ${ds.lidar.collectEnd}` : 'Unknown',
    ponds: drainage.ponds.length, pondVolume: pondVol,
  } : null;

  const readout = (x: number, y: number) => {
    const z = sample(g, x, y);
    if (Number.isNaN(z)) return '';
    let s = `E ${x.toFixed(0)} N ${y.toFixed(0)} · ground ${z.toFixed(2)} m`;
    if (design && mask) {
      const d = planeAt(design.plane, x, y) - z;
      s += ` · design ${(z + d).toFixed(2)} m · ${d > 0 ? 'fill' : 'cut'} ${Math.abs(d * 100).toFixed(0)} cm`;
    }
    return s;
  };

  async function loadLive(ring: [number, number][]) {
    setBusy(true);
    setMsg('Loading USGS 3DEP elevation…');
    try {
      const lon = ring.reduce((s, p) => s + p[0], 0) / ring.length, lat = ring.reduce((s, p) => s + p[1], 0) / ring.length;
      const zone = utmZoneFor(lon), epsg = utmEpsg(zone, lat >= 0);
      const utm = ring.map(([x, y]) => lonLatToUtm(x, y, zone));
      const xs = utm.map((p) => p[0]), ys = utm.map((p) => p[1]);
      const m = 30;
      const x0 = Math.floor(Math.min(...xs) - m), x1 = Math.ceil(Math.max(...xs) + m), y0 = Math.floor(Math.min(...ys) - m), y1 = Math.ceil(Math.max(...ys) + m);
      const cells1 = (x1 - x0) * (y1 - y0);
      const cell = cells1 <= 400_000 ? 1 : cells1 <= 1_600_000 ? 2 : cells1 <= 3_600_000 ? 3 : 5;
      const [grid, lidar] = await Promise.all([fetchThreeDep(x0, y0, x1, y1, epsg, cell), fetchLidarInfo(lon, lat).catch(() => null)]);
      setDs({ name: `Field at ${lat.toFixed(4)}, ${lon.toFixed(4)}`, g: grid, epsg, zone, source: '3dep', lidar });
      setBoundary(utm);
      setRmse(QL_RMSE[lidar?.quality ?? 'Unknown'] ?? 0.15);
      setSurvey([]); setSurveyCmp(null);
      setTab('field');
      setMsg(`Loaded ${grid.w}×${grid.h} cells at ${cell} m in UTM zone ${zone}.`);
    } catch (e) {
      setMsg(`Could not load live elevation (${(e as Error).message}). This happens offline or inside a sandboxed page; the sample field and survey import still work.`);
    } finally {
      setBusy(false);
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
      setDs({ name: `Survey: ${f.name}`, g: grid, epsg: parsed.geographic ? utmEpsg(zone) : ds.epsg, zone, source: 'survey', lidar: null });
      setBoundary(hull);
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

  const sl = design ? slopeSummary(design.plane) : null;
  const bandText = band ? `${fmt(band.cutP05 * M3_TO_YD3)} to ${fmt(band.cutP95 * M3_TO_YD3)}` : bandBusy ? 'working…' : '—';

  return (
    <div className="app">
      <header>
        <div className="brand"><span className="logo" aria-hidden>P2</span><div><h1>Field grading planner</h1><p>{ds.name}</p></div></div>
        <nav className="tabs" role="tablist">
          {(['field', '3d', 'map'] as const).map((t) => (
            <button key={t} role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{t === 'field' ? 'Field' : t === '3d' ? '3D + rain' : 'Pick a US field'}</button>
          ))}
        </nav>
      </header>

      {warn && <div className={`banner ${warn.level}`}>{warn.message}</div>}
      {msg && <div className="banner info" role="status">{msg} <button className="link" onClick={() => setMsg('')}>Dismiss</button></div>}

      <section className="figures">
        <div><span>Cut</span><strong>{design ? fmt(design.work.cut * M3_TO_YD3) : '—'}</strong><em>yd³ · {design ? fmt(design.work.cut) : '—'} m³</em></div>
        <div><span>Fill</span><strong>{design ? fmt(design.work.fill * M3_TO_YD3) : '—'}</strong><em>yd³ · {design ? fmt(design.work.fill) : '—'} m³</em></div>
        <div className="accent"><span>Cut, 90% range from lidar error</span><strong className="mid">{bandText}</strong><em>yd³ · ±{(rmse * 100).toFixed(0)} cm RMSE</em></div>
        <div><span>Area</span><strong>{closed ? (area / 4046.8564).toFixed(1) : '—'}</strong><em>acres · {closed ? (area / 1e4).toFixed(2) : '—'} ha</em></div>
        <div><span>Design fall</span><strong className="mid">{sl ? `${sl.fallPct.toFixed(2)}%` : '—'}</strong><em>{sl ? `toward ${compassName(sl.fallDir)}` : 'draw a boundary'}</em></div>
      </section>

      <main>
        <aside>
          <details open>
            <summary>Field and data</summary>
            <div className="stack-v">
              <button onClick={() => { const s = sampleDataset(); setDs(s.ds); setBoundary(s.boundary); setRmse(0.1); setSurvey([]); setSurveyCmp(null); setMsg(''); }}>Load sample field (Arkansas, 3DEP lidar)</button>
              <button onClick={() => setTab('map')}>Pick a field on the map (live 3DEP)</button>
              <div className="row">
                <button className={editing ? 'primary' : ''} onClick={() => { if (!editing) { setBoundary([]); setTab('field'); } setEditing(!editing); }}>{editing ? `Finish boundary (${boundary.length})` : 'Redraw boundary'}</button>
                {editing && <button onClick={() => setBoundary((b) => b.slice(0, -1))}>Undo</button>}
              </div>
              <p className="muted small">Measuring in UTM zone {ds.zone} (EPSG:{ds.epsg}), {g.cell} m cells, {fmt(maskCount)} cells in the field.</p>
              {ds.lidar && <p className="small">Lidar: <b>{ds.lidar.project}</b>, {ds.lidar.quality}, flown {ds.lidar.collectStart} to {ds.lidar.collectEnd}.</p>}
            </div>
          </details>

          <details open>
            <summary>Design</summary>
            <div className="stack-v">
              <label>Cut/fill ratio <input type="number" step={0.05} min={0.5} max={2} value={ratio} onChange={(e) => setRatio(+e.target.value || 1)} /></label>
              <p className="muted small">1.20 means 20% more cut than fill, to allow for soil shrinking when compacted.</p>
              <div className="row" role="radiogroup" aria-label="Slope">
                <label><input type="radio" checked={slopeMode === 'best'} onChange={() => setSlopeMode('best')} /> Best-fit plane</label>
                <label><input type="radio" checked={slopeMode === 'fixed'} onChange={() => setSlopeMode('fixed')} /> Set slopes</label>
              </div>
              {slopeMode === 'fixed' && (
                <div className="row">
                  <label>East % <input type="number" step={0.01} value={fixE} onChange={(e) => setFixE(+e.target.value)} /></label>
                  <label>North % <input type="number" step={0.01} value={fixN} onChange={(e) => setFixN(+e.target.value)} /></label>
                </div>
              )}
              {sl && <p className="small">Plane: east {sl.eastPct.toFixed(3)}%, north {sl.northPct.toFixed(3)}%. Max cut {(design!.work.maxCut * 100).toFixed(0)} cm, max fill {(design!.work.maxFill * 100).toFixed(0)} cm.</p>}
            </div>
          </details>

          <details>
            <summary>Error band</summary>
            <div className="stack-v">
              <label>Vertical error (RMSE, cm) <input type="number" min={1} max={50} value={Math.round(rmse * 100)} onChange={(e) => setRmse(Math.max(0.01, +e.target.value / 100))} /></label>
              <label>Error patch size (m) <input type="number" min={5} max={200} value={corrLen} onChange={(e) => setCorrLen(+e.target.value)} /></label>
              <p className="muted small">24 runs add lidar-like error (mostly in patches, some random), refit and rebalance the plane, and report the 5th to 95th percentile of cut. Default error comes from the lidar quality level.</p>
            </div>
          </details>

          <details>
            <summary>Survey points (CSV x,y,z)</summary>
            <div className="stack-v">
              <p className="muted small">Columns x,y,z or easting,northing,elevation (UTM metres) or lat,lon,elev. A point-id column is fine.</p>
              <label><input type="checkbox" checked={surveyFt} onChange={(e) => setSurveyFt(e.target.checked)} /> Values are in US feet</label>
              <label className="file">Compare with lidar <input type="file" accept=".csv,.txt" onChange={(e) => e.target.files?.[0] && onSurveyFile(e.target.files[0], false)} /></label>
              <label className="file">Use as the surface <input type="file" accept=".csv,.txt" onChange={(e) => e.target.files?.[0] && onSurveyFile(e.target.files[0], true)} /></label>
              <button onClick={() => {
                // a demo survey: 60 m grid of points on the sample field with a 4 cm bias and 3 cm noise
                const s = sampleDataset(); let seed = 7; const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.06;
                const rows = ['id,easting,northing,elevation'];
                let id = 1;
                for (let x = 769130; x < 769820; x += 60) for (let y = 3954600; y < 3955330; y += 60) { const z = sample(s.ds.g, x, y) - 0.04 + r(); rows.push(`${id++},${x},${y},${z.toFixed(3)}`); }
                const f = new File([rows.join('\n')], 'sample-survey.csv');
                if (ds.source === 'sample') onSurveyFile(f, false);
              }}>Try a sample survey</button>
              {surveyCmp && <p className="small">Lidar minus survey at {surveyCmp.n} points: bias {(surveyCmp.bias * 100).toFixed(1)} cm, RMSE {(surveyCmp.rmse * 100).toFixed(1)} cm. <button className="link" onClick={() => setRmse(Math.max(0.01, surveyCmp.sd))}>Use {(surveyCmp.sd * 100).toFixed(1)} cm as the error</button></p>}
            </div>
          </details>

          <details open>
            <summary>Drainage today</summary>
            <div className="stack-v small">
              <p>{drainage.ponds.length ? `${drainage.ponds.length} low spots deeper than 3 cm hold ${fmt(pondVol)} m³ of water before they spill. ${bigPonds.length} cover 100 m² or more.` : 'No low spots deeper than 3 cm inside the boundary.'}</p>
              <ol className="ponds">
                {bigPonds.slice(0, 8).map((p, n) => <li key={p.id}>P{n + 1}: {fmt(p.area)} m², up to {(p.maxDepth * 100).toFixed(0)} cm, {fmt(p.volume)} m³</li>)}
              </ol>
            </div>
          </details>

          <details>
            <summary>Export</summary>
            <div className="stack-v">
              <button disabled={!summary} onClick={async () => { if (summary) { const e = await download('p2-report.pdf', await pdfReport(summary, canvasRef.current?.toDataURL('image/png') ?? null)); if (e) setMsg(e); } }}>PDF report</button>
              <div className="row">
                <button disabled={!mask} onClick={async () => { if (mask) { const e = await download('p2-cutfill.csv', gridCsv(g, mask, design?.plane ?? null, ds.epsg), 'text/csv'); if (e) setMsg(e); } }}>Cut/fill CSV</button>
                <button disabled={!closed} onClick={async () => { const e = await download('p2-field.geojson', boundaryGeoJson(boundary, toLonLat, summary), 'application/geo+json'); if (e) setMsg(e); }}>GeoJSON</button>
              </div>
              <button disabled={!closed} onClick={async () => { try { await navigator.clipboard.writeText(boundaryGeoJson(boundary, toLonLat, summary)); setMsg('GeoJSON copied.'); } catch { setMsg('Copy was blocked by the browser.'); } }}>Copy GeoJSON</button>
              <p className="muted small">In the hosted demo you confirm each download. GeoJSON saves as .json there.</p>
            </div>
          </details>
        </aside>

        <div className="stage">
          {tab === 'field' && (
            <>
              <div className="row wrap toolbar">
                {(['cutfill', 'elevation', 'ponding', 'hillshade'] as Layer[]).map((l) => (
                  <button key={l} className={layer === l ? 'on' : ''} onClick={() => setLayer(l)}>{{ cutfill: 'Cut / fill', elevation: 'Heat map', ponding: 'Ponding', hillshade: 'Relief' }[l]}</button>
                ))}
                <label>Contours <select value={interval} onChange={(e) => setIntervalM(+e.target.value)}>
                  {[0.03, 0.05, 0.1, 0.2, 0.5].map((v) => <option key={v} value={v}>{v * 100} cm</option>)}
                </select></label>
                <label><input type="checkbox" checked={showFlow} onChange={(e) => setShowFlow(e.target.checked)} /> Flow lines</label>
              </div>
              <FieldCanvas
                g={g} layer={layer} shade={shade} mask={mask} zmin={zs.min} zmax={zs.max} cutfill={cutfill} cfRange={cfRange}
                depth={drainage.depth} boundary={boundary} editing={editing} onBoundary={setBoundary} segs={segs}
                drainage={drainage} showFlow={showFlow} surveyPts={survey} readout={readout} canvasRef={canvasRef}
              />
              <Legend layer={layer} zmin={zs.min} zmax={zs.max} cfRange={cfRange} />
              {editing && <p className="hint">Click on the map to add corners. Drag a corner to move it. Press Finish when done.</p>}
            </>
          )}
          {tab === '3d' && <View3D g={g} mask={mask} design={designSurface} cutfill={cutfill} />}
          {tab === 'map' && (
            <MapPicker busy={busy} onUse={loadLive} boundaryLonLat={closed && ds.source !== 'survey' ? boundary.map(toLonLat) : []} />
          )}
          {summary && (
            <table className="summary">
              <tbody>{summaryLines(summary).map(([k, v]) => <tr key={k}><th>{k}</th><td>{v}</td></tr>)}</tbody>
            </table>
          )}
        </div>
      </main>
      <footer>
        Elevation: USGS 3DEP lidar (public domain). Imagery: USGS The National Map. Planning estimates only; check with a survey before moving dirt.
      </footer>
    </div>
  );
}

function Legend({ layer, zmin, zmax, cfRange }: { layer: Layer; zmin: number; zmax: number; cfRange: number }) {
  if (layer === 'cutfill')
    return <div className="legend"><span className="sw cut" /> Cut (lower the ground) <span className="ramp cf" /> <span className="sw fill" /> Fill (raise it) · full colour at {(cfRange * 100).toFixed(0)} cm · black line = no change</div>;
  if (layer === 'elevation')
    return <div className="legend">{zmin.toFixed(2)} m <span className="ramp elev" /> {zmax.toFixed(2)} m · relief {((zmax - zmin) * 100).toFixed(0)} cm</div>;
  if (layer === 'ponding') return <div className="legend"><span className="sw water" /> Standing water if the field filled to its spill points (deeper = darker), with flow lines</div>;
  return <div className="legend">Shaded relief, heights × 30</div>;
}

import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Grid } from '../core/grid';
import { coarsen, FlowInput, FlowResult, SOIL_GROUPS } from '../core/flow';
import type { Units } from '../core/units';
import { elevColor, cutFillColor } from './render';
import { runFlow } from './runFlow';
import { utmToLonLat } from '../core/utm';

const IMAGERY = 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile';

/** Satellite imagery under a lon/lat box, as a canvas plus the Web Mercator pixel box it covers (zoom chosen for at most 6×6 tiles). */
async function imageryFor(lon0: number, lat0: number, lon1: number, lat1: number) {
  const px = (lon: number, z: number) => ((lon + 180) / 360) * 256 * 2 ** z;
  const py = (lat: number, z: number) => { const s = Math.sin((lat * Math.PI) / 180); return (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * 256 * 2 ** z; };
  let z = 18;
  while (z > 10 && (Math.floor(px(lon1, z) / 256) - Math.floor(px(lon0, z) / 256) > 15 || Math.floor(py(lat0, z) / 256) - Math.floor(py(lat1, z) / 256) > 15)) z--;
  const tx0 = Math.floor(px(lon0, z) / 256), tx1 = Math.floor(px(lon1, z) / 256), ty0 = Math.floor(py(lat1, z) / 256), ty1 = Math.floor(py(lat0, z) / 256);
  const cv = document.createElement('canvas');
  cv.width = (tx1 - tx0 + 1) * 256; cv.height = (ty1 - ty0 + 1) * 256;
  const cx = cv.getContext('2d')!;
  const jobs: Promise<void>[] = [];
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++)
    jobs.push(new Promise((ok, bad) => { const im = new Image(); im.crossOrigin = 'anonymous'; im.onload = () => { cx.drawImage(im, (tx - tx0) * 256, (ty - ty0) * 256); ok(); }; im.onerror = () => bad(new Error('imagery tile')); im.src = `${IMAGERY}/${z}/${ty}/${tx}`; }));
  await Promise.all(jobs);
  return { cv, toUv: (lon: number, lat: number): [number, number] => [(px(lon, z) - tx0 * 256) / cv.width, 1 - (py(lat, z) - ty0 * 256) / cv.height] };
}

interface Props {
  g: Grid;
  /** UTM zone of the grid, to drape satellite imagery. */
  zone?: number;
  /** Name for a recorded video. */
  fileBase?: string;
  mask: Uint8Array | null;
  design: Float32Array | null; // design surface z (NaN outside), same grid
  cutfill: Float32Array | null;
  units: Units;
  onBack?: () => void;
  start?: Surface;
}

type Surface = 'existing' | 'design';
const CFS = 35.3146667; // ft³/s per m³/s

export function View3D({ g, zone, fileBase, mask, design, cutfill, units: U, onBack, start }: Props) {
  const host = useRef<HTMLDivElement>(null);
  // height stretch: enough to read the ground without towering hills (relief about 3% of the field's width)
  const [exag, setExag] = useState(() => {
    let lo = Infinity, hi = -Infinity, i0 = g.w, i1 = 0;
    for (let k = 0; k < g.z.length; k++) if ((!mask || mask[k]) && !Number.isNaN(g.z[k])) { lo = Math.min(lo, g.z[k]); hi = Math.max(hi, g.z[k]); const i = k % g.w; i0 = Math.min(i0, i); i1 = Math.max(i1, i); }
    const span = Math.max(1, i1 - i0) * g.cell;
    return Number.isFinite(lo) ? Math.max(1, Math.min(40, Math.round((0.03 * span) / Math.max(0.2, hi - lo)))) : 4;
  });
  const [paint, setPaint] = useState<'elevation' | 'imagery'>('elevation');
  const [tex, setTex] = useState<{ cv: HTMLCanvasElement; toUv: (lon: number, lat: number) => [number, number] } | null>(null);
  const [texErr, setTexErr] = useState('');
  const [rec, setRec] = useState<MediaRecorder | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [surface, setSurface] = useState<Surface>(start ?? 'existing');
  const [speed, setSpeed] = useState<'slow' | 'normal' | 'fast'>('normal');
  const [more, setMore] = useState(false);
  const [rainIn, setRainIn] = useState(2); // in/h
  const [stormMin, setStormMin] = useState(60);
  const [afterMin, setAfterMin] = useState(60);
  const [soilGroup, setSoilGroup] = useState('C');
  const [detail, setDetail] = useState<'normal' | 'fine'>('normal');
  const [busy, setBusy] = useState<string>('');
  const [progress, setProgress] = useState(0);
  const [result, setResult] = useState<{ surface: Surface; r: FlowResult } | null>(null);
  const [compare, setCompare] = useState<{ before: FlowResult; after: FlowResult } | null>(null);
  const [frameIx, setFrameIx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const waterRef = useRef<((d: Float32Array | null) => void) | null>(null);

  // the simulation grid: at most ~160 (or 240) cells on the long side, clipped to the field
  const sim = useMemo(() => {
    const f = Math.max(1, Math.ceil(Math.max(g.w, g.h) / (detail === 'fine' ? 240 : 160)));
    const base = coarsen(g.z, g.w, g.h, f, mask);
    const des = design ? coarsen(Float32Array.from(design, (v, k) => (Number.isNaN(v) ? g.z[k] : v)), g.w, g.h, f, mask).z : null;
    const cf = cutfill ? coarsen(cutfill, g.w, g.h, f, null).z : null;
    return { f, w: base.w, h: base.h, cell: g.cell * f, existing: base.z, design: des, mask: mask ? base.mask : null, cf };
  }, [g, mask, design, cutfill, detail]);

  useEffect(() => { setResult(null); setCompare(null); setFrameIx(0); setPlaying(false); }, [sim]);

  const input = (s: Surface): FlowInput => ({
    z: s === 'design' && sim.design ? sim.design : sim.existing, w: sim.w, h: sim.h, cell: sim.cell, mask: sim.mask,
    rainMmH: rainIn * 25.4, stormMin, durationMin: stormMin + afterMin, soakMmH: SOIL_GROUPS[soilGroup].mmH, frameEverySec: 60,
  });

  async function run(s: Surface) {
    setBusy(`Raining on the ${s === 'design' ? 'graded' : 'existing'} field…`); setProgress(0); setCompare(null);
    try {
      const r = await runFlow(input(s), setProgress);
      setSurface(s); setResult({ surface: s, r }); setFrameIx(0); setPlaying(true);
    } finally { setBusy(''); }
  }

  async function runCompare() {
    if (!sim.design) return;
    setCompare(null); setProgress(0);
    try {
      setBusy('Raining on the existing field (1 of 2)…');
      const before = await runFlow(input('existing'), (p) => setProgress(p / 2));
      setBusy('Raining on the graded field (2 of 2)…');
      const after = await runFlow(input('design'), (p) => setProgress(0.5 + p / 2));
      setCompare({ before, after });
      setSurface('design'); setResult({ surface: 'design', r: after }); setFrameIx(after.frames.length - 1);
    } finally { setBusy(''); }
  }

  // satellite imagery to drape over the ground
  useEffect(() => {
    if (paint !== 'imagery' || tex || !zone) return;
    const ll = [[g.x0, g.yTop - g.h * g.cell], [g.x0 + g.w * g.cell, g.yTop]].map(([x, y]) => utmToLonLat(x, y, zone));
    const c2 = [[g.x0, g.yTop], [g.x0 + g.w * g.cell, g.yTop - g.h * g.cell]].map(([x, y]) => utmToLonLat(x, y, zone));
    const lons = [...ll, ...c2].map((p) => p[0]), lats = [...ll, ...c2].map((p) => p[1]);
    setTexErr('');
    imageryFor(Math.min(...lons), Math.min(...lats), Math.max(...lons), Math.max(...lats)).then(setTex).catch(() => { setTexErr('Imagery could not be loaded here.'); setPaint('elevation'); });
  }, [paint, tex, zone, g]);

  // scene: rebuilt when the terrain or exaggeration changes
  useEffect(() => {
    const el = host.current!;
    const W = sim.w, H = sim.h, cell = sim.cell;
    const zsrc = surface === 'design' && sim.design ? sim.design : sim.existing;
    let zmin = Infinity, zmax = -Infinity;
    for (let k = 0; k < zsrc.length; k++) { const v = zsrc[k]; if (!Number.isNaN(v) && (!sim.mask || sim.mask[k])) { zmin = Math.min(zmin, v); zmax = Math.max(zmax, v); } }
    if (!Number.isFinite(zmin)) { zmin = 0; zmax = 1; }
    const zr = Math.max(0.3, zmax - zmin);
    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    canvasRef.current = renderer.domElement;
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    const width = el.clientWidth, height = Math.max(300, el.clientHeight);
    renderer.setSize(width, height);
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xe4e7ea);
    const camera = new THREE.PerspectiveCamera(45, width / height, 1, 50000);
    const span = Math.max(W, H) * cell;
    camera.position.set(span * 0.55, span * 0.45, span * 0.75);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.update();
    scene.add(new THREE.HemisphereLight(0xffffff, 0x445544, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.5);
    sun.position.set(-span, span * 1.2, -span * 0.5);
    scene.add(sun);

    const heightAt = (k: number) => (Number.isNaN(zsrc[k]) ? 0 : (Math.max(zsrc[k], zmin - 0.5) - zmin) * exag);
    const ground = new THREE.PlaneGeometry(W * cell, H * cell, W - 1, H - 1);
    ground.rotateX(-Math.PI / 2);
    const pos = ground.attributes.position as THREE.BufferAttribute;
    const cols = new Float32Array(W * H * 3);
    for (let k = 0; k < W * H; k++) {
      pos.setY(k, heightAt(k));
      let c = elevColor((zsrc[k] - zmin) / zr);
      if (surface === 'design' && sim.cf && !Number.isNaN(sim.cf[k])) c = cutFillColor(sim.cf[k], 0.3);
      const dim = sim.mask && !sim.mask[k] ? 0.6 : 1;
      cols[k * 3] = (c[0] / 255) * dim; cols[k * 3 + 1] = (c[1] / 255) * dim; cols[k * 3 + 2] = (c[2] / 255) * dim;
    }
    ground.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    const useTex = paint === 'imagery' && tex && zone;
    if (useTex) {
      const uv = ground.attributes.uv as THREE.BufferAttribute;
      const x0 = g.x0 + (sim.f * g.cell) / 2, yT = g.yTop - (sim.f * g.cell) / 2;
      for (let k = 0; k < W * H; k++) { const i = k % W, j = Math.floor(k / W); const [lon, lat] = utmToLonLat(x0 + i * cell, yT - j * cell, zone!); const [u, v] = tex!.toUv(lon, lat); uv.setXY(k, u, v); }
      uv.needsUpdate = true;
    }
    // show the field only: drop every triangle with a corner outside it
    const tris: number[] = [];
    for (let j = 0; j < H - 1; j++)
      for (let i = 0; i < W - 1; i++) {
        const a = j * W + i, b = a + 1, c = a + W, d = c + 1;
        const ok = (q: number) => !Number.isNaN(zsrc[q]) && (!sim.mask || sim.mask[q]);
        if (ok(a) && ok(c) && ok(b)) tris.push(a, c, b);
        if (ok(c) && ok(d) && ok(b)) tris.push(c, d, b);
      }
    if (tris.length) ground.setIndex(tris);
    ground.computeVertexNormals();
    const texture = useTex ? new THREE.CanvasTexture(tex!.cv) : null;
    if (texture) texture.colorSpace = THREE.SRGBColorSpace;
    scene.add(new THREE.Mesh(ground, texture ? new THREE.MeshLambertMaterial({ map: texture, side: THREE.DoubleSide }) : new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })));
    // a solid block: soil walls from the field's edge down to a flat base, like a cut-out of the ground
    const base = -Math.max(0.025 * span, 0.25 * zr * exag);
    const edgeCount = new Map<string, number>();
    const ek = (u: number, v: number) => (u < v ? `${u},${v}` : `${v},${u}`);
    for (let t = 0; t < tris.length; t += 3) for (const [u, v] of [[tris[t], tris[t + 1]], [tris[t + 1], tris[t + 2]], [tris[t + 2], tris[t]]]) { const key = ek(u, v); edgeCount.set(key, (edgeCount.get(key) ?? 0) + 1); }
    const wall: number[] = [];
    for (const [key, c] of edgeCount) {
      if (c !== 1) continue;
      const [u, v] = key.split(',').map(Number);
      const ax = pos.getX(u), az = pos.getZ(u), ay = pos.getY(u), bx = pos.getX(v), bz = pos.getZ(v), by = pos.getY(v);
      wall.push(ax, ay, az, bx, by, bz, ax, base, az, bx, by, bz, bx, base, bz, ax, base, az);
    }
    if (wall.length) {
      const wg = new THREE.BufferGeometry();
      wg.setAttribute('position', new THREE.Float32BufferAttribute(wall, 3));
      wg.computeVertexNormals();
      scene.add(new THREE.Mesh(wg, new THREE.MeshLambertMaterial({ color: 0x8a6a4a, side: THREE.DoubleSide })));
      const bottom = new THREE.Mesh(new THREE.PlaneGeometry(W * cell, H * cell).rotateX(Math.PI / 2), new THREE.MeshLambertMaterial({ color: 0x5c4630 }));
      bottom.position.y = base - 0.01;
      bottom.scale.set(0.999, 1, 0.999);
      if (!sim.mask) scene.add(bottom);
    }

    const waterGeo = ground.clone();
    const wpos = waterGeo.attributes.position as THREE.BufferAttribute;
    scene.add(new THREE.Mesh(waterGeo, new THREE.MeshPhongMaterial({ color: 0x1f6fd1, transparent: true, opacity: 0.8, shininess: 80 })));
    waterRef.current = (d) => {
      for (let k = 0; k < W * H; k++) {
        const v = d ? d[k] : 0;
        wpos.setY(k, heightAt(k) + (v > 0.015 ? v * exag : -0.06 * exag));
      }
      wpos.needsUpdate = true;
      waterGeo.computeVertexNormals();
    };
    waterRef.current(null);

    const onResize = () => { const w2 = el.clientWidth, h2 = Math.max(300, el.clientHeight); renderer.setSize(w2, h2); camera.aspect = w2 / h2; camera.updateProjectionMatrix(); };
    window.addEventListener('resize', onResize);
    let raf = 0;
    const loop = () => { raf = requestAnimationFrame(loop); controls.update(); renderer.render(scene, camera); };
    loop();
    return () => { window.removeEventListener('resize', onResize); cancelAnimationFrame(raf); controls.dispose(); renderer.dispose(); el.removeChild(renderer.domElement); waterRef.current = null; };
  }, [sim, exag, surface, paint, tex, zone, g]);

  // show the chosen frame
  const frames = result && result.surface === surface ? result.r.frames : null;
  useEffect(() => { waterRef.current?.(frames ? frames[Math.min(frameIx, frames.length - 1)].depth : null); }, [frames, frameIx, sim, exag, surface]);
  useEffect(() => {
    if (!playing || !frames) return;
    const t = setInterval(() => setFrameIx((i) => { if (i >= frames.length - 1) { setPlaying(false); return i; } return i + 1; }), speed === 'slow' ? 260 : speed === 'fast' ? 50 : 120);
    return () => clearInterval(t);
  }, [playing, frames, speed]);

  function toggleRec() {
    if (rec) { rec.stop(); setRec(null); return; }
    const cv = canvasRef.current;
    if (!cv || !('captureStream' in cv) || typeof MediaRecorder === 'undefined') return;
    const chunks: Blob[] = [];
    const mr = new MediaRecorder(cv.captureStream(30), { mimeType: MediaRecorder.isTypeSupported('video/webm;codecs=vp9') ? 'video/webm;codecs=vp9' : 'video/webm' });
    mr.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    mr.onstop = () => {
      const url = URL.createObjectURL(new Blob(chunks, { type: 'video/webm' }));
      const a = document.createElement('a'); a.href = url; a.download = `${fileBase || 'field'}-3d.webm`; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    };
    mr.start(); setRec(mr);
  }

  const r = result?.r;
  const flowTxt = (q: number) => (U.sys === 'us' ? `${(q * CFS).toFixed(1)} cfs` : `${q.toFixed(2)} m³/s`);
  const depthTxt = (rr: FlowResult) => { let m = 0; for (const v of rr.maxDepth) if (v > m) m = v; return U.depth(m); };
  const fr = frames ? frames[Math.min(frameIx, frames.length - 1)] : null;

  const groupKeys = Object.keys(SOIL_GROUPS);
  const gi = groupKeys.indexOf(soilGroup);
  const inch = (mm: number) => (U.sys === 'us' ? `${(mm / 25.4).toFixed(2)} in` : `${mm.toFixed(0)} mm`);
  const fell = fr ? Math.min(fr.t, stormMin * 60) / 3600 * rainIn * 25.4 : 0;
  let deep = 0, wetOver = 0;
  if (fr) for (const v of fr.depth) { if (v > deep) deep = v; if (v > 0.0254) wetOver++; }
  const hrs = (m: number) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;

  return (
    <div className="three-full">
      <div ref={host} className="three-host" />
      {onBack && <button className="back-map" onClick={onBack}>‹ Map</button>}
      <div className="rain-stats">
        <div>{busy ? busy : fr ? (fr.t <= stormMin * 60 ? 'Raining' : 'Rain stopped') : 'Ready'} {fr ? hrs(Math.round(fr.t / 60)) : '0:00'} · {inch(fell)} fell</div>
        <div>Over {U.sys === 'us' ? '1 in' : '25 mm'}: {U.area(wetOver * sim.cell * sim.cell)} {U.areaUnit} · deepest {inch(deep * 1000)}</div>
        <div>Ran off: {r ? inch((r.runoff / Math.max(1e-9, r.rained)) * rainIn * 25.4 * stormMin / 60) : inch(0)} · on field {r ? inch((r.stored / Math.max(1e-9, r.rained)) * rainIn * 25.4 * stormMin / 60) : inch(0)}</div>
      </div>
      <div className="rain-panel">
        <div className="row">
          <button className="blue" disabled={!!busy} onClick={() => run(surface)}>▶ Rain</button>
          <button className="icon" title="Reset" onClick={() => { setResult(null); setCompare(null); setFrameIx(0); setPlaying(false); }}>↺</button>
          <button className="icon" title={playing ? 'Pause' : 'Play'} disabled={!frames} onClick={() => { if (frames && frameIx >= frames.length - 1) setFrameIx(0); setPlaying((p) => !p); }}>{playing ? '❚❚' : '►'}</button>
          <button className={`icon rec ${rec ? 'on' : ''}`} title={rec ? 'Stop recording and save the video' : 'Record a video of the 3D view'} aria-pressed={!!rec} onClick={toggleRec}>●</button>
          {busy && <span className="small muted">{Math.round(progress * 100)}%</span>}
        </div>
        <div className="seg2">
          <button className={paint === 'elevation' ? 'on' : ''} onClick={() => setPaint('elevation')}>Elevation</button>
          <button className={paint === 'imagery' ? 'on' : ''} disabled={!zone} onClick={() => setPaint('imagery')}>Imagery</button>
        </div>
        {texErr && <p className="small muted">{texErr}</p>}
        <div className="seg2">
          <button className={surface === 'existing' ? 'on' : ''} onClick={() => setSurface('existing')}>Existing</button>
          <button className={surface === 'design' ? 'on' : ''} disabled={!design} onClick={() => setSurface('design')}>Design</button>
        </div>
        <div className="sl"><span>Rain</span><em>{U.sys === 'us' ? `${rainIn.toFixed(2)} in/hr` : `${(rainIn * 25.4).toFixed(0)} mm/hr`}</em></div>
        <input type="range" min={0.1} max={6} step={0.05} value={rainIn} onChange={(e) => setRainIn(+e.target.value)} />
        <div className="sl"><span>Storm length</span><em>{hrs(stormMin)} ({inch(rainIn * 25.4 * stormMin / 60)} total)</em></div>
        <input type="range" min={10} max={720} step={10} value={stormMin} onChange={(e) => setStormMin(+e.target.value)} />
        <div className="sl"><span>Soaks in</span><em>{inch(SOIL_GROUPS[soilGroup].mmH)}/hr · {SOIL_GROUPS[soilGroup].label.replace(/\s*\(.*\)$/, '')}</em></div>
        <input type="range" min={0} max={groupKeys.length - 1} step={1} value={gi} onChange={(e) => setSoilGroup(groupKeys[+e.target.value])} />
        <div className="sl"><span>Height stretch</span><em>{exag}×</em></div>
        <input type="range" min={1} max={40} step={1} value={exag} onChange={(e) => setExag(+e.target.value)} aria-label="Height stretch" />
        <div className="seg2">
          {(['slow', 'normal', 'fast'] as const).map((v) => <button key={v} className={speed === v ? 'on' : ''} onClick={() => setSpeed(v)}>{v[0].toUpperCase() + v.slice(1)}</button>)}
        </div>
        {frames && <input aria-label="Time" type="range" min={0} max={frames.length - 1} value={frameIx} onChange={(e) => { setPlaying(false); setFrameIx(+e.target.value); }} />}
        <button className="more" onClick={() => setMore(!more)}>{more ? '▾' : '▸'} More</button>
        {more && (
          <div className="stack-v">
            <label>Then watch <input type="number" min={0} max={1440} value={afterMin} onChange={(e) => setAfterMin(+e.target.value)} /> min</label>
            <label>Detail <select value={detail} onChange={(e) => setDetail(e.target.value as 'normal' | 'fine')}><option value="normal">Normal</option><option value="fine">Fine (slower)</option></select></label>
            <button disabled={!!busy || !design} onClick={runCompare}>Compare before and after grading</button>
            {r && <Hydrograph r={r} stormSec={stormMin * 60} flowTxt={flowTxt} />}
            {r && <table className="mini"><tbody>
              <tr><th>Rain on the field</th><td>{U.vol(r.rained)} {U.volUnit}</td></tr>
              <tr><th>Ran off</th><td>{U.vol(r.runoff)} {U.volUnit} ({((r.runoff / Math.max(r.rained, 1e-9)) * 100).toFixed(0)}%)</td></tr>
              <tr><th>Soaked in</th><td>{U.vol(r.soaked)} {U.volUnit}</td></tr>
              <tr><th>Peak outflow</th><td>{flowTxt(r.peakQ)} at {Math.round(r.peakT / 60)} min</td></tr>
              <tr><th>Deepest water</th><td>{depthTxt(r)}</td></tr>
            </tbody></table>}
            {compare && <table className="mini"><thead><tr><th /><th>Existing</th><th>Graded</th></tr></thead><tbody>
              <tr><th>Peak outflow</th><td>{flowTxt(compare.before.peakQ)}</td><td>{flowTxt(compare.after.peakQ)}</td></tr>
              <tr><th>Ran off</th><td>{U.vol(compare.before.runoff)}</td><td>{U.vol(compare.after.runoff)}</td></tr>
              <tr><th>Standing at end</th><td>{U.area(compare.before.endWetArea)}</td><td>{U.area(compare.after.endWetArea)}</td></tr>
            </tbody></table>}
            <p className="muted small">Shallow-water model (local inertial, Bates et al. 2010), Manning's n 0.035, {U.dist(sim.cell)} grid. Drag to orbit, scroll to zoom.</p>
          </div>
        )}
      </div>
    </div>
  );
}

function Hydrograph({ r, stormSec, flowTxt }: { r: FlowResult; stormSec: number; flowTxt: (q: number) => string }) {
  const W = 320, H = 120, P = 26;
  const tMax = r.hydro.length ? r.hydro[r.hydro.length - 1].t : 1;
  const qMax = Math.max(1e-6, ...r.hydro.map((p) => p.q));
  const x = (t: number) => P + ((W - P - 6) * t) / tMax, y = (q: number) => H - 18 - ((H - 26) * q) / qMax;
  const d = r.hydro.map((p, k) => `${k ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.q).toFixed(1)}`).join('');
  return (
    <svg className="hydro" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Outflow over time, peak ${flowTxt(r.peakQ)}`}>
      <rect x={P} y={8} width={Math.max(0, x(Math.min(stormSec, tMax)) - P)} height={H - 26} fill="currentColor" opacity={0.06} />
      <line x1={P} x2={W - 6} y1={H - 18} y2={H - 18} stroke="currentColor" opacity={0.3} />
      <path d={d} fill="none" stroke="#1f6fd1" strokeWidth={2} />
      <text x={P} y={H - 4} fontSize={10} fill="currentColor" opacity={0.7}>0</text>
      <text x={W - 6} y={H - 4} fontSize={10} textAnchor="end" fill="currentColor" opacity={0.7}>{Math.round(tMax / 60)} min</text>
      <text x={P + 4} y={16} fontSize={10} fill="currentColor" opacity={0.7}>Outflow, peak {flowTxt(r.peakQ)} · shaded = raining</text>
    </svg>
  );
}

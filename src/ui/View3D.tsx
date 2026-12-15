import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Grid } from '../core/grid';
import { coarsen, FlowInput, FlowResult, SOIL_GROUPS } from '../core/flow';
import type { Units } from '../core/units';
import { elevColor, cutFillColor } from './render';
import FlowWorker from './flowWorker?worker&inline';

interface Props {
  g: Grid;
  mask: Uint8Array | null;
  design: Float32Array | null; // design surface z (NaN outside), same grid
  cutfill: Float32Array | null;
  units: Units;
}

type Surface = 'existing' | 'design';
const CFS = 35.3146667; // ft³/s per m³/s

function runFlow(input: FlowInput, onProgress: (p: number) => void): Promise<FlowResult> {
  return new Promise((resolve, reject) => {
    const wk = new FlowWorker();
    wk.onmessage = (e: MessageEvent<{ progress?: number; result?: FlowResult }>) => {
      if (e.data.result) { resolve(e.data.result); wk.terminate(); }
      else if (e.data.progress != null) onProgress(e.data.progress);
    };
    wk.onerror = (e) => { reject(new Error(e.message)); wk.terminate(); };
    wk.postMessage({ id: 1, input });
  });
}

export function View3D({ g, mask, design, cutfill, units: U }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const [exag, setExag] = useState(40);
  const [surface, setSurface] = useState<Surface>('existing');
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
      setSurface(s); setResult({ surface: s, r }); setFrameIx(r.frames.length - 1); setPlaying(false);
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
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    const width = el.clientWidth, height = Math.max(380, Math.min(640, width * 0.62));
    renderer.setSize(width, height);
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xdfe7ea);
    const camera = new THREE.PerspectiveCamera(45, width / height, 1, 50000);
    const span = Math.max(W, H) * cell;
    camera.position.set(span * 0.5, span * 0.6, span * 0.8);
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
    ground.computeVertexNormals();
    scene.add(new THREE.Mesh(ground, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })));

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

    let raf = 0;
    const loop = () => { raf = requestAnimationFrame(loop); controls.update(); renderer.render(scene, camera); };
    loop();
    return () => { cancelAnimationFrame(raf); controls.dispose(); renderer.dispose(); el.removeChild(renderer.domElement); waterRef.current = null; };
  }, [sim, exag, surface]);

  // show the chosen frame
  const frames = result && result.surface === surface ? result.r.frames : null;
  useEffect(() => { waterRef.current?.(frames ? frames[Math.min(frameIx, frames.length - 1)].depth : null); }, [frames, frameIx, sim, exag, surface]);
  useEffect(() => {
    if (!playing || !frames) return;
    const t = setInterval(() => setFrameIx((i) => { if (i >= frames.length - 1) { setPlaying(false); return i; } return i + 1; }), 120);
    return () => clearInterval(t);
  }, [playing, frames]);

  const r = result?.r;
  const flowTxt = (q: number) => (U.sys === 'us' ? `${(q * CFS).toFixed(1)} cfs` : `${q.toFixed(2)} m³/s`);
  const depthTxt = (rr: FlowResult) => { let m = 0; for (const v of rr.maxDepth) if (v > m) m = v; return U.depth(m); };
  const fr = frames ? frames[Math.min(frameIx, frames.length - 1)] : null;

  return (
    <div className="three">
      <div className="row wrap">
        <label>Surface <select value={surface} onChange={(e) => setSurface(e.target.value as Surface)}>
          <option value="existing">Existing ground</option>
          <option value="design" disabled={!design}>After grading (cut/fill colours)</option>
        </select></label>
        <label>Height × <input type="range" min={5} max={120} value={exag} onChange={(e) => setExag(+e.target.value)} /> {exag}</label>
      </div>
      <div ref={host} className="three-host" />
      <div className="row wrap">
        <label>Rain <input type="number" min={0.1} max={10} step={0.1} value={U.sys === 'us' ? rainIn : +(rainIn * 25.4).toFixed(0)} onChange={(e) => setRainIn(U.sys === 'us' ? +e.target.value : +e.target.value / 25.4)} /> {U.sys === 'us' ? 'in/h' : 'mm/h'}</label>
        <label>Storm <input type="number" min={5} max={1440} value={stormMin} onChange={(e) => setStormMin(+e.target.value)} /> min</label>
        <label>Then watch <input type="number" min={0} max={1440} value={afterMin} onChange={(e) => setAfterMin(+e.target.value)} /> min</label>
        <label>Soil group <select value={soilGroup} onChange={(e) => setSoilGroup(e.target.value)}>{Object.entries(SOIL_GROUPS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}</select></label>
        <label>Detail <select value={detail} onChange={(e) => setDetail(e.target.value as 'normal' | 'fine')}><option value="normal">Normal</option><option value="fine">Fine (slower)</option></select></label>
      </div>
      <div className="row wrap">
        <button className="primary" disabled={!!busy} onClick={() => run(surface)}>Run rain on {surface === 'design' ? 'graded' : 'existing'} field</button>
        <button disabled={!!busy || !design} onClick={runCompare}>Compare before and after grading</button>
        {busy && <span className="small">{busy} {Math.round(progress * 100)}%</span>}
      </div>
      {frames && (
        <div className="row wrap">
          <button onClick={() => { if (frameIx >= frames.length - 1) setFrameIx(0); setPlaying((p) => !p); }}>{playing ? 'Pause' : 'Play'}</button>
          <input aria-label="Time" type="range" min={0} max={frames.length - 1} value={frameIx} onChange={(e) => { setPlaying(false); setFrameIx(+e.target.value); }} style={{ flex: '1 1 240px' }} />
          <span className="small">{fr ? `${Math.round(fr.t / 60)} min${fr.t <= stormMin * 60 ? ' · raining' : ' · rain stopped'}` : ''}</span>
        </div>
      )}
      {r && (
        <div className="flowstats">
          <Hydrograph r={r} stormSec={stormMin * 60} flowTxt={flowTxt} />
          <table className="mini">
            <tbody>
              <tr><th>Rain on the field</th><td>{U.vol(r.rained)} {U.volUnit}</td></tr>
              <tr><th>Ran off the field</th><td>{U.vol(r.runoff)} {U.volUnit} ({((r.runoff / Math.max(r.rained, 1e-9)) * 100).toFixed(0)}%)</td></tr>
              <tr><th>Soaked in</th><td>{U.vol(r.soaked)} {U.volUnit}</td></tr>
              <tr><th>Still on the field</th><td>{U.vol(r.stored)} {U.volUnit}</td></tr>
              <tr><th>Peak outflow</th><td>{flowTxt(r.peakQ)} at {Math.round(r.peakT / 60)} min</td></tr>
              <tr><th>Standing water at the end</th><td>{U.area(r.endWetArea)} {U.areaUnit} deeper than {U.depth(0.015)}</td></tr>
              <tr><th>Deepest water</th><td>{depthTxt(r)}</td></tr>
            </tbody>
          </table>
        </div>
      )}
      {compare && (
        <table className="mini compare">
          <thead><tr><th /><th>Existing</th><th>After grading</th></tr></thead>
          <tbody>
            <tr><th>Peak outflow</th><td>{flowTxt(compare.before.peakQ)}</td><td>{flowTxt(compare.after.peakQ)}</td></tr>
            <tr><th>Ran off</th><td>{U.vol(compare.before.runoff)} {U.volUnit}</td><td>{U.vol(compare.after.runoff)} {U.volUnit}</td></tr>
            <tr><th>Standing water at the end</th><td>{U.area(compare.before.endWetArea)} {U.areaUnit}</td><td>{U.area(compare.after.endWetArea)} {U.areaUnit}</td></tr>
            <tr><th>Water left on the field</th><td>{U.vol(compare.before.stored)} {U.volUnit}</td><td>{U.vol(compare.after.stored)} {U.volUnit}</td></tr>
            <tr><th>Deepest water</th><td>{depthTxt(compare.before)}</td><td>{depthTxt(compare.after)}</td></tr>
          </tbody>
        </table>
      )}
      <p className="muted small">
        Shallow-water model (local inertial, Bates et al. 2010) with Manning's n 0.035 on a {U.dist(sim.cell)} grid inside the field. Water leaving the field edge counts as runoff.
        Soak-in uses the NRCS TR-55 minimum rate for the soil group. Lidar can't see culverts or tile, so real drainage may be better. Drag to orbit, scroll to zoom.
      </p>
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

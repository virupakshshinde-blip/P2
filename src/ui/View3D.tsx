import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import type { Grid } from '../core/grid';
import { createRain, downsample, RainState, stepRain, storedVolume } from '../core/rain';
import { elevColor, cutFillColor } from './render';

interface Props {
  g: Grid;
  mask: Uint8Array | null;
  design: Float32Array | null; // design surface z (NaN outside), same grid
  cutfill: Float32Array | null;
}

export function View3D({ g, mask, design, cutfill }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const [exag, setExag] = useState(40);
  const [surface, setSurface] = useState<'existing' | 'design'>('existing');
  const [running, setRunning] = useState(false);
  const [rainMmH, setRainMmH] = useState(50);
  const [infilMmH, setInfilMmH] = useState(5);
  const [stormMin, setStormMin] = useState(60);
  const [stats, setStats] = useState('');
  const sim = useRef<{ state: RainState | null; running: boolean; rain: number; infil: number; storm: number; reset: () => void }>({ state: null, running: false, rain: 50, infil: 5, storm: 60, reset: () => {} });
  sim.current.running = running;
  sim.current.rain = rainMmH;
  sim.current.infil = infilMmH;
  sim.current.storm = stormMin;

  useEffect(() => {
    const el = host.current!;
    const f = Math.max(1, Math.ceil(Math.max(g.w, g.h) / 200));
    // clip to the boundary bounding box so the 3D view focuses on the field
    let src = g.z;
    if (surface === 'design' && design) {
      src = new Float32Array(g.z.length);
      for (let k = 0; k < src.length; k++) src[k] = Number.isNaN(design[k]) ? g.z[k] : design[k];
    }
    const ds = downsample(src, g.w, g.h, f);
    const cfd = cutfill ? downsample(cutfill, g.w, g.h, f).z : null;
    const W = ds.w, H = ds.h, cell = g.cell * f;
    let zmin = Infinity, zmax = -Infinity;
    for (const v of ds.z) if (!Number.isNaN(v)) { zmin = Math.min(zmin, v); zmax = Math.max(zmax, v); }
    const zr = Math.max(0.5, zmax - zmin);

    const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
    const width = el.clientWidth, height = Math.max(360, Math.min(620, width * 0.7));
    renderer.setSize(width, height);
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0xdfe7ea);
    const camera = new THREE.PerspectiveCamera(45, width / height, 1, 50000);
    const span = Math.max(W, H) * cell;
    camera.position.set(span * 0.55, span * 0.55, span * 0.75);
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.set(0, 0, 0);
    controls.update();
    scene.add(new THREE.HemisphereLight(0xffffff, 0x445544, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(-span, span * 1.2, -span * 0.5);
    scene.add(sun);

    const ground = new THREE.PlaneGeometry(W * cell, H * cell, W - 1, H - 1);
    ground.rotateX(-Math.PI / 2);
    const pos = ground.attributes.position as THREE.BufferAttribute;
    const cols = new Float32Array(W * H * 3);
    const heightAt = (k: number) => (Number.isNaN(ds.z[k]) ? 0 : (ds.z[k] - zmin) * exag);
    for (let k = 0; k < W * H; k++) {
      pos.setY(k, heightAt(k));
      let c = elevColor((ds.z[k] - zmin) / zr);
      if (surface === 'design' && cfd && !Number.isNaN(cfd[k])) c = cutFillColor(cfd[k], 0.3);
      cols[k * 3] = c[0] / 255; cols[k * 3 + 1] = c[1] / 255; cols[k * 3 + 2] = c[2] / 255;
    }
    ground.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    ground.computeVertexNormals();
    scene.add(new THREE.Mesh(ground, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })));

    const waterGeo = ground.clone();
    const wpos = waterGeo.attributes.position as THREE.BufferAttribute;
    const water = new THREE.Mesh(waterGeo, new THREE.MeshPhongMaterial({ color: 0x1f6fd1, transparent: true, opacity: 0.78, shininess: 80 }));
    scene.add(water);

    const state = createRain(ds.z, W, H, cell);
    sim.current.state = state;
    const updateWater = () => {
      for (let k = 0; k < W * H; k++) {
        const d = state.water[k];
        wpos.setY(k, heightAt(k) + (d > 0.015 ? d * exag : -0.05 * exag));
      }
      wpos.needsUpdate = true;
      waterGeo.computeVertexNormals();
    };
    updateWater();
    sim.current.reset = () => {
      state.water.fill(0); state.rained = 0; state.infiltrated = 0; state.runoff = 0; state.time = 0;
      updateWater();
      setStats('');
    };

    let raf = 0, frame = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      if (sim.current.running) {
        const dt = 15; // seconds of storm per step; ~30 storm-minutes per second at 60 fps
        for (let s = 0; s < 2; s++) {
          const raining = state.time < sim.current.storm * 60;
          stepRain(state, dt, raining ? sim.current.rain / 1000 / 3600 : 0, sim.current.infil / 1000 / 3600);
        }
        if (frame++ % 3 === 0) {
          updateWater();
          let maxD = 0;
          for (const v of state.water) if (v > maxD) maxD = v;
          const area = W * H * cell * cell;
          setStats(`${state.time < sim.current.storm * 60 ? 'Raining' : 'Rain stopped, water still moving'} · ${(state.time / 60).toFixed(0)} min · rain ${((state.rained / area) * 1000).toFixed(1)} mm · standing water ${Math.round(storedVolume(state)).toLocaleString('en-US')} m³ · ran off edges ${Math.round(state.runoff).toLocaleString('en-US')} m³ · deepest ${(maxD * 100).toFixed(1)} cm`);
        }
      }
      controls.update();
      renderer.render(scene, camera);
    };
    loop();
    return () => {
      cancelAnimationFrame(raf);
      controls.dispose();
      renderer.dispose();
      el.removeChild(renderer.domElement);
    };
  }, [g, design, cutfill, exag, surface, mask]);

  return (
    <div>
      <div className="row wrap">
        <label>Surface <select value={surface} onChange={(e) => setSurface(e.target.value as 'existing' | 'design')}>
          <option value="existing">Existing ground</option>
          <option value="design" disabled={!design}>After grading (cut/fill colours)</option>
        </select></label>
        <label>Height × <input type="range" min={5} max={120} value={exag} onChange={(e) => setExag(+e.target.value)} /> {exag}</label>
      </div>
      <div ref={host} className="three-host" />
      <div className="row wrap">
        <button className="primary" onClick={() => setRunning((r) => !r)}>{running ? 'Pause rain' : 'Start rain'}</button>
        <button onClick={() => { setRunning(false); sim.current.reset(); }}>Reset water</button>
        <label>Rain <input type="number" min={1} max={300} value={rainMmH} onChange={(e) => setRainMmH(+e.target.value)} /> mm/h</label>
        <label>Storm <input type="number" min={5} max={1440} value={stormMin} onChange={(e) => setStormMin(+e.target.value)} /> min</label>
        <label>Soak-in <input type="number" min={0} max={100} value={infilMmH} onChange={(e) => setInfilMmH(+e.target.value)} /> mm/h</label>
      </div>
      <p className="muted small">{stats || 'Drag to orbit, scroll to zoom. Start rain to see where water deeper than 1.5 cm stands. Simple head-difference model on a coarser grid, for a quick look only.'}</p>
    </div>
  );
}

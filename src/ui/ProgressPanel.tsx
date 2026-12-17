// Before/after progress check: as-built heights from field mode or a survey CSV, compared with the design.
import { useEffect, useMemo, useState } from 'react';
import type { Grid, Pt } from '../core/grid';
import type { Units } from '../core/units';
import type { Shot } from '../core/fieldMode';
import { AsBuilt, autoOffset, checkProgress, progressCsv, ProgressResult } from '../core/progress';
import { parseSurveyCsv } from '../core/survey';
import { lonLatToUtm } from '../core/utm';

export interface AsBuiltSet { pts: AsBuilt[]; label: string; phone: boolean }
type Datum = 'auto' | 'none' | 'manual';

/** Colour of a checked point on the map and in the PDF. */
export const STATUS_COLOR: Record<string, string> = { ongrade: '#2f9e44', cut: '#c23a22', fill: '#2a6fc0', overcut: '#f08c00', overfill: '#f08c00', outside: '#8a8f93' };

export function useProgressCheck(g: Grid, mask: Uint8Array | null, surface: Float32Array | null, fieldKey: string) {
  const [set, setSet] = useState<AsBuiltSet | null>(null);
  const [tol, setTol] = useState(0.03);
  const [datum, setDatum] = useState<Datum>('none');
  const [manual, setManual] = useState(0);
  const [show, setShow] = useState(true);
  // as-built points belong to the field they were measured on
  useEffect(() => { setSet(null); }, [fieldKey]);
  const auto = useMemo(() => (set && mask && surface ? autoOffset(g, mask, surface, set.pts, tol) : null), [set, g, mask, surface, tol]);
  const offset = datum === 'auto' ? auto?.offset ?? 0 : datum === 'manual' ? manual : 0;
  const result = useMemo<ProgressResult | null>(() => (set && mask && surface ? checkProgress(g, mask, surface, set.pts, { tol, offset }) : null), [set, g, mask, surface, tol, offset]);
  const load = (s: AsBuiltSet) => { setSet(s); setDatum(s.phone ? 'auto' : 'none'); setShow(true); };
  const mapPts = useMemo(() => (result && show ? result.points.map((p) => ({ pt: [p.x, p.y] as Pt, color: STATUS_COLOR[p.status], remaining: p.remaining, id: p.id })) : []), [result, show]);
  return { set, load, clear: () => setSet(null), tol, setTol, datum, setDatum, manual, setManual, show, setShow, auto, offset, result, mapPts };
}
export type ProgressCheck = ReturnType<typeof useProgressCheck>;

/** Tolerance choices in display units, keeping the current value even when it reads the same as a listed one. */
function tolOptions(base: number[], cur: number, U: Units): [number, string][] {
  const out = new Map<string, number>();
  for (const v of base) out.set(U.depth(v), v);
  out.set(U.depth(cur), cur);
  return [...out].map(([t, v]) => [v, t] as [number, string]).sort((a, b) => a[0] - b[0]);
}

const MAX_BYTES = 50 * 1024 * 1024, MAX_POINTS = 200_000;

/** Shots recorded in field mode that carry a measured height. */
export function shotsAsBuilt(shots: Shot[]): AsBuilt[] {
  return shots.filter((s) => Number.isFinite(s.z)).map((s) => ({ x: s.x, y: s.y, z: s.z!, zAcc: s.zAcc, id: String(s.n) }));
}

export function ProgressPanel({ pc, shots, U, zone, epsg, onMsg, onSave, onPdf, toLonLat, fileBase, busy }: {
  pc: ProgressCheck; shots: Shot[]; U: Units; zone: number; epsg: number; fileBase: string; busy: boolean;
  onMsg: (m: string) => void; onSave: (name: string, data: string, type: string) => void; onPdf: () => void;
  toLonLat: (x: number, y: number) => [number, number];
}) {
  const [feet, setFeet] = useState(false);
  const withZ = shotsAsBuilt(shots);
  const r = pc.result, s = r?.stats;
  const pct = (v: number) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '—');
  const zAccs = pc.set?.pts.map((p) => p.zAcc).filter((v): v is number => Number.isFinite(v)).sort((a, b) => a - b) ?? [];
  const zAccMed = zAccs.length ? zAccs[Math.floor(zAccs.length / 2)] : NaN;

  async function onFile(f: File) {
    if (f.size > MAX_BYTES) { onMsg(`That file is ${(f.size / 1048576).toFixed(0)} MB; as-built files over ${MAX_BYTES / 1048576} MB are not read.`); return; }
    try {
      const parsed = parseSurveyCsv(await f.text(), feet ? 0.3048 : 1);
      if (!parsed.points.length) { onMsg('No x,y,z rows found in that file.'); return; }
      if (parsed.points.length > MAX_POINTS) { onMsg(`That file has ${parsed.points.length.toLocaleString()} points; the progress check reads up to ${MAX_POINTS.toLocaleString()}. Thin it first.`); return; }
      const pts = parsed.points.map((p, n) => {
        const [x, y] = parsed.geographic ? lonLatToUtm(p.x, p.y, zone) : feet ? [p.x * 0.3048, p.y * 0.3048] : [p.x, p.y];
        return { x, y, z: p.z, id: String(n + 1) };
      });
      pc.load({ pts, label: f.name, phone: false });
      onMsg(`Read ${pts.length} as-built points from ${f.name}${parsed.skipped ? ` (${parsed.skipped} rows skipped)` : ''}.`);
    } catch (e) { onMsg(`Could not read ${f.name} (${(e as Error).message}).`); }
  }

  return (
    <div className="prog">
      <p className="small muted">After the machines have been through, measure heights across the field and see what is still left to cut or fill.</p>
      <div className="row2">
        <button disabled={!withZ.length} title={withZ.length ? 'Points recorded in field mode that have a measured height' : 'Record points in field mode first. Each needs a height from the GPS.'}
          onClick={() => { pc.load({ pts: withZ, label: `${withZ.length} field-mode point${withZ.length > 1 ? 's' : ''}`, phone: true }); }}>
          📍 Use {withZ.length || ''} field point{withZ.length === 1 ? '' : 's'}
        </button>
        <label className="tool-file btn-like" title="CSV of x,y,z (UTM metres, US feet, or lat/lon) from a rover, total station or TerraGrade's own field-points CSV">⇪ Import as-built CSV
          <input type="file" accept=".csv,.txt,.xyz,.tsv" aria-label="Import as-built CSV" onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) onFile(f); }} /></label>
      </div>
      <label className="small"><input type="checkbox" checked={feet} onChange={(e) => setFeet(e.target.checked)} /> CSV values are in US feet</label>
      {shots.length > 0 && !withZ.length && <p className="small warn-text">The {shots.length} recorded field point{shots.length > 1 ? 's have' : ' has'} no height: this phone's GPS gave none. Use a GPS receiver or import a survey.</p>}
      {pc.set && r && s && (<>
        <div className="row-sb small"><b>{pc.set.label}</b><button className="link" onClick={pc.clear}>Clear</button></div>
        <div className="prog-big"><b className="mono">{pct(s.pctAll)}</b><span>done where checked</span></div>
        <div className="cf2">
          <div><span>Cut left</span><b className="cut mono">{U.vol(s.remCut)}</b><em>{U.volUnit} · {pct(s.pctCut)} done</em></div>
          <div><span>Fill left</span><b className="fill mono">{U.vol(s.remFill)}</b><em>{U.volUnit} · {pct(s.pctFill)} done</em></div>
        </div>
        <table className="kv"><tbody>
          <tr><th>Points</th><td className="mono">{s.onGrade} on grade · {s.cutLeft} cut · {s.fillLeft} fill{s.over ? ` · ${s.over} past grade` : ''}</td></tr>
          {s.n > s.inField && <tr><th>Off the field</th><td className="mono">{s.n - s.inField}</td></tr>}
          <tr><th>Checked</th><td className="mono">{pct(s.coverage)} of the field ({U.area(s.checkedArea)} {U.areaUnit})</td></tr>
          <tr><th>Most left</th><td className="mono">cut {U.depth(s.maxCutLeft)} · fill {U.depth(s.maxFillLeft)}</td></tr>
        </tbody></table>
        {s.coverage < 0.6 && s.inField > 0 && <p className="small warn-text">Only {pct(s.coverage)} of the field is near a measured point; the volumes cover that part only. Walk a grid every {U.dist(Math.max(10, s.radius))} or so for the whole field.</p>}
        {s.inField === 0 && <p className="small warn-text">None of these points are inside the field. Check the coordinate system (UTM metres in this field's zone, or lat/lon).</p>}
        <div className="row-sb"><span className="small">On grade within</span>
          <select value={pc.tol} onChange={(e) => pc.setTol(+e.target.value)} aria-label="On-grade tolerance">
            {tolOptions(U.sys === 'us' ? [0.05, 0.1, 0.15, 0.2].map((f) => f * 0.3048) : [0.02, 0.03, 0.05, 0.1], pc.tol, U).map(([v, t]) => <option key={v} value={v}>±{t}</option>)}
          </select></div>
        <div className="row-sb"><span className="small">Heights</span>
          <select value={pc.datum} onChange={(e) => pc.setDatum(e.target.value as Datum)} aria-label="Height reference">
            <option value="none">Use as measured</option>
            <option value="auto">Match lidar on untouched ground</option>
            <option value="manual">Shift by…</option>
          </select>
          <button className="info" title="Phone and many GPS receivers give heights above the WGS84 ellipsoid, which can be 30 m off lidar heights. 'Match lidar' shifts all points so ground outside the field (or ground the plan does not touch) agrees with the before-work lidar. A survey on the same datum as the lidar needs no shift.">i</button></div>
        {pc.datum === 'manual' && <div className="row-sb"><span className="small">Add to every height ({U.sys === 'us' ? 'ft' : 'm'})</span>
          <input type="number" step={0.01} value={+(U.sys === 'us' ? pc.manual / 0.3048 : pc.manual).toFixed(3)} onChange={(e) => pc.setManual((+e.target.value || 0) * (U.sys === 'us' ? 0.3048 : 1))} /></div>}
        {pc.datum === 'auto' && (pc.auto
          ? <p className="small muted">Shifted {U.depth(pc.auto.offset, true)} to match the lidar at {pc.auto.n} point{pc.auto.n > 1 ? 's' : ''} {pc.auto.from === 'outside' ? 'outside the field' : 'where the plan moves no dirt'}.</p>
          : <p className="small warn-text">No untouched ground to match against. Record a point or two just outside the field, on ground the machines did not move.</p>)}
        {pc.set.phone && Number.isFinite(zAccMed) && zAccMed > 0.1 && <p className="small warn-text">GPS heights are only good to about ±{U.depth(zAccMed)}. That is fine to see which areas are untouched, not to judge grade. Use an RTK receiver or a survey for that.</p>}
        <label className="small"><input type="checkbox" checked={pc.show} onChange={(e) => pc.setShow(e.target.checked)} /> Show what is left on the map</label>
        <div className="row2">
          <button className="green" disabled={busy} onClick={onPdf}>{busy ? 'Working…' : '⇩ Progress report (PDF)'}</button>
          <button onClick={() => onSave(`${fileBase}-progress.csv`, progressCsv(r, epsg, toLonLat), 'text/csv')}>CSV</button>
        </div>
      </>)}
    </div>
  );
}

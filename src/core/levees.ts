import type { Grid, Pt } from './grid';
import { contours, contourLevels, Segment } from './contours';

/** 3×3 mean, repeated; NaN cells stay NaN and are skipped. Takes lidar texture out before tracing levees. */
export function smooth(z: Float32Array, w: number, h: number, passes = 2): Float32Array {
  let a = Float32Array.from(z);
  for (let p = 0; p < passes; p++) {
    const b = new Float32Array(a.length);
    for (let j = 0; j < h; j++)
      for (let i = 0; i < w; i++) {
        const k = j * w + i;
        if (Number.isNaN(a[k])) { b[k] = NaN; continue; }
        let s = 0, c = 0;
        for (let dj = -1; dj <= 1; dj++)
          for (let di = -1; di <= 1; di++) {
            const ii = i + di, jj = j + dj;
            if (ii < 0 || jj < 0 || ii >= w || jj >= h) continue;
            const v = a[jj * w + ii];
            if (!Number.isNaN(v)) { s += v; c++; }
          }
        b[k] = s / c;
      }
    a = b;
  }
  return a;
}

/** Join marching-squares segments into polylines (cell units). */
export function chain(segs: Segment[]): { level: number; pts: Pt[] }[] {
  const key = (p: Pt) => `${Math.round(p[0] * 1e4)},${Math.round(p[1] * 1e4)}`;
  const byLevel = new Map<number, Segment[]>();
  for (const s of segs) { const l = byLevel.get(s.level); if (l) l.push(s); else byLevel.set(s.level, [s]); }
  const out: { level: number; pts: Pt[] }[] = [];
  for (const [level, list] of byLevel) {
    const ends = new Map<string, number[]>();
    list.forEach((s, n) => { for (const p of [s.a, s.b]) { const k = key(p); const e = ends.get(k); if (e) e.push(n); else ends.set(k, [n]); } });
    const used = new Uint8Array(list.length);
    const grow = (pts: Pt[]) => {
      for (;;) {
        const tail = pts[pts.length - 1];
        const next = (ends.get(key(tail)) ?? []).find((n) => !used[n]);
        if (next == null) return;
        used[next] = 1;
        const s = list[next];
        pts.push(key(s.a) === key(tail) ? s.b : s.a);
      }
    };
    for (let n = 0; n < list.length; n++) {
      if (used[n]) continue;
      used[n] = 1;
      const pts: Pt[] = [list[n].a, list[n].b];
      grow(pts);
      pts.reverse();
      grow(pts);
      out.push({ level, pts });
    }
  }
  return out;
}

export interface Levee {
  level: number; // m, water surface the levee holds back
  pts: Pt[]; // UTM
  length: number; // m
}

/**
 * Rice levees along contours at a set vertical drop (the classic layout: each paddy holds water
 * at one level). Traced on the smoothed surface inside the field, skipping ground steeper than `maxSlope`
 * (ditch banks, roads); pieces shorter than `minLength` are dropped.
 */
export function contourLevees(g: Grid, surf: Float32Array, mask: Uint8Array, drop: number, minLength = 30, maxSlope = 0.05): Levee[] {
  const s = smooth(Float32Array.from(surf, (v, k) => (mask[k] ? v : NaN)), g.w, g.h, Math.max(3, Math.round(8 / g.cell)));
  // ditch banks, roads and field edges are too steep for a paddy: leave them out so levees stop there
  const flat = new Uint8Array(mask.length);
  for (let j = 1; j < g.h - 1; j++)
    for (let i = 1; i < g.w - 1; i++) {
      const k = j * g.w + i;
      if (!mask[k]) continue;
      const sx = (s[k + 1] - s[k - 1]) / (2 * g.cell), sy = (s[k + g.w] - s[k - g.w]) / (2 * g.cell);
      const sl = Math.hypot(sx, sy);
      if (Number.isFinite(sl) && sl <= maxSlope) flat[k] = 1;
    }
  let min = Infinity, max = -Infinity;
  for (let k = 0; k < s.length; k++) if (flat[k] && !Number.isNaN(s[k])) { if (s[k] < min) min = s[k]; if (s[k] > max) max = s[k]; }
  if (!Number.isFinite(min) || !(drop > 0)) return [];
  const segs = contours(s, g.w, g.h, contourLevels(min, max, drop), flat);
  const toUtm = (p: Pt): Pt => [g.x0 + (p[0] + 0.5) * g.cell, g.yTop - (p[1] + 0.5) * g.cell];
  return chain(segs)
    .map((c) => {
      const pts = c.pts.map(toUtm);
      let len = 0;
      for (let k = 1; k < pts.length; k++) len += Math.hypot(pts[k][0] - pts[k - 1][0], pts[k][1] - pts[k - 1][1]);
      return { level: c.level, pts: simplify(pts, g.cell * 0.4), length: len };
    })
    .filter((l) => l.length >= minLength)
    .sort((a, b) => b.level - a.level);
}

/** Douglas-Peucker line simplification (tolerance in metres). */
export function simplify(pts: Pt[], tol: number): Pt[] {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const st: [number, number][] = [[0, pts.length - 1]];
  while (st.length) {
    const [a, b] = st.pop()!;
    const [ax, ay] = pts[a], [bx, by] = pts[b];
    const L = Math.hypot(bx - ax, by - ay) || 1e-9;
    let dmax = 0, im = -1;
    for (let k = a + 1; k < b; k++) {
      const d = Math.abs((bx - ax) * (ay - pts[k][1]) - (ax - pts[k][0]) * (by - ay)) / L;
      if (d > dmax) { dmax = d; im = k; }
    }
    if (dmax > tol && im > 0) { keep[im] = 1; st.push([a, im], [im, b]); }
  }
  return pts.filter((_, k) => keep[k]);
}

export function leveesGeoJson(levees: Levee[], toLonLat: (p: Pt) => Pt, depthUnit: 'ft' | 'm'): string {
  const f = depthUnit === 'ft' ? 1 / 0.3048 : 1;
  return JSON.stringify({
    type: 'FeatureCollection',
    features: levees.map((l, n) => ({
      type: 'Feature',
      properties: { levee: n + 1, water_level: +(l.level * f).toFixed(3), unit: depthUnit, length: +(l.length * (depthUnit === 'ft' ? 1 / 0.3048 : 1)).toFixed(1) },
      geometry: { type: 'LineString', coordinates: l.pts.map(toLonLat).map(([x, y]) => [+x.toFixed(7), +y.toFixed(7)]) },
    })),
  });
}

export function leveesKml(levees: Levee[], toLonLat: (p: Pt) => Pt): string {
  const pm = levees.map((l, n) => `<Placemark><name>Levee ${n + 1}</name><Style><LineStyle><color>ff1e90ff</color><width>3</width></LineStyle></Style><LineString><coordinates>${l.pts.map(toLonLat).map(([x, y]) => `${x.toFixed(7)},${y.toFixed(7)},0`).join(' ')}</coordinates></LineString></Placemark>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>TerraGrade levees</name>\n${pm}\n</Document></kml>\n`;
}

/**
 * Paddies a contour levee layout makes: pieces of the field between neighbouring levees (each holds water at one
 * level), counted as connected areas of the same drop band on the smoothed ground. Bits under `minArea` m² are left out.
 */
export function paddies(g: Grid, surf: Float32Array, mask: Uint8Array, drop: number, minArea = 400): { count: number; avgArea: number } {
  if (!(drop > 0)) return { count: 0, avgArea: 0 };
  const s = smooth(Float32Array.from(surf, (v, k) => (mask[k] ? v : NaN)), g.w, g.h, Math.max(3, Math.round(8 / g.cell)));
  const band = new Int32Array(s.length).fill(-1 << 30);
  let total = 0;
  for (let k = 0; k < s.length; k++) if (mask[k] && !Number.isNaN(s[k])) { band[k] = Math.floor(s[k] / drop); total++; }
  const seen = new Uint8Array(s.length), min = minArea / (g.cell * g.cell);
  let count = 0;
  const stack: number[] = [];
  for (let k0 = 0; k0 < s.length; k0++) {
    if (seen[k0] || band[k0] === -1 << 30) continue;
    seen[k0] = 1; stack.push(k0);
    let n = 0;
    while (stack.length) {
      const k = stack.pop()!, i = k % g.w;
      n++;
      for (const nk of [i + 1 < g.w ? k + 1 : -1, i > 0 ? k - 1 : -1, k + g.w < s.length ? k + g.w : -1, k - g.w]) {
        if (nk < 0 || seen[nk] || band[nk] !== band[k]) continue;
        seen[nk] = 1; stack.push(nk);
      }
    }
    if (n >= min) count++;
  }
  return { count, avgArea: count ? (total * g.cell * g.cell) / count : 0 };
}

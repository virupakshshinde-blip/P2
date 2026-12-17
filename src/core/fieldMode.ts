import type { Stake } from './stakes';

/** One phone GPS reading, already projected to the field's UTM zone. */
export interface Fix { x: number; y: number; acc: number; t: number }

/**
 * Smooth phone GPS by averaging recent fixes, each weighted by 1/accuracy².
 * Only fixes from the last `windowMs` and within `jumpM` of the newest one are used,
 * so walking to a new spot resets the average instead of dragging it behind.
 */
export function averageFix(fixes: Fix[], windowMs = 8000, jumpM = 3): Fix | null {
  if (!fixes.length) return null;
  const last = fixes[fixes.length - 1];
  let sw = 0, sx = 0, sy = 0, n = 0;
  // an RTK receiver (cm-level) must not average across a step of a few decimetres
  const reach = last.acc < 0.5 ? Math.max(0.05, last.acc * 4) : Math.max(jumpM, last.acc);
  for (const f of fixes) {
    if (last.t - f.t > windowMs || Math.hypot(f.x - last.x, f.y - last.y) > reach) continue;
    const w = 1 / Math.max(last.acc < 0.5 ? 0.005 : 0.5, f.acc) ** 2;
    sw += w; sx += f.x * w; sy += f.y * w; n++;
  }
  // accuracy of a weighted mean of n independent fixes; phone errors are correlated, so only credit sqrt(n) up to 4x
  const acc = Math.sqrt(1 / sw) * Math.sqrt(n) / Math.min(Math.sqrt(n), 4) ;
  // RTK errors drift slowly (multipath, base), so a few seconds of averaging barely helps: don't claim more than ~30%
  return { x: sx / sw, y: sy / sw, acc: Math.max(acc, last.acc < 0.5 ? last.acc * 0.7 : last.acc / 4), t: last.t };
}

/** Bearing in degrees clockwise from grid north, from (x0,y0) to (x1,y1). */
export function bearing(x0: number, y0: number, x1: number, y1: number): number {
  return (Math.atan2(x1 - x0, y1 - y0) * 180 / Math.PI + 360) % 360;
}

export function compass(deg: number): string {
  return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(deg / 45) % 8];
}

/** Nearest stake to a point, or the named one. */
export function findStake(stakes: Stake[], x: number, y: number, id?: string): { stake: Stake; dist: number; bearing: number } | null {
  let best: Stake | null = null, bd = Infinity;
  for (const s of stakes) {
    if (id && s.id !== id) continue;
    const d = Math.hypot(s.x - x, s.y - y);
    if (d < bd) { bd = d; best = s; }
  }
  return best ? { stake: best, dist: bd, bearing: bearing(x, y, best.x, best.y) } : null;
}

/** A recorded field shot: where the user stood and what the plan said there. */
export interface Shot {
  n: number; t: number; lat: number; lon: number; x: number; y: number; acc: number; ground: number; design: number; stake?: string; note?: string;
  /** Height the receiver measured here (metres, as the receiver reports it), for the after-work progress check. */
  z?: number; zAcc?: number;
  /** position source: 'phone' or the receiver's fix kind ('rtk-fixed', 'rtk-float', 'dgps', 'gps') */
  fix?: string;
  /** ground under the pole tip measured by the receiver (antenna height removed, matched to lidar if set), m */
  rcvGround?: number;
  antenna?: number;
  /** lidar / elevation-file ground at the spot, m (ground_m is the receiver's height when it was in use) */
  lidar?: number;
}

export function shotsCsv(shots: Shot[], epsg: number): string {
  const f = (v: number, d: number) => (Number.isFinite(v) ? v.toFixed(d) : '');
  return [
    `n,time,lat,lon,easting_m,northing_m,epsg,gps_accuracy_m,ground_m,design_m,cut_fill_m,nearest_stake,note,measured_z_m,height_accuracy_m,fix,receiver_ground_m,antenna_height_m,lidar_ground_m`,
    ...shots.map((s) => [s.n, new Date(s.t).toISOString(), f(s.lat, 8), f(s.lon, 8), f(s.x, 3), f(s.y, 3), epsg, f(s.acc, s.acc < 1 ? 3 : 1), f(s.ground, 3), f(s.design, 3), f(s.ground - s.design, 3), s.stake ?? '', JSON.stringify(s.note ?? ''),
      f(s.z ?? NaN, 3), f(s.zAcc ?? NaN, s.zAcc != null && s.zAcc < 0.1 ? 3 : 2),
      s.fix ?? 'phone', s.rcvGround != null ? f(s.rcvGround, 3) : '', s.antenna != null ? f(s.antenna, 3) : '', f(s.lidar ?? s.ground, 3)].join(',')),
  ].join('\n');
}

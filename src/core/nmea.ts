/**
 * NMEA 0183 reader for external GNSS / RTK receivers (Emlid Reach, ArduSimple, u-blox, Unicore…).
 * Reads GGA (position, fix quality, satellites, height), GST (error estimates), RMC (time, validity)
 * and turns them into one fix per epoch. Pure code: no browser APIs, so it is unit tested.
 */

/** GGA fix quality indicator. */
export type FixKind = 'none' | 'gps' | 'dgps' | 'pps' | 'rtk-fixed' | 'rtk-float' | 'estimated' | 'manual' | 'sim';

const KINDS: FixKind[] = ['none', 'gps', 'dgps', 'pps', 'rtk-fixed', 'rtk-float', 'estimated', 'manual', 'sim'];

export const FIX_LABEL: Record<FixKind, string> = {
  none: 'No fix', gps: 'GPS', dgps: 'DGPS', pps: 'PPS', 'rtk-fixed': 'RTK fixed', 'rtk-float': 'RTK float',
  estimated: 'Dead reckoning', manual: 'Manual', sim: 'Simulator',
};

/**
 * Typical horizontal error (m, 1σ) for each fix kind, used only when the receiver sends no GST.
 * RTK fixed is 1 cm + 1 ppm on most receivers; float is decimetres.
 */
const TYPICAL_ACC: Record<FixKind, number> = {
  none: 50, gps: 2.5, dgps: 0.8, pps: 2.5, 'rtk-fixed': 0.02, 'rtk-float': 0.3, estimated: 10, manual: 10, sim: 1,
};

export interface GnssFix {
  lat: number; lon: number;
  /** antenna height above mean sea level (receiver's geoid), m */
  alt: number;
  /** geoid separation from GGA (ellipsoid − geoid), m; NaN if not sent */
  sep: number;
  kind: FixKind;
  sats: number;
  hdop: number;
  /** horizontal error estimate (m, 1σ): from GST if sent, else typical for the fix kind × HDOP */
  acc: number;
  /** vertical error estimate (m, 1σ) */
  vacc: number;
  /** age of RTK corrections in seconds, NaN if not sent */
  age: number;
  /** true when acc/vacc came from the receiver's own GST message */
  fromGst: boolean;
  /** UTC time of day of the fix from GGA, seconds since midnight */
  utc: number;
}

/** XOR checksum of everything between '$' and '*'. */
export function nmeaChecksum(body: string): number {
  let c = 0;
  for (let i = 0; i < body.length; i++) c ^= body.charCodeAt(i);
  return c;
}

/** Split and check one sentence. Returns talker+type ('GNGGA') and fields, or null if malformed or bad checksum. */
export function parseSentence(line: string): { id: string; type: string; f: string[] } | null {
  const s = line.trim();
  if (!s.startsWith('$') || s.length < 7) return null;
  const star = s.lastIndexOf('*');
  const body = star > 0 ? s.slice(1, star) : s.slice(1);
  if (star > 0) {
    const want = parseInt(s.slice(star + 1, star + 3), 16);
    if (!Number.isFinite(want) || want !== nmeaChecksum(body)) return null;
  }
  const f = body.split(',');
  const id = f[0];
  if (!/^[A-Z]{5}$/.test(id) && !/^P[A-Z]{3,}$/.test(id)) return null;
  return { id, type: id.startsWith('P') ? id : id.slice(2), f };
}

/** ddmm.mmmm + hemisphere → decimal degrees. */
export function nmeaDeg(v: string, hemi: string): number {
  if (!v) return NaN;
  const dot = v.indexOf('.');
  const degLen = (dot < 0 ? v.length : dot) - 2;
  if (degLen < 1) return NaN;
  const d = parseInt(v.slice(0, degLen), 10) + parseFloat(v.slice(degLen)) / 60;
  return hemi === 'S' || hemi === 'W' ? -d : d;
}

function hms(v: string): number {
  if (!v || v.length < 6) return NaN;
  return +v.slice(0, 2) * 3600 + +v.slice(2, 4) * 60 + parseFloat(v.slice(4));
}

const num = (v: string | undefined) => (v === undefined || v === '' ? NaN : +v);

/**
 * Feeds raw bytes/text from a receiver and emits one fix per GGA.
 * GST for the same epoch may come before or after GGA; one that arrives later
 * refines the accuracy of the last fix through `onFix` again.
 */
export class NmeaReader {
  private buf = '';
  private gst: { utc: number; acc: number; vacc: number } | null = null;
  private last: GnssFix | null = null;
  /** sentences that failed checksum or parsing, for the status line */
  bad = 0;
  good = 0;
  constructor(private onFix: (f: GnssFix) => void) {}

  push(text: string) {
    this.buf += text;
    if (this.buf.length > 16384) this.buf = this.buf.slice(-4096); // binary junk with no line breaks
    let nl: number;
    while ((nl = this.buf.search(/[\r\n]/)) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (line.trim()) this.line(line);
    }
  }

  line(line: string) {
    const start = line.indexOf('$'); // strip any binary prefix (UBX/RTCM sharing the port)
    if (start < 0) return;
    const p = parseSentence(line.slice(start));
    if (!p) { this.bad++; return; }
    this.good++;
    if (p.type === 'GGA') this.gga(p.f);
    else if (p.type === 'GST') this.gstMsg(p.f);
  }

  private gga(f: string[]) {
    const q = parseInt(f[6], 10);
    const kind = KINDS[q] ?? 'none';
    const lat = nmeaDeg(f[2], f[3]), lon = nmeaDeg(f[4], f[5]);
    if (kind === 'none' || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      this.last = null;
      this.onFix({ lat: NaN, lon: NaN, alt: NaN, sep: NaN, kind: 'none', sats: num(f[7]) || 0, hdop: NaN, acc: Infinity, vacc: Infinity, age: NaN, fromGst: false, utc: hms(f[1]) });
      return;
    }
    const hdop = num(f[8]);
    const utc = hms(f[1]);
    const typ = TYPICAL_ACC[kind] * (Number.isFinite(hdop) && hdop > 1 ? hdop : 1);
    const g = this.gst && Math.abs(this.gst.utc - utc) < 0.6 ? this.gst : null;
    const fix: GnssFix = {
      lat, lon, alt: num(f[9]), sep: num(f[11]), kind, sats: num(f[7]) || 0, hdop,
      acc: g ? g.acc : typ, vacc: g ? g.vacc : typ * 1.8, age: num(f[13]), fromGst: !!g, utc,
    };
    this.last = fix;
    this.onFix(fix);
  }

  private gstMsg(f: string[]) {
    // $--GST,hhmmss.ss,rms,smaj,smin,orient,sigLat,sigLon,sigAlt*cs
    const sLat = num(f[6]), sLon = num(f[7]), sAlt = num(f[8]);
    if (!Number.isFinite(sLat) || !Number.isFinite(sLon)) return;
    this.gst = { utc: hms(f[1]), acc: Math.hypot(sLat, sLon), vacc: Number.isFinite(sAlt) ? sAlt : Math.hypot(sLat, sLon) * 1.8 };
    if (this.last && Math.abs(this.last.utc - this.gst.utc) < 0.6 && !this.last.fromGst) {
      this.last = { ...this.last, acc: this.gst.acc, vacc: this.gst.vacc, fromGst: true };
      this.onFix(this.last);
    }
  }
}

/** Is this fix good enough to set grade with (cm-level)? */
export const gradeGrade = (f: { kind: FixKind; acc: number }) => f.kind === 'rtk-fixed' && f.acc <= 0.05;

/**
 * Ground height under the pole tip from a receiver fix: antenna height above MSL minus pole + antenna height.
 * `offset` is the lidar-matching shift the user set at a known spot (lidar ground − receiver ground), 0 if none.
 */
export function receiverGround(f: GnssFix, antennaH: number, offset = 0): number {
  return f.alt - antennaH + offset;
}

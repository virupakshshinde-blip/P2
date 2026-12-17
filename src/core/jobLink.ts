// Shareable job links: a field's design packed into the address, so an operator opens it straight in field mode.
// The site has no server, so the whole job travels in the link. It goes after '#', which browsers never send
// to the web server: the field outline stays between the people who share the link.
import { validProject, type LonLat, type SavedProject } from './project';
import type { Plane } from './plane';

/** The live site, used when the app runs from a file and has no web address of its own to share. */
export const LIVE_URL = 'https://virupakshshinde-blip.github.io/TerraGrade/';
/** Longest link the app will read (some messengers cut links past this anyway). */
export const MAX_LINK_CHARS = 60_000;
/** Most bytes a link may unpack to, so a crafted link can't fill the phone's memory. */
export const MAX_JOB_BYTES = 2 * 1024 * 1024;
/** Links up to about this long still fit in a QR code a phone camera reads (binary, low error correction). */
export const MAX_QR_CHARS = 2300;

export interface Job extends SavedProject {
  design: 'plane' | 'optimised';
  strips: number;
  stripAxis: 'ns' | 'ew';
  opt?: { minPct: number; maxPct: number; detail: 'fine' | 'normal' | 'smooth'; outlet: 'edge' | 'lowest' };
  /** The designer's planes (plane designs), in the UTM zone below, so the phone stakes the very same design heights. */
  pin?: { zone: number; planes: Plane[] };
  /** What the designer saw, so the phone can say when its own ground heights differ. */
  check?: { cut: number; fill: number; source: string };
}

const E7 = 1e7;
const r3 = (v: number) => Math.round(v * 1000) / 1000;
const r6 = (v: number) => Math.round(v * 1e6) / 1e6;

/** A ring as whole numbers of 1e-7 degrees (about 1 cm), each point stored as the step from the one before. */
function packRing(r: LonLat[]): number[] {
  const out: number[] = [];
  let px = 0, py = 0;
  for (const [lon, lat] of r) {
    const x = Math.round(lon * E7), y = Math.round(lat * E7);
    out.push(x - px, y - py);
    px = x; py = y;
  }
  return out;
}

function unpackRing(a: unknown): LonLat[] | null {
  if (!Array.isArray(a) || a.length % 2 || a.length > 400_000) return null;
  const out: LonLat[] = [];
  let x = 0, y = 0;
  for (let k = 0; k < a.length; k += 2) {
    if (!Number.isInteger(a[k]) || !Number.isInteger(a[k + 1])) return null;
    x += a[k]; y += a[k + 1];
    out.push([x / E7, y / E7]);
  }
  return out;
}

/** The job as the short JSON that goes in a link. */
export function packJob(j: Job): unknown {
  return {
    v: 1, n: j.name, t: j.savedAt, src: j.source === 'sample' ? 's' : 'l',
    b: packRing(j.boundary), s: j.sections.map(packRing),
    r: r3(j.ratio), bal: j.balance === 'field' ? 'f' : 's', sm: j.slopeMode === 'fixed' ? 'f' : 'b', fe: r6(j.fixE), fn: r6(j.fixN),
    u: j.units === 'metric' ? 'm' : 'u', sp: r3(j.stakeSpacing),
    d: j.design === 'optimised' ? 'o' : 'p', st: j.strips, ax: j.stripAxis,
    ...(j.opt ? { o: [r3(j.opt.minPct), r3(j.opt.maxPct), j.opt.detail, j.opt.outlet] } : {}),
    ...(j.pin ? { p: [j.pin.zone, ...j.pin.planes.map((p) => [r3(p.a), r6(p.sx), r6(p.sy), r3(p.xc), r3(p.yc)])] } : {}),
    ...(j.check ? { c: [Math.round(j.check.cut), Math.round(j.check.fill), j.check.source] } : {}),
  };
}

/** A job read back from a link's JSON, or null if it is not one TerraGrade wrote (links can be edited by anyone). */
export function unpackJob(x: unknown): Job | null {
  const q = x as Record<string, unknown>;
  if (!q || typeof q !== 'object' || q.v !== 1) return null;
  const boundary = unpackRing(q.b);
  const sections = Array.isArray(q.s) && q.s.length <= 50 ? q.s.map(unpackRing) : null;
  if (!boundary || !sections || sections.some((l) => !l)) return null;
  const base = validProject({
    name: q.n, savedAt: typeof q.t === 'string' ? q.t.slice(0, 40) : '', source: q.src === 's' ? 'sample' : 'live',
    boundary, sections, ratio: q.r, balance: q.bal === 'f' ? 'field' : q.bal === 's' ? 'section' : null,
    slopeMode: q.sm === 'f' ? 'fixed' : q.sm === 'b' ? 'best' : null, fixE: q.fe, fixN: q.fn,
    units: q.u === 'm' ? 'metric' : q.u === 'u' ? 'us' : null, stakeSpacing: q.sp,
  });
  if (!base || base.ratio <= 0 || base.ratio > 5 || base.stakeSpacing > 1000 || Math.abs(base.fixE) > 100 || Math.abs(base.fixN) > 100) return null;
  const strips = q.st;
  if (!Number.isInteger(strips) || (strips as number) < 1 || (strips as number) > 8) return null;
  if (q.ax !== 'ns' && q.ax !== 'ew') return null;
  if (q.d !== 'p' && q.d !== 'o') return null;
  const job: Job = { ...base, design: q.d === 'o' ? 'optimised' : 'plane', strips: strips as number, stripAxis: q.ax };
  if (q.o !== undefined) {
    const o = q.o as unknown[];
    if (!Array.isArray(o) || o.length !== 4 || !Number.isFinite(o[0]) || !Number.isFinite(o[1])) return null;
    if (o[2] !== 'fine' && o[2] !== 'normal' && o[2] !== 'smooth') return null;
    if (o[3] !== 'edge' && o[3] !== 'lowest') return null;
    job.opt = { minPct: Math.min(5, Math.max(0, o[0] as number)), maxPct: Math.min(20, Math.max(0, o[1] as number)), detail: o[2], outlet: o[3] };
  }
  if (q.p !== undefined) {
    const p = q.p as unknown[];
    if (!Array.isArray(p) || p.length < 2 || p.length > 51 || !Number.isInteger(p[0]) || (p[0] as number) < 1 || (p[0] as number) > 60) return null;
    const planes = p.slice(1).map((v) => (Array.isArray(v) && v.length === 5 && v.every(Number.isFinite) ? { a: v[0], sx: v[1], sy: v[2], xc: v[3], yc: v[4] } as Plane : null));
    if (planes.some((v) => !v)) return null;
    job.pin = { zone: p[0] as number, planes: planes as Plane[] };
  }
  if (q.c !== undefined) {
    const c = q.c as unknown[];
    if (!Array.isArray(c) || c.length !== 3 || !Number.isFinite(c[0]) || !Number.isFinite(c[1]) || typeof c[2] !== 'string') return null;
    job.check = { cut: c[0] as number, fill: c[1] as number, source: (c[2] as string).slice(0, 20) };
  }
  return job;
}

// base64url, so the job survives being pasted into texts, emails and chat apps
function toB64url(b: Uint8Array): string {
  let s = '';
  for (let k = 0; k < b.length; k += 0x8000) s += String.fromCharCode(...b.subarray(k, k + 0x8000));
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  const out = new Uint8Array(bin.length);
  for (let k = 0; k < bin.length; k++) out[k] = bin.charCodeAt(k);
  return out;
}

async function pipe(data: Uint8Array, stream: CompressionStream | DecompressionStream, limit = Infinity): Promise<Uint8Array> {
  const out = new Blob([data as BlobPart]).stream().pipeThrough(stream).getReader();
  const parts: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await out.read();
    if (done) break;
    n += value.length;
    if (n > limit) { await out.cancel(); throw new Error('the job in this link is too big'); }
    parts.push(value);
  }
  const all = new Uint8Array(n);
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return all;
}

const canZip = () => typeof CompressionStream === 'function' && typeof DecompressionStream === 'function';

/** The part after '#': "job=1" + deflated JSON, or "job=0" + plain JSON where the browser can't compress. */
export async function encodeJob(j: Job): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(packJob(j)));
  if (canZip()) return `job=1${toB64url(await pipe(bytes, new CompressionStream('deflate-raw')))}`;
  return `job=0${toB64url(bytes)}`;
}

/** The job in an address's '#' part, null when there is none, or an Error saying why it can't be read. */
export async function decodeJob(hash: string): Promise<Job | null | Error> {
  const h = hash.replace(/^#/, '');
  if (!h.startsWith('job=')) return null;
  if (h.length > MAX_LINK_CHARS) return new Error('the link is too long');
  const kind = h[4], body = h.slice(5);
  try {
    if (!/^[A-Za-z0-9_-]*$/.test(body)) throw new Error('the link is damaged (some of it may have been cut off)');
    let bytes = fromB64url(body);
    if (kind === '1') {
      if (!canZip()) throw new Error('this browser is too old to open job links; update it');
      bytes = await pipe(bytes, new DecompressionStream('deflate-raw'), MAX_JOB_BYTES);
    } else if (kind !== '0') throw new Error('the link was made by a newer TerraGrade');
    if (bytes.length > MAX_JOB_BYTES) throw new Error('the job in this link is too big');
    const job = unpackJob(JSON.parse(new TextDecoder().decode(bytes)));
    if (!job) throw new Error('the link is damaged or was edited');
    return job;
  } catch (e) {
    const m = (e as Error).message;
    return new Error(/link|browser|job/.test(m) ? m : 'the link is damaged (some of it may have been cut off)');
  }
}

/** The full link to share: this site's own address when it has one, otherwise the live site. */
export function jobUrl(hash: string, loc: Pick<Location, 'protocol' | 'origin' | 'pathname'> = location): string {
  const base = /^https?:$/.test(loc.protocol) ? loc.origin + loc.pathname : LIVE_URL;
  return `${base}#${hash}`;
}

/** How far the phone's own design is from the designer's, as a share of the designer's cut (0.05 = 5%). */
export function volumeDrift(check: Job['check'], cut: number, fill: number): number {
  if (!check) return 0;
  const ref = Math.max(check.cut, check.fill, 1);
  return Math.max(Math.abs(cut - check.cut), Math.abs(fill - check.fill)) / ref;
}

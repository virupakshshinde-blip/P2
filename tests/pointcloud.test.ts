import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createLazPerf } from 'laz-perf';
import { readPointCloud, readLasHeader, lasCrs, type LazModule } from '../src/core/pointCloud';
import { sample } from '../src/core/grid';
import { utmToLonLat } from '../src/core/utm';

interface P { x: number; y: number; z: number; cls?: number; withheld?: boolean }

/** Minimal LAS writer: 1.2 format 1, or 1.4 format 6. crs = EPSG (GeoKey) or a WKT string. */
function writeLas(pts: P[], opt: { v14?: boolean; crs?: number | string; scale?: number; offset?: [number, number, number] } = {}): ArrayBuffer {
  const v14 = !!opt.v14, hsize = v14 ? 375 : 227, recLen = v14 ? 30 : 28, fmt = v14 ? 6 : 1;
  const sc = opt.scale ?? 0.001, off = opt.offset ?? [Math.round(pts[0].x), Math.round(pts[0].y), 0];
  const vlrs: { id: number; data: Uint8Array }[] = [];
  if (typeof opt.crs === 'number') {
    const geo = opt.crs >= 32600 || opt.crs >= 26900 ? 3072 : 2048;
    const k = new Uint16Array([1, 1, 0, 2, 1024, 0, 1, geo === 3072 ? 1 : 2, geo, 0, 1, opt.crs]);
    vlrs.push({ id: 34735, data: new Uint8Array(k.buffer) });
  } else if (typeof opt.crs === 'string') vlrs.push({ id: 2112, data: new TextEncoder().encode(opt.crs + '\0') });
  const vlrBytes = vlrs.reduce((s, v) => s + 54 + v.data.byteLength, 0);
  const dataOffset = hsize + vlrBytes;
  const buf = new ArrayBuffer(dataOffset + recLen * pts.length), dv = new DataView(buf), u8 = new Uint8Array(buf);
  u8.set([76, 65, 83, 70]);
  if (v14 && typeof opt.crs === 'string') dv.setUint16(6, 16, true);
  dv.setUint8(24, 1); dv.setUint8(25, v14 ? 4 : 2);
  dv.setUint16(94, hsize, true); dv.setUint32(96, dataOffset, true); dv.setUint32(100, vlrs.length, true);
  dv.setUint8(104, fmt); dv.setUint16(105, recLen, true); dv.setUint32(107, v14 ? 0 : pts.length, true);
  for (let a = 0; a < 3; a++) { dv.setFloat64(131 + a * 8, sc, true); dv.setFloat64(155 + a * 8, off[a], true); }
  const ax = (f: (p: P) => number) => [Math.max(...pts.map(f)), Math.min(...pts.map(f))];
  [ax((p) => p.x), ax((p) => p.y), ax((p) => p.z)].forEach(([mx, mn], a) => { dv.setFloat64(179 + a * 16, mx, true); dv.setFloat64(187 + a * 16, mn, true); });
  if (v14) dv.setBigUint64(247, BigInt(pts.length), true);
  let o = hsize;
  for (const v of vlrs) {
    u8.set(new TextEncoder().encode('LASF_Projection'), o + 2);
    dv.setUint16(o + 18, v.id, true); dv.setUint16(o + 20, v.data.byteLength, true);
    u8.set(v.data, o + 54); o += 54 + v.data.byteLength;
  }
  pts.forEach((p, k) => {
    const b = dataOffset + k * recLen;
    dv.setInt32(b, Math.round((p.x - off[0]) / sc), true); dv.setInt32(b + 4, Math.round((p.y - off[1]) / sc), true); dv.setInt32(b + 8, Math.round((p.z - off[2]) / sc), true);
    const c = p.cls ?? 2;
    if (v14) { dv.setUint8(b + 14, 0x11); dv.setUint8(b + 15, p.withheld ? 4 : 0); dv.setUint8(b + 16, c); }
    else { dv.setUint8(b + 14, 0x09); dv.setUint8(b + 15, c | (p.withheld ? 128 : 0)); }
  });
  return buf;
}

/** A tilted field in UTM 15N: ground every 0.5 m, a third covered by crop 1.5 m up, one low noise point. */
function field(x0 = 769100, y0 = 3954600, n = 120): P[] {
  const pts: P[] = [];
  let s = 3;
  const r = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
    const dx = i * 0.5, dy = j * 0.5, z = 50 + 0.01 * dx - 0.005 * dy;
    pts.push(r() < 0.33 ? { x: x0 + dx, y: y0 + dy, z: z + 1.5, cls: 5 } : { x: x0 + dx, y: y0 + dy, z });
  }
  pts.push({ x: x0 + 30.2, y: y0 + 30.2, z: 0, cls: 7 }, { x: x0 + 20.2, y: y0 + 20.2, z: 999, cls: 2, withheld: true });
  return pts;
}
const plane = (x: number, y: number) => 50 + 0.01 * (x - 769100) - 0.005 * (y - 3954600);

describe('point cloud import (LAS/LAZ)', () => {
  it('reads a LAS 1.2 file with ground class and an EPSG code into a UTM grid', async () => {
    const r = await readPointCloud(writeLas(field(), { crs: 32615 }));
    expect(r.epsg).toBe(32615);
    expect(r.zone).toBe(15);
    expect(r.ground).toBe(true);
    expect(r.used).toBe(120 * 120); // noise and withheld dropped
    for (const [x, y] of [[769110, 3954610], [769150, 3954650], [769130.3, 3954630.3]]) expect(sample(r.g, x, y)).toBeCloseTo(plane(x, y), 1);
    expect(r.note).toMatch(/ground/);
  });

  it('uses the lowest point per cell when nothing is classified as ground, and drops the low spike', async () => {
    const pts = field().map((p) => (p.cls === 7 ? p : { ...p, cls: 1 }));
    pts.push({ x: 769140.1, y: 3954640.1, z: 30, cls: 1 }); // a stray low point that is not flagged as noise
    const r = await readPointCloud(writeLas(pts, { crs: 32615 }));
    expect(r.ground).toBe(false);
    expect(sample(r.g, 769140.1, 3954640.1)).toBeGreaterThan(49);
    let bad = 0, n = 0;
    for (let x = 769105; x < 769155; x += 3.1) for (let y = 3954605; y < 3954655; y += 3.1) { n++; if (Math.abs(sample(r.g, x, y) - plane(x, y)) > 0.2) bad++; }
    expect(bad / n).toBeLessThan(0.1);
  });

  it('reads LAS 1.4 point format 6 with a WKT coordinate system', async () => {
    const wkt = 'PROJCS["WGS 84 / UTM zone 15N",GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563,AUTHORITY["EPSG","7030"]],AUTHORITY["EPSG","6326"]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433],AUTHORITY["EPSG","4326"]],PROJECTION["Transverse_Mercator"],PARAMETER["latitude_of_origin",0],PARAMETER["central_meridian",-93],PARAMETER["scale_factor",0.9996],PARAMETER["false_easting",500000],PARAMETER["false_northing",0],UNIT["metre",1],AUTHORITY["EPSG","32615"]]';
    const buf = writeLas(field(), { v14: true, crs: wkt, offset: [769000, 3954000, 0] });
    const h = readLasHeader(buf);
    expect(h.format).toBe(6);
    expect(lasCrs(h).epsg).toBe(32615);
    const r = await readPointCloud(buf);
    expect(r.used).toBe(120 * 120);
    expect(sample(r.g, 769125, 3954625)).toBeCloseTo(plane(769125, 3954625), 1);
  });

  it('reprojects a lat/lon point cloud into UTM', async () => {
    const pts = field().filter((p) => p.cls !== 7).map((p) => { const [lon, lat] = utmToLonLat(p.x, p.y, 15, true); return { ...p, x: lon, y: lat }; });
    const r = await readPointCloud(writeLas(pts, { crs: 4326, scale: 1e-7 }));
    expect(r.zone).toBe(15);
    expect(sample(r.g, 769130, 3954630)).toBeCloseTo(plane(769130, 3954630), 1);
  });

  it('converts a US-feet state plane file via its WKT', async () => {
    // Arkansas North, NAD83, US feet (EPSG 3433)
    const wkt = 'PROJCS["NAD83 / Arkansas North (ftUS)",GEOGCS["NAD83",DATUM["North_American_Datum_1983",SPHEROID["GRS 1980",6378137,298.257222101]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],PROJECTION["Lambert_Conformal_Conic_2SP"],PARAMETER["standard_parallel_1",36.2333333333333],PARAMETER["standard_parallel_2",34.9333333333333],PARAMETER["latitude_of_origin",34.3333333333333],PARAMETER["central_meridian",-92],PARAMETER["false_easting",1312333.3333],PARAMETER["false_northing",0],UNIT["US survey foot",0.304800609601219],AUTHORITY["EPSG","3433"]]';
    const pts: P[] = [];
    for (let j = 0; j < 100; j++) for (let i = 0; i < 100; i++) pts.push({ x: 1500000 + i * 2, y: 500000 + j * 2, z: 200 }); // 200 ft = 60.96 m
    const r = await readPointCloud(writeLas(pts, { crs: wkt }));
    expect(r.zone).toBe(15);
    const mid = r.g.z[Math.floor(r.g.h / 2) * r.g.w + Math.floor(r.g.w / 2)];
    expect(mid).toBeCloseTo(60.96, 2);
    expect(r.g.w * r.g.cell).toBeGreaterThan(55); // 200 ft wide = 61 m
    expect(r.g.w * r.g.cell).toBeLessThan(70);
  });

  it('decompresses LAZ (LAS 1.4, format 6) through laz-perf', async () => {
    const buf = readFileSync(new URL('./fixtures/plane-utm15.laz', import.meta.url));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    expect(readLasHeader(ab).compressed).toBe(true);
    await expect(readPointCloud(ab)).rejects.toThrow(/LAZ/);
    const r = await readPointCloud(ab, { laz: () => createLazPerf() as unknown as Promise<LazModule> });
    expect(r.ground).toBe(true);
    expect(r.used).toBe(14400);
    expect(sample(r.g, 769130, 3954630)).toBeCloseTo(plane(769130, 3954630), 1);
  });

  it('gives a clear message for files it cannot use', async () => {
    await expect(readPointCloud(new ArrayBuffer(10))).rejects.toThrow(/too small/);
    await expect(readPointCloud(new Uint8Array(400).fill(65).buffer)).rejects.toThrow(/not a LAS/);
    const local = field().map((p) => ({ ...p, x: p.x - 769000, y: p.y - 3954000 }));
    await expect(readPointCloud(writeLas(local))).rejects.toThrow(/no coordinate system/);
    const cut = writeLas(field(), { crs: 32615 }).slice(0, 5000);
    await expect(readPointCloud(cut)).rejects.toThrow(/cut short|damaged/);
  });
});

describe('real USGS 3DEP lidar (AR_Eastern_1_D23 Entwine tile, LAS 1.2 format 1, EPSG 3857 GeoKeys)', () => {
  it('reads the ground into a UTM 15N grid at its own density', async () => {
    const buf = readFileSync(new URL('./fixtures/usgs-ar-eastern-ept.laz', import.meta.url));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
    const h = readLasHeader(ab);
    expect(lasCrs(h).epsg).toBe(3857);
    const r = await readPointCloud(ab, { laz: () => createLazPerf() as unknown as Promise<LazModule> });
    expect(r.epsg).toBe(32615);
    expect(r.ground).toBe(true);
    expect(r.g.cell).toBeLessThan(1);
    let n = 0, lo = Infinity, hi = -Infinity;
    for (const v of r.g.z) if (!Number.isNaN(v)) { n++; lo = Math.min(lo, v); hi = Math.max(hi, v); }
    expect(n / r.g.z.length).toBeGreaterThan(0.9);
    expect(lo).toBeGreaterThan(90); // Mississippi delta farmland, about 92-96 m
    expect(hi).toBeLessThan(97);
  });
});

// ESRI shapefiles of the design, zipped: a PointZ layer of design points (existing ground, design height,
// cut/fill) and a polygon layer of the field boundary, both with a .prj for the field's UTM zone.
// Ag displays and office software (John Deere Operations Center, Ag Leader SMS, Trimble Farmer,
// QGIS, ArcGIS) read these. Written from the published ESRI Shapefile Technical Description (1998).
import { Grid, Pt, cellCenter } from './grid';

// ---- zip (stored, no compression)
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
export function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (let k = 0; k < b.length; k++) c = CRC[(c ^ b[k]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function zipStore(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [], central: Uint8Array[] = [];
  let offset = 0;
  const d = new Date(), dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0, true); lh.setUint16(8, 0, true);
    lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true); lh.setUint32(14, crc, true);
    lh.setUint32(18, f.data.length, true); lh.setUint32(22, f.data.length, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    parts.push(new Uint8Array(lh.buffer), name, f.data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0, true); ch.setUint16(10, 0, true);
    ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true); ch.setUint32(16, crc, true);
    ch.setUint32(20, f.data.length, true); ch.setUint32(24, f.data.length, true); ch.setUint16(28, name.length, true);
    ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + f.data.length;
  }
  const cdSize = central.reduce((s, p) => s + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of all) { out.set(p, o); o += p.length; }
  return out;
}

// ---- projection
/** ESRI WKT for WGS 84 / UTM, from an EPSG code 326zz (north) or 327zz (south). Null for anything else. */
export function utmPrj(epsg: number): string | null {
  // WGS 84 (326zz north, 327zz south), NAD83 (269zz) and ETRS89 (258zz) UTM zones
  const datums: { lo: number; hi: number; south: boolean; name: string; gcs: string }[] = [
    { lo: 32601, hi: 32660, south: false, name: 'WGS_1984', gcs: 'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]]' },
    { lo: 32701, hi: 32760, south: true, name: 'WGS_1984', gcs: 'GEOGCS["GCS_WGS_1984",DATUM["D_WGS_1984",SPHEROID["WGS_1984",6378137.0,298.257223563]]' },
    { lo: 26901, hi: 26923, south: false, name: 'NAD_1983', gcs: 'GEOGCS["GCS_North_American_1983",DATUM["D_North_American_1983",SPHEROID["GRS_1980",6378137.0,298.257222101]]' },
    { lo: 25828, hi: 25838, south: false, name: 'ETRS_1989', gcs: 'GEOGCS["GCS_ETRS_1989",DATUM["D_ETRS_1989",SPHEROID["GRS_1980",6378137.0,298.257222101]]' },
  ];
  const d = datums.find((x) => epsg >= x.lo && epsg <= x.hi);
  if (!d) return null;
  const zone = epsg % 100, cm = zone * 6 - 183;
  return `PROJCS["${d.name}_UTM_Zone_${zone}${d.south ? 'S' : 'N'}",${d.gcs},PRIMEM["Greenwich",0.0],UNIT["Degree",0.0174532925199433]],PROJECTION["Transverse_Mercator"],PARAMETER["False_Easting",500000.0],PARAMETER["False_Northing",${d.south ? '10000000.0' : '0.0'}],PARAMETER["Central_Meridian",${cm.toFixed(1)}],PARAMETER["Scale_Factor",0.9996],PARAMETER["Latitude_Of_Origin",0.0],UNIT["Meter",1.0]]`;
}

// ---- shapefile parts
interface Field { name: string; len: number; dec: number }

function dbf(fields: Field[], rows: number[][]): Uint8Array {
  const recLen = 1 + fields.reduce((s, f) => s + f.len, 0), hdrLen = 32 + 32 * fields.length + 1;
  const buf = new Uint8Array(hdrLen + rows.length * recLen + 1), v = new DataView(buf.buffer);
  const d = new Date();
  buf[0] = 0x03; buf[1] = d.getFullYear() - 1900; buf[2] = d.getMonth() + 1; buf[3] = d.getDate();
  v.setUint32(4, rows.length, true); v.setUint16(8, hdrLen, true); v.setUint16(10, recLen, true);
  fields.forEach((f, n) => {
    const o = 32 + n * 32;
    for (let c = 0; c < Math.min(10, f.name.length); c++) buf[o + c] = f.name.charCodeAt(c);
    buf[o + 11] = 'N'.charCodeAt(0); buf[o + 16] = f.len; buf[o + 17] = f.dec;
  });
  buf[hdrLen - 1] = 0x0d;
  rows.forEach((row, r) => {
    let o = hdrLen + r * recLen;
    buf[o++] = 0x20;
    fields.forEach((f, n) => {
      const s = (Number.isFinite(row[n]) ? row[n].toFixed(f.dec) : '').padStart(f.len, ' ').slice(-f.len);
      for (let c = 0; c < f.len; c++) buf[o++] = s.charCodeAt(c);
    });
  });
  buf[buf.length - 1] = 0x1a;
  return buf;
}

function shpHeader(v: DataView, type: number, lengthBytes: number, box: number[], zr: [number, number] = [0, 0]) {
  v.setInt32(0, 9994, false); v.setInt32(24, lengthBytes / 2, false); v.setInt32(28, 1000, true); v.setInt32(32, type, true);
  v.setFloat64(36, box[0], true); v.setFloat64(44, box[1], true); v.setFloat64(52, box[2], true); v.setFloat64(60, box[3], true);
  v.setFloat64(68, zr[0], true); v.setFloat64(76, zr[1], true);
}

/** Shapefile triple (.shp, .shx) for records whose content bytes are given; type is the shape type. */
function shpFiles(type: number, contents: Uint8Array[], box: number[], zr?: [number, number]): { shp: Uint8Array; shx: Uint8Array } {
  const shpLen = 100 + contents.reduce((s, c) => s + 8 + c.length, 0), shxLen = 100 + 8 * contents.length;
  const shp = new Uint8Array(shpLen), shx = new Uint8Array(shxLen);
  const sv = new DataView(shp.buffer), xv = new DataView(shx.buffer);
  shpHeader(sv, type, shpLen, box, zr); shpHeader(xv, type, shxLen, box, zr);
  let o = 100;
  contents.forEach((c, n) => {
    sv.setInt32(o, n + 1, false); sv.setInt32(o + 4, c.length / 2, false);
    xv.setInt32(100 + n * 8, o / 2, false); xv.setInt32(104 + n * 8, c.length / 2, false);
    shp.set(c, o + 8);
    o += 8 + c.length;
  });
  return { shp, shx };
}

export interface ShpResult { zip: Uint8Array; points: number }

/** Design points every `step` cells (PointZ, z = design height) plus the boundary polygon, zipped. */
export function designShapefiles(g: Grid, surf: Float32Array, mask: Uint8Array, boundary: Pt[], step: number, epsg: number, name = 'terragrade'): ShpResult {
  const s = Math.max(1, Math.round(step));
  const recs: Uint8Array[] = [], rows: number[][] = [];
  const box = [Infinity, Infinity, -Infinity, -Infinity], zr: [number, number] = [Infinity, -Infinity];
  for (let j = 0; j < g.h; j += s)
    for (let i = 0; i < g.w; i += s) {
      const k = j * g.w + i, d = surf[k], e = g.z[k];
      if (!mask[k] || Number.isNaN(d) || Number.isNaN(e)) continue;
      const [x, y] = cellCenter(g, i, j);
      const c = new Uint8Array(36), v = new DataView(c.buffer);
      v.setInt32(0, 11, true); v.setFloat64(4, x, true); v.setFloat64(12, y, true); v.setFloat64(20, d, true); v.setFloat64(28, 0, true);
      recs.push(c);
      rows.push([recs.length, x, y, e, d, e - d]);
      box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
      zr[0] = Math.min(zr[0], d); zr[1] = Math.max(zr[1], d);
    }
  if (!recs.length) throw new Error('No design points inside the field');
  const pts = shpFiles(11, recs, box, zr);
  const pDbf = dbf([{ name: 'ID', len: 9, dec: 0 }, { name: 'EASTING', len: 12, dec: 2 }, { name: 'NORTHING', len: 12, dec: 2 }, { name: 'EXIST_M', len: 10, dec: 3 }, { name: 'DESIGN_M', len: 10, dec: 3 }, { name: 'CUT_M', len: 10, dec: 3 }], rows);

  // boundary: one polygon, outer ring clockwise and closed
  const ring = boundary.slice();
  let a2 = 0;
  for (let k = 0; k < ring.length; k++) { const [x1, y1] = ring[k], [x2, y2] = ring[(k + 1) % ring.length]; a2 += x1 * y2 - x2 * y1; }
  if (a2 > 0) ring.reverse(); // counter-clockwise -> clockwise
  ring.push(ring[0]);
  const bb = [Math.min(...ring.map((p) => p[0])), Math.min(...ring.map((p) => p[1])), Math.max(...ring.map((p) => p[0])), Math.max(...ring.map((p) => p[1]))];
  const poly = new Uint8Array(44 + 4 + 16 * ring.length), pv = new DataView(poly.buffer);
  pv.setInt32(0, 5, true); bb.forEach((b, n) => pv.setFloat64(4 + 8 * n, b, true));
  pv.setInt32(36, 1, true); pv.setInt32(40, ring.length, true); pv.setInt32(44, 0, true);
  ring.forEach(([x, y], n) => { pv.setFloat64(48 + 16 * n, x, true); pv.setFloat64(56 + 16 * n, y, true); });
  const bnd = shpFiles(5, [poly], bb);
  const bDbf = dbf([{ name: 'ID', len: 9, dec: 0 }, { name: 'AREA_M2', len: 14, dec: 1 }], [[1, Math.abs(a2) / 2]]);

  const enc = new TextEncoder(), prj = utmPrj(epsg);
  const files = [
    { name: `${name}_design_points.shp`, data: pts.shp }, { name: `${name}_design_points.shx`, data: pts.shx }, { name: `${name}_design_points.dbf`, data: pDbf },
    { name: `${name}_boundary.shp`, data: bnd.shp }, { name: `${name}_boundary.shx`, data: bnd.shx }, { name: `${name}_boundary.dbf`, data: bDbf },
  ];
  if (prj) files.push({ name: `${name}_design_points.prj`, data: enc.encode(prj) }, { name: `${name}_boundary.prj`, data: enc.encode(prj) });
  return { zip: zipStore(files), points: recs.length };
}

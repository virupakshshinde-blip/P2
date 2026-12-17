import { describe, expect, it } from 'vitest';
import { decodeJob, encodeJob, jobUrl, packJob, unpackJob, volumeDrift, LIVE_URL, MAX_QR_CHARS, Job } from '../src/core/jobLink';
import { qrMatrix, qrPath } from '../src/core/qr';
import { designFromPlanes, designZones, zoneIds } from '../src/core/zones';
import { polygonMask, type Grid } from '../src/core/grid';

const job: Job = {
  name: 'North 80', savedAt: '2026-12-17T10:00:00.000Z', source: 'live',
  boundary: [[-94.6031234, 43.6712345], [-94.5981234, 43.6712399], [-94.5981111, 43.6748888], [-94.6031999, 43.6749001]],
  sections: [[[-94.6006, 43.6700], [-94.6006, 43.6760]]],
  ratio: 1.2, balance: 'section', slopeMode: 'fixed', fixE: 0.05, fixN: -0.1, units: 'us', stakeSpacing: 30.48,
  design: 'plane', strips: 1, stripAxis: 'ns',
  pin: { zone: 15, planes: [{ a: 371.234, sx: 0.0005, sy: -0.001, xc: 370123.456, yc: 4836789.123 }, { a: 370.9, sx: 0.0004, sy: -0.001, xc: 370523.456, yc: 4836789.123 }] },
  check: { cut: 12345, fill: 10288, source: '3dep' },
};

describe('job links', () => {
  it('round-trips a job through the link to within a centimetre', async () => {
    const h = await encodeJob(job);
    expect(h.startsWith('job=1')).toBe(true);
    const back = await decodeJob('#' + h);
    if (!back || back instanceof Error) throw back;
    expect(back.name).toBe('North 80');
    back.boundary.forEach((p, k) => { expect(p[0]).toBeCloseTo(job.boundary[k][0], 7); expect(p[1]).toBeCloseTo(job.boundary[k][1], 7); });
    expect(back.sections[0][1][1]).toBeCloseTo(43.676, 7);
    expect(back.pin!.planes[1].a).toBeCloseTo(370.9, 3);
    expect(back.pin!.zone).toBe(15);
    expect({ ...back, boundary: 0, sections: 0, pin: 0 }).toEqual({ ...job, boundary: 0, sections: 0, pin: 0 });
  });
  it('stays short enough for a QR code on an ordinary field', async () => {
    const url = jobUrl(await encodeJob(job), { protocol: 'https:', origin: 'https://virupakshshinde-blip.github.io', pathname: '/TerraGrade/' });
    expect(url.length).toBeLessThan(600);
    expect(qrMatrix(url)).not.toBeNull();
  });
  it('carries optimised settings without planes', async () => {
    const o: Job = { ...job, design: 'optimised', pin: undefined, opt: { minPct: 0.1, maxPct: 2, detail: 'smooth', outlet: 'lowest' } };
    const back = await decodeJob(await encodeJob(o));
    expect(back).toMatchObject({ design: 'optimised', opt: { detail: 'smooth', outlet: 'lowest' } });
    expect((back as Job).pin).toBeUndefined();
  });
  it('uses the live site when the app runs from a file', () => {
    expect(jobUrl('job=1x', { protocol: 'file:', origin: 'null', pathname: '/x/index.html' })).toBe(`${LIVE_URL}#job=1x`);
    expect(jobUrl('job=1x', { protocol: 'http:', origin: 'http://localhost:4180', pathname: '/' })).toBe('http://localhost:4180/#job=1x');
  });
  it('ignores addresses with no job', async () => {
    expect(await decodeJob('')).toBeNull();
    expect(await decodeJob('#zoom=4')).toBeNull();
  });
});

describe('untrusted job links', () => {
  it('says a cut-off or edited link is damaged instead of crashing', async () => {
    const h = await encodeJob(job);
    expect(await decodeJob(h.slice(0, h.length - 20))).toBeInstanceOf(Error);
    expect(await decodeJob('job=1<script>')).toBeInstanceOf(Error);
    expect(await decodeJob('job=9abc')).toBeInstanceOf(Error);
    const plain = (o: unknown) => 'job=0' + Buffer.from(JSON.stringify(o)).toString('base64url');
    const p = packJob(job) as Record<string, unknown>;
    for (const bad of [{ ...p, v: 2 }, { ...p, n: '' }, { ...p, b: [1, 2, 3] }, { ...p, b: [1.5, 2, 3, 4, 5, 6] }, { ...p, r: -1 }, { ...p, sp: 'x' },
      { ...p, u: '<img>' }, { ...p, st: 99 }, { ...p, d: 'x' }, { ...p, p: [15, [1, 2]] }, { ...p, p: [99, [1, 2, 3, 4, 5]] }, { ...p, c: [1, 2, 3] },
      { ...p, b: [1800000001, 0, 0, 10, 10, 0] }]) {
      expect(await decodeJob(plain(bad))).toBeInstanceOf(Error);
    }
    expect(await decodeJob(plain(p))).not.toBeInstanceOf(Error);
  });
  it('refuses a link that unpacks to something huge', async () => {
    const big = new TextEncoder().encode(JSON.stringify({ v: 1, junk: 'a'.repeat(5_000_000) }));
    const z = new Uint8Array(await new Response(new Blob([big]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
    const r = await decodeJob('job=1' + Buffer.from(z).toString('base64url'));
    expect(r).toBeInstanceOf(Error);
    expect((r as Error).message).toMatch(/too big/);
  });
  it('refuses links past the length limit', async () => {
    expect(await decodeJob('job=1' + 'A'.repeat(70_000))).toBeInstanceOf(Error);
  });
  it('unpackJob rejects non-objects', () => {
    expect(unpackJob(null)).toBeNull();
    expect(unpackJob('x')).toBeNull();
  });
});

describe('pinned planes', () => {
  it('rebuild exactly the design they came from', () => {
    const w = 60, h = 40, cell = 2;
    const z = new Float32Array(w * h).map((_, k) => 100 + (k % w) * 0.01 - Math.floor(k / w) * 0.02 + Math.sin(k) * 0.05);
    const g: Grid = { w, h, cell, x0: 1000, yTop: 2000, z };
    const mask = polygonMask(g, [[1004, 1996], [1116, 1996], [1116, 1924], [1004, 1924]]);
    const zone = zoneIds(g, mask, 2, 'ns');
    const d = designZones(g, mask, zone, 2, 1.2, null, 40, 'section');
    const again = designFromPlanes(g, mask, zone, 2, d.planes);
    expect(again.work.cut).toBeCloseTo(d.work.cut, 3);
    expect(again.work.fill).toBeCloseTo(d.work.fill, 3);
    expect(again.maxStep).toBeCloseTo(d.maxStep, 5);
  });
  it('flag a phone whose ground gives different volumes', () => {
    expect(volumeDrift({ cut: 1000, fill: 800, source: '3dep' }, 1010, 805)).toBeLessThan(0.05);
    expect(volumeDrift({ cut: 1000, fill: 800, source: '3dep' }, 1300, 800)).toBeCloseTo(0.3);
    expect(volumeDrift(undefined, 5, 5)).toBe(0);
  });
});

describe('qr codes', () => {
  it('draws a link and gives up on text too long for any QR code', () => {
    const m = qrMatrix('https://example.com/#job=1abc');
    expect(m!.length).toBeGreaterThan(20);
    expect(qrPath(m!)).toMatch(/^M\d/);
    expect(qrMatrix('x'.repeat(4000))).toBeNull();
    expect(qrMatrix('x'.repeat(MAX_QR_CHARS))).not.toBeNull();
  });
});

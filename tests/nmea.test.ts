import { describe, it, expect } from 'vitest';
import { NmeaReader, nmeaChecksum, nmeaDeg, parseSentence, receiverGround, GnssFix } from '../src/core/nmea';
import { averageFix, shotsCsv } from '../src/core/fieldMode';

const wrap = (body: string) => `$${body}*${nmeaChecksum(body).toString(16).toUpperCase().padStart(2, '0')}`;

describe('NMEA receiver input', () => {
  it('checks checksums and parses coordinates', () => {
    // textbook sentence with its published checksum
    expect(parseSentence('$GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*47')!.type).toBe('GGA');
    expect(parseSentence('$GPGGA,123519,4807.038,N,01131.000,E,1,08,0.9,545.4,M,46.9,M,,*48')).toBeNull();
    expect(nmeaDeg('4807.038', 'N')).toBeCloseTo(48.1173, 4);
    expect(nmeaDeg('01131.000', 'W')).toBeCloseTo(-11.516667, 5);
    expect(nmeaDeg('', 'N')).toBeNaN();
  });

  it('reads an RTK fixed GGA split across chunks, with GST accuracy', () => {
    const out: GnssFix[] = [];
    const r = new NmeaReader((f) => out.push(f));
    const gst = wrap('GNGST,154512.20,0.010,0.012,0.009,45.0,0.008,0.011,0.019');
    const gga = wrap('GNGGA,154512.20,4340.3500123,N,09436.0601234,W,4,24,0.6,375.123,M,-28.456,M,1.0,0001');
    const text = `\u00b5b\u0001junk${gst}\r\n${gga}\r\n`;
    r.push(text.slice(0, 40)); r.push(text.slice(40, 90)); r.push(text.slice(90));
    expect(out).toHaveLength(1);
    const f = out[0];
    expect(f.kind).toBe('rtk-fixed');
    expect(f.lat).toBeCloseTo(43.6725002, 6);
    expect(f.lon).toBeCloseTo(-94.6010021, 6);
    expect(f.sats).toBe(24); expect(f.age).toBe(1); expect(f.sep).toBeCloseTo(-28.456);
    expect(f.fromGst).toBe(true);
    expect(f.acc).toBeCloseTo(Math.hypot(0.008, 0.011), 5); expect(f.vacc).toBeCloseTo(0.019);
    expect(receiverGround(f, 2)).toBeCloseTo(373.123, 3);
    expect(receiverGround(f, 2, 0.1)).toBeCloseTo(373.223, 3);
  });

  it('applies a GST that arrives after its GGA, and estimates accuracy without one', () => {
    const out: GnssFix[] = [];
    const r = new NmeaReader((f) => out.push(f));
    r.push(wrap('GPGGA,010203.00,1234.5,N,07612.5,E,5,12,1.0,10.0,M,,M,,') + '\n');
    expect(out[0].kind).toBe('rtk-float'); expect(out[0].fromGst).toBe(false); expect(out[0].acc).toBeCloseTo(0.3);
    r.push(wrap('GPGST,010203.00,0.1,,,,0.06,0.08,0.12') + '\n');
    expect(out).toHaveLength(2); expect(out[1].acc).toBeCloseTo(0.1); expect(out[1].fromGst).toBe(true);
    r.push(wrap('GPGGA,010204.00,1234.5,N,07612.5,E,1,07,2.0,10.0,M,,M,,') + '\n');
    expect(out[2].kind).toBe('gps'); expect(out[2].acc).toBeCloseTo(5); // stale GST ignored, 2.5 m × HDOP 2
  });

  it('reports no-fix and counts bad sentences', () => {
    const out: GnssFix[] = [];
    const r = new NmeaReader((f) => out.push(f));
    r.push(wrap('GNGGA,000001.00,,,,,0,00,99.9,,M,,M,,') + '\n$GNGGA,garbage*00\n');
    expect(out[0].kind).toBe('none'); expect(r.bad).toBe(1); expect(r.good).toBe(1);
  });

  it('averaging keeps cm-level fixes sharp and does not drag across a small step', () => {
    const fx = [0, 1, 2, 3].map((i) => ({ x: i % 2 ? 0.01 : -0.01, y: 0, acc: 0.015, t: i * 200 }));
    const a = averageFix(fx)!;
    expect(Math.abs(a.x)).toBeLessThan(0.01); expect(a.acc).toBeLessThan(0.02);
    const moved = averageFix([...fx, { x: 0.3, y: 0, acc: 0.015, t: 1000 }])!;
    expect(moved.x).toBeCloseTo(0.3, 3);
  });

  it('CSV records the fix kind, receiver height and antenna height', () => {
    const c = shotsCsv([{ n: 1, t: 0, lat: 1, lon: 2, x: 3, y: 4, acc: 0.014, ground: 10.02, design: 10, fix: 'rtk-fixed', rcvGround: 10.02, antenna: 2, lidar: 10.1 }], 32615).split('\n');
    expect(c[0]).toContain('fix,receiver_ground_m,antenna_height_m,lidar_ground_m');
    expect(c[1]).toContain(',0.014,10.020,10.000,0.020,');
    expect(c[1].endsWith(',rtk-fixed,10.020,2.000,10.100')).toBe(true);
  });
});

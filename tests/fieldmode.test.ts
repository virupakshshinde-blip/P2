import { describe, it, expect } from 'vitest';
import { averageFix, bearing, compass, findStake, shotsCsv } from '../src/core/fieldMode';
import type { Stake } from '../src/core/stakes';

describe('field mode', () => {
  it('averages nearby fixes and favours accurate ones', () => {
    const a = averageFix([{ x: 0, y: 0, acc: 1, t: 0 }, { x: 2, y: 0, acc: 4, t: 1000 }])!;
    expect(a.x).toBeGreaterThan(0); expect(a.x).toBeLessThan(0.3);
  });
  it('drops old fixes and resets after a walk', () => {
    expect(averageFix([{ x: 0, y: 0, acc: 1, t: 0 }, { x: 1, y: 0, acc: 1, t: 20000 }])!.x).toBe(1);
    expect(averageFix([{ x: 0, y: 0, acc: 1, t: 0 }, { x: 30, y: 0, acc: 1, t: 1000 }])!.x).toBe(30);
    expect(averageFix([])).toBeNull();
  });
  it('bearings and compass', () => {
    expect(bearing(0, 0, 0, 10)).toBeCloseTo(0); expect(bearing(0, 0, 10, 0)).toBeCloseTo(90);
    expect(bearing(0, 0, -10, 0)).toBeCloseTo(270); expect(compass(350)).toBe('N'); expect(compass(135)).toBe('SE');
  });
  it('finds nearest or named stake', () => {
    const st = (id: string, x: number, y: number) => ({ id, row: 0, col: 0, x, y, existing: 1, design: 1, cut: 0, section: 0 }) as Stake;
    const s = [st('A1', 0, 0), st('A2', 20, 0)];
    expect(findStake(s, 15, 0)!.stake.id).toBe('A2');
    const r = findStake(s, 15, 0, 'A1')!; expect(r.dist).toBe(15); expect(compass(r.bearing)).toBe('W');
  });
  it('writes shots CSV', () => {
    const c = shotsCsv([{ n: 1, t: 0, lat: 1, lon: 2, x: 3, y: 4, acc: 5, ground: 10, design: 9.5, stake: 'B3', note: 'a,b' }], 32615).split('\n');
    expect(c[1]).toContain(',0.500,B3,"a,b"');
  });
});

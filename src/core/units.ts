// Display units. All maths stays in metres; only the labels change.
export type UnitSystem = 'us' | 'metric';

export const FT = 0.3048;
export const YD3 = 0.764554858; // m³ per yd³
export const ACRE = 4046.8564224; // m²

export interface Units {
  sys: UnitSystem;
  /** Small height change (cut/fill depth): ft with 2 decimals, or cm. */
  depth: (m: number, signed?: boolean) => string;
  depthUnit: string;
  /** Elevation. */
  elev: (m: number) => string;
  /** Horizontal distance. */
  dist: (m: number) => string;
  distUnit: string;
  /** Volume, whole numbers with separators. */
  vol: (m3: number) => string;
  volUnit: string;
  area: (m2: number) => string;
  areaUnit: string;
  /** Number value of a depth in display units (for tables). */
  depthValue: (m: number) => number;
  /** Convert a horizontal distance from display units to metres. */
  toMetres: (v: number) => number;
}

const n0 = (v: number) => Math.round(v).toLocaleString('en-US');

export function units(sys: UnitSystem): Units {
  if (sys === 'us')
    return {
      sys,
      depth: (m, signed) => `${signed && m > 0 ? '+' : ''}${(m / FT).toFixed(2)} ft`,
      depthUnit: 'ft',
      elev: (m) => `${(m / FT).toFixed(2)} ft`,
      dist: (m) => `${n0(m / FT)} ft`,
      distUnit: 'ft',
      vol: (m3) => n0(m3 / YD3),
      volUnit: 'yd³',
      area: (m2) => (m2 / ACRE).toFixed(1),
      areaUnit: 'ac',
      depthValue: (m) => m / FT,
      toMetres: (v) => v * FT,
    };
  return {
    sys,
    depth: (m, signed) => `${signed && m > 0 ? '+' : ''}${(m * 100).toFixed(0)} cm`,
    depthUnit: 'cm',
    elev: (m) => `${m.toFixed(2)} m`,
    dist: (m) => `${n0(m)} m`,
    distUnit: 'm',
    vol: (m3) => n0(m3),
    volUnit: 'm³',
    area: (m2) => (m2 / 1e4).toFixed(2),
    areaUnit: 'ha',
    depthValue: (m) => m * 100,
    toMetres: (v) => v,
  };
}

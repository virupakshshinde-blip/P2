import proj4 from 'proj4';
import type { Pt } from './grid';

export function utmZoneFor(lon: number): number {
  return Math.min(60, Math.max(1, Math.floor((lon + 180) / 6) + 1));
}

/** EPSG code for WGS84 / UTM north or south. */
export function utmEpsg(zone: number, north = true): number {
  return (north ? 32600 : 32700) + zone;
}

function def(zone: number, north: boolean) {
  return `+proj=utm +zone=${zone} ${north ? '' : '+south '}+datum=WGS84 +units=m +no_defs`;
}

export function lonLatToUtm(lon: number, lat: number, zone: number, north = lat >= 0): Pt {
  return proj4('EPSG:4326', def(zone, north), [lon, lat]) as Pt;
}

export function utmToLonLat(x: number, y: number, zone: number, north = true): Pt {
  return proj4(def(zone, north), 'EPSG:4326', [x, y]) as Pt;
}

// Topsoil texture from ISRIC SoilGrids 2.0 (global, 250 m, CC-BY 4.0) and a cut/fill ratio suggestion.

export const SOILGRIDS_URL = 'https://rest.isric.org/soilgrids/v2.0/properties/query';

export interface Texture {
  clay: number; // %
  sand: number;
  silt: number;
}

const DEPTHS = [['0-5cm', 5], ['5-15cm', 10], ['15-30cm', 15]] as const;

/** Average clay/sand/silt over 0-30 cm (the layer land levelling moves), thickness weighted. */
export function parseSoilGrids(json: unknown): Texture | null {
  const layers = (json as { properties?: { layers?: unknown[] } })?.properties?.layers;
  if (!Array.isArray(layers)) return null;
  const out: Partial<Texture> = {};
  for (const l of layers as { name: string; unit_measure?: { d_factor?: number }; depths?: { label: string; values?: { mean?: number | null } }[] }[]) {
    if (l.name !== 'clay' && l.name !== 'sand' && l.name !== 'silt') continue;
    const d = l.unit_measure?.d_factor ?? 10; // stored as g/kg; ÷10 gives %
    let s = 0, t = 0;
    for (const [label, th] of DEPTHS) {
      const v = l.depths?.find((x) => x.label === label)?.values?.mean;
      if (typeof v === 'number') { s += (v / d) * th; t += th; }
    }
    if (t) out[l.name] = s / t;
  }
  if (out.clay == null || out.sand == null || out.silt == null) return null;
  const sum = out.clay + out.sand + out.silt;
  if (!(sum > 0)) return null;
  // normalise to 100%
  return { clay: (out.clay * 100) / sum, sand: (out.sand * 100) / sum, silt: (out.silt * 100) / sum };
}

/** USDA soil texture class from the texture triangle. */
export function textureClass({ clay, sand, silt }: Texture): string {
  if (silt + 1.5 * clay < 15) return 'Sand';
  if (silt + 1.5 * clay >= 15 && silt + 2 * clay < 30) return 'Loamy sand';
  if ((clay >= 7 && clay < 20 && sand > 52 && silt + 2 * clay >= 30) || (clay < 7 && silt < 50 && silt + 2 * clay >= 30)) return 'Sandy loam';
  if (clay >= 7 && clay < 27 && silt >= 28 && silt < 50 && sand <= 52) return 'Loam';
  if ((silt >= 50 && clay >= 12 && clay < 27) || (silt >= 50 && silt < 80 && clay < 12)) return 'Silt loam';
  if (silt >= 80 && clay < 12) return 'Silt';
  if (clay >= 20 && clay < 35 && silt < 28 && sand > 45) return 'Sandy clay loam';
  if (clay >= 27 && clay < 40 && sand > 20 && sand <= 45) return 'Clay loam';
  if (clay >= 27 && clay < 40 && sand <= 20) return 'Silty clay loam';
  if (clay >= 35 && sand > 45) return 'Sandy clay';
  if (clay >= 40 && silt >= 40) return 'Silty clay';
  return 'Clay';
}

export const TEXTURE_CLASSES = ['Sand', 'Loamy sand', 'Sandy loam', 'Loam', 'Silt loam', 'Silt', 'Sandy clay loam', 'Clay loam', 'Silty clay loam', 'Sandy clay', 'Silty clay', 'Clay'];

/**
 * Rule-of-thumb cut/fill ratio for land levelling by texture: loose fill settles and compacts,
 * more so in fine soils. Field experience varies (about 1.1 to 1.5); check against past jobs.
 */
export function suggestedRatio(cls: string): number {
  switch (cls) {
    case 'Sand': case 'Loamy sand': return 1.1;
    case 'Sandy loam': return 1.15;
    case 'Loam': case 'Silt loam': case 'Silt': return 1.2;
    case 'Sandy clay loam': case 'Clay loam': case 'Silty clay loam': return 1.25;
    default: return 1.3; // clays, including black cotton soils
  }
}

export async function fetchSoil(lon: number, lat: number): Promise<Texture> {
  const q = new URLSearchParams({ lon: lon.toFixed(5), lat: lat.toFixed(5), value: 'mean' });
  for (const p of ['clay', 'sand', 'silt']) q.append('property', p);
  for (const [d] of DEPTHS) q.append('depth', d);
  const r = await fetch(`${SOILGRIDS_URL}?${q}`);
  if (!r.ok) throw new Error(`SoilGrids HTTP ${r.status}`);
  const t = parseSoilGrids(await r.json());
  if (!t) throw new Error('no soil data at this point');
  return t;
}

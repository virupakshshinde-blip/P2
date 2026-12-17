import { describe, expect, it, vi, afterEach } from 'vitest';
import { writeArrayBuffer } from 'geotiff';
import proj4 from 'proj4';
import { EU_SERVICES, euServicesAt, fetchEuService, requestBox, sampleBilinear, swissTiles, topo50Sheet, gsiHeight } from '../src/core/euLidar';
import { lonLatToUtm } from '../src/core/utm';

const nl = EU_SERVICES.find((s) => s.id === 'nl-ahn')!;

describe('EU national lidar', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('picks services by country, finest first', () => {
    expect(euServicesAt(5.39, 52.16).map((s) => s.id)).toEqual(['nl-ahn']);
    expect(euServicesAt(2.35, 48.85).map((s) => s.id)).toEqual(['fr-ign']);
    expect(euServicesAt(7.0, 51.4).map((s) => s.id)).toContain('de-nrw');
    expect(euServicesAt(-3.7, 40.4).map((s) => s.id)).toEqual(['es-ign']);
    expect(euServicesAt(4.35, 50.85).map((s) => s.id)).toContain('be-vl');
    expect(euServicesAt(7.44, 46.95)[0].id).toBe('ch-alti3d');
    expect(euServicesAt(14.42, 50.09).map((s) => s.id)).toContain('cz-dmr5g');
    expect(euServicesAt(78, 21)).toEqual([]);
  });

  it('projects the field box into the Dutch RD grid', () => {
    // Amersfoort: RD origin 155000, 463000
    const [lon, lat] = proj4(nl.crs, 'EPSG:4326', [155000, 463000]);
    const [x, y] = lonLatToUtm(lon, lat, 31);
    const b = requestBox(nl, x - 50, y - 50, x + 50, y + 50, 31, true, 1);
    expect(b.bx0).toBeLessThan(155000); expect(b.bx1).toBeGreaterThan(155000);
    expect(b.by0).toBeLessThan(463000); expect(b.by1).toBeGreaterThan(463000);
    expect(b.bx1 - b.bx0).toBeLessThan(130);
    expect(b.w).toBeGreaterThan(100);
  });

  it('samples bilinearly and drops no-data', () => {
    const z = [0, 1, 2, 3];
    expect(sampleBilinear(z, 2, 2, 0, 2, 1, 1, 1, 1)).toBeCloseTo(1.5);
    expect(sampleBilinear([0, 1, 2, -99999], 2, 2, 0, 2, 1, 1, 1, 1)).toBeNaN();
    expect(sampleBilinear(z, 2, 2, 0, 2, 1, 1, 10, 1)).toBeNaN();
  });

  it('reads a GeoTIFF answer onto the UTM grid', async () => {
    const [lon, lat] = proj4(nl.crs, 'EPSG:4326', [155000, 463000]);
    const [cx, cy] = lonLatToUtm(lon, lat, 31);
    // service answer: a tilted plane z = 0.01*(X-155000) + 2, 0.5 m cells, around the request box
    const W = 400, H = 400, ox = 154900, oy = 463100;
    const data = new Float32Array(W * H);
    for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) data[j * W + i] = 0.01 * (ox + (i + 0.5) * 0.5 - 155000) + 2;
    const buf = await writeArrayBuffer(data, { width: W, height: H, ModelPixelScale: [0.5, 0.5, 0], ModelTiepoint: [0, 0, 0, ox, oy, 0], GeographicTypeGeoKey: 4326, SampleFormat: [3], BitsPerSample: [32] });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(buf, { headers: { 'content-type': 'image/tiff' } })));
    const g = { w: 40, h: 40, cell: 1, x0: Math.round(cx) - 20, yTop: Math.round(cy) + 20, z: new Float32Array(1600).fill(NaN) };
    await fetchEuService(nl, g, 31, true);
    const mid = g.z[20 * 40 + 20];
    expect(mid).toBeGreaterThan(1.7); expect(mid).toBeLessThan(2.3);
    expect(Array.from(g.z).every(Number.isFinite)).toBe(true);
  });

  it('treats an XML error reply as a failure', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<ExceptionReport/>', { headers: { 'content-type': 'application/xml' } })));
    const g = { w: 4, h: 4, cell: 1, x0: 650000, yTop: 5780000, z: new Float32Array(16) };
    await expect(fetchEuService(nl, g, 31, true)).rejects.toThrow(/error page/);
  });

  it('lists Swiss tiles, newest per square, at the wanted cell size', async () => {
    const feats = [
      { id: 'swissalti3d_2019_2600-1199', assets: { a: { href: 'https://x/swissalti3d_2019_2600-1199_0.5_2056_5728.tif', 'eo:gsd': 0.5 }, b: { href: 'https://x/swissalti3d_2019_2600-1199_2_2056_5728.tif', 'eo:gsd': 2 } } },
      { id: 'swissalti3d_2023_2600-1199', assets: { a: { href: 'https://x/new_0.5_2056_5728.tif', 'eo:gsd': 0.5 } } },
      { id: 'swissalti3d_2021_2601-1199', assets: { a: { href: 'https://x/e_0.5_2056_5728.tif', 'eo:gsd': 0.5 }, z: { href: 'https://x/e.xyz.zip' } } },
    ];
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ features: feats }), { headers: { 'content-type': 'application/geo+json' } })));
    const t = await swissTiles(2600500, 1199500, 2601500, 1199900, 1);
    expect(t).toHaveLength(2);
    expect(t.find((x) => x.x0 === 2600000)).toMatchObject({ href: 'https://x/new_0.5_2056_5728.tif', y0: 1199000, y1: 1200000 });
    expect(t.find((x) => x.x0 === 2601000)?.href).toBe('https://x/e_0.5_2056_5728.tif');
  });

  it('finds NZ Topo50 sheets and picks services outside Europe', () => {
    expect(topo50Sheet(1503977, 6216007)?.id).toBe('AS21');
    expect(topo50Sheet(1744031, 5424008)).toMatchObject({ id: 'BQ31', x0: 1732000, y1: 5442000 });
    expect(topo50Sheet(1311965, 5064007)?.id).toBe('CA13');
    expect(euServicesAt(175.35, -37.8).map((s) => s.id)).toEqual(['nz-linz']);
    expect(euServicesAt(139.7, 35.7).map((s) => s.id)).toEqual(['jp-gsi5a', 'jp-gsi5b']);
    expect(euServicesAt(149.1, -35.3).map((s) => s.id)).toEqual(['au-ga5m']);
  });

  it('decodes GSI height tiles', () => {
    expect(gsiHeight(0, 39, 16)).toBeCloseTo(100); // 10000 * 0.01
    expect(gsiHeight(128, 0, 0)).toBeNaN();
    expect(gsiHeight(255, 255, 156)).toBeCloseTo(-1); // -100 * 0.01
  });
});

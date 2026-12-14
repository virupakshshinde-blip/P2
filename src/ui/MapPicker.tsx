import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';

export const IMAGERY_URL = 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}';

interface Props {
  /** Current field boundary in lon/lat, shown on the map. */
  boundaryLonLat: [number, number][];
  onUse: (ring: [number, number][]) => void; // lon/lat ring
  busy: boolean;
}

/** Satellite map for picking a US field: click corners, then load elevation for it. */
export function MapPicker({ boundaryLonLat, onUse, busy }: Props) {
  const el = useRef<HTMLDivElement>(null);
  const map = useRef<L.Map | null>(null);
  const layer = useRef<L.LayerGroup | null>(null);
  const [pts, setPts] = useState<[number, number][]>([]);
  const [tilesOk, setTilesOk] = useState<boolean | null>(null);
  const [q, setQ] = useState('');

  useEffect(() => {
    const m = L.map(el.current!, { zoomControl: true }).setView([35.7015, -90.0215], 15);
    const t = L.tileLayer(IMAGERY_URL, { maxZoom: 19, maxNativeZoom: 16, attribution: 'Imagery: <a href="https://www.usgs.gov/programs/national-geospatial-program/national-map">USGS The National Map</a>' }).addTo(m);
    t.on('tileload', () => setTilesOk(true));
    t.on('tileerror', () => setTilesOk((v) => (v === true ? true : false)));
    layer.current = L.layerGroup().addTo(m);
    map.current = m;
    m.on('click', (e: L.LeafletMouseEvent) => setPts((p) => [...p, [e.latlng.lng, e.latlng.lat]]));
    return () => { m.remove(); };
  }, []);

  useEffect(() => {
    const g = layer.current!;
    g.clearLayers();
    if (boundaryLonLat.length > 2) L.polygon(boundaryLonLat.map(([x, y]) => [y, x] as L.LatLngTuple), { color: '#ffffff', weight: 2, fillOpacity: 0.05 }).addTo(g);
    if (pts.length) {
      L.polyline(pts.map(([x, y]) => [y, x] as L.LatLngTuple), { color: '#ffcf33', weight: 3, dashArray: '6 4' }).addTo(g);
      pts.forEach(([x, y]) => L.circleMarker([y, x], { radius: 5, color: '#14161a', fillColor: '#ffcf33', fillOpacity: 1, weight: 1 }).addTo(g));
    }
  }, [pts, boundaryLonLat]);

  const go = () => {
    const m = /(-?\d+(?:\.\d+)?)[,\s]+(-?\d+(?:\.\d+)?)/.exec(q);
    if (m && map.current) map.current.setView([+m[1], +m[2]], 16);
  };

  return (
    <div>
      <div className="row wrap">
        <input aria-label="Latitude, longitude" placeholder="Go to lat, lon (e.g. 35.70, -90.02)" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && go()} />
        <button onClick={go}>Go</button>
        <button onClick={() => setPts((p) => p.slice(0, -1))} disabled={!pts.length}>Undo corner</button>
        <button onClick={() => setPts([])} disabled={!pts.length}>Clear</button>
        <button className="primary" disabled={pts.length < 3 || busy} onClick={() => { onUse(pts); setPts([]); }}>{busy ? 'Loading…' : `Load elevation for ${pts.length} corners`}</button>
      </div>
      <div ref={el} className="map" />
      <p className="muted small">
        Click the field corners on the imagery, then load. Elevation comes live from USGS 3DEP (US only), reprojected to the field's UTM zone.
        {tilesOk === false && <strong> Imagery tiles could not load here (offline or a sandboxed page), so use the bundled sample field or import a survey.</strong>}
      </p>
    </div>
  );
}

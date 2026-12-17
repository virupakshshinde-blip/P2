import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { viteSingleFile } from 'vite-plugin-singlefile';

/**
 * Content Security Policy for the published site. GitHub Pages can't send security headers, so the policy goes in a
 * <meta> tag. It lets the page load code only from its own files and talk only to the map, elevation, soil and search
 * services TerraGrade uses. Add a host here when the app starts using a new one, or that feature will be blocked.
 *  - 'wasm-unsafe-eval': GeoTIFF decoders (LERC, Zstandard) run WebAssembly; this does not allow JavaScript eval.
 *  - style 'unsafe-inline': Leaflet map markers carry inline style attributes.
 *  - worker blob:: the flow and error-band workers are bundled inline and started from blob URLs.
 */
const MAP_TILES = ['https://server.arcgisonline.com', 'https://basemap.nationalmap.gov', 'https://tigerweb.geo.census.gov'];
const DATA_APIS = [
  'https://elevation.nationalmap.gov', // USGS 3DEP lidar
  'https://index.nationalmap.gov', // lidar dates
  'https://canelevation-dem.s3.ca-central-1.amazonaws.com', // NRCan HRDEM
  'https://service.pdok.nl', // Netherlands AHN lidar
  'https://data.geopf.fr', // France IGN lidar
  'https://www.wcs.nrw.de', // Germany NRW lidar
  'https://servicios.idee.es', // Spain IGN MDT
  'https://geo.api.vlaanderen.be', // Belgium Flanders lidar
  'https://data.geo.admin.ch', // Switzerland swissALTI3D
  'https://ags.cuzk.gov.cz', // Czechia DMR 5G
  'https://nz-elevation.s3.ap-southeast-2.amazonaws.com', // New Zealand LINZ lidar
  'https://cyberjapandata.gsi.go.jp', // Japan GSI DEM
  'https://services.ga.gov.au', // Australia GA 5 m DEM
  'https://s3.amazonaws.com', // AWS terrain tiles
  'https://rest.isric.org', // SoilGrids
  'https://nominatim.openstreetmap.org', // place search
];
export const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: ${[...MAP_TILES, 'https://s3.amazonaws.com'].join(' ')}`,
  `connect-src 'self' data: blob: ${[...DATA_APIS, ...MAP_TILES].join(' ')}`,
  "worker-src 'self' blob:", // 'self' also covers the offline service worker (sw.js)
  "manifest-src 'self'",
  "font-src 'self' data:",
  "media-src 'self' blob:",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join('; ');

/** Adds the CSP and referrer policy to the built index.html (not to the dev server, whose hot reload needs inline scripts). */
function securityMeta(): Plugin {
  return {
    name: 'terragrade-security-meta',
    apply: 'build',
    // right after <meta charset>, so the charset stays first and the policy covers every script and style tag below it
    transformIndexHtml(html) {
      const meta = `<meta http-equiv="Content-Security-Policy" content="${CSP}" />\n<meta name="referrer" content="strict-origin-when-cross-origin" />`;
      const out = html.replace(/(<meta charset="UTF-8" \/>)/i, `$1\n${meta}`);
      if (out === html) throw new Error('terragrade-security-meta: <meta charset="UTF-8" /> not found in index.html');
      return out;
    },
  };
}

/**
 * Writes sw.js, the service worker that lets the installed app open with no signal: pwa/sw.js with the list of built
 * files to keep and a version taken from their names (content hashes), so a new deploy replaces the old copy.
 */
function offlineApp(): Plugin {
  return {
    name: 'terragrade-offline-app',
    apply: 'build',
    generateBundle(_opts, bundle) {
      const files = ['./', 'index.html', ...Object.keys(bundle).filter((f) => f !== 'index.html' && !f.endsWith('.map')), 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];
      const version = createHash('sha256').update(files.join('\n')).digest('hex').slice(0, 12);
      const src = readFileSync(new URL('./pwa/sw.js', import.meta.url), 'utf8')
        .replace('__VERSION__', JSON.stringify(version))
        .replace('__PRECACHE__', JSON.stringify(files));
      if (src.includes('__VERSION__') || src.includes('__PRECACHE__')) throw new Error('terragrade-offline-app: pwa/sw.js placeholders not filled in');
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: src });
    },
  };
}

// `--mode single` builds one self-contained HTML file (used for the hosted demo). Everything is inlined there, so it
// gets no CSP; the hosting page sets its own.
export default defineConfig(({ mode }) => ({
  base: './',
  plugins: mode === 'single' ? [react(), viteSingleFile()] : [react(), securityMeta(), offlineApp()],
  build: { outDir: mode === 'single' ? 'dist-single' : 'dist', chunkSizeWarningLimit: 4000, sourcemap: false },
  test: { environment: 'node' },
}));

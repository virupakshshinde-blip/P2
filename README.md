# P2 — field grading planner

A small web app for planning farm field levelling. Draw a field, load lidar elevation, and get a
best-fit grading plane with cut and fill volumes, an error band from lidar accuracy, ponding spots,
flow lines and a 3D rain view. Built in React + TypeScript (Vite). Clean-room: only public data and
published methods.

## Try it

Live site: https://virupakshshinde-blip.github.io/P2/ (deployed from `main` by GitHub Actions on every push).

## Run it

```bash
npm install
npm run dev        # http://localhost:5173
npm test           # unit tests for the maths (vitest)
npm run build      # static site in dist/ (host on GitHub Pages, Netlify, anywhere)
npm run build:single   # one self-contained HTML file in dist-single/
```

Node 20+ is fine. No accounts, keys or paid services.

## What it does

| Feature | How |
|---|---|
| Sample field (works offline) | Real USGS 3DEP 1 m lidar (project AR_Eastern_D23, flown Dec 2023 to Feb 2024, QL1), a 780 × 840 m clip near Osceola, Arkansas, averaged to 2 m and bundled in `src/data/sampleDem.ts` |
| Pick any US field | Leaflet map with USGS National Map imagery (keyless, public domain). Click corners, then the app fetches 3DEP from the USGS ImageServer as a GeoTIFF already projected to the field's UTM zone |
| All measuring in UTM | Boundaries, areas, slopes and volumes are computed in UTM metres (`src/core/utm.ts`), never in Web Mercator |
| Lidar date warning | Flight dates and quality level from the USGS 3DEP Elevation Index. Data older than 3 years gets a warning, older than 7 a stronger one |
| Best-fit plane + ratio | Least-squares plane, then bisection on its height so cut = ratio × fill (default 1.20). Optional fixed slopes |
| Error band on yardage | Monte Carlo: 24 runs add lidar-like error (RMSE from the quality level; 80% in spatially correlated patches, 20% random), refit and rebalance, report the 5th to 95th percentile of cut, centred on the estimate |
| Survey CSV import | `x,y,z`, `easting,northing,elevation` or `lat,lon,elev`, optional point id, metres or US feet. Compare with lidar (bias and RMSE, and use it as the error) or build the surface from the points (IDW) |
| Heat map, relief, contours | Colour ramp with hillshade, marching-squares contours at 3 to 50 cm |
| Drainage | Priority-flood depression filling (Barnes et al. 2014), D8 flow directions on an epsilon-filled surface, flow accumulation, ponding spots ranked by storage |
| 3D + rain | three.js terrain (existing or graded), simple head-difference rain/runoff model with infiltration and storm length; mass-conserving |
| Multi-plane design | Split the field into 2 to 4 equal-area strips (north-south or east-west). Each strip gets its own best-fit (or fixed-slope) plane, then all are shifted together so the whole field meets the cut/fill ratio. The largest step between strips is reported and drawn on the map. The error band refits every strip on every run |
| Soil | Topsoil clay/sand/silt (0 to 30 cm, thickness weighted) from ISRIC SoilGrids 2.0, which covers the whole world including India, or pick the texture by hand. USDA texture class and a rule-of-thumb cut/fill ratio (1.10 sands to 1.30 clays) |
| Haul and cost | Field split into 20 m blocks; cut and fill inside a block cancel, the rest is matched block to block, closest first. Gives average haul distance, cost from your rates (₹, $, €, £) and machine hours |
| Machine export | LandXML 1.2 TIN of the design surface (Trimble, Topcon, Leica, Civil 3D), ESRI ASCII grids of design height and cut/fill, and a laser setup sheet with the two-axis grade and reference height per plane |
| Export | PDF report (jsPDF), cut/fill CSV per cell, GeoJSON boundary with volumes and planes |

## Layout

```
src/core/      maths, no UI: grid, plane, uncertainty, contours, drainage, rain, survey, utm, lidarDate, threedep, export
src/ui/        FieldCanvas (2D map + boundary editing), View3D, MapPicker, render
src/data/      bundled sample DEM
tests/         vitest unit tests
```

## Limits (on purpose, small project)

- Multi-plane uses straight equal-area strips and does not join neighbouring planes, so steps between them are possible (useful for terraced fields; check the step figure otherwise).
- Brand machine formats (for example Trimble .gps or Topcon .tp3) are closed; load the LandXML into the maker's office software to convert.
- Soil comes from a 250 m global map and the shrink ratios are rules of thumb. Haul rates are examples; enter your own.
- The rain model is a quick look, not a hydraulic solver.
- Live 3DEP and imagery need internet and only cover the US. Inside sandboxed embeds (like the hosted demo) network calls and downloads can be blocked; the sample field, survey import and Copy GeoJSON still work.
- Planning estimates only. Check with a survey before moving dirt.

## Data credits

Elevation: U.S. Geological Survey 3D Elevation Program (public domain).
Imagery: USGS The National Map (public domain).
Soil: ISRIC SoilGrids 2.0 (CC BY 4.0).

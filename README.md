# TerraGrade — field grading planner


A web app for planning farm field levelling and drainage, on a full-screen satellite map. Draw or import a
field and it loads lidar elevation by itself (USGS 3DEP in the US, NRCan HRDEM in Canada, a 30 m model
elsewhere). It designs best-fit grading planes per section with cut and fill balanced, an error band from
lidar accuracy, and a stake-by-stake cut sheet PDF. It also covers ponding and flow lines, a shallow-water
rain model in 3D with before/after, rice levees, profiles, pond and tile drainage design, soil, haul cost
and machine-control export. Built in React + TypeScript (Vite). Clean-room: only public data and published
methods.

## Try it

Live site: https://virupakshshinde-blip.github.io/TerraGrade/ (deployed from `main` by GitHub Actions on every push).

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
| Map workspace | Leaflet map with Esri World Imagery (or USGS imagery, or none). The analysis (cut/fill, elevation, ponding, relief) is drawn on the imagery, reprojected tile by tile from the UTM grid. Hover for ground, design and cut/fill at any point. Place search (OpenStreetMap Nominatim or lat, lon) and GPS |
| Field | Draw the boundary on the map (drag corners, right-click to delete), import KML, GeoJSON or a zipped shapefile, or load the bundled sample (real USGS 3DEP 1 m lidar near Osceola, Arkansas). Fields off the current grid load elevation for that area: USGS 3DEP 1 m lidar (US), NRCan HRDEM 1 m lidar mosaic (Canada, read straight from the cloud-optimised GeoTIFFs), or AWS Terrain Tiles (about 30 m, worldwide, flagged as not good enough for yardage) |
| All measuring in UTM | Areas, slopes and volumes are computed in UTM metres (`src/core/utm.ts`), never in Web Mercator |
| Lidar date warning | Flight dates and quality level from the USGS 3DEP Elevation Index; warnings past 3 and 7 years |
| Design | Least-squares plane per section, then bisection on height so cut = ratio × fill (default 1.20). Optional fixed grades |
| Sections | Draw split lines across the field (they run on to the edge); each section gets its own plane. Balance each section on its own or the whole field together. Quick equal strips too. Largest step between sections is reported |
| Cut sheet | Stake grid at your spacing (100 ft default), rows A, B, C from north and columns from west, cut/fill shown on the map when zoomed in. PDF: summary page with KPIs and field map, section table (area, cut, fill, grades, reference height, max cut/fill), and the stake-by-stake C/F grid. Stake CSV with UTM and lat/lon |
| Units | US (ft, yd³, ac) or metric (cm, m³, ha), everywhere including the PDF |
| Projects | Save and reopen fields (boundary, sections, settings) in the browser |
| Shareable job links | Cut / Fill > Share job link (or Projects) makes a link and QR code that opens the design straight in field mode on an operator's phone. The job (outline, sections, settings and the designer's planes) is packed after the `#`, so no server sees it; the phone pins the designer's grades and warns if its own lidar gives different volumes. The cut sheet PDF prints the same QR code. Opened jobs are also saved to the phone's Projects |
| RTK GPS receiver | In field mode, Receiver ▸ links an RTK rover (Emlid Reach, ArduSimple, u-blox, Unicore and others) over paired Bluetooth or USB (Web Serial) or a Bluetooth LE serial bridge, and reads its NMEA (GGA + GST). The card shows the fix (RTK fixed / float / DGPS / GPS), accuracy, satellites and correction age, and takes the antenna height. "Match heights here" ties the receiver's heights to the lidar at one or more spots, after which cut/fill comes from the receiver. Recorded points keep the fix type, receiver height and antenna height. If the receiver goes quiet for 3 s, field mode falls back to phone GPS. Needs Chrome or Edge (Android or desktop); on iPhone, a receiver that feeds the phone's location still works as "External GPS". Corrections (NTRIP, base, LoRa) are set up in the receiver's own app |
| Error band on yardage | Monte Carlo: 24 runs add lidar-like error (RMSE from the quality level; 80% in correlated patches, 20% random), refit every section and rebalance, report the 5th to 95th percentile of cut |
| Drone and lidar point clouds | Tools > Load elevation file takes LAS 1.0-1.4 or LAZ (decompressed in the browser with laz-perf WebAssembly, in a worker). Ground-classified points (class 2) are averaged per cell; files with no ground class use the lowest of about 9 points per cell with low spikes removed. Noise (classes 7, 18) and withheld points are dropped. Cell size follows the point density, sparse ground is coarsened, small gaps filled. Coordinate system from GeoKeys or WKT: WGS84 or NAD83 UTM used as is, anything proj4 can read (state plane in US feet, web mercator, lat/lon) reprojected to UTM (`src/core/pointCloud.ts`) |
| Survey CSV import | `x,y,z`, `easting,northing,elevation` or `lat,lon,elev`, optional point id, metres or US feet. Compare with lidar (bias, RMSE) or build the surface from the points (IDW) |
| Drainage | Priority-flood depression filling (Barnes et al. 2014), D8 flow directions, flow accumulation, ponding spots ranked by storage |
| 3D + rain | three.js terrain (existing or graded). Local-inertial shallow-water model (Bates et al. 2010, Manning n 0.035) in a Web Worker, soil groups A-D infiltration, storm length, playback, outlet hydrograph, and a before/after grading comparison |
| Rice levees | Contour levees at a set drop on existing ground or the design surface (smoothed, ditch banks skipped), GeoJSON and KML |
| Profile | Draw a line A-B for a ground/design profile with grades, CSV |
| Pond | Valley dam across a draw (pool found by flooding the lidar, warns if it spills round the end) or a dug ring reservoir with balanced bank; storage in acre-ft and earthwork |
| Tile drainage | Draw a main; laterals at your spacing to the field edge, inverts at set depth but never flatter than the minimum grade, main sized with Manning's equation for the drainage coefficient, length by size, cost from an editable price list, GeoJSON |
| Soil | Topsoil texture from ISRIC SoilGrids 2.0 (worldwide) or picked by hand; suggested cut/fill ratio |
| Haul and cost | Block-matched haul distance, cost from your rates, machine hours |
| Machine export | LandXML 1.2 TIN, ESRI ASCII grids (design, cut/fill), laser setup sheet per section |
| Export | Cut sheet PDF, stake CSV, cell CSV, GeoJSON boundary with volumes |

## Layout

```
src/core/      maths, no UI: grid, plane, zones, sections, stakes, units, report, project, uncertainty, contours, drainage, flow, levees, profile, pond, tile, survey, utm, lidarDate, threedep, sources, soil, haul, machine, export
src/ui/        MapView (map workspace, overlay tiles, drawing), View3D, flowWorker, render, snapshot (PDF map)
src/data/      bundled sample DEM
tests/         vitest unit tests
```

## Limits (on purpose, small project)

- Sections are separate planes, so steps between them are possible (useful for terraced fields; check the step figure otherwise).
- Live lidar covers the US and Canada. European national lidar services are not wired in yet; Europe uses the worldwide terrain model for now. HRDEM flight dates are not read.
- Brand machine formats (for example Trimble .gps or Topcon .tp3) are closed; load the LandXML into the maker's office software to convert.
- Soil comes from a 250 m global map and the shrink ratios are rules of thumb. Haul rates are examples; enter your own.
- The rain model runs on a grid of at most 240 cells on the long side, so small ditches are smoothed out.
- Tile layouts use today's ground and one main; prices are examples.
- Live elevation and imagery need internet. Inside sandboxed embeds (like the hosted demo) network calls and downloads can be blocked; the sample field, survey import and Copy GeoJSON still work.
- Planning estimates only. Check with a survey before moving dirt.

## Data credits

Elevation: U.S. Geological Survey 3D Elevation Program (public domain); Natural Resources Canada HRDEM (Open Government Licence - Canada); AWS Terrain Tiles / Mapzen (see their attribution list).
Imagery: Esri World Imagery (Esri, Maxar, Earthstar Geographics) or USGS The National Map (public domain).
Place search: OpenStreetMap Nominatim.
Soil: ISRIC SoilGrids 2.0 (CC BY 4.0).

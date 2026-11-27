#!/usr/bin/env node
// Data for Figure 2 (case study, demo vineyard): zone raster, hotspot patches, true-colour background and the
// field polygon from Earth Engine with the same recipe as app.html (window = 45 days before the capture date),
// plus the daily weather of the season from Open-Meteo for the GDD panel. Writes eval/results/fig2_case/*.
//   NODE_PATH=/path/to/node_modules node scripts/fig2_case_data.mjs   (needs @google/earthengine and GEE_* in .env)
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(HERE, '../eval/results/fig2_case'); mkdirSync(OUT, { recursive: true });
const ROOT = resolve(HERE, '..');

const RING = [[-71.306033, -34.649079], [-71.303887, -34.651568], [-71.307449, -34.653765], [-71.309724, -34.651064], [-71.306033, -34.649079]];
const CAPTURE = '2026-10-24', START = '2026-09-09', END = '2026-10-25';   // "last 45 days" as the app computed them on the capture day
const CLOUD = 20, K = 3, ZCUT = 1.5;

function loadEnv() {
  const out = { ...process.env }, p = resolve(ROOT, '.env');
  if (existsSync(p)) for (const line of readFileSync(p, 'utf8').split('\n')) {
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const k = line.slice(0, line.indexOf('=')), v = line.slice(line.indexOf('=') + 1).trim().replace(/^"|"$/g, '');
    if (!out[k]) out[k] = v;
  }
  return out;
}
const env = loadEnv();
const ee = require('@google/earthengine');
const evaluate = o => new Promise((ok, fail) => o.evaluate((v, e) => e ? fail(new Error(e)) : ok(v)));
const thumb = (img, params) => new Promise((ok, fail) => img.getThumbURL(params, (url, err) => err ? fail(new Error(err)) : ok(url)));
function maskS2(img) {
  const qa = img.select('QA60'), scl = img.select('SCL');
  return img.updateMask(qa.bitwiseAnd(1 << 10).eq(0).and(qa.bitwiseAnd(1 << 11).eq(0)).and(scl.neq(3)).and(scl.neq(8)).and(scl.neq(9)).and(scl.neq(10)).and(scl.neq(11)));
}
async function fetchBuf(url) { const r = await fetch(url); if (!r.ok) throw new Error('thumb ' + r.status); return Buffer.from(await r.arrayBuffer()); }

async function main() {
  await new Promise((ok, fail) => ee.data.authenticateViaPrivateKey({ private_key: Buffer.from(env.GEE_PRIVATE_KEY_B64, 'base64').toString('utf8'), client_email: env.GEE_CLIENT_EMAIL }, ok, fail));
  await new Promise((ok, fail) => ee.initialize(null, null, ok, fail, null, env.GEE_PROJECT_ID));
  const geom = ee.Geometry.Polygon([RING]);
  const coll = ee.ImageCollection('COPERNICUS/S2_SR_HARMONIZED').filterDate(START, END).filterBounds(geom).filter(ee.Filter.lt('CLOUDY_PIXEL_PERCENTAGE', CLOUD)).map(maskS2);
  const ndvi = coll.map(i => i.normalizedDifference(['B8', 'B4']).rename('NDVI'));
  const stack = ndvi.mean().rename('t_mean').addBands(ndvi.reduce(ee.Reducer.stdDev()).rename('t_sd')).addBands(ndvi.min().rename('t_min')).addBands(ndvi.max().rename('t_max'));
  const bands = ['t_mean', 't_sd', 't_min', 't_max'];
  const mm = stack.reduceRegion({ reducer: ee.Reducer.minMax(), geometry: geom, scale: 20, maxPixels: 1e9, bestEffort: true });
  let norm = null;
  for (const b of bands) { const lo = ee.Number(mm.get(b + '_min')), hi = ee.Number(mm.get(b + '_max')).max(lo.add(1e-6)); const s = stack.select(b).unitScale(lo, hi).rename(b); norm = norm ? norm.addBands(s) : s; }
  norm = norm.clip(geom);
  const training = norm.sample({ region: geom, scale: 10, numPixels: 2000, seed: 42, tileScale: 2 });
  let zones = norm.cluster(ee.Clusterer.wekaKMeans(K).train(training)).rename('zone').toInt().focalMode({ radius: 2, kernelType: 'square', iterations: 2 }).toInt().clip(geom);
  const ref = ndvi.median().rename('val').clip(geom);
  const grouped = await evaluate(ref.addBands(zones).reduceRegion({ reducer: ee.Reducer.mean().group({ groupField: 1, groupName: 'zone' }), geometry: geom, scale: 10, maxPixels: 1e9, bestEffort: true }));
  const areas = await evaluate(ee.Image.pixelArea().updateMask(ref.mask()).addBands(zones).reduceRegion({ reducer: ee.Reducer.sum().group({ groupField: 1, groupName: 'zone' }), geometry: geom, scale: 10, maxPixels: 1e9, bestEffort: true }));
  const rows = (grouped.groups || []).map(g => ({ cluster: g.zone, mean: g.mean })).sort((a, b) => a.mean - b.mean);
  const areaBy = Object.fromEntries((areas.groups || []).map(g => [g.zone, g.sum / 1e4]));
  rows.forEach((r, i) => { r.zone = i + 1; r.area_ha = +(areaBy[r.cluster] || 0).toFixed(2); r.mean = +r.mean.toFixed(3); });
  const relab = zones.remap(rows.map(r => r.cluster), rows.map(r => r.zone), 0).rename('zone');
  const vectors = await evaluate(relab.selfMask().reduceToVectors({ geometry: geom, scale: 10, geometryType: 'polygon', labelProperty: 'zone', eightConnected: false, maxPixels: 1e9, bestEffort: true }));
  // hotspots on NDMI
  const ndmi = coll.median().normalizedDifference(['B8', 'B11']).rename('val').clip(geom);
  const st = ndmi.reduceRegion({ reducer: ee.Reducer.mean().combine({ reducer2: ee.Reducer.stdDev(), sharedInputs: true }), geometry: geom, scale: 10, maxPixels: 1e9, bestEffort: true });
  const z = ndmi.subtract(ee.Image.constant(ee.Number(st.get('val_mean')))).divide(ee.Image.constant(ee.Number(st.get('val_stdDev'))).max(1e-6)).rename('z');
  const hot = await evaluate(z.lte(-ZCUT).selfMask().rename('hot').addBands(z).reduceToVectors({ reducer: ee.Reducer.mean(), geometry: geom, scale: 10, geometryType: 'polygon', labelProperty: 'hot', eightConnected: true, maxPixels: 1e9, bestEffort: true })
    .map(f => f.set({ area_ha: f.geometry().area(5).divide(1e4), lng: f.geometry().centroid(5).coordinates().get(0), lat: f.geometry().centroid(5).coordinates().get(1) })).filter(ee.Filter.gte('area_ha', 0.05)));
  // true-colour background (median of the window) over a bbox with margin
  const bbox = geom.buffer(120).bounds();
  const rgbUrl = await thumb(coll.median().select(['B4', 'B3', 'B2']), { region: bbox, dimensions: 1200, min: 0, max: 2500, format: 'png' });
  writeFileSync(resolve(OUT, 'rgb.png'), await fetchBuf(rgbUrl));
  const ndviUrl = await thumb(ref.unmask(-1), { region: bbox, dimensions: 1200, min: 0.2, max: 0.8, palette: ['d73027', 'fdae61', 'ffffbf', 'a6d96a', '1a9850'], format: 'png' });
  writeFileSync(resolve(OUT, 'ndvi.png'), await fetchBuf(ndviUrl));
  const bb = await evaluate(bbox);
  const nScenes = await evaluate(coll.size());
  writeFileSync(resolve(OUT, 'zones.json'), JSON.stringify({ capture: CAPTURE, window: [START, END], n_scenes: nScenes, bbox: bb, ring: RING, zones: rows, zone_polygons: vectors,
    hotspots: (hot.features || []).map(f => ({ area_ha: +f.properties.area_ha.toFixed(2), z: +f.properties.mean.toFixed(2), lat: f.properties.lat, lng: f.properties.lng, geometry: f.geometry })) }, null, 1));
  console.log('zones', rows, 'hotspots', (hot.features || []).length, 'scenes', nScenes);
  // weather for the GDD panel: archive 1 Apr -> 24 Oct 2026 for the centroid, completed with the forecast endpoint
  const lat = -34.6509, lon = -71.3066;
  const arch = await (await fetch(`https://archive-api.open-meteo.com/v1/archive?latitude=${lat}&longitude=${lon}&start_date=2026-04-01&end_date=${CAPTURE}&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,et0_fao_evapotranspiration&timezone=auto`)).json();
  const fc = await (await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&past_days=10&forecast_days=1&daily=temperature_2m_max,temperature_2m_min,precipitation_sum,et0_fao_evapotranspiration&timezone=auto`)).json();
  writeFileSync(resolve(OUT, 'weather.json'), JSON.stringify({ archive: arch.daily, forecast: fc.daily }, null, 0));
  console.log('weather days', (arch.daily?.time || []).length, 'forecast', (fc.daily?.time || []).length);
}
main().catch(e => { console.error(e); process.exit(1); });

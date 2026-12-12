// Downloads IGN BD TOPO buildings for a box into public/batiments/<ix>_<iy>.json, one file per
// viewer tile (same grid as src/buildings.ts), so the app does not hit the WFS rate limit.
// Usage: node scripts/fetch-buildings.mjs [west south east north]   (default: Paris + a ring)
// Resumable: existing tiles are skipped. Polite: 2 requests at a time, backs off on HTTP 429.
import { mkdir, writeFile, access } from 'node:fs/promises';

const DLON = 0.004;
const DLAT = 0.003;
const PAGE = 1000;
const [west, south, east, north] = process.argv.slice(2).map(Number).length === 4
  ? process.argv.slice(2).map(Number)
  : [2.22, 48.81, 2.48, 48.91];
const OUT = new URL('../public/batiments/', import.meta.url);
const PROPS = [
  'cleabs', 'nature', 'usage_1', 'usage_2', 'etat_de_l_objet', 'construction_legere',
  'date_d_apparition', 'nombre_d_etages', 'nombre_de_logements', 'hauteur',
  'altitude_minimale_sol', 'altitude_minimale_toit', 'materiaux_des_murs',
  'materiaux_de_la_toiture', 'identifiants_rnb', 'geometrie',
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round = (v) => Math.round(v * 1e7) / 1e7;

async function get(url) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(60000) }).catch((e) => ({ ok: false, status: 0, e }));
    if (res.ok) return res.json();
    if (attempt >= 8) throw new Error(`HTTP ${res.status} after retries`);
    await sleep(Math.min(60000, 1500 * 2 ** attempt));
  }
}

async function tile(ix, iy) {
  const file = new URL(`${ix}_${iy}.json`, OUT);
  if (await access(file).then(() => true, () => false)) return 'skip';
  const w = ix * DLON, s = iy * DLAT;
  const features = [];
  for (let start = 0; ; start += PAGE) {
    const url =
      'https://data.geopf.fr/wfs/ows?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&TYPENAMES=BDTOPO_V3:batiment' +
      `&OUTPUTFORMAT=application/json&SRSNAME=urn:ogc:def:crs:EPSG::4326&PROPERTYNAME=${PROPS.join(',')}` +
      `&COUNT=${PAGE}&STARTINDEX=${start}&SORTBY=cleabs` +
      `&BBOX=${s},${w},${s + DLAT},${w + DLON},urn:ogc:def:crs:EPSG::4326`;
    const page = await get(url);
    features.push(...(page.features ?? []));
    if ((page.features?.length ?? 0) < PAGE) break;
  }
  const own = [];
  for (const f of features) {
    const g = f.geometry;
    if (!g) continue;
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
    const first = polys[0]?.[0]?.[0];
    if (!first || Math.floor(first[0] / DLON) !== ix || Math.floor(first[1] / DLAT) !== iy) continue;
    // Keep the roof altitude (z) of the first vertex only; the rest is 2D.
    own.push({
      type: 'Feature',
      properties: f.properties,
      geometry: {
        type: 'MultiPolygon',
        coordinates: polys.map((poly, pi) =>
          poly.map((ring, ri) => ring.map((c, ci) =>
            pi === 0 && ri === 0 && ci === 0 && c.length > 2 ? [round(c[0]), round(c[1]), c[2]] : [round(c[0]), round(c[1])])),
        ),
      },
    });
  }
  await writeFile(file, JSON.stringify({ type: 'FeatureCollection', features: own }));
  return own.length;
}

await mkdir(OUT, { recursive: true });
const jobs = [];
for (let ix = Math.floor(west / DLON); ix <= Math.floor(east / DLON); ix++)
  for (let iy = Math.floor(south / DLAT); iy <= Math.floor(north / DLAT); iy++) jobs.push([ix, iy]);
// Centre first, so a partial download is already useful.
const cx = (west + east) / 2 / DLON, cy = (south + north) / 2 / DLAT;
jobs.sort((a, b) => Math.hypot(a[0] - cx, (a[1] - cy) * 0.75) - Math.hypot(b[0] - cx, (b[1] - cy) * 0.75));

let done = 0, total = 0;
async function worker() {
  while (jobs.length) {
    const [ix, iy] = jobs.shift();
    const n = await tile(ix, iy);
    done++;
    if (typeof n === 'number') total += n;
    if (done % 25 === 0) console.log(`${done} tiles, ${total} buildings, ${jobs.length} left`);
    await sleep(150);
  }
}
await Promise.all([worker(), worker()]);
// The app reads this list to know which tiles are local.
const { readdir } = await import('node:fs/promises');
const names = (await readdir(OUT)).filter((n) => /^\d+_\d+\.json$/.test(n)).map((n) => n.slice(0, -5));
await writeFile(new URL('index.json', OUT), JSON.stringify(names));
console.log(`done: ${names.length} tiles`);

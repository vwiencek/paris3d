// Downloads RGE ALTI heights for a box into public/terrain/paris.bin (Int16, decimetres, rows
// north to south) + paris.json (grid bounds and size). The app samples it instead of calling
// the WMS for every terrain tile. Usage: node scripts/fetch-terrain.mjs [west south east north step_m]
import { mkdir, writeFile } from 'node:fs/promises';

const args = process.argv.slice(2).map(Number);
const [west, south, east, north, step] = args.length >= 4 ? [...args.slice(0, 4), args[4] || 8] : [2.22, 48.81, 2.48, 48.91, 8];
const lat0 = (south + north) / 2;
const dx = step / (111320 * Math.cos((lat0 * Math.PI) / 180));
const dy = step / 111200;
const width = Math.floor((east - west) / dx) + 1;
const height = Math.floor((north - south) / dy) + 1;
const CHUNK = 1000;
const out = new Int16Array(width * height);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function chunk(i0, j0, w, h) {
  // Sample (i, j) sits at (west + i*dx, north - j*dy): WMS pixel centres, so pad half a pixel.
  const bbox = [north - (j0 + h - 0.5) * dy, west + (i0 - 0.5) * dx, north - (j0 - 0.5) * dy, west + (i0 + w - 0.5) * dx];
  const url = 'https://data.geopf.fr/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap' +
    '&LAYERS=ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES&STYLES=&CRS=EPSG:4326' +
    `&BBOX=${bbox.join(',')}&WIDTH=${w}&HEIGHT=${h}&FORMAT=image/x-bil;bits=32`;
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(url, { signal: AbortSignal.timeout(120000) }).catch(() => null);
    if (res?.ok) {
      const v = new Float32Array(await res.arrayBuffer());
      if (v.length !== w * h) throw new Error(`chunk ${i0},${j0}: ${v.length} values, expected ${w * h}`);
      for (let j = 0; j < h; j++)
        for (let i = 0; i < w; i++) {
          const z = v[j * w + i];
          out[(j0 + j) * width + i0 + i] = z > -500 ? Math.round(z * 10) : 0;
        }
      return;
    }
    if (attempt >= 8) throw new Error(`chunk ${i0},${j0}: HTTP ${res?.status}`);
    await sleep(2000 * 2 ** attempt);
  }
}

for (let j0 = 0; j0 < height; j0 += CHUNK)
  for (let i0 = 0; i0 < width; i0 += CHUNK) {
    await chunk(i0, j0, Math.min(CHUNK, width - i0), Math.min(CHUNK, height - j0));
    console.log(`chunk ${i0},${j0} ok`);
  }
const dir = new URL('../public/terrain/', import.meta.url);
await mkdir(dir, { recursive: true });
await writeFile(new URL('paris.bin', dir), Buffer.from(out.buffer));
await writeFile(new URL('paris.json', dir), JSON.stringify({ west, north, dx, dy, width, height, scale: 0.1 }));
console.log(`done: ${width}×${height}, ${(out.byteLength / 1e6).toFixed(1)} MB`);

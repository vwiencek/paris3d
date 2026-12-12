// Downloads the trees of Paris (opendata.paris.fr "les-arbres", ODbL, © Ville de Paris) into
// public/arbres.bin: Float32 records (lon, lat, height m, girth cm), about 220 000 trees.
// Usage: node scripts/fetch-trees.mjs
import { mkdir, writeFile } from 'node:fs/promises';

const url =
  'https://opendata.paris.fr/api/explore/v2.1/catalog/datasets/les-arbres/exports/csv' +
  '?select=geo_point_2d,hauteurenm,circonferenceencm&delimiter=%3B';
const res = await fetch(url, { signal: AbortSignal.timeout(300000) });
if (!res.ok) throw new Error(`HTTP ${res.status}`);
const lines = (await res.text()).split('\n').slice(1);
const out = [];
for (const line of lines) {
  const [point, h, c] = line.split(';');
  if (!point) continue;
  const [lat, lon] = point.split(',').map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
  // Heights are sometimes 0 or absurd (data-entry): keep them, the app clamps.
  out.push(lon, lat, Number(h) || 0, Number(c) || 0);
}
const dir = new URL('../public/', import.meta.url);
await mkdir(dir, { recursive: true });
await writeFile(new URL('arbres.bin', dir), Buffer.from(new Float32Array(out).buffer));
console.log(`${out.length / 4} trees`);

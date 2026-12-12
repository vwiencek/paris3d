import {
  CustomHeightmapTerrainProvider,
  HeightmapTerrainData,
  type Request,
  type TerrainData,
  GeographicTilingScheme,
  ImageryLayer,
  Rectangle,
  UrlTemplateImageryProvider,
  WebMercatorTilingScheme,
  Credit,
  Math as CesiumMath,
} from 'cesium';

/**
 * IGN Géoplateforme services: free, no API key, CORS open, Licence Ouverte Etalab.
 * Heights are NGF-IGN69 altitudes used as if they were ellipsoidal heights. Terrain
 * and buildings both use them, so they line up; the globe is just ~44 m "too low",
 * which nobody can see.
 */
const GEOPF = 'https://data.geopf.fr';

export const IGN_CREDIT = new Credit(
  '© IGN – BD TOPO®, BD ORTHO®, RGE ALTI® (Licence Ouverte Etalab) · Arbres © Ville de Paris (ODbL)',
  true,
);

/** France métropolitaine plus a margin: outside it the terrain is flat at 0. */
const FRANCE = Rectangle.fromDegrees(-5.5, 41.0, 10.0, 51.5);
const HEIGHTMAP_SIZE = 33;
/** Below this level a tile spans hundreds of km: flat is good enough. */
const MIN_TERRAIN_LEVEL = 8;
const MAX_PENDING = 12;
/**
 * Deepest terrain level fetched (tiles ~400 m wide, ~8 m between samples). Deeper tiles are
 * upsampled from it by Cesium: Paris relief is smooth, and it saves most terrain requests,
 * which also gate the photo tiles.
 */
const MAX_TERRAIN_LEVEL = 16;

let pending = 0;

/**
 * The Géoplateforme answers 429 (without CORS headers, so it shows as a network error) when
 * a client sends too much at once: wait and try again, three times.
 */
async function fetchRetry(url: string): Promise<ArrayBuffer> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url);
      if (res.ok) return await res.arrayBuffer();
      if (res.status !== 429 && res.status < 500) throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      if (attempt >= 3) throw e;
    }
    if (attempt >= 3) throw new Error('gave up');
    await new Promise((r) => setTimeout(r, 800 * 2 ** attempt + Math.random() * 400));
  }
}

const tilingScheme = new GeographicTilingScheme();
const flat = () => new Float32Array(HEIGHTMAP_SIZE * HEIGHTMAP_SIZE);

interface Grid {
  west: number;
  north: number;
  dx: number;
  dy: number;
  width: number;
  height: number;
  scale: number;
  values: Int16Array;
}

/** Pre-downloaded Paris heights (scripts/fetch-terrain.mjs); null when absent. */
let grid: Grid | null | undefined;
const gridLoading = (async () => {
  try {
    const meta = await fetch('./terrain/paris.json');
    if (!meta.ok || !meta.headers.get('content-type')?.includes('json')) throw new Error('no grid');
    const m = await meta.json();
    const bin = await fetch('./terrain/paris.bin');
    if (!bin.ok) throw new Error('no grid');
    grid = { ...m, values: new Int16Array(await bin.arrayBuffer()) };
  } catch {
    grid = null;
  }
})();

/** Ground altitude from the local Paris grid (same datum as the buildings), undefined outside it. */
export function terrainHeight(lon: number, lat: number): number | undefined {
  return grid ? gridHeight(grid, lon, lat) : undefined;
}

/** Resolves once the local grid is loaded (or known to be absent). */
export const terrainReady = gridLoading;

/** Bilinear height from the local grid, or undefined outside it. */
function gridHeight(g: Grid, lon: number, lat: number): number | undefined {
  let x = (lon - g.west) / g.dx;
  let y = (g.north - lat) / g.dy;
  const eps = 1e-6;
  if (x < -eps || y < -eps || x > g.width - 1 + eps || y > g.height - 1 + eps) return undefined;
  x = Math.min(Math.max(x, 0), g.width - 1);
  y = Math.min(Math.max(y, 0), g.height - 1);
  const i = Math.min(Math.floor(x), g.width - 2);
  const j = Math.min(Math.floor(y), g.height - 2);
  const fx = x - i;
  const fy = y - j;
  const v = g.values;
  const w = g.width;
  const top = v[j * w + i] * (1 - fx) + v[j * w + i + 1] * fx;
  const bottom = v[(j + 1) * w + i] * (1 - fx) + v[(j + 1) * w + i + 1] * fx;
  return (top * (1 - fy) + bottom * fy) * g.scale;
}

/**
 * A heightmap tile from the local grid when the tile touches it; samples beyond the grid edge
 * take the nearest edge value. Undefined when the tile lies entirely outside.
 */
function fromGrid(g: Grid, west: number, south: number, east: number, north: number): Float32Array | undefined {
  const gEast = g.west + (g.width - 1) * g.dx;
  const gSouth = g.north - (g.height - 1) * g.dy;
  if (east < g.west || west > gEast || north < gSouth || south > g.north) return undefined;
  const out = new Float32Array(HEIGHTMAP_SIZE * HEIGHTMAP_SIZE);
  for (let j = 0; j < HEIGHTMAP_SIZE; j++) {
    const lat = north - ((north - south) * j) / (HEIGHTMAP_SIZE - 1);
    for (let i = 0; i < HEIGHTMAP_SIZE; i++) {
      const lon = west + ((east - west) * i) / (HEIGHTMAP_SIZE - 1);
      out[j * HEIGHTMAP_SIZE + i] = gridHeight(
        g,
        Math.min(Math.max(lon, g.west), gEast),
        Math.min(Math.max(lat, gSouth), g.north),
      ) ?? 0;
    }
  }
  return out;
}

/** Heights from RGE ALTI (1 m to 5 m grid) through the WMS-R elevation service, as 32-bit BIL. */
function fetchHeights(x: number, y: number, level: number): Float32Array | Promise<Float32Array> | undefined {
  const r = tilingScheme.tileXYToRectangle(x, y, level);
  if (level < MIN_TERRAIN_LEVEL || !Rectangle.intersection(r, FRANCE)) {
    return flat();
  }
  if (grid === undefined) return undefined; // local grid still loading: Cesium asks again
  if (grid) {
    const local = fromGrid(
      grid,
      CesiumMath.toDegrees(r.west),
      CesiumMath.toDegrees(r.south),
      CesiumMath.toDegrees(r.east),
      CesiumMath.toDegrees(r.north),
    );
    if (local) return local;
  }
  if (pending >= MAX_PENDING) {
    return undefined; // Cesium retries the tile later
  }
  // Heightmap samples sit on the tile edges; WMS pixels are centred in their cell,
  // so widen the box by half a pixel on each side to make them coincide.
  const west = CesiumMath.toDegrees(r.west);
  const east = CesiumMath.toDegrees(r.east);
  const south = CesiumMath.toDegrees(r.south);
  const north = CesiumMath.toDegrees(r.north);
  const hx = (east - west) / (HEIGHTMAP_SIZE - 1) / 2;
  const hy = (north - south) / (HEIGHTMAP_SIZE - 1) / 2;
  const bbox = [south - hy, west - hx, north + hy, east + hx].join(',');
  const url =
    `${GEOPF}/wms-r/wms?SERVICE=WMS&VERSION=1.3.0&REQUEST=GetMap` +
    `&LAYERS=ELEVATION.ELEVATIONGRIDCOVERAGE.HIGHRES&STYLES=&CRS=EPSG:4326` +
    `&BBOX=${bbox}&WIDTH=${HEIGHTMAP_SIZE}&HEIGHT=${HEIGHTMAP_SIZE}` +
    `&FORMAT=image/x-bil;bits=32`;
  pending++;
  return fetchRetry(url)
    .then((buf) => {
      const values = new Float32Array(buf);
      if (values.length !== HEIGHTMAP_SIZE * HEIGHTMAP_SIZE) return flat();
      for (let i = 0; i < values.length; i++) {
        // No-data (sea, outside coverage) comes back as a large negative value.
        if (!(values[i] > -500)) values[i] = 0;
      }
      return values;
    })
    .catch(() => flat())
    .finally(() => {
      pending--;
    });
}

class IgnTerrainProvider extends CustomHeightmapTerrainProvider {
  override requestTileGeometry(x: number, y: number, level: number, _request?: Request): Promise<TerrainData> | undefined {
    const heights = fetchHeights(x, y, level);
    if (heights === undefined) return undefined;
    return Promise.resolve(heights).then(
      (buffer) =>
        new HeightmapTerrainData({
          buffer,
          width: HEIGHTMAP_SIZE,
          height: HEIGHTMAP_SIZE,
          childTileMask: level >= MAX_TERRAIN_LEVEL ? 0 : 15,
        }),
    );
  }

  override getTileDataAvailable(_x: number, _y: number, level: number): boolean | undefined {
    return level > MAX_TERRAIN_LEVEL ? false : undefined;
  }
}

export function createIgnTerrain(): CustomHeightmapTerrainProvider {
  return new IgnTerrainProvider({
    width: HEIGHTMAP_SIZE,
    height: HEIGHTMAP_SIZE,
    tilingScheme,
    credit: IGN_CREDIT,
    callback: fetchHeights,
  });
}

function wmts(layer: string, format: 'jpeg' | 'png', maximumLevel: number): ImageryLayer {
  const provider = new UrlTemplateImageryProvider({
    url:
      `${GEOPF}/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=${layer}` +
      `&STYLE=normal&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&FORMAT=image/${format}`,
    tilingScheme: new WebMercatorTilingScheme(),
    maximumLevel,
    credit: IGN_CREDIT,
  });
  // A refused tile (HTTP 429 under load) is otherwise left blank for good: retry it a few times.
  provider.errorEvent.addEventListener((error) => {
    if (error.timesRetried < 6) error.retry = true;
  });
  return new ImageryLayer(provider);
}

/** Aerial photos, 20 cm in Paris. */
export const orthoLayer = () => wmts('ORTHOIMAGERY.ORTHOPHOTOS', 'jpeg', 19);
/** IGN street map. */
export const planLayer = () => wmts('GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2', 'png', 19);

export interface Place {
  label: string;
  lon: number;
  lat: number;
}

/** IGN geocoder (BAN addresses + points of interest), biased towards Paris. */
export async function geocode(query: string): Promise<Place[]> {
  const url =
    `${GEOPF}/geocodage/search?q=${encodeURIComponent(query)}` +
    `&limit=6&index=address,poi&lat=48.8566&lon=2.3522`;
  const res = await fetch(url);
  if (!res.ok) return [];
  const json = await res.json();
  return (json.features ?? []).map((f: any) => ({
    label: f.properties.label ?? f.properties.name ?? query,
    lon: f.geometry.coordinates[0],
    lat: f.geometry.coordinates[1],
  }));
}

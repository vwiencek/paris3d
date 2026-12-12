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
  '© IGN – BD TOPO®, BD ORTHO®, RGE ALTI® (Licence Ouverte Etalab)',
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

const tilingScheme = new GeographicTilingScheme();
const flat = () => new Float32Array(HEIGHTMAP_SIZE * HEIGHTMAP_SIZE);

/** Heights from RGE ALTI (1 m to 5 m grid) through the WMS-R elevation service, as 32-bit BIL. */
function fetchHeights(x: number, y: number, level: number): Float32Array | Promise<Float32Array> | undefined {
  const r = tilingScheme.tileXYToRectangle(x, y, level);
  if (level < MIN_TERRAIN_LEVEL || !Rectangle.intersection(r, FRANCE)) {
    return flat();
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
  return fetch(url)
    .then((res) => {
      if (!res.ok) throw new Error(`terrain ${res.status}`);
      return res.arrayBuffer();
    })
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

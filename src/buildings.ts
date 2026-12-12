import {
  Appearance,
  BoundingSphere,
  Cartesian2,
  Cartesian3,
  Color,
  ComponentDatatype,
  Geometry,
  GeometryAttribute,
  GeometryInstance,
  Matrix3,
  Matrix4,
  PolygonPipeline,
  Primitive,
  PrimitiveType,
  Transforms,
  type Scene,
} from 'cesium';

/**
 * Buildings from IGN BD TOPO (WFS layer BDTOPO_V3:batiment), streamed by tiles around
 * the camera. Each tile becomes one merged mesh (walls + flat roofs) in a single
 * Primitive; picking and collisions use the footprints kept in memory, not the GPU.
 */

const WFS = 'https://data.geopf.fr/wfs/ows';
/** Tile size in degrees: about 290 m × 330 m in Paris. */
const DLON = 0.004;
const DLAT = 0.003;
const PAGE = 1000;
const MAX_CONCURRENT = 6;
const MAX_WFS = 1;
/** Walls start this far below the recorded ground altitude, to hide gaps on slopes. */
const FOOT_SINK = 2.0;

const PROPERTIES = [
  'cleabs', 'nature', 'usage_1', 'usage_2', 'etat_de_l_objet', 'construction_legere',
  'date_d_apparition', 'nombre_d_etages', 'nombre_de_logements', 'hauteur',
  'altitude_minimale_sol', 'altitude_minimale_toit', 'materiaux_des_murs',
  'materiaux_de_la_toiture', 'identifiants_rnb', 'geometrie',
].join(',');

export interface BuildingProps {
  cleabs: string;
  nature: string | null;
  usage_1: string | null;
  usage_2: string | null;
  etat_de_l_objet: string | null;
  construction_legere: boolean | null;
  date_d_apparition: string | null;
  nombre_d_etages: number | null;
  nombre_de_logements: number | null;
  hauteur: number | null;
  altitude_minimale_sol: number | null;
  altitude_minimale_toit: number | null;
  materiaux_des_murs: string | null;
  materiaux_de_la_toiture: string | null;
  identifiants_rnb: string | null;
}

type Ring = [number, number][];

export interface Building {
  props: BuildingProps;
  /** Polygon parts; in each, ring 0 is the outline and the others are courtyards. lon/lat degrees. */
  parts: Ring[][];
  base: number;
  top: number;
  bbox: [number, number, number, number];
}

interface Tile {
  key: string;
  ix: number;
  iy: number;
  state: 'queued' | 'loading' | 'ready' | 'failed';
  buildings: Building[];
  primitive?: Primitive;
  abort?: AbortController;
}

const USAGE_COLORS: Record<string, string> = {
  'Résidentiel': '#eadfcd',
  'Commercial et services': '#cfd9e4',
  'Industriel': '#c9bda9',
  'Religieux': '#ead39a',
  'Sportif': '#b9d8b0',
  'Agricole': '#ddd3a0',
  'Annexe': '#c7c4bf',
  'Indifférencié': '#ddd7cd',
};
const MONUMENT_NATURES = new Set([
  'Monument', 'Eglise', 'Chapelle', 'Château', 'Arc de triomphe', 'Tour, donjon',
  'Arène ou théâtre antique', 'Fort, blockhaus, casemate',
]);
const MONUMENT_COLOR = '#f0c869';

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967295;
}

export function buildingColor(p: BuildingProps): Color {
  const css = MONUMENT_NATURES.has(p.nature ?? '')
    ? MONUMENT_COLOR
    : USAGE_COLORS[p.usage_1 ?? ''] ?? USAGE_COLORS['Indifférencié'];
  const c = Color.fromCssColorString(css);
  // ±7 % per building, so a street does not read as one block of paint.
  const k = 0.93 + 0.14 * hash(p.cleabs);
  return new Color(Math.min(c.red * k, 1), Math.min(c.green * k, 1), Math.min(c.blue * k, 1), 1);
}

// WGS84 radii of curvature, to turn degree offsets into metres around a tile centre.
const A = 6378137.0;
const E2 = 0.00669437999014;
function radii(latDeg: number): { m: number; n: number } {
  const s = Math.sin((latDeg * Math.PI) / 180);
  const w = 1 - E2 * s * s;
  return { m: (A * (1 - E2)) / Math.pow(w, 1.5), n: A / Math.sqrt(w) };
}
/** Metres per degree of longitude and latitude at `latDeg`. */
export function metresPerDegree(latDeg: number): { lon: number; lat: number } {
  const { m, n } = radii(latDeg);
  const rad = Math.PI / 180;
  return { lon: n * Math.cos(latDeg * rad) * rad, lat: m * rad };
}

function cleanRing(coords: number[][]): Ring | null {
  const out: Ring = [];
  for (const c of coords) {
    const prev = out[out.length - 1];
    if (!prev || Math.abs(prev[0] - c[0]) > 1e-9 || Math.abs(prev[1] - c[1]) > 1e-9) {
      out.push([c[0], c[1]]);
    }
  }
  if (out.length > 1) {
    const f = out[0];
    const l = out[out.length - 1];
    if (Math.abs(f[0] - l[0]) < 1e-9 && Math.abs(f[1] - l[1]) < 1e-9) out.pop();
  }
  return out.length >= 3 ? out : null;
}

function toBuilding(feature: any): Building | null {
  const p = feature.properties as BuildingProps;
  if (p.etat_de_l_objet && p.etat_de_l_objet !== 'En service') return null;
  const g = feature.geometry;
  if (!g) return null;
  const polys: number[][][][] = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  const parts: Ring[][] = [];
  let roofZ: number | null = null;
  let minLon = 180, minLat = 90, maxLon = -180, maxLat = -90;
  for (const poly of polys) {
    const rings: Ring[] = [];
    for (const r of poly) {
      const ring = cleanRing(r);
      if (!ring) continue;
      rings.push(ring);
    }
    if (!rings.length) continue;
    parts.push(rings);
    for (const [lon, lat] of rings[0]) {
      if (lon < minLon) minLon = lon;
      if (lon > maxLon) maxLon = lon;
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
    }
    const z = poly[0][0][2];
    if (typeof z === 'number' && z > -100) roofZ = z;
  }
  if (!parts.length) return null;

  const height = p.hauteur ?? (p.nombre_d_etages ? p.nombre_d_etages * 3 + 1 : null);
  const roof = p.altitude_minimale_toit ?? roofZ;
  let base = p.altitude_minimale_sol;
  let top: number;
  if (base != null && roof != null && roof > base + 1) top = roof;
  else if (base != null) top = base + (height ?? 6);
  else if (roof != null) {
    base = roof - (height ?? 6);
    top = roof;
  } else return null; // no altitude at all: nowhere to put it
  return { props: p, parts, base: base - FOOT_SINK, top, bbox: [minLon, minLat, maxLon, maxLat] };
}

/** Signed area in the local plane: > 0 when counter-clockwise. */
function signedArea(r: Cartesian2[]): number {
  let s = 0;
  for (let i = 0; i < r.length; i++) {
    const a = r[i];
    const b = r[(i + 1) % r.length];
    s += a.x * b.y - b.x * a.y;
  }
  return s / 2;
}

const VS = /* glsl */ `
in vec3 position3DHigh;
in vec3 position3DLow;
in vec3 normal;
in vec4 bcolor;
in float batchId;
out vec3 v_positionEC;
out vec3 v_normalEC;
out vec4 v_color;
void main() {
  vec4 p = czm_computePosition();
  v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
  v_normalEC = czm_normal * normal;
  v_color = bcolor;
  gl_Position = czm_modelViewProjectionRelativeToEye * p;
}`;

const FS = /* glsl */ `
in vec3 v_positionEC;
in vec3 v_normalEC;
in vec4 v_color;
void main() {
  vec3 n = normalize(v_normalEC);
  float sun = max(dot(n, czm_lightDirectionEC), 0.0);
  vec3 rgb = v_color.rgb * (0.52 + 0.58 * sun);
  // Atmospheric haze: far blocks fade towards the sky so the skyline reads in depth.
  float d = length(v_positionEC);
  float haze = clamp((d - 250.0) / 2200.0, 0.0, 0.55);
  rgb = mix(rgb, vec3(0.80, 0.86, 0.93), haze);
  out_FragColor = vec4(rgb, 1.0);
}`;

let appearance: Appearance | undefined;
function buildingAppearance(): Appearance {
  appearance ??= new Appearance({
    translucent: false,
    closed: false,
    renderState: { depthTest: { enabled: true }, cull: { enabled: false } },
    vertexShaderSource: VS,
    fragmentShaderSource: FS,
  });
  return appearance;
}

/** One mesh for a whole tile. Walls are darker at the foot, a cheap ambient occlusion. */
function buildMesh(buildings: Building[], lon0: number, lat0: number): Geometry | null {
  const enu = Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(lon0, lat0, 0));
  const rot = Matrix4.getMatrix3(enu, new Matrix3());
  const up = Matrix3.multiplyByVector(rot, new Cartesian3(0, 0, 1), new Cartesian3());
  const mpd = metresPerDegree(lat0);

  const pos: number[] = [];
  const nrm: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const tmp = new Cartesian3();
  const tmpN = new Cartesian3();

  const push = (x: number, y: number, z: number, n: Cartesian3, c: Color, shade: number) => {
    Matrix4.multiplyByPoint(enu, Cartesian3.fromElements(x, y, z, tmp), tmp);
    pos.push(tmp.x, tmp.y, tmp.z);
    nrm.push(n.x, n.y, n.z);
    col.push(c.red * shade * 255, c.green * shade * 255, c.blue * shade * 255, 255);
    return pos.length / 3 - 1;
  };

  for (const b of buildings) {
    const c = buildingColor(b.props);
    for (const part of b.parts) {
      const rings = part.map((r) =>
        r.map(([lon, lat]) => new Cartesian2((lon - lon0) * mpd.lon, (lat - lat0) * mpd.lat)),
      );
      // Outline counter-clockwise, courtyards clockwise: then (dy, -dx) always points out of the walls.
      rings.forEach((r, i) => {
        const ccw = signedArea(r) > 0;
        if ((i === 0) !== ccw) r.reverse();
      });

      for (const r of rings) {
        for (let i = 0; i < r.length; i++) {
          const a = r[i];
          const e = r[(i + 1) % r.length];
          const dx = e.x - a.x;
          const dy = e.y - a.y;
          const len = Math.hypot(dx, dy);
          if (len < 1e-3) continue;
          Matrix3.multiplyByVector(rot, Cartesian3.fromElements(dy / len, -dx / len, 0, tmpN), tmpN);
          const n = Cartesian3.clone(tmpN);
          const v0 = push(a.x, a.y, b.base, n, c, 0.62);
          const v1 = push(e.x, e.y, b.base, n, c, 0.62);
          const v2 = push(e.x, e.y, b.top, n, c, 1.0);
          const v3 = push(a.x, a.y, b.top, n, c, 1.0);
          idx.push(v0, v1, v2, v0, v2, v3);
        }
      }

      const flat: Cartesian2[] = [];
      const holes: number[] = [];
      rings.forEach((r, i) => {
        if (i > 0) holes.push(flat.length);
        flat.push(...r);
      });
      let tris: number[] = [];
      try {
        tris = PolygonPipeline.triangulate(flat, holes);
      } catch {
        tris = [];
      }
      if (tris.length) {
        const start = pos.length / 3;
        for (const p of flat) push(p.x, p.y, b.top, up, c, 1.06);
        for (const t of tris) idx.push(start + t);
      }
    }
  }
  if (!idx.length) return null;

  const positions = new Float64Array(pos);
  return new Geometry({
    attributes: {
      position: new GeometryAttribute({
        componentDatatype: ComponentDatatype.DOUBLE,
        componentsPerAttribute: 3,
        values: positions,
      }),
      normal: new GeometryAttribute({
        componentDatatype: ComponentDatatype.FLOAT,
        componentsPerAttribute: 3,
        values: new Float32Array(nrm),
      }),
      bcolor: new GeometryAttribute({
        componentDatatype: ComponentDatatype.UNSIGNED_BYTE,
        componentsPerAttribute: 4,
        normalize: true,
        values: new Uint8Array(col.map((v) => Math.min(255, Math.round(v)))),
      }),
    } as any,
    indices: new Uint32Array(idx),
    primitiveType: PrimitiveType.TRIANGLES,
    boundingSphere: BoundingSphere.fromVertices(Array.from(positions)),
  });
}

function pointInRing(lon: number, lat: number, r: Ring): boolean {
  let inside = false;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const [xi, yi] = r[i];
    const [xj, yj] = r[j];
    if (yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function containsPoint(b: Building, lon: number, lat: number): boolean {
  const [x0, y0, x1, y1] = b.bbox;
  if (lon < x0 || lon > x1 || lat < y0 || lat > y1) return false;
  return b.parts.some(
    (rings) => pointInRing(lon, lat, rings[0]) && !rings.slice(1).some((h) => pointInRing(lon, lat, h)),
  );
}

export interface LayerStats {
  tiles: number;
  loading: number;
  buildings: number;
}

export class BuildingLayer {
  private tiles = new Map<string, Tile>();
  private active = 0;
  onChange?: (stats: LayerStats) => void;

  constructor(private scene: Scene) {}

  private key(ix: number, iy: number) {
    return `${ix}:${iy}`;
  }

  /** Keep the tiles within `radius` metres of (lon, lat) loaded, nearest first; drop the far ones. */
  update(lon: number, lat: number, radius: number) {
    const mpd = metresPerDegree(lat);
    const rx = Math.ceil(radius / mpd.lon / DLON);
    const ry = Math.ceil(radius / mpd.lat / DLAT);
    const cx = Math.floor(lon / DLON);
    const cy = Math.floor(lat / DLAT);
    const wanted: { ix: number; iy: number; d: number }[] = [];
    for (let ix = cx - rx; ix <= cx + rx; ix++) {
      for (let iy = cy - ry; iy <= cy + ry; iy++) {
        const dx = ((ix + 0.5) * DLON - lon) * mpd.lon;
        const dy = ((iy + 0.5) * DLAT - lat) * mpd.lat;
        const d = Math.hypot(dx, dy);
        if (d <= radius + 250) wanted.push({ ix, iy, d });
      }
    }
    wanted.sort((a, b) => a.d - b.d);
    for (const w of wanted) {
      const k = this.key(w.ix, w.iy);
      if (!this.tiles.has(k)) this.tiles.set(k, { key: k, ix: w.ix, iy: w.iy, state: 'queued', buildings: [] });
    }
    for (const t of this.tiles.values()) {
      const dx = ((t.ix + 0.5) * DLON - lon) * mpd.lon;
      const dy = ((t.iy + 0.5) * DLAT - lat) * mpd.lat;
      if (Math.hypot(dx, dy) > radius * 1.5 + 400) this.drop(t);
    }
    // Queue order follows distance to the current position.
    this.queueOrder = wanted.map((w) => this.key(w.ix, w.iy));
    this.pump();
  }

  private queueOrder: string[] = [];

  private drop(t: Tile) {
    t.abort?.abort();
    if (t.primitive) this.scene.primitives.remove(t.primitive);
    this.tiles.delete(t.key);
    this.emit();
  }

  private pump() {
    while (this.active < MAX_CONCURRENT) {
      const next = this.queueOrder
        .map((k) => this.tiles.get(k))
        .find((t) => t && t.state === 'queued');
      if (!next) break;
      this.load(next);
    }
    this.emit();
  }

  /** Live WFS calls in flight: the Géoplateforme answers 429 beyond a few per second. */
  private wfsActive = 0;

  /** The pre-downloaded tile (scripts/fetch-buildings.mjs) if there is one, else the live WFS. */
  private async fetchFeatures(t: Tile, west: number, south: number): Promise<any[]> {
    const signal = t.abort!.signal;
    const local = await fetch(`./batiments/${t.ix}_${t.iy}.json`, { signal }).catch(() => undefined);
    // The dev server answers index.html for a missing file, hence the content-type check.
    if (local?.ok && local.headers.get('content-type')?.includes('json')) {
      return (await local.json()).features ?? [];
    }
    while (this.wfsActive >= MAX_WFS) {
      await new Promise((r) => setTimeout(r, 200));
      if (signal.aborted) throw new DOMException('aborted', 'AbortError');
    }
    this.wfsActive++;
    try {
      const features: any[] = [];
      for (let start = 0; ; start += PAGE) {
        const url =
          `${WFS}?SERVICE=WFS&VERSION=2.0.0&REQUEST=GetFeature&TYPENAMES=BDTOPO_V3:batiment` +
          `&OUTPUTFORMAT=application/json&SRSNAME=urn:ogc:def:crs:EPSG::4326` +
          `&PROPERTYNAME=${PROPERTIES}&COUNT=${PAGE}&STARTINDEX=${start}&SORTBY=cleabs` +
          `&BBOX=${south},${west},${south + DLAT},${west + DLON},urn:ogc:def:crs:EPSG::4326`;
        const res = await fetch(url, { signal });
        if (!res.ok) throw new Error(`WFS ${res.status}`);
        const page = await res.json();
        features.push(...(page.features ?? []));
        if ((page.features?.length ?? 0) < PAGE) break;
      }
      return features;
    } finally {
      this.wfsActive--;
    }
  }

  private async load(t: Tile) {
    t.state = 'loading';
    t.abort = new AbortController();
    this.active++;
    try {
      const west = t.ix * DLON;
      const south = t.iy * DLAT;
      const features = await this.fetchFeatures(t, west, south);
      if (!this.tiles.has(t.key)) return; // dropped while loading
      // A building crossing tiles comes back for each; the tile holding its first vertex owns it.
      const own = features.filter((f) => {
        const g = f.geometry;
        const first = g?.type === 'Polygon' ? g.coordinates[0]?.[0] : g?.coordinates?.[0]?.[0]?.[0];
        if (!first) return false;
        return Math.floor(first[0] / DLON) === t.ix && Math.floor(first[1] / DLAT) === t.iy;
      });
      t.buildings = own.map(toBuilding).filter((b): b is Building => b !== null);
      const geometry = buildMesh(t.buildings, west + DLON / 2, south + DLAT / 2);
      if (geometry) {
        t.primitive = this.scene.primitives.add(
          new Primitive({
            geometryInstances: new GeometryInstance({ geometry }),
            appearance: buildingAppearance(),
            asynchronous: false,
            compressVertices: false,
            allowPicking: false,
          }),
        );
      }
      t.state = 'ready';
    } catch (e) {
      if ((e as Error).name !== 'AbortError') {
        console.warn('tile', t.key, e);
        t.state = 'failed';
        // Retry later: a failed tile goes back to the queue after a pause.
        setTimeout(() => {
          if (this.tiles.get(t.key) === t && t.state === 'failed') {
            t.state = 'queued';
            this.pump();
          }
        }, 5000);
      }
    } finally {
      this.active--;
      this.pump();
    }
  }

  private emit() {
    if (!this.onChange) return;
    let loading = 0;
    let buildings = 0;
    for (const t of this.tiles.values()) {
      if (t.state === 'loading' || t.state === 'queued') loading++;
      buildings += t.buildings.length;
    }
    this.onChange({ tiles: this.tiles.size, loading, buildings });
  }

  /** Buildings whose footprint contains the point, looking in the tile and its neighbours. */
  buildingsAt(lon: number, lat: number): Building[] {
    const cx = Math.floor(lon / DLON);
    const cy = Math.floor(lat / DLAT);
    const found: Building[] = [];
    for (let ix = cx - 1; ix <= cx + 1; ix++) {
      for (let iy = cy - 1; iy <= cy + 1; iy++) {
        const t = this.tiles.get(this.key(ix, iy));
        if (!t) continue;
        for (const b of t.buildings) if (containsPoint(b, lon, lat)) found.push(b);
      }
    }
    return found;
  }

  /** The building at a picked surface point (altitude in metres, same datum as the tiles). */
  buildingAt(lon: number, lat: number, height: number): Building | undefined {
    const hits = this.buildingsAt(lon, lat).filter((b) => height >= b.base - 1 && height <= b.top + 1.5);
    hits.sort((a, b) => b.top - a.top);
    return hits[0];
  }

  /** True when a point at `height` stands inside a building, `radius` metres around it included. */
  blocked(lon: number, lat: number, height: number, radius: number): boolean {
    const mpd = metresPerDegree(lat);
    const dl = radius / mpd.lon;
    const dt = radius / mpd.lat;
    const probes: [number, number][] = [[lon, lat]];
    for (let a = 0; a < 8; a++) {
      const t = (a / 8) * Math.PI * 2;
      probes.push([lon + Math.cos(t) * dl, lat + Math.sin(t) * dt]);
    }
    return probes.some(([x, y]) => this.buildingsAt(x, y).some((b) => height < b.top + 0.5 && height > b.base - 2));
  }
}

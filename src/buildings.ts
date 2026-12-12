import { terrainHeight, terrainReady } from './ign';
import { treesInTile, treesReady, type Tree } from './trees';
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
  ShadowMode,
  Transforms,
  type Scene,
} from 'cesium';

/** Cast and receive shadows (desktop only: too heavy for phones). */
export const SHADOWS = !matchMedia('(pointer: coarse)').matches;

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

const MONUMENT_NATURES = new Set([
  'Monument', 'Eglise', 'Chapelle', 'Château', 'Arc de triomphe', 'Tour, donjon',
  'Arène ou théâtre antique', 'Fort, blockhaus, casemate',
]);

// Wall and roof colours from the land-registry material codes (one digit per material, the
// first one wins). Paris defaults: limestone walls, zinc roofs.
const WALL_COLORS: Record<string, string> = {
  '1': '#dccfb4', // pierre (calcaire lutétien)
  '2': '#c9a982', // meulière
  '3': '#cbc8c1', // béton
  '4': '#a75d43', // brique
  '5': '#c4bfb3', // aggloméré
  '6': '#97764f', // bois
};
const ROOF_COLORS: Record<string, string> = {
  '1': '#a65943', // tuiles
  '2': '#545a63', // ardoises
  '3': '#8e99a2', // zinc
  '4': '#a5a199', // béton
};
const DEFAULT_WALL = '#d6cebe';
const DEFAULT_ROOF = '#8b939a';

function firstCode(code: string | null, table: Record<string, string>): string | undefined {
  for (const d of code ?? '') if (table[d]) return table[d];
  return undefined;
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0) / 4294967295;
}

function jitter(css: string, seed: string, amount: number): Color {
  const c = Color.fromCssColorString(css);
  // ± amount per building, so a street does not read as one block of paint.
  const k = 1 - amount + 2 * amount * hash(seed);
  return new Color(Math.min(c.red * k, 1), Math.min(c.green * k, 1), Math.min(c.blue * k, 1), 1);
}

export function wallColor(p: BuildingProps): Color {
  const css = MONUMENT_NATURES.has(p.nature ?? '') ? '#e0d5bd' : firstCode(p.materiaux_des_murs, WALL_COLORS) ?? DEFAULT_WALL;
  return jitter(css, p.cleabs, 0.06);
}

export function roofColor(p: BuildingProps): Color {
  return jitter(firstCode(p.materiaux_de_la_toiture, ROOF_COLORS) ?? DEFAULT_ROOF, p.cleabs + 'r', 0.08);
}

/**
 * Facade style bits for the shader: 1 windows, 2 shop fronts on the ground floor,
 * 4 Haussmann (balconies on floors 2 and 5, zinc mansard on the top floor), 8 stone courses,
 * 16 tall stained-glass windows (churches, chapels).
 */
function facadeStyle(p: BuildingProps, height: number): number {
  const monument = MONUMENT_NATURES.has(p.nature ?? '');
  const stone = monument || /[12]/.test(p.materiaux_des_murs ?? '');
  const floors = p.nombre_d_etages ?? 0;
  let bits = stone ? 8 : 0;
  if (/Eglise|Chapelle/.test(p.nature ?? '') || p.usage_1 === 'Religieux') return bits | 16;
  if (monument || p.construction_legere || p.usage_1 === 'Annexe' || height < 3.5) return bits;
  bits |= 1;
  const commercial = p.usage_1 === 'Commercial et services' || p.usage_2 === 'Commercial et services';
  if (commercial && floors >= 2) bits |= 2;
  const year = Number(p.date_d_apparition?.slice(0, 4) ?? 9999);
  if (/1/.test(p.materiaux_des_murs ?? '') && floors >= 5 && floors <= 9 && year <= 1914 && p.usage_1 === 'Résidentiel') bits |= 4;
  return bits;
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
in vec4 facade;
in float batchId;
out vec3 v_positionEC;
out vec3 v_normalEC;
out vec3 v_upEC;
out vec4 v_color;
out vec4 v_facade;
void main() {
  vec4 p = czm_computePosition();
  v_positionEC = (czm_modelViewRelativeToEye * p).xyz;
  v_normalEC = czm_normal * normal;
  // Geocentric up is close enough to the local vertical for sky lighting.
  vec3 world = p.xyz + czm_encodedCameraPositionMCHigh + czm_encodedCameraPositionMCLow;
  v_upEC = czm_normal * normalize(world);
  v_color = bcolor;
  v_facade = facade;
  gl_Position = czm_modelViewProjectionRelativeToEye * p;
}`;

// facade = (u in window bays along the wall, or -1; v metres above the ground; floor height;
//           style bits + 32 × number of floors). Roofs have facade = 0.
const FS = /* glsl */ `
in vec3 v_positionEC;
in vec3 v_normalEC;
in vec3 v_upEC;
in vec4 v_color;
in vec4 v_facade;

float rect(vec2 p, vec2 lo, vec2 hi) {
  vec2 w = fwidth(p) * 0.8;
  vec2 a = smoothstep(lo - w, lo + w, p) * (1.0 - smoothstep(hi - w, hi + w, p));
  return a.x * a.y;
}
bool bit(float bits, float b) {
  return mod(floor(bits / b), 2.0) >= 1.0;
}

void main() {
  vec3 n = normalize(v_normalEC);
  vec3 col = v_color.rgb;
  float d = length(v_positionEC);
  float style = v_facade.w;

  if (style > 0.5) {
    float floors = floor(style / 32.0);
    float bits = mod(style, 32.0);
    float u = v_facade.x;
    float v = v_facade.y;
    float fh = max(v_facade.z, 2.4);
    float level = floor(v / fh);
    float fy = fract(v / fh);
    float bx = fract(u);
    // Fine detail fades out with distance, where it would only shimmer.
    float detail = 1.0 - smoothstep(300.0, 900.0, d);

    if (bit(bits, 8.0)) {
      // Stone courses every 50 cm, and a slight weathering towards the street.
      float joint = 1.0 - rect(vec2(0.5, fract(v / 0.5)), vec2(0.0, 0.0), vec2(1.0, 0.06));
      col *= mix(1.0, 0.94 + 0.06 * joint, detail);
    }
    bool haussmann = bit(bits, 4.0);
    bool mansard = haussmann && floors > 1.0 && level >= floors - 1.0;
    if (mansard) col = vec3(0.47, 0.53, 0.59);
    if (haussmann && (abs(level - 2.0) < 0.5 || abs(level - 5.0) < 0.5)) {
      // Wrought-iron balcony along the whole floor.
      float rail = rect(vec2(0.5, fy), vec2(0.0, 0.22), vec2(1.0, 0.31));
      col = mix(col, vec3(0.10, 0.10, 0.11), rail * 0.9 * detail);
    }
    if (bit(bits, 16.0) && u >= 0.0) {
      // Gothic bays: one tall pointed window every other bay, from 3 m up to 75 % of the wall,
      // in deep blue glass with a red mosaic.
      float h = floors * fh;
      float bay = fract(u * 0.5);
      float y = v / h;
      float top = 0.75 - 0.10 * smoothstep(0.0, 0.18, abs(bay - 0.5)); // pointed arch
      float tall = rect(vec2(bay, y), vec2(0.32, 3.0 / h), vec2(0.68, top));
      float mosaic = step(0.5, fract(sin(dot(floor(vec2(u * 12.0, v * 1.5)), vec2(12.9898, 78.233))) * 43758.5453));
      vec3 stained = mix(vec3(0.12, 0.16, 0.34), vec3(0.45, 0.14, 0.16), mosaic * 0.6);
      col = mix(col, stained, tall * detail);
      col = mix(col, col * 0.9, (1.0 - detail) * 0.5);
    }
    if (bit(bits, 1.0) && u >= 0.0 && v > 0.2) {
      float glass;
      vec3 glassCol = mix(vec3(0.13, 0.16, 0.20), vec3(0.45, 0.53, 0.62), smoothstep(0.2, 0.95, fy));
      if (level < 0.5 && bit(bits, 2.0)) {
        glass = rect(vec2(bx, fy), vec2(0.07, 0.04), vec2(0.93, 0.80));
        glassCol = vec3(0.24, 0.21, 0.17) + 0.10 * fy; // lit shop window
      } else if (mansard) {
        glass = rect(vec2(bx, fy), vec2(0.38, 0.30), vec2(0.62, 0.82)); // dormer
      } else {
        glass = rect(vec2(bx, fy), vec2(0.30, 0.24), vec2(0.70, 0.88));
        // Window frame: a thin light surround.
        float frame = rect(vec2(bx, fy), vec2(0.27, 0.21), vec2(0.73, 0.91)) - glass;
        col = mix(col, col * 1.12, frame * detail);
      }
      // Far away, windows average into a slightly darker wall.
      col = mix(col * (1.0 - 0.18 * glass), glassCol, glass * detail);
      col = mix(col, col * 0.86, (1.0 - detail) * 0.8);
    }
  }

  col *= v_color.a; // ambient occlusion baked per vertex (darker at the foot of walls)
  float sun = max(dot(n, czm_lightDirectionEC), 0.0);
  float sky = 0.5 + 0.5 * dot(n, normalize(v_upEC));
  vec3 rgb = col * (0.30 + 0.32 * sky + 0.62 * sun);
  // Atmospheric haze: far blocks fade towards the sky so the skyline reads in depth.
  float haze = clamp((d - 300.0) / 2400.0, 0.0, 0.55);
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

/** Window bays: one every ~3 m, a whole number per wall so windows never straddle a corner. */
const BAY = 3.0;

/** One mesh for a whole tile: walls with facade coordinates, flat roofs in the roof colour. */
function buildMesh(buildings: Building[], trees: Tree[], lon0: number, lat0: number): Geometry | null {
  const enu = Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(lon0, lat0, 0));
  const rot = Matrix4.getMatrix3(enu, new Matrix3());
  const up = Matrix3.multiplyByVector(rot, new Cartesian3(0, 0, 1), new Cartesian3());
  const mpd = metresPerDegree(lat0);

  const pos: number[] = [];
  const nrm: number[] = [];
  const col: number[] = [];
  const fac: number[] = [];
  const idx: number[] = [];
  const tmp = new Cartesian3();
  const tmpN = new Cartesian3();

  const push = (x: number, y: number, z: number, n: Cartesian3, c: Color, ao: number, f: number[]) => {
    Matrix4.multiplyByPoint(enu, Cartesian3.fromElements(x, y, z, tmp), tmp);
    pos.push(tmp.x, tmp.y, tmp.z);
    nrm.push(n.x, n.y, n.z);
    col.push(c.red * 255, c.green * 255, c.blue * 255, ao * 255);
    fac.push(f[0], f[1], f[2], f[3]);
    return pos.length / 3 - 1;
  };
  const NONE = [0, 0, 0, 0];

  for (const b of buildings) {
    const wall = wallColor(b.props);
    const roof = roofColor(b.props);
    const ground = b.base + FOOT_SINK;
    const height = b.top - ground;
    const floors = Math.max(1, Math.min(40, b.props.nombre_d_etages ?? Math.round(height / 3)));
    const floorH = height / floors;
    const style = facadeStyle(b.props, height) + 32 * floors;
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
          const bays = len >= 2.2 ? Math.max(1, Math.round(len / BAY)) : 0;
          const u0 = bays ? 0 : -1;
          const u1 = bays ? bays : -1;
          const v0 = push(a.x, a.y, b.base, n, wall, 0.66, [u0, -FOOT_SINK, floorH, style]);
          const v1 = push(e.x, e.y, b.base, n, wall, 0.66, [u1, -FOOT_SINK, floorH, style]);
          const v2 = push(e.x, e.y, b.top, n, wall, 1.0, [u1, height, floorH, style]);
          const v3 = push(a.x, a.y, b.top, n, wall, 1.0, [u0, height, floorH, style]);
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
        for (const p of flat) push(p.x, p.y, b.top, up, roof, 1.0, NONE);
        for (const t of tris) idx.push(start + t);
      }
    }
  }
  // Trees: a five-sided trunk and a lumpy low-poly crown, on the terrain grid.
  const trunkColor = Color.fromCssColorString('#5a4838');
  const RINGS = 4;
  const SEGS = 7;
  for (const t of trees) {
    const ground = terrainHeight(t.lon, t.lat);
    if (ground === undefined) continue;
    const seed = hash(`${t.lon.toFixed(6)}${t.lat.toFixed(6)}`);
    const h = t.height >= 3 && t.height <= 35 ? t.height : 7 + seed * 6;
    const crownR = Math.min(7, Math.max(1.4, h * 0.3));
    const trunkR = Math.min(0.5, Math.max(0.12, t.girth / (2 * Math.PI) / 100));
    const cx = (t.lon - lon0) * mpd.lon;
    const cy = (t.lat - lat0) * mpd.lat;
    const cz = ground + h - crownR * 1.05;

    const trunkTop = cz - crownR * 0.4;
    for (let k = 0; k < 5; k++) {
      const a0 = (k / 5) * Math.PI * 2;
      const a1 = ((k + 1) / 5) * Math.PI * 2;
      const n = Matrix3.multiplyByVector(rot, new Cartesian3(Math.cos((a0 + a1) / 2), Math.sin((a0 + a1) / 2), 0), new Cartesian3());
      const p0 = push(cx + Math.cos(a0) * trunkR, cy + Math.sin(a0) * trunkR, ground - 0.5, n, trunkColor, 0.7, NONE);
      const p1 = push(cx + Math.cos(a1) * trunkR, cy + Math.sin(a1) * trunkR, ground - 0.5, n, trunkColor, 0.7, NONE);
      const p2 = push(cx + Math.cos(a1) * trunkR, cy + Math.sin(a1) * trunkR, trunkTop, n, trunkColor, 1, NONE);
      const p3 = push(cx + Math.cos(a0) * trunkR, cy + Math.sin(a0) * trunkR, trunkTop, n, trunkColor, 1, NONE);
      idx.push(p0, p1, p2, p0, p2, p3);
    }

    // Leaf green, varied per tree (lime, plane tree, chestnut…).
    const green = new Color(0.27 + 0.1 * seed, 0.38 + 0.12 * hash(`g${seed}`), 0.18 + 0.06 * seed, 1);
    const start = pos.length / 3;
    for (let r = 0; r <= RINGS; r++) {
      const phi = (r / RINGS) * Math.PI;
      for (let sgm = 0; sgm < SEGS; sgm++) {
        const th = (sgm / SEGS) * Math.PI * 2;
        const lump = r === 0 || r === RINGS ? 1 : 0.82 + 0.36 * hash(`${seed}:${r}:${sgm}`);
        const ox = Math.sin(phi) * Math.cos(th) * lump;
        const oy = Math.sin(phi) * Math.sin(th) * lump;
        const oz = Math.cos(phi) * lump;
        const n = Matrix3.multiplyByVector(rot, Cartesian3.normalize(new Cartesian3(ox, oy, oz), new Cartesian3()), new Cartesian3());
        // Underside of the crown in shade.
        push(cx + ox * crownR, cy + oy * crownR, cz + oz * crownR * 1.1, n, green, 0.62 + 0.38 * (1 - r / RINGS), NONE);
      }
    }
    for (let r = 0; r < RINGS; r++) {
      for (let sgm = 0; sgm < SEGS; sgm++) {
        const a = start + r * SEGS + sgm;
        const b2 = start + r * SEGS + ((sgm + 1) % SEGS);
        const c = a + SEGS;
        const d = b2 + SEGS;
        idx.push(a, c, b2, b2, c, d);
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
      facade: new GeometryAttribute({
        componentDatatype: ComponentDatatype.FLOAT,
        componentsPerAttribute: 4,
        values: new Float32Array(fac),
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
      await Promise.all([treesReady, terrainReady]);
      if (!this.tiles.has(t.key)) return;
      const geometry = buildMesh(t.buildings, treesInTile(t.ix, t.iy), west + DLON / 2, south + DLAT / 2);
      if (geometry) {
        t.primitive = this.scene.primitives.add(
          new Primitive({
            geometryInstances: new GeometryInstance({ geometry }),
            appearance: buildingAppearance(),
            asynchronous: false,
            compressVertices: false,
            allowPicking: false,
            shadows: SHADOWS ? ShadowMode.ENABLED : ShadowMode.DISABLED,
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

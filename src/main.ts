import 'cesium/Build/Cesium/Widgets/widgets.css';
import './style.css';
import {
  Cartesian2,
  Cartesian3,
  Cartographic,
  Color,
  DirectionalLight,
  EllipsoidTerrainProvider,
  Matrix4,
  Math as CesiumMath,
  PolylineCollection,
  RequestScheduler,
  Material,
  Transforms,
  Viewer,
} from 'cesium';
import { BuildingLayer, SHADOWS, type Building } from './buildings';
import { createIgnTerrain, geocode, orthoLayer, planLayer, IGN_CREDIT } from './ign';
import { IS_TOUCH, Navigator, type Mode } from './navigator';
import { installTouchControls } from './touch';
import { describe } from './describe';

const PARIS = { lon: 2.3488, lat: 48.8534 };

// Fewer parallel photo-tile requests to the Géoplateforme than Cesium's default 18: it rate-limits.
RequestScheduler.requestsByServer['data.geopf.fr:443'] = 8;

const viewer = new Viewer('scene', {
  baseLayer: orthoLayer(),
  // ?flat: no relief, to tell terrain problems from the rest
  terrainProvider: new URLSearchParams(location.search).has('flat') ? new EllipsoidTerrainProvider() : createIgnTerrain(),
  animation: false,
  timeline: false,
  geocoder: false,
  homeButton: false,
  sceneModePicker: false,
  baseLayerPicker: false,
  navigationHelpButton: false,
  fullscreenButton: false,
  infoBox: false,
  selectionIndicator: false,
  scene3DOnly: true,
});
const scene = viewer.scene;
viewer.creditDisplay.addStaticCredit(IGN_CREDIT);
scene.globe.depthTestAgainstTerrain = true;
// Phones get coarser terrain and imagery, and fewer buildings around them (see focus()).
scene.globe.maximumScreenSpaceError = IS_TOUCH ? 2.5 : 1.5;
scene.globe.tileCacheSize = 400;
scene.screenSpaceCameraController.minimumZoomDistance = 2;
scene.postProcessStages.fxaa.enabled = true;
if (SHADOWS) {
  viewer.shadows = true;
  const sm = scene.shadowMap;
  sm.softShadows = true;
  sm.size = 4096;
  sm.maximumDistance = 900;
  sm.darkness = 0.45;
  sm.normalOffset = true;
  // Cesium's default bias is tuned for models; on long flat walls it gives shadow acne.
  Object.assign((sm as any)._primitiveBias, { depthBias: 0.0006, normalOffsetScale: 1.2, polygonOffsetFactor: 2.0, polygonOffsetUnits: 8.0 });
}

// A fixed afternoon sun from the south-west, whatever the real time is.
{
  const enu = Transforms.eastNorthUpToFixedFrame(Cartesian3.fromDegrees(PARIS.lon, PARIS.lat));
  const az = CesiumMath.toRadians(215);
  const el = CesiumMath.toRadians(38);
  const toSun = new Cartesian3(Math.sin(az) * Math.cos(el), Math.cos(az) * Math.cos(el), Math.sin(el));
  const dirWorld = Matrix4.multiplyByPointAsVector(enu, Cartesian3.negate(toSun, new Cartesian3()), new Cartesian3());
  scene.light = new DirectionalLight({ direction: Cartesian3.normalize(dirWorld, dirWorld), intensity: 2.2 });
}

const layer = new BuildingLayer(scene);
const nav = new Navigator(viewer, layer);
if (IS_TOUCH) {
  document.body.classList.add('touch');
  installTouchControls(nav, scene.canvas);
}

// On a phone the panel starts folded to the title and the mode buttons.
const panel = document.getElementById('panel')!;
if (matchMedia('(max-width: 700px)').matches) panel.classList.add('folded');
document.getElementById('fold')!.addEventListener('click', () => panel.classList.toggle('folded'));

scene.camera.setView({
  destination: Cartesian3.fromDegrees(PARIS.lon - 0.004, PARIS.lat - 0.0075, 420),
  orientation: { heading: CesiumMath.toRadians(20), pitch: CesiumMath.toRadians(-24), roll: 0 },
});

// Stream the buildings around the point the camera looks at (or stands on when low).
function focus(): { lon: number; lat: number; radius: number } {
  const camera = scene.camera;
  const c = camera.positionCartographic;
  let lon = CesiumMath.toDegrees(c.longitude);
  let lat = CesiumMath.toDegrees(c.latitude);
  const ground = scene.globe.getHeight(c) ?? 35;
  const agl = Math.max(c.height - ground, 2);
  const centre = new Cartesian2(scene.canvas.clientWidth / 2, scene.canvas.clientHeight * 0.6);
  const ray = camera.getPickRay(centre);
  const hit = ray && scene.globe.pick(ray, scene);
  if (hit && agl > 60) {
    const h = Cartographic.fromCartesian(hit);
    const d = Cartesian3.distance(hit, camera.positionWC);
    if (d < 6000) {
      // Halfway between the eye and the looked-at point covers both the foreground and the view.
      lon = (lon + CesiumMath.toDegrees(h.longitude)) / 2;
      lat = (lat + CesiumMath.toDegrees(h.latitude)) / 2;
    }
  }
  const radius = IS_TOUCH ? CesiumMath.clamp(450 + agl, 450, 900) : CesiumMath.clamp(650 + agl * 1.3, 650, 1600);
  return { lon, lat, radius };
}
setInterval(() => {
  const f = focus();
  layer.update(f.lon, f.lat, f.radius);
}, 400);

// ---- selection --------------------------------------------------------------------------
const outline = scene.primitives.add(new PolylineCollection());
let selected: Building | undefined;

function highlight(b?: Building) {
  outline.removeAll();
  selected = b;
  if (!b) return;
  const material = Material.fromType('Color', { color: Color.fromCssColorString('#ff6a3d') });
  for (const rings of b.parts) {
    for (const ring of rings) {
      const top = ring.map(([lon, lat]) => Cartesian3.fromDegrees(lon, lat, b.top + 0.15));
      outline.add({ positions: [...top, top[0]], width: 3, material });
      for (const [lon, lat] of ring) {
        outline.add({
          positions: [Cartesian3.fromDegrees(lon, lat, b.base + 2), Cartesian3.fromDegrees(lon, lat, b.top + 0.15)],
          width: 1.5,
          material,
        });
      }
    }
  }
}

const info = document.getElementById('info')!;
function inspect(screen: Cartesian2) {
  let p = scene.pickPositionSupported ? scene.pickPosition(screen) : undefined;
  let b: Building | undefined;
  if (p) {
    // A wall hit lies exactly on the footprint outline: step 40 cm further along the ray, inside.
    const dir = Cartesian3.normalize(Cartesian3.subtract(p, scene.camera.positionWC, new Cartesian3()), new Cartesian3());
    p = Cartesian3.add(p, Cartesian3.multiplyByScalar(dir, 0.4, dir), new Cartesian3());
    const c = Cartographic.fromCartesian(p);
    b = layer.buildingAt(CesiumMath.toDegrees(c.longitude), CesiumMath.toDegrees(c.latitude), c.height);
  }
  highlight(b);
  if (!b) {
    info.hidden = true;
    return;
  }
  info.innerHTML = describe(b);
  info.hidden = false;
  info.querySelector('button.close')?.addEventListener('click', () => {
    highlight();
    info.hidden = true;
  });
}
nav.onInspect = inspect;

// ---- panel ------------------------------------------------------------------------------
const modeButtons = document.querySelectorAll<HTMLButtonElement>('[data-mode]');
modeButtons.forEach((btn) =>
  btn.addEventListener('click', () => {
    nav.setMode(btn.dataset.mode as Mode);
    scene.canvas.focus();
  }),
);
nav.onModeChange = (mode) => {
  modeButtons.forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  document.body.dataset.mode = mode;
};
nav.onModeChange('carte');

document.querySelectorAll<HTMLButtonElement>('[data-layer]').forEach((btn) =>
  btn.addEventListener('click', () => {
    const layers = viewer.imageryLayers;
    layers.removeAll();
    layers.add(btn.dataset.layer === 'plan' ? planLayer() : orthoLayer());
    document.querySelectorAll('[data-layer]').forEach((b) => b.classList.toggle('on', b === btn));
  }),
);

document.querySelectorAll<HTMLButtonElement>('[data-go]').forEach((btn) =>
  btn.addEventListener('click', () => {
    const [lon, lat] = btn.dataset.go!.split(',').map(Number);
    nav.goTo(lon, lat);
    if (matchMedia('(max-width: 700px)').matches) panel.classList.add('folded');
  }),
);

const form = document.getElementById('search') as HTMLFormElement;
const input = form.querySelector('input')!;
const results = document.getElementById('results')!;
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const q = input.value.trim();
  if (!q) return;
  results.innerHTML = '<li class="muted">Recherche…</li>';
  const places = await geocode(q).catch(() => []);
  results.innerHTML = places.length ? '' : '<li class="muted">Aucun résultat</li>';
  for (const p of places) {
    const li = document.createElement('li');
    li.textContent = p.label;
    li.addEventListener('click', () => {
      results.innerHTML = '';
      nav.goTo(p.lon, p.lat);
    });
    results.appendChild(li);
  }
});

const status = document.getElementById('status')!;
layer.onChange = (s) => {
  status.textContent =
    `${s.buildings.toLocaleString('fr-FR')} bâtiments` + (s.loading ? ` · ${s.loading} tuiles en chargement` : '');
};

const coords = document.getElementById('coords')!;
setInterval(() => {
  const c = scene.camera.positionCartographic;
  const lat = CesiumMath.toDegrees(c.latitude);
  const ground = scene.globe.getHeight(c);
  const agl = ground === undefined ? '' : ` · ${Math.round(c.height - ground)} m sol`;
  coords.textContent = `${lat.toFixed(5)}, ${CesiumMath.toDegrees(c.longitude).toFixed(5)}${agl}`;
}, 300);

// Debug handle for the console and the screenshot script.
(window as any).paris3d = {
  viewer,
  layer,
  nav,
  inspect,
  highlight,
  get selected() {
    return selected;
  },
  /** What a click at (x, y) hits: picked point and the footprints under it. */
  probe(x: number, y: number) {
    const p = scene.pickPosition(new Cartesian2(x, y));
    if (!p) return null;
    const c = Cartographic.fromCartesian(p);
    const lon = CesiumMath.toDegrees(c.longitude);
    const lat = CesiumMath.toDegrees(c.latitude);
    return { lon, lat, h: c.height, under: layer.buildingsAt(lon, lat).map((b) => [b.base, b.top]) };
  },
};

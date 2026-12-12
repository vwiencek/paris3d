import {
  Cartesian2,
  Cartesian3,
  Cartographic,
  Math as CesiumMath,
  type Viewer,
} from 'cesium';
import { metresPerDegree, type BuildingLayer } from './buildings';

/**
 * Three ways to move:
 * - carte: Cesium's own mouse controls (drag, wheel, right-drag to tilt);
 * - vol: free flight, keyboard + mouse look, speed grows with altitude;
 * - pied: walking at eye height on the ground, buildings block the way.
 * In vol and pied, a click on the 3D view captures the mouse (Échap releases it).
 */
export type Mode = 'carte' | 'vol' | 'pied';

/** Phones and tablets: no pointer lock, the touch controls of touch.ts drive the camera. */
export const IS_TOUCH = matchMedia('(pointer: coarse)').matches;

const EYE = 1.7;
const WALK = 1.6;
const BODY = 0.35;
const LOOK = 0.0022;

export class Navigator {
  mode: Mode = 'carte';
  private keys = new Set<string>();
  private heading = 0;
  private pitch = 0;
  private lon = 0;
  private lat = 0;
  private height = 0;
  private lastGround = 35;
  private last = performance.now();
  /** Touch joystick: forward and sideways in [-1, 1], vertical for flight buttons. */
  touch = { fwd: 0, side: 0, vert: 0 };
  onModeChange?: (mode: Mode) => void;
  /** Called with the canvas point to inspect: the cursor in carte, the screen centre otherwise. */
  onInspect?: (screen: Cartesian2) => void;

  constructor(private viewer: Viewer, private layer: BuildingLayer) {
    const canvas = viewer.scene.canvas;
    canvas.tabIndex = 0;
    window.addEventListener('keydown', (e) => {
      if ((e.target as HTMLElement)?.tagName === 'INPUT') return;
      this.keys.add(e.code);
      if (this.mode !== 'carte' && e.code.startsWith('Arrow')) e.preventDefault();
      if (e.code === 'Space' && this.mode !== 'carte') e.preventDefault();
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());

    canvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      if (this.mode === 'carte' || IS_TOUCH) return;
      if (document.pointerLockElement === canvas) {
        this.onInspect?.(new Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2));
      } else {
        canvas.requestPointerLock();
      }
    });
    canvas.addEventListener('click', (e) => {
      if (this.mode === 'carte') this.onInspect?.(new Cartesian2(e.offsetX, e.offsetY));
    });
    document.addEventListener('mousemove', (e) => {
      if (document.pointerLockElement !== canvas || this.mode === 'carte') return;
      this.heading = CesiumMath.zeroToTwoPi(this.heading + e.movementX * LOOK);
      this.pitch = CesiumMath.clamp(this.pitch - e.movementY * LOOK, -1.5, 1.5);
    });
    document.addEventListener('pointerlockchange', () => {
      document.body.classList.toggle('locked', document.pointerLockElement === canvas);
    });

    viewer.scene.preUpdate.addEventListener(() => this.tick());
  }

  /** Turn the view by a drag of (dx, dy) CSS pixels (touch look). */
  look(dx: number, dy: number) {
    if (this.mode === 'carte') return;
    this.heading = CesiumMath.zeroToTwoPi(this.heading + dx * LOOK * 1.6);
    this.pitch = CesiumMath.clamp(this.pitch - dy * LOOK * 1.6, -1.5, 1.5);
  }

  get locked() {
    return document.pointerLockElement === this.viewer.scene.canvas;
  }

  setMode(mode: Mode) {
    const camera = this.viewer.scene.camera;
    const ssc = this.viewer.scene.screenSpaceCameraController;
    ssc.enableInputs = mode === 'carte';
    this.viewer.camera.cancelFlight();

    if (mode !== 'carte') {
      const c = camera.positionCartographic;
      this.lon = CesiumMath.toDegrees(c.longitude);
      this.lat = CesiumMath.toDegrees(c.latitude);
      this.height = c.height;
      this.heading = camera.heading;
      this.pitch = camera.pitch;
    }
    if (mode === 'pied') {
      // Land where the screen centre points (or straight below if it points at the sky).
      const target = this.groundAtScreenCentre();
      if (target) {
        this.lon = target.lon;
        this.lat = target.lat;
      }
      this.findFreeSpot();
      if (target) this.face(target.lon, target.lat);
      this.standBack();
      this.height = this.ground() + EYE;
      this.pitch = 0.05;
    }
    if (mode === 'carte' && this.locked) document.exitPointerLock();
    this.mode = mode;
    this.apply();
    this.onModeChange?.(mode);
  }

  /** Teleport, used by the bookmarks and the search box: stands in the street in pied mode. */
  goTo(lon: number, lat: number) {
    if (this.mode === 'pied') {
      // Back off 80 m south and look north at the place.
      this.lon = lon;
      this.lat = lat - 80 / metresPerDegree(lat).lat;
      this.heading = 0;
      this.pitch = 0.12;
      this.findFreeSpot();
      this.face(lon, lat);
      this.standBack();
      this.height = this.ground() + EYE;
      this.apply();
      return;
    }
    if (this.mode === 'vol') this.setMode('carte');
    const back = 650 / metresPerDegree(lat).lat;
    this.viewer.camera.flyTo({
      destination: Cartesian3.fromDegrees(lon, lat - back, 35 + 330),
      orientation: { heading: 0, pitch: CesiumMath.toRadians(-26), roll: 0 },
      duration: 2.2,
    });
  }

  private groundAtScreenCentre(): { lon: number; lat: number } | null {
    const scene = this.viewer.scene;
    const ray = scene.camera.getPickRay(new Cartesian2(scene.canvas.clientWidth / 2, scene.canvas.clientHeight / 2));
    const hit = ray && scene.globe.pick(ray, scene);
    if (!hit) return null;
    const c = Cartographic.fromCartesian(hit);
    const dist = Cartesian3.distance(hit, scene.camera.positionWC);
    if (dist > 5000) return null;
    return { lon: CesiumMath.toDegrees(c.longitude), lat: CesiumMath.toDegrees(c.latitude) };
  }

  /**
   * Pick where to stand near the current point: the most open spot within 120 m (a square, a
   * parvis, a wide street) wins over the nearest gap, with a small penalty for distance.
   */
  private findFreeSpot() {
    const g = this.ground() + EYE;
    const mpd = metresPerDegree(this.lat);
    const levels = [3, 6, 10, 16, 25];
    const openness = (lon: number, lat: number): number => {
      let best = 0;
      for (const r of levels) {
        if (this.layer.blocked(lon, lat, g, r)) break;
        best = r;
      }
      return best;
    };
    let bestScore = -Infinity;
    let best: [number, number] | null = null;
    for (let r = 0; r <= 120; r += 6) {
      const steps = r === 0 ? 1 : 16;
      for (let a = 0; a < steps; a++) {
        const t = (a / steps) * Math.PI * 2;
        const lon = this.lon + (Math.sin(t) * r) / mpd.lon;
        const lat = this.lat + (Math.cos(t) * r) / mpd.lat;
        const open = openness(lon, lat);
        if (!open) continue;
        const score = open * 2 - r * 0.25;
        if (score > bestScore) {
          bestScore = score;
          best = [lon, lat];
        }
      }
    }
    if (best) [this.lon, this.lat] = best;
  }

  /** Turn towards a point, unless we already stand on it. */
  private face(lon: number, lat: number) {
    const mpd = metresPerDegree(this.lat);
    const de = (lon - this.lon) * mpd.lon;
    const dn = (lat - this.lat) * mpd.lat;
    if (Math.hypot(de, dn) > 1) this.heading = CesiumMath.zeroToTwoPi(Math.atan2(de, dn));
  }

  /**
   * Walk backwards (away from where we look) while the street is free, up to 45 m, so that the
   * building in front fills the view instead of a wall at arm's length.
   */
  private standBack() {
    const g = this.ground() + EYE;
    const mpd = metresPerDegree(this.lat);
    const be = -Math.sin(this.heading);
    const bn = -Math.cos(this.heading);
    for (let d = 1; d <= 45; d++) {
      const lon = this.lon + be / mpd.lon;
      const lat = this.lat + bn / mpd.lat;
      if (this.layer.blocked(lon, lat, g, BODY)) break;
      this.lon = lon;
      this.lat = lat;
    }
  }

  private ground(lon = this.lon, lat = this.lat): number {
    const h = this.viewer.scene.globe.getHeight(Cartographic.fromDegrees(lon, lat));
    if (h !== undefined) this.lastGround = h;
    return h ?? this.lastGround;
  }

  private apply() {
    this.viewer.scene.camera.setView({
      destination: Cartesian3.fromDegrees(this.lon, this.lat, this.height),
      orientation: { heading: this.heading, pitch: this.pitch, roll: 0 },
    });
  }

  private tick() {
    const now = performance.now();
    const dt = Math.min((now - this.last) / 1000, 0.1);
    this.last = now;
    if (this.mode === 'carte') return;

    const k = this.keys;
    const turn = 1.6 * dt;
    if (k.has('ArrowLeft')) this.heading = CesiumMath.zeroToTwoPi(this.heading - turn);
    if (k.has('ArrowRight')) this.heading = CesiumMath.zeroToTwoPi(this.heading + turn);

    let fwd = 0;
    let side = 0;
    let vert = 0;
    if (k.has('KeyW') || k.has('ArrowUp')) fwd += 1; // Z on AZERTY
    if (k.has('KeyS') || k.has('ArrowDown')) fwd -= 1;
    if (k.has('KeyD')) side += 1;
    if (k.has('KeyA')) side -= 1; // Q on AZERTY
    if (k.has('Space')) vert += 1;
    if (k.has('KeyC') || k.has('ControlLeft')) vert -= 1;
    fwd = CesiumMath.clamp(fwd + this.touch.fwd, -1, 1);
    side = CesiumMath.clamp(side + this.touch.side, -1, 1);
    vert = CesiumMath.clamp(vert + this.touch.vert, -1, 1);
    // Pushing the stick to the rim runs, like Shift on a keyboard.
    const fast = k.has('ShiftLeft') || k.has('ShiftRight') || Math.hypot(this.touch.fwd, this.touch.side) > 0.95;

    const ground = this.ground();
    let speed: number;
    if (this.mode === 'pied') speed = WALK * (fast ? 4 : 1);
    else speed = CesiumMath.clamp((this.height - ground) * 0.7, 6, 700) * (fast ? 4 : 1);

    const sh = Math.sin(this.heading);
    const ch = Math.cos(this.heading);
    // East/north/up displacement in metres.
    let de = (sh * fwd + ch * side) * speed * dt;
    let dn = (ch * fwd - sh * side) * speed * dt;
    let du = vert * speed * dt;
    if (this.mode === 'vol') {
      const cp = Math.cos(this.pitch);
      de = (sh * cp * fwd + ch * side) * speed * dt;
      dn = (ch * cp * fwd - sh * side) * speed * dt;
      du = (Math.sin(this.pitch) * fwd + vert) * speed * dt;
    }

    if (de || dn || du) {
      const mpd = metresPerDegree(this.lat);
      const nlon = this.lon + de / mpd.lon;
      const nlat = this.lat + dn / mpd.lat;
      let nh = this.height + du;
      // Slide along walls: try the full move, then each axis alone.
      const free = (lon: number, lat: number, h: number) => !this.layer.blocked(lon, lat, h, BODY);
      if (this.mode === 'pied') nh = this.ground(nlon, nlat) + EYE;
      if (free(nlon, nlat, nh)) {
        this.lon = nlon;
        this.lat = nlat;
      } else if (free(nlon, this.lat, nh)) {
        this.lon = nlon;
      } else if (free(this.lon, nlat, nh)) {
        this.lat = nlat;
      } else if (this.mode === 'vol' && free(this.lon, this.lat, nh)) {
        // blocked sideways but free to climb or descend
      } else {
        nh = this.height;
      }
      this.height = nh;
    }

    if (this.mode === 'pied') this.height = this.ground() + EYE;
    else this.height = Math.max(this.height, this.ground() + EYE);
    this.apply();
  }
}

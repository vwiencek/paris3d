import { Cartesian2 } from 'cesium';
import type { Navigator } from './navigator';

/**
 * Touch controls for Vol libre and À pied (phones, tablets):
 * - a joystick bottom-left moves (push to the rim to run);
 * - a drag anywhere else turns the view;
 * - a tap opens the card of the building under the finger;
 * - in flight, two buttons bottom-right climb and descend.
 * In Carte mode Cesium's own touch gestures apply (drag, pinch, two-finger tilt).
 */
export function installTouchControls(nav: Navigator, canvas: HTMLCanvasElement) {
  const stick = document.getElementById('stick')!;
  const knob = stick.querySelector<HTMLElement>('.knob')!;
  const RADIUS = 52;

  let stickId: number | null = null;
  let origin = { x: 0, y: 0 };
  const setKnob = (x: number, y: number) => {
    knob.style.transform = `translate(${x}px, ${y}px)`;
  };
  stick.addEventListener('pointerdown', (e) => {
    stickId = e.pointerId;
    stick.setPointerCapture(e.pointerId);
    const r = stick.getBoundingClientRect();
    origin = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    move(e);
  });
  const move = (e: PointerEvent) => {
    if (e.pointerId !== stickId) return;
    let dx = e.clientX - origin.x;
    let dy = e.clientY - origin.y;
    const d = Math.hypot(dx, dy);
    if (d > RADIUS) {
      dx = (dx / d) * RADIUS;
      dy = (dy / d) * RADIUS;
    }
    setKnob(dx, dy);
    nav.touch.side = dx / RADIUS;
    nav.touch.fwd = -dy / RADIUS;
  };
  stick.addEventListener('pointermove', move);
  const release = (e: PointerEvent) => {
    if (e.pointerId !== stickId) return;
    stickId = null;
    setKnob(0, 0);
    nav.touch.fwd = 0;
    nav.touch.side = 0;
  };
  stick.addEventListener('pointerup', release);
  stick.addEventListener('pointercancel', release);

  // Look and tap on the 3D view itself; Cesium handles the canvas only in Carte mode.
  const drags = new Map<number, { x: number; y: number; sx: number; sy: number; t: number }>();
  canvas.addEventListener('pointerdown', (e) => {
    if (nav.mode === 'carte' || e.pointerType === 'mouse') return;
    drags.set(e.pointerId, { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, t: performance.now() });
  });
  canvas.addEventListener('pointermove', (e) => {
    const d = drags.get(e.pointerId);
    if (!d) return;
    nav.look(e.clientX - d.x, e.clientY - d.y);
    d.x = e.clientX;
    d.y = e.clientY;
  });
  const end = (e: PointerEvent) => {
    const d = drags.get(e.pointerId);
    if (!d) return;
    drags.delete(e.pointerId);
    const moved = Math.hypot(e.clientX - d.sx, e.clientY - d.sy);
    if (e.type === 'pointerup' && moved < 10 && performance.now() - d.t < 350) {
      const r = canvas.getBoundingClientRect();
      nav.onInspect?.(new Cartesian2(e.clientX - r.left, e.clientY - r.top));
    }
  };
  canvas.addEventListener('pointerup', end);
  canvas.addEventListener('pointercancel', end);

  const hold = (id: string, value: number) => {
    const btn = document.getElementById(id)!;
    btn.addEventListener('pointerdown', (e) => {
      btn.setPointerCapture(e.pointerId);
      nav.touch.vert = value;
    });
    const stop = () => {
      nav.touch.vert = 0;
    };
    btn.addEventListener('pointerup', stop);
    btn.addEventListener('pointercancel', stop);
  };
  hold('up', 1);
  hold('down', -1);
}

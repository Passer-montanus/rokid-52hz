import { el } from './controls.mjs';
import { MIN_TRAVEL } from '/lens/model.js';

// Measure displacement between turns, never the sum of little jitters. A
// completed leg emits just one direction, even when the pointer leaves the rail.
export function makeRail(stroke) {
  const row = el('div', undefined, 'rail-row');
  const rail = el('div');
  rail.id = 'rail';
  rail.setAttribute('role', 'group');
  rail.setAttribute(
    'aria-label',
    'Mac 行程模拟，按住横向来回滑动，每次至少半条轨。也可交替使用上下方向键',
  );
  rail.append(el('span', '‹'), el('span', '按住，快速来回滑'), el('span', '›'), el('i'));
  row.append(el('span', 'Mac 行程模拟', 'metadata'), rail);
  let drag;
  function reset() {
    const old = drag;
    drag = undefined;
    if (old && rail.hasPointerCapture(old.id)) rail.releasePointerCapture(old.id);
    rail.removeAttribute('data-drag');
    rail.style.removeProperty('--x');
  }
  function point(e) {
    const { left, width } = rail.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - left) / width));
    rail.style.setProperty('--x', x * 100 + '%');
    return x;
  }
  function step(e) {
    if (!drag || drag.id !== e.pointerId) return;
    const x = point(e),
      delta = x - drag.start,
      sign = Math.sign(delta);
    if (sign === drag.direction) {
      drag.start = x;
    } else if (Math.abs(delta) >= MIN_TRAVEL) {
      drag.direction = sign;
      drag.start = x;
      stroke(sign > 0 ? 'ArrowUp' : 'ArrowDown', Math.abs(delta));
    }
  }
  rail.onpointerdown = (e) => {
    if (drag || !e.isPrimary || e.button !== 0) return;
    e.preventDefault();
    rail.setPointerCapture(e.pointerId);
    rail.dataset.drag = 'yes';
    drag = { id: e.pointerId, start: point(e), direction: 0 };
  };
  rail.onpointermove = (e) => {
    if (!drag) return;
    for (const sample of e.getCoalescedEvents?.() || []) step(sample);
    step(e);
  };
  rail.onpointerup = (e) => {
    if (e.pointerId !== drag?.id) return;
    step(e);
    reset();
  };
  rail.onpointercancel = rail.onlostpointercapture = (e) => {
    if (e.pointerId === drag?.id) reset();
  };
  return { row, reset };
}

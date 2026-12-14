import {
  CALL_FLASH_MS,
  drawCallBadge,
  drawCourier,
  drawLetterResponse,
  DECLINE_MS,
  GESTURE_MS,
} from '../../agent/pages/meet/courier.js';
import { el, size } from './controls.mjs';

// The passive call has no audio path. It settles once and stays completely
// idle until an explicit resize, opening or dismissal.
export function callBadge(parent, settled) {
  const canvas = el('canvas');
  canvas.width = 480;
  canvas.setAttribute('aria-hidden', 'true');
  parent.prepend(canvas);
  const ctx = canvas.getContext('2d');
  const start = performance.now();
  const still = settled || matchMedia('(prefers-reduced-motion: reduce)').matches;
  let timer,
    closed = false;
  function paint() {
    if (closed) return;
    clearTimeout(timer);
    const h = size(),
      t = performance.now() - start;
    if (canvas.height !== h) canvas.height = h;
    ctx.clearRect(0, 0, 480, h);
    drawCallBadge(ctx, 480, h, t, still);
    if (!still && t < CALL_FLASH_MS)
      timer = setTimeout(paint, Math.min(60, Math.ceil(CALL_FLASH_MS - t)));
  }
  paint();
  return {
    resize: paint,
    close() {
      closed = true;
      clearTimeout(timer);
      canvas.remove();
    },
  };
}

// All motion is driven by the same elapsed-time functions as the Ink lens.
// The first frame is rendered synchronously. No timer owns a later view.
export function illustration(parent, kind, { origin = 0, done } = {}) {
  const canvas = el('canvas');
  canvas.width = 480;
  canvas.setAttribute('aria-hidden', 'true');
  parent.prepend(canvas);
  const ctx = canvas.getContext('2d');
  const start = performance.now();
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const duration =
    kind === 'decline' ? DECLINE_MS : ['pat', 'stroke'].includes(kind) ? GESTURE_MS : 0;
  let timer,
    closed = false;
  function close() {
    closed = true;
    clearTimeout(timer);
    canvas.remove();
  }
  function paint() {
    if (closed) return;
    const h = size(),
      t = performance.now() - start;
    if (canvas.height !== h) canvas.height = h;
    ctx.clearRect(0, 0, 480, h);
    if (duration && t >= duration) {
      close();
      done?.();
      return;
    }
    if (duration) drawLetterResponse(ctx, 480, h, kind, reduce ? duration * 0.35 : t, origin);
    else drawCourier(ctx, 480, h, kind, reduce ? 0 : t);
    // Keep size changes responsive even when motion is reduced.
    timer = setTimeout(paint, Math.min(reduce ? 200 : 50, duration ? duration - t : Infinity));
  }
  paint();
  return { close, elapsed: () => (reduce ? 0 : performance.now() - start) };
}

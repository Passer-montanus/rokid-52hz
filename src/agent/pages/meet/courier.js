import { heartAt, tint, whale, icon } from './pixel.js';

// The same little whale delivers a sealed letter or wears a headset. The only
// animation input is elapsed time, never audio, transport state or a sensor.
// Paint the top of a 480×352 lens or the left of a 480×168 lens. The host owns
// the clear, labels, controls and flush, so this can be reused on the Mac.
const { sin, cos, PI } = Math;
const lights = [
  [181, 58, 1, 1.5],
  [143, 82, 6, 1.5],
  [290, 49, 2, 1.45],
  [362, 67, 3, 1.4],
  [127, 154, 1, 1.2],
  [324, 166, 3, 1.2],
  [108, 98, 0, 1],
  [72, 70, 6, 1],
  [375, 151, 3, 1],
  [206, 29, 6, 1.2],
  [330, 89, 1, 1],
  [155, 46, 1, 1],
  [270, 35, 5, 1],
];
const shades = Array.from({ length: 33 }, (_, i) => tint(i / 32));
function fill(ctx, x, y, w, h, a = 1) {
  ctx.fillStyle = a < 0 ? '#000000' : shades[Math.min(32, Math.round(a * 32))];
  ctx.fillRect(Math.round(x), Math.round(y), w, h);
}
function currents(ctx, t) {
  for (const [x, y, i, u] of lights) {
    const alpha = 0.6 + 0.35 * sin(i * 4.2 + t * 0.0019 + x),
      top = y + 2 * sin(t * 0.002 + i);
    if ((x + y) % 3 === 0 || u > 1.4) {
      fill(ctx, x - 3 * u, top, 7 * u, u, alpha * 0.81);
      fill(ctx, x, top - 3 * u, u, 7 * u, alpha * 0.81);
      fill(ctx, x - u, top - u, 3 * u, 3 * u, alpha * 0.61);
    } else fill(ctx, x, top, 2.4, 2.4, alpha * 0.76);
  }
}
function water(ctx, t, mini) {
  const q = t * 0.001,
    rows = mini ? 5 : 8;
  // Flat runs and a small palette keep the number of native canvas commands
  // low. The foreground rim remains continuous even between dim reflections.
  for (let j = 0; j < rows; j++) {
    for (let i = -40; i <= 40; i++) {
      const x = i * 5,
        falloff = 1 - Math.abs(x) / 209;
      const ripple =
        cos(i * 0.92 + j * 25.9 - q * 1.35) * 0.48 + sin(i * 0.337 - q * 2.36 + j * 2) * 0.52;
      if (j && ripple < -0.33 + (0.68 * j) / rows) continue;
      const a = 0.92 * falloff * (0.08 + 0.7 * Math.max(0, ripple)) * (1 - j / (rows + 1));
      if (a < 0.031 && j) continue;
      const wave = sin(x * 0.039 - q * 1.8 + j + 1.2) * 2.6 + sin(x * 0.106 + q + j * 0.4) * 1.3;
      fill(
        ctx,
        x + 240,
        181 + (j * 27) / rows + wave,
        5,
        j ? 1.6 : 2,
        Math.max(a, j ? 0 : 0.1 * falloff),
      );
    }
  }
}
function soundwaves(ctx, t) {
  const beat = t * 0.002;
  for (let j = 0; j < 17; j++) {
    const u = j / 16,
      dx = 111 + j * 5.25;
    const p = 0.5 + 0.5 * cos(beat * 4.45 - j * 0.88),
      l = 0.5 + 0.5 * sin(beat * 2.2 - j * 0.4),
      k = 0.5 + 0.5 * cos(beat * 3.31 - j * 0.675);
    const body = 6 + (30 * p + 11 * l + 15 * k) * Math.pow(sin(PI * (0.12 + 0.87 * u)), 1.6);
    const half = Math.round((3 + body) * 0.5);
    const a = (1 - Math.pow(u, 2.1)) * (0.54 + p * 0.42) + 0.08;
    for (const dir of [-1, 1]) fill(ctx, 240 + dx * dir - 1.5, 108 - half, 3.2, half * 2, a);
  }
}
function envelope(ctx, u, tuck) {
  // Tuck the sealed letter against the whale's back on the downward turn.
  // The flukes should be the last pixels that cross the surface.
  if (tuck >= 1) return;
  ctx.save();
  ctx.translate(-9 + tuck * 22, -36 + 2 * sin(u * 1.6) + tuck * 43);
  if (tuck > 0) {
    ctx.globalAlpha = 1 - tuck;
    ctx.scale(1 - 0.62 * tuck, 1 - 0.62 * tuck);
  }
  ctx.rotate(-0.08 + 0.045 * sin(u));
  fill(ctx, -48, -28, 96, 56);
  fill(ctx, -44, -24, 88, 48, -1);
  for (let i = 0; i < 12; i++) {
    for (const dir of [-1, 1]) {
      fill(ctx, dir * (43 - i * 3.7) - 2, -24 + i * 2.5, 4.5, 4.5, 0.93);
      if (i < 10) fill(ctx, dir * (42 - i * 3.7) - 2, 21 - 2.6 * i, 4, 3, 0.54);
    }
  }
  fill(ctx, -14, -3, 28, 20, -1);
  heartAt(ctx, 0, 6, 2.75);
  ctx.restore();
}
function postal(ctx, t, gesture, alpha = 1, tuck = 0) {
  const u = t * 0.002,
    pat = gesture === 'pat',
    stroke = gesture === 'stroke';
  const hand = pat ? Math.pow(Math.max(0, cos(u * 2.6)), 15) : sin(u * 1.65);
  ctx.save();
  ctx.translate(pat ? 0 : (stroke ? 10 : 3) * hand, 4 * sin(u * 1.55) + (pat ? hand * 7 : 0));
  envelope(ctx, u, tuck);
  whale(ctx, 13, 19 + sin(u) * 2, 3.7, t, { joy: 0.74, angle: -0.08 + 0.02 * sin(u * 1.2), alpha });
  if (pat) {
    for (const sign of [-1, 1]) fill(ctx, 86 + 4 * sign, 3 - 13 * hand, 3, 8, 0.2 + hand * 0.8);
  } else if (stroke) {
    for (let j = 0; j < 16; j++) {
      const d = j / 16;
      fill(ctx, -119 + 59 * d, 21 - 6 * sin(d * 3.1 + u), 3, 2, d * d * 0.7);
    }
  }
  ctx.restore();
}
function background(ctx, mini) {
  if (mini) {
    ctx.translate(-21, 5);
    ctx.scale(0.596, 0.665);
  }
}
export function drawCourier(ctx, w, h, kind, t, gesture = 'none') {
  const mini = h < 215,
    voice = kind === 'voice';
  t = Number.isFinite(t) ? Math.max(0, t) : 0;
  ctx.save();
  if (w !== 480) ctx.scale(w / 480, 1);
  ctx.save();
  background(ctx, mini);
  currents(ctx, t);
  if (voice) soundwaves(ctx, t);
  ctx.restore();
  ctx.save();
  if (voice) {
    const y = (mini ? 78 : 108) + 2 * sin(t * 0.0016);
    whale(ctx, mini ? 122 : 240, y, mini ? 3 : 5, t, { joy: 0.7, headset: true });
  } else {
    if (mini) {
      ctx.translate(122, 74 + 1.7 * sin(t * 0.0015));
      ctx.scale(0.71, 0.71);
    } else ctx.translate(240, 111 + 2 * sin(t * 0.0016));
    postal(ctx, t, gesture);
  }
  ctx.restore();
  background(ctx, mini);
  water(ctx, t, mini);
  ctx.restore();
}

// Shared, one-shot response cues. No scheduling or content lives in the art.
export const DECLINE_MS = 1080;
export const GESTURE_MS = 1240;
const smooth = (x) => {
  x = Math.max(0, Math.min(1, x));
  return x * x * (3 - 2 * x);
};
function dive(ctx, mini, t, origin) {
  const time = origin + t;
  const u = t / DECLINE_MS,
    jump = sin(PI * Math.min(1, u / 0.67));
  const down = Math.pow(Math.max(0, Math.min(1, (u - 0.23) / 0.51)), 2);
  const vanish = 1 - smooth((t - 630) / 157);
  const roll = -0.29 * jump + 1.68 * smooth((u - 0.25) / 0.47);
  const surface = mini ? 125 : 181;
  const x = mini ? 122 : 240;
  const y = mini ? 74 + 1.7 * sin(time * 0.0015) : 111 + 2 * sin(time * 0.0016);
  ctx.save();
  ctx.globalAlpha = 1 - smooth(t / 460);
  background(ctx, mini);
  currents(ctx, time);
  ctx.restore();
  if (vanish > 0) {
    ctx.save();
    if (typeof ctx.clip === 'function') {
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(480, 0);
      ctx.lineTo(480, surface + 1);
      ctx.lineTo(0, surface + 1);
      ctx.closePath();
      ctx.clip();
    }
    const scale = mini ? 0.71 : 1;
    ctx.translate(
      x + scale * (13 + 69 * (1 - (1 - u) ** 2)),
      y + scale * (19 - 28 * jump + 122 * down),
    );
    ctx.rotate(roll);
    const shrink = scale * (1 - 0.26 * down);
    ctx.scale(shrink, shrink);
    ctx.translate(-13, -19);
    ctx.globalAlpha = vanish;
    postal(ctx, time, 'none', vanish, smooth((t - 345) / 265));
    ctx.restore();
  }
  ctx.save();
  background(ctx, mini);
  ctx.globalAlpha = 1 - smooth((t - 615) / 465);
  water(ctx, time, mini);
  ctx.restore();
  // The seal goes below the rim. Only two widening ripples remain.
  ctx.save();
  ctx.translate(x + (mini ? 44 : 67), surface);
  if (mini) ctx.scale(0.67, 0.68);
  for (let j = 0; j < 19; j++) {
    const f = 0.5 + 0.5 * sin(j * 19.37),
      q = (t - 451 - (j % 3) * 26) / (341 + 172 * f);
    if (q <= 0 || q >= 1) continue;
    const dx = (j % 2 === 0 ? 1 : -1) * (9 + (39 + 53 * f) * q);
    const rise = (15 + 48 * (1 - f) + (j % 5) * 3) * 4 * q * (1 - q);
    const size = j % 4 === 0 ? 4 : 2.5;
    fill(ctx, dx, -rise, size, size, (1 - q) * 0.8);
  }
  for (let j = 0; j < 2; j++) {
    const q = (t - 451 - 105 * j) / (574 - 54 * j);
    if (q <= 0 || q >= 1) continue;
    const r = 19 + 96 * Math.sqrt(q);
    for (let i = -16; i < 16; i++) {
      const u = i / 16;
      const level = 5 * j + 5 * Math.sqrt(1 - u * u);
      fill(ctx, r * u, level, r / 16 + 1, 2, (1 - q) * 0.78);
      if (Math.abs(i) > 8) fill(ctx, r * u, -level, r / 16 + 1, 1, (1 - q) * 0.49);
    }
  }
  ctx.restore();
}
function touch(ctx, mini, t, action) {
  const u = t / GESTURE_MS,
    stroke = action === 'stroke';
  const ease = (x) => 1 - (1 - Math.max(0, Math.min(1, x))) ** 3;
  const pulse = (start, duration) => {
    const z = (u - start) / duration;
    return z <= 0 || z >= 1 ? 0 : Math.pow(sin(PI * z), 1.65);
  };
  const enter = ease(u / 0.32),
    alpha = 1 - smooth((u - 0.84) / 0.16);
  // A quick double nudge with a delayed response, or one continuous brush
  // along the other whale's back. Neither animation is tied to polling.
  const knock = stroke ? 0 : pulse(0.205, 0.224) + pulse(0.508, 0.234);
  const bounce = stroke ? 0 : pulse(0.28, 0.214) + pulse(0.59, 0.232);
  const slide = stroke ? pulse(0.16, 0.69) : 0;
  const sweep = stroke ? sin((u - 0.16) * PI * 3.5) * slide : 0;
  const ax = 13 - 63 * enter + 53 * knock + 72 * slide + 18 * sweep;
  const ay = 2 - 18 * enter - 2 * knock - 23 * slide - 4 * sweep + 2.8 * sin(u * 3.14);
  const bx = 119 - 56 * enter + 12 * bounce + 5 * sweep;
  const by = 28 - 29 * enter + 8 * bounce + 3 * sin(u * 3.7 + 0.9);
  ctx.save();
  ctx.translate(240, mini ? 40 : 88);
  if (mini) ctx.scale(0.46, 0.46);
  whale(ctx, bx, by, 2.45, t + 449, {
    joy: 0.76,
    alpha: alpha * enter,
    flip: true,
    angle: 0.03 + 0.13 * bounce + 0.053 * sweep,
  });
  whale(ctx, ax, ay, 3.62 - 0.96 * enter, t, {
    joy: 0.72,
    alpha,
    angle: -0.07 + 0.26 * knock + 0.063 * sweep,
  });
  ctx.globalAlpha = alpha;
  if (stroke) {
    for (let j = 0; j < 12; j++) {
      const q = (u - 0.23 - 0.014 * j) / 0.6;
      if (q > 0 && q < 1)
        fill(
          ctx,
          45 + 42 * sin(PI * 2.88 * q),
          -24 - 16 * sin(PI * q) + 4 * cos(PI * 2.5 * q),
          3,
          2,
          0.82 * sin(PI * q) * (1 - j / 13),
        );
    }
  }
  for (const start of stroke ? [0.43, 0.717] : [0.315, 0.623]) {
    const q = (u - start) / 0.228;
    if (q <= 0 || q >= 1) continue;
    const sign = start > 0.55 ? 1 : -1;
    ctx.globalAlpha = alpha * (1 - q * q);
    heartAt(ctx, 31 + sign * (9 + 14 * q), -30 - 32 * q, 1.75 + 1.2 * sin(PI * q));
    if (!stroke)
      for (let i = 0; i < 3; i++) {
        const a = 0.5 + i * 0.93;
        fill(ctx, 18 + cos(a) * (10 + 18 * q), -13 - sin(a) * (13 + 22 * q), 3, 5, 1 - q);
      }
  }
  ctx.restore();
}
export function drawLetterResponse(ctx, w, h, action, t, origin = 0) {
  if (!Number.isFinite(t) || t < 0) return;
  if (
    action === 'decline' ? t >= DECLINE_MS : !['pat', 'stroke'].includes(action) || t >= GESTURE_MS
  )
    return;
  ctx.save();
  if (w !== 480) ctx.scale(w / 480, 1);
  if (action === 'decline') dive(ctx, h < 215, t, origin);
  else touch(ctx, h < 215, t, action);
  ctx.restore();
}

// Only this small decorative mark exists before the recipient opens a call.
// A refresh must keep the original arrival time. No audio level is consulted.
export const CALL_FLASH_MS = 4000;
export function callBadgeHit(w, x, y) {
  const localX = (x * 480) / w;
  return (
    Number.isFinite(localX) &&
    Number.isFinite(y) &&
    localX >= 350 &&
    localX <= 470 &&
    y >= 10 &&
    y <= 74
  );
}
export function drawCallBadge(ctx, w, h, t, settled = false) {
  const age =
    settled || !Number.isFinite(t) ? CALL_FLASH_MS : Math.max(0, Math.min(CALL_FLASH_MS, t));
  const motion = 1 - smooth((age - 1720) / (CALL_FLASH_MS - 1720));
  const u = age * 0.004,
    beat = 0.5 + 0.5 * cos(u) * motion;
  ctx.save();
  if (w !== 480) ctx.scale(w / 480, 1);
  ctx.translate(410, 42 + sin(u) * 1.2 * motion);
  ctx.scale(1.04, 1.04);
  for (let j = 0; j < 6; j++) {
    const a = 0.5 + 0.5 * sin(u * 1.5 + j * 1.37) * motion;
    const n = 1 + Math.round(2 + (5 + 9 * a) * (1 - Math.abs(j - 2.5) / 3.5));
    for (const side of [-1, 1])
      fill(ctx, side * (27 + 4.3 * j) - 1, -n / 2, 2.15, n, (0.4 + 0.56 * a) * (0.99 - j * 0.054));
  }
  ctx.save();
  ctx.scale(2.4, 2.4);
  icon(ctx, 'headphones', 0, -1, 1, 0.9 + beat * 0.1);
  ctx.restore();
  heartAt(ctx, 0, 3, 1.55 + 0.22 * beat);
  ctx.restore();
}

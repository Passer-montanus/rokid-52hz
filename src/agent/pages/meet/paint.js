import { whale, heartAt, icon, tint, bitmap, print, heart, pixels, GREEN } from './pixel.js';
import { viewport, mapBox } from './geometry.js';
import {
  chargeRule,
  tideFraction,
  LEAP_LINE,
  HINT_DELAY,
  HINT_DURATION,
  LEAP,
  SWIPE_GAP,
  SWIPE_DECAY,
  MAX_FRAME_AGE_MS,
  FRESH_MS,
  DAY_MS,
  impactTiming,
  impactIntensity,
} from './model.js';

const PI = Math.PI;
const clamp = (n, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, n));
const ease = (t) => 1 - (1 - clamp(t)) ** 3;
export function ring(ctx, x, y, rx, ry, alpha = 0.56, width = 2) {
  ctx.beginPath();
  ctx.strokeStyle = tint(alpha);
  ctx.lineWidth = width;
  ctx.ellipse(x, y, rx, ry, 0, 0, 2 * PI);
  ctx.stroke();
}
function spray(ctx, x, y, age, scale) {
  if (age <= 0 || age >= 1) return;
  for (let i = 0; i < 28; i++) {
    const speed = 0.38 + ((i * 13) % 21) * 0.04;
    const vx = (i % 2 ? 1 : -1) * (21 + ((i * 37) % 95));
    const dx = vx * age;
    const dy = -age * (1 - age) * speed * 235;
    const size = Math.ceil(((i % 3) + 2) * scale);
    ctx.fillStyle = tint((1 - age) * (0.75 + 0.25 * Math.cos(i)));
    ctx.fillRect(Math.round(x + dx * scale), Math.round(y + dy * scale), size, size);
  }
}
export const fade = (t, from, to) => smooth((t - from) / (to - from));
export function openingPose(t, mini) {
  const u = mini ? 3 : 5,
    end = mini ? 86 : 238,
    water = mini ? 106 : 192;
  const start = mini ? 61 : 137,
    landing = mini ? 73 : 215;
  const dive = clamp(t / 990),
    surface = fade(t, 1020, 1800);
  const rise = fade(t, 1540, 2380);
  const drift = fade(t, 1270, 4900);
  const swimTime = Math.max(0, t - 1050);
  // A single forward trajectory across the title / story cut. No mirrored sprite or reset at 2 s.
  const x = t < 990 ? start + (landing - start) * dive : landing + (end - landing) * drift;
  const y =
    t < 990
      ? water + u * 13 * (3.58 * dive * dive - 1.4 * dive - 0.89)
      : water +
        u * (16.77 - 27.37 * surface) -
        (mini ? 0 : 33) * rise -
        (mini ? 2 : 4) * surface * Math.sin(swimTime / 425);
  const angle =
    t < 990
      ? -0.4 + 1.16 * dive
      : t >= 1750
        ? 0
        : 0.76 - 0.98 * fade(t, 990, 1180) + 0.22 * fade(t, 1180, 1750);
  const storyOut = 1 - fade(t, 4820, 5000);
  return {
    x,
    y,
    u,
    water,
    landing,
    angle,
    swimTime,
    visible: t < 990 || t >= 1050,
    title: 1 - fade(t, 1660, 1970),
    waterAlpha: 1 - fade(t, 1630, 2140),
    first: fade(t, 2000, 2520) * storyOut,
    second: fade(t, 3200, 3720) * storyOut,
    storyOut,
  };
}
export function openingScene(p, snapshot, age) {
  const ctx = p.ctx,
    t = age + (snapshot.phase === 'story' ? 2000 : 0);
  const m = p.mini,
    k = m ? 0.56 : 1,
    s = openingPose(t, m),
    u = s.u,
    cy = m ? 75 : 110;
  const tx = m ? 304 : 240;
  ctx.save();
  const sx = m ? 83 : 230;
  for (const [dx, dy, phase, big] of [
    [-116, -41, 1, 1],
    [109, -53, 2, 1],
    [-101, 25, 4, 0],
    [120, 13, 3, 0],
    [78, -73, 7, 0],
    [-49, -74, 9, 0],
    [-143, 2, 5, 0],
  ]) {
    const a = (0.3 + 0.45 * Math.sin(t / 620 + phase) ** 2) * s.storyOut;
    const x0 = sx + Math.round(dx * k),
      y0 = cy + Math.round(dy * k + Math.sin(t / 560 + phase) * 3),
      d = m ? 1 : 2;
    ctx.fillStyle = tint(a);
    if (big) {
      ctx.fillRect(x0 - d, y0 - 3 * d, d * 2, d * 6);
      ctx.fillRect(x0 - 3 * d, y0 - d, 6 * d, 2 * d);
    } else ctx.fillRect(x0, y0, 2, 2);
  }
  if (s.visible) {
    ctx.save();
    if (t < 1840) {
      ctx.beginPath();
      ctx.rect(0, 0, 480, s.water);
      ctx.clip();
    }
    const joy = t < 990 ? 0.17 : 0.55 - 0.22 * fade(t, 1830, 2400) + 0.29 * fade(t, 3190, 3810);
    const beat = (t < 990 ? t : s.swimTime) * 1.04;
    whale(ctx, s.x, s.y, u, beat / (1 + 0.85 * joy), {
      angle: s.angle,
      joy,
      spout: t >= 1050,
      alpha: s.storyOut,
    });
    ctx.restore();
  }
  const mid = m ? 82 : 232;
  if (s.waterAlpha > 0) {
    for (let i = -5; i <= 5; i++) {
      const xx = mid + i * (m ? 14 : 38),
        yy = s.water + Math.sin(i * 0.9 + t / 300) * (m ? 1 : 2.6);
      ctx.fillStyle = tint((0.52 - 0.055 * Math.abs(i)) * s.waterAlpha);
      ctx.fillRect(
        Math.round(xx - 10 * k),
        Math.round(yy),
        Math.round((i % 2 ? 19 : 26) * k),
        m ? 1 : 2,
      );
      if (i % 2 === 0) {
        ctx.fillStyle = tint(0.22 * s.waterAlpha);
        ctx.fillRect(Math.round(xx + 4), Math.round(yy + (m ? 6 : 10)), Math.ceil(12 * k), 1);
      }
    }
    for (let j = 0; j < 3; j++) {
      const r = (t - 649 - j * 128) / 1060;
      if (r > 0 && r < 1)
        ring(
          ctx,
          s.landing,
          s.water + 1,
          10 + ease(r) * (m ? 62 : 143),
          2 + ease(r) * 14 * k,
          0.73 * (1 - r) * s.waterAlpha,
          m ? 1 : 2,
        );
    }
    spray(ctx, s.landing + 10 * k, s.water, (t - 650) / 690, k);
  }
  ctx.restore();
  if (s.title > 0) {
    const ty = m ? 78 : 256;
    p.label('鲸 遇', tx, ty, m ? 26 : 32, s.title, 600);
    for (const d of [-1, 1])
      p.wave(tx + d * (m ? 68 : 83), ty, t * 0.82 + (d + 1) * 110, m ? 1 : 1.45, 0.69 * s.title);
  }
  if (s.first > 0)
    p.label(
      '我游过大海，找到了你。',
      tx,
      (m ? 60 : 201) + (1 - s.first) * (m ? 4 : 7),
      m ? 20 : 25,
      s.first,
      600,
    );
  if (s.second > 0)
    p.label(
      '一起去找让你心动的人吧。',
      tx,
      (m ? 93 : 244) + (1 - s.second) * (m ? 4 : 7),
      m ? 19 : 24,
      s.second,
      500,
    );
  p.label(
    '轻点跳过',
    480 - p.pad,
    p.h - (m ? 14 : 24),
    m ? 13 : 15,
    0.74 * s.storyOut,
    400,
    'right',
  );
}

export function measure(p, value, size, weight) {
  p.ctx.font = weight + ' ' + size + 'px sans-serif';
  return Math.ceil(p.ctx.measureText(value).width);
}

// Live values expire independently of the history, including on a frozen
// page replayed by the Mac lens. Missing steps are never replaced with zero.
function currentSample(s, now) {
  const live = s.sample;
  if (
    !live ||
    now < live.sampledAt ||
    now - live.sampledAt >= FRESH_MS ||
    s.liveStatus === 'offline' ||
    (s.replay && !s.wearable)
  )
    return null;
  return live;
}
function rangeLine(p, x, y, band) {
  const { ctx, label, mini: m } = p;
  const numbers = band?.label?.split(' ')[0].split('–');
  if (!numbers || numbers.length !== 2) {
    label('频率积累中', x, y, m ? 16 : 20, 0.92, 550, 'left');
    return x + (m ? 96 : 119);
  }
  const gap = m ? 5 : 7,
    bar = m ? 10 : 13;
  const cells = numbers.reduce((sum, str) => sum + str.length * 6 - 5, 0);
  const u = Math.min(m ? 2 : 3, Math.floor((m ? 155 : 184) / cells));
  if (u < 1) {
    label(band.label, x, y, m ? 16 : 20, 1, 600, 'left', m ? 181 : 213);
    return x + (m ? 181 : 213);
  }
  for (const [i, number] of numbers.entries()) {
    if (i) {
      ctx.fillStyle = tint(0.65);
      ctx.fillRect(x + gap, y - 1, bar, 2);
      x += gap * 2 + bar;
    }
    x = pixels(ctx, number, x, y - Math.floor((7 * u) / 2), u);
  }
  label('Hz', x + 6, y + (m ? 1 : 2), m ? 13 : 15, 0.8, 500, 'left');
  return x + 6 + measure(p, 'Hz', m ? 13 : 15, 500);
}
function rateLine(p, x, y, t, sz, bpm) {
  const { ctx, mini: m, label } = p;
  if (!bpm) {
    label('暂无心率', x, y, m ? 13 : 15, 0.78, 500, 'left');
    return;
  }
  const phase = ((t * bpm) / 60000) % 1;
  const beat = Math.pow(Math.max(0, 1 - phase / 0.32), 2);
  const u = m ? 1.7 : 2;
  ctx.fillStyle = tint(0.72 + 0.28 * beat);
  for (const [xx, yy, w] of heart) {
    const y1 = Math.round(u * (yy - 3)),
      y2 = Math.round(u * (yy - 2));
    const x1 = Math.round(u * xx),
      x2 = Math.round(u * (xx + w));
    ctx.fillRect(x + x1, y + y1, x2 - x1, y2 - y1);
  }
  const value = String(bpm),
    num = x + (m ? 18 : 22);
  label(value, num, y, sz, 0.97, 600, 'left');
  const end = num + measure(p, value, sz, 600);
  label('次/分', end + 5, y + 1, m ? 12 : 14, 0.76, 500, 'left');
  return end + 5 + measure(p, '次/分', m ? 12 : 14, 500);
}
function waves(p, x, y, w, t) {
  const { ctx, mini: m } = p;
  for (let k = 0; k < 2; k++) {
    ctx.beginPath();
    ctx.strokeStyle = tint(k ? 0.45 : 0.9);
    ctx.lineWidth = k ? 1.1 : 1.7;
    for (let i = 0; i <= w; i++) {
      const q = i / w,
        angle = 3.4 * Math.PI * q - 0.55 * Math.sin(t / 880) + k * 0.7;
      const yy = y + (m ? 4 : 5.5) * Math.sin(angle) * Math.sin(q * Math.PI) ** 0.75 + 3 * k;
      if (!i) ctx.moveTo(x, yy);
      else ctx.lineTo(x + i, yy);
    }
    ctx.stroke();
  }
  icon(ctx, 'sun', x + w * 0.56, y - (m ? 7 : 9), 1, 0.87);
}
function corner(p, t, s, now) {
  const { ctx, mini: m, pad: x } = p;
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const edge = rangeLine(p, x, m ? 17 : 31, (s.history || currentSample(s, now))?.band),
    yy = m ? 42 : 62;
  const left = rateLine(p, x, yy, t, m ? 15 : 18, currentSample(s, now)?.bpm);
  if (left) waves(p, left + 11, yy, Math.max(19, edge - left - 11), t);
  ctx.restore();
}
const poem = '向海而歌';
const note = bitmap([
  '....###',
  '....###',
  '....#.#',
  '....#..',
  '....#..',
  '....#..',
  '.####..',
  '#####..',
  '####...',
  '.##....',
]);
const beatAt = (t, offset = 0) => {
  const k = (t + offset + 5000) % 5000;
  return fade(k, 160, 470) * (1 - fade(k, 1020, 1890));
};
function singOut(p, x, y, t, energy) {
  const { ctx, mini: m } = p,
    s = m ? 0.69 : 1;
  ctx.save();
  ctx.lineCap = 'round';
  for (let i = 0; i < 3; i++) {
    const u = (t - 160 - i * 245) / 1720;
    if (u < 0 || u > 1) continue;
    const amp = fade(u, 0, 0.12) * (1 - fade(u, 0.45, 1));
    const k = m ? 1 : 2,
      xx = x + (17 + i * 10 + u * 27 + Math.sin(u * 6) * 5) * s,
      yy = y - (14 + u * (63 - i * 7)) * s;
    ctx.globalAlpha = amp * 0.94;
    print(ctx, note, Math.round(xx), Math.round(yy), k);
  }
  ctx.restore();
}
function verse(p, t, energy) {
  const { ctx, mini: m, h, cx } = p;
  const chars = Array.from(poem),
    sz = m ? 15 : 20,
    pitch = m ? 20 : 28;
  const y = m ? 140 : 285,
    half = ((chars.length - 1) * pitch) / 2;
  ctx.save();
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.font = '500 ' + sz + 'px serif';
  for (let i = 0; i < chars.length; i++) {
    const light = beatAt(t, 5000 - i * 105);
    ctx.fillStyle = tint(0.83 + 0.17 * light);
    ctx.fillText(chars[i], Math.round(cx - half + i * pitch), y - Math.round(light * (m ? 1 : 2)));
  }
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const d of [-1, 1]) {
    const from = cx + d * (half + sz * 0.5 + (m ? 12 : 17));
    for (let i = 0; i < 16; i++) {
      const u = i / 15,
        mid = Math.pow(Math.sin(u * Math.PI), 1.5);
      const amp =
        1 +
        mid *
          (0.47 + 0.53 * Math.sin(2.8 * u + (t * Math.PI) / 1000 + i * 0.43) ** 2) *
          (m ? 8 : 13) *
          (0.47 + 0.62 * energy);
      ctx.fillStyle = tint(0.3 + 0.65 * mid);
      ctx.fillRect(
        Math.round(from + d * i * (m ? 3 : 4)),
        Math.round(y - amp),
        m ? 1.6 : 2,
        Math.round(2 * amp),
      );
    }
  }
  ctx.restore();
}
export function homeScene(p, s, t, now) {
  const { ctx, mini: m, pad, cy, label } = p;
  corner(p, t, s, now);
  const beat = (t + 960) % 5000;
  const intensity = beatAt(beat);
  const y = cy + (m ? 4 : 2) + Math.sin(t / 550) * (m ? 2 : 5) - (m ? 2 : 5) * intensity;
  const x = m ? 232 : 226,
    u = m ? 3 : 6,
    angle = -0.095 * intensity;
  p.glints(234, y, m ? 66 : 123, t);
  whale(ctx, x, y, u, t, { spout: false, joy: 0.21 + 0.4 * intensity, angle, sing: intensity });
  const mx = x + u * (14 * Math.cos(angle) - 3.5 * Math.sin(angle));
  const my = y + u * (14 * Math.sin(angle) + 3.5 * Math.cos(angle));
  singOut(p, mx, my, beat, intensity);
  const rx = 480 - pad - 13;
  for (const d of [-1, 1]) {
    const yy = cy + d * (m ? 23 : 40);
    icon(ctx, d < 0 ? 'trend' : 'gear', rx, yy, m ? 2 : 3, 0.91);
    icon(ctx, d < 0 ? 'up' : 'down', rx, yy + d * (m ? 16 : 23), 2, 0.8);
    label(d < 0 ? '数据' : '设置', rx - (m ? 17 : 20), yy, m ? 14 : 16, 0.85, 500, 'right');
  }
  verse(p, beat, intensity);
}

const shoe = bitmap([
  '...##......',
  '..####.....',
  '..####.....',
  '..####..##.',
  '..###..####',
  '.......####',
  '.##....####',
  '.##.....###',
  '...........',
  '........##.',
  '........##.',
]);
const crescent = bitmap([
  '....###....',
  '..####.....',
  '.####......',
  '.###....#..',
  '###....###.',
  '###.....#..',
  '####.......',
  '.####.....#',
  '.######..##',
  '..########.',
  '....####...',
]);
const restBeat = bitmap([
  '...........',
  '.....#.....',
  '....##.....',
  '....##...#.',
  '....#.#.###',
  '###.#.#.#.#',
  '...#..##...',
  '...#...#...',
  '.......#...',
  '...........',
  '...........',
]);

const datum = [
  ['heart', '心率', '次/分'],
  ['shoe', '步数', '步'],
  ['moon', '睡眠', '小时'],
  ['rest', '静息', '次/分'],
];
function metric(p, i, x, y, t, live, history) {
  const { ctx, mini: m, label } = p,
    [shape, name, unit] = datum[i];
  const values = [live?.bpm, live?.steps, history?.sleep, history?.rest];
  const n = values[i];
  const val =
    n == null
      ? '—'
      : i === 1
        ? String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
        : i === 2
          ? n.toFixed(1)
          : String(Math.round(n));
  if (shape === 'heart') {
    const b = live?.bpm ? ((t * live.bpm) / 60000) % 1 : 1;
    icon(
      ctx,
      'heart',
      x + (m ? 9 : 12),
      y,
      m ? 2 : 3,
      live?.bpm ? 0.76 + 0.24 * Math.max(0, 1 - b * 3) : 0.45,
    );
  } else {
    const u = m ? 1 : 2;
    print(
      ctx,
      shape === 'shoe' ? shoe : shape === 'moon' ? crescent : restBeat,
      Math.round(x + (m ? 9 : 12) - 5.5 * u),
      Math.round(y - 5.5 * u),
      u,
    );
  }
  if (m) {
    label(name, x + 28, y, 14, 0.77, 500, 'left');
    label(val, x + 158, y, 21, 1, 600, 'right', 94);
    if (n != null) label(unit, x + 166, y + 1, 13, 0.8, 500, 'left');
  } else {
    label(name, x + 38, y - 14, 15, 0.78, 500, 'left');
    const sz = 31;
    const max = 162 - measure(p, unit, 15, 500) - 9;
    label(val, x + 38, y + 14, sz, 1, 600, 'left', max);
    if (n != null)
      label(unit, x + 46 + Math.min(max, measure(p, val, sz, 600)), y + 16, 15, 0.81, 500, 'left');
  }
}
export function dataScene(p, s, t, now) {
  const { ctx, mini: m, cy } = p;
  const live = currentSample(s, now),
    history = s.history || live;
  if (m) {
    p.glints(95, 80, 57, t);
    whale(ctx, 91, 83 + 2 * Math.sin(t / 640), 3, t, { spout: true });
    for (let i = 0; i < 4; i++) metric(p, i, 211, 29 + i * 37, t, live, history);
  } else {
    p.glints(229, 79, 86, t);
    whale(ctx, 229, 78 + 3 * Math.sin(t / 640), 4, t, { spout: true });
    ring(ctx, 229, 121, 58, 4, 0.43, 1.2);
    for (let i = 0; i < 4; i++)
      metric(p, i, 45 + (i % 2) * 209, 186 + 91 * Math.floor(i / 2), t, live, history);
  }
  if (s.liveStatus === 'offline') p.label('刷新失败', m ? 92 : 394, m ? 134 : 35, m ? 13 : 15, 0.8);
  for (let i = 0; i < 2; i++) {
    const len = i === 0 ? 15 : 5;
    ctx.fillStyle = tint(i === 0 ? 0.97 : 0.32);
    ctx.fillRect(462, cy + (i ? 10 : -10) - Math.floor(len / 2), 3, len);
  }
}
function dateLabel(day) {
  const date = new Date(day * DAY_MS);
  return [date.getUTCMonth() + 1, date.getUTCDate()]
    .map((v) => String(v).padStart(2, '0'))
    .join('/');
}
// Days are UTC calendar slots, never array offsets. Keep holes in both
// shadows. Only texture between adjacent observations may interpolate.
export function frequencyScene(p, s, t, now) {
  const daysShown = clamp(Math.round(s.daysShown || 7), 7, 30);
  const { ctx, mini: m, label, pad, h, cy, cx } = p;
  const top = m ? 16 : 33;
  p.wave(pad + 13, top, 0, m ? 1.35 : 1.6, 0.83);
  label('我的频率', pad + 39, top, m ? 17 : 21, 1, 600, 'left');
  const right = 480 - pad;
  label('近 ' + daysShown + ' 日', right - 16, top, m ? 16 : 18, 0.95, 550, 'right');
  for (const [d, x, on] of [
    [-1, right - (m ? 95 : 108), daysShown < 30],
    [1, right - 4, daysShown > 7],
  ]) {
    // The only chevrons are for changing the time range.
    ctx.fillStyle = tint(on ? 0.86 : 0.27);
    for (let i = -3; i <= 3; i++) ctx.fillRect(x - d * Math.abs(i), top + i, 2, 2);
  }

  const history = s.history?.historyHz;
  if (!history?.length) {
    label('频率积累中', cx, cy, m ? 20 : 25, 1, 600);
    return;
  }
  const last = history[history.length - 1],
    lastDay = Math.floor(last.at / DAY_MS);
  const firstDay = lastDay - daysShown + 1;
  const points = new Map(history.map((d) => [Math.floor(d.at / DAY_MS), d]));
  const span =
    Number.isFinite(s.zoomAt) && Number.isFinite(s.zoomFrom)
      ? mix(s.zoomFrom, daysShown, fade(now, s.zoomAt, s.zoomAt + 300))
      : daysShown;
  const range = span - 1,
    start = lastDay - range;
  const x0 = pad + 3,
    x1 = m ? 341 : 330,
    w = x1 - x0;
  const horizon = history.filter((d) => Math.floor(d.at / DAY_MS) >= Math.ceil(start));
  const boundary = (key) => {
    const before = points.get(Math.floor(start)),
      after = points.get(Math.ceil(start));
    return before && after
      ? mix(before[key], after[key], smooth(start - Math.floor(start)))
      : horizon[0][key];
  };
  const max = Math.max(boundary('highHz'), ...horizon.map((d) => d.highHz));
  const min = Math.min(boundary('lowHz'), ...horizon.map((d) => d.lowHz));
  const midY = m ? 85 : 178,
    amp = m ? 43 : 91;
  const y = (n) => midY + (0.5 - (n - min) / (max - min)) * 2 * amp;
  const x = (i) => x0 + (w * (i - start)) / range;
  function shade(n, seed) {
    const s = Math.sin(n * 91.7371 + seed * 33.12) * 43758.5453;
    return s - Math.floor(s);
  }
  // The shadows form two soft-edged schools of pixels. They are separate
  // envelopes, with neither a connecting outline nor reflection about the centre.
  const gap = m ? 3 : 4,
    depth = m ? 17 : 38;
  const u = m ? 2 : 3,
    whaleY = cy + Math.sin(t / 740) * (m ? 1.6 : 3.1);
  function clearSpace(px, py) {
    const r = Math.hypot((px - cx) / (u * 18), (py - whaleY) / (u * 10));
    return 0.1 + 0.9 * fade(r, 0.77, 1.22);
  }
  ctx.save();
  for (let xx = x0; xx <= x1 + 5; xx += gap) {
    const f = clamp(start + ((xx - x0) / w) * range, start, lastDay);
    const i = Math.floor(f),
      a = points.get(i),
      b = points.get(Math.min(i + 1, lastDay));
    if (!a || !b) continue;
    const k = smooth(f - i);
    const opacity = (0.55 + 0.45 * fade(xx, x0, x0 + 13)) * (1 - 0.64 * fade(xx, x1 - 12, x1 + 6));
    for (const d of [-1, 1]) {
      const key = d < 0 ? 'highHz' : 'lowHz',
        edge = y(a[key] + (b[key] - a[key]) * k);
      const border = Math.round(edge / gap) * gap;
      const layers = m ? 7 : 11;
      for (let j = -1; j < layers; j++) {
        const yy = border - j * d * gap;
        const v = shade(xx, j + 5 * d),
          distance = Math.abs((yy - edge) / depth);
        const fall = Math.exp(-distance * distance * 2.6) * (j < 0 ? 0.48 : 1);
        const alpha = (0.24 + 0.24 * v) * fall * opacity * clearSpace(xx, yy);
        if (alpha < 0.055) continue;
        ctx.fillStyle = tint(alpha);
        const px = m ? 1.6 : 2;
        ctx.fillRect(xx, yy, px, px);
      }
    }
  }
  // No polylines. One unconnected glint for each independent daily estimate.
  for (let i = Math.ceil(start); i <= lastDay; i++) {
    if (!points.has(i)) continue;
    const xx = x(i),
      yy = y(points.get(i).frequencyHz),
      newest = i === lastDay;
    const bright = newest ? 1 : 0.57 + 0.24 * Math.sin(t / 950 + i * 1.47) ** 2;
    const a = bright * clearSpace(xx, yy);
    const r = newest ? 3 : span > 16 ? 1 : 2;
    ctx.fillStyle = tint(a);
    ctx.fillRect(Math.round(xx) - r, Math.round(yy) - r, r * 2, r * 2);
    if (newest || span <= 10) {
      ctx.fillStyle = tint(0.39 * a);
      ctx.fillRect(Math.round(xx) - 1, Math.round(yy) - r - 2, 2, 2 * r + 4);
      ctx.fillRect(Math.round(xx) - r - 2, Math.round(yy) - 1, 2 * r + 4, 2);
    }
  }
  const gapY = m ? 26 : 42;
  const mid = clamp(y(last.frequencyHz), m ? 68 : 124, m ? 104 : 228);
  const upper = Math.min(y(last.highHz), mid - gapY),
    lower = Math.max(y(last.lowHz), mid + gapY);
  const left = m ? 358 : 352;
  for (const [yy, name, val] of [
    [upper, '上界', last.highHz],
    [lower, '下界', last.lowHz],
  ]) {
    label(name, left + 1, yy, m ? 13 : 15, 0.72, 500, 'left');
    label(val.toFixed(1), right, yy, m ? 16 : 18, 0.88, 550, 'right', m ? 68 : 66);
  }
  label(
    '≈ ' + last.frequencyHz.toFixed(1) + ' Hz',
    left,
    mid,
    m ? 19 : 22,
    1,
    650,
    'left',
    right - left,
  );
  const dy = h - (m ? 14 : 30),
    fs = m ? 13 : 15;

  label(dateLabel(firstDay), x0, dy, fs, 0.74, 500, 'left');
  label(dateLabel(lastDay - Math.floor((daysShown - 1) / 2)), x0 + w * 0.5, dy, fs, 0.72, 500);
  label(dateLabel(lastDay), x1, dy, fs, 0.81, 500, 'right');
  whale(ctx, cx, whaleY, u, t, { joy: 0.25 });
  ctx.restore();
}

export function searching(p, state, elapsed) {
  const { ctx, mini: m, cx, cy, h, label } = p;
  const t = Math.max(0, elapsed),
    k = fade(t, 330, 1390),
    rim = fade(t, 460, 1220);
  const u = (m ? 3 : 6) - k * (m ? 1 : 3);
  const x = (m ? 232 : 226) * (1 - k) + k * 235;
  const y = cy + (m ? 4 : 2) + (m ? 51 : 121) * k + Math.sin(t / 540) * (m ? 1.7 : 3);
  const strength = 1 - fade(t, 475, 1050);
  for (let i = 0; i < 3; i++) {
    const s = (t - 152 * i) / 1340;
    if (s < 0 || s > 1) continue;
    const r = (m ? 27 : 60) + (m ? 174 : 215) * s;
    ring(ctx, 230, cy, r, r * (m ? 0.38 : 0.56), 0.68 * (1 - s), 2);
  }
  if (rim > 0.001) {
    const x0 = m ? 32 : 39,
      x1 = 480 - x0,
      y0 = m ? 24 : 40,
      y1 = h - (m ? 46 : 78);
    const width = m ? 127 : 149,
      height = m ? 31 : 72;
    // Two ripples bend through each corner and fall away towards the centre.
    for (const dx of [-1, 1])
      for (const dy of [-1, 1]) {
        const startX = dx === 1 ? x0 : x1,
          startY = dy === 1 ? y0 + 5 : y1;
        const radius = m ? 11 : 24,
          arc = (radius * Math.PI) / 2;
        const total = height + width + arc;
        for (let i = 0; i <= total; i += 1.5) {
          let px, py, nx, ny;
          if (i < height) {
            px = 0;
            py = height - i + radius;
            nx = 1;
            ny = 0;
          } else if (i < height + arc) {
            const angle = (i - height) / radius;
            nx = Math.cos(angle);
            ny = Math.sin(angle);
            px = radius * (1 - nx);
            py = radius * (1 - ny);
          } else {
            px = radius + i - height - arc;
            py = 0;
            nx = 0;
            ny = 1;
          }
          const env = fade(i, 0, 23) * (1 - fade(i, total - 68, total));
          const phase = (i - height) / (m ? 9.5 : 13) - t / 415 + (dx === 1 ? 0.8 : 0) + dy * 0.46;
          const wave = (m ? 3.7 : 6) * Math.sin(phase) + 1.6 * Math.sin(1.92 * phase - 0.4);
          for (let j = 0; j < 3; j++) {
            const off = wave * (1 - 0.19 * j) + j * (m ? 4 : 6),
              a = j === 0 ? 0.94 : j === 1 ? 0.44 : 0.17;
            const xx = Math.round(startX + dx * (px + nx * off)),
              yy = Math.round(startY + dy * (py + ny * off));
            ctx.fillStyle = tint(rim * env * a);
            if (j < 2 || i % 4 < 1.6) ctx.fillRect(xx, yy, j ? 1.5 : 2, j ? 1.5 : 2);
          }
        }
        icon(
          ctx,
          'sun',
          startX + dx * (m ? 45 : 57),
          startY + dy * (m ? 19 : 27),
          1,
          rim * (0.5 + 0.3 * Math.sin(t / 460 + dx + dy)),
        );
      }
    for (const d of [-1, 1])
      p.wave(cx + d * (m ? 63 : 86), y, t + 250 * d, m ? 1.1 : 1.65, 0.84 * rim);
  }
  if (state.real || rim > 0.001) {
    const yy = m ? 15 : 23;
    const active = state.capturing === true;
    if (active) {
      const sx = cx - (state.obstructed ? 88 : 35);
      ctx.fillStyle = tint(0.78 + 0.22 * Math.sin(t / 285));
      ctx.fillRect(sx - 7, yy - 5, 14, 10);
      ctx.fillRect(sx + 8, yy - 3, 2, 6);
      ctx.fillRect(sx + 10, yy - 5, 2, 10);
      label(
        state.obstructed ? '取景中 · 请避开遮挡' : '取景中',
        sx + 21,
        yy,
        m ? 14 : 16,
        0.91,
        500,
        'left',
      );
    } else {
      const hint = state.paused
        ? state.tip
        : state.phase === 'locating'
          ? state.tip
          : state.following === false
            ? state.attempt
              ? '正在识别单拍'
              : '即将单拍'
            : '寻找同频';
      label(hint, cx, yy, m ? 14 : 16, 0.87);
    }
  }
  whale(ctx, x, y, u, t, { joy: 0.25 + 0.45 * strength, angle: -0.08 * strength, sing: strength });
  if (t < 1630) singOut(p, x + u * 14, y + u * 2.2, t + 312, strength);
}

function silhouette(ctx, area, { mask, boxes }, contextAlpha) {
  const [left, top, width, height] = boxes[0];
  const dh = area.h / mask.length;
  for (let i = 0; i < mask.length; i++) {
    const y = area.y + i * dh,
      row = mask[i],
      v = (i + 0.5) / mask.length;
    for (let j = 0; j < row.length; j += 2) {
      const a = row[j] / 192,
        b = row[j + 1] / 192;
      const lit = v >= top - 0.01 && v <= top + height + 0.01 && b > left && a < left + width;
      const start = area.x + a * area.w,
        end = area.x + b * area.w;
      if (contextAlpha > 0 && !lit) {
        ctx.fillStyle = tint(0.095 * contextAlpha);
        ctx.fillRect(start, y, Math.max(1, end - start), dh + 0.12);
      }
      if (lit) {
        const x1 = Math.max(a, left),
          x2 = Math.min(b, left + width);
        ctx.fillStyle = tint(i % 3 === 0 ? 0.49 : 0.3);
        ctx.fillRect(area.x + x1 * area.w, y, (x2 - x1) * area.w, dh + 0.1);
      }
      for (const edge of [a, b]) {
        const bright = lit && edge >= left - 0.025 && edge <= left + width + 0.025;
        if (!bright && contextAlpha <= 0) continue;
        ctx.fillStyle = tint(bright ? 0.95 : 0.36 * contextAlpha);
        ctx.fillRect(area.x + edge * area.w - 0.5, y, bright ? 2 : 1, dh + 0.35);
      }
    }
  }
}
// The contact time is the first beat, independent of the simulated score.
const smooth = (x) => {
  x = clamp(x);
  return x * x * (3 - 2 * x);
};
const mix = (a, b, u) => a + (b - a) * u;
export function cornerOpacity(elapsed, style = 'shy') {
  const { fadeStart, settled } = impactTiming(style);
  if (elapsed >= settled) return 0;
  if (elapsed < fadeStart) return 0.7 + 0.3 * ease(elapsed / 110);
  return 1 - smooth((elapsed - fadeStart) / (settled - fadeStart));
}

// Local coordinates relative to a stationary target. The fluke pulls back before a
// quick leap. In the other pose the whale slows down, glances away and leans in.
// The nose reaches (-23,8) at contact for either route, with no discontinuity.
function routeAt(t, contact, soft, joy, energy) {
  const age = t - contact;
  if (age < 0) {
    if (soft) {
      const approach = smooth(t / 580),
        pause = smooth((t - 580) / 240),
        peek = smooth((t - 835) / 205);
      return {
        x: -133 + 88 * approach - 6 * pause + 28 * peek,
        y: 82 - 74 * approach - 27 * Math.sin(approach * PI) + 7 * pause - 7 * peek,
        angle:
          -0.46 + 0.31 * approach + 0.19 * Math.sin(approach * 2 * PI) + 0.17 * pause - 0.24 * peek,
      };
    }
    const u = clamp((t - 225) / 410),
      charge = smooth(t / 240),
      rush = u ** 2.08;
    const pull = 9 + 10 * joy;
    return {
      x: -120 - pull * charge + (97 + pull) * rush,
      y: 86 + 9 * charge - 87 * rush - (38 + 16 * joy) * Math.sin(u * PI),
      angle: -0.25 + 0.4 * charge - 0.68 * Math.sin(u * PI) - 0.37 * u,
    };
  }
  const settle = smooth((age - 355) / 650);
  const drift = Math.max(0, age - 415) * (0.0029 + 0.0028 * joy) + (energy || 0) * 0.85;
  const recoil = (soft ? 4 : 13) + (soft ? 10 : 23) * joy;
  const jump = (soft ? 10 : 14) + (soft ? 14 : 18) * joy;
  return {
    x: mix(
      -23 - recoil * Math.sin(clamp(age / 440) * PI) * Math.exp(-age / 830),
      Math.sin(drift) * (12 + 9 * joy),
      settle,
    ),
    y: mix(
      8 - jump * Math.sin(clamp(age / 625) * PI),
      5 + (6 + 6 * joy) * Math.sin(drift * 1.36),
      settle,
    ),
    angle: mix(
      -0.22 + (0.16 + 0.36 * joy) * Math.sin(age / 115) * Math.exp(-age / 600),
      0.105 * Math.sin(drift * 1.65),
      settle,
    ),
    flip: settle > 0.72 && Math.cos(drift) < -0.12,
  };
}
export function impactMotion(style, joy, t, energy = 0) {
  const { contact } = impactTiming(style),
    soft = style === 'shy',
    age = t - contact;
  const beat = (at, width) => Math.exp(-(((age - at) / width) ** 2));
  const pulse = (beat(62, 83) + beat(338, 98) * (soft ? 0.26 : 0.76)) * (0.52 + 0.7 * joy);
  const squash =
    1 -
    (soft ? 0.105 : 0.235) * beat(50, 69) * (0.52 + 0.85 * joy) +
    (0.04 + 0.09 * joy) * beat(175, 68);
  const swell = 1 + (soft ? 0.06 : 0.105) * pulse;
  const blink = soft && t > 620 && t < 800;
  return {
    ...routeAt(t, contact, soft, joy, energy),
    contact,
    age,
    soft,
    pulse,
    scaleX: swell * squash,
    scaleY: swell * (2 - squash),
    expression: age < 0 ? 0.14 : clamp(joy + 0.28 * pulse),
    // Give the anticipation blink a fixed closed-eye pose independent of J.
    tail: blink
      ? 3320 / (1 + 0.14 * 0.85)
      : t * (1 + 0.48 * joy + energy * 0.57) * (age < 0 ? (soft ? 1.27 : 1.8) : 1),
    particles: (soft ? 4 : 7) + Math.round(joy * (soft ? 5 : 10)),
    // Keep the two endpoints visibly separated after rounding to a 1 px
    // pixel grid on the 168-high display. Brightness varies between steps.
    heartRadius: (soft ? 1.42 : 1.75) + 4.65 * joy,
  };
}
const heartCurve = Array.from({ length: 61 }, (_, i) => {
  const u = (2 * PI * i) / 60;
  return [
    Math.sin(u) ** 3,
    -(13 * Math.cos(u) - 5 * Math.cos(2 * u) - 2 * Math.cos(3 * u) - Math.cos(4 * u)) / 16,
  ];
});
function response(p, style, joy, t, mx, my, dir, energy, preview = false) {
  const { ctx, mini, w, h } = p;
  const k = mini ? 0.55 : preview ? 0.84 : 1,
    u = mini ? 1 : 2;
  const pose = impactMotion(style, joy, t, energy);
  const { soft, age, contact, pulse } = pose;
  const xx = (offset) => clamp(mx + dir * k * offset, 18 * u, w - 18 * u);
  const yy = (offset) => clamp(my + k * offset, 10 * u, h - (mini ? 40 : 68) - 9 * u);
  const x = xx(pose.x),
    y = yy(pose.y);
  function spot(cx, cy, size, alpha) {
    const side = Math.max(1, Math.round(size * k));
    ctx.fillStyle = tint(alpha);
    ctx.fillRect(Math.round(cx - side / 2), Math.round(cy - side / 2), side, side);
  }
  function outline(cx, cy, radius, alpha, fraction = 1) {
    for (let i = 0; i <= Math.floor(60 * fraction); i++) {
      const [dx, dy] = heartCurve[i];
      spot(cx + dx * radius * k, cy + dy * radius * k, 2.9, alpha);
    }
  }
  // Brief underwater trails disappear as the two meet. No background movement.
  if (age < 390) {
    for (let j = 1; j <= 18; j++) {
      const back = t - j * (soft ? 25 : 15);
      if (back < 0) continue;
      const prev = routeAt(back, contact, soft, joy, energy);
      const fade = (1 - j / 20) * (1 - clamp(age / 390));
      const tx = xx(prev.x) - dir * 19 * k,
        ty = yy(prev.y) + (Math.sin(j * 0.57 + t * 0.004) * 6 + 6) * k;
      spot(tx, ty, (1 + fade * 3) * (0.8 + 0.15 * (j % 3)), fade * 0.75);
      if (j % 3 === 0) spot(tx - dir * 5 * k, ty - k * (7 + j * 0.7), 3, fade * 0.52);
    }
  }
  if (age >= 0) {
    if (soft) {
      const v = clamp(age / 840);
      if (v < 1)
        outline(
          mx,
          my - (16 + 49 * v) * k,
          (20 + 20 * joy) * ease(v),
          (0.58 + 0.27 * joy) * (1 - v * v),
          ease(v * 2.3),
        );
    } else {
      for (let i = 0; i < 2; i++) {
        const v = (age - i * 280) / (i ? 635 : 745);
        if (v < 0 || v > 1) continue;
        const radius = 16 + ease(v) * (i ? 42 : 64) * (0.66 + 0.67 * joy);
        outline(mx, my - 13 * k, radius, (1 - v) * (0.58 + 0.35 * joy));
      }
    }
    for (let i = 0; i < pose.particles; i++) {
      const f = (age - (i % 3) * 42) / (soft ? 960 : 740);
      if (f < 0 || f > 1) continue;
      const angle = i * 2.39996 - 0.42;
      const d =
        (soft ? 20 : 26) +
        (soft ? 31 : 58) * ease(f) * (0.7 + (i % 4) * 0.15) * (0.72 + 0.51 * joy);
      const sx = mx + Math.cos(angle) * d * k,
        sy = my + Math.sin(angle) * d * k - (soft ? 43 : 10) * k * f;
      if (i % 6 === 0) icon(ctx, 'sun', sx, sy, mini ? 1 : 2, 0.82 * Math.sin(PI * f));
      else spot(sx, sy, 2 + (1 - f) * 3, 0.78 * (1 - f));
    }
  }
  if (soft && t > 510 && age < 40) {
    const q = smooth((t - 510) / 300) * (1 - smooth((t - 865) / 210));
    if (q > 0.03)
      heartAt(
        ctx,
        mx + 2 * k,
        my - 20 * k - Math.sin(q * PI) * 4 * k,
        Math.max(1, Math.round(k * (2 + joy) * q)),
      );
  }
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(pose.scaleX, pose.scaleY);
  whale(ctx, 0, 0, u, pose.tail, {
    angle: pose.angle * dir,
    flip: dir < 0 ? !pose.flip : pose.flip,
    joy: pose.expression,
  });
  ctx.restore();
  if (age >= 0) {
    const q = smooth(age / 150),
      drift = smooth((age - 135) / 880),
      rest = smooth((age - 850) / 430);
    const tx = mx + dir * k * (1 + 11 * drift),
      ty = my - k * (8 + 34 * q + 18 * drift + Math.sin(age / 210) * 3);
    const r = pose.heartRadius * q * (1 + 0.32 * pulse) * (1 - rest * 0.58);
    if (r > 0.2 && ty > 4 * k && age < 1350) {
      ctx.save();
      ctx.globalAlpha = (0.68 + 0.32 * joy) * (1 - smooth((age - 810) / 540));
      heartAt(ctx, tx, ty, clamp(Math.round(r * k), 1, mini ? 3 : 5));
      ctx.restore();
    }
    if (age > 400 && age < 980) {
      const u = (age - 400) / 580;
      icon(ctx, 'sun', tx + dir * 24 * k, ty - k * 10, mini ? 1 : 2, Math.sin(u * PI));
    }
    if (age > 760)
      for (let i = 0; i < 1 + Math.floor(joy * 2); i++) {
        const f = ((age - 760) * 0.00093 + i * 0.46) % 1;
        ctx.save();
        ctx.globalAlpha = clamp((age - 760) / 240) * Math.sin(f * PI) * (0.58 + 0.34 * joy);
        heartAt(ctx, x + (i % 2 ? 1 : -1) * (14 + f * 18) * k, y - k * (13 + 24 * f), mini ? 1 : 2);
        ctx.restore();
      }
  }
}
export function styleScene(p, s, t) {
  // Playback is confined to the left pane. It can never trigger a photo,
  // mint a match id, emit an invitation or flash a real score.
  const { ctx, mini, cy } = p;
  const elapsed = t % 3400;
  const mx = mini ? 144 : 158;
  ctx.save();
  ctx.beginPath();
  ctx.rect(5, mini ? 32 : 65, 224, mini ? 102 : 219);
  ctx.clip();
  if (elapsed < impactTiming(s.value).contact) icon(ctx, 'heart', mx + 10, cy, mini ? 2 : 3, 0.64);
  response(p, s.value, s.strength, elapsed, mx, cy, 1, 0, true);
  ctx.restore();
}
function highlight(ctx, b, mini, beat, alpha) {
  const r = Math.min(b.w * 0.27, mini ? 9 : 14),
    gap = (mini ? 3 : 5) + beat * 3;
  ctx.lineWidth = mini ? 2 : 3;
  ctx.strokeStyle = tint(alpha);
  for (const sx of [-1, 1])
    for (const sy of [-1, 1]) {
      const x = b.x + (b.w * (sx + 1)) / 2 + gap * sx,
        y = b.y + (b.h * (sy + 1)) / 2 + gap * sy;
      ctx.beginPath();
      ctx.moveTo(x - sx * r, y);
      ctx.lineTo(x, y);
      ctx.lineTo(x, y - sy * r);
      ctx.stroke();
    }
}
// A rise changes the waterline and the next direction. It never changes
// the score, the pose at contact or the winner of this encounter.
export function chargeState(s, now) {
  const { swipes, window } = chargeRule(s.match.chargeLevel);
  const g = s.gesture;
  const end = g && Math.min(g.at + SWIPE_GAP, g.started + window);
  if (g?.count && now <= end) {
    const tick = now - g.at;
    return { ...g, amount: (g.count - 1 + ease((tick + 30) / 110)) / swipes, tick };
  }
  const fading = s.falling || g;
  if (!fading?.count) return { amount: 0, energy: 0 };
  const left = 1 - smooth((now - (s.falling ? fading.at : end)) / SWIPE_DECAY);
  return {
    amount: (fading.count / swipes) * left,
    energy: fading.energy * left,
    falling: left > 0,
  };
}
// Broken facets along a smooth travelling wave, with reflected pixels below.
// No alpha filter or raster images, so it works on single-colour Ink canvases.
export function water(ctx, cx, y, span, t, k, power, alpha = 1, clearance) {
  const step = Math.max(3, Math.round(5 * k));
  for (let x = -span; x <= span; x += step) {
    const edge =
      (1 - smooth((Math.abs(x / span) - 0.78) / 0.23)) * (clearance ? clearance(cx + x) : 1);
    if (edge <= 0) continue;
    const wave = Math.sin(x / (18 * k) - t * 0.006) + 0.54 * Math.sin(x / (8 * k) + t * 0.009);
    const surface = Math.round(y + Math.round(wave * (1 + 2.5 * power)) * k);
    const light = 0.63 + 0.29 * Math.cos(x / (13 * k) + t * 0.005);
    const px = Math.round(cx + x);
    ctx.fillStyle = tint(alpha * edge * light);
    ctx.fillRect(px, surface, step, Math.ceil(k * 2));
    if (Math.sin(x * 0.064 + t * 0.002) > 0.13) {
      ctx.fillStyle = tint(alpha * edge * 0.31);
      ctx.fillRect(px, surface + Math.round(6 * k), step, Math.ceil(k));
    }
    if (power > 0.18 && Math.cos(x * 0.11 - t * 0.0024) > 0.42) {
      ctx.fillStyle = tint(alpha * edge * 0.25);
      ctx.fillRect(px, surface + Math.round(11 * k), step + 1, Math.ceil(k * 2));
    }
  }
}
function directionLights(ctx, cx, y, span, k, t, direction, amount) {
  const next = direction ? -direction : Math.floor(t / 555) % 2 ? -1 : 1;
  for (const side of [-1, 1]) {
    const bright = side === next;
    const anchor = cx + side * span;
    const p = (t % 360) / 360;
    const drift = side * (bright ? Math.round((p - 0.5) * 6 * k) : 0);
    const unit = k < 0.8 ? 2 : 3;
    icon(ctx, side < 0 ? 'up' : 'down', anchor, y + drift, unit, bright ? 1 : 0.39);
    if (bright)
      icon(ctx, side < 0 ? 'up' : 'down', anchor, y + drift - side * unit * 3, unit, 0.55);
    if (amount > 0)
      for (let i = 0; i < 6; i++) {
        const q = (i / 6 + t * (0.0014 + amount * 0.0009)) % 1;
        const x = cx + side * span * (0.83 - 0.67 * q),
          yy = y - Math.sin(q * PI) * k * (9 + 10 * amount);
        const u = Math.max(1, Math.round((2 + 2 * (1 - q)) * k));
        ctx.fillStyle = tint(Math.sin(PI * q) * (bright ? 0.92 : 0.52));
        ctx.fillRect(Math.round(x), Math.round(yy), u, u);
      }
  }
}
export function hintOpacity(s, now) {
  if (s.settled || s.gesture || s.falling || s.hintSpent) return 0;
  const age = now - s.at - HINT_DELAY;
  return smooth(age / 480) * (1 - smooth((age - HINT_DURATION + 640) / 640));
}
function chargeWater(p, charge, s, t, now, box) {
  const { ctx, mini, h, w, cx } = p,
    k = mini ? 0.65 : 1;
  const level = s.match.chargeLevel,
    { swipes } = chargeRule(level);
  const amount = charge.amount;
  const y = h * tideFraction(level, amount * swipes);
  const guide = h - (mini ? 23 : 40);
  // The water is behind the mask. Dim the centre where the overlay will be
  // painted, preserving bright flanks even when a person fills the frame.
  const hint = hintOpacity(s, now);
  const edge = box ? Math.min(box.w / 2 + 18, 136) : 100;
  const center = box ? box.x + box.w / 2 : cx;
  const clearance = (x) => {
    const distance = clamp((Math.abs(x - center) - edge) / 27);
    const scoreLane = box && box.x <= 116 && box.x + box.w >= w - 116 && x < 111;
    const outsideText =
      !(scoreLane && Math.abs(y - guide) < 35) &&
      !(hint && Math.abs(x - cx) < 140 && Math.abs(y - guide) < 27);
    return outsideText ? 0.17 + 0.83 * distance : 0;
  };
  water(ctx, cx, y, w / 2 - 12, t, k, amount, 0.78 + 0.22 * amount, clearance);
  directionLights(ctx, cx, guide, mini ? 123 : 160, k, t, charge.direction, amount);
  if (charge.count && charge.tick < 250) {
    const f = charge.tick / 250;
    for (let i = 0; i < 12; i++) {
      const side = i % 2 === 0 ? -1 : 1;
      const x = cx + side * (97 + f * (16 + i * 6));
      const yy = y - k * (8 + amount * (18 + i * 2)) * Math.sin(f * PI);
      ctx.fillStyle = tint(0.92 * (1 - f) * clearance(x));
      ctx.fillRect(Math.round(x), Math.round(yy), i % 3 ? 2 : 3, i % 3 ? 3 : 4);
    }
  }
}
function chargeHint(p, s, now) {
  const hint = hintOpacity(s, now);
  if (hint > 0)
    p.label(
      '指尖一来一回，海就有了心跳',
      p.cx,
      p.h - (p.mini ? 23 : 40),
      p.mini ? 16 : 20,
      hint,
      500,
    );
}
export function demoTide(level, t) {
  const { swipes, average } = chargeRule(level);
  const beat = average * 0.86,
    span = swipes * beat,
    hold = 1450;
  const q = (t % (hold + span + SWIPE_DECAY + 630)) - hold;
  const tick = clamp(q / beat, 0, swipes);
  const strokes =
    (Math.floor(tick) + ease((tick % 1) * 2.1)) * (1 - smooth((q - span - 300) / SWIPE_DECAY));
  return {
    fraction: tideFraction(level, strokes),
    amount: strokes / swipes,
    direction: q >= 0 && q < span ? (Math.floor(tick) % 2 ? 1 : -1) : 0,
  };
}
export function rhythmScene(p, s, t) {
  const { ctx, mini, h } = p;
  const { fraction, amount, direction } = demoTide(s.value, t);
  const k = mini ? 0.62 : 0.88,
    place = 111,
    line = h * fraction;
  const y = line - (mini ? 20 : 34) + k * 3 * Math.sin(t / 300);
  const x = place + 8 * Math.sin(t / 470);
  directionLights(ctx, place, y, 81, k, t, direction, amount);
  whale(ctx, x, y, mini ? 2 : 3, t * (1 + amount), {
    joy: 0.52 + 0.42 * amount,
    angle: 0.075 * Math.sin(t / 160),
  });
  water(ctx, place, line, 96, t, k, amount);
  icon(ctx, 'sun', place - 42, h * 0.2, mini ? 1 : 2, 0.55 + 0.27 * Math.sin(t / 240));
  icon(ctx, 'sun', place + 51, h * 0.13, mini ? 1 : 2, 0.6 + 0.24 * Math.cos(t / 221));
  if (amount > 0.84) {
    const rise = smooth((amount - 0.84) / 0.16);
    ctx.save();
    ctx.globalAlpha = rise;
    heartAt(ctx, x + 12, y - k * (26 + 13 * rise), mini ? 2 : 3);
    ctx.restore();
  }
}
function frameSea(p, s, t, now) {
  const { ctx, mini: m, h, cx } = p;
  const charge = chargeState(s, now),
    age = charge.tick ?? Infinity;
  const { amount } = charge;
  const k = m ? 0.54 : 1,
    y = Math.round(
      h * tideFraction(s.match.chargeLevel, chargeRule(s.match.chargeLevel).swipes * amount),
    );
  // The first personal hit stays at its original projection throughout the
  // gesture. Nearby accounts have no relationship to any camera coordinate.
  const spatial = s.match.route === 'personal' && (s.following || s.match.stillUntil != null);
  const area = spatial ? viewport(p.w, p.h, s.match) : null;
  const box = spatial ? mapBox(area, s.match.boxes[0]) : null;
  const r = spatial ? clamp(box.w / 2 + 8, m ? 32 : 48, m ? 89 : 112) : m ? 58 : 85;
  const ry = spatial ? clamp(box.h / 2 + 4, m ? 28 : 45, m ? 52 : 112) : m ? 43 : 77;
  const cx1 = spatial ? clamp(box.x + box.w / 2, r + 12, p.w - r - 12) : m ? 305 : 307;
  const cy1 = spatial ? clamp(box.y + box.h / 2, ry + 14, h - ry - 23) : h * (0.432 - 0.068 * amount);
  if (spatial) silhouette(ctx, area, s.match, cornerOpacity(t, s.match.impactStyle));
  const pulse = impactMotion(
    s.match.impactStyle,
    impactIntensity(s.match.score, s.match.appliedThreshold),
    t,
  ).pulse;

  // Four gently broken wave crests frame just one target.
  for (const d of [-1, 1])
    for (const e of [-1, 1]) {
      const px = cx1 + d * r,
        py = cy1 + e * ry;
      for (let i = 0; i < 66; i++) {
        const a = i / 65,
          angle = a * 1.55,
          edge = Math.sin(Math.PI * a) ** 0.57;
        const wave = Math.cos(t * 0.0035 + a * 12 + e + d) * k * 3;
        const xx = px - d * ((1 - Math.cos(angle)) * Math.min(r * 0.8, m ? 42 : 64) + wave);
        const yy = py - e * ((1 - Math.sin(angle)) * Math.min(ry * 0.8, m ? 32 : 58) + wave);
        ctx.fillStyle = tint((0.6 + 0.4 * amount) * edge);
        ctx.fillRect(Math.round(xx), Math.round(yy), m ? 1.6 : 2, 2);
        if (i % 4 === 0) {
          ctx.fillStyle = tint(0.29 * edge);
          ctx.fillRect(Math.round(xx + 5 * d), Math.round(yy + e * 5), 2, 2);
        }
      }
    }
  const heartY = cy1 - ry + (m ? 2 : 4) + Math.sin(t / 520) * k * 2;
  icon(ctx, 'heart', cx1, heartY, (m ? 2 : 3) + 0.58 * pulse, 0.85 + 0.15 * Math.cos(t / 154));
  p.glints(cx1, cy1, r * 0.9, t);
  const x =
      (spatial && cx1 < cx ? p.w - (m ? 84 : 117) : spatial ? (m ? 75 : 99) : m ? 169 : 132) +
      (1 - amount) * 8,
    wy = y - (m ? 16 : 26) + k * Math.sin(t / 320) * 3;
  const u = m ? 2 : 4;
  for (let i = 0; i < 14; i++) {
    const q = (i / 14 + t * (0.00033 + amount * 0.00038)) % 1;
    ctx.fillStyle = tint((1 - q) * 0.7);
    ctx.fillRect(
      Math.round(x - u * 13 - q * 64),
      Math.round(wy + Math.sin(i * 2.3 + t / 390) * k * 12),
      3,
      2,
    );
  }
  whale(ctx, x, wy, u, t * (1 + 0.95 * amount), {
    angle: -0.07 - 0.12 * amount,
    joy: 0.26 + amount * 0.6,
  });
  water(ctx, cx, y, 226, t, k, amount, 0.96);
  for (let i = 0; i < 22; i++) {
    const a = i * 0.91 + Math.sin(i * 12),
      xf = 24 + i * 20,
      ly = Math.round(y + (13 + (i % 4) * 8) * k + Math.sin(a + t / 650) * 3);
    ctx.fillStyle = tint(0.13 + 0.15 * Math.cos(a + t / 750) ** 2);
    if (ly < h - 7) ctx.fillRect(xf, ly, Math.round((5 + (i % 4) * 4) * k), 2);
  }
  if (age < 330)
    for (let i = 0; i < 15; i++) {
      const q = age / 330;
      ctx.fillStyle = tint(0.86 * (1 - q));
      ctx.fillRect(
        Math.round(x + (-1) ** i * (35 + i * 3 + 75 * q) * k),
        Math.round(y - (i + 6) * 2 * k * Math.sin(q * PI)),
        3,
        3,
      );
    }
  directionLights(
    ctx,
    cx,
    h - (m ? 14 : 23),
    m ? 172 : 184,
    k,
    t,
    age < 530 ? charge.direction : 0,
    amount,
  );
  if (s.match.chargeLevel !== 'surge') chargeHint(p, s, now);
}

export function foundScene(p, s, t, now) {
  const { ctx, w, h, mini, label } = p;
  if (s.match?.stillUntil != null && now >= s.match.stillUntil) {
    p.title('单拍已过期');
    p.helper('轻点重新寻找 · 双击回首页');
    return;
  }
  if (s.following && now - s.frameAt >= MAX_FRAME_AGE_MS) {
    p.title('画面已过期');
    p.helper(s.real ? '已撤下跟随 · 双击回首页' : '轻点重新寻找 · 双击回首页');
    return;
  }
  if (s.real) return frameSea(p, s, t, now);
  const charge = chargeState(s, now);
  if (s.settled) {
    // Leaving the interaction menu cannot project an old position back onto
    // the world. The non-spatial recap holds no source coordinates.
    chargeWater(p, charge, s, t, now);
    p.title('本轮已拍 · 相机已关');
    const center = h / 2;
    whale(ctx, w / 2 - (mini ? 55 : 75), center, mini ? 2 : 3, t * (1 + charge.energy), {
      joy: impactIntensity(s.match.score, s.match.appliedThreshold),
    });
    label(s.match.score + ' 分', w / 2 + 56, center, mini ? 26 : 32, 1, 600);
    chargeHint(p, s, now);
    return;
  }
  const area = viewport(w, h, s.match),
    box = mapBox(area, s.match.boxes[0]);
  const style = s.match.impactStyle;
  const joy = impactIntensity(s.match.score, s.match.appliedThreshold);
  const elapsed = t;
  const energy = charge.energy;
  const corners = cornerOpacity(elapsed, style);
  chargeWater(p, charge, s, t, now, box);
  silhouette(ctx, area, s.match, corners);
  if (corners > 0)
    highlight(ctx, box, mini, 0.25 + 0.65 * impactMotion(style, joy, elapsed).pulse, corners);
  const mx = box.x + box.w * 0.5,
    my = box.y + box.h * (style === 'shy' ? 0.48 : 0.54);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, w, h - (mini ? 40 : 68));
  ctx.clip();
  response(p, style, joy, elapsed, mx, my, mx < w * 0.48 ? -1 : 1, energy);
  ctx.restore();
  // Put the score outside the mask if possible. Fall back to the reserved
  // footer lane for very wide targets rather than obscuring the only winner.
  const lane = box.x > 116 ? 61 : box.x + box.w < w - 116 ? w - 61 : null;
  const baseline = h - (mini ? 29 : 41);
  const scoreX = lane || 59,
    scoreY = lane ? (mini ? 48 : 84) : baseline;
  if (lane) label('找到 Ta', scoreX, scoreY - (mini ? 23 : 32), mini ? 16 : 21, 0.9);
  label(s.match.score + ' 分', scoreX, scoreY, mini ? (lane ? 23 : 19) : 30, 1, 600);
  label(
    s.following ? '跟随中' : '单拍结果',
    scoreX,
    lane ? scoreY + (mini ? 23 : 32) : h - (mini ? 10 : 15),
    mini ? 13 : 16,
    0.82,
  );
  chargeHint(p, s, now);
}
export function emptyScene(p, t) {
  const { ctx, h, cx, mini, label, helper } = p;
  const q = clamp(t / 1520),
    k = mini ? 0.64 : 1;
  const y = h * (mini ? 0.37 : 0.4);
  const x = cx - 100 * k * (1 - q) + k * 30 * Math.sin(2 * PI * q);
  const yy = y + k * (42 * (1 - q) - 29 * Math.sin(PI * q));
  if (q < 1)
    whale(ctx, x, yy, Math.max(1, Math.ceil((1 - q) * (mini ? 3 : 5))), t, {
      alpha: 1 - q ** 4,
      angle: -0.1,
    });
  spray(ctx, cx, y, (t - 900) / 840, k);
  const words = '仍需孤独遨游';
  const size = mini ? 23 : 30;
  for (let i = 0; i < words.length; i++) {
    const m = clamp((t - 1190 - i * 94) / 480);
    if (m <= 0) continue;
    const dest = cx + (i - 2.5) * (size + 2);
    const tx = cx + (dest - cx) * ease(m),
      ty = y + 20 * k - 30 * k * Math.sin(m * PI);
    label(words[i], tx, ty, size, m, 600);
    if (m < 1) {
      ctx.fillStyle = tint(0.8 - m * 0.5);
      for (let j = 0; j < 3; j++) ctx.fillRect(tx + j * 6 - 6, ty - j * 4 - 13, 3, 3);
    }
  }
  if (t > 2000) ring(ctx, cx, y + (mini ? 36 : 58), 72 + Math.sin(t / 600) * 9, 4, 0.3, 1);
  helper('轻点再次发声 · 双击回首页');
}
// Local coordinates for the lead whale. Half a second in either direction
// from the crest, with constant gravity between the two water crossings.
export function leapPose(t) {
  const { launch, crest, splash, end } = LEAP;
  const follow = smooth((t - splash) / (end - splash));
  const f = clamp((t - launch) / (splash - launch));
  const press = smooth(t / 185),
    kick = smooth((t - 185) / (launch - 185));
  const dive = press * (1 - kick);
  const lift = 1 - ((t - crest) / (crest - launch)) ** 2;
  const spring = Math.sin(PI * clamp((t - splash) / 375));
  const angle = mix(-0.96, 0.91, f) - 2 * PI * smooth((f - 0.13) / 0.74);
  return {
    x: t < launch ? -103 - 13 * press + 25 * kick : mix(-91 + 116 * f, -63, follow),
    y:
      t < launch
        ? 26 + 18 * press - 44 * kick
        : t < splash
          ? -103 * lift
          : 35 * spring - 12 * follow,
    angle:
      t < launch
        ? 0.16 + 0.26 * press - 1.38 * kick
        : t < splash
          ? angle
          : -2 * PI + 0.91 * (1 - smooth((t - splash) / 230)) - 0.13 * follow,
    squash: 1 - 0.25 * dive + 0.1 * Math.sin(PI * kick) - 0.17 * spring,
    joy: t < launch ? 0.5 : t < splash ? 0.96 : 0.77,
    follow,
    f,
  };
}
function heartSpray(ctx, x, y, k, age) {
  if (age <= 0 || age >= 1) return;
  const spread = ease(age * 1.7);
  const lift = Math.sin(Math.min(1, age * 1.95) * PI * 0.48),
    r = spread * 65 * k;
  for (let i = 0; i < heartCurve.length - 1; i++) {
    const [a, b] = heartCurve[i];
    const xx = x + r * a,
      yy = y + b * r - lift * k * 91;
    const size = Math.max(1, Math.round((3.5 + (i % 3)) * k));
    ctx.fillStyle = tint((1 - smooth((age - 0.5) * 2)) * (0.72 + 0.25 * Math.sin(i * 4)));
    ctx.fillRect(Math.round(xx - size / 2), Math.round(yy - size / 2), size, size);
  }
}
export function pairScene(p, s, elapsed) {
  const { ctx, mini, cx, h } = p;
  const { launch, splash, end } = LEAP;
  const k = mini ? 0.5 : 1,
    unit = mini ? 2 : 4;
  const t = s.confirming ? 0 : elapsed;
  const pose = leapPose(t),
    rest = pose.follow;
  const line = Math.round(h * LEAP_LINE);
  const turn = clamp((t - splash) / (end - splash));
  const fade = 1 - smooth((t - end + 190) / 190);
  const surface = 1 - smooth((t - splash - 380) / 440);
  const x = cx + pose.x * k,
    y = line + pose.y * k;
  // A smaller second whale waits on the far side, then closes the distance
  // as the lead whale surfaces. Both face the shared heart at rest.
  const peer = smooth((t - 155) / 615);
  const peerX = cx + k * mix(163, 58, rest);
  const peerY = line + k * (24 - 31 * peer - 12 * Math.sin(t * 0.008) * peer - 6 * rest);
  whale(ctx, peerX, peerY, mini ? 1 : 3, t * 1.21, {
    flip: true,
    joy: 0.6 + 0.36 * rest,
    angle: 0.18 * peer,
    alpha: (0.37 + 0.63 * peer) * fade,
  });
  if (t >= launch && t < splash) {
    for (let i = 1; i < 8; i++) {
      const earlier = t - i * 35;
      if (earlier < launch) continue;
      const { x: tx, y: ty } = leapPose(earlier);
      const xx = cx + (tx - 25 - i * 3) * k,
        yy = line + (ty + 8 + (i % 3) * 7) * k;
      const size = Math.max(1, Math.round(k * (7 - i * 0.6)));
      ctx.fillStyle = tint(0.72 - i * 0.08);
      ctx.fillRect(Math.round(xx), Math.round(yy), size, size);
    }
    const flight = pose.f;
    for (const d of [-1, 1]) {
      const q = clamp((flight - (d < 0 ? 0.18 : 0.34)) / 0.64);
      if (q <= 0 || q >= 1) continue;
      ctx.save();
      ctx.globalAlpha = Math.sin(q * PI);
      heartAt(
        ctx,
        cx + k * (d * (77 + q * 26) - 22),
        line - k * (55 + q * 90),
        Math.round(k * (d < 0 ? 4 : 6)),
      );
      ctx.restore();
    }
  }
  ctx.save();
  ctx.translate(Math.round(x), Math.round(y));
  ctx.scale(2 - pose.squash, pose.squash);
  whale(ctx, 0, 0, unit, t * (2.1 + 0.4 * (s.energy || 0)), {
    joy: pose.joy,
    angle: pose.angle,
    alpha: (pose.y <= 0 ? 1 : 0.7) * fade,
  });
  ctx.restore();
  water(ctx, cx, line, mini ? 173 : 222, elapsed, k, 1 - rest, 0.86 * surface);
  for (const [event, start] of [
    [launch, -91],
    [splash, 25],
  ]) {
    const q = (t - event) / (event === launch ? 725 : 820);
    if (q < 0 || q > 1) continue;
    const origin = cx + k * start;
    spray(ctx, origin, line, q, k * (event === launch ? 1 : 1.39));
    for (let i = 0; i < 2; i++) {
      const a = clamp((q - i * 0.16) * 1.18);
      if (a > 0 && a < 1)
        ring(
          ctx,
          origin,
          line + 5 * k,
          k * (12 + ease(a) * (140 - 30 * i)),
          k * (3 + 9 * a),
          (1 - a) * 0.84,
          mini ? 1 : 2,
        );
    }
  }
  heartSpray(ctx, cx + 20 * k, line, k, turn);
  if (turn > 0.31) {
    const grow = ease((turn - 0.31) * 3);
    ctx.save();
    ctx.globalAlpha = fade * grow;
    heartAt(ctx, cx, line - k * (36 + 35 * grow), Math.max(1, Math.round(k * (5 + grow))));
    ctx.restore();
  }
}

// The two roles share motion but only the sender can focus an action.
export function sameScene(p, state, t) {
  const { ctx, cx, h, cy, mini: m, label } = p;
  const line = cy - (m ? 5 : 18),
    u = m ? 2 : 4,
    k = m ? 0.55 : 1;
  const beat = 0.5 + 0.5 * Math.sin(t / 370),
    gap = (m ? 49 : 86) + (m ? 4 : 8) * beat;
  label(
    state.demoPeer === 'ai' ? '与 AI 小屿同频了' : '同 频 了',
    cx,
    m ? 19 : 41,
    m ? 19 : 25,
    1,
    600,
  );
  p.glints(cx, line, m ? 95 : 165, t);
  whale(ctx, cx - gap, line + Math.sin(t / 490) * 3, u, t, { joy: 0.62, angle: -0.065 });
  whale(ctx, cx + gap, line + Math.sin(t / 520 + 2) * 3, u, t + 315, {
    flip: true,
    joy: 0.69,
    angle: 0.06,
  });
  icon(ctx, 'heart', cx, line - (m ? 9 : 18), m ? 2 : 3, 0.86 + beat * 0.14);
  for (const d of [-1, 1])
    icon(ctx, 'sun', cx + d * (m ? 17 : 25), line - (m ? 21 : 36) - beat * 4, 1, 0.72);
  water(ctx, cx, line + (m ? 23 : 48), m ? 152 : 199, t, k, 0.48);
  const yy = h - (m ? 26 : 53);
  if (state.role === 'peer') {
    p.wave(cx, yy, t, m ? 1.35 : 1.8, 0.88);
    for (const d of [-1, 1]) p.wave(cx + d * (m ? 43 : 64), yy, t + 440 * d, m ? 0.85 : 1.25, 0.59);
    return;
  }
  const rows =
    state.canContact === true ? state.rows : state.rows?.filter((row) => row.id === 'ask');
  rows?.forEach((row, i) => {
    const x = cx + (i - (rows.length - 1) / 2) * 147,
      active = i === (state.canContact ? state.cursor : 0);
    if (active) p.panel(x - 65, yy - (m ? 17 : 23), 130, m ? 34 : 46, true);
    label(row.label, x, yy, m ? 17 : 20, active ? 1 : 0.69, active ? 610 : 480, 'center', 111);
  });
}

export function personalScene(p, s, t) {
  const { ctx, mini: m, cx, h, label } = p;
  const y = m ? 63 : 136;
  p.glints(cx, y, m ? 83 : 142, t);
  whale(ctx, cx - (m ? 53 : 78), y + Math.sin(t / 510) * 3, m ? 3 : 5, t, { joy: 0.65 });
  icon(ctx, 'heart', cx + (m ? 22 : 38), y - (m ? 20 : 38), m ? 2 : 3, 0.9);
  const right = pixels(ctx, String(s.score), cx + (m ? 40 : 58), y - (m ? 8 : 14), m ? 3 : 5);
  label('分', right + 9, y + (m ? 5 : 9), m ? 15 : 18, 0.85, 550, 'left');
  water(ctx, cx, y + (m ? 31 : 55), m ? 150 : 191, t, m ? 0.55 : 1, 0.35);
  const fy = h - (m ? 27 : 58);
  const line = s.receiptError ? '记录未确认' : s.tip || (s.saved ? '已记录此刻' : '');
  if (line) label(line, cx, m ? 15 : 39, m ? 14 : 19, 0.88);
  s.rows.forEach((row, i) => {
    const x = cx + (i - (s.rows.length - 1) / 2) * 166,
      active = i === s.cursor;
    if (active) p.panel(x - 65, fy - (m ? 18 : 24), 130, m ? 36 : 48, true);
    icon(ctx, row.icon, x - 43, fy, 2, active ? 1 : 0.68);
    label(row.label, x + 13, fy, m ? 16 : 19, active ? 1 : 0.69, active ? 600 : 480, 'center', 91);
  });
}

function letter(ctx, x, y, u, t) {
  const face = [
    '#################',
    '##.............##',
    '#.##.........##.#',
    '#...##.....##...#',
    '#.....##.##.....#',
    '#.......#.......#',
    '#...............#',
    '#...##.....##...#',
    '#.##.........##.#',
    '##.............##',
    '#################',
  ];
  ctx.save();
  ctx.translate(Math.round(x), Math.round(y));
  ctx.rotate(Math.sin(t / 470) * 0.042);
  ctx.fillStyle = '#000';
  ctx.fillRect(-u * 8, -u * 5, 16 * u, 10 * u);
  face.forEach((line, j) => {
    for (let i = 0; i < line.length; i++)
      if (line[i] === '#') {
        ctx.fillStyle = GREEN;
        ctx.fillRect((i - 8) * u, (j - 5) * u, u + 0.1, u + 0.1);
      }
  });
  ctx.restore();
}

// The input deliberately has no dependency on a body, gesture, or clip.
export function incomingLetter(p, s, t) {
  const { ctx, cx, cy, h, label, mini: m } = p,
    k = m ? 0.54 : 1;
  const view = s.step || 'incoming',
    selected = s.cursor === 1 ? 1 : 0;
  if (view === 'dismiss') {
    const d = fade(t, 0, 1550);
    water(ctx, cx, cy + 15, 175, t, k, 0.5);
    if (d < 1)
      whale(ctx, cx + 92 * d, cy + (m ? 65 : 96) * d, m ? 3 : 4, t, {
        angle: d * 0.6,
        alpha: 1 - d,
      });
    return;
  }
  const choice = view === 'choice',
    q = choice ? 0 : view === 'badge' ? 1 : fade(t, 3550, 4650),
    arrive = choice ? 1 : fade(t, 0, 920);
  const x = choice ? cx - 26 : mix(mix(m ? 112 : 116, cx - 25, arrive), cx - 3, q);
  const y = choice ? cy - (m ? 13 : 21) : cy + (m ? 10 : 22) - q * (m ? 7 : 14);
  const u = m ? 3 : 5;
  p.glints(x, y, m ? 75 : 123, t);
  whale(ctx, x, y + Math.sin(t / 461) * 2, u, t, { joy: 0.62, spout: false, angle: -0.055 });
  const h0 = m ? 31 : 54;
  const xx = mix(x + u * 8, 432, q),
    yy = mix(y - h0 - Math.sin(t / 380) * 3, m ? 24 : 40, q);
  const a = choice ? 1 : 1 - q;
  if (a > 0.02) water(ctx, cx, y + (m ? 28 : 49), m ? 156 : 202, t, k, 0.65, a);
  letter(ctx, xx, yy, (m ? 2 : 3) * (1 - q) + 1.6 * q, t);
  icon(
    ctx,
    'dot',
    xx + (m ? 19 : 26) - q * (m ? 1 : 7),
    yy - (m ? 13 : 19) + q * (m ? 0 : 5),
    1.6,
    0.67 + 0.33 * Math.cos(t / 233),
  );
  if (q > 0.8) {
    for (let i = 0; i < 2; i++) {
      ctx.fillStyle = tint(0.56);
      ctx.fillRect(420 - i * 3, yy + 16 + i * 4, 25 + i * 6, 1);
    }
    water(ctx, cx, cy + (m ? 39 : 70), m ? 126 : 173, t, k, 0.35);
  }
  if ((s.preview?.rating ?? s.rating) === 'caution') {
    const left = m ? 62 : 81,
      top = m ? 19 : 33;
    icon(ctx, 'caution', left - 25, top, m ? 1.3 : 1.7);
    label('可能冒犯', left, top, m ? 14 : 17, 1, 600, 'left');
  }
  if (choice) {
    const yy = m ? h - 22 : h - 45;
    for (const [i, str] of ['收下', '婉拒'].entries()) {
      const xx = cx + (i ? 73 : -73);
      if (i === selected) p.panel(xx - 57, yy - (m ? 16 : 22), 114, m ? 32 : 44, true);
      label(str, xx, yy, m ? 17 : 21, selected === i ? 1 : 0.68, 550);
    }
  }
}

export function incomingCall(p, s, t) {
  const { ctx, mini: m, cx, cy, h, label } = p;
  const mode = s.mode === 'local' && s.step === 'talk' ? 'local' : s.step || 'choice',
    selected = s.cursor === 1 ? 1 : 0,
    call = mode === 'talk';
  const k = m ? 0.55 : 1,
    y = cy + (m ? -9 : -28) + 2 * Math.sin(t / 580);
  const heading = {
    choice: s.name ? s.name + '想和你语聊' : '收到语聊邀请',
    accepted: '已同意 · 麦克风已关',
    joining: '正在加入',
    talk: '正在语聊',
    local: '语聊未接通',
    end: '语聊已结束',
  }[mode];
  label(heading, cx, m ? 16 : 38, m ? 18 : 23, 1, 610);
  if (call) {
    const gap = m ? 92 : 116;
    whale(ctx, cx - gap, y, m ? 3 : 4, t, {
      joy: 0.58,
      headset: true,
      sing: 0.35 + 0.32 * Math.sin(t / 100),
    });
    whale(ctx, cx + gap, y, m ? 3 : 4, t + 230, { joy: 0.53, flip: true, headset: true });
    for (let i = -1; i <= 1; i++)
      p.wave(cx + i * (m ? 21 : 27), y, t + i * 120, m ? 0.9 : 1.3, 0.98);
    label(
      String(Math.floor(t / 60000)).padStart(2, '0') +
        ':' +
        String(Math.floor(t / 1000) % 60).padStart(2, '0'),
      cx,
      h - (m ? 24 : 48),
      m ? 17 : 22,
      0.82,
      500,
    );
    return;
  }
  const uy = m ? 3 : 5,
    wy = y + (m ? 6 : 24);
  p.glints(cx, wy - (m ? 6 : 10), m ? 79 : 132, t);
  whale(ctx, cx, wy, uy, t, { joy: 0.7, headset: mode !== 'end' });
  if (mode !== 'end') {
    for (const d of [-1, 1]) p.wave(cx + d * (m ? 88 : 137), wy, t + 300 * d, m ? 1.5 : 2, 0.8);
  }
  const fy = h - (m ? 26 : 53);
  if (mode === 'choice') {
    for (const [i, title] of ['同意', '婉拒'].entries()) {
      const px = cx + (i ? 73 : -73);
      if (selected === i) p.panel(px - 60, fy - (m ? 17 : 22), 120, m ? 34 : 44, true);
      label(title, px, fy, m ? 17 : 21, i === selected ? 1 : 0.73, 550);
    }
  } else if (mode === 'accepted') {
    p.panel(cx - 72, fy - (m ? 17 : 22), 144, m ? 34 : 44, true);
    label('加入语聊', cx, fy, m ? 17 : 20, 1, 600);
  } else if (mode === 'local') label('麦克风已关', cx, fy, m ? 17 : 20, 0.87);
  else water(ctx, cx, fy, 143, t, k, 0.56);
}

export function endingScene(p, s, t) {
  const { ctx, mini: m, cx, cy } = p;
  const q = fade(t, 550, 1220),
    k = m ? 0.52 : 1,
    u = (m ? 2 : 4) + q * (m ? 1 : 2);
  const z = clamp(t / 1160);
  const x = mix(cx - 71 * k, m ? 232 : 226, ease(z));
  const y = cy + 19 * k * (1 - q) - 32 * k * Math.sin(z * PI);
  if (z < 1 && !s.solo) {
    const xx = cx + k * (76 + 273 * ease(z));
    whale(ctx, xx, cy + k * (14 + 129 * z * z), m ? 2 : 3, t, {
      flip: true,
      alpha: (1 - z) ** 1.4,
      angle: 0.1 + z * 0.9,
      joy: 0.51,
    });
    icon(
      ctx,
      'heart',
      cx + 20 * k,
      cy - k * (32 + 80 * ease(z)),
      m ? 2 : 3,
      1 - fade(z, 0.29, 0.78),
    );
  }
  p.glints(x, y, k * 102, t);
  whale(ctx, x, y + 2 * Math.sin(t / 390), u, t, { joy: 0.61, angle: -0.095 * q, sing: q });
  for (let i = 0; i < 3; i++) {
    const f = (t - 127 * i) / 1150;
    if (f < 0 || f > 1) continue;
    ring(ctx, cx + 6, cy + 61 * k, (45 + f * 157) * k, (4 + f * 13) * k, (1 - f) * 0.86, 1.65);
  }
}

import { tint, icon } from './pixel.js';

// One logical lens. Text is measured before drawing, so the native and HTML
// canvas use the same safe margins despite different CJK font metrics.
export function painter(ctx, w, h) {
  const mini = h < 215,
    cx = w / 2,
    cy = h / 2;
  const pad = mini ? 18 : 26;
  function label(text, x, y, size, alpha = 1, weight = 500, align = 'center', max = w - 2 * pad) {
    if (text == null || text === '') return;
    const value = String(text);
    ctx.font = weight + ' ' + size + 'px sans-serif';
    const width = ctx.measureText(value).width;
    if (width > max)
      ctx.font = weight + ' ' + Math.max(10, Math.floor((max * size) / width)) + 'px sans-serif';
    ctx.textAlign = align;
    ctx.textBaseline = 'middle';
    ctx.fillStyle = tint(alpha);
    ctx.fillText(value, Math.round(x), Math.round(y));
  }
  function segment(x1, y1, x2, y2, a = 0.6, width = 1) {
    ctx.beginPath();
    ctx.strokeStyle = tint(a);
    ctx.lineWidth = width;
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  }
  function panel(x, y, width, height, selected = false) {
    // Notched corners and a short solid cursor stay readable in one channel.
    const k = mini ? 4 : 6;
    x = Math.round(x);
    y = Math.round(y);
    width = Math.round(width);
    height = Math.round(height);
    ctx.beginPath();
    ctx.moveTo(x + k, y);
    ctx.lineTo(x + width - k, y);
    ctx.lineTo(x + width, y + k);
    ctx.lineTo(x + width, y + height - k);
    ctx.lineTo(x + width - k, y + height);
    ctx.lineTo(x + k, y + height);
    ctx.lineTo(x, y + height - k);
    ctx.lineTo(x, y + k);
    ctx.closePath();
    ctx.fillStyle = tint(selected ? 0.105 : 0.025);
    ctx.fill();
    ctx.lineWidth = selected ? 2 : 1;
    ctx.strokeStyle = tint(selected ? 1 : 0.4);
    ctx.stroke();
    if (selected) {
      ctx.fillStyle = tint(1);
      ctx.fillRect(x + 5, Math.round(y + height * 0.29), 3, Math.round(height * 0.42));
    }
  }
  function helper(text) {
    label(text, cx, h - (mini ? 16 : 27), mini ? 15 : 17, 0.8);
  }
  function title(text) {
    label(text, cx, mini ? 20 : 43, mini ? 20 : 26, 1, 600);
  }
  function wave(x, y, t, u = 2, a = 1) {
    for (let i = -4; i <= 4; i++) {
      const n = 1 + Math.round((0.5 + 0.5 * Math.sin(i * 0.97 + t / 215)) * (5 - Math.abs(i)));
      ctx.fillStyle = tint(a * (1 - 0.08 * Math.abs(i)));
      ctx.fillRect(Math.round(x + i * 2 * u), Math.round(y) - n * u, u, n * u * 2);
    }
  }
  // Shared by the sender's receipt preview and the peer's closed envelope.
  // A plain letter has no text or positive assessment. Warnings never rely
  // on brightness, timing, or the reader recognizing a symbol alone.
  function mail(rating, x, y, u = 2, compact = false) {
    const caution = rating === 'caution';
    const size = compact ? 17 : mini ? 19 : 22;
    const triangle = compact || mini ? 2 : 3;
    const gap = compact ? 9 : 13;
    const extra = caution ? gap * 2 + triangle * 11 + size * 4 : 0;
    const center = x - extra / 2;
    icon(ctx, 'envelope', center, y, u);
    ctx.fillStyle = '#000000';
    ctx.fillRect(Math.round(center + 4 * u), Math.round(y - 8 * u), u * 7, 7 * u);
    icon(ctx, 'dot', center + 7.5 * u, y - 4.5 * u, u);
    if (caution) {
      const left = center + 10 * u + gap;
      icon(ctx, 'caution', left + triangle * 5.5, y, triangle);
      label('可能冒犯', left + triangle * 11 + gap, y, size, 1, 600, 'left', size * 4.2);
    }
  }
  function glints(x, y, r, t) {
    for (let i = 0; i < 6; i++) {
      const sign = i % 2 === 0 ? 1 : -1;
      const dx = sign * r * (0.82 + (i % 3) * 0.19);
      const dy = r * [-0.25, 0.09, 0.08, -0.31, -0.05, -0.13][i];
      const alpha = 0.3 + 0.33 * (0.5 + 0.5 * Math.sin(t / 530 + i * 7));
      if (i === 0 || i === 3) icon(ctx, 'sun', x + dx, y + dy, mini ? 1 : 2, alpha);
      else {
        ctx.fillStyle = tint(alpha);
        ctx.fillRect(Math.round(x + dx), Math.round(y + dy + 4 * Math.sin(t / 451 + i)), 3, 3);
      }
    }
  }
  return { ctx, w, h, mini, cx, cy, pad, label, segment, panel, helper, title, wave, mail, glints };
}

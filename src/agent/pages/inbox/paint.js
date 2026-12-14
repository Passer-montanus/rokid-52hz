import { drawCourier, drawLetterResponse, drawCallBadge } from '../meet/courier.js';
import { painter } from '../meet/painter.js';
import { icon, whale } from '../meet/pixel.js';
import { messageLines, gestureNames } from '../meet/model.js';

function sealed(p, s, t) {
  const compact = s.phase === 'badge';
  const u = compact ? 2 : p.mini ? 3 : 4;
  const shift = compact ? 0 : Math.round(5 * Math.sin(Math.min(1, t / 530) * Math.PI));
  const y = (compact ? 26 : p.mini ? 37 : 48) - shift;
  if (s.kind === 'voice') {
    drawCallBadge(p.ctx, p.w, p.h, t, compact);
    return;
  }
  // Only the envelope and dot (plus a persistent warning when required).
  // No card, action, name, caption, consent or simulated sound in this state.
  const warning = s.rating === 'caution';
  const margin = warning ? (compact ? 77 : p.mini ? 89 : 103) : 17;
  p.mail(s.rating, p.w - margin - 10 * u, y, u, compact);
}

function decision(p, s, t) {
  const { mini, ctx, w, h, label, panel } = p;
  const isText = s.kind === 'text',
    x = mini ? 353 : 240;
  // Even after opening the envelope, no hint of a gesture or recording.
  drawCourier(ctx, w, h, s.kind, t);
  if (isText && s.preview.rating === 'caution') {
    const left = mini ? 18 : 327;
    icon(ctx, 'caution', left + 12, mini ? 16 : 32, 2);
    label('可能冒犯', left + 31, mini ? 16 : 32, mini ? 16 : 19, 1, 600, 'left');
  }
  label(s.trustedId, x, mini ? 39 : 228, mini ? 22 : 25, 1, 600, 'center', mini ? 211 : 411);
  label(isText ? '同意后查看原话' : '语聊邀请 · 未开麦', x, mini ? 75 : 261, mini ? 16 : 18, 0.82);
  const mid = mini ? 122 : 309,
    bw = mini ? 93 : 130,
    bh = mini ? 37 : 45;
  for (let i = 0; i < 2; i++) {
    const selected = i === s.cursor,
      xx = x + (i === 0 ? -1 : 1) * (mini ? 54 : 78);
    if (selected) panel(xx - bw / 2, mid - bh / 2, bw, bh, true);
    label(
      i === 0 ? (isText ? '拒收' : '拒绝') : '同意',
      xx,
      mid,
      mini ? 19 : 21,
      selected ? 1 : 0.7,
      selected ? 600 : 500,
    );
  }
}

function reading(p, s, now) {
  const { ctx, w, h, cx, mini, label } = p;
  const { text, from } = s.pages[s.page];
  const two = messageLines(text);
  if (s.gesture) {
    drawLetterResponse(ctx, w, h, s.gesture, now - s.gestureAt);
    label(gestureNames[s.gesture], 19, mini ? 28 : 47, mini ? 16 : 18, 0.87, 500, 'left');
  } else {
    label(from === 'sender' ? 'Ta 的来信' : '我的回复', cx, mini ? 36 : 86, mini ? 18 : 23, 0.78);
  }
  if (s.pages.length > 1)
    label(
      s.page + 1 + ' / ' + s.pages.length,
      w - 19,
      mini ? 28 : 47,
      mini ? 15 : 17,
      0.77,
      500,
      'right',
    );
  const y = mini ? 97 : 199,
    dy = mini ? 13 : 18;
  label(two[0], cx, y - (two.length > 1 ? dy : 0), mini ? 20 : 23, 1, 500, 'center', w - 40);
  if (two.length > 1) label(two[1], cx, y + dy, mini ? 20 : 23, 1, 500, 'center', w - 40);
  if (s.hasVoice) {
    const action = s.playing
      ? '停止播放'
      : s.failed
        ? '重试播放'
        : s.synthetic
          ? '播放合成样音'
          : '播放原声 · 声音未经核验';
    const line = mini ? 145 : 291;
    label(action, cx, line, mini ? 16 : 19, 1, 600);
    if (s.playing) p.wave(cx - 64, line, now - s.at, 1.5);
  }
}

function voice(p, s, t) {
  const { ctx, w, h, mini, label } = p,
    x = mini ? 353 : 240;
  drawCourier(ctx, w, h, 'voice', t);
  const waiting = s.phase === 'approved',
    offline = s.mode === 'local';
  label(waiting ? '已同意语聊' : '语聊中', x, mini ? 53 : 244, mini ? 21 : 25, 1, 600);
  label(
    waiting ? (offline ? '轻点加入 · 不开麦' : '请在绑定端主动加入') : '未开麦 · 双击结束',
    x,
    mini ? 104 : 295,
    mini ? 16 : 19,
    0.87,
  );
}

function status(p, s, t) {
  const { mini, ctx, cx, cy, title, label, helper } = p;
  if (s.quiet) return;
  if (s.declining) {
    label('正在确认', cx, cy, mini ? 16 : 19, 0.79);
    return;
  }
  const toggle = ['off', 'idle', 'switch'].includes(s.phase);
  const waiting = ['opening', 'saving', 'answering'].includes(s.phase);
  const retry = ['expired', 'offline'].includes(s.phase);
  const names = {
    opening: '正在查看来信',
    saving: '正在保存',
    answering: '正在确认',
    offline: '暂时无法连接',
    expired: '这次鲸遇已结束',
    locked: '请使用独立接收端',
  };
  if (waiting) whale(ctx, cx, cy - (mini ? 26 : 45), mini ? 1 : 2, t, { joy: 0.28 });
  else if (toggle)
    icon(ctx, 'envelope', cx, cy - (mini ? 25 : 48), mini ? 3 : 5, s.enabled ? 1 : 0.59);
  const text = toggle ? (s.enabled ? '接收配对已开启' : '接收配对已关闭') : names[s.phase];
  label(
    text,
    cx,
    cy + (toggle || waiting || s.mode ? (mini ? 11 : 24) : 0),
    mini ? 21 : 26,
    1,
    600,
  );
  if (s.note) label(s.note, cx, cy + (mini ? 37 : 61), mini ? 14 : 17, 0.76);
  let help = '双击退出';
  if (toggle)
    help =
      '轻点' +
      (s.enabled ? '关闭' : '开启') +
      '接收配对 · ' +
      (s.phase === 'switch' ? '双击收起' : '双击退出');
  if (retry) help = '轻点重新查看 · 双击退出';
  helper(help);
}

export function drawInbox(ctx, w, h, s, now = Date.now()) {
  ctx.clearRect(0, 0, w, h);
  const p = painter(ctx, w, h),
    t = Math.max(0, now - s.at);
  if (s.phase === 'preview' || s.phase === 'badge') sealed(p, s, t);
  else if (s.phase === 'decision') decision(p, s, t);
  else if (s.phase === 'diving') drawLetterResponse(ctx, w, h, 'decline', t, s.origin);
  else if (s.phase === 'letter') reading(p, s, now);
  else if (s.phase === 'approved' || s.phase === 'room') voice(p, s, t);
  else if (s.phase !== 'hidden') status(p, s, t);
  ctx.flush?.();
}

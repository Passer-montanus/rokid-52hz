// Mac wearer. The display, menu controller, gestures, settings and service
// requests are the ones shipped to Ink. Only the hardware ports change.
import { createLens } from '../../agent/pages/meet/lens.js';
import { wearerAPI, practiceLines } from './ports.mjs';
import { drawLens } from '../../agent/pages/meet/hud.js';
import { createSound } from '../../agent/pages/meet/sound.js';

const el = (id) => document.getElementById(id);
const canvas = el('lens'),
  ctx = canvas.getContext('2d'),
  info = el('info');
const session = document.querySelector('meta[name="view-session"]').content;
const api = wearerAPI(location.origin, session);
const voice = practiceLines(() => ({
  question: el('question').value,
  answer: el('answer').value,
  text: el('message').value,
  name: el('name').value,
}));

let state,
  closed = false,
  animation,
  previous = -Infinity,
  pending,
  point;
const sound = createSound();
const lens = createLens({
  api,
  voice,
  sound,
  render(next) {
    // Only this local adapter reads prepared captions. The device keeps its
    // actual voice service and image-consent labels.
    state = next.phase === 'assistant' ? { ...next, captionsOnly: true } : next;
    guide();
  },
  exit() {
    closed = true;
    stop();
    guide();
  },
});
function guide() {
  const phase = state?.phase;
  if (canvas.dataset.phase !== phase) {
    // The two opening lines are a continuation of the same animation.
    if (!(canvas.dataset.phase === 'intro' && phase === 'story')) {
      cancelTap();
      point = null;
    }
  }
  canvas.dataset.phase = phase ?? 'closed';
  canvas.dataset.days = String(state?.daysShown ?? '');
  canvas.dataset.route = state?.route ?? state?.match?.route ?? '';
  canvas.dataset.cursor = String(state?.cursor ?? '');
  const active = closed ? '已关闭' : phase === 'error' ? '请检查连接' : '佩戴中';
  if (el('status').textContent !== active) {
    el('status').textContent = active;
    document.body.dataset.status = closed ? 'off' : phase === 'error' ? 'failed' : 'online';
  }
  const chart = phase === 'frequency';
  const message = closed
    ? '眼镜已关闭。选择「重新打开」继续。'
    : chart
      ? '左右滑动或按 ← →，查看近 7 至 30 天的频率。'
      : phase === 'ready'
        ? '轻点寻找，上滑看数据，下滑进设置。双击返回上一级。'
        : phase === 'found'
          ? '快速交替按 ↑ ↓，或在镜片上往返滑动，直到小鲸跃出水面。'
          : phase === 'preference'
            ? '上下滑动选择，轻点一次保存。'
            : phase === 'ending'
              ? ''
              : '按 ↑ ↓ 切换，回车轻点，退格键返回。只看镜片时按 Esc 还原。';
  if (info.textContent !== message) info.textContent = message;
  for (const [id, arrow, label] of [
    ['prev', chart ? '←' : '↑', chart ? '左滑' : '上滑'],
    ['next', chart ? '→' : '↓', chart ? '右滑' : '下滑'],
  ]) {
    const button = el(id);
    if (button.firstElementChild.textContent !== arrow) {
      button.firstElementChild.textContent = arrow;
      button.lastElementChild.textContent = label;
    }
  }
}
function paint(now) {
  if (document.hidden || closed) return;
  if (state && now - previous >= 1000 / 32) {
    previous = now;
    drawLens(ctx, canvas.width, canvas.height, state, Date.now());
  }
  animation = requestAnimationFrame(paint);
}
function cancelTap() {
  clearTimeout(pending);
  pending = undefined;
}
function stop() {
  cancelTap();
  point = null;
  cancelAnimationFrame(animation);
  lens.hide();
  state = undefined;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
}
function open() {
  if (closed || document.hidden) return;
  cancelAnimationFrame(animation);
  previous = -Infinity;
  lens.open();
  animation = requestAnimationFrame(paint);
}
function send(code, distance) {
  cancelTap();
  if (closed || document.hidden) return;
  lens.press(code, 'key', distance);
}
function tap() {
  if (pending !== undefined) return send('Backspace');
  pending = setTimeout(() => send('Enter'), 245);
}
function clean(active) {
  document.body.classList.toggle('projecting', active);
  el('project').setAttribute('aria-pressed', String(active));
  if (active) canvas.focus();
}
document.querySelector('#partner').addEventListener('click', (e) => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  window.open(e.currentTarget.href, '_blank', 'popup=yes,width=900,height=830,noopener,noreferrer');
});
for (const el of document.querySelectorAll('.buttons button,.size button,#power,#sound')) {
  el.addEventListener('click', () => canvas.focus({ preventScroll: true }));
}
el('project').onclick = () => clean(true);
el('sound').onclick = () => {
  const muted = el('sound').getAttribute('aria-pressed') !== 'true';
  el('sound').setAttribute('aria-pressed', String(muted));
  el('sound').textContent = muted ? '打开音效' : '关闭音效';
  sound.mute(muted);
};
el('power').onclick = () => {
  stop();
  closed = false;
  open();
};
el('tap').onclick = tap;
el('prev').onclick = () => send(state?.phase === 'frequency' ? 'ArrowLeft' : 'ArrowUp');
el('next').onclick = () => send(state?.phase === 'frequency' ? 'ArrowRight' : 'ArrowDown');
el('back').onclick = () => send('Backspace');
for (const button of document.querySelectorAll('[data-height]')) {
  button.onclick = () => {
    canvas.height = Number(button.dataset.height);

    for (const b of document.querySelectorAll('[data-height]'))
      b.setAttribute('aria-pressed', String(b === button));
  };
}
window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
  if (e.key === 'Escape') {
    clean(false);
    canvas.focus({ preventScroll: true });
    return;
  }
  if (e.target.matches('input,textarea,summary')) return;
  if (e.key === 'Enter' && e.target.matches('a,button') && e.target.matches(':focus-visible'))
    return;
  if (!['Enter', 'Backspace', 'ArrowUp', 'ArrowDown', 'ArrowRight', 'ArrowLeft'].includes(e.key))
    return;
  e.preventDefault();
  if (!e.repeat) send(e.key);
});
canvas.addEventListener('pointerdown', (e) => {
  if (!e.isPrimary || e.button !== 0 || closed || document.hidden) return;
  point = { x: e.clientX, y: e.clientY, id: e.pointerId };
  canvas.setPointerCapture(e.pointerId);
});
canvas.addEventListener('pointercancel', () => {
  point = null;
  cancelTap();
});
canvas.addEventListener('pointerup', (e) => {
  if (!point || point.id !== e.pointerId) return;
  const x = e.clientX - point.x,
    y = e.clientY - point.y;
  point = null;
  const d = Math.max(Math.abs(x), Math.abs(y));
  if (d < 10) return tap();
  cancelTap();
  const horizontal = Math.abs(x) > Math.abs(y);
  if (horizontal && state?.phase !== 'frequency') return;
  const travel = d / Math.min(200, canvas.clientHeight * 0.66);
  if (d < 22) return;
  send(
    horizontal ? (x < 0 ? 'ArrowLeft' : 'ArrowRight') : y < 0 ? 'ArrowUp' : 'ArrowDown',
    Math.min(1, travel),
  );
});
document.addEventListener('visibilitychange', () => (document.hidden ? stop() : open()));
window.addEventListener('offline', () => lens.offline());
window.addEventListener('online', () => lens.online());
window.addEventListener('pagehide', stop);
window.addEventListener('pageshow', (e) => {
  if (e.persisted) open();
});
open();

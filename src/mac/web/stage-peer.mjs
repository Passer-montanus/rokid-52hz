import { createSound } from '../../agent/pages/meet/sound.js';
import { stageSession } from './stage-session.mjs';
import { drawStage } from './stage-view.mjs';

const $ = (id) => document.getElementById(id);
const canvas = $('lens');
const context = canvas.getContext('2d', { alpha: false });
const { window: ticket, mode, visible, frequencyHz } = document.documentElement.dataset;
document.documentElement.removeAttribute('data-window');

async function request(visit, path, body, { signal, timeout, keepalive = false } = {}) {
  const post = body !== undefined;
  const deadline = AbortSignal.timeout(
    timeout || (path === '/api/encounter' && post ? 10200 : 3200),
  );
  const result = await fetch(path, {
    method: post ? 'POST' : 'GET',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    keepalive,
    headers: {
      'X-Jingyu-Window': ticket,
      'X-Jingyu-Visit': String(visit),
      ...(post ? { 'Content-Type': 'application/json' } : {}),
    },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  }).catch(() => {
    throw Error('offline');
  });
  if (!result.ok) {
    await result.body?.cancel();
    const code =
      result.status === 410
        ? 'expired'
        : result.status === 400
          ? 'invalid_settings'
          : result.status === 403
            ? 'private'
            : 'service';
    throw Object.assign(Error(code), { status: result.status });
  }
  if (path === '/api/encounter/play') {
    if (
      result.headers.get('content-type') !== 'audio/wav' ||
      result.headers.get('cache-control') !== 'no-store'
    )
      throw Error('clip_unavailable');
    return result.arrayBuffer();
  }
  return result.json();
}

const sound = createSound({ audition: true });
const editor = $('editor'),
  entry = $('entry'),
  power = $('power'),
  hz = $('hz');
const frequency = $('frequency'),
  project = $('project'),
  mute = $('sound');
const keys = [...document.querySelectorAll('[data-key]')];
const sizes = [...document.querySelectorAll('[data-height]')];
let scene,
  raf,
  previous = 0,
  tap,
  drag,
  adjusting = false;
let armed = true,
  activated = false,
  frozen = false;
function focusLens() {
  (editor.hidden ? canvas : entry).focus({ preventScroll: true });
}
function projectOnly(active) {
  document.body.classList.toggle('projecting', active);
  project.setAttribute('aria-pressed', String(active));
  focusLens();
}
function draw() {
  drawStage(context, canvas.width, canvas.height, scene);
}
function animate(now) {
  if (now - previous >= 1000 / 30) {
    previous = now;
    draw();
  }
  raf = requestAnimationFrame(animate);
}
function clearPointer() {
  clearTimeout(tap);
  tap = drag = undefined;
}
const titles = {
  connecting: '正在连接',
  online: '镜片已打开',
  ending: '正在返回',
  closed: '镜片已关闭',
  failed: '连接中断',
};
const normalKeys = '方向键滑动，回车轻点，退格键返回。仅看镜片时按 Esc 退出。';
function render(state, controls) {
  const { status, visible, enabled, actualHz, frequencyHz, busy, warning, onboarded } = controls;
  const online = status === 'online',
    failed = status === 'failed';
  if (scene?.phase !== state?.phase || scene?.step !== state?.step) clearPointer();
  scene = state;
  document.body.dataset.status = status;
  canvas.dataset.phase = scene?.phase || status;
  canvas.dataset.step = scene?.step || '';
  $('status').textContent = titles[status];
  power.textContent = failed ? '重新连接' : status === 'closed' ? '打开镜片' : '关闭镜片';
  $('warning').textContent = warning || '';
  for (const button of keys) button.disabled = !online && !failed;
  const zoom = scene?.phase === 'frequency';
  $('up').textContent = zoom ? '←　左滑' : '↑　上滑';
  $('down').textContent = zoom ? '→　右滑' : '↓　下滑';
  $('up').dataset.key = zoom ? 'ArrowLeft' : 'ArrowUp';
  $('down').dataset.key = zoom ? 'ArrowRight' : 'ArrowDown';
  $('keys').textContent = zoom
    ? '左右拖动调整天数，左右键切换 7、14、30 日。退格键返回。'
    : scene?.phase === 'peerLetter'
      ? '上下键选择操作，左右键翻页，回车确认，双击收起。'
      : scene?.step === 'talk'
        ? '轻点切换静音，双击挂断。'
        : normalKeys;
  $('visible').checked = visible;
  $('receiving').indeterminate = typeof enabled !== 'boolean';
  $('receiving').checked = enabled === true;
  frequency.disabled = $('visible').disabled = busy || !online;
  $('auto').disabled = busy || !online || frequencyHz === null;
  $('receiving').disabled = busy || !online || !onboarded || typeof enabled !== 'boolean';
  $('receiving').title = !onboarded ? '请先完成心动偏好' : '';
  if (!adjusting || !online) {
    if (Number.isFinite(actualHz)) frequency.value = String(actualHz);
    hz.textContent = Number.isFinite(actualHz) ? actualHz.toFixed(1) + ' Hz' : '— Hz';
  }
  const editing = scene?.phase === 'peerReply' || scene?.phase === 'peerName';
  if (editing && editor.hidden) {
    editor.hidden = false;
    $('entry-label').textContent = scene.phase === 'peerName' ? '鲸名' : '回信';
    entry.value = scene.text;
    focusLens();
  } else if (!editing && !editor.hidden) {
    entry.value = '';
    editor.hidden = true;
    if (online) focusLens();
  }
  if (status === 'closed' && !armed) projectOnly(false);
  project.disabled = !online && status !== 'ending';
  draw();
  if (!scene || document.hidden || frozen) {
    cancelAnimationFrame(raf);
    raf = undefined;
  } else if (!raf) raf = requestAnimationFrame(animate);
}
const session = stageSession({
  mode,
  request,
  sound,
  render,
  exit: turnOff,
  visible: visible !== 'false',
  frequencyHz: frequencyHz ? Number(frequencyHz) : null,
});
function turnOff() {
  armed = false;
  clearPointer();
  session.stop();
}
function visibleWindow() {
  return (
    window.top === window &&
    !frozen &&
    !document.prerendering &&
    document.visibilityState === 'visible' &&
    canvas.getBoundingClientRect().width > 0
  );
}
function show() {
  if (!armed || !visibleWindow() || (!activated && !document.hasFocus())) return;
  activated = true;
  if (session.status() === 'closed') session.open();
  else if (session.status() === 'online') session.focus();
}
function pause() {
  clearPointer();
  adjusting = false;
  session.stop();
}
power.onclick = () => {
  if (['closed', 'failed'].includes(session.status())) {
    armed = true;
    activated = true;
    if (visibleWindow()) session.open();
    focusLens();
  } else turnOff();
};
project.onclick = () => projectOnly(true);
mute.onclick = () => {
  const muted = mute.getAttribute('aria-pressed') === 'true';
  sound.mute(muted);
  mute.setAttribute('aria-pressed', String(!muted));
  mute.textContent = muted ? '音效关' : '音效开';
  focusLens();
};
for (const button of sizes)
  button.onclick = () => {
    clearPointer();
    canvas.height = Number(button.dataset.height);
    sizes.forEach((b) => b.setAttribute('aria-pressed', String(b === button)));
    draw();
    focusLens();
  };
for (const button of keys)
  button.onclick = () => {
    clearPointer();
    session.press(button.dataset.key, 'tap');
    focusLens();
  };
frequency.oninput = () => {
  adjusting = true;
  hz.textContent = Number(frequency.value).toFixed(1) + ' Hz';
};
frequency.onchange = () => {
  adjusting = false;
  void session.change('frequencyHz', Number(frequency.value));
};
$('auto').onclick = () => void session.change('frequencyHz', null);
$('visible').onchange = (event) => void session.change('visible', event.target.checked);
$('receiving').onchange = (event) => void session.change('enabled', event.target.checked);
entry.oninput = () => session.edit(entry.value);
$('review').onclick = () => session.press('Enter');
$('cancel').onclick = () => session.press('Backspace');
window.addEventListener('keydown', (event) => {
  if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
  const code = event.code;
  if (code === 'Escape' && document.body.classList.contains('projecting')) {
    event.preventDefault();
    projectOnly(false);
    return;
  }
  if (event.target === entry) {
    if (code !== 'Enter' && code !== 'Escape') return;
    event.preventDefault();
    if (!event.repeat) session.press(code === 'Enter' ? code : 'Backspace');
    return;
  }
  if (event.target.closest?.('button,input')) return;
  if (
    ![
      'ArrowLeft',
      'ArrowRight',
      'ArrowUp',
      'ArrowDown',
      'Enter',
      'Backspace',
      'Escape',
      'Space',
    ].includes(code)
  )
    return;
  event.preventDefault();
  if (!event.repeat) {
    clearPointer();
    session.press(code === 'Escape' ? 'Backspace' : code === 'Space' ? 'Enter' : code);
  }
});
canvas.onpointerdown = (event) => {
  if (!event.isPrimary || event.button !== 0) return;
  focusLens();
  canvas.setPointerCapture(event.pointerId);
  drag = {
    id: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    days: scene?.daysShown,
    scale: 480 / canvas.getBoundingClientRect().width,
  };
};
function move(event) {
  if (!drag || drag.id !== event.pointerId) return;
  const dx = (event.clientX - drag.x) * drag.scale,
    dy = (event.clientY - drag.y) * drag.scale;
  if (Math.max(Math.abs(dx), Math.abs(dy)) > 14) {
    drag.moved = true;
    drag.code =
      Math.abs(dx) > Math.abs(dy)
        ? dx < 0
          ? 'ArrowLeft'
          : 'ArrowRight'
        : dy < 0
          ? 'ArrowUp'
          : 'ArrowDown';
    if (drag.days && Math.abs(dx) > Math.abs(dy)) {
      drag.zoomed = true;
      session.zoom(drag.days - dx / 15);
    }
  }
}
canvas.onpointermove = move;
canvas.onpointercancel = clearPointer;
canvas.onpointerup = (event) => {
  if (!drag || drag.id !== event.pointerId) return;
  move(event);
  const { moved, zoomed, code } = drag;
  drag = undefined;
  if (moved) {
    clearPointer();
    if (!zoomed) session.press(code, 'tap');
  } else if (tap != null) {
    clearPointer();
    session.press('Backspace', 'tap');
  } else {
    tap = setTimeout(() => {
      tap = undefined;
      session.press('Enter', 'tap');
    }, 250);
  }
};
window.addEventListener('focus', show);
window.addEventListener('blur', clearPointer);
window.addEventListener('pagehide', pause);
window.addEventListener('pageshow', show);
window.addEventListener('offline', () => {
  if (armed) session.disconnect();
});
window.addEventListener('online', () => {
  if (armed && visibleWindow() && session.status() === 'failed') session.open();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) pause();
  else show();
});
document.addEventListener('prerenderingchange', show);
document.addEventListener('freeze', () => {
  frozen = true;
  pause();
});
document.addEventListener('resume', () => {
  frozen = false;
  show();
});
show();

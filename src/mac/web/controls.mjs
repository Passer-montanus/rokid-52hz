import { validBody } from './conversation.mjs';

export const root = document.documentElement;
export const { role, mode } = root.dataset;
export const byId = (id) => document.getElementById(id);
export const screen = byId('lens'),
  actions = byId('actions'),
  options = byId('options'),
  hint = byId('hint');
export const size = () => Number(root.dataset.height) || 352;

export function el(tag, text, cls) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (cls) item.className = cls;
  return item;
}
export function button(text, run, cls = '', id) {
  const item = el('button', text, cls);
  item.type = 'button';
  if (id) item.id = id;
  item.onclick = run;
  return item;
}
export function status(phase, label) {
  root.dataset.phase = phase;
  byId('state').textContent = [
    'ended',
    'cancelled',
    'declined',
    'expired',
    'error',
    'offline',
  ].includes(phase)
    ? label
    : '';
  feedback('');
}
export function feedback(message) {
  byId('feedback').textContent = message;
}
export function scene(title, subtitle, style = '') {
  const group = el('div', undefined, 'scene ' + style);
  const sprite = el('div', undefined, 'sprite');
  const whale = el('img');
  whale.src = '/whale.svg';
  whale.alt = '';
  sprite.append(whale, el('i'), el('i'), el('i'));
  group.append(sprite, el('h3', title), el('p', subtitle));
  screen.replaceChildren(group);
  return group;
}
export function input(label, submit, limit) {
  const field = el('input');
  field.placeholder = label;
  field.setAttribute('aria-label', label);
  field.autocomplete = 'off';
  field.spellcheck = false;
  field.addEventListener('input', () => feedback(''));
  // HTML maxlength counts UTF-16 units and can silently truncate a paste.
  // Nickname validation stays separate. Check the original pasted body before
  // a single-line input strips CR/LF, then recheck the whole draft at preview.
  if (limit) field.maxLength = limit * 2;
  else
    field.addEventListener('paste', (event) => {
      const inserted = event.clipboardData?.getData('text/plain');
      if (inserted === undefined) return;
      const candidate =
        field.value.slice(0, field.selectionStart) +
        inserted +
        field.value.slice(field.selectionEnd);
      if (!validBody(candidate)) {
        event.preventDefault();
        feedback('请粘贴单行文字，最多 200 个字符');
      }
    });
  field.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  return field;
}
export async function api(path, data, { signal, timeout = 10000, keepalive = false, ink } = {}) {
  const abort = AbortSignal.timeout(timeout);
  const response = await fetch(path, {
    method: data === undefined ? 'GET' : 'POST',
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
    keepalive,
    headers: {
      'X-Jingyu-View': '1',
      'Content-Type': 'application/json',
      ...(ink ? { 'X-Jingyu-Ink': ink } : {}),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: signal ? AbortSignal.any([signal, abort]) : abort,
  });
  const result = await response.json();
  if (!response.ok) throw Error(result?.error || 'offline');
  return result;
}

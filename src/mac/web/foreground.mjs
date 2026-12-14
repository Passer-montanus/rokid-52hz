import { el, button, screen } from './controls.mjs';

// A small foreground application stays mounted through arrival, folding,
// switches of the receiving permission and polling. Both applications are
// silent, offline examples. Neither uses GPS, a music library or a device.
function sign(kind) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 48 48');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute(
    'd',
    kind === 'music'
      ? 'M17 8h5v25a8 8 0 1 1-5-7V8M17 8l24-5v6l-24 5M36 8h5v21a8 8 0 1 1-5-7Z'
      : 'M7 43V26q0-11 11-11h14l-9-9 5-5 18 18-18 18-5-5 9-10H18q-4 0-4 4v17Z',
  );
  path.setAttribute('fill', 'currentColor');
  svg.append(path);
  return svg;
}

export function foreground() {
  const row = el('div', undefined, 'group apps');
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', '模拟前台应用');
  const views = {};
  let current = 'nav';
  function install(name, title, body) {
    const pane = el('section', undefined, 'foreground ' + name);
    pane.dataset.app = name;
    pane.setAttribute('aria-label', title + '模拟应用');
    const mark = el('div', undefined, 'app-label');
    mark.append(sign(name), el('span', title));
    pane.append(mark, body);
    const tab = button(title, () => show(name), 'link', 'app-' + name);
    row.append(tab);
    views[name] = { pane, tab };
  }

  const route = el('div', undefined, 'route');
  const distance = el('strong', '120 m');
  const destination = el('span', '右转进入海湾路');
  let next = false;
  const direction = sign('nav');
  const turn = button(
    '下一路口',
    () => {
      next = !next;
      direction.classList.toggle('left', next);
      distance.textContent = next ? '380 m' : '120 m';
      destination.textContent = next ? '左转前往观星台' : '右转进入海湾路';
    },
    'app-action',
    'next-turn',
  );
  const detail = el('div');
  detail.append(distance, destination);
  route.append(direction, detail, turn);
  install('nav', '导航', route);

  const track = el('div', undefined, 'track');
  const record = el('div', undefined, 'record');
  record.append(sign('music'));
  const info = el('div');
  const bars = el('div', undefined, 'equalizer');
  bars.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 19; i++) {
    const bar = el('i');
    bar.style.setProperty('--step', String((5 * i) % 11));
    bars.append(bar);
  }
  info.append(el('strong', '潮起时'), bars);
  const toggle = button(
    '暂停',
    () => {
      const hold = track.classList.toggle('paused');
      toggle.textContent = hold ? '继续' : '暂停';
    },
    'app-action',
    'play-demo',
  );
  toggle.title = '只演示播放状态，不播放音乐';
  track.append(record, info, toggle);
  install('music', '音乐', track);
  function show(name = current) {
    current = name;
    if (!screen.querySelector('.foreground')) screen.replaceChildren();
    for (const [id, { pane, tab }] of Object.entries(views)) {
      const active = id === current;
      tab.setAttribute('aria-pressed', String(active));
      pane.hidden = !active;
      if (!pane.isConnected) screen.prepend(pane);
    }
  }
  function enable(value) {
    for (const { tab } of Object.values(views)) tab.disabled = !value;
  }
  return { row, show, enable };
}

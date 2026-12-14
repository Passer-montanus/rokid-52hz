import {
  root,
  role,
  mode,
  screen,
  actions,
  options,
  hint,
  byId,
  el,
  button,
  scene,
  status,
  size,
} from './controls.mjs';

const sender = role === 'sender';
const replay = mode === 'agora' && root.dataset.source === 'public-replay';
byId('letter').textContent = sender ? 'A' : 'B';
byId('title').textContent = mode === 'agora' ? '鲸遇 · Mac 接收端' : sender ? '发起端' : '接收端';
if (replay) byId('title').after(el('span', '公开样本', 'replay-label'));
const embedded = window.parent !== window;
if (!embedded) {
  root.classList.add('single');
  if (mode === 'local') byId('title').textContent += ' · 本机模拟';
  const help = button(
    mode === 'agora' ? '帮助' : '玩法',
    () => {
      root.dataset.help = root.dataset.help === 'yes' ? 'no' : 'yes';
      help.setAttribute('aria-expanded', String(root.dataset.help === 'yes'));
    },
    'link',
    'help',
  );
  help.setAttribute('aria-expanded', 'false');
  byId('power').before(help);
}
let port,
  retired = false,
  epoch = 0;
const power = byId('power');
function exit() {
  if (retired) return;
  retired = true;
  epoch++;
  port?.close();
  port = null;
  status('closed', '已退出');
  scene('已退出', '本端已停止轮询和播放');
  actions.replaceChildren(button('重新打开', open, 'primary', 'reopen'));
  hint.textContent = '';
  options.replaceChildren();
  power.hidden = true;
}
async function open() {
  const ticket = ++epoch;
  retired = false;
  power.hidden = false;
  power.onclick = exit;
  status('boot', '连接中');
  hint.textContent = '';
  actions.replaceChildren();
  try {
    const init = sender ? (await import('./sender.mjs')).sender : (await import('./peer.mjs')).peer;
    const personal = mode === 'agora' ? (await import('./personal.mjs')).personalPanel : null;
    if (retired || ticket !== epoch) return;
    port = init(exit, personal);
    port.open();
  } catch {
    if (retired || ticket !== epoch) return;
    port?.close();
    status('error', '加载失败');
    scene('暂时无法打开', mode === 'agora' ? '请检查接收端连接和授权' : '请确认本机演示仍在运行');
    actions.replaceChildren(button('重新载入', () => location.reload(), 'primary'));
  }
}
window.addEventListener('pagehide', exit);
window.addEventListener('offline', () => port?.offline());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) port?.suspend();
});
if (embedded) {
  // The frame owner can only select a logical display size. It has no access
  // to the controls, content, approval state, or media of either role.
  window.addEventListener('message', (event) => {
    if (
      event.source !== window.parent ||
      event.data?.type !== 'screen' ||
      ![168, 352].includes(event.data.height)
    )
      return;
    root.dataset.help = event.data.help === true ? 'yes' : 'no';
    if (size() === event.data.height) return;
    root.dataset.height = String(event.data.height);
    port?.resize();
  });
  new ResizeObserver(() => {
    window.parent.postMessage(
      { type: 'height', value: Math.ceil(document.body.getBoundingClientRect().height) },
      '*',
    );
  }).observe(document.body);
}
if (mode === 'agora') document.title = '鲸遇 · Mac 接收端' + (replay ? ' · 公开样本' : '');
void open();

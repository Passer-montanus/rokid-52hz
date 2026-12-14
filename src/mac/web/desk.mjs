const frames = [...document.querySelectorAll('iframe')];
const sizes = [...document.querySelectorAll('[data-height]')];
let height = 352;
const help = document.querySelector('#help'),
  guide = document.querySelector('#guide');
help.onclick = () => {
  guide.hidden = !guide.hidden;
  help.setAttribute('aria-expanded', String(!guide.hidden));
  frames.forEach(resize);
};
function resize(frame) {
  frame.contentWindow.postMessage(
    { type: 'screen', height, help: !guide.hidden },
    new URL(frame.src).origin,
  );
}
for (const frame of frames) frame.addEventListener('load', () => resize(frame));
for (const item of sizes)
  item.onclick = () => {
    height = Number(item.dataset.height);
    for (const other of sizes) other.setAttribute('aria-pressed', String(other === item));
    frames.forEach(resize);
  };
window.addEventListener('message', (e) => {
  const frame = frames.find(
    (f) => e.source === f.contentWindow && e.origin === new URL(f.src).origin,
  );
  if (!frame || e.data?.type !== 'height' || !Number.isFinite(e.data.value)) return;
  frame.style.height = Math.max(250, Math.min(1500, e.data.value)) + 'px';
});

// Reproducible single-file preview. Only the test harness supplies fake text,
// captions and interaction phases. It never imports the server or real peer.
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const candidate = new URL('../../handoff/小屿预览.html', import.meta.url);
const previewBar =
  '<nav aria-label="离线候选场景"><b>离线预览 · 合成内容</b>' +
  ['待机', '来信', '语聊', '结束', '异常']
    .map((label, i) => '<button type="button" data-demo="' + i + '">' + label + '</button>')
    .join('') +
  '</nav>';
const previewStyle = [
  'nav{display:flex;align-items:center;justify-content:center;gap:9px;flex-wrap:wrap;padding:14px 12px 0;color:#b4cbd4}',
  'nav b{font-size:14px;font-weight:500;margin-right:10px}',
  'nav button{border:1px solid #3c5964;color:#cee1e8;border-radius:10px;background:#102832;padding:7px 16px;font-size:15px}',
  'nav button[aria-pressed=true]{background:#96e8d0;color:#0b3030;border-color:#96e8d0}',
  'nav button:disabled{opacity:.5}',
  'main{padding-block:18px}.surface{min-height:clamp(480px,66svh,800px)}',
].join('\n');

function demonstration() {
  const choices = [...document.querySelectorAll('nav button')];
  let mode = 1;
  let start = Date.now() - 3300;
  let enabled = true;
  function sync() {
    choices.forEach((button, i) => {
      button.disabled = !enabled;
      button.setAttribute('aria-pressed', String(enabled && i === mode));
    });
  }
  const sender = (text) => ({ role: 'sender', text });
  const peer = (text) => ({ role: 'peer', text });
  const reload = mountAiPeerPanel(async (next) => {
    if (typeof next === 'boolean') {
      enabled = next;
      mode = 0;
      sync();
    }
    const elapsed = Date.now() - start;
    const state = {
      enabled,
      phase: 'idle',
      incoming: false,
      outgoing: false,
      messages: [],
      captions: [],
      expiresAt: null,
    };
    if (!enabled || mode === 0) return state;
    if (mode === 4) return { ...state, phase: 'error' };
    if (mode === 3 || elapsed >= 90000) return { ...state, phase: 'ended' };
    state.expiresAt = start + 90000;
    if (mode === 1) {
      state.phase = elapsed < 950 ? 'unread' : elapsed < 2850 ? 'writing' : 'text';
      if (state.phase !== 'unread') state.messages.push(sender('第一次见面，能和你打个招呼吗？'));
      if (state.phase === 'text') state.messages.push(peer('当然，我是小屿。很高兴遇见你！'));
    } else {
      state.phase = elapsed < 950 ? 'invited' : elapsed < 2100 ? 'joining' : 'voice';
      if (state.phase === 'voice') {
        state.incoming = true;
        state.outgoing = elapsed >= 4200;
        if (elapsed >= 2700) state.captions.push(sender('去海边的话，你会带什么？'));
        if (elapsed >= 4200) state.captions.push(peer('带一副耳机，留一边听海浪。'));
      }
    }
    return state;
  });
  sync();
  choices.forEach((button, i) =>
    button.addEventListener('click', () => {
      mode = i;
      start = Date.now();
      sync();
      reload();
    }),
  );
}

export async function buildPreview() {
  const asset = (suffix) => readFile(new URL('../mac/web/ai-peer.' + suffix, import.meta.url), 'utf8');
  const [html, css, module] = await Promise.all(['html', 'css', 'mjs'].map(asset));
  const ui = module.slice(0, module.indexOf('const proof ='));
  if (!ui.includes('function mountAiPeerPanel') || ui.includes('fetch(')) throw Error('preview_boundary');
  const result = html
    .replace(
      /<meta name="jingyu-panel"[^>]*>/,
      "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'\">",
    )
    .replace('<title>鲸遇 · AI 小屿</title>', '<title>鲸遇 · AI 小屿 · 离线预览</title>')
    .replace(/<link rel="stylesheet"[^>]*>/, () => '<style>\n' + css + previewStyle + '\n</style>')
    .replace(/<script type="module" src="\/ai-peer\.mjs"><\/script>/, '')
    .replace('<main>', previewBar + '\n    <main>')
    .replace(
      '</body>',
      () => '<script type="module">\n' + ui + '\n(' + demonstration.toString() + ')();\n</script>\n</body>',
    );
  if (/@@VIEW@@|\/api\/|<script[^>]* src=|<link rel=|fetch\(|WebSocket|\.innerHTML/.test(result))
    throw Error('preview_boundary');
  return result;
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url &&
  process.argv[2] === '--write'
)
  await writeFile(candidate, await buildPreview());

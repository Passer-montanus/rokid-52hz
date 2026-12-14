// Keep this one-page rehearsal in sync with the reviewed key handlers and HUD.
// Only the offline adapter is included, never a bundle config or live endpoint.
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { buildCandidate } from '../lens-preview/candidate.mjs';
export async function buildRehearsal() {
  const file = await buildCandidate();
  const clip = (from, to) => {
    const start = file.indexOf(from),
      end = file.indexOf(to, start);
    if (start < 0 || end < 0) throw Error('review_source_changed');
    return file.slice(start, end);
  };
  const core = clip('const lib={};', '// No device, network, media or storage APIs');
  const shortcuts = clip('canvas.onclick = (event)', 'async function tick(ms)');
  const hints = clip('const demoHints = {', "let mode = 'solo'");
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; form-action 'none'">
<title>鲸遇 · 单人演示练习</title>
<style>
:root{color-scheme:light dark;--fg:var(--foreground,CanvasText);--sub:var(--muted-foreground,GrayText);--line:var(--border,ButtonBorder);--soft:var(--secondary,ButtonFace);--curve:var(--radius,10px)}
*{box-sizing:border-box}
body{margin:0;color:var(--fg);font:14px/1.55 var(--font-sans,-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif)}
main{max-width:760px;margin:auto}
nav,.row,.keys{display:flex;gap:6px;align-items:center;flex-wrap:wrap}
nav{margin-bottom:14px}
.row{justify-content:space-between;gap:8px}
button{border:1px solid var(--line);border-radius:calc(var(--curve)*.8);color:inherit;background:transparent;padding:6px 11px;cursor:pointer;white-space:nowrap;font:inherit;font-size:13px;transition:background .12s}
button:hover{background:var(--soft)}
button[aria-pressed=true]{background:var(--fg);border-color:var(--fg);color:var(--background,Canvas);font-weight:600}
button:focus-visible{outline:2px solid var(--ring,Highlight);outline-offset:2px}
#glass{background:var(--code-background,CanvasText);border-radius:var(--curve);padding:16px;display:grid;place-items:center;min-width:0}
canvas{display:block;cursor:pointer;image-rendering:pixelated;width:min(100%,480px);height:auto;background:black;border-radius:4px}
.content{display:grid;grid-template-columns:minmax(0,2.05fr) minmax(165px,1fr);gap:18px;align-items:start}
.keys{display:grid;grid-template-columns:repeat(4,1fr);margin-top:10px}
.keys button{min-width:0;font-size:14px;padding:8px 3px}
.keys button[data-key=Enter]{background:var(--primary,Highlight);color:var(--primary-foreground,HighlightText);border-color:transparent;font-weight:600}
strong{font-size:16px}
small{color:var(--sub);font-size:12px}
p{margin:6px 0 12px;line-height:1.65;font-size:13px}
aside{min-width:0}
#size{padding:3px 6px;font-size:12px}
#choices{display:grid;gap:5px}
#choices button{white-space:normal;text-align:left;display:flex;justify-content:space-between;align-items:center;gap:6px}
footer{margin-top:12px;line-height:1.4}
@media(max-width:559px){.content{grid-template-columns:1fr;gap:12px}nav{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:4px;margin-bottom:10px}nav button{padding:5px 8px;font-size:12px}#choices{grid-template-columns:repeat(2,minmax(0,1fr))}p{margin-bottom:8px}}
</style></head><body>
<main>
<nav aria-label="从这里开始练习" id="routes"></nav>
<div class="content">
<section>
 <div id="glass"><canvas id="lens" width="480" height="168" aria-label="鲸遇镜片，可直接点击选项"></canvas></div>
 <div class="keys" id="keys"><button data-key="ArrowUp">↑ 上滑</button><button data-key="Enter">轻点</button><button data-key="ArrowDown">↓ 下滑</button><button data-key="Backspace">双击</button></div>
</section>
<aside aria-live="polite">
 <div class="row"><strong id="phase"></strong><button id="size" title="切换镜片尺寸">480 × 168</button></div>
 <p id="hint"></p><div id="choices"></div>
</aside>
</div>
<footer><small>镜片操作练习 · 离线示例，开关和对话只在这里生效</small></footer>
</main>
<script>
${core}
${hints}
const $=id=>document.getElementById(id),canvas=$('lens'),context=canvas.getContext('2d');
const modelState={selected:'minimax'};
let scene,locked=false,last='',lastPixel=0;
const routes=[['home','首页'],['choose','同频演示'],['reply','查看回信'],['invite','语聊邀请'],['settings','设置'],['voiceModel','语音模型']];
function render(){
 const p=scene.app.view();
 lib.hud.drawLens(context,480,canvas.height,p,scene.clock.now());
 const sig=[p.phase,p.title,p.cursor,p.tip,p.modelLabel,p.at].join('|');
 if(sig===last)return;
 last=sig;
 const current=({ready:'home',text:'reply',interact:'choose',compose:'choose',pending:'invite',approved:'invite',room:'invite'})[p.phase]||p.phase;
 for(const b of $('routes').children)b.setAttribute('aria-pressed',String(b.dataset.target===current));
 $('phase').textContent=names[p.phase]||p.title||'鲸遇';
 const helper={ready:'轻点寻找，下滑进入设置，上滑查看数据。',choose:'上滑一次选中「同频演示」，轻点与小屿配对。',interact:'默认选中「发送文字」。下滑一项可邀请小屿实时聊天。',tone:'下滑跳过动作，再轻点确认送出。',review:'核对内容，轻点继续。',confirmLetter:'轻点确认送出。',settings:'上滑两次到「语音模型」。轻点查看，再滑动选择。',voiceModel:'勾号表示已选。轻点确认，鲸遇和小屿下次对话生效。',room:'这是离线演练。双击挂断，返回菜单。'};
 if(p.phase==='settings' && p.rows?.[p.cursor]?.id==='voiceModel')helper.settings='轻点查看语音模型，双击回到首页。';
 if(p.phase==='choose' && p.rows?.[p.cursor]?.id==='demo')helper.choose='轻点模拟附近配对。进入后可以写信或邀请语聊。';
 $('hint').textContent=p.tip||helper[p.phase]||demoHints[p.phase]||descriptions[p.phase]||'按镜片提示操作，双击返回上一级。';
 $('choices').replaceChildren();
 for(const [i,row] of (p.rows||[]).entries()){
   const b=document.createElement('button');
   b.textContent=row.label;
   if(i===p.cursor)b.setAttribute('aria-pressed','true');
   b.onclick=()=>run(()=>scene.select(i));
   $('choices').append(b);
 }
}
async function run(task){if(locked)return;locked=true;try{await task();await scene.clock.advance(0);render()}finally{locked=false}}
function send(code){
 // Frame ticks already advance the clock. A swipe is not an extra tap delay.
 return run(()=>scene.app.view().phase==='found'&&code.startsWith('Arrow')
   ?scene.app.press(code):scene.press(code));
}
function jump(target){return run(async()=>{
 scene?.app.hide();
 scene=rehearsal(lib.lens.createLens,{mode:'demo',modelState,margin:1,replay:true});
 last='';
 await scene.jump(target);
})}
for(const [target,label] of routes){
 const b=document.createElement('button');b.textContent=label;b.dataset.target=target;b.onclick=()=>jump(target);$('routes').append(b);
}
for(const b of $('keys').children)b.onclick=()=>send(b.dataset.key);
$('size').onclick=()=>{canvas.height=canvas.height===168?352:168;$('size').textContent='480 × '+canvas.height;render()};
${shortcuts}
async function tick(ms){
 if(!locked&&ms-lastPixel>75){
  const delta=Math.min(200,Math.round(ms-lastPixel));lastPixel=ms;
  await run(()=>scene.clock.advance(delta));
 }
 requestAnimationFrame(tick);
}
window.addEventListener('pagehide',()=>scene?.app.hide());
jump('voiceModel').then(()=>requestAnimationFrame(tick));
</script></body></html>`;
  return html;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  await writeFile(
    new URL('../../handoff/单人演示练习.html', import.meta.url),
    await buildRehearsal(),
    { mode: 0o644 },
  );

// Capture states from the shipping controller and time the same drawLens
// call used by Ink. No service, camera, microphone, storage or remote assets.
import { mkdir, writeFile } from 'node:fs/promises';
import { createLens, ENDING_MS } from '../src/agent/pages/meet/lens.js';
import { createStageWearable } from '../src/server/whale-stage-wearable.mjs';
import { rehearsal } from '../src/lens-preview/rehearsal.mjs';
import { drawingBundle } from '../src/lens-preview/build.mjs';

const root = new URL('../交付/', import.meta.url);
const now = Date.UTC(2026, 11, 12, 14);
const source = createStageWearable({ role: 'sender', startAt: now }).read(now);
const states = {};
function capture(k, state) {
  const data = structuredClone(state);
  if (data.match) delete data.match.matchId;
  if (data.gesture) {
    data.gesture.at -= state.at;
    data.gesture.started -= state.at;
  }
  delete data.frameAt;
  delete data.at;
  if (data.sample) {
    data.sample = { sampledAt: now, bpm: source.live.heartRateBpm, steps: source.live.steps };
    const p = source.portrait;
    data.history = {
      ...data.history,
      days: p.days,
      historyHz: p.historyHz,
      trend: p.trendHz,
      frequency: p.frequencyHz,
      band: { ...data.history.band, days: p.band.days },
      rest: p.restingBpm,
      sleep: p.sleepHours,
    };
  }
  states[k] = data;
}
const one = rehearsal(createLens, { mode: 'nearby', wearable: true, firstVisit: true });
await one.jump('first');
capture('intro', one.app.view());
await one.clock.advance(5000);
capture('wheel', one.app.view());
await one.press('Enter');
capture('saved', one.app.view());
const scene = rehearsal(createLens, { mode: 'nearby', wearable: true, margin: 18 });
for (const k of ['home', 'data', 'frequency', 'settings', 'found']) {
  await scene.jump(k);
  capture(k, scene.app.view());
}
for (let i = 0; i < 6; i++) {
  await scene.press(i % 2 ? 'ArrowDown' : 'ArrowUp');
  capture('stroke' + (i + 1), scene.app.view());
}
await scene.clock.advance(2400);
capture('pair', scene.app.view());
await scene.press('Backspace');
capture('end', scene.app.view());
Object.assign(states, {
  search: { phase: 'search', real: true, wearable: true, capturing: true, following: true },
  ask: { phase: 'assistant', real: true, wearable: true, captionsOnly: true, route: 'personal' },
  together: { phase: 'interact', real: true, role: 'peer' },
  mail: { phase: 'incomingLetter', step: 'incoming', rating: 'friendly', cursor: 0 },
  voice: { phase: 'incomingCall', step: 'choice', cursor: 0 },
});
if (
  states.end.phase !== 'ending' ||
  states.pair.phase !== 'interact' ||
  states.saved.phase !== 'welcome' ||
  states.stroke6.phase !== 'pair'
)
  throw Error('controller_changed');
const page = `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">
<title>鲸遇 · 镜片回放</title>
<style>
:root{color-scheme:light dark;--ink:var(--foreground,CanvasText);--weak:var(--muted-foreground,GrayText);--line:var(--border,color-mix(in srgb,CanvasText 16%,transparent));--tint:var(--secondary,color-mix(in srgb,CanvasText 7%,transparent));--round:var(--radius,10px)}
*{box-sizing:border-box}
body{margin:0;color:var(--ink);font:14px/1.55 var(--font-sans,-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif)}
main{max-width:728px;margin:auto}
section{display:grid;grid-template-columns:minmax(0,480px) minmax(170px,1fr);gap:18px;align-items:center}
figure{margin:0;background:black;border-radius:var(--round);overflow:hidden;aspect-ratio:480/352;display:grid;place-items:center}
canvas{width:100%;height:auto;display:block}
nav{display:grid;grid-template-columns:1fr 1fr;gap:5px}
button{cursor:pointer;color:inherit;border:1px solid var(--line);border-radius:calc(.8 * var(--round));font:inherit;background:transparent;padding:7px 4px;line-height:1.4;white-space:nowrap;display:flex;gap:6px;align-items:center;justify-content:center}
nav button{font-size:13px}nav b{font:11px var(--font-mono,monospace);opacity:.65;font-weight:500}
button:hover{background:var(--tint)}
button:focus-visible{outline:2px solid var(--ring,currentColor);outline-offset:1px}
button[aria-pressed=true]{color:var(--primary-foreground,HighlightText);background:var(--primary,Highlight);border-color:transparent}
output{display:block;font-size:14px;margin-bottom:12px;font-weight:570}
footer{display:flex;justify-content:space-between;align-items:center;gap:10px;font-size:13px;padding-top:12px}
footer div{display:flex;gap:6px}
footer button{font-size:13px;padding:6px 10px}footer span{color:var(--weak)}
@media(max-width:615px){main{max-width:480px}section{display:block}nav{grid-template-columns:repeat(4,1fr)}nav button{font-size:12px;padding:7px 2px;gap:3px}nav b{font-size:10px}output{margin:9px 0}footer{padding-top:9px;gap:6px}footer span{font-size:12px}footer button{font-size:12px;padding:6px 9px}}
</style></head>
<body><main>
<section><figure><canvas id="glass" width="480" height="352" aria-label="鲸遇眼镜画面"></canvas></figure>
<aside><output id="scene" aria-live="polite"></output><nav id="pages" aria-label="镜片页面"></nav></aside></section>
<footer><span id="role">我的眼镜</span><div><button id="again">重播</button><button id="pause">暂停</button><button id="height">切换短屏</button></div></footer>
</main>
<script>
(()=>{
${await drawingBundle({ senderOnly: true })}
const s=${JSON.stringify(states, (_, value) => (value === '小屿' ? '听潮' : value)).replaceAll('<', '\\u003c')};
const reference=${now},endMs=${ENDING_MS};
const names=['鲸游','偏好','首页','数据','设置','寻找','鲸跃','问答','同频','来信','语聊','回游'];
const titles=['小鲸对你说','你期待遇见谁？','向海而歌','今日与近 30 日','我的设置','海浪取景','滑动，直到鲸跃','问问鲸遇','两只鲸的相遇','小鲸送信','语聊邀请','涟漪散去，游回首页'];
const el=id=>document.getElementById(id),c=el('glass'),ctx=c.getContext('2d');
let index=11,origin=performance.now(),paused=false,at=0,animation;
function stateFor(i,t){
  const now=reference+t;
  function read(key,age=t,extra={}){
    const state={...s[key],at:now-age,...extra};
    if(state.sample)state.sample={...state.sample,sampledAt:now};
    if(state.gesture)state.gesture={...state.gesture,at:state.at+state.gesture.at,started:state.at+state.gesture.started};
    return state;
  }
  switch(i){
    case 0:return t<5000?read('intro'):read('wheel',t-5000);
    case 1:return t<2000?read('wheel'):t<4000?read('saved',t-2000):read('home',t-4000);
    case 2:return read('home');
    case 3:return t<1800?read('data'):read('frequency',t-1800,{daysShown:t<4000?7:t<5900?14:30});
    case 4:return read('settings');
    case 5:return read('search');
    case 6:{
      if(t<600)return read('found');
      const k=Math.min(6,1+Math.floor((t-600)/230));
      if(k<6)return read('stroke'+k,t-370);
      if(t<1750+2050)return read('stroke6',t-1750);
      return read('pair',t-3800);
    }
    case 7:{
      const question='我在书展，怎么开口？',answer='问问看，“你手里那本书好看吗？”';
      return read('ask',t,{transcript:t<1430?question:answer,question,answer:t>=1430,captionAt:reference+(t<1430?0:1430)});
    }
    case 8:return read('together');
    case 9:return read('mail');
    case 10:return read('voice');
    default:return t<endMs?read('end'):read('home',t-endMs);
  }
}
function draw(t){
  const state=stateFor(index,t);
  lib.hud.drawLens(ctx,480,c.height,state,reference+t);
}
function paint(ms){
  if(paused)return;
  const t=Math.max(0,ms-origin);
  if(t-at>31){at=t;draw(t)}
  animation=requestAnimationFrame(paint);
}
function choose(i){
  index=i;at=0;origin=performance.now();paused=false;el('pause').textContent='暂停';
  el('scene').textContent=titles[i];
  el('role').textContent=(i>=8&&i<11?'对方眼镜':'我的眼镜')+' · 480 × '+c.height;
  [...el('pages').children].forEach((b,k)=>b.setAttribute('aria-pressed',String(i===k)));
  cancelAnimationFrame(animation);draw(0);animation=requestAnimationFrame(paint);
}
names.forEach((name,i)=>{
  const b=document.createElement('button'),number=document.createElement('b');
  b.title=titles[i];number.textContent=String(i+1).padStart(2,'0');
  b.append(number,name);b.onclick=()=>choose(i);el('pages').append(b);
});
el('again').onclick=()=>choose(index);
el('height').onclick=()=>{c.height=c.height===168?352:168;el('height').textContent=c.height===168?'切换标准屏':'切换短屏';choose(index)};
el('pause').onclick=()=>{paused=!paused;el('pause').textContent=paused?'继续':'暂停';if(!paused){origin=performance.now()-at;animation=requestAnimationFrame(paint)}else cancelAnimationFrame(animation)};
choose(11);
})();
</script></body></html>`;
await mkdir(root, { recursive: true });
await writeFile(new URL('鲸遇-v0.3.0-镜片回放.html', root), page);

import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as wait} from 'node:timers/promises';
import {createPlayback,createReader} from '../agent/pages/meet/output.js';

const final=(id,text)=>({id,text,role:'assistant',status:'final'});
test('只朗读助手回复，不念用户的话，最终稿的重复快照只读一次',()=>{
  const spoken=[];
  const reader=createReader(t=>spoken.push(t));
  reader.accept({...final('a','想和 Ta 聊什么？'),status:'in-progress'});
  reader.accept(final('a','想和 Ta 聊什么？'));
  reader.accept(final('a','想和 Ta 聊什么？'));
  reader.accept({...final('u','我说的话不应被念出。'),role:'user'});
  reader.accept(final('a','不应重播之前的回合。'));
  reader.accept(final('b','你喜欢哪一种胶片？'));
  assert.deepEqual(spoken,['想和她聊什么？','你喜欢哪一种胶片？']);
  reader.close();
});
test('没有最终标记时只处理稳定的完整短句，打断、离开与半句话都不会晚播',async()=>{
  const spoken=[];
  const reader=createReader(t=>spoken.push(t),8);
  const pending=(id,text)=>({...final(id,text),status:'in-progress'});
  reader.accept(pending('a','半句'));
  await wait(18);
  reader.accept(pending('b','已经打断。'));
  reader.accept({...final('b','已经打断。'),status:'interrupted',interrupted:true});
  await wait(18);
  reader.accept(pending('c','等到完整句。'));
  await wait(18);
  reader.accept(final('c','等到完整句。'));
  reader.accept(pending('d','不会再念。'));
  reader.close();
  await wait(18);
  assert.deepEqual(spoken,['等到完整句。']);
});
function fixture(){
  const events=[];
  const voice={
    setSpeakerMuted(v){events.push(['speaker',v]);},
    setMicrophoneMuted(v){events.push(['mic',v]);}
  };
  const args={voice,report:v=>events.push(v),state:v=>events.push(['speaking',v]),
    Utterance:class {constructor(text){this.text=text;}},
    direct:text=>{events.push(['direct',text]);return 'tts';}};
  return {events,args};
}
test('音频到齐后才播放，播报期间关闭上行，完成后恢复。退出释放播放器',async()=>{
  const {events,args}=fixture();
  const completion=Promise.withResolvers();
  const task={finished:completion.promise,state:'running'};
  class Player {
    currentTime=0;duration=1;paused=false;
    play(){events.push('play');this.currentTime=1;}
    stop(){events.push('stop');}
    destroy(){events.push('destroy');}
  }
  const output=createPlayback({...args,engine:{synthesize:async()=>task},Player});
  const pending=output.play('你好。');
  await wait(10);assert.ok(!events.includes('play'));
  task.state='completed';completion.resolve({duration:1});
  await pending;await wait(180);
  assert.deepEqual(events.filter(Array.isArray).filter(e=>e[0]==='mic'),[['mic',true],['mic',false]]);
  assert.ok(events.includes('progress')&&events.includes('destroy'));
  assert.ok(!events.includes('submitted'));
  output.close();
});
test('等待合成期间离开页面，丢弃晚到的生成任务，不触发系统播放',async()=>{
  const {args,events}=fixture();
  const generation=Promise.withResolvers();
  const output=createPlayback({...args,engine:{synthesize:()=>generation.promise},
    Player:class{constructor(){assert.fail('late audio');}}});
  const pending=output.play('不播放。');
  output.close();
  generation.resolve({state:'running',abort(){events.push('aborted');}});
  await pending;
  assert.ok(events.includes('aborted'));
  assert.ok(!events.includes('submitted'));
});
test('独立播放器不可用改用系统直接播报，无任何本机能力时保留声网原声',async()=>{
  const {events,args}=fixture();
  const fallback=createPlayback({...args,engine:{synthesize:async()=>{throw Error('offline');}},Player:class{}});
  await fallback.play('备用。');fallback.close();
  assert.deepEqual(events.filter(e=>e[0]==='direct'),[['direct','备用。']]);
  const raw=createPlayback({...args,direct:null});
  assert.equal(raw.enabled,false);
  assert.deepEqual(events.at(-1),['speaker',false]);raw.close();
});

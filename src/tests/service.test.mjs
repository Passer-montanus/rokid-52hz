import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {makeService} from '../server/service.mjs';
import {formProfile} from '../server/profile.mjs';
import {demoInput} from '../server/demo-input.mjs';

const profile=formProfile(demoInput());
const frame=(found=true)=>({
  w:960,h:640,ms:5,mask:Array.from({length:108},()=>[48,132]),
  faces:found?[{rect:[.4,.16,.08,.115],confidence:.98,pixels:90,yaw:0,
    length:profile.target.faceLength,jaw:profile.target.jaw}]:[],
  boxes:[[.30,.11,.28,.84,.8]],
  poses:[[[1,.34,.33,.97],[2,.54,.33,.97]]]
});
const jpeg=Buffer.from([255,216, ...Buffer.from('fixture-in-memory-only')]);

async function setup(t){
  const token=randomBytes(24).toString('hex');
  const calls=[],events=[];
  const state={at:1000, detect:()=>frame(), voice:0};
  const app=makeService({
    settings:{token},profile:()=>profile,now:()=>state.at,
    detector:{analyze(buf){calls.push(buf);return state.detect(buf);},close(){}},
    stylist:{analyze:()=>[[.05,0]],close(){}},
    log:(name,context)=>events.push({name,context}),
    speechFactory(_settings,_origins,_log,permitted){
      state.permitted=permitted;
      return {sweep(){},close(){},handle(req,res){state.voice++;res.writeHead(204).end();}};
    }
  });
  t.after(()=>app.close());
  app.server.listen(0,'127.0.0.1');
  await once(app.server,'listening');
  const url='http://127.0.0.1:'+app.server.address().port;
  const request=(path,opts={},headers={})=>fetch(url+path,{...opts,headers:{authorization:'Bearer '+token,...headers},signal:AbortSignal.timeout(4000)});
  const photo=(body=jpeg,headers={})=>request('/api/match',{method:'POST',body},{'content-type':'image/jpeg',...headers});
  return {state,calls,events,request,photo};
}

test('请求先检查授权和浏览器来源，未授权时不读取影像',async t=>{
  const {request,calls,photo}=await setup(t);
  assert.equal((await request('/api/ready',{},{authorization:''})).status,401);
  assert.equal((await photo(jpeg,{authorization:'Bearer invalid'})).status,401);
  assert.equal((await photo(jpeg,{origin:'https://untrusted.invalid'})).status,403);
  const preflight=await request('/api/match',{method:'OPTIONS'},{origin:'http://localhost:5176',authorization:''});
  assert.equal(preflight.status,204);
  assert.equal(preflight.headers.get('access-control-allow-origin'),'http://localhost:5176');
  assert.equal(calls.length,0);
});
test('安静自检仅返回服务状态，不触发相机、匹配或语音',async t=>{
  const {request,calls,state}=await setup(t);
  const result=await request('/api/ready');
  assert.equal(result.status,200);
  assert.equal(result.headers.get('cache-control'),'no-store');
  assert.deepEqual(await result.json(),{stage:'52hz',rule:'hz-rule-1',source:'demo',vision:true,voice:true});
  assert.equal((await request('/api/match')).status,405);
  assert.equal((await request('/api/missing',{method:'POST'})).status,404);
  assert.equal(calls.length,0);assert.equal(state.voice,0);
});
test('手机网络检查只回一行引导，绝不公开受保护的服务状态',async t=>{
  const {request,calls,state}=await setup(t);
  const check=await request('/check',{},{authorization:''});
  assert.equal(check.status,200);
  assert.match(check.headers.get('content-type'),/^text\/plain/);
  assert.equal(await check.text(),'这台设备已连到 52Hz。请在眼镜上打开心动的 Ta，轻点一次镜腿。');
  assert.equal((await request('/api/ready',{},{authorization:''})).status,401);
  assert.equal(state.permitted(),false);
  assert.equal(calls.length,0);assert.equal(state.voice,0);
});
test('播报排查只收已授权的预定义事件，不接收文本、音频或自定义内容',async t=>{
  const {request,events,calls}=await setup(t);
  const post={method:'POST'};
  assert.equal((await request('/api/audio/player',post,{authorization:''})).status,401);
  assert.equal((await request('/api/audio/forbidden',post)).status,404);
  assert.equal((await request('/api/audio/progress?data=ignored',post)).status,404);
  assert.equal((await request('/api/audio/heard',{...post,body:'sensitive-test'})).status,413);
  assert.equal((await request('/api/audio/progress',post)).status,204);
  assert.deepEqual(events,[{name:'audio.progress',context:undefined}]);
  assert.equal(calls.length,0);
});
test('错误类型、非图片和超长帧被拒绝，下一帧仍可处理',async t=>{
  const {photo,calls}=await setup(t);
  assert.equal((await photo(jpeg,{'content-type':'text/plain'})).status,415);
  assert.equal((await photo(Buffer.alloc(32))).status,422);
  assert.equal((await photo(Buffer.alloc(8388609))).status,413);
  assert.equal(calls.length,0);
  assert.equal((await photo(jpeg,{'content-type':'application/octet-stream'})).status,200);
  assert.equal(calls.length,1);
});
test('命中只返回一框。处理结束清空分析缓冲，事件不含照片、特征或分数',async t=>{
  const {photo,calls,events,state}=await setup(t);
  const result=await photo(); const body=await result.json();
  assert.equal(result.status,200);assert.equal(body.state,'found');assert.equal(body.boxes.length,1);
  assert.equal(state.voice,0);
  assert.deepEqual(calls[0],Buffer.alloc(jpeg.length));
  assert.deepEqual(Object.keys(events[0].context).sort(),['detected','elapsedMs','evaluated','modelMs','passed','source']);
  assert.ok(!/fixture|score|jaw|preference|heartRate|token|profile|authorization/.test(JSON.stringify([body,events])));
});
test('语音限命中后主动点按，90 秒后和下一次未命中时失效',async t=>{
  const {photo,state,request}=await setup(t);
  assert.equal(state.permitted(),false);
  await photo();assert.equal(state.permitted(),true);assert.equal(state.voice,0);
  state.at+=89999;assert.equal(state.permitted(),true);
  state.at++;assert.equal(state.permitted(),false);
  await photo();assert.equal(state.permitted(),true);
  await request('/voice/sessions',{method:'POST'});assert.equal(state.voice,1);
  state.detect=()=>frame(false);
  const result=await photo(); assert.deepEqual(await result.json(),{state:'empty'});
  assert.equal(state.permitted(),false);assert.equal(state.voice,1);
});
test('并发取景时返回忙碌，不能混入另一个结果',async t=>{
  const {photo,state,calls}=await setup(t);
  const began=Promise.withResolvers();const gate=Promise.withResolvers();
  state.detect=()=>{began.resolve();return gate.promise;};
  const first=photo();
  await began.promise;
  try{assert.equal((await photo()).status,429);assert.equal(calls.length,1);}
  finally{gate.resolve(frame());}
  assert.equal((await first).status,200);
  assert.equal((await photo()).status,200);assert.equal(calls.length,2);
});
test('模型异常和空结果区分，异常路径同样清空缓冲且不泄露内部错误',async t=>{
  const {photo,state,calls,events}=await setup(t);
  for(const [reason,status] of [['model_unavailable',503],['model_timeout',504],['fixture-in-memory-only',500]]){
    state.detect=()=>{throw Error(reason);};
    const response=await photo();
    assert.equal(response.status,status);
    assert.equal((await response.json()).error,status===500?'unavailable':reason);
    assert.deepEqual(calls.at(-1),Buffer.alloc(jpeg.length));assert.equal(state.permitted(),false);
  }
  assert.doesNotMatch(JSON.stringify(events),/fixture/);
  state.detect=()=>frame(false);assert.equal((await photo()).status,200);
});

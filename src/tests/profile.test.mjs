import test from 'node:test';
import assert from 'node:assert/strict';
import {formProfile} from '../server/profile.mjs';
import {demoInput} from '../server/demo-input.mjs';
import {candidates,compatible,matchPhoto,scoreCandidate,topOne} from '../server/matcher.mjs';
const profile=formProfile(demoInput());
const base={length:profile.target.faceLength,jaw:profile.target.jaw,span:profile.target.shoulderSpan,tilt:profile.target.shoulderTilt,yaw:0,pixels:100};
const entry=(score,pixels=60)=>({score,pixels});

test('默认外观倾向和阈值明确，示例来源不会标成用户实测',()=>{
 assert.equal(profile.preference,'feminine');assert.equal(profile.threshold,90);
 assert.equal(profile.source,'demo');assert.equal(profile.coverage.wearableWindows,10);assert.equal(profile.coverage.channels,8);
 assert.equal(profile.coverage.events,3);assert.ok(profile.index>0&&profile.index<100);
 assert.equal(JSON.stringify(profile).includes('散场'),false);
});
test('改变生理和情绪输入分别改变目标画像',()=>{
 const input=demoInput();
 input.windows.forEach(w=>{w.heartRateBpm=102;});
 const pulse=formProfile(input);
 assert.notEqual(pulse.index,profile.index);assert.notEqual(pulse.target.shoulderSpan,profile.target.shoulderSpan);
 input.moments.forEach(m=>{m.energy=.99;m.warmth=.05;});
 const mood=formProfile(input);
 assert.notEqual(mood.target.relaxed,pulse.target.relaxed);assert.notEqual(mood.target.jaw,pulse.target.jaw);
});
test('缺项重分配权重，拒绝空数据、异常倾向和缺失动作摘要',()=>{
 const p=formProfile({windows:[{heartRateBpm:60}],moments:[{energy:Infinity,warmth:.5}]});
 assert.equal(p.source,'provided');assert.equal(p.coverage.events,0);assert.ok(Number.isFinite(p.index));
 assert.throws(()=>formProfile({days:[{spo2Pct:120}]}),/empty_profile/);
 assert.throws(()=>formProfile({preference:'typo'}),/profile_format/);
});
test('严格大于90，等于90或非法分数绝不亮框',()=>{
 assert.equal(topOne([entry(90),entry(82),entry(null),entry(101),entry(NaN)]),null);
 assert.equal(topOne([entry(90),entry(91)]).score,91);
});
test('多个结果只取最高分，平分时优先较清楚的面部',()=>{
 const high=entry(98,80);assert.equal(topOne([entry(97),entry(98,34),high,entry(95)]),high);
 assert.equal(topOne([]),null);
});
test('偏女性、偏男性、不限均可设置，不确定时不做二选一',()=>{
 assert.equal(compatible(.017,'feminine'),true);assert.equal(compatible(.017,'masculine'),false);
 assert.equal(compatible(-.017,'masculine'),true);assert.equal(compatible(-.017,'feminine'),false);
 assert.equal(compatible(.0001,'masculine'),false);assert.equal(compatible(-.0001,'feminine'),false);
 assert.equal(compatible(-.0001,'any'),true);assert.equal(compatible(NaN,'any'),false);
});
test('外观倾向先于匹配分，面部或肩部变化会降低匹配',()=>{
 const high=scoreCandidate(base,[.02,0],profile);
 assert.ok(high>90);
 assert.equal(scoreCandidate(base,[-.02,0],profile),null);
 assert.ok(scoreCandidate({...base,length:1.14},[.02,0],profile)<=90);
 assert.ok(scoreCandidate({...base,span:5.3},[.02,0],profile)<=90);
});
function frame(count=2){
 const faces=[],boxes=[],poses=[],mask=Array.from({length:108},()=>[]);
 for(let i=0;i<count;i++){
   const x=.22+i*.45;
   faces.push({rect:[x-.04,.16,.08,.115],confidence:.98,pixels:90,...base});
   boxes.push([x-.14,.11,.28,.84,.78]);
   poses.push([[1,x-.1,.33,.97],[2,x+.1,.33,.97]]);
 }
 return {faces,boxes,poses,mask,w:960,h:640,ms:12};
}
test('无人或没有可靠脸部几何时不会选最近的人，也不运行外观模型',async()=>{
 for(const f of [frame(0),frame(1),frame(1)]) {
   if(f.faces.length)f.faces[0].pixels=18;
   const r=await matchPhoto({detector:{analyze:()=>f},stylist:{analyze:()=>assert.fail()},profile});
   assert.deepEqual(r.view,{state:'empty'});
 }
});
test('肩部和轮廓都不可见时，没有体型证据就不打分',()=>{
 const f=frame(1);f.poses=[];
 assert.deepEqual(candidates(f),[]);
});
test('两人都达标只返回 1 个画框，不给镜片传分数、照片、画像或性别标签',async()=>{
 const f=frame();f.faces[0].length+=.09;
 const r=await matchPhoto({detector:{analyze:()=>f},stylist:{analyze:()=>[[.015,.01],[.02,0]]},profile});
 assert.equal(r.diagnostic.passed,2);assert.deepEqual(Object.keys(r.view).sort(),['boxes','h','lock','mask','state','w']);
 assert.equal(r.view.state,'found');assert.equal(r.view.boxes.length,1);
 assert.ok(r.view.boxes[0][0]>.4);
});
test('没有过线时不返回最接近的候选',async()=>{
 const f=frame(1);f.faces[0].length=1.21;
 const r=await matchPhoto({detector:{analyze:()=>f},stylist:{analyze:()=>[[.018,0]]},profile});
 assert.deepEqual(r.view,{state:'empty'});
});
test('任一模型异常必须报告服务错误，不能用“仍需独自遨游”掩盖',async()=>{
 await assert.rejects(matchPhoto({detector:{analyze:()=>({})},profile}),/model_unavailable/);
 await assert.rejects(matchPhoto({detector:{analyze:()=>frame(1)},stylist:{analyze:()=>[]},profile}),/model_unavailable/);
});

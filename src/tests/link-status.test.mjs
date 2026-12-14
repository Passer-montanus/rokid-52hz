import test from 'node:test';
import assert from 'node:assert/strict';
import {linkEvents} from '../scripts/link-status.mjs';
const events=(...rows)=>linkEvents(rows.map((s,i)=>'2026-12-12T06:05:'+String(i).padStart(2,'0')+'.011Z '+s).join('\n')).map(e=>e.text);
test('电脑自测的命中与空结果都不能冒充外部设备请求',()=>{
  assert.deepEqual(events('stage.ready','scan.found {','scan.empty {'),[]);
});
test('收到文字、播放请求和进度分别展示，不暴露任意消息内容',()=>{
 const rows=events('audio.native ','audio.heard ','audio.answer ','audio.progress ','audio.untrusted secret');
 assert.equal(rows.length,4);
 assert.match(rows[1],/识别/);assert.match(rows[2],/助手回复/);
 assert.match(rows[3],/进度/);
 assert.doesNotMatch(rows.join(''),/secret/);
});
test('分清手机网页、调试包连接及照片回传，不保留原始日志',()=>{
 const rows=events("device.response { route: 'check', status: 200 }",
  "device.response { route: 'api/ready', status: 200 }",
  "device.request { route: 'api/match', source: 'native' }",
  'scan.found {','non-public-test-data',
  "device.response { route: 'api/match', status: 200 }");
 assert.equal(rows.length,4);
 assert.match(rows[0],/手机浏览器/);assert.match(rows[1],/连接检查/);
 assert.match(rows[3],/找到 Ta/);assert.doesNotMatch(rows.join(''),/non-public/);
});
test('预检忽略，连接中断或解码失败不会被显示成找到人',()=>{
 const rows=events("device.response { route: 'api/ready', status: 204 }",
  "device.request { route: 'api/match', source: 'native' }",
  'scan.found {',"device.response { route: 'api/match', status: 499 }",
  "device.response { route: 'api/match', status: 422 }");
 assert.equal(rows.length,3);assert.match(rows[1],/中断/);assert.match(rows[2],/解码失败/);
 assert.doesNotMatch(rows.join(''),/找到 Ta/);
});
test('用本机已有的汇总数区分三种未命中，只在设备收到结果后提示',()=>{
 const request="device.request { route: 'api/match', source: 'native' }";
 const response="device.response { route: 'api/match', status: 200 }";
 const rows=events(request,"scan.empty {\n  detected: 0,\n  evaluated: 0,\n  other: 'private-value'\n}",response,
   request,"scan.empty { detected: 1, evaluated: 0 }",response,
   request,"scan.empty { detected: 3, evaluated: 2 }",response,
   request,"scan.empty {","device.response { route: 'api/match', status: 499 }");
 assert.equal(rows.length,8);
 assert.match(rows[1],/没检测到脸/);assert.match(rows[3],/双肩/);
 assert.match(rows[5],/没有人符合/);assert.match(rows[7],/中断/);
 assert.doesNotMatch(rows[7],/没有人符合/);
 assert.doesNotMatch(rows.join(''),/private-value|detected|evaluated/);
});

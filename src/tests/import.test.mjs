import test from 'node:test';
import assert from 'node:assert/strict';
import {summariesOnly} from '../server/import.mjs';
import {formProfile} from '../server/profile.mjs';

test('可导入体征与情绪摘要，只保留白名单中的数值和外观倾向',()=>{
 const clean=summariesOnly({
   source:'demo',person:'not-retained',preference:'any',
   windows:[{heartRateBpm:78,id:456,utc:17,location:[1,2]}],
   days:[{sleepHours:7,stress:35,address:'not-retained',media:99}],
   moments:[{energy:.3,warmth:.5,summary:'not-retained',video:[1,2,3]},{audio:'x'}]
 });
 assert.deepEqual(clean,{source:'provided',preference:'any',windows:[{heartRateBpm:78}],
   days:[{sleepHours:7,stress:35}],moments:[{energy:.3,warmth:.5}]});
 const result=formProfile(clean);
 assert.equal(result.coverage.events,1);
 assert.equal(result.coverage.channels,3);
});
test('拒绝格式错误或全无有效体征的数据',()=>{
 for(const input of [null,[],{windows:'invalid'},{preference:'unknown'}]){
   assert.throws(()=>summariesOnly(input),/profile_format/);
 }
 for(const input of [{windows:[{heartRateBpm:'80'}]},{days:[{spo2Pct:150}]},{moments:[{energy:.5,warmth:.4}]}]){
   assert.throws(()=>formProfile(summariesOnly(input)),/empty_profile/);
 }
});

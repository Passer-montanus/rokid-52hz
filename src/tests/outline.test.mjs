import test from 'node:test';
import assert from 'node:assert/strict';
import {outline} from '../server/outline.mjs';

const lines=(...values)=>Array.from({length:108},()=>[...values]);
function pair(shared=false){
  const head=[.25,.2,.12,.18];
  const person={head,rect:[.12,.08,.53,.9]};
  const frame={
    faces:[{rect:head},{rect:[.55,.20,.12,.18]}],
    mask:lines(30,156),
    instances:shared?lines(30,156,1):lines(30,85,1,85,156,2)
  };
  return {frame,person};
}

test('两人并肩时，只保留被选中人物的高亮轮廓',()=>{
  const {frame,person}=pair();const original=structuredClone(frame);
  const result=outline(frame,person);
  assert.deepEqual(frame,original);
  assert.ok(result.box[0]<.31&&result.box[0]+result.box[2]<.55);
  assert.ok(result.mask[40].length>=4);
  assert.ok(result.mask[40][1]<result.mask[40][2]);
  assert.ok(result.mask[40][3]>=150);
  assert.equal(result.mask.length,108);
});
test('分割模型把两人合并时，以实际头部位置分开',()=>{
  const {frame,person}=pair(true);
  const result=outline(frame,person);
  assert.ok(result.box[0]+result.box[2]<.5);
  assert.ok(result.mask[39].length>=4);
  assert.ok(result.mask[39][1]<result.mask[39][2]);
});
test('单人、缺失实例和前景交集不足时保留原始轮廓',()=>{
  for(const mode of ['single','absent','incomplete','noHead','tiny']){
    const {frame,person}=pair();
    if(mode==='single')frame.faces.pop();
    if(mode==='absent')delete frame.instances;
    if(mode==='incomplete')frame.instances.pop();
    if(mode==='noHead')delete person.head;
    if(mode==='tiny')frame.mask=lines(59,61);
    assert.deepEqual(outline(frame,person),{box:person.rect,mask:frame.mask});
  }
});
test('前景和实例超出边界时，输出仍在 192 × 108 的网格内',()=>{
  const {frame,person}=pair();
  frame.instances=lines(-5,85,1,85,240,2);
  frame.mask=lines(12,182);
  const result=outline(frame,person);
  assert.ok(result.box.every(x=>x>=0&&x<=1));
  assert.ok(result.box[0]+result.box[2]<=1.0001&&result.box[1]+result.box[3]<=1.0001);
  for(const row of result.mask){
    assert.equal(row.length%2,0);
    assert.ok(row.every((x,i)=>Number.isInteger(x)&&x>=12&&x<=182&&(i===0||x>row[i-1])));
  }
});

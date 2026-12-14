import test from 'node:test';
import assert from 'node:assert/strict';
import { matchPhoto } from '../server/matcher.mjs';
import { trackWhale } from '../server/whale-tracking.mjs';
import { features, history, moment, now, profile, reading } from './whale-personal-fixtures.mjs';

const rows = (...spans) => Array.from({ length: 108 }, () => [...spans]);
const bytes = Buffer.from('synthetic-marker');
const left = { x: 0.25, pixels: 95 };
const right = { x: 0.75, pixels: 90, span: 3.2, tilt: 0.3 };
const alternate = { posture: 'tilted', outline: 'broad' };

// Only detector geometry is synthesized. No facial proportions or style
// outputs are needed, including when the wearer specifies a preference.
function scene(...people) {
  const frame = { w: 960, h: 540, ms: 9, faces: [], boxes: [], poses: [], mask: rows() };
  const spans = [];
  for (const { x = 0.5, pixels = 80, span = 2.5, tilt = 0 } of people) {
    frame.faces.push({ rect: [x - 0.04, 0.16, 0.08, 0.115], confidence: 0.98, pixels });
    frame.boxes.push([x - 0.125, 0.1, 0.25, 0.8, 0.95]);
    const dx = 0.04 * span * Math.cos(tilt);
    const dy = (0.04 * span * Math.sin(tilt) * frame.w) / frame.h;
    frame.poses.push([
      [1, x - dx, 0.325 - dy, 0.9],
      [2, x + dx, 0.325 + dy, 0.9],
    ]);
    spans.push(Math.round((x - 0.12) * 192), Math.round((x + 0.12) * 192));
  }
  frame.mask = rows(...spans);
  return frame;
}

function scan(rules, frame = scene({})) {
  return matchPhoto({
    profile: rules,
    bytes,
    detector: {
      analyze(...args) {
        assert.deepEqual(args, [bytes]);
        return frame;
      },
    },
    stylist: { analyze: () => assert.fail('style/gender model must stay off') },
  });
}

test('1-01 空档或六天历史不启动模型，不读演示输入，不返回反馈特征', async () => {
  const unexpected = () => assert.fail('unready');
  const base = {
    get target() {
      unexpected();
    },
    get version() {
      unexpected();
    },
  };
  for (const count of [0, 6]) {
    const p = profile({ days: history(count), settings: { threshold: 0 } });
    const result = await matchPhoto({
      profile: p.matchingProfile(base),
      bytes,
      detector: { analyze: unexpected },
      stylist: { analyze: unexpected },
    });
    assert.deepEqual(result, {
      view: { state: 'empty' },
      diagnostic: { source: 'personal', detected: 0, evaluated: 0, passed: 0 },
    });
  }
});

test('1-01 / 1-04 成功仅服务端带两项离散特征，个人路径不读取面部比例、性别或身份', async () => {
  for (const preference of ['any', 'feminine', 'masculine']) {
    const p = profile({ settings: { preference, userId: '保密', gender: 'other' } });
    const frame = scene({});
    for (const property of ['length', 'jaw', 'yaw', 'identity', 'gender']) {
      Object.defineProperty(frame.faces[0], property, { get: () => assert.fail(property) });
    }
    const result = await scan(p.matchingProfile(), frame);
    assert.deepEqual(result.features, features);
    assert.deepEqual(result.diagnostic, {
      source: 'personal',
      detected: 1,
      evaluated: 1,
      passed: 1,
      modelMs: 9,
    });
    const { view } = result;
    assert.equal(view.state, 'found');
    assert.equal(view.score, 92);
    assert.equal(view.appliedThreshold, 90);
    assert.equal(view.lock, 0);
    assert.equal(view.boxes.length, 1);
    assert.deepEqual(Object.keys(view).sort(), [
      'appliedThreshold',
      'boxes',
      'h',
      'lock',
      'mask',
      'score',
      'state',
      'w',
    ]);
    assert.doesNotMatch(
      JSON.stringify([view, result.diagnostic]),
      /features|posture|outline|level|medium|signal|votes|frequency|heartRate|gender|userId|保密|synthetic|peer|recipient/,
    );
  }
});

test('1-01 / 1-04 先取整数分再严格过线；拍摄中改阈值、档案或明确反馈只影响下一拍', async () => {
  const p = profile();
  const initial = p.matchingProfile();
  const delayed = Promise.withResolvers();
  const early = scan(initial, delayed.promise);
  p.update({ threshold: 92 });
  initial.threshold = 99;
  initial.signal.frequencyHz = 17;
  initial.votes.posture.level = { total: 10, negative: 10 };
  const equal = await scan(p.matchingProfile());
  assert.deepEqual(equal.view, { state: 'empty' });
  assert.equal(equal.diagnostic.passed, 0);
  assert.equal('features' in equal, false);
  p.feedback(moment);
  const next = await scan(p.matchingProfile());
  assert.equal(next.view.score, 95);
  assert.equal(next.view.appliedThreshold, 92);
  delayed.resolve(scene({}));
  const first = await early;
  assert.equal(first.view.score, 92);
  assert.equal(first.view.appliedThreshold, 90);
});

test('1-04 未标注连拍不学习；明确不喜欢和喜欢可改变双人排序，重复反馈不加权', async () => {
  const p = profile({ settings: { threshold: 0 } });
  const capture = () => scan(p.matchingProfile(), scene(left, right));
  const before = p.matchingProfile();
  const original = await capture();
  assert.ok(original.view.boxes[0][0] < 0.5);
  assert.deepEqual(original.features, features);
  for (let i = 0; i < 30; i++) assert.deepEqual(await capture(), original);
  assert.deepEqual(p.matchingProfile(), before);
  const negative = { at: now - 50, liked: false, features: original.features };
  p.feedback(negative);
  p.feedback(negative);
  const swapped = await capture();
  assert.ok(swapped.view.boxes[0][0] > 0.5);
  assert.equal(swapped.view.score, 92);
  assert.deepEqual(swapped.features, alternate);
  assert.equal((await scan(p.matchingProfile(), scene(left))).view.score, 89);
  p.feedback({ at: now, liked: true, features: swapped.features });
  const preferred = await capture();
  assert.deepEqual(preferred.features, alternate);
  assert.equal(preferred.view.score, 95);
  assert.deepEqual(p.signal(), before.signal);
  const imported = profile({
    settings: { threshold: 0 },
    moments: [negative, { at: now, liked: true, features: alternate }],
  });
  assert.deepEqual(await scan(imported.matchingProfile(), scene(left, right)), preferred);
});

test('1-04 行为与轮廓独立投票，肩部姿态缺失按 null 反馈，不能学习身份模板', async () => {
  const p = profile({ settings: { threshold: 0 }, moments: [moment] });
  const score = async (who) => (await scan(p.matchingProfile(), scene(who))).view.score;
  assert.ok((await score({})) > (await score({ span: 1.7 })));
  assert.ok((await score({})) > (await score({ tilt: 0.3 })));
  assert.ok((await score({ tilt: 0.3 })) > (await score({ tilt: 0.3, span: 3.1 })));
  const plain = scene({});
  plain.poses = [];
  const result = await scan(p.matchingProfile(), plain);
  assert.deepEqual(result.features, { posture: null, outline: 'medium' });
  p.feedback({ at: now - 1, liked: false, features: result.features });
  assert.deepEqual(p.matchingProfile().votes.posture, { level: { negative: 0, total: 1 } });
  assert.deepEqual(p.matchingProfile().votes.outline.medium, { negative: 1, total: 2 });
});

test('1-04 自认时刻只关联当时之前安静窗口，之后的心率与运动不能倒填', async () => {
  const at = now - 300_000;
  const mark = { ...moment, at };
  const rated = (windows) =>
    profile({
      moments: [mark],
      windows,
      settings: { threshold: 0 },
    }).matchingProfile();
  const regular = rated([reading(80, at - 10), reading(80)]);
  const different = rated([reading(80, at - 10), reading(65)]);
  assert.equal(regular.reference.response, 0.5);
  assert.equal(regular.signal.response, 0.5);
  assert.equal(different.signal.response, 0);
  assert.ok((await scan(regular)).view.score > (await scan(different)).view.score);
  assert.equal(rated([reading(80, at + 1), reading(95)]).reference.response, null);
  assert.equal(rated([reading(80, at - 120_001)]).reference.response, null);
  assert.equal(rated([reading(180, at - 30, true), reading(90, at)]).reference.response, null);
  assert.equal(rated([]).signal.response, null);
});

test('1-01 / 1-04 刚满七天也能区分近期习惯变化；没有标注时不构造喜欢或心率反应', async () => {
  const days = history();
  const changed = days.map((d, i) => (i < 3 ? { ...d, sleepHours: 5, steps: 5000 } : d));
  const rules = profile({ settings: { threshold: 0 }, days: changed }).matchingProfile();
  const stable = profile({ settings: { threshold: 0 }, days }).matchingProfile();
  assert.deepEqual(rules.signal, stable.signal);
  assert.equal(rules.reference.frequencyHz, 47.6);
  assert.equal(rules.reference.response, null);
  assert.deepEqual(rules.votes, { posture: {}, outline: {} });
  assert.ok((await scan(rules)).view.score < (await scan(stable)).view.score);
});

test('1-04 同分同清晰度、连片双人、共用标签或赢家被遮挡一律不产生可反馈对象', async () => {
  const p = profile();
  const rules = p.matchingProfile();
  const touching = scene({ ...left, x: 86 / 192 }, { ...right, x: 106 / 192 });
  touching.mask = rows(64, 128);
  const turned = { ...touching, faces: touching.faces.slice(0, 1) };
  const onlyNeighbour = { ...touching, mask: rows(96, 128) };
  for (const frame of [
    scene(left, { ...right, pixels: left.pixels }),
    touching,
    turned,
    onlyNeighbour,
    { ...touching, instances: rows(64, 128, 1) },
    { ...touching, instances: rows(64, 95, 1, 96, 128, 1) },
    { ...onlyNeighbour, instances: rows(96, 128, 2) },
  ]) {
    const result = await scan(rules, frame);
    assert.deepEqual(result.view, { state: 'empty', reason: 'ambiguous' });
    assert.equal('features' in result, false);
  }
  for (const frame of [
    { ...touching, mask: rows(64, 95, 97, 128) },
    { ...touching, instances: rows(64, 96, 1, 96, 128, 2) },
  ]) {
    const result = await scan(rules, frame);
    assert.equal(result.view.state, 'found');
    assert.deepEqual(result.features, features);
  }
  assert.deepEqual(rules, p.matchingProfile());
});

test('1-04 从首拍进入跟随，交叉或双框即停，不用首拍特征判断身份，不复用下一帧反馈', async () => {
  const p = profile();
  const first = await scan(p.matchingProfile());
  const { faces, poses, ...frame } = scene({});
  for (const key of ['features', 'identity', 'score', 'faces', 'poses'])
    Object.defineProperty(frame, key, { get: () => assert.fail(key) });
  const followed = trackWhale(first.view, frame);
  assert.ok(followed);
  assert.deepEqual(Object.keys(followed).sort(), ['boxes', 'h', 'lock', 'mask', 'w']);
  const duplicate = { ...frame, boxes: [...frame.boxes, ...frame.boxes] };
  const crossing = scene({ x: 0.46 }, { x: 0.54 });
  crossing.mask = rows(62, 130);
  for (const next of [duplicate, crossing, { ...frame, boxes: [], mask: rows() }]) {
    assert.equal(trackWhale({ ...followed, state: 'tracking' }, next), null);
    assert.equal(trackWhale(first.view, next), null);
  }
  assert.deepEqual(p.matchingProfile().votes, { posture: {}, outline: {} });
  assert.deepEqual(first.features, features);
});

test('1-04 同一头部对应两种近似姿态或两人共用一组肩点时，不按数组顺序猜测', async () => {
  const rules = profile().matchingProfile();
  const first = scene({});
  const conflict = [...first.poses, ...scene({ tilt: 0.3, span: 3.2 }).poses];
  const shared = scene({ x: 0.45, pixels: 90 }, { x: 0.55, pixels: 82 });
  shared.mask = rows(64, 95, 97, 128);
  for (const frame of [
    { ...first, poses: conflict },
    { ...first, poses: conflict.toReversed() },
    { ...shared, poses: first.poses },
  ]) {
    const result = await scan(rules, frame);
    assert.deepEqual(result.view, { state: 'empty', reason: 'ambiguous' });
    assert.equal('features' in result, false);
  }
});

test('R2.2 原生关节 [0,1,2,14] 可用，鼻尖不改变双肩的分数和反馈特征', async () => {
  const rules = profile().matchingProfile();
  const frame = scene({});
  const expected = await scan(rules, frame);
  assert.equal(expected.view.state, 'found');
  assert.equal(expected.view.score, 92);
  for (const nose of [
    [14, 0.5, 0.215, 0.95],
    [14, 0, 1],
  ]) {
    const pose = [[0, 0.5, 0.3, 0.9], ...frame.poses[0], nose];
    assert.deepEqual(await scan(rules, { ...frame, poses: [pose] }), expected);
  }
});

test('R2.2 同一姿态可含全部 15 个互异关节，顺序不影响结果', async () => {
  const rules = profile().matchingProfile();
  const frame = scene({});
  const expected = await scan(rules, frame);
  assert.equal(expected.view.state, 'found');
  const pose = Array.from({ length: 15 }, (_, id) =>
    id === 1 || id === 2 ? frame.poses[0][id - 1] : [id, 0.5, 0.5, 0.9],
  );
  for (const points of [pose, pose.toReversed()])
    assert.deepEqual(await scan(rules, { ...frame, poses: [points] }), expected);
});

test('R2.2 拒绝重复、越界或畸形关节，下一帧有效鼻尖可恢复匹配', async () => {
  const rules = profile().matchingProfile();
  const frame = scene({});
  const shoulders = frame.poses[0];
  const nose = [14, 0.5, 0.215, 0.95];
  for (const pose of [
    [...shoulders, nose, [14, 0.51, 0.21]],
    [...shoulders, [15, 0.5, 0.2]],
    [...shoulders, [13.5, 0.5, 0.2]],
    [...shoulders, [14, -0.001, 0.2]],
    [...shoulders, [14, 0.5, 1.001]],
    [...shoulders, [14, 0.5, 0.2, 1.001]],
    [...shoulders, [14, 0.5]],
    Array.from({ length: 16 }, (_, id) => [id, 0.5, 0.5]),
  ])
    await assert.rejects(scan(rules, { ...frame, poses: [pose] }), /^Error: model_unavailable$/);
  const recovered = await scan(rules, { ...frame, poses: [[...shoulders, nose]] });
  assert.equal(recovered.view.state, 'found');
  assert.deepEqual(recovered, await scan(rules, frame));
});

test('1-04 / 1-05 空结果、失效掩膜、损坏实例和模型故障不泄露旧结论；修复后重新检测', async () => {
  const p = profile();
  const rules = p.matchingProfile();
  const frame = scene(left, right);
  assert.deepEqual((await scan(rules, frame)).features, features);
  for (const validEmpty of [scene(), { ...frame, mask: rows() }, { ...frame, mask: rows(1, 4) }]) {
    const result = await scan(rules, validEmpty);
    assert.deepEqual(result.view, { state: 'empty' });
    assert.equal('features' in result, false);
  }
  for (const patch of [
    { w: 0 },
    { h: -1 },
    { poses: [null] },
    { poses: [new Array(2)] },
    { poses: [[...frame.poses[0], ...frame.poses[0]]] },
    { poses: [[[-1, 0, 0]]] },
    { boxes: [null] },
    { faces: [null] },
    { faces: new Array(1) },
    { faces: [{ ...frame.faces[0], rect: [0, 0, 1.1, 0.5] }] },
    { mask: rows(40, 21) },
    { mask: rows(1, 2).slice(1) },
    { mask: new Array(108) },
    { instances: rows(0, 1) },
    { instances: rows(0, 10, 0) },
    { instances: rows(0, 193, 1) },
    { instances: rows(0, 10, 1, 9, 14, 2) },
    { instances: Array(108).fill(null) },
  ])
    await assert.rejects(scan(rules, { ...frame, ...patch }), /^Error: model_unavailable$/);
  await assert.rejects(scan(rules, Promise.reject(Error('model_timeout'))), /model_timeout/);
  const recovered = await scan(rules, scene(right));
  assert.deepEqual(recovered.features, alternate);
  assert.ok(recovered.view.boxes[0][0] > 0.5);
  assert.deepEqual(p.matchingProfile(), rules);
});

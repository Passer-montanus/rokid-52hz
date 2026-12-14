import test from 'node:test';
import assert from 'node:assert/strict';
import { matchPhoto, topOne } from '../server/matcher.mjs';
import { createWhaleProfile } from '../server/whale-profile.mjs';
import { formProfile } from '../server/profile.mjs';

const base = formProfile({ days: [{ sleepHours: 7, heartRateBpm: 65 }] });
const rows = (...spans) => Array.from({ length: 108 }, () => [...spans]);
const bytes = Buffer.from('synthetic-frame-marker');
function setup() {
  const whale = createWhaleProfile({ seed: 'reef', now: () => Date.UTC(2026, 11, 12, 12) });
  whale.update({ userId: '测试鲸', preference: 'any' });
  return { whale, rules: () => whale.matchingProfile(base) };
}

// No image, landmarks or model needed. Set pose and style to their targets,
// then vary only the length term (36 points per unit) to exercise real rounding.
function scene({ target }, entries) {
  const frame = { w: 960, h: 640, ms: 8, faces: [], poses: [], boxes: [], mask: rows() };
  const spans = [];
  for (const { x, score, pixels = 80, width = 0.08, height = 0.115 } of entries) {
    const y = 0.16;
    frame.faces.push({
      rect: [x - width / 2, y, width, height],
      confidence: 0.97,
      pixels,
      yaw: 0,
      jaw: target.jaw,
      length: target.faceLength + (100 - score) / 36,
    });
    frame.boxes.push([x - 1.625 * width, 0.11, 3.25 * width, 0.84, 0.8]);
    const dx = (width * target.shoulderSpan * Math.cos(target.shoulderTilt)) / 2;
    const dy =
      (width * target.shoulderSpan * Math.sin(target.shoulderTilt) * frame.w) / frame.h / 2;
    const sy = y + 1.43 * height;
    frame.poses.push([
      [1, x - dx, sy - dy, 0.97],
      [2, x + dx, sy + dy, 0.97],
    ]);
    spans.push(Math.round(192 * (x - 0.117)), Math.round(192 * (x + 0.117)));
  }
  frame.mask = rows(...spans);
  return frame;
}

function scan(profile, frame, delta = 0.01) {
  const r = profile.target.relaxed;
  const stylist = { analyze: (_, crops) => crops.map(() => [delta, Math.log(r / (1 - r)) / 55]) };
  return matchPhoto({ detector: { analyze: () => frame }, stylist, profile, bytes });
}

test('1-04 先取整再严格比较，阈值只影响本次拍摄时读到的设置', async () => {
  const { whale, rules } = setup();
  const original = rules();
  for (const [raw, score] of [
    [90, null],
    [90.49, null],
    [90.51, 91],
    [91, 91],
    [100, 100],
  ]) {
    const { view, diagnostic } = await scan(original, scene(original, [{ x: 0.5, score: raw }]));
    assert.equal(diagnostic.passed, score === null ? 0 : 1);
    if (score === null) assert.deepEqual(view, { state: 'empty' });
    else assert.equal(view.score, score);
  }
  const frame = scene(original, [{ x: 0.5, score: 90 }]);
  whale.update({ threshold: 89 });
  const lowered = rules();
  assert.equal((await scan(lowered, frame)).view.score, 90);
  assert.deepEqual((await scan(original, frame)).view, { state: 'empty' });
  whale.update({ threshold: 99 });
  assert.equal((await scan(lowered, frame)).view.score, 90);
  assert.deepEqual((await scan(rules(), frame)).view, { state: 'empty' });
  assert.equal((await scan(rules(), scene(original, [{ x: 0.5, score: 100 }]))).view.score, 100);
});

test('1-04 阈值 0 至 99 全覆盖，非法分数、不达标者不补位，同分同清晰度保留首位', () => {
  for (let threshold = 0; threshold <= 99; threshold++) {
    const invalid = [null, '100', Infinity, NaN, 101, threshold + 0.5, threshold, -1].map(
      (score) => ({ score, pixels: 999 }),
    );
    assert.equal(topOne(invalid, threshold), null);
    const first = { score: threshold + 1, pixels: 64 };
    assert.equal(topOne([...invalid, first, { ...first }], threshold), first);
  }
  for (const threshold of [-1, 100, 0.5, '0', null, NaN]) {
    assert.throws(() => topOne([], threshold), /invalid_threshold/);
  }
});

test('1-04 两人过线只回最高者的单框、场景轮廓与一个整数分，同分优先更清晰者', async () => {
  const profile = setup().rules();
  for (const [left, right, winnerX] of [
    [{ score: 95, pixels: 130 }, { score: 96, pixels: 60 }, 0.75],
    [{ score: 96, pixels: 75 }, { score: 95, pixels: 120 }, 0.25],
    [{ score: 96, pixels: 75 }, { score: 96, pixels: 120 }, 0.75],
    [{ score: 96, pixels: 120 }, { score: 96, pixels: 75 }, 0.25],
  ]) {
    const frame = scene(profile, [
      { x: 0.25, ...left },
      { x: 0.75, ...right },
    ]);
    const { view, diagnostic } = await scan(profile, frame);
    assert.equal(diagnostic.passed, 2);
    assert.equal(view.state, 'found');
    assert.equal(view.lock, 0);
    assert.equal(view.score, 96);
    assert.equal(view.appliedThreshold, 90);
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
    assert.equal(view.boxes.length, 1);
    const [x, , w] = view.boxes[0];
    assert.ok(Math.abs(x + w / 2 - winnerX) < 0.001);
    assert.deepEqual(view.mask, frame.mask);
  }
});

test('1-04 仅布尔 true 开启鲸遇，旧模式忽略自定义阈值且没有 score', async () => {
  for (const whale of [undefined, false, 1, 'true']) {
    const legacy = { ...base, whale, threshold: 0 };
    const empty = await scan(legacy, scene(legacy, [{ x: 0.5, score: 90 }]));
    assert.deepEqual(empty.view, { state: 'empty' });
    assert.equal(empty.diagnostic.passed, 0);
    const hit = await scan({ ...legacy, threshold: 99 }, scene(legacy, [{ x: 0.5, score: 91 }]));
    assert.equal(hit.view.state, 'found');
    assert.deepEqual(Object.keys(hit.view).sort(), ['boxes', 'h', 'lock', 'mask', 'state', 'w']);
  }
});

test('1-03 / 1-04 低阈值不绕过风格过滤，临界差值仅不限档放行', async () => {
  const { whale, rules } = setup();
  const frame = scene(rules(), [{ x: 0.5, score: 94 }]);
  const deltas = [-0.01, -0.002, 0, 0.002, 0.01];
  for (const [preference, passes] of [
    ['masculine', [true, false, false, false, false]],
    ['feminine', [false, false, false, false, true]],
    ['any', [true, true, true, true, true]],
  ]) {
    whale.update({ preference, threshold: 0 });
    for (const [i, delta] of deltas.entries()) {
      const { view, diagnostic } = await scan(rules(), frame, delta);
      assert.equal(diagnostic.passed, Number(passes[i]));
      if (passes[i]) assert.equal(view.score, 94);
      else assert.deepEqual(view, { state: 'empty' });
    }
  }
});

test('1-04 无人、缺少几何、轮廓为空或只在框外均返回 empty，不运行风格模型', async () => {
  const profile = setup().rules();
  const good = scene(profile, [{ x: 0.5, score: 95 }]);
  const noJaw = structuredClone(good);
  delete noJaw.faces[0].jaw;
  for (const frame of [
    scene(profile, []),
    noJaw,
    { ...good, mask: rows() },
    { ...good, mask: rows(1, 7) },
    { ...good, poses: [], mask: rows(94, 98) },
  ]) {
    const { view, diagnostic } = await matchPhoto({
      profile,
      bytes,
      detector: { analyze: () => frame },
      stylist: { analyze: () => assert.fail() },
    });
    assert.deepEqual(view, { state: 'empty' });
    assert.equal(diagnostic.evaluated, 0);
    assert.equal(diagnostic.passed, 0);
  }
});

test('1-04 肩部关键点缺失时仍可依据连续轮廓匹配，未知偏好不能当作不限', async () => {
  const profile = setup().rules();
  const frame = scene(profile, [{ x: 0.5, score: 100 }]);
  frame.poses = [];
  frame.mask = rows(75, 117);
  const { view, diagnostic } = await scan(profile, frame);
  assert.equal(view.state, 'found');
  assert.equal(view.boxes.length, 1);
  assert.ok(view.score > 90 && view.score < 100);
  assert.equal(diagnostic.evaluated, 1);
  assert.deepEqual((await scan({ ...profile, preference: 'other' }, frame)).view, {
    state: 'empty',
  });
});

test('1-05 模型故障与空结果分离，同一检测器重试不沿用旧轮分数或位置', async () => {
  const profile = setup().rules();
  const first = scene(profile, [{ x: 0.25, score: 96 }]);
  const last = scene(profile, [{ x: 0.75, score: 92 }]);
  const detector = { analyze: () => first };
  const stylist = { analyze: () => [[0.05, 0]] };
  const tryAgain = () => matchPhoto({ profile, bytes, detector, stylist });
  const hit = await tryAgain();
  assert.equal(hit.view.score, 96);
  detector.analyze = () => {
    throw Error('model_timeout');
  };
  await assert.rejects(tryAgain(), /model_timeout/);
  for (const frame of [
    null,
    {},
    { ...first, mask: [] },
    { ...first, mask: rows(1) },
    { ...first, mask: rows(9, 2) },
    { ...first, w: 0 },
  ]) {
    detector.analyze = () => frame;
    await assert.rejects(tryAgain(), /model_unavailable/);
  }
  detector.analyze = () => first;
  for (const malformed of [null, [], [[0]], [[NaN, 0]], [[0, Infinity]]]) {
    stylist.analyze = () => malformed;
    await assert.rejects(tryAgain(), /model_unavailable/);
  }
  detector.analyze = () => scene(profile, []);
  assert.deepEqual((await tryAgain()).view, { state: 'empty' });
  detector.analyze = () => last;
  stylist.analyze = () => [[0.05, 0]];
  const next = await tryAgain();
  assert.equal(next.view.score, 92);
  assert.ok(next.view.boxes[0][0] > 0.5);
  assert.ok(hit.view.boxes[0][0] < 0.5);
});

test('1-05 诊断只含来源、聚合人数与耗时，分数只进命中回包', async () => {
  const profile = setup().rules();
  const frame = scene(profile, [
    { x: 0.25, score: 95 },
    { x: 0.75, score: 93 },
  ]);
  frame.faces[0].label = 'ignored-name';
  const { view, diagnostic } = await scan(profile, frame);
  assert.deepEqual(diagnostic, {
    source: 'simulated',
    detected: 2,
    evaluated: 2,
    passed: 2,
    modelMs: 8,
  });
  assert.equal(view.score, 95);
  assert.doesNotMatch(
    JSON.stringify(view),
    /ignored-name|测试鲸|synthetic-frame|reef|userId|preference|threshold|impactStyle|jaw|heartRate|frequency|reason/,
  );
  const spoof = await scan({ ...profile, source: 'ignored-name' }, { ...frame, ms: { score: 95 } });
  assert.doesNotMatch(JSON.stringify(spoof.diagnostic), /ignored-name|score/);
});

test('1-07 两种动效只读同一原分和本拍阈值，增量相同或不同均可区分，等分不命中', async () => {
  const { whale, rules } = setup();
  const baseline = rules();
  for (const [score, threshold, margin] of [
    [96, 95, 1],
    [81, 80, 1],
    [96, 85, 11],
    [100, 0, 100],
    [100, 99, 1],
    [99, 99, 0],
    [96, 96, 0],
    [96, 97, -1],
  ]) {
    const frame = scene(baseline, [{ x: 0.5, score }]);
    let previous;
    for (const impactStyle of ['shy', 'excited']) {
      whale.update({ threshold, impactStyle });
      const { view, diagnostic } = await scan(rules(), frame);
      if (previous) assert.deepEqual(view, previous);
      previous = view;
      assert.equal(diagnostic.passed, Number(margin > 0));
      assert.doesNotMatch(JSON.stringify(diagnostic), /score|threshold|impactStyle/i);
      if (margin <= 0) {
        assert.deepEqual(view, { state: 'empty' });
        continue;
      }
      assert.equal(view.state, 'found');
      assert.equal(view.score, score);
      assert.equal(view.appliedThreshold, threshold);
      assert.equal(view.score - view.appliedThreshold, margin);
      assert.equal(Object.hasOwn(view, 'impactStyle'), false);
    }
  }
});

test('1-07 并发两拍各自冻结阈值，即便检测逆序完成也不重读设置', async () => {
  const { whale, rules } = setup();
  whale.update({ threshold: 95 });
  const first = rules();
  const frame = scene(first, [{ x: 0.5, score: 96 }]);
  const pending = Promise.withResolvers();
  const earlier = scan(first, pending.promise);
  first.threshold = 99; // The caller may also change its copy while detection is pending.
  whale.update({ threshold: 85, impactStyle: 'excited' });
  const later = await scan(rules(), frame);
  pending.resolve(frame);
  const original = await earlier;
  assert.equal(original.view.appliedThreshold, 95);
  assert.equal(original.view.score, 96);
  assert.deepEqual(later.view, { ...original.view, appliedThreshold: 85 });
});

// Probe known synthetic head centres in the returned box AND foreground.
// This checks the geometry available to the lens, not the physical projection.
function coveredHeads({ boxes, mask }, faces) {
  assert.equal(boxes.length, 1);
  const [left, top, width, height] = boxes[0];
  return faces.flatMap(({ rect: [x, y, w, h] }, i) => {
    const cx = x + w / 2;
    const cy = y + h / 2;
    if (cx < left || cx >= left + width || cy < top || cy >= top + height) return [];
    const row = mask[Math.floor(cy * mask.length)];
    return row.some((a, j) => j % 2 === 0 && a <= cx * 192 && cx * 192 < row[j + 1]) ? [i] : [];
  });
}

test('1-07 拥挤场景按清晰度限取 12 人，逐一换位时单框只覆盖一个合成头部中心', async () => {
  const profile = setup().rules();
  const people = Array.from({ length: 16 }, (_, i) => ({
    x: (i + 0.5) / 16,
    pixels: 79 - i,
    width: 5 / 192,
    height: 0.04,
    score: i === 12 ? 100 : 91, // The thirteenth candidate is outside the evaluation budget.
  }));
  const spans = people.map((_, i) => [12 * i + 2, 12 * i + 10]);
  for (let winner = 0; winner < 12; winner++) {
    const entries = people.map((p, i) => (i === winner ? { ...p, score: 96 } : p));
    const frame = scene(profile, entries);
    frame.w = 3072;
    frame.h = 2048;
    frame.mask = rows(...spans.flat());
    frame.instances = rows(...spans.flatMap((span, i) => [...span, i + 1]));
    const { view, diagnostic } = await scan(profile, frame);
    assert.equal(diagnostic.detected, 16);
    assert.equal(diagnostic.evaluated, 12);
    assert.equal(diagnostic.passed, 12);
    assert.equal(view.score, 96);
    assert.equal(view.lock, 0);
    assert.deepEqual(coveredHeads(view, frame.faces), [winner]);
    assert.deepEqual((await scan({ ...profile, threshold: 99 }, frame)).view, { state: 'empty' });
  }
});

test('1-07 / 1-08 两人重叠时只选可见赢家，缺实例且连成一片或只剩旁人时拒绝标记', async () => {
  const profile = setup().rules();
  const ambiguous = { state: 'empty', reason: 'ambiguous' };
  for (const gap of [16, 20, 24]) {
    for (const winner of [0, 1]) {
      const frame = scene(
        profile,
        [96 - gap / 2, 96 + gap / 2].map((col, i) => ({
          x: col / 192,
          score: i === winner ? 96 : 95,
        })),
      );
      frame.mask = rows(64, 128);
      for (const instances of [rows(64, 96, 1, 96, 128, 2), rows(64, 128, 1)]) {
        const { view, diagnostic } = await scan(profile, { ...frame, instances });
        assert.equal(diagnostic.passed, 2);
        assert.equal(view.score, 96);
        assert.equal(view.lock, 0);
        assert.deepEqual(coveredHeads(view, frame.faces), [winner]);
      }
      // The same heads without a reliable split must not light up together.
      assert.deepEqual((await scan(profile, frame)).view, ambiguous);
      const separated = { ...frame, mask: rows(64, 95, 97, 128) };
      const hit = (await scan(profile, separated)).view;
      assert.equal(hit.score, 96);
      assert.deepEqual(coveredHeads(hit, frame.faces), [winner]);
      // The neighbour can intersect the winner's rectangle even if the
      // winner is completely occluded. Never promote that neighbour.
      const [a, b] = winner === 0 ? [96, 128] : [64, 96];
      for (const threshold of [90, 95]) {
        const onlyNeighbour = { ...frame, mask: rows(a, b), instances: rows(a, b, 2 - winner) };
        assert.deepEqual((await scan({ ...profile, threshold }, onlyNeighbour)).view, ambiguous);
      }
    }
  }
});

test('1-08 赢家框外仅次名可见也不补位，不达阈值仍是普通空结果，旧模式不变', async () => {
  const profile = setup().rules();
  const frame = scene(profile, [
    { x: 0.25, score: 96 },
    { x: 0.75, score: 95 },
  ]);
  frame.mask = rows(124, 162);
  const { view, diagnostic } = await scan(profile, frame);
  assert.equal(diagnostic.passed, 2);
  assert.deepEqual(view, { state: 'empty', reason: 'ambiguous' });
  assert.deepEqual((await scan({ ...profile, threshold: 96 }, frame)).view, { state: 'empty' });
  const legacy = await scan({ ...profile, whale: false }, frame);
  assert.equal(legacy.view.state, 'found');
  assert.deepEqual(Object.keys(legacy.view).sort(), ['boxes', 'h', 'lock', 'mask', 'state', 'w']);
});

test('1-08 邻人转身只剩人体框，粘连前景仍拒绝高亮，分离后可重新寻找', async () => {
  const profile = setup().rules();
  const frame = scene(profile, [
    { x: 86 / 192, score: 96 },
    { x: 106 / 192, score: 92 },
  ]);
  frame.faces.pop();
  frame.mask = rows(64, 128);
  assert.deepEqual((await scan(profile, frame)).view, { state: 'empty', reason: 'ambiguous' });
  frame.mask = rows(64, 95, 97, 128);
  const { view } = await scan(profile, frame);
  assert.equal(view.score, 96);
  assert.deepEqual(view.mask, rows(64, 95));
  frame.mask = rows(84, 87);
  assert.deepEqual((await scan(profile, frame)).view, { state: 'empty', reason: 'ambiguous' });
});

test('1-09 三档蓄力不改变多人取舍、原分、本拍阈值及增量，命中、未命中和诊断都不暴露难度', async () => {
  const { whale, rules } = setup();
  const pair = scene(rules(), [
    { x: 0.25, score: 95, pixels: 100 },
    { x: 0.75, score: 96, pixels: 75 },
  ]);
  for (const impactStyle of ['shy', 'excited']) {
    for (const threshold of [0, 85, 95, 96, 99]) {
      whale.update({ threshold, impactStyle });
      const before = rules();
      const expected = await scan(before, pair);
      for (const chargeLevel of ['ripple', 'wave', 'surge']) {
        const { settings } = whale.update({ chargeLevel });
        assert.equal(settings.impactStyle, impactStyle);
        assert.deepEqual(rules(), before);
        const result = await scan(rules(), pair);
        assert.deepEqual(result, expected);
        assert.doesNotMatch(JSON.stringify(result), /chargeLevel|ripple|wave|surge/);
        if (threshold >= 96) assert.deepEqual(result.view, { state: 'empty' });
        else {
          assert.deepEqual(coveredHeads(result.view, pair.faces), [1]);
          assert.equal(result.view.score, 96);
          assert.equal(result.view.score - result.view.appliedThreshold, 96 - threshold);
        }
      }
    }
  }
});

test('1-07 两人即使有实例和高分几何，空前景或只有框外前景也不匹配', async () => {
  const profile = { ...setup().rules(), threshold: 0 };
  const frame = scene(profile, [
    { x: 0.45, score: 100 },
    { x: 0.55, score: 99 },
  ]);
  frame.instances = rows(64, 96, 1, 96, 128, 2);
  for (const mask of [rows(), rows(0, 5, 185, 192)]) {
    const { view, diagnostic } = await matchPhoto({
      profile,
      bytes,
      detector: { analyze: () => ({ ...frame, mask }) },
      stylist: { analyze: () => assert.fail('no foreground') },
    });
    assert.equal(diagnostic.detected, 2);
    assert.equal(diagnostic.evaluated, 0);
    assert.deepEqual(view, { state: 'empty' });
  }
});

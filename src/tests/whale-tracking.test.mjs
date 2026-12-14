import assert from 'node:assert/strict';
import test from 'node:test';
import { trackWhale } from '../server/whale-tracking.mjs';

const C = 192,
  R = 108;
const rect = (cx, top, width, height) => [(cx - width / 2) / C, top / R, width / C, height / R];
const rows = (...spans) => Array.from({ length: R }, () => [...spans]);

// Construct mode-2 observations only. The scene has neither an image nor
// any face, pose, instance, identity or style data available to the tracker.
function scene(...people) {
  const grid = Array.from({ length: R }, () => new Uint8Array(C));
  const boxes = [];
  for (const {
    cx,
    top = 10,
    width = 44,
    height = 88,
    confidence = 0.94,
    turned = false,
  } of people) {
    boxes.push([...rect(cx, top, width, height), confidence]);
    for (let y = top + 2; y < top + height - 2; y++) {
      const t = (y - top) / height;
      const half = Math.round(width * (t < 0.23 ? 0.18 : t < 0.65 ? 0.44 : 0.35));
      const start = cx - half + (turned ? Math.round(half * 0.65) : 0);
      grid[y].fill(1, start, cx + half);
      if (t > 0.8) grid[y].fill(0, cx - 2, cx + 2);
    }
  }
  const mask = grid.map((line) => {
    const row = [];
    for (let x = 0; x <= C; x++) if ((line[x - 1] ?? 0) !== (line[x] ?? 0)) row.push(x);
    return row;
  });
  return { w: 960, h: 540, boxes, mask };
}

function found(frame, box = frame.boxes[0].slice(0, 4)) {
  const { w, h, mask } = frame;
  return { state: 'found', w, h, boxes: [box], lock: 0, mask, score: 96, appliedThreshold: 95 };
}
const at = (cx) => scene({ cx });
const first = () => found(at(96));

test('1-08 连续静止、左右平移和回头，只返回新帧几何，位置不漂移也不依赖识别或分数', () => {
  let previous = first();
  const untouched = structuredClone(previous);
  const start = previous;
  for (let seq = 1; seq <= 120; seq++) {
    const cx = seq <= 15 ? 96 : 96 + Math.round(48 * Math.sin((seq - 15) * 0.13));
    const current = scene({ cx, turned: seq >= 35 && seq <= 45 });
    const original = structuredClone(current);
    // Neither the current frame nor the first result may supply identity cues.
    for (const key of ['faces', 'poses', 'instances', 'userId', 'score', 'appliedThreshold']) {
      Object.defineProperty(current, key, { get: () => assert.fail(key) });
    }
    const next = trackWhale(previous, current);
    assert.deepEqual(next, {
      w: 960,
      h: 540,
      lock: 0,
      boxes: [original.boxes[0].slice(0, 4)],
      mask: original.mask,
    });
    assert.notEqual(next.mask, current.mask);
    assert.notEqual(next.mask[40], current.mask[40]);
    assert.deepEqual(current.mask, original.mask);
    assert.deepEqual(current.boxes, original.boxes);
    previous = { ...next, state: 'tracking', seq };
  }
  assert.deepEqual(start, untouched);
});

test('1-08 首帧头肩裁切框能接全身，后续不得把巨大尺度跳变当作裁切', () => {
  const cropped = found(at(96), rect(96, 12, 24, 35));
  const next = trackWhale(cropped, at(100));
  assert.deepEqual(next.boxes, [rect(100, 10, 44, 88)]);
  assert.deepEqual(next.mask, at(100).mask);
  assert.equal(trackWhale({ ...cropped, state: 'tracking' }, at(100)), null);
});

test('1-08 镜头近邻保持间隙，乱序、邻人更清晰也不换目标或混入他人轮廓', () => {
  let previous = found(scene({ cx: 64 }, { cx: 126 }));
  for (const cx of [68, 71, 75, 76]) {
    const neighbour = { cx: 121, confidence: 1 };
    const target = { cx, confidence: 0.68 };
    const current = cx % 2 ? scene(neighbour, target) : scene(target, neighbour);
    const next = trackWhale(previous, current);
    assert.deepEqual(next.mask, at(cx).mask);
    assert.deepEqual(next.boxes, [rect(cx, 10, 44, 88)]);
    previous = { ...next, state: 'tracking' };
  }
  const atCrossing = scene({ cx: 80 }, { cx: 115 });
  assert.equal(trackWhale(previous, atCrossing), null);
  atCrossing.boxes.reverse();
  assert.equal(trackWhale(previous, atCrossing), null);
  const merged = scene({ cx: 76 }, { cx: 121 });
  merged.mask[42] = [58, 140];
  assert.equal(trackWhale(previous, merged), null);
});

test('1-08 两人交叉、同位置双框、只剩相邻者和低置信目标均停，不取分高者补位', () => {
  const previous = first();
  for (const frame of [
    scene({ cx: 88 }, { cx: 106 }),
    scene({ cx: 96 }, { cx: 96 }),
    scene({ cx: 98, confidence: 0.31 }, { cx: 148, confidence: 1 }),
    scene({ cx: 96, confidence: 0.2 }, { cx: 110, confidence: 0.99 }),
    scene({ cx: 96, confidence: 0.49 }),
    at(132),
    at(32),
    scene({ cx: 96, top: 31, height: 70 }),
    scene({ cx: 96, width: 14, height: 28 }),
    scene(),
  ])
    assert.equal(trackWhale(previous, frame), null);
});

test('1-08 只有邻人、微小噪点、遮挡或分裂前景不构成连续轮廓，丢失后不能延用', () => {
  const previous = first();
  const frame = at(96);
  for (const mask of [
    rows(),
    rows(1, 40),
    rows(94, 96),
    rows(74, 89, 103, 118),
    rows(76, 116).map((row, i) => (i < 46 ? [] : row)),
    rows(76, 116).map((row, i) => (i > 30 ? [] : row)),
    rows(76, 116).map((row, i) => (i === 45 ? [] : row)),
    rows(93, 102),
  ])
    assert.equal(trackWhale(previous, { ...frame, mask }), null);
  for (const state of ['empty', 'lost', 'failed', 'ended']) {
    assert.equal(trackWhale({ ...previous, state }, frame), null);
  }
  assert.equal(trackWhale(null, frame), null);
});

test('1-08 只输出当前连通前景，清除同框小块与相邻者，不填补两腿间空隙', () => {
  const frame = at(96);
  frame.mask[18].unshift(75, 78);
  frame.mask[35].push(145, 174);
  const result = trackWhale(first(), frame);
  assert.deepEqual(result.mask, at(96).mask);
  assert.equal(result.mask[88].length, 4);
});

test('1-08 同框的前景突然从左换到右仍要失跟，不能只根据框中心判定', () => {
  const left = { ...at(96), mask: rows(75, 88) };
  const right = { ...at(96), mask: rows(104, 117) };
  assert.ok(trackWhale(found(left), left));
  assert.ok(trackWhale(found(right), right));
  assert.equal(trackWhale(found(left), right), null);
});

test('1-08 图像两侧贴边可跟随，置信度临界值与无效极小框保守处理', () => {
  for (const cx of [22, 170]) {
    const previous = found(at(cx));
    const edge = scene({ cx, confidence: 0.55 });
    assert.deepEqual(trackWhale(previous, edge).mask, edge.mask);
    assert.equal(trackWhale(previous, scene({ cx, confidence: 0.549 })), null);
  }
  const tiny = { ...at(96), boxes: [[...rect(96, 10, 4, 8), 1]] };
  assert.equal(trackWhale(found(tiny), tiny), null);
});

test('1-08 完全相同的几何无法区分换位，前后两帧均不读取身份、设置或分数', () => {
  const previous = first();
  const frame = at(96);
  const expected = trackWhale(previous, frame);
  for (const obj of [previous, frame]) {
    for (const key of [
      'id',
      'label',
      'userId',
      'score',
      'appliedThreshold',
      'chargeLevel',
      'impactStyle',
    ]) {
      Object.defineProperty(obj, key, { get: () => assert.fail(key) });
    }
  }
  assert.deepEqual(trackWhale(previous, frame), expected);
});

test('1-08 损坏或缺失的相邻帧和方向变化一律返回 null，不抛异常或复用旧坐标', () => {
  const previous = first();
  const frame = at(96);
  const good = frame.boxes[0];
  for (const bad of [null, 1, undefined, {}, 'frame', [], { w: 960, h: 540 }]) {
    assert.equal(trackWhale(previous, bad), null);
    assert.equal(trackWhale(bad, frame), null);
  }
  for (const patch of [
    { w: 540, h: 960 },
    { w: 961 },
    { w: 0 },
    { w: NaN },
    { h: '540' },
    { h: 540.5 },
    { boxes: null },
    { boxes: [] },
    { boxes: Array(21).fill(good) },
    { boxes: [good, null] },
    { boxes: [good.slice(0, 4)] },
    { boxes: [[...good, 1]] },
    ...[-0.1, 1.2, NaN, null, '0.9', undefined, Infinity].flatMap((value) =>
      [0, 1, 2, 3, 4].map((i) => ({ boxes: [good.with(i, value)] })),
    ),
    { boxes: [good.with(2, 0)] },
    { boxes: [good.with(3, 0)] },
    { boxes: [good.with(0, 0.92)] },
    { boxes: [good.with(1, 0.9)] },
  ])
    assert.equal(trackWhale(previous, { ...frame, ...patch }), null);
  for (const mask of [
    null,
    [],
    rows().slice(1),
    [...rows(), []],
    ...[
      null,
      {},
      [12],
      [20, 21.5],
      [1, 194],
      [-4, 5],
      [3, 3],
      [8, 4],
      [1, 8, 6, 9],
      [2, 4, 4, 9],
      [NaN, 6],
      Array(194).fill(2),
    ].map((row) => frame.mask.with(0, row)),
  ]) {
    assert.equal(trackWhale(previous, { ...frame, mask }), null);
    assert.equal(trackWhale({ ...previous, mask }, frame), null);
  }
  for (const patch of [
    { lock: 1 },
    { boxes: [] },
    { boxes: [good] },
    { boxes: [previous.boxes[0], previous.boxes[0]] },
  ])
    assert.equal(trackWhale({ ...previous, ...patch }, frame), null);
});

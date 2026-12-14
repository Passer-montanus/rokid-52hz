import { test } from 'node:test';
import assert from 'node:assert/strict';
import { visualReceipt } from '../scripts/live-rtc-vision.mjs';

test('RTC 视觉试验的 RTM 回执只返回状态、分数与阈值', () => {
  const extra = {
    bytes: Buffer.alloc(2048),
    features: { outline: 'medium' },
    boxes: [[0, 0, 0, 0]],
    mask: [],
    settings: {},
    location: 'skip',
  };
  assert.deepEqual(visualReceipt({ ...extra, state: 'empty', score: 90 }), { state: 'empty' });
  assert.deepEqual(visualReceipt({ ...extra, state: 'found', score: 76, appliedThreshold: 75 }), {
    state: 'found',
    score: 76,
    appliedThreshold: 75,
  });
});
test('试验拒绝相等、越界、非整数与未识别结果', () => {
  for (const [score, appliedThreshold] of [
    [75, 75],
    [74, 75],
    [101, 90],
    [95.5, 90],
    [92, 89.5],
    [1, -1],
    [undefined, 90],
    [92, null],
  ]) {
    assert.throws(() => visualReceipt({ state: 'found', score, appliedThreshold }));
  }
  for (const state of [null, {}, { state: 'tracking' }, { state: 'other' }])
    assert.throws(() => visualReceipt(state));
});

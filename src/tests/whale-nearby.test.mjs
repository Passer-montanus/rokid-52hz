import test from 'node:test';
import assert from 'node:assert/strict';
import { nearbyMatch } from '../server/whale-personal.mjs';
import { history, moment, now, profile, reading } from './whale-personal-fixtures.mjs';

const position = { latitude: 0, longitude: 0, accuracy: 5, timestamp: now };
function role(p = profile(), patch = {}) {
  return {
    settings: p.snapshot().settings,
    signal: p.signal(),
    position: { ...position, ...patch },
  };
}
function compare(sender, peer, overrides) {
  return nearbyMatch({ sender, peer, now, radiusMeters: 100, ...overrides });
}
function symmetric(a, b, expected, overrides) {
  assert.deepEqual(compare(a, b, overrides), expected);
  assert.deepEqual(compare(b, a, overrides), expected);
}

test('1-01 / 1-02 两端同输入同信号，完整返回值只有整数分和双端较高阈值', () => {
  const a = profile({ settings: { threshold: 80, gender: 'other' } });
  const b = profile({ seed: 'other', settings: { threshold: 99 } });
  const expected = { score: 100, appliedThreshold: 99 };
  assert.deepEqual(a.matchingProfile().signal, b.signal());
  symmetric(role(a), role(b), expected);
  a.feedback(moment);
  a.update({ userId: '海风', impactStyle: 'excited', chargeLevel: 'ripple' });
  symmetric(role(a), role(b), expected);
  assert.deepEqual(a.signal(), b.signal());
});

test('1-01 先归一再取整，90 分必须严格超过双方阈值，交换顺序不改变结果', () => {
  // Only response changes by 0.5. Two of ten units of weight belong to it.
  const a = role(profile({ windows: [reading(65)] }));
  const b = role(profile({ windows: [reading(80)] }));
  for (let limit = 0; limit < 100; limit++) {
    a.settings.threshold = limit;
    b.settings.threshold = 57;
    const result = limit < 90 ? { score: 90, appliedThreshold: Math.max(limit, 57) } : null;
    symmetric(a, b, result);
  }
  a.settings.threshold = b.settings.threshold = 90;
  symmetric(a, b, null);
  assert.deepEqual(compare(a, role(profile({ windows: [reading(79)] }))), {
    score: 91,
    appliedThreshold: 90,
  });
});

test('1-01 极值、缺测、运动只影响有依据的轴，分数在 0 到 100 之间', () => {
  const s = { threshold: 0 };
  const a = role(profile({ settings: s }));
  const high = role(profile({ settings: s, windows: [reading(235)] }));
  const low = role(profile({ settings: s, windows: [reading(35)] }));
  const active = role(profile({ settings: s, windows: [reading(165, now, true)] }));
  symmetric(high, low, { score: 80, appliedThreshold: 0 });
  symmetric(a, high, { score: 100, appliedThreshold: 0 });
  symmetric(active, low, { score: 100, appliedThreshold: 0 });
  const wide = role(
    profile({ settings: s, days: history(7, { sleepHours: 24, restingBpm: 30, steps: 100000 }) }),
  );
  const narrow = role(
    profile({ settings: s, days: history(7, { sleepHours: 0, restingBpm: 150, steps: 0 }) }),
  );
  assert.equal(wide.signal.habit, 1);
  assert.equal(narrow.signal.habit, 0);
  symmetric(wide, narrow, null); // 0 == threshold
  for (let i = 0; i <= 20; i++) {
    const p = role(
      profile({ settings: s, days: history(7, { restingBpm: 45 + i * 3, steps: 500 * i }) }),
    );
    const result = compare(p, a);
    assert.ok(Number.isInteger(result.score) && result.score > 0 && result.score <= 100);
    symmetric(p, a, result);
  }
});

test('1-02 双向核对自填资料，any 不凭空推断性别，未选偏好不通过', () => {
  const a = role();
  const b = role();
  const genders = ['masculine', 'feminine', 'other', null];
  const preferences = ['any', 'masculine', 'feminine', null];
  for (const first of genders)
    for (const second of genders)
      for (const left of preferences)
        for (const right of preferences) {
          Object.assign(a.settings, { gender: first, preference: left, onboarded: left !== null });
          Object.assign(b.settings, {
            gender: second,
            preference: right,
            onboarded: right !== null,
          });
          const okay =
            left &&
            right &&
            (left === 'any' || left === second) &&
            (right === 'any' || right === first);
          symmetric(a, b, okay ? { score: 100, appliedThreshold: 90 } : null);
        }
});

test('1-02 任一端缺档或信号、单位、时钟、设置错误均拒绝，不使用演示档替代', () => {
  const a = role();
  const incomplete = role(profile({ days: history(6), windows: [reading(91)] }));
  assert.equal(incomplete.signal, null);
  for (const b of [
    a,
    incomplete,
    undefined,
    false,
    null,
    [],
    {},
    { ...a, settings: null },
    { ...a, signal: {} },
    { ...a, position: null },
    ...[
      { preference: null },
      { preference: 'other' },
      { gender: 'any' },
      { onboarded: false },
      { threshold: -1 },
      { threshold: '80' },
      { threshold: 100 },
      { threshold: 1.5 },
    ].map((s) => ({ ...a, settings: { ...a.settings, ...s } })),
    ...[
      { source: 'simulated' },
      { source: 'demo' },
      { days: 0 },
      { days: 6 },
      { days: 29 },
      { days: 7.5 },
      { frequencyHz: 0 },
      { frequencyHz: NaN },
      { frequencyHz: '52' },
      { rest: -1 },
      { rest: 65 },
      { habit: Infinity },
      { response: undefined },
      { response: 88 },
      { response: -0.1 },
      { response: '0.5' },
      { asOf: now - 30001 },
      { asOf: now + 1 },
      { asOf: now / 1000 },
    ].map((s) => ({ ...a, signal: { ...a.signal, ...s } })),
  ])
    symmetric(a, b, null);
  assert.equal(nearbyMatch(null), null);
  assert.equal(nearbyMatch(), null);
  for (const v of [undefined, null, '100', NaN, Infinity, 0, -1])
    symmetric(a, role(), null, { radiusMeters: v });
  for (const v of [undefined, null, 'now', NaN, Infinity, now + 0.5, now / 1000])
    symmetric(a, role(), null, { now: v });
});

test('1-02 经度跨日界线、纬度、精度叠加、位置新旧与未来时间边界均可复现', () => {
  const expected = { score: 100, appliedThreshold: 90 };
  const a = role();
  const at = (patch) => ({ ...a, position: { ...position, ...patch } });
  for (const patch of [
    { latitude: 90.1 },
    { latitude: -91 },
    { latitude: NaN },
    { latitude: null },
    { longitude: 181 },
    { longitude: -180.0001 },
    { longitude: '0' },
    { longitude: Infinity },
    { accuracy: 0 },
    { accuracy: -1 },
    { accuracy: 30.001 },
    { accuracy: '5' },
    { accuracy: NaN },
    { timestamp: now - 30_001 },
    { timestamp: now + 1 },
    { timestamp: now / 1000 },
    { timestamp: now - 0.5 },
    { timestamp: 'now' },
  ])
    symmetric(a, at(patch), null);
  symmetric(a, at({ accuracy: 30, timestamp: now - 30_000 }), expected);
  symmetric(a, at({ accuracy: 5 }), expected, { radiusMeters: 10 });
  symmetric(a, at({ accuracy: 5 }), null, { radiusMeters: 9.999 });
  symmetric(a, at({ latitude: 0.0008 }), expected); // 88.96 m plus 10 m
  symmetric(a, at({ latitude: 0.00081 }), null); // 90.07 m plus 10 m
  symmetric(a, at({ longitude: 0.0008, accuracy: 10 }), null);
  symmetric(at({ longitude: 179.9997 }), at({ longitude: -179.9997 }), expected);
  symmetric(at({ latitude: 60 }), at({ latitude: 60, longitude: 0.0015 }), expected);
  symmetric(a, at({ longitude: 0.0015 }), null);
});

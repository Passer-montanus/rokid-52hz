import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createStageWearable,
  readStageSamples,
  readStageSignal,
} from '../server/whale-stage-wearable.mjs';
import { nearbyMatch, readPersonal } from '../server/whale-signal.mjs';
import { DAY, frequency } from '../server/whale-wearable.mjs';

const start = Date.UTC(2026, 11, 12, 14);
const midnight = Date.UTC(2026, 11, 13);
const roles = ['sender', 'peer'];
const stream = (role, startAt = start) =>
  createStageWearable({ role, now: () => startAt, startAt });
const triple = ({ lowHz, frequencyHz, highHz }) => [lowHz, frequencyHz, highHz];
const latest = (portrait) => [portrait.band.lowHz, portrait.frequencyHz, portrait.band.highHz];

test('W01/W04 只接受两个角色与 UTC 整数时钟，显式读时不额外取时', () => {
  for (const role of [null, undefined, '', 'receiver', 'constructor', '__proto__', ['peer']])
    assert.throws(() => stream(role), /invalid_role/);
  assert.throws(() => createStageWearable({ role: 'sender', now: 1 }), /invalid_clock/);
  let clock = start;
  const peer = createStageWearable({ role: 'peer', now: () => clock });
  const initial = peer.read();
  for (const bad of [-1, 0.1, NaN, Infinity, null, '1', 8.64e15 + 1]) {
    clock = bad;
    assert.throws(() => stream('sender', bad), /invalid_clock/);
    assert.throws(() => peer.read(), /invalid_clock/);
    assert.throws(() => peer.setFrequencyHz(50), /invalid_clock/);
    assert.deepEqual(peer.read(start), initial);
  }
  clock = start;
  assert.deepEqual(peer.read(), initial);
});

test('W01/W04 两条流可重建、回拨、交错读取，外部改快照不改历史或另一角色', () => {
  const sender = stream('sender');
  const peer = stream('peer');
  const before = peer.read();
  const copy = sender.read();
  assert.deepEqual(Object.keys(copy).sort(), ['days', 'live', 'portrait', 'sampledAt', 'windows']);
  assert.notDeepEqual(copy.days, before.days);
  assert.notDeepEqual(copy.portrait.historyHz, before.portrait.historyHz);
  assert.notEqual(sender.read(start + 750).sampledAt, peer.read(start + 750).sampledAt);
  assert.deepEqual(copy, sender.read(start + 750));
  copy.days[0].steps = 0;
  copy.portrait.trendHz.fill(0);
  copy.portrait.band.lowHz = 0;
  copy.portrait.historyHz[0].at = 0;
  copy.live.steps = 0;
  copy.windows.at(-1).active = true;
  assert.deepEqual(sender.read(), stream('sender').read());
  assert.deepEqual(peer.read(), before);
  for (const delta of [15_555, 5 * DAY, 7_000, -3 * DAY, 80 * DAY, 0]) {
    for (const [role, original] of [
      ['sender', sender],
      ['peer', peer],
    ]) {
      const at = start + delta;
      const replay = createStageWearable({ role, now: () => at, startAt: start });
      assert.deepEqual(original.read(at), replay.read());
    }
  }
});

test('W05/W07 首页、四项读数与评审末日一致，估值独立于上下界中点', () => {
  const fixtures = {
    sender: {
      live: { heartRateBpm: 74, steps: 4386 },
      baseline: [7.2, 65],
      last: [51.2, 51.6, 52.6],
      trend: [51.8, 51.8, 52.2, 51.8, 51.8, 52.2, 51.6],
    },
    peer: {
      live: { heartRateBpm: 69, steps: 5373 },
      baseline: [7.3, 63],
      last: [51.2, 52.6, 53.5],
      trend: [52.6, 52.6, 51.9, 52.3, 52.6, 52.6, 52.6],
    },
  };
  for (const role of roles) {
    const { days, portrait: p, sampledAt, live } = stream(role).read();
    const expected = fixtures[role];
    assert.equal(sampledAt, start);
    assert.deepEqual(live, expected.live);
    assert.equal(days.length, 14);
    assert.equal(p.days, 14);
    assert.deepEqual([p.sleepHours, p.restingBpm], expected.baseline);
    assert.deepEqual(latest(p), expected.last);
    assert.deepEqual(triple(p.historyHz.at(-1)), expected.last);
    assert.equal(p.band.maxDays, 28);
    assert.equal(p.band.days, p.days);
    assert.deepEqual(p.trendHz, expected.trend);
    assert.notEqual((p.band.lowHz + p.band.highHz) / 2, p.frequencyHz);
  }
});

test('W02/W05/W06/W09 静止、步行、回落的实时显示与 120 秒静息过滤各自生效', () => {
  for (const role of roles) {
    const watch = stream(role);
    const [begin, end, peak, steps] = role === 'sender' ? [10, 75, 105, 4481] : [45, 100, 96, 5448];
    const base = watch.read();
    let prior = base.live;
    for (let sec = 0; sec <= end + 120; sec++) {
      const at = start + sec * 1000;
      const sample = watch.read(at);
      const { live, windows, sampledAt, portrait } = sample;
      const last = windows.at(-1);
      assert.equal(last.at, sampledAt);
      assert.equal(last.active, sec > begin && sec <= end);
      assert.deepEqual([live.heartRateBpm, live.steps], [last.heartRateBpm, last.steps]);
      assert.ok(live.steps >= prior.steps);
      assert.ok(Math.abs(live.heartRateBpm - prior.heartRateBpm) <= 2);
      if (sec <= begin) assert.equal(live.steps, base.live.steps);
      if (sec > begin && sec <= end) assert.ok(live.steps > prior.steps);
      if (sec === end) assert.deepEqual(live, { heartRateBpm: peak, steps });
      if (sec > end) assert.equal(live.steps, steps);
      if (sec > end && sec <= 160) assert.ok(live.heartRateBpm <= prior.heartRateBpm);
      if (sec === 160) assert.equal(live.heartRateBpm, role === 'sender' ? 75 : 73);
      assert.deepEqual(portrait, base.portrait);
      const old = readPersonal(sample, at);
      const signal = readStageSignal(sample, at);
      assert.deepEqual(signal, { ...old.signal, frequencyHz: portrait.frequencyHz });
      assert.equal(signal.response === null, sec > begin);
      assert.equal(old.live === null, sec > begin);
      prior = live;
    }
    const justAfter = start + (end + 120) * 1000 + 1;
    const recovered = watch.read(justAfter);
    assert.notEqual(readStageSignal(recovered, justAfter).response, null);
    assert.ok(recovered.windows.at(-1).at - recovered.windows[0].at >= 120_000);
  }
});

test('W02/W06 非整秒起步并在走动中跨 UTC 零点，步数清零，心率和运动过滤不中断', () => {
  for (const role of roles) {
    const t0 = midnight - 60_317;
    const watch = stream(role, t0);
    const previous = watch.read(midnight - 1);
    const next = watch.read(midnight);
    assert.ok(previous.live.steps > 0);
    assert.equal(next.live.steps, 0);
    assert.equal(next.sampledAt, midnight);
    assert.ok(Math.abs(previous.live.heartRateBpm - next.live.heartRateBpm) <= 1);
    assert.equal(next.days.at(-1).at, midnight - DAY);
    assert.equal(next.days.at(-1).steps, previous.live.steps);
    assert.deepEqual(next.days.slice(0, -1), previous.days.slice(1));
    assert.deepEqual(next.portrait.historyHz.slice(0, -1), previous.portrait.historyHz.slice(1));
    assert.equal(next.windows.at(-1).active, true);
    assert.equal(readStageSignal(next, midnight).response, null);
    assert.ok(watch.read(midnight + 5_000).live.steps > 0);
    assert.deepEqual(watch.read(midnight - 1), previous);
    for (const offset of [-6_537, -1, 0, 1, 257, 606, 12_760, 120_000, 121_001]) {
      const at = midnight + offset;
      const { windows, sampledAt } = watch.read(at);
      assert.ok(sampledAt <= at);
      assert.equal(windows.at(-1).at, sampledAt);
      assert.ok(sampledAt - windows[0].at >= 120_000);
      for (let i = 1; i < windows.length; i++) assert.ok(windows[i - 1].at < windows[i].at);
    }
  }
});

test('W02/W05/W06 次日按各自日程继续活动，日末总步数与次日已完成记录相符', () => {
  const activeMinutes = [];
  for (const role of roles) {
    const watch = stream(role, start + 137);
    const active = [];
    const first = watch.read(midnight);
    let steps = first.live.steps;
    assert.equal(steps, 0);
    for (let minute = 1; minute < 1440; minute++) {
      const at = midnight + minute * 60_000;
      const sample = watch.read(at);
      assert.ok(sample.live.steps >= steps);
      if (minute % 2 === 0) {
        for (let i = 1; i < sample.windows.length; i++) {
          const current = sample.windows[i];
          const previous = sample.windows[i - 1];
          if (current.at === midnight) assert.equal(current.steps, 0);
          else {
            assert.ok(current.steps >= previous.steps);
            if (current.steps > previous.steps) assert.equal(current.active, true);
          }
        }
      }
      if (sample.windows.at(-1).active) {
        active.push(minute);
        assert.ok(sample.live.steps > steps);
        assert.equal(readStageSignal(sample, at).response, null);
      }
      if (minute % 60 === 0) assert.deepEqual(sample.portrait, first.portrait);
      steps = sample.live.steps;
    }
    assert.ok(active.length > 0);
    activeMinutes.push(active);
    const following = watch.read(midnight + DAY);
    assert.equal(following.live.steps, 0);
    assert.ok(steps > 5_000 && steps < 12_000);
    assert.equal(following.days.at(-1).steps, steps);
  }
  assert.notDeepEqual(activeMinutes[0], activeMinutes[1]);
});

test('W02/W09 午夜落在采样间隔或最后一步时，跨日总步数守恒且没有静止加步', () => {
  for (const role of roles) {
    const target = role === 'sender' ? 4481 : 5448;
    for (const offset of [21_137, 47_137, 60_317, 74_999, 75_000, 99_999, 100_000]) {
      const watch = stream(role, midnight - offset);
      const previous = watch.read(midnight - 1);
      const next = watch.read(midnight + 120_000);
      assert.equal(next.days.at(-1).steps, previous.live.steps);
      assert.equal(previous.live.steps + next.live.steps, target);
      const rows = next.windows.filter((row) => row.at >= midnight);
      assert.equal(rows[0].steps, 0);
      for (let i = 1; i < rows.length; i++) {
        assert.ok(rows[i].steps >= rows[i - 1].steps);
        if (rows[i].steps > rows[i - 1].steps) assert.equal(rows[i].active, true);
      }
    }
  }
});

test('W07/W08 43 日可回溯，逐日独立复算 30 个快照，7–30 日任意缩放保留交集', () => {
  for (const role of roles) {
    const watch = stream(role);
    const { portrait } = watch.read();
    const points = portrait.historyHz;
    assert.equal(points.length, 30);
    const inputs = new Set();
    for (let i = 0; i < points.length; i++) {
      const at = start - (29 - i) * DAY;
      const past = watch.read(at);
      const days = past.days;
      assert.equal(days.length, 14);
      assert.equal(past.portrait.historyHz.length, i + 1);
      assert.deepEqual(past.portrait.historyHz, points.slice(0, i + 1));
      assert.equal(points[i].at, midnight - (31 - i) * DAY);
      for (const [index, row] of days.entries()) {
        assert.equal(row.at, points[i].at - (13 - index) * DAY);
        assert.ok(row.at < at);
        inputs.add(row.at);
      }
      const rates = days.map(({ sleepHours, restingBpm, steps }) =>
        frequency(sleepHours, restingBpm, steps),
      );
      const ordered = rates.toSorted((a, b) => a - b);
      const middle = rates.slice(7).sort((a, b) => a - b)[3];
      const expected = [ordered[1], middle, ordered[12]].map((n) => Number(n.toFixed(1)));
      assert.deepEqual(triple(points[i]), expected);
      assert.deepEqual(latest(past.portrait), expected);
    }
    assert.equal(inputs.size, 43);
    for (let span = 7; span <= 30; span++) {
      const visible = watch.read().portrait.historyHz.slice(-span);
      assert.deepEqual(visible.slice(-7), points.slice(-7));
      assert.deepEqual(
        visible.slice(-7).map((d) => d.frequencyHz),
        portrait.trendHz,
      );
    }
    assert.equal(watch.read(start - 30 * DAY).portrait, null);
    assert.deepEqual(watch.read(start + 29 * DAY).portrait.historyHz[0], points.at(-1));
  }
});

// Invert only the steps term of the existing daily mapping for boundary cases.
function daysFor(rates) {
  return rates.map((hz, i) => ({
    at: midnight - (rates.length - i + 1) * DAY,
    sleepHours: 7,
    restingBpm: 65,
    steps: Math.round(8000 + (hz - 52) * 2500),
  }));
}

test('W10 只移动一界，估值可偏低、偏高或偶然居中，带宽由样本决定', () => {
  const first = [50, 51, 51.8, 52, 52.2, 53, 54];
  const week = [51.7, 51.4, 51.2, 51.6, 51.1, 51.5, 51.3];
  const from = (a, b) =>
    latest(readStageSamples({ days: daysFor(a.concat(b)), windows: [] }, start).portrait);
  assert.deepEqual(from(first, week), [51, 51.4, 53]);
  assert.deepEqual(from(first.with(1, 50.8), week), [50.8, 51.4, 53]);
  assert.deepEqual(from(first.with(5, 53.7), week), [51, 51.4, 53.7]);
  assert.deepEqual(
    from(
      first,
      week.map((hz) => hz + 1.2),
    ),
    [51, 52.6, 53],
  );
  assert.deepEqual(
    from(
      first,
      week.map((hz) => hz + 0.6),
    ),
    [51, 52, 53],
  );
});

test('W03/W08/W10 短历史、缺日和缺字段均不插值，不借用今天或未来的数据', () => {
  const days = daysFor(Array.from({ length: 43 }, (_, i) => 51 + (i % 16) / 10));
  const windows = stream('sender').read().windows;
  const from = (rows) => readStageSamples({ days: rows, windows }, start);
  const full = from(days);
  for (const short of [
    [],
    days.slice(-6),
    days.slice(-7),
    days.slice(-13),
    days.slice(0, -1),
    days.with(-3, null),
    days.with(-4, { ...days.at(-4), steps: null }),
    days.with(-7, { ...days.at(-7), sleepHours: NaN }),
    days.with(-2, { ...days.at(-2), restingBpm: undefined }),
  ]) {
    const snapshot = from(short);
    assert.equal(snapshot.portrait, null);
    assert.equal(readStageSignal(snapshot, start), null);
    assert.deepEqual(snapshot.live, full.live);
  }
  const gap = from(days.toSpliced(15, 1));
  assert.deepEqual(gap.portrait.historyHz, full.portrait.historyHz.toSpliced(2, 14));
  assert.deepEqual(from([...days, { ...days[0], at: start }, { ...days[1], at: midnight }]), full);
  assert.throws(() => from(days.toReversed()), /invalid_stage_days/);
  assert.throws(() => from([...days, days.at(-1)]), /invalid_stage_days/);
  assert.deepEqual(from(days), full);
});

test('W03/W06/W09 过期保留最后采样时刻，断开无脉搏，恢复后仍执行运动过滤', () => {
  const watch = stream('sender');
  const { days, windows, live } = watch.read();
  const at = (delta, rows = windows) => readStageSamples({ days, windows: rows }, start + delta);
  const fresh = at(14_999);
  assert.deepEqual(fresh.live, live);
  assert.equal(fresh.sampledAt, start);
  const stale = at(15_000);
  assert.equal(stale.live, null);
  assert.equal(stale.sampledAt, start);
  assert.equal(readStageSignal(stale, start + 15_000).response, null);
  assert.equal(readPersonal(stale, start + 15_000).signal.response, null);
  const offline = at(16_000, []);
  assert.equal(offline.sampledAt, null);
  assert.equal(offline.live, null);
  assert.deepEqual(offline.portrait, fresh.portrait);
  assert.equal(readStageSignal(offline, start + 16_000).response, null);
  const resumed = watch.read(start + 20_000).windows.at(-1);
  assert.deepEqual(at(0, windows.concat(resumed)), at(0));
  const restored = at(20_000, windows.concat(resumed));
  assert.deepEqual(restored.live, { heartRateBpm: 80, steps: 4396 });
  assert.equal(restored.sampledAt, start + 20_000);
  assert.equal(readStageSignal(restored, start + 20_000).response, null);
  assert.equal(readStageSignal(restored, start), null);
  assert.equal(readStageSignal(restored, midnight), null);
  assert.throws(() => at(0, windows.toReversed()), /invalid_stage_windows/);
  assert.throws(() => at(0, [{ ...windows[0], active: undefined }]), /invalid_stage_windows/);
  const before = watch.read(midnight - 1);
  const after = readStageSamples(before, midnight);
  assert.equal(after.sampledAt, before.sampledAt);
  assert.equal(after.live, null);
});

test('W11 仅对端可调，47.0–57.0 每一档都同步，拒绝非法输入且不积累偏移', () => {
  const sender = stream('sender');
  const peer = stream('peer');
  const mine = sender.read();
  const auto = peer.read();
  const original = readStageSignal(auto, start);
  assert.throws(() => sender.setFrequencyHz(51.6), /peer_only/);
  assert.throws(() => sender.setFrequencyHz(null), /peer_only/);
  for (let tenths = 470; tenths <= 570; tenths++) {
    const hz = tenths / 10;
    peer.setFrequencyHz(hz);
    const sample = peer.read();
    const { portrait: p, ...other } = sample;
    const { portrait: base, ...raw } = auto;
    assert.deepEqual(other, raw);
    assert.deepEqual(p.historyHz.slice(0, -1), base.historyHz.slice(0, -1));
    assert.deepEqual(latest(p), [(tenths - 14) / 10, hz, (tenths + 9) / 10]);
    assert.deepEqual(triple(p.historyHz.at(-1)), latest(p));
    assert.deepEqual(p.trendHz, base.trendHz.with(-1, hz));
    assert.deepEqual(readStageSignal(sample, start), { ...original, frequencyHz: hz });
  }
  const selected = peer.read();
  for (const bad of [undefined, '52', 46.9, 57.1, 51.25, Infinity, -Infinity, NaN, {}, false]) {
    assert.throws(() => peer.setFrequencyHz(bad), /invalid_frequency_hz/);
    assert.deepEqual(peer.read(), selected);
  }
  assert.deepEqual(sender.read(), mine);
  assert.deepEqual(stream('peer').read(), auto);
  peer.setFrequencyHz(null);
  assert.deepEqual(peer.read(), auto);
});

test('W11 同一时刻调频后沿用运动过滤，跨日保留已显示的值，恢复自动不追改前日', () => {
  let at = start + 80_000;
  const watch = createStageWearable({ role: 'peer', now: () => at, startAt: start });
  const reference = stream('peer');
  watch.setFrequencyHz(51.6);
  const active = watch.read();
  assert.deepEqual(watch.read(start), reference.read());
  assert.equal(readStageSignal(active, at).response, null);
  assert.equal(readStageSignal(active, at).frequencyHz, 51.6);
  assert.deepEqual(active.live, reference.read(at).live);
  at = midnight;
  const next = watch.read();
  const natural = reference.read(at);
  assert.deepEqual(next.portrait.historyHz.slice(0, -1), active.portrait.historyHz.slice(1));
  assert.deepEqual(next.days, natural.days);
  assert.deepEqual(next.windows, natural.windows);
  assert.equal(next.live.steps, 0);
  assert.equal(next.portrait.frequencyHz, 51.6);
  assert.equal(next.portrait.trendHz.at(-1), 51.6);
  assert.equal(readStageSignal(next, at).frequencyHz, 51.6);
  assert.deepEqual(triple(next.portrait.historyHz.at(-1)), latest(next.portrait));
  at += 1;
  watch.setFrequencyHz(55.4);
  assert.equal(watch.read().portrait.frequencyHz, 55.4);
  assert.deepEqual(watch.read(midnight), next);
  at += 1;
  watch.setFrequencyHz(null);
  const reset = watch.read();
  assert.deepEqual(latest(reset.portrait), latest(natural.portrait));
  assert.deepEqual(reset.portrait.historyHz.at(-2), active.portrait.historyHz.at(-1));
  assert.deepEqual(watch.read(start + 80_000), active);
});

test('W04/W09/W11 以独立信号运行原附近评分，调频能改变结果，仍需双方偏好和有效时钟', () => {
  const sender = stream('sender');
  const peer = stream('peer');
  const side = (watch) => ({
    signal: readStageSignal(watch.read(), start),
    settings: { preference: 'any', gender: null, threshold: 90 },
    position: { latitude: 0, longitude: 0, accuracy: 1, timestamp: start },
  });
  const testPair = (other, now = start) =>
    nearbyMatch({ sender: side(sender), peer: other, now, radiusMeters: 100 });
  peer.setFrequencyHz(51.6);
  const close = side(peer);
  assert.ok(testPair(close).score > 90);
  peer.setFrequencyHz(57);
  assert.equal(testPair(side(peer)), null);
  assert.ok(testPair(close).score > 90);
  assert.equal(testPair(close, start + 30_001), null);
  close.settings.preference = null;
  assert.equal(testPair(close), null);
});

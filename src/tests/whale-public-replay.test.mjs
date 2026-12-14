import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { matchPhoto } from '../server/matcher.mjs';
import {
  createPersonalProfile,
  createPublicReplayProfile,
  nearbyMatch,
} from '../server/whale-personal.mjs';
import { createWhaleProfile } from '../server/whale-profile.mjs';
import { day, fixed, history, moment, now, reading } from './whale-personal-fixtures.mjs';

// Entirely synthetic. Offsets cross a leap day and include unobserved days.
const start = Date.UTC(2024, 1, 20);
const yesterday = Date.UTC(2026, 11, 11);
const offsets = [0, 2, 5, 6, 9, 10, 13, 16, 21, 27];
const dateOf = (i) => new Date(start + i * day).toISOString().slice(0, 10);
const series = (length = 7) =>
  Array.from({ length }, (_, i) => ({
    date: dateOf(i),
    restingBpm: 65,
    sleepHours: 7,
    steps: 8000,
  }));
function replay(options = {}) {
  return createPublicReplayProfile({ now: fixed.now, days: series(), ...options });
}
function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'whale-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'sample.json') };
}

test('R2.1 仅新回放档初始 75，重启尊重修改值，不产生偏好、位置、性别或接收许可', (t) => {
  const { file } = folder(t);
  const first = replay({ file });
  const snapshot = first.snapshot();
  assert.deepEqual(snapshot.settings, {
    userId: snapshot.settings.userId,
    threshold: 75,
    preference: null,
    gender: null,
    impactStyle: 'shy',
    chargeLevel: 'wave',
    onboarded: false,
  });
  assert.equal(snapshot.source, 'public-replay');
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.sampledAt, yesterday);
  assert.equal(snapshot.live, null);
  assert.equal(snapshot.portrait.frequencyHz, 52);
  assert.equal(first.signal().response, null);
  assert.equal(first.matchingProfile().threshold, 75);
  assert.deepEqual(first.matchingProfile().votes, { posture: {}, outline: {} });
  assert.doesNotMatch(
    JSON.stringify(snapshot),
    /receiving|permission|position|latitude|longitude|score/,
  );
  assert.deepEqual(replay({ file }).snapshot(), snapshot);
  for (const threshold of [83, 90, 99, 0]) {
    const edited = first.update({ threshold });
    assert.equal(edited.source, 'public-replay');
    assert.equal(edited.settings.threshold, threshold);
    assert.deepEqual(replay({ file }).snapshot(), edited);
    assert.equal(replay({ file }).matchingProfile().threshold, threshold);
  }
  assert.equal(replay().snapshot().settings.threshold, 75);
  assert.equal(createPersonalProfile(fixed).snapshot().settings.threshold, 90);
  assert.equal(createWhaleProfile(fixed).snapshot().settings.threshold, 90);
});

test('R2.0 原始日期映射到昨日 UTC，跨闰日保留缺口和数值，基线、历史参照与同输入个人算法一致', () => {
  const days = offsets.map((n, i) => ({
    date: dateOf(n),
    restingBpm: 61.5 + i,
    sleepHours: 6 + i / 6,
    steps: 5600 + i * 555,
  }));
  const original = structuredClone(days);
  const p = replay({ days });
  assert.deepEqual(days, original);
  const mapped = days.map(({ date, ...values }, i) => ({
    at: yesterday - (27 - offsets[i]) * day,
    ...values,
  }));
  const person = createPersonalProfile(fixed);
  person.update({ threshold: 75 });
  const expected = person.ingest({ source: 'provided', days: mapped });
  const snapshot = p.snapshot();
  assert.equal(snapshot.portrait.days, 10);
  assert.equal(snapshot.portrait.band.days, 10);
  assert.equal(snapshot.portrait.restingBpm, 66);
  assert.equal(snapshot.portrait.sleepHours, 6.75);
  assert.deepEqual(snapshot, { ...expected, source: 'public-replay', settings: snapshot.settings });
  assert.deepEqual(p.signal(), person.signal());
  assert.deepEqual(p.matchingProfile(), person.matchingProfile());
  // At this point eight actual days are complete. Compressing the gaps
  // would leave only three prior days and lose the historical reference.
  const mark = { ...moment, at: now - 7 * day };
  assert.equal(p.feedback(mark).source, 'public-replay');
  person.feedback(mark);
  assert.deepEqual(p.matchingProfile(), person.matchingProfile());
  const compact = createPersonalProfile(fixed);
  compact.ingest({
    source: 'provided',
    days: mapped.map((d, i) => ({
      ...d,
      at: yesterday - (9 - i) * day,
    })),
  });
  compact.feedback(mark);
  assert.notDeepEqual(compact.matchingProfile().reference, p.matchingProfile().reference);
  const before = p.matchingProfile();
  days[0].restingBpm = 0;
  days.splice(1);
  snapshot.portrait.trendHz.fill(0);
  assert.deepEqual(p.matchingProfile(), before);
  assert.deepEqual(p.snapshot().portrait, expected.portrait);
});

test('R2.0 UTC 过零点与时钟回拨只平移时间轴，7 到 28 天的回放不老化也不补实时值', () => {
  const midnight = Date.UTC(2026, 2, 9);
  let clock = midnight - 1;
  const all = Array.from({ length: 22 }, (_, i) =>
    replay({ days: series(7 + i), now: () => clock }),
  );
  for (const delta of [-1, 0, 1, 29 * day, 366 * day, -30 * day, 0]) {
    clock = midnight + delta;
    for (const [i, profile] of all.entries()) {
      const sample = profile.snapshot();
      assert.equal(sample.sampledAt, midnight + (Math.floor(delta / day) - 1) * day);
      assert.equal(sample.portrait.days, 7 + i);
      assert.equal(sample.portrait.frequencyHz, 52);
      assert.equal(sample.live, null);
      assert.equal(profile.signal().response, null);
      assert.equal(profile.signal().asOf, clock);
    }
  }
});

test('R2.0 无效日期、乱序、重复、越界与夹带字段在创建文件前拒绝，不排序、修复或回退', (t) => {
  const { file } = folder(t);
  const rows = series();
  const accessor = series();
  Object.defineProperty(accessor, 2, { get: () => assert.fail('array accessor') });
  const property = {
    ...rows[0],
    get steps() {
      assert.fail('field accessor');
    },
  };
  const replace = (value) => rows.with(0, value);
  for (const days of [
    null,
    undefined,
    {},
    'sample',
    [],
    series(6),
    series(29),
    new Array(7),
    accessor,
    replace(property),
    rows.toReversed(),
    rows.with(5, rows[4]),
    rows.with(6, { ...rows[6], date: dateOf(28) }),
    replace(null),
    replace([]),
    replace(Object.create(rows[0])),
    ...[
      '2023-02-29',
      '2024-02-30',
      '2024-00-01',
      '2024-01-00',
      '2023-13-14',
      '2024-2-18',
      '2024-02-19T00:00:00Z',
      ' 2024-02-19',
      '',
      20240219,
      null,
    ].map((date) => replace({ ...rows[0], date })),
    ...[
      { restingBpm: 29 },
      { restingBpm: 151 },
      { restingBpm: '65' },
      { restingBpm: NaN },
      { sleepHours: -1 },
      { sleepHours: 25 },
      { sleepHours: null },
      { sleepHours: Infinity },
      { steps: -1 },
      { steps: 100001 },
      { steps: 0.5 },
      { steps: undefined },
      { steps: '8000' },
      { at: now },
      { source: 'device' },
      { userId: 'ignored' },
      { heartRateBpm: 80 },
      { windows: [] },
      { liked: true },
      { position: {} },
      { gender: 'other' },
      { score: 99 },
      { [Symbol('untrusted')]: true },
    ].map((patch) => replace({ ...rows[0], ...patch })),
  ]) {
    assert.throws(() => replay({ file, days }), /^TypeError: invalid_public_replay$/);
    assert.equal(existsSync(file), false);
  }
  assert.equal(replay({ file, days: rows }).snapshot().ready, true);
});

test('R2.0 两种入口不相互导入，回放更新和反馈永远不暴露实时值，也不接受预填标签', (t) => {
  const { file } = folder(t);
  const p = replay({ file });
  const before = readFileSync(file, 'utf8');
  const personal = createPersonalProfile(fixed);
  const ordinary = { source: 'provided', days: history(), windows: [reading(91)] };
  for (const input of [ordinary, { source: 'manual', moments: [moment] }, null, {}, series()]) {
    assert.throws(() => p.ingest(input), /^TypeError: invalid_ingest$/);
  }
  for (const patch of [
    { source: 'personal' },
    { moments: [moment] },
    { days: history() },
    { live: reading(91) },
    { receiving: true },
    { position: {} },
  ]) {
    assert.throws(() => p.update(patch), /invalid_settings/);
  }
  assert.throws(() => p.feedback({ ...moment, source: 'provided' }), /invalid_feedback/);
  assert.throws(() => personal.ingest({ ...ordinary, source: 'public-replay' }), /invalid_ingest/);
  assert.throws(() => personal.ingest({ source: 'provided', days: series() }), /invalid_ingest/);
  assert.equal(personal.snapshot().ready, false);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.deepEqual(p.matchingProfile().votes, { posture: {}, outline: {} });
  const imported = personal.ingest(ordinary);
  assert.equal(imported.live.heartRateBpm, 91);
  assert.equal(imported.source, 'personal');
  const changed = p.update({ gender: 'other', preference: 'any' });
  for (const value of [changed, p.feedback(moment), p.snapshot()]) {
    assert.equal(value.source, 'public-replay');
    assert.equal(value.sampledAt, yesterday);
    assert.equal(value.live, null);
    assert.equal(value.settings.onboarded, true);
    assert.equal(value.settings.gender, 'other');
    assert.equal(value.settings.threshold, 75);
  }
  assert.equal(p.signal().response, null);
  assert.deepEqual(personal.snapshot(), imported);
});

test('R2.0 回放文件只留本模式设置与明确反馈，重开必须重新提供有效样本', (t) => {
  const { file } = folder(t);
  const p = replay({ file });
  p.update({ userId: '样本甲', threshold: 81, gender: 'masculine', preference: 'feminine' });
  p.feedback(moment);
  p.feedback(moment);
  p.feedback({ ...moment, liked: false });
  const disk = readFileSync(file, 'utf8');
  const saved = JSON.parse(disk);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(Object.keys(saved).sort(), ['moments', 'settings', 'version']);
  assert.deepEqual(saved.moments, [{ ...moment, source: 'manual', liked: false }]);
  assert.doesNotMatch(
    disk,
    /date|2024-|restingBpm|heartRateBpm|steps|sleepHours|live|frequencyHz|signal|windows|days|position|thresholdScore/,
  );
  assert.throws(() => createPublicReplayProfile({ file, now: fixed.now }), /invalid_public_replay/);
  assert.throws(() => replay({ file, days: series(6) }), /invalid_public_replay/);
  assert.equal(readFileSync(file, 'utf8'), disk);
  const reopened = replay({ file });
  assert.deepEqual(reopened.snapshot(), p.snapshot());
  assert.deepEqual(reopened.matchingProfile(), p.matchingProfile());
  const other = replay({ file, days: series(12).map((d) => ({ ...d, sleepHours: 8 })) });
  assert.equal(other.snapshot().portrait.frequencyHz, 53.6);
  assert.equal(other.snapshot().portrait.days, 12);
  assert.deepEqual(other.snapshot().settings, p.snapshot().settings);
  assert.equal(readFileSync(file, 'utf8'), disk);
});

test('R2.0 误指个人档、旧模拟档或回放档均拒绝跨模式打开，损坏的回放文件不覆盖', (t) => {
  const { file, dir } = folder(t);
  const privatePath = join(dir, 'person.json');
  const oldPath = join(dir, 'simulated.json');
  const person = createPersonalProfile({ ...fixed, file: privatePath });
  person.update({ threshold: 98 });
  person.ingest({ source: 'provided', days: history() });
  createWhaleProfile({ ...fixed, file: oldPath });
  const p = replay({ file });
  const sampleContent = readFileSync(file, 'utf8');
  for (const path of [privatePath, oldPath]) {
    const before = readFileSync(path, 'utf8');
    assert.throws(() => replay({ file: path }), /settings_unavailable/);
    assert.equal(readFileSync(path, 'utf8'), before);
  }
  for (const create of [createPersonalProfile, createWhaleProfile]) {
    assert.throws(() => create({ ...fixed, file }), /settings_unavailable/);
    assert.equal(readFileSync(file, 'utf8'), sampleContent);
  }
  const valid = JSON.parse(sampleContent);
  for (const contents of [
    '{',
    '{}',
    'null',
    ...[
      { ...valid, days: series() },
      { ...valid, windows: [reading(80)] },
      { ...valid, live: null },
      { ...valid, version: 'whale-personal-1' },
      { ...valid, moments: null },
      { ...valid, moments: [{ ...moment, source: 'device' }] },
      { ...valid, moments: [{ ...moment, source: 'provided' }] },
      { ...valid, settings: { ...valid.settings, threshold: 100 } },
      { ...valid, settings: { ...valid.settings, gender: 'unknown' } },
    ].map((data) => JSON.stringify(data)),
  ]) {
    writeFileSync(file, contents);
    assert.throws(() => replay({ file }), /^Error: settings_unavailable$/);
    assert.equal(readFileSync(file, 'utf8'), contents);
  }
  writeFileSync(file, sampleContent);
  assert.deepEqual(replay({ file }).snapshot(), p.snapshot());
  assert.deepEqual(
    createPersonalProfile({ ...fixed, file: privatePath }).snapshot(),
    person.snapshot(),
  );
});

test('R2.0 回放设置与反馈写盘失败不更改运行中状态，路径恢复后可重试', (t) => {
  const { file, dir } = folder(t);
  const p = replay({ file });
  const initial = p.snapshot(),
    original = p.matchingProfile();
  renameSync(file, file + '.saved');
  mkdirSync(file);
  const change = () => p.update({ threshold: 89 });
  const feedback = () => p.feedback(moment);
  for (const submit of [change, feedback]) {
    assert.throws(submit, /^Error: settings_unavailable$/);
    assert.deepEqual(p.snapshot(), initial);
    assert.deepEqual(p.matchingProfile(), original);
    assert.deepEqual(readdirSync(dir).sort(), ['sample.json', 'sample.json.saved']);
  }
  rmSync(file, { recursive: true });
  renameSync(file + '.saved', file);
  assert.deepEqual(replay({ file }).snapshot(), initial);
  change();
  feedback();
  assert.deepEqual(replay({ file }).matchingProfile(), p.matchingProfile());
  assert.equal(p.snapshot().settings.threshold, 89);
});

test('R2.1 同样的日数据沿用个人单拍分数，初始 75 可试，同一画面仅在明确反馈后改变分数', async () => {
  const p = replay();
  const real = createPersonalProfile(fixed);
  real.ingest({ source: 'provided', days: history().map((d) => ({ ...d, at: d.at - day / 2 })) });
  real.update({ threshold: 75 });
  const shot = (person) =>
    matchPhoto({
      profile: person.matchingProfile(),
      detector: {
        analyze: () => ({
          w: 960,
          h: 540,
          mask: Array.from({ length: 108 }, () => [72, 120]),
          faces: [{ rect: [0.46, 0.16, 0.08, 0.115], confidence: 0.98, pixels: 90 }],
          boxes: [[0.375, 0.1, 0.25, 0.8, 0.95]],
          poses: [
            [
              [1, 0.4, 0.325, 0.9],
              [2, 0.6, 0.325, 0.9],
            ],
          ],
        }),
      },
      stylist: { analyze: () => assert.fail('style model must stay off') },
    });
  assert.deepEqual(p.matchingProfile(), real.matchingProfile());
  const first = await shot(p);
  assert.deepEqual(first, await shot(real));
  assert.equal(first.view.appliedThreshold, 75);
  assert.equal(first.view.score, 92);
  assert.deepEqual(first.features, moment.features);
  assert.deepEqual(await shot(p), first);
  assert.deepEqual(p.matchingProfile().votes, { posture: {}, outline: {} });
  assert.equal(p.feedback({ ...moment, features: first.features }).source, 'public-replay');
  assert.equal((await shot(p)).view.score, 95);
  assert.deepEqual(await shot(real), first);
  p.update({ threshold: 95 });
  const equal = await shot(p);
  assert.deepEqual(equal.view, { state: 'empty' });
  assert.equal('features' in equal, false);
  assert.equal(p.snapshot().live, null);
});

test('R2.1 两个独立回放档仍需自填偏好、新鲜定位并严格超过双方较高阈值，无预置分数', () => {
  const sender = replay();
  const peer = replay({ days: series().map((row) => ({ ...row, steps: 19250 })) });
  const fix = { latitude: 0, longitude: 0, accuracy: 5, timestamp: now };
  const role = (p, position) => ({ settings: p.snapshot().settings, signal: p.signal(), position });
  const match = (position) =>
    nearbyMatch({
      sender: role(sender, fix),
      peer: role(peer, position),
      now,
      radiusMeters: 100,
    });
  assert.equal(match(fix), null);
  sender.update({ preference: 'any' });
  assert.equal(match(fix), null);
  peer.update({ preference: 'any' });
  assert.equal(sender.signal().frequencyHz, 52);
  assert.equal(peer.signal().frequencyHz, 56.5);
  assert.equal(match(fix), null); // 75 equals both defaults
  peer.update({ threshold: 74 });
  assert.equal(match(fix), null);
  sender.update({ threshold: 74 });
  assert.deepEqual(match(fix), { score: 75, appliedThreshold: 74 });
  assert.equal(match(null), null);
  assert.equal(match({ ...fix, timestamp: now - 30_001 }), null);
  assert.equal(match({ ...fix, accuracy: 31 }), null);
  peer.update({ threshold: 75 });
  assert.equal(match(fix), null);
  sender.update({ threshold: 75 });
  const closer = replay({ days: series().map((row) => ({ ...row, steps: 18750 })) });
  closer.update({ preference: 'any' });
  const hit = nearbyMatch({
    sender: role(sender, fix),
    peer: role(closer, fix),
    now,
    radiusMeters: 100,
  });
  assert.deepEqual(hit, { score: 76, appliedThreshold: 75 });
});

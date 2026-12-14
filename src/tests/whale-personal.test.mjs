import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createPersonalProfile } from '../server/whale-personal.mjs';
import { createWhaleProfile } from '../server/whale-profile.mjs';
import { demoInput } from '../server/demo-input.mjs';
import { summariesOnly } from '../server/import.mjs';
import { day, fixed, history, moment, now, profile, reading } from './whale-personal-fixtures.mjs';

function location(t) {
  const dir = mkdtempSync(join(tmpdir(), 'whale-personal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'settings.json') };
}

test('1-01 空档、已选偏好、当日窗口与历史就绪互相独立，模拟 base 不参与运算', () => {
  const p = createPersonalProfile(fixed);
  const first = p.snapshot();
  assert.deepEqual(first, {
    source: 'personal',
    nameSource: 'generated',
    ready: false,
    sampledAt: null,
    settings: {
      userId: createWhaleProfile(fixed).snapshot().settings.userId,
      preference: null,
      gender: null,
      threshold: 90,
      impactStyle: 'shy',
      chargeLevel: 'wave',
      onboarded: false,
    },
    portrait: null,
    live: null,
  });
  assert.equal(p.update({ preference: 'any' }).settings.onboarded, true);
  const batch = { source: 'provided', days: history(6), windows: [reading(88, now - 2000)] };
  const partial = p.ingest(batch);
  assert.equal(partial.ready, false);
  assert.equal(partial.portrait, null);
  assert.deepEqual(partial.live, { heartRateBpm: 88, steps: null });
  assert.equal(partial.sampledAt, now - 2000);
  assert.equal(p.signal(), null);
  const absent = p.matchingProfile(createWhaleProfile(fixed).matchingProfile());
  assert.equal(absent.ready, false);
  assert.equal(absent.frequencyHz, null);
  assert.equal(Object.hasOwn(absent, 'target'), false);
  assert.equal(absent.source, 'personal');
  assert.equal(p.ingest({ ...batch, days: history(7) }).ready, true);
  assert.deepEqual(p.matchingProfile(demoInput()), p.matchingProfile());
});

test('1-01 一次补入已有历史，赫兹、静息、习惯及心率反应各用自身单位', () => {
  const p = profile();
  const snapshot = p.snapshot();
  assert.deepEqual(snapshot.portrait, {
    days: 7,
    frequencyHz: 52,
    restingBpm: 65,
    sleepHours: 7,
    trendHz: [52],
    band: { lowHz: 51.2, highHz: 52.8, days: 7, maxDays: 28 },
  });
  assert.equal(snapshot.sampledAt, now - day);
  assert.equal(snapshot.live, null);
  assert.deepEqual(p.signal(), {
    source: 'personal',
    asOf: now,
    frequencyHz: 52,
    days: 7,
    rest: 25 / 60,
    habit: 0.5,
    response: null,
  });
  const result = p.ingest({ windows: [{ source: 'device', ...reading(80), steps: 301 }] });
  assert.equal(p.signal().response, 0.5);
  assert.equal(result.sampledAt, now);
  assert.deepEqual(result.live, { heartRateBpm: 80, steps: 301 });
  assert.deepEqual(result.portrait, snapshot.portrait);
  assert.deepEqual(p.matchingProfile().signal, p.signal());
  assert.equal(p.matchingProfile().frequencyHz, snapshot.portrait.frequencyHz);
  assert.equal(profile({ days: history(7, { sleepHours: 8 }) }).signal().frequencyHz, 53.6);
  assert.equal(profile({ days: history(7, { restingBpm: 75 }) }).signal().frequencyHz, 50.8);
  assert.equal(profile({ days: history(7, { steps: 10_500 }) }).signal().frequencyHz, 53);
});

test('1-01 同一数据不依赖角色昵称、输入顺序、分批、轮询、动画或外部修改', () => {
  const days = history(16);
  days[0] = { ...days[0], restingBpm: 140, sleepHours: 1, steps: 55_000 };
  const windows = [reading(72, now - 10_000), reading(85, now - 5000)];
  const source = { source: 'provided', days, windows, moments: [moment] };
  const a = profile({ days, windows, moments: [moment] });
  const b = profile({ days: [], seed: 'another' });
  b.ingest({ ...source, days: days.slice(4).reverse(), windows: windows.toReversed() });
  b.ingest({ ...source, days: days.slice(0, 4) });
  b.update({ userId: '鲸 02', impactStyle: 'excited', chargeLevel: 'surge', gender: 'other' });
  const clean = a.matchingProfile();
  assert.deepEqual(clean, b.matchingProfile());
  assert.equal(clean.frequencyHz, 52);
  assert.equal(a.snapshot().portrait.trendHz.length, 7);
  const copy = b.ingest(source);
  copy.portrait.trendHz.fill(1);
  copy.portrait.band.days = -1;
  copy.live.heartRateBpm = 0;
  copy.settings.threshold = 1;
  const mutable = b.matchingProfile();
  mutable.votes.posture.level.total = 100;
  mutable.signal.rest = 0;
  b.signal().frequencyHz = 1;
  days[1].sleepHours = 0;
  windows[1].heartRateBpm = 1;
  assert.deepEqual(b.matchingProfile(), clean);
  assert.deepEqual(a.snapshot().portrait, b.snapshot().portrait);
  assert.deepEqual(b.snapshot().live, { heartRateBpm: 85, steps: null });
});

test('1-01 / 1-03 UTC 零点收口与 28 日滚动，不把本地日期、未来或过期样本当有效日', () => {
  let at = Date.UTC(2026, 11, 13) - 1;
  const p = profile({ days: history(40), now: () => at });
  assert.equal(p.snapshot().portrait.days, 28);
  const yesterday = history(1)[0];
  const submit = (t) => p.ingest({ source: 'manual', days: [{ ...yesterday, at: t }] });
  assert.throws(() => submit(at), /invalid_ingest/);
  at++;
  assert.equal(p.snapshot().portrait.days, 27);
  assert.equal(submit(at - 1).portrait.days, 28);
  assert.equal(p.snapshot().sampledAt, at - 1);
  at += 21 * day;
  assert.equal(p.snapshot().portrait.days, 7);
  at += day;
  assert.equal(p.snapshot().ready, false);
  assert.equal(p.signal(), null);
  assert.equal(p.matchingProfile().ready, false);
  at += 7 * day;
  assert.equal(p.snapshot().sampledAt, null);
  assert.throws(() => submit(now / 1000), /invalid_ingest/);
});

test('1-03 运动使最近两分钟的心率失效，不回捞旧值，不改变静息；静止后恢复并按时失效', () => {
  let at = now;
  const p = profile({ now: () => at, windows: [reading(75, now - 1000)] });
  const baseline = p.snapshot().portrait;
  const add = (...windows) => p.ingest({ source: 'device', windows });
  assert.equal(p.signal().response, 1 / 3);
  assert.equal(add(reading(168, at, true)).live, null);
  assert.equal(p.signal().response, null);
  at += 120_000;
  assert.equal(add(reading(134, at)).live, null);
  at++;
  assert.equal(p.signal().response, 1);
  at += 120_000;
  assert.equal(p.snapshot().live, null);
  assert.equal(p.signal().response, null);
  assert.equal(add(reading(58, at)).live.heartRateBpm, 58);
  assert.equal(p.signal().response, 0);
  assert.deepEqual(p.snapshot().portrait, baseline);
});

test('1-03 / 1-05 时钟回拨不泄露未来标注与窗口，改设置后校时仍能恢复', (t) => {
  const { file } = location(t);
  let at = now;
  const p = profile({ file, now: () => at, windows: [reading(78)], moments: [moment] });
  const rules = p.matchingProfile();
  at--;
  assert.equal(p.signal().response, null);
  assert.deepEqual(p.matchingProfile().votes, { posture: {}, outline: {} });
  assert.equal(p.update({ gender: 'other' }).live, null);
  at = now;
  assert.deepEqual(p.matchingProfile(), rules);
  assert.deepEqual(createPersonalProfile({ ...fixed, file }).matchingProfile(), rules);
});

test('1-03 批次、行、嵌套特征均按白名单校验，演示来源、缺项或污染均不部分落盘', (t) => {
  const { file } = location(t);
  const p = profile({ file });
  const before = readFileSync(file, 'utf8');
  const saved = p.snapshot();
  const daily = history(8).at(-1);
  const batch = { source: 'provided', days: [daily] };
  const fake = demoInput();
  const bad = [
    null,
    false,
    [],
    {},
    { source: 'provided', days: [] },
    fake,
    summariesOnly(fake),
    { days: history(8) },
    { ...batch, source: 'simulated' },
    { ...batch, source: 'demo' },
    { ...batch, windows: 'invalid' },
    { ...batch, moments: null },
    { ...batch, settings: { threshold: 5 } },
    { ...batch, source: null },
    { ...batch, [Symbol('x')]: 1 },
    Object.create(batch),
    { ...batch, days: new Array(8193).fill(daily) },
    { ...batch, days: [daily, { ...daily, at: daily.at + 1 }] },
    { ...batch, windows: [reading(89), reading(101)] },
    { ...batch, moments: [moment, { ...moment, liked: false }] },
    ...[null, false, {}, [], Object.create(daily)].map((row) => ({ ...batch, days: [daily, row] })),
    ...[
      { source: null },
      { source: 'demo' },
      { simulated: true },
      { source: 'simulated' },
      { at: now },
      { at: now + day },
      { at: daily.at + 0.1 },
      { at: '2026-12-01' },
      { restingBpm: undefined },
      { restingBpm: 151 },
      { restingBpm: 0 },
      { restingBpm: '65' },
      { heartRateBpm: 60 },
      { sleepHours: -1 },
      { sleepHours: 25 },
      { sleepHours: NaN },
      { steps: 1.1 },
      { steps: 100001 },
      { steps: Infinity },
      { location: [1, 2] },
    ].map((patch) => ({ ...batch, days: [{ ...daily, ...patch }] })),
    ...[
      { source: 'simulated' },
      { active: undefined },
      { active: 0 },
      { source: 'demo' },
      { heartRateBpm: null },
      { heartRateBpm: 251 },
      { at: now + 1 },
      { steps: -1 },
      { heartRateBpm: 1.2 },
      { steps: null },
      { identity: 'private' },
    ].map((patch) => ({ ...batch, windows: [{ ...reading(80), ...patch }] })),
    ...[
      { source: 'demo' },
      { source: 'device' },
      { liked: 'yes' },
      { at: Infinity },
      { at: now + 1 },
      { features: null },
      { features: { ...moment.features, face: [] } },
      { features: { ...moment.features, posture: 'unknown' } },
      { features: { outline: 'medium' } },
    ].map((patch) => ({ ...batch, moments: [{ ...moment, ...patch }] })),
  ];
  const getter = {
    ...daily,
    get at() {
      assert.fail('must not invoke accessor');
    },
  };
  bad.push({ ...batch, days: [getter] });
  for (const input of bad) {
    assert.throws(() => p.ingest(input), /^TypeError: invalid_ingest$/);
    assert.deepEqual(p.snapshot(), saved);
    assert.equal(readFileSync(file, 'utf8'), before);
  }
  assert.equal(p.ingest(batch).portrait.days, 8);
});

test('1-03 / 1-05 只迁移合成旧档的设置，要到首次成功提交才换格式，不迁入种子或进度', (t) => {
  const { file } = location(t);
  const old = createWhaleProfile({ ...fixed, file, initialBandDays: 28 });
  const { settings } = old.update({
    preference: 'feminine',
    threshold: 87,
    userId: '蓝 海',
    impactStyle: 'excited',
    chargeLevel: 'surge',
  });
  const prior = readFileSync(file, 'utf8');
  const p = createPersonalProfile({ ...fixed, file });
  assert.equal(readFileSync(file, 'utf8'), prior);
  assert.deepEqual(p.snapshot().settings, { ...settings, gender: 'masculine' });
  assert.equal(p.snapshot().nameSource, 'custom');
  assert.equal(p.snapshot().ready, false);
  assert.equal(p.signal(), null);
  assert.equal(p.snapshot().portrait, null);
  const imported = p.ingest({ source: 'provided', days: history() });
  assert.equal(imported.portrait.days, 7);
  const migrated = readFileSync(file, 'utf8');
  assert.doesNotMatch(migrated, /seed|synthetic-only|startDay|simulated|onboarded/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(createPersonalProfile({ ...fixed, file }).snapshot(), imported);
  assert.throws(() => createWhaleProfile({ ...fixed, file }), /settings_unavailable/);
  assert.equal(readFileSync(file, 'utf8'), migrated);
  writeFileSync(
    file,
    JSON.stringify({ seed: 'old', userId: '鲸', preference: null, threshold: 85 }),
  );
  const early = createPersonalProfile({ ...fixed, file }).snapshot();
  assert.deepEqual(early.settings, {
    userId: '鲸',
    preference: null,
    threshold: 85,
    impactStyle: 'shy',
    chargeLevel: 'wave',
    gender: null,
    onboarded: false,
  });
  assert.equal(early.ready, false);
});

test('1-03 大批历史按时间保留最新窗口与标注，重开不会因读取顺序改变结论', (t) => {
  const { file } = location(t);
  const windows = Array.from({ length: 8192 }, (_, i) =>
    reading(75, now - i * 60000, i % 67 === 0),
  );
  const moments = Array.from({ length: 512 }, (_, i) => ({ ...moment, at: now - i * 60000 }));
  const p = profile({ file, days: history(28), windows, moments });
  const stored = JSON.parse(readFileSync(file));
  assert.equal(stored.windows.length, 4096);
  assert.equal(stored.windows[0].at, windows[4095].at);
  assert.equal(stored.moments.length, 256);
  assert.equal(stored.moments[0].at, moments[255].at);
  assert.equal(stored.moments.at(-1).source, 'manual');
  assert.equal(p.signal().response, null);
  assert.equal(p.matchingProfile().votes.posture.level.total, 256);
  const next = createPersonalProfile({ ...fixed, file });
  next.ingest({ source: 'provided', windows: windows.toReversed(), moments: moments.toReversed() });
  assert.deepEqual(next.matchingProfile(), p.matchingProfile());
  assert.equal(next.snapshot().portrait.days, 28);
});

test('1-01 极端波动不绘制无效频段，保留合格天数与实有趋势点', () => {
  const low = history(7, { sleepHours: 0, steps: 0, restingBpm: 150 });
  const high = history(3, { sleepHours: 24, steps: 100000, restingBpm: 30 });
  const p = profile({ days: [...high, ...low.slice(3)] });
  const { portrait, ready } = p.snapshot();
  assert.equal(ready, true);
  assert.equal(portrait.band, null);
  assert.equal(portrait.days, 7);
  assert.deepEqual(portrait.trendHz, [27.4]);
});

test('1-03 自填 gender 独立于 preference，设置继承旧校验，重启只读本人档案', (t) => {
  const { file } = location(t);
  const open = () => createPersonalProfile({ ...fixed, file });
  const p = open();
  for (const gender of ['masculine', 'other', 'feminine', null]) {
    const changed = p.update({ gender, userId: '  小  鲸   ' });
    assert.equal(changed.settings.gender, gender);
    assert.equal(changed.settings.userId, '小 鲸');
    assert.equal(changed.settings.onboarded, false);
    assert.deepEqual(open().snapshot(), changed);
  }
  const saved = p.update({ preference: 'any', gender: 'other', threshold: 0 });
  for (const patch of [
    { gender: 'any' },
    { gender: undefined },
    { gender: 'male' },
    { gender: 0 },
    { preference: 'other' },
    { preference: null },
    { threshold: 100 },
    { threshold: 1.5 },
    { onboarded: true },
    { source: 'device' },
    { userId: '鲸\n' },
    { userId: '海'.repeat(13) },
    { ready: true },
    { live: {} },
    { signal: {} },
    { impactStyle: 'other' },
    { chargeLevel: 4 },
    JSON.parse('{"__proto__":{},"threshold":14}'),
  ]) {
    assert.throws(() => p.update({ gender: null, ...patch }), /invalid_settings/);
    assert.deepEqual(p.snapshot(), saved);
  }
  assert.deepEqual(open().snapshot(), saved);
  assert.throws(() => createWhaleProfile(fixed).update({ gender: 'other' }), /invalid_settings/);
});

test('1-03 / 1-04 标注只保留粗类别、时间与本人选择，同一时刻重试和更正均只记一票', (t) => {
  const { file } = location(t);
  const p = profile({ file });
  const open = () => createPersonalProfile({ ...fixed, file });
  const original = p.snapshot();
  const mark = structuredClone(moment);
  assert.deepEqual(p.feedback(mark), original);
  const after = p.matchingProfile();
  mark.features.outline = 'broad';
  assert.notDeepEqual(after.votes, {});
  p.feedback(moment);
  assert.deepEqual(p.matchingProfile(), after);
  assert.deepEqual(open().matchingProfile(), after);
  assert.deepEqual(JSON.parse(readFileSync(file)).moments, [{ ...moment, source: 'manual' }]);
  for (const bad of [
    {},
    null,
    'like',
    { ...moment, liked: 1 },
    { ...moment, at: now + 1 },
    { ...moment, at: now - day * 29 },
    { ...moment, features: {} },
    { ...moment, features: { ...moment.features, id: 'secret' } },
    { ...moment, features: { ...moment.features, posture: null } },
    { ...moment, source: 'manual' },
    { ...moment, userId: 'secret' },
    { ...moment, score: 93 },
  ]) {
    assert.throws(() => p.feedback(bad), /^TypeError: invalid_feedback$/);
    assert.deepEqual(p.matchingProfile(), after);
  }
  p.feedback({ ...moment, liked: false });
  const corrected = p.matchingProfile();
  assert.deepEqual(corrected.votes.outline.medium, { total: 1, negative: 1 });
  assert.deepEqual(open().matchingProfile(), corrected);
  assert.deepEqual(open().snapshot(), original);
  assert.doesNotMatch(
    readFileSync(file, 'utf8'),
    /secret|score|mask|face|signal|target|frequencyHz/,
  );
});

test('1-05 写入失败时设置、样本、反馈都能原子恢复，无临时文件或虚假成功', (t) => {
  const { file, dir } = location(t);
  const p = profile({ file });
  const original = p.snapshot(),
    rules = p.matchingProfile();
  const change = () => p.update({ userId: '重试', threshold: 80 });
  const ingest = () => p.ingest({ source: 'device', windows: [reading(85)] });
  const confirm = () => p.feedback(moment);
  renameSync(file, file + '.old');
  mkdirSync(file);
  for (const write of [change, ingest, confirm]) {
    assert.throws(write, /^Error: settings_unavailable$/);
    assert.deepEqual(p.snapshot(), original);
    assert.deepEqual(p.matchingProfile(), rules);
    assert.deepEqual(readdirSync(dir).sort(), ['settings.json', 'settings.json.old']);
  }
  rmSync(file, { recursive: true });
  renameSync(file + '.old', file);
  const open = () => createPersonalProfile({ ...fixed, file });
  assert.deepEqual(open().snapshot(), original);
  change();
  ingest();
  confirm();
  assert.deepEqual(open().snapshot(), p.snapshot());
  assert.deepEqual(open().matchingProfile(), p.matchingProfile());
  assert.equal(open().signal().response, 2 / 3);
  assert.notDeepEqual(p.matchingProfile(), rules);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('1-05 损坏、来源不明或缺少时间的旧摘要拒绝开档，不覆盖原文件，恢复后可用', (t) => {
  const { file } = location(t);
  const p = profile({ file, moments: [moment] });
  const valid = JSON.parse(readFileSync(file));
  const open = () => createPersonalProfile({ ...fixed, file });
  for (const contents of [
    '{',
    'null',
    '[]',
    '{}',
    ...[
      summariesOnly(demoInput()),
      demoInput(),
      { ...valid, version: 2 },
      { ...valid, source: 'demo' },
      { ...valid, days: null },
      { ...valid, settings: { ...valid.settings, preference: undefined } },
      { ...valid, settings: { ...valid.settings, gender: 'any' } },
      { ...valid, settings: { ...valid.settings, onboarded: true } },
      { ...valid, windows: [{ ...reading(90), source: 'simulated' }] },
      { ...valid, days: [...valid.days, { ...valid.days[0], restingBpm: 66 }] },
      { ...valid, moments: [{ ...moment, source: 'device' }] },
      { ...valid, moments: [{ ...moment, source: 'manual', identity: [] }] },
    ].map((value) => JSON.stringify(value)),
  ]) {
    writeFileSync(file, contents);
    assert.throws(open, /^Error: settings_unavailable$/);
    assert.equal(readFileSync(file, 'utf8'), contents);
  }
  writeFileSync(file, JSON.stringify(valid));
  assert.deepEqual(open().matchingProfile(), p.matchingProfile());
  assert.throws(() => createPersonalProfile({ now: () => NaN }), /invalid_clock/);
  assert.throws(() => createPersonalProfile({ file: '' }), /settings_unavailable/);
  assert.throws(() => createPersonalProfile({ seed: 23 }), /invalid_seed/);
});

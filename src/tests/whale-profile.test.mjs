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
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWhaleProfile } from '../server/whale-profile.mjs';
import { formProfile } from '../server/profile.mjs';

const noon = Date.UTC(2026, 11, 12, 12);
const fixed = { now: () => noon, seed: 'blue' };
const base = formProfile({ days: [{ sleepHours: 8, heartRateBpm: 64 }] });

function temporaryFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'whale-profile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'settings.json') };
}

test('1-01 同一种子和时钟可复现，实时采样不改变长期画像', () => {
  let at = noon;
  const whale = createWhaleProfile({ ...fixed, now: () => at });
  const first = whale.snapshot();
  assert.deepEqual(Object.keys(first).sort(), [
    'live',
    'portrait',
    'sampledAt',
    'settings',
    'source',
  ]);
  assert.equal(first.source, 'simulated');
  assert.equal(first.sampledAt, noon);
  assert.deepEqual(first.live, { heartRateBpm: 96, steps: 2717 });
  // The seven points each use 28 completed UTC days. 52 Hz is the center of
  // the game scale, adjusted by mean sleep, resting pulse and activity.
  assert.deepEqual(first.portrait, {
    days: 28,
    sleepHours: 6.04,
    restingBpm: 71.9,
    frequencyHz: 48.44,
    band: { lowHz: 47.1, highHz: 49.8, days: 7, maxDays: 28 },
    trendHz: [48.39, 48.36, 48.35, 48.33, 48.39, 48.43, 48.44],
  });
  const match = whale.matchingProfile(base);
  assert.equal(match.whale, true);
  assert.equal(match.source, 'simulated');
  assert.equal(match.coverage.days, 28);
  assert.equal(match.frequencyHz, first.portrait.frequencyHz);
  assert.equal(match.version, base.version);
  assert.notDeepEqual(match.target, base.target);
  at += 5000;
  const next = whale.snapshot();
  assert.equal(next.sampledAt, at);
  assert.deepEqual(next.live, { heartRateBpm: 98, steps: 2718 });
  assert.deepEqual(next.portrait, first.portrait);
  assert.deepEqual(whale.matchingProfile(base), match);
  at += 55_000;
  assert.equal(whale.snapshot().live.steps, 2725);
  // The activity curve must use the same clock tick as the pulse noise.
  // Otherwise rounding can change a reading between scheduled samples.
  at = noon + 715_000;
  const reading = whale.snapshot();
  at += 4_999;
  assert.deepEqual(whale.snapshot(), { ...reading, sampledAt: at });
  assert.deepEqual(createWhaleProfile(fixed).snapshot(), first);
  const reef = createWhaleProfile({ ...fixed, seed: 'reef' });
  assert.equal(reef.snapshot().portrait.frequencyHz, 51.81);
  assert.notDeepEqual(reef.matchingProfile(base).target, match.target);
});

test('1-01 日内步数不倒退，换日清零，时钟回拨可复算同一段走势', () => {
  let at = noon - 43_200_000;
  const whale = createWhaleProfile({ ...fixed, now: () => at });
  const start = whale.snapshot();
  let last = 0;
  for (let i = 0; i < 144; i++, at += 600_000) {
    const { live, portrait } = whale.snapshot();
    assert.ok(Number.isInteger(live.steps) && live.steps >= last);
    assert.ok(Number.isInteger(live.heartRateBpm) && live.heartRateBpm > 0);
    assert.deepEqual(portrait, start.portrait);
    last = live.steps;
  }
  const next = whale.snapshot();
  assert.equal(next.live.steps, 0);
  assert.equal(next.portrait.frequencyHz, 48.47);
  assert.deepEqual(next.portrait.trendHz.slice(0, -1), start.portrait.trendHz.slice(1));
  assert.equal(next.portrait.trendHz.at(-1), next.portrait.frequencyHz);
  at = start.sampledAt;
  assert.deepEqual(whale.snapshot(), start);
  at = NaN;
  assert.throws(() => whale.snapshot(), /invalid_clock/);
  assert.throws(() => whale.update({ preference: 'any' }), /invalid_clock/);
  at = start.sampledAt;
  assert.deepEqual(whale.snapshot(), start);
});

test('1-01 快照、设置回包和匹配画像互相隔离，外部修改不能伪造状态', () => {
  const whale = createWhaleProfile(fixed);
  const patch = { userId: '鲸', threshold: 0 };
  const saved = whale.update(patch);
  const original = structuredClone(saved);
  const match = whale.matchingProfile(base);
  const expected = structuredClone(match);
  patch.userId = '改';
  saved.settings.onboarded = true;
  saved.settings.impactStyle = 'excited';
  saved.settings.chargeLevel = 'ripple';
  saved.live.steps = -1;
  saved.portrait.trendHz.fill(0);
  saved.portrait.band.days = 28;
  match.target.jaw = -1;
  match.coverage.days = 0;
  assert.deepEqual(whale.snapshot(), original);
  assert.deepEqual(whale.matchingProfile(base), expected);
});

test('1-02 仅改昵称和阈值不完成首开，三种偏好分别保存后重开可用', (t) => {
  for (const preference of ['masculine', 'feminine', 'any']) {
    const { dir, file } = temporaryFile(t);
    const whale = createWhaleProfile({ ...fixed, file });
    const first = whale.snapshot();
    assert.match(first.settings.userId, /^小鲸[0-9A-F]{4}$/);
    assert.deepEqual(first.settings, {
      userId: first.settings.userId,
      preference: null,
      threshold: 90,
      impactStyle: 'shy',
      chargeLevel: 'wave',
      onboarded: false,
    });
    const before = whale.matchingProfile(base);
    const renamed = whale.update({ userId: '白浪' });
    assert.deepEqual(renamed.portrait, first.portrait);
    assert.deepEqual(renamed.live, first.live);
    assert.deepEqual(whale.matchingProfile(base), before);
    assert.equal(renamed.settings.onboarded, false);
    const changed = whale.update({ threshold: 99 });
    assert.equal(changed.settings.onboarded, false);
    const reopen = () => createWhaleProfile({ file, now: fixed.now, seed: 'ignored-on-reopen' });
    assert.deepEqual(reopen().snapshot(), changed);
    const chosen = whale.update({ preference });
    assert.deepEqual(chosen.settings, {
      userId: '白浪',
      preference,
      threshold: 99,
      impactStyle: 'shy',
      chargeLevel: 'wave',
      onboarded: true,
    });
    assert.deepEqual(reopen().snapshot(), chosen);
    const match = reopen().matchingProfile(base);
    assert.equal(match.preference, preference);
    assert.equal(match.threshold, 99);
    assert.equal(match.userId, undefined);
    assert.equal(match.seed, undefined);
    assert.equal(match.impactStyle, undefined);
    assert.equal(match.chargeLevel, undefined);
    assert.deepEqual(readdirSync(dir), ['settings.json']);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      seed: fixed.seed,
      startDay: Math.floor(noon / 86_400_000) - 7,
      userId: '白浪',
      preference,
      threshold: 99,
      impactStyle: 'shy',
      chargeLevel: 'wave',
    });
  }
});

test('1-02 未提供种子时，首次有效保存会保留自动生成的昵称和模拟画像', (t) => {
  const { file } = temporaryFile(t);
  const create = () => createWhaleProfile({ file, now: fixed.now });
  const whale = create();
  const first = whale.snapshot();
  const chosen = whale.update({ preference: 'masculine' });
  assert.equal(chosen.settings.userId, first.settings.userId);
  assert.deepEqual(chosen.portrait, first.portrait);
  assert.deepEqual(create().snapshot(), chosen);
  assert.deepEqual(create().matchingProfile(base), whale.matchingProfile(base));
});

test('1-02 原子替换失败不会误过首开、丢失旧设置或残留临时文件，修复后可重试', (t) => {
  const { file, dir } = temporaryFile(t);
  const whale = createWhaleProfile({ ...fixed, file });
  const first = whale.snapshot();
  rmSync(file);
  mkdirSync(file); // A real rename failure even when tests run as a privileged user.
  assert.throws(() => whale.update({ preference: 'any' }), /^Error: settings_unavailable$/);
  assert.deepEqual(whale.snapshot(), first);
  assert.deepEqual(readdirSync(dir), ['settings.json']);
  rmSync(file, { recursive: true });
  const saved = whale.update({ preference: 'feminine', threshold: 82 });
  const oldFile = file + '.old';
  renameSync(file, oldFile);
  mkdirSync(file);
  assert.throws(
    () =>
      whale.update({
        userId: '试',
        preference: 'any',
        threshold: 3,
        impactStyle: 'excited',
        chargeLevel: 'surge',
      }),
    /settings_unavailable/,
  );
  assert.deepEqual(whale.snapshot(), saved);
  assert.deepEqual(readdirSync(dir).sort(), ['settings.json', 'settings.json.old']);
  rmSync(file, { recursive: true });
  renameSync(oldFile, file);
  assert.deepEqual(createWhaleProfile({ file, now: fixed.now }).snapshot(), saved);
  const retried = whale.update({ threshold: 0, impactStyle: 'excited', chargeLevel: 'surge' });
  assert.deepEqual(createWhaleProfile({ file, now: fixed.now }).snapshot(), retried);
});

test('1-02 读档损坏或被篡改时不覆盖文件，运行中的有效画像仍可用', (t) => {
  const { file } = temporaryFile(t);
  const whale = createWhaleProfile({ ...fixed, file });
  const saved = whale.update({ preference: 'any' });
  const valid = JSON.parse(readFileSync(file, 'utf8'));
  for (const bad of [
    '{',
    'null',
    '{}',
    ...[
      { ...valid, onboarded: true },
      { ...valid, threshold: 100 },
      { ...valid, seed: 12 },
      { ...valid, startDay: 'bad' },
      { ...valid, userId: '坏\n值' },
      { ...valid, preference: 'bad' },
      { ...valid, impactStyle: null },
      { ...valid, impactStyle: 'other' },
      { ...valid, chargeLevel: null },
      { ...valid, chargeLevel: 'other' },
    ].map((data) => JSON.stringify(data)),
  ]) {
    writeFileSync(file, bad);
    assert.throws(() => createWhaleProfile({ file }), /^Error: settings_unavailable$/);
    assert.equal(readFileSync(file, 'utf8'), bad);
    assert.deepEqual(whale.snapshot(), saved);
  }
});

test('1-03 昵称以可见字符计，数字阈值 0 到 99 生效，修改不追溯到旧匹配', () => {
  const whale = createWhaleProfile(fixed);
  const old = whale.matchingProfile(base);
  for (const userId of ['鲸', '🐋'.repeat(12), '深蓝海浪'.repeat(3), 'e\u0301'.repeat(12)]) {
    assert.equal(whale.update({ userId }).settings.userId, userId.normalize('NFC'));
  }
  for (const threshold of [0, 1, 89, 90, 91, 99]) {
    assert.equal(whale.update({ threshold }).settings.threshold, threshold);
    assert.equal(whale.matchingProfile(base).threshold, threshold);
  }
  assert.equal(old.threshold, 90);
  assert.equal(base.threshold, 90);
});

test('1-03 听写词间普通空格折叠并计入 12 字符，重开复用规范昵称，控制字符仍拒绝', (t) => {
  const { file } = temporaryFile(t);
  const whale = createWhaleProfile({ ...fixed, file });
  for (const [input, expected] of [
    ['小屿 0724', '小屿 0724'],
    ['  Blue   Sea   ', 'Blue Sea'],
    ['  海   1234567890  ', '海 1234567890'],
  ]) {
    const { settings } = whale.update({ userId: input });
    assert.equal(settings.userId, expected);
    assert.equal(settings.onboarded, false);
    assert.deepEqual(createWhaleProfile({ file, now: fixed.now }).snapshot().settings, settings);
  }
  const before = whale.snapshot();
  for (const userId of ['海 12345678901', '    ', 'Blue\tSea', '\nBlue Sea', '海\u200b 123']) {
    assert.throws(() => whale.update({ userId, preference: 'any' }), /invalid_settings/);
  }
  assert.deepEqual(whale.snapshot(), before);
});

test('1-03 非法补丁整批拒绝，内存和文件均保留之前的有效值', (t) => {
  const { file } = temporaryFile(t);
  const whale = createWhaleProfile({ ...fixed, file });
  const saved = whale.update({ userId: '白浪', threshold: 83, preference: 'any' });
  const disk = readFileSync(file, 'utf8');
  const bad = [
    null,
    undefined,
    'a',
    false,
    3,
    [],
    {},
    { onboarded: false },
    { seed: 'other' },
    { startDay: 0 },
    { initialBandDays: 28 },
    { appliedThreshold: 90 },
    { band: { days: 28 } },
    { threshold: 20, unexpected: true },
    { userId: '改', [Symbol('x')]: 'other' },
    Object.create({ preference: 'any' }),
    JSON.parse('{"__proto__":{},"threshold":42}'),
    ...[
      '',
      ' ',
      '鲸'.repeat(13),
      '🐋'.repeat(13),
      '\n小鲸',
      '海\t风',
      '海\0风',
      '\u007f',
      '\u0085',
      '\u200b',
      '\u202eabc',
      '\u2028',
      '\ud800',
      '\u0301',
      '\u3164',
      'e' + '\u0301'.repeat(54),
      null,
      88,
      true,
      [],
    ].map((userId) => ({ userId, preference: 'masculine' })),
    ...[-1, 100, 1.5, NaN, Infinity, '91', false, undefined, null, []].map((threshold) => ({
      threshold,
      userId: '改',
    })),
    ...['', 'other', '男', 'ANY', 0, false, null, undefined, {}].map((preference) => ({
      preference,
      threshold: 0,
    })),
  ];
  for (const patch of bad) {
    assert.throws(() => whale.update(patch), /^TypeError: invalid_settings$/);
    assert.deepEqual(whale.snapshot(), saved);
    assert.equal(readFileSync(file, 'utf8'), disk);
  }
});

test('1-07 动效独立保存和切换，首开只依赖偏好，重开不改变匹配画像和有效日', (t) => {
  const { file } = temporaryFile(t);
  const open = () => createWhaleProfile({ ...fixed, file, initialBandDays: 19 });
  const whale = open();
  const first = whale.snapshot();
  const changed = whale.update({ impactStyle: 'excited' });
  assert.deepEqual(changed, { ...first, settings: { ...first.settings, impactStyle: 'excited' } });
  assert.equal(changed.settings.onboarded, false);
  const reopened = open();
  assert.deepEqual(reopened.snapshot(), changed);
  const saved = reopened.update({ userId: '小屿 0724', preference: 'feminine', threshold: 95 });
  assert.equal(saved.settings.impactStyle, 'excited');
  assert.equal(saved.settings.onboarded, true);
  assert.equal(saved.portrait.band.days, 19);
  const rules = reopened.matchingProfile(base);
  assert.equal(Object.hasOwn(rules, 'impactStyle'), false);
  for (const impactStyle of ['shy', 'excited']) {
    const expected = { ...saved, settings: { ...saved.settings, impactStyle } };
    assert.deepEqual(reopened.update({ impactStyle }), expected);
    assert.deepEqual(open().snapshot(), expected);
    assert.deepEqual(open().matchingProfile(base), rules);
  }
});

test('1-07 动效只接受两个精确枚举，混合补丁任一项非法均保留内存与原档', (t) => {
  const { file } = temporaryFile(t);
  const whale = createWhaleProfile({ ...fixed, file });
  const saved = whale.update({ impactStyle: 'excited', threshold: 0 });
  const disk = readFileSync(file, 'utf8');
  for (const patch of [
    ...['', 'SHY', 'shy ', '激动砰砰', 'excited\n', 1, true, null, undefined, ['shy'], {}].map(
      (impactStyle) => ({ userId: '改', preference: 'any', threshold: 99, impactStyle }),
    ),
    { impactStyle: 'shy', threshold: 100 },
    { impactStyle: 'shy', onboarded: true },
    { impactStyle: 'shy', preference: null },
    { impactStyle: 'shy', userId: '改\n' },
  ]) {
    assert.throws(() => whale.update(patch), /^TypeError: invalid_settings$/);
    assert.deepEqual(whale.snapshot(), saved);
    assert.equal(readFileSync(file, 'utf8'), disk);
  }
});

test('1-09 三档蓄力独立保存，不影响首开、昵称、动效、阈值、画像或当前拍的设置', (t) => {
  const { file } = temporaryFile(t);
  const open = () => createWhaleProfile({ ...fixed, file, initialBandDays: 21 });
  const whale = open();
  const first = whale.snapshot();
  assert.equal(first.settings.chargeLevel, 'wave');
  const gentle = whale.update({ chargeLevel: 'ripple' });
  assert.equal(gentle.settings.onboarded, false);
  assert.deepEqual(open().snapshot(), gentle);
  const shot = whale.update({
    userId: '小屿 0724',
    preference: 'masculine',
    threshold: 95,
    impactStyle: 'excited',
  });
  const rules = whale.matchingProfile(base);
  assert.equal(Object.hasOwn(rules, 'chargeLevel'), false);
  for (const chargeLevel of ['surge', 'wave', 'ripple']) {
    const saved = whale.update({ chargeLevel });
    assert.deepEqual(saved, { ...shot, settings: { ...shot.settings, chargeLevel } });
    const restarted = open();
    assert.deepEqual(restarted.snapshot(), saved);
    assert.deepEqual(restarted.matchingProfile(base), rules);
    assert.equal(shot.settings.chargeLevel, 'ripple');
  }
});

test('1-09 已含动效的私有档只迁移一次，蓄力缺项回填 wave，其他字段逐项保留', (t) => {
  for (const preference of [null, 'feminine']) {
    const { file } = temporaryFile(t);
    const old = {
      seed: 'blue',
      startDay: Math.floor(noon / 86_400_000) - 24,
      userId: 'Blue Sea',
      preference,
      threshold: 0,
      impactStyle: 'excited',
    };
    writeFileSync(file, JSON.stringify(old), { mode: 0o600 });
    const open = () => createWhaleProfile({ file, now: fixed.now, seed: 'ignored' });
    const migrated = open().snapshot();
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { ...old, chargeLevel: 'wave' });
    assert.equal(migrated.portrait.band.days, 24);
    assert.equal(migrated.settings.onboarded, preference !== null);
    const inode = statSync(file).ino;
    assert.deepEqual(open().snapshot(), migrated);
    assert.equal(statSync(file).ino, inode);
    const next = open().update({ chargeLevel: 'surge' });
    assert.deepEqual(next, {
      ...migrated,
      settings: { ...migrated.settings, chargeLevel: 'surge' },
    });
    assert.deepEqual(open().snapshot(), next);
  }
});

test('1-09 蓄力非法或混合补丁的其他设置非法，内存与文件同时保持原样', (t) => {
  const { file } = temporaryFile(t);
  const whale = createWhaleProfile({ ...fixed, file });
  const before = whale.update({ chargeLevel: 'surge', threshold: 99, impactStyle: 'excited' });
  const disk = readFileSync(file, 'utf8');
  for (const patch of [
    ...[
      '',
      'WAVE',
      'wave ',
      '波浪',
      'easy',
      'surge\n',
      null,
      undefined,
      4,
      false,
      ['ripple'],
      {},
    ].map((chargeLevel) => ({
      userId: '改名',
      preference: 'any',
      threshold: 0,
      impactStyle: 'shy',
      chargeLevel,
    })),
    { chargeLevel: 'ripple', impactStyle: 'unknown' },
    { chargeLevel: 'ripple', threshold: 100 },
    { chargeLevel: 'ripple', onboarded: true },
    { chargeLevel: 'wave', userId: '改\n名' },
  ]) {
    assert.throws(() => whale.update(patch), /^TypeError: invalid_settings$/);
    assert.deepEqual(whale.snapshot(), before);
    assert.equal(readFileSync(file, 'utf8'), disk);
  }
  assert.deepEqual(createWhaleProfile({ file, now: fixed.now }).snapshot(), before);
});

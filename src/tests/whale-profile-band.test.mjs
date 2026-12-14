import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createWhaleProfile } from '../server/whale-profile.mjs';
import { frequencyBand } from '../server/whale-wearable.mjs';

const DAY = 86_400_000;
const noon = Date.UTC(2026, 11, 12, 12);
const fixed = { now: () => noon, seed: 'blue' };
const width = (band) => band.highHz - band.lowHz;
const repeat = (week, n) => Array.from({ length: n }, () => week).flat();
const stable = [51, 53, 52, 51, 53, 52, 52];
const volatile = [48, 56, 52, 48, 56, 52, 52];

function privateFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'whale-band-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'simulation.json');
}

test('1-06 相同离散程度下 7、14、28 日逐步收窄，完全稳定时仍能区分上下限', () => {
  const bands = [1, 2, 4].map((weeks) => frequencyBand(52, repeat(stable, weeks)));
  assert.deepEqual(bands, [
    { lowHz: 51, highHz: 53, days: 7, maxDays: 28 },
    { lowHz: 51.2, highHz: 52.8, days: 14, maxDays: 28 },
    { lowHz: 51.4, highHz: 52.6, days: 28, maxDays: 28 },
  ]);
  for (const week of [stable, Array(7).fill(52), volatile]) {
    const [a, b, c] = [1, 2, 4].map((n) => width(frequencyBand(52, repeat(week, n))));
    assert.ok(a > b && b > c && c > 0);
  }
});

test('1-06 波动增加可逆转收窄，近期波动重于相同的早期波动', () => {
  const quiet = repeat(stable, 3);
  const old = frequencyBand(52, [...volatile, ...quiet]);
  const recent = frequencyBand(52, [...quiet, ...volatile]);
  assert.ok(width(recent) > width(old));
  assert.ok(width(recent) > width(frequencyBand(52, stable)));
  assert.deepEqual(frequencyBand(52, repeat(volatile, 4)), {
    lowHz: 50.1,
    highHz: 53.9,
    days: 28,
    maxDays: 28,
  });
});

test('1-06 只取最近 28 个日期内的有效值，缺数不足 7 天时不返回猜测范围', () => {
  assert.equal(frequencyBand(52, null), null);
  assert.equal(frequencyBand(0, stable), null);
  assert.equal(frequencyBand(52, []), null);
  assert.equal(frequencyBand(52, [NaN, null, '52', Infinity, 0, -1, ...stable.slice(1)]), null);
  assert.equal(frequencyBand(NaN, stable), null);
  assert.equal(frequencyBand(52, [...stable, ...Array(22).fill(null)]), null);
  assert.deepEqual(frequencyBand(52, [null, ...stable, NaN]), frequencyBand(52, stable));
  assert.deepEqual(
    frequencyBand(52, [...volatile, ...repeat(stable, 4)]),
    frequencyBand(52, repeat(stable, 4)),
  );
});

test('1-06 初始化 7–28 日只改变范围，原 28 日画像、匹配与即时读数一致', () => {
  const reference = createWhaleProfile(fixed);
  const expected = reference.snapshot();
  const rules = reference.matchingProfile();
  for (let initialBandDays = 7; initialBandDays <= 28; initialBandDays++) {
    const whale = createWhaleProfile({ ...fixed, initialBandDays });
    const snapshot = whale.snapshot();
    const { band, frequencyHz } = snapshot.portrait;
    assert.equal(band.days, initialBandDays);
    assert.equal(band.maxDays, 28);
    assert.ok(band.lowHz < frequencyHz && frequencyHz < band.highHz);
    assert.notEqual(band.lowHz.toFixed(1), band.highHz.toFixed(1));
    assert.deepEqual(snapshot, { ...expected, portrait: { ...expected.portrait, band } });
    assert.deepEqual(whale.matchingProfile(), rules);
  }
  for (const initialBandDays of [0, 6, 7.5, 29, NaN, Infinity, '14', false, null]) {
    assert.throws(() => createWhaleProfile({ ...fixed, initialBandDays }), /invalid_band_days/);
  }
});

test('1-06 UTC 跨日一次积累一天，重开、刷新和改名不重置，满 28 天后滚动', (t) => {
  const file = privateFile(t);
  let at = noon;
  const now = () => at;
  const open = (options) => createWhaleProfile({ file, now, seed: 'blue', ...options });
  const whale = open();
  const original = whale.snapshot();
  const initialRecord = readFileSync(file, 'utf8');
  assert.equal(original.settings.onboarded, false);
  assert.deepEqual(original.portrait.band, { lowHz: 47.1, highHz: 49.8, days: 7, maxDays: 28 });
  at += DAY / 2 - 1;
  assert.deepEqual(whale.snapshot().portrait.band, original.portrait.band);
  at++;
  const eighth = whale.snapshot();
  assert.equal(eighth.portrait.band.days, 8);
  assert.deepEqual(open({ seed: 'other', initialBandDays: 28 }).snapshot(), eighth);
  assert.equal(readFileSync(file, 'utf8'), initialRecord);
  at = noon + 7 * DAY;
  const next = open();
  const middle = next.snapshot();
  assert.deepEqual(middle.portrait.band, { lowHz: 47.6, highHz: 49.3, days: 14, maxDays: 28 });
  assert.deepEqual(next.update({ userId: '蓝 海' }).portrait, middle.portrait);
  assert.equal(next.snapshot().settings.onboarded, false);
  const saved = next.update({ preference: 'any', threshold: 0 });
  assert.deepEqual(open().snapshot(), saved);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).startDay, Math.floor(noon / DAY) - 7);
  at = noon + 21 * DAY;
  assert.deepEqual(open().snapshot().portrait.band, {
    lowHz: 47.7,
    highHz: 49.3,
    days: 28,
    maxDays: 28,
  });
  at = noon + 35 * DAY;
  const rolling = open().snapshot();
  assert.deepEqual(rolling.portrait.band, { lowHz: 48.2, highHz: 49.4, days: 28, maxDays: 28 });
  assert.deepEqual(
    rolling.portrait,
    createWhaleProfile({ ...fixed, now, initialBandDays: 28 }).snapshot().portrait,
  );
  assert.deepEqual(rolling.settings, saved.settings);
  at = noon - DAY;
  assert.equal(open().snapshot().portrait.band, null);
  at = noon;
  assert.deepEqual(open().snapshot().portrait, original.portrait);
});

test('1-06 / 1-07 R1 旧档补日期锚点和动效，保留种子、设置与首开状态，重复读取不写盘', (t) => {
  for (const preference of [null, 'masculine']) {
    const file = privateFile(t);
    const old = { seed: 'blue', userId: '旧小鲸', threshold: 92, preference };
    writeFileSync(file, JSON.stringify(old), { mode: 0o600 });
    let at = noon;
    const now = () => at;
    const whale = createWhaleProfile({ file, now, seed: 'ignored', initialBandDays: 14 });
    const { settings, portrait } = whale.snapshot();
    assert.deepEqual(settings, {
      userId: old.userId,
      preference,
      threshold: 92,
      impactStyle: 'shy',
      chargeLevel: 'wave',
      onboarded: preference !== null,
    });
    assert.deepEqual(portrait.band, { lowHz: 47.3, highHz: 49.5, days: 14, maxDays: 28 });
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
      ...old,
      startDay: Math.floor(noon / DAY) - 14,
      impactStyle: 'shy',
      chargeLevel: 'wave',
    });
    const inode = statSync(file).ino;
    at += DAY * 3;
    const reopened = createWhaleProfile({ file, now }).snapshot();
    assert.equal(reopened.portrait.band.days, 17);
    assert.deepEqual(reopened.settings, settings);
    assert.equal(statSync(file).ino, inode);
    assert.deepEqual(readdirSync(dirname(file)), ['simulation.json']);
  }
});

test('1-07 / 1-09 已有日期锚点的旧档补 shy 和 wave，切换动效后跨日重开继续累积', (t) => {
  const file = privateFile(t);
  const old = {
    seed: 'blue',
    startDay: Math.floor(noon / DAY) - 17,
    userId: 'Blue Sea',
    preference: 'any',
    threshold: 99,
  };
  writeFileSync(file, JSON.stringify(old), { mode: 0o600 });
  let at = noon;
  const open = () =>
    createWhaleProfile({ file, now: () => at, seed: 'other', initialBandDays: 28 });
  const whale = open();
  const before = whale.snapshot();
  assert.equal(before.settings.impactStyle, 'shy');
  assert.equal(before.portrait.band.days, 17);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    ...old,
    impactStyle: 'shy',
    chargeLevel: 'wave',
  });
  const inode = statSync(file).ino;
  assert.deepEqual(open().snapshot(), before);
  assert.equal(statSync(file).ino, inode);
  const changed = whale.update({ impactStyle: 'excited' });
  assert.deepEqual(changed.portrait, before.portrait);
  at += 2 * DAY;
  const later = open().snapshot();
  assert.equal(later.portrait.band.days, 19);
  assert.deepEqual(later.settings, changed.settings);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {
    ...old,
    impactStyle: 'excited',
    chargeLevel: 'wave',
  });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  createPersonalProfile,
  createPublicReplayProfile,
  nearbyMatch,
} from '../server/whale-personal.mjs';
import { createWhaleProfile } from '../server/whale-profile.mjs';
import { fixed, history, moment, now, reading } from './whale-personal-fixtures.mjs';

// Synthetic account names, seven daily test summaries and a fixed clock only.
const days = history()
  .toReversed()
  .map(({ at, ...row }) => ({
    date: new Date(at).toISOString().slice(0, 10),
    ...row,
  }));
const read = (file) => readFileSync(file, 'utf8');
function tempFile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'whale-account-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'profile.json');
}

function blockReplacement(file, run) {
  const before = read(file);
  renameSync(file, file + '.saved');
  mkdirSync(file);
  try {
    run();
    assert.deepEqual(readdirSync(dirname(file)).sort(), ['profile.json', 'profile.json.saved']);
    assert.equal(read(file + '.saved'), before);
  } finally {
    rmSync(file, { recursive: true });
    renameSync(file + '.saved', file);
  }
}

for (const source of ['personal', 'public-replay']) {
  const replay = source === 'public-replay';
  const open = (file, seed = fixed.seed) =>
    replay
      ? createPublicReplayProfile({ now: fixed.now, file, days })
      : createPersonalProfile({ now: fixed.now, file, seed });
  const check = (title, run) => test('R2.6 ' + source + ' ' + title, run);
  function legacyFile(t, patch = {}) {
    const file = tempFile(t);
    const data = {
      version: 'whale-' + source + '-1',
      settings: {
        preference: 'feminine',
        userId: '小鲸09AF',
        gender: null,
        threshold: 83,
        impactStyle: 'excited',
        chargeLevel: 'surge',
        ...patch,
      },
      moments: [{ ...moment, source: 'manual' }],
      ...(!replay && {
        days: history().map((row) => ({ ...row, source: 'provided' })),
        windows: [{ ...reading(80), source: 'device' }],
      }),
    };
    writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
    return file;
  }

  check('偏好决定首选完成状态，自动性别随偏好切换，不限时清除自动值', (t) => {
    const file = tempFile(t);
    const p = open(file);
    const first = p.update({ threshold: 81 });
    assert.equal(first.nameSource, 'generated');
    assert.equal(first.settings.onboarded, false);
    assert.equal(first.settings.gender, null);
    assert.deepEqual(p.syncAccount({ userName: '未确认' }), first);
    assert.deepEqual(open(file).snapshot(), first);
    for (const [preference, gender] of [
      ['any', null],
      ['feminine', 'masculine'],
      ['masculine', 'feminine'],
      ['any', null],
      ['masculine', 'feminine'],
    ]) {
      const next = open(file).update({ preference });
      assert.deepEqual(next, {
        ...first,
        settings: { ...first.settings, preference, gender, onboarded: true },
      });
      assert.deepEqual(open(file).snapshot(), next);
    }
  });

  check('明确填写优先，包括同值、在偏好之前清空和与偏好一起清空', (t) => {
    for (const gender of [null, 'masculine', 'feminine', 'other']) {
      const file = tempFile(t);
      const p = open(file);
      if (gender !== null) p.update({ preference: 'feminine' });
      const filled = p.update({ gender });
      assert.equal(filled.settings.gender, gender);
      assert.equal(filled.settings.onboarded, gender !== null);
      for (const preference of ['masculine', 'any', 'feminine'])
        assert.equal(open(file).update({ preference }).settings.gender, gender);
      const cleared = open(file).update({ preference: 'masculine', gender: null });
      assert.equal(cleared.settings.gender, null);
      assert.equal(open(file).update({ preference: 'feminine' }).settings.gender, null);
    }
  });

  check('同步返回完整快照，规范化后按码点计数，自动昵称重启可更新', (t) => {
    const file = tempFile(t);
    const p = open(file);
    if (!replay) p.ingest({ source: 'provided', days: history(), windows: [reading(80)] });
    const initial = p.update({ preference: 'feminine' });
    const rules = p.matchingProfile();
    for (const [userName, userId] of [
      [initial.settings.userId, initial.settings.userId],
      ['  e\u0301   蓝鲸  ', 'é 蓝鲸'],
      ['e\u0301'.repeat(12), 'é'.repeat(12)],
      ['🐋'.repeat(12), '🐋'.repeat(12)],
      ['👍🏽'.repeat(6), '👍🏽'.repeat(6)],
    ]) {
      const result = open(file).syncAccount({ userName });
      assert.deepEqual(result, {
        ...initial,
        nameSource: 'rokid',
        settings: { ...initial.settings, userId },
      });
      assert.deepEqual(open(file).snapshot(), result);
      assert.deepEqual(open(file).matchingProfile(), rules);
    }
    const active = open(file);
    const synced = active.snapshot();
    assert.deepEqual(active.feedback(moment), synced);
    if (!replay) assert.deepEqual(active.ingest({ source: 'provided', days: history() }), synced);
    assert.deepEqual(open(file).snapshot(), synced);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.deepEqual(Object.keys(JSON.parse(read(file)).settings).sort(), [
      'chargeLevel',
      'gender',
      'genderSource',
      'impactStyle',
      'nameSource',
      'preference',
      'threshold',
      'userId',
    ]);
    assert.doesNotMatch(read(file), /userName|onboarded|蓝鲸|🐋/);
    assert.doesNotMatch(JSON.stringify(active.matchingProfile()), /userId|nameSource|gender|👍/);
    synced.settings.userId = '外部修改';
    synced.nameSource = 'custom';
    assert.deepEqual(active.snapshot(), open(file).snapshot());
    assert.equal(open(file).update({ preference: 'masculine' }).settings.gender, 'feminine');
  });

  check('只截取完整字素，不切开表情和组合字符，手动改名仍遵守原长度校验', (t) => {
    const file = tempFile(t);
    const p = open(file);
    p.update({ preference: 'any' });
    for (const [userName, expected] of [
      ['甲'.repeat(13), '甲'.repeat(12)],
      ['海'.repeat(100), '海'.repeat(12)],
      ['e\u0301'.repeat(14), 'é'.repeat(12)],
      ['🐋'.repeat(13), '🐋'.repeat(12)],
      ['👍🏽'.repeat(7), '👍🏽'.repeat(6)],
      ['鲸'.repeat(11) + '👍🏽尾', '鲸'.repeat(11)],
      ['鲸'.repeat(11) + 'x\u0301尾', '鲸'.repeat(11)],
      ['鲸'.repeat(10) + '   🇨🇳尾', '鲸'.repeat(10)],
      ['鲸'.repeat(10) + '🇨🇳尾', '鲸'.repeat(10) + '🇨🇳'],
    ]) {
      const synced = p.syncAccount({ userName });
      assert.equal(synced.settings.userId, expected);
      assert.equal(synced.nameSource, 'rokid');
      assert.deepEqual(open(file).snapshot(), synced);
    }
    assert.throws(() => p.update({ userId: '甲'.repeat(13) }), /invalid_settings/);
    const manual = p.update({ userId: '👍🏽'.repeat(7) });
    assert.equal(manual.settings.userId, '👍🏽'.repeat(7));
    assert.deepEqual(open(file).snapshot(), manual);
  });

  check('拒绝无效昵称及夹带字段，无效、重复或延迟同步不改手动同名', (t) => {
    const file = tempFile(t);
    const p = open(file);
    const generated = p.update({ preference: 'any' });
    const active = p.syncAccount({ userName: '蓝鲸' });
    const before = read(file);
    const inode = statSync(file).ino;
    for (const input of [
      undefined,
      null,
      {},
      '蓝鲸',
      [],
      Object.create({ userName: '覆盖' }),
      { userName: '不可用', extra: 'ignored' },
      { userName: '不可用', [Symbol('extra')]: true },
      {
        get userName() {
          assert.fail('must not invoke account getters');
        },
      },
      ...[
        null,
        123,
        false,
        [],
        '',
        '   ',
        '\t蓝鲸',
        '风\n',
        '\u202e',
        '\u200b',
        '\ud800',
        '\u0301',
        'x' + '\u0301'.repeat(12),
        '鲸'.repeat(12) + '\u3164',
        '鲸'.repeat(12) + '\n',
        '鲸'.repeat(12) + '\ud800',
        ' 蓝鲸 ',
      ].map((userName) => ({ userName })),
    ]) {
      assert.deepEqual(p.syncAccount(input), active);
      assert.equal(read(file), before);
      assert.equal(statSync(file).ino, inode);
    }
    for (const patch of [
      { nameSource: 'generated' },
      { genderSource: 'auto' },
      { userName: '替换' },
      { userId: '替换', gender: 'any' },
      { onboarded: true },
    ])
      assert.throws(() => p.update(patch), /^TypeError: invalid_settings$/);
    assert.deepEqual(p.snapshot(), active);
    assert.equal(read(file), before);
    const custom = p.update({ userId: ' 蓝鲸 ' });
    assert.deepEqual(custom, { ...active, nameSource: 'custom' });
    assert.deepEqual(open(file).syncAccount({ userName: '迟到' }), custom);
    const another = tempFile(t);
    const user = open(another);
    const name = user.snapshot().settings.userId;
    const manual = user.update({ userId: name, preference: 'any' });
    assert.equal(manual.nameSource, 'custom');
    assert.match(generated.settings.userId, /^小鲸[0-9A-F]{4}$/);
    assert.deepEqual(open(another).syncAccount({ userName: '新昵称' }), manual);
  });

  check('旧档只读补默认，首次提交迁移，两种来源都保留原设置与历史', (t) => {
    const file = legacyFile(t);
    const before = read(file);
    const p = open(file);
    const initial = p.snapshot();
    assert.equal(initial.nameSource, 'generated');
    assert.equal(initial.settings.gender, 'masculine');
    assert.equal(initial.settings.onboarded, true);
    assert.equal(initial.settings.threshold, 83);
    assert.equal(initial.ready, true);
    const rules = p.matchingProfile();
    assert.equal(rules.version, 'whale-personal-1');
    assert.deepEqual(p.syncAccount({ userName: '' }), initial);
    assert.throws(() => p.update({ gender: 'any' }), /invalid_settings/);
    assert.equal(read(file), before);
    const next = p.syncAccount({ userName: '新鲸名' });
    assert.deepEqual(next, {
      ...initial,
      nameSource: 'rokid',
      settings: { ...initial.settings, userId: '新鲸名' },
    });
    assert.equal(JSON.parse(read(file)).version, 'whale-' + source + '-2');
    assert.deepEqual(open(file).snapshot(), next);
    assert.deepEqual(open(file).matchingProfile(), rules);
    assert.equal(open(file).update({ preference: 'masculine' }).settings.gender, 'feminine');
    for (const [userId, gender] of [
      ['原自填', 'masculine'],
      ['小鲸abcd', 'feminine'],
      ['小鲸123G', 'other'],
      ['小鲸09AF尾', 'masculine'],
      ['小鲸123', 'other'],
    ]) {
      const old = legacyFile(t, { userId, gender });
      const saved = read(old);
      const kept = open(old).syncAccount({ userName: '不可替换' });
      assert.equal(kept.nameSource, 'custom');
      assert.equal(kept.settings.userId, userId);
      assert.equal(read(old), saved);
      assert.equal(open(old).update({ preference: 'any' }).settings.gender, gender);
      assert.equal(open(old).syncAccount({ userName: '仍不可替换' }).settings.userId, userId);
    }
    const unset = legacyFile(t, { preference: null });
    assert.equal(open(unset).syncAccount({ userName: '不可用' }).settings.onboarded, false);
    assert.equal(open(unset).snapshot().settings.gender, null);
  });

  check('新版缺来源、来源矛盾或夹带字段拒绝开档，恢复原内容可重开', (t) => {
    const file = tempFile(t);
    const p = open(file);
    p.update({ preference: 'feminine' });
    const saved = p.syncAccount({ userName: '鲸名' });
    const valid = JSON.parse(read(file));
    for (const patch of [
      { genderSource: undefined },
      { nameSource: undefined },
      { genderSource: 'unknown' },
      { nameSource: 'unknown' },
      { gender: 'feminine' },
      { gender: null },
      { nameSource: 'generated' },
      { userId: '👍🏽'.repeat(7) },
      { preference: null, gender: null },
      { userName: '拒绝' },
    ]) {
      const bad = JSON.stringify({ ...valid, settings: { ...valid.settings, ...patch } });
      writeFileSync(file, bad);
      assert.throws(() => open(file), /^Error: settings_unavailable$/);
      assert.equal(read(file), bad);
    }
    writeFileSync(file, JSON.stringify(valid));
    assert.deepEqual(open(file).snapshot(), saved);
  });

  check('首选偏好保存失败后仍未完成引导，不能提前同步昵称', (t) => {
    const file = tempFile(t);
    const p = open(file);
    const first = p.snapshot();
    blockReplacement(file, () => {
      assert.throws(() => p.update({ preference: 'feminine' }), /^Error: settings_unavailable$/);
      assert.deepEqual(p.syncAccount({ userName: '未确认' }), first);
      assert.equal(p.snapshot().settings.onboarded, false);
    });
    assert.deepEqual(open(file).snapshot(), first);
    assert.equal(p.update({ preference: 'feminine' }).settings.onboarded, true);
    assert.equal(p.syncAccount({ userName: '已确认' }).nameSource, 'rokid');
    assert.deepEqual(open(file).snapshot(), p.snapshot());
  });

  check('首次迁移和后续同步写入失败时不提交值或来源，路径修复后可重试', (t) => {
    const file = legacyFile(t);
    const p = open(file);
    for (const userName of ['第一版', '第二版']) {
      const current = p.snapshot();
      const rules = p.matchingProfile();
      blockReplacement(file, () => {
        assert.deepEqual(p.syncAccount({ userName: '' }), current);
        for (const write of [
          () => p.syncAccount({ userName }),
          () => p.update({ gender: null, userId: current.settings.userId }),
          () => p.update({ preference: 'any', userId: '自填' }),
        ]) {
          assert.throws(write, /^Error: settings_unavailable$/);
          assert.deepEqual(p.snapshot(), current);
          assert.deepEqual(p.matchingProfile(), rules);
        }
      });
      assert.deepEqual(open(file).snapshot(), current);
      const synced = p.syncAccount({ userName });
      assert.equal(synced.settings.userId, userName);
      assert.equal(synced.nameSource, 'rokid');
      assert.deepEqual(open(file).snapshot(), synced);
      assert.deepEqual(open(file).matchingProfile(), rules);
    }
    assert.equal(p.update({ preference: 'masculine' }).settings.gender, 'feminine');
  });

  check('双端只选相向偏好即可按原阈值计算，显式清空、不符或缺位置不通过', (t) => {
    const a = tempFile(t),
      b = tempFile(t);
    const first = open(a, 'sender'),
      second = open(b, 'peer');
    if (!replay) {
      for (const p of [first, second]) p.ingest({ source: 'provided', days: history() });
    }
    const fix = { latitude: 0, longitude: 0, accuracy: 5, timestamp: now };
    const role = (p, position) => ({
      settings: p.snapshot().settings,
      signal: p.signal(),
      position,
    });
    const pair = (sender, peer, position = fix) =>
      nearbyMatch({
        sender: role(open(sender), fix),
        peer: role(open(peer), position),
        now,
        radiusMeters: 100,
      });
    first.update({ preference: 'feminine' });
    assert.equal(pair(a, b), null);
    second.update({ preference: 'masculine' });
    const expected = { score: 100, appliedThreshold: replay ? 75 : 90 };
    assert.deepEqual(pair(a, b), expected);
    assert.deepEqual(pair(b, a), expected);
    assert.equal(pair(a, b, null), null);
    second.update({ preference: 'feminine' });
    assert.equal(pair(a, b), null);
    second.update({ preference: 'masculine', gender: null });
    assert.equal(pair(a, b), null);
    first.update({ preference: 'any' });
    assert.equal(pair(a, b), null);
    second.update({ preference: 'any' });
    assert.deepEqual(pair(a, b), expected);
  });
}

test('R2.6 模拟档继续使用旧接口和旧偏好行为', () => {
  const p = createWhaleProfile(fixed);
  const value = p.update({ preference: 'feminine' });
  assert.equal(value.source, 'simulated');
  assert.equal('syncAccount' in p, false);
  assert.equal('nameSource' in value, false);
  assert.equal('gender' in value.settings, false);
  assert.throws(() => p.update({ gender: 'masculine' }), /invalid_settings/);
});

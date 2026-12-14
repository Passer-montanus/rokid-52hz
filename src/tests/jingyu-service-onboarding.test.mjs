import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import * as profiles from '../server/whale-personal.mjs';
import {
  chat,
  current,
  find,
  fixture,
  history,
  ingest,
  jpeg,
  location,
  memories,
  photo,
  position,
  profile,
  receiving,
  sandbox,
} from './jingyu-service-personal-fixture.mjs';

const account = profile + '/account';
const blocked = { error: 'onboarding_required' };
const status = (status) => ({ status });
const days = (restingBpm) =>
  Array.from({ length: 7 }, (_, i) => ({
    date: '2024-03-0' + (i + 1),
    sleepHours: 7,
    steps: 8000,
    restingBpm,
  }));
const publicReplay = { sender: days(63), peer: days(68) };
const replay = {
  profileFactory: ({ now }, role) =>
    profiles.createPublicReplayProfile({ now, days: publicReplay[role] }),
};
const nickname = '合成鲸名';
const name = { userName: nickname };
const voice = ['/voice/sessions', '/dictate/id/voice/sessions', '/dictate/text/voice/sessions'];

for (const source of ['personal', 'public-replay']) {
  const personal = source === 'personal';
  test(
    'R2.6 ' + source + ' 有数据仍须选偏好，拍摄、位置、匹配、通信、问答与听写先鉴权再拦截',
    async (t) => {
      const f = await fixture(t, personal ? {} : replay);
      const { call, peer, whale, now } = f;
      if (personal) await call(ingest, history);
      const first = await call(profile, { threshold: 60 });
      assert.equal(first.ready, true);
      assert.equal(first.settings.onboarded, false);
      assert.equal((await call('/api/ready')).ready, true);
      await call(profile, { onboarded: true }, status(400));
      await call(profile, { preference: 'invalid' }, status(400));
      const id = randomUUID();
      const attempted = [
        [photo, jpeg],
        ['/api/track', jpeg],
        ['/api/track/end', { matchId: id, keep: true }],
        [find, {}],
        [find, { demoPeer: 'ai' }],
        [location, { position: position(now()), place: '未授权地点' }],
        [account, name],
        [chat, { action: 'invite', kind: 'voice', matchId: id }],
        [chat, { action: 'deliver', matchId: id }],
        [chat, { action: 'send', id, text: '测试' }],
        [chat + '/compose', { action: 'suggest', matchId: id }],
        [chat + '/clip', jpeg],
        [chat + '/media', { id }],
        [current, { matchId: id, action: 'save' }],
        ...voice.flatMap((path) => [
          [path, {}],
          [path + '/' + id + '/start', {}],
        ]),
      ];
      let syncs = 0;
      const sync = whale.syncAccount;
      whale.syncAccount = (input) => {
        syncs++;
        return sync(input);
      };
      for (const [path, body] of attempted) {
        assert.deepEqual(await call(path, body, { role: 'other', status: 401 }), {
          error: 'private_build',
        });
        assert.deepEqual(await call(path, body, status(403)), blocked);
      }
      for (const path of [account, find, chat + '/compose', current, memories])
        assert.deepEqual(await peer(path, name, status(403)), { error: 'role' });
      for (const path of [photo, ...voice]) await peer(path, {}, status(401));
      assert.equal(syncs, 0);
      assert.equal(f.buffers.length, 0);
      assert.equal(f.feedback.length, 0);
      assert.deepEqual(await call(profile), first);
      assert.deepEqual(await call(current), { current: null });
      assert.deepEqual(await call(memories), { items: [] });
      assert.equal((await call(chat)).status, 'idle');
      await call(profile + '/status');
      assert.deepEqual(await call(location, { position: null }), { ok: true });
      await call('/api/track/end', { matchId: id, keep: false }, status(410));
      await call(current, { matchId: id, action: 'discard' }, status(410));
      for (const action of ['cancel', 'end']) await call(chat, { action, id }, status(409));
      assert.deepEqual(await peer(receiving, { enabled: true }), { enabled: true });
      await peer(location, { position: position(now()) });
      await peer(receiving, { enabled: false });
      assert.doesNotMatch(
        JSON.stringify(f.logs),
        /合成鲸名|未授权地点|userName|latitude|gender|preference/,
      );
      const confirmed = await call(profile, { preference: 'any' });
      assert.equal(confirmed.settings.onboarded, true);
      assert.equal(confirmed.settings.gender, null);
      assert.equal((await call(photo, jpeg)).route, 'personal');
      assert.equal(f.buffers.length, 1);
      assert.deepEqual(await call(find, {}), { state: 'empty' });
    },
  );

  test(
    'R2.6 ' + source + ' 真入口返回完整账号快照，保留推断、手动改名和重启后的用户选择',
    async (t) => {
      const opts = {
        real: true,
        root: sandbox(t),
        ...(personal ? {} : { publicReplay, demoPeer: true }),
      };
      const f = await fixture(t, opts);
      const { call, peer } = f;
      const original = await call(profile);
      assert.equal(original.nameSource, 'generated');
      assert.equal(original.settings.onboarded, false);
      assert.deepEqual(await call(account, name, status(403)), blocked);
      assert.deepEqual(await call(profile), original);
      const chosen = await call(profile, { preference: 'feminine' });
      assert.equal(chosen.settings.gender, 'masculine');
      const synced = await call(account, { userName: '  合成鲸名  ' });
      assert.deepEqual(synced, await call(profile));
      assert.equal(synced.nameSource, 'rokid');
      assert.equal(synced.source, source);
      assert.equal(synced.demoPeer, personal ? undefined : 'ai');
      assert.equal(synced.settings.userId, nickname);
      assert.equal(Object.hasOwn(synced.settings, 'nameSource'), false);
      for (const userName of ['', '   ', '换\n行', '甲'.repeat(13) + '\n'])
        assert.deepEqual(await call(account, { userName }), synced);
      for (const [userName, expected] of [
        ['甲'.repeat(13), '甲'.repeat(12)],
        ['乙'.repeat(11) + '👍🏽', '乙'.repeat(11)],
        ['丙'.repeat(10) + '👍🏽鱼', '丙'.repeat(10) + '👍🏽'],
      ]) {
        const shortened = await call(account, { userName });
        assert.equal(shortened.settings.userId, expected);
        assert.equal(shortened.nameSource, 'rokid');
        assert.deepEqual(await call(profile), shortened);
      }
      const changed = await call(account, { userName: '更新鲸名' });
      assert.equal(changed.settings.userId, '更新鲸名');
      assert.equal(changed.nameSource, 'rokid');
      const late = await f.begin(account, { userName: '迟到鲸名' });
      const manual = await call(profile, { userId: '更新鲸名', preference: 'masculine' });
      assert.equal(manual.settings.gender, 'feminine');
      assert.equal(manual.nameSource, 'custom');
      assert.deepEqual(await late(200), manual);
      assert.deepEqual(await call(account, name), manual);
      const cleared = await call(profile, { gender: null });
      assert.equal(cleared.settings.gender, null);
      const saved = await call(profile, { preference: 'feminine' });
      assert.equal(saved.settings.gender, null);
      assert.doesNotMatch(
        JSON.stringify([await peer(profile), await peer(chat), await call(profile + '/status')]),
        /更新鲸名|合成鲸名|迟到鲸名/,
      );
      await f.close();
      const next = await fixture(t, opts);
      assert.deepEqual(await next.call(profile), saved);
      assert.deepEqual(await next.call(account, name), saved);
      assert.equal((await next.call(profile)).settings.onboarded, true);
    },
  );
}

test('R2.6 账号正文只收一个字符串，校验大小和类型，写入异常不暴露载荷且可重试', async (t) => {
  const { call, peer, whale, logs } = await fixture(t);
  const attempts = [];
  const sync = whale.syncAccount;
  whale.syncAccount = (input) => {
    attempts.push(input);
    return sync(input);
  };
  await call(account, undefined, status(405));
  await call(account, name, { role: 'other', status: 401 });
  await peer(account, name, status(403));
  await call(account, name, status(403));
  const confirmed = await call(profile, { preference: 'any' });
  await peer(account, name, status(403));
  for (const body of [
    null,
    1,
    'a',
    [],
    {},
    { userName: 0 },
    { userName: null },
    { userName: ['a'] },
    { userId: 'a' },
    { ...name, phone: '合成字段' },
    { ...name, accessToken: '合成字段' },
    { ...name, preference: 'any' },
    { ...name, role: 'sender' },
    { ...name, ['__proto__']: {} },
  ])
    assert.deepEqual(await call(account, body, status(400)), { error: 'invalid_account' });
  await call(account, Buffer.from('{'), {
    headers: { 'Content-Type': 'application/json' },
    status: 400,
  });
  await call(account, name, { headers: { 'Content-Type': 'text/plain' }, status: 415 });
  const size = Buffer.byteLength(JSON.stringify({ userName: '' }));
  await call(account, { userName: 'x'.repeat(513 - size) }, status(413));
  await call(account, { userName: 'x'.repeat(256 * 1024) }, status(413));
  assert.deepEqual(attempts, []);
  assert.deepEqual(await call(profile), confirmed);
  const boundary = { userName: ' '.repeat(512 - size) };
  assert.deepEqual(await call(account, boundary), confirmed);
  assert.deepEqual(attempts, [boundary]);
  whale.syncAccount = () => {
    throw Error('含私有字段的错误 ' + nickname);
  };
  assert.deepEqual(await call(account, name, status(503)), { error: 'settings_unavailable' });
  assert.deepEqual(await call(profile), confirmed);
  whale.syncAccount = sync;
  assert.equal((await call(account, name)).nameSource, 'rokid');
  assert.doesNotMatch(
    JSON.stringify(logs),
    /合成鲸名|合成字段|私有字段|userName|accessToken|phone/,
  );
});

test('R2.6 确认前上传的位置和请求不能借用后来授权，重发才生效', async (t) => {
  const f = await fixture(t, replay);
  const { call, peer, begin } = f;
  await peer(profile, { preference: 'any', threshold: 60 });
  await peer(receiving, { enabled: true });
  await peer(location, { position: position(f.now()) });
  const later = await begin(location, { position: position(f.now()), place: '迟到位置' });
  const invite = await begin(chat, { action: 'invite', matchId: randomUUID(), kind: 'voice' });
  await call(profile, { preference: 'any', threshold: 60 });
  assert.deepEqual(await later(403), blocked);
  assert.deepEqual(await invite(403), blocked);
  assert.deepEqual(await call(find, {}), { state: 'empty' });
  await call(location, { position: position(f.now()), place: '重发位置' });
  assert.equal((await call(find, {})).state, 'found');
  assert.equal((await call(current)).current.place, '重发位置');
});

test('R2.6 仅接受服务端明确的 onboarded，撤回、清理与历史原图回看仍然有效', async (t) => {
  const f = await fixture(t);
  const { call, whale } = f;
  await f.setup();
  const { matchId } = await call(photo, jpeg);
  await call(current, { matchId, action: 'save' });
  const snapshot = whale.snapshot;
  const read = (value) => {
    whale.snapshot = () => {
      const person = snapshot();
      person.settings.onboarded = value;
      return person;
    };
  };
  const late = await f.begin(account, name);
  for (const value of [undefined, null, 'true', 1, false]) {
    read(value);
    assert.deepEqual(await call(photo, jpeg, status(403)), blocked);
  }
  assert.deepEqual(await late(403), blocked);
  assert.equal((await call(profile)).nameSource, 'generated');
  assert.equal((await call(memories)).items[0].id, matchId);
  assert.deepEqual(await call(memories, { action: 'snapshot', id: matchId }), {
    type: 'image/jpeg',
    bytes: jpeg,
  });
  assert.deepEqual(await call(current, { matchId, action: 'discard' }), { ok: true, saved: true });
  await call(memories, { action: 'delete', id: matchId });
  assert.deepEqual(await call(memories), { items: [] });
  whale.snapshot = snapshot;
  const follow = await call(photo, jpeg, { headers: { 'X-Jingyu-Follow': '1' } });
  read(false);
  assert.deepEqual(
    await call('/api/track/end', { matchId: follow.matchId, keep: true }, status(403)),
    blocked,
  );
  await call('/api/track/end', { matchId: follow.matchId, keep: false });
  assert.deepEqual(await call(current), { current: null });
});

test('R2.6 写盘中断不放开未选档或误报改名成功，恢复后可原地重试', async (t) => {
  for (const source of ['personal', 'public-replay']) {
    const opts = {
      real: true,
      root: sandbox(t),
      bound: false,
      ...(source === 'personal' ? {} : { publicReplay }),
    };
    const f = await fixture(t, opts);
    const { call } = f;
    const path = join(f.file + '.' + source, 'sender.json');
    async function rejectWrite(endpoint, body) {
      // Make the atomic rename fail inside this throwaway profile only.
      renameSync(path, path + '.saved');
      mkdirSync(path);
      try {
        assert.deepEqual(await call(endpoint, body, status(503)), {
          error: 'settings_unavailable',
        });
      } finally {
        rmdirSync(path);
        renameSync(path + '.saved', path);
      }
    }
    const original = await call(profile);
    await rejectWrite(profile, { preference: 'feminine' });
    assert.deepEqual(await call(profile), original);
    assert.deepEqual(await call(account, name, status(403)), blocked);
    assert.deepEqual(await call(photo, jpeg, status(403)), blocked);
    const chosen = await call(profile, { preference: 'any' });
    await rejectWrite(account, name);
    assert.deepEqual(await call(profile), chosen);
    const saved = await call(account, name);
    assert.equal(saved.nameSource, 'rokid');
    assert.equal(saved.settings.userId, nickname);
    await f.close();
    const next = await fixture(t, opts);
    assert.deepEqual(await next.call(profile), saved);
    await next.close();
  }
});

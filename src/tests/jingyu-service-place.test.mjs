import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createWhaleProfile } from '../server/whale-profile.mjs';
import {
  fixture,
  jpeg,
  png,
  profile,
  photo,
  location,
  position,
  chat,
  receiving,
  find,
  current,
  memories,
  sandbox,
} from './jingyu-service-personal-fixture.mjs';

const key = 'X-Jingyu-Place';
const header = (name) => ({ [key]: encodeURIComponent(name) });
const district = '鲸湾区';
const labeled = { headers: header(district) };
const nameAt = async (call) => (await call(current)).current.place;
const save = (matchId) => ({ matchId, action: 'save' });
const empty = { state: 'empty' };
const limit = '𠮷'.repeat(46); // Four UTF-8 bytes per letter, twelve encoded characters.
const replay = {
  sender: Array.from({ length: 7 }, (_, i) => ({
    date: '2024-03-0' + (i + 1),
    restingBpm: 64,
    sleepHours: 7,
    steps: 8100,
  })),
};

test('R2.2 只有本人档与公开回放的首帧允许区名预检，旧模拟与其他接口不开放', async (t) => {
  const normal = await fixture(t, { real: true, bound: false });
  const sample = await fixture(t, { real: true, bound: false, publicReplay: replay });
  const simulated = await fixture(t, { bound: false, profileFactory: createWhaleProfile });
  for (const f of [normal, sample, simulated]) {
    for (const path of [
      photo,
      '/api/track',
      '/api/track/end',
      location,
      find,
      current,
      memories,
      '/voice/sessions',
    ]) {
      const response = await fetch(f.url + path, {
        method: 'OPTIONS',
        headers: {
          Origin: 'http://localhost:5176',
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': key,
        },
      });
      assert.equal(response.status, 204);
      const names = response.headers.get('access-control-allow-headers').split(', ');
      assert.equal(names.includes(key), f !== simulated && path === photo);
      assert.equal(names.includes('X-Jingyu-Follow'), path === photo);
    }
  }
  await simulated.call(photo, jpeg, { ...labeled, status: 409 });
  await normal.call(photo, jpeg, {
    status: 403,
    headers: { ...header(district), Origin: 'https://untrusted.invalid' },
  });
  assert.deepEqual(await normal.call(current), { current: null });
});

test('R2.2 解码 1 到 46 个码点，组合标记、空格、中点与连字符可用，分数和图像响应不变', async (t) => {
  const { setup, call, logs, memoriesDir } = await fixture(t);
  await setup();
  const plain = await call(photo, jpeg);
  assert.equal(plain.route, 'personal');
  assert.equal(await nameAt(call), null);
  assert.equal(encodeURIComponent(limit).length, 552);
  for (const name of ['A', '鲸湾·东-区', 'E\u0301toile Est', limit]) {
    const found = await call(photo, jpeg, { headers: header(name) });
    assert.deepEqual(found, { ...plain, matchId: found.matchId });
    const label = await nameAt(call);
    assert.equal(label, '约·' + name);
    assert.equal([...label].length, 2 + [...name].length);
  }
  assert.deepEqual(await call(memories), { items: [] });
  assert.equal(existsSync(memoriesDir), false);
  assert.doesNotMatch(JSON.stringify(logs), /约·|鲸湾|toile|%E9|%F0|𠮷/);
});

test('R2.2 坏编码、重复头、数字、控制符、坐标、超长与非地名字符均忽略，继续取景', async (t) => {
  const { setup, call, begin } = await fixture(t);
  await setup();
  const baseline = await call(photo, jpeg, labeled);
  assert.equal(await nameAt(call), '约·' + district);
  for (const raw of [
    '',
    '%',
    '%G1',
    '%C0%AF',
    '%ED%A0%80',
    '%E4%B8',
    'Alpha, Beta',
    'Alpha Beta',
    encodeURIComponent(encodeURIComponent(district)),
    'A'.repeat(553),
    encodeURIComponent(limit) + 'A',
    ...[
      ' ',
      '·-',
      '\u0301',
      '北3区',
      '第２区',
      '区٣',
      'A\u0000',
      'A\r\n',
      'A\tB',
      'A\u202eB',
      'A\u00a0B',
      'A\u200bB',
      '25.052,121.031',
      '鲸湾#门',
      'A/B',
      'A+B',
      'A_B',
      'A🫧',
      '南'.repeat(47),
    ].map(encodeURIComponent),
  ]) {
    const found = await call(photo, jpeg, { headers: { [key]: raw } });
    assert.deepEqual(found, { ...baseline, matchId: found.matchId });
    assert.equal(await nameAt(call), null);
  }
  // node:http writes array values as actual distinct header lines.
  for (const values of [
    ['Alpha', 'Beta'],
    ['Alpha', 'Alpha'],
  ]) {
    const finish = await begin(photo, jpeg, 'sender', { [key]: values });
    assert.equal((await finish(200)).route, 'personal');
    assert.equal(await nameAt(call), null);
  }
  await call(photo, jpeg, labeled);
  assert.equal(await nameAt(call), '约·' + district);
});

test('R2.2 首帧到达时仅新鲜的本人地名优先，途中刷新与精确定位撤回不追改已冻结的轮次', async (t) => {
  const { setup, call, peer, now, tick, begin } = await fixture(t);
  await setup();
  await peer(location, { position: position(now()), place: '对端私有' });
  await call(location, { position: position(now()) });
  const complete = await begin(photo, jpeg, 'sender', header(district));
  await call(location, { position: position(now()), place: '第一地名' });
  await complete(200);
  assert.equal(await nameAt(call), '约·' + district);
  tick(30_000);
  const exact = await begin(photo, jpeg, 'sender', header('另一区'));
  tick(1);
  await exact(200);
  assert.equal(await nameAt(call), '第一地名');
  await call(photo, jpeg, labeled);
  assert.equal(await nameAt(call), '约·' + district);
  await call(location, { position: position(now()), place: '第二地名' });
  await call(photo, jpeg, { headers: { [key]: '%XX' } });
  await call(location, { position: null });
  assert.equal(await nameAt(call), '第二地名');
  await call(photo, jpeg);
  assert.equal(await nameAt(call), null);
});

test('R2.2 区名不授予附近位置、发信或语聊权限，接收者、旁观者与状态日志不可见', async (t) => {
  const { setup, call, peer, now, logs } = await fixture(t);
  await setup();
  await setup('peer');
  await peer(receiving, { enabled: true });
  await peer(location, { position: position(now()), place: '对端私有' });
  await call(location, { position: null }, labeled);
  const found = await call(photo, jpeg, labeled);
  assert.equal(found.route, 'personal');
  assert.equal(found.canContact, false);
  await peer(photo, jpeg, { status: 401, headers: header('冒名区') });
  await call(photo, jpeg, { role: 'other', status: 401, headers: header('冒名区') });
  await peer(current, undefined, { status: 403 });
  await peer(memories, undefined, { status: 403 });
  await call(current, undefined, { role: 'other', status: 401 });
  await call(chat, { action: 'invite', kind: 'voice', matchId: found.matchId }, { status: 403 });
  await call(chat + '/compose', { action: 'suggest', matchId: found.matchId }, { status: 403 });
  assert.deepEqual(await call(find, {}, labeled), empty);
  assert.equal(await nameAt(call), '约·' + district);
  await call(current, save(found.matchId));
  assert.deepEqual(
    await peer(memories, { id: found.matchId, action: 'snapshot' }, { status: 403 }),
    { error: 'role' },
  );
  const publicViews = [
    found,
    await peer(chat),
    await peer(profile),
    await call('/api/whale/status'),
    logs,
  ];
  for (const hidden of [district, encodeURIComponent(district), '约·', '对端私有', '冒名区'])
    assert.equal(JSON.stringify(publicViews).includes(hidden), false);

  // Only a subsequent independent, accurate fix makes this pair eligible.
  await call(location, { position: position(now()) }, labeled);
  const nearby = await call(find, {}, labeled);
  assert.equal(nearby.route, 'nearby');
  assert.equal(await nameAt(call), null);
  await call(current, save(nearby.matchId));
  const records = (await call(memories)).items;
  assert.equal(records.find((m) => m.id === nearby.matchId).place, null);
  assert.equal(records.find((m) => m.id === found.matchId).place, '约·' + district);
});

test('R2.2 未命中、坏帧、并发拒绝、重拍和过期均不能把区名带入下一轮', async (t) => {
  const { setup, call, tick, begin } = await fixture(t);
  await call(profile, { preference: 'any' });
  assert.deepEqual(await call(photo, jpeg, labeled), {
    state: 'empty',
    reason: 'profile_not_ready',
  });
  await setup();
  await call(photo, jpeg);
  assert.equal(await nameAt(call), null);
  await call(photo, Buffer.alloc(16), { ...labeled, status: 422 });
  assert.deepEqual(await call(current), { current: null });
  const finish = await begin(photo, jpeg, 'sender', header('原区名'));
  await call(photo, png, { ...labeled, status: 429 });
  const first = await finish(200);
  assert.equal(await nameAt(call), '约·原区名');
  const next = await call(photo, png);
  assert.notEqual(first.matchId, next.matchId);
  assert.equal(await nameAt(call), null);
  await call(current, save(first.matchId), { status: 410 });
  const last = await call(photo, jpeg, labeled);
  tick(90_000);
  assert.deepEqual(await call(current), { current: null });
  await call(current, save(last.matchId), { status: 410 });
  await call(photo, jpeg);
  assert.equal(await nameAt(call), null);
  assert.deepEqual(await call(memories), { items: [] });
});

test('R2.2 迟到的首帧不能覆盖途中独立获得的附近匹配或改写其地名', async (t) => {
  const { setup, call, peer, now, begin } = await fixture(t);
  await setup();
  await setup('peer');
  await peer(receiving, { enabled: true });
  const finish = await begin(photo, jpeg, 'sender', header(district));
  await call(location, { position: position(now()) });
  await peer(location, { position: position(now()), place: '对端私有' });
  const nearby = await call(find, {});
  assert.equal(nearby.route, 'nearby');
  assert.deepEqual(await finish(409), { error: 'stale_scan' });
  const active = (await call(current)).current;
  assert.equal(active.matchId, nearby.matchId);
  assert.equal(active.place, null);
  assert.equal(active.hasSnapshot, false);
});

test('R2.2 公开回放只保留首帧的区名，跟随请求不能替换，显式保存后重启可回看和删除', async (t) => {
  const options = { root: sandbox(t), real: true, bound: false, publicReplay: replay };
  const first = await fixture(t, options);
  await first.call(profile, { threshold: 60, preference: 'any' });
  const label = '约·' + limit;
  const result = await first.call(photo, jpeg, {
    headers: { ...header(limit), 'X-Jingyu-Follow': '1' },
  });
  const { matchId } = result;
  assert.equal(result.route, 'personal');
  assert.deepEqual(await first.call(current), { current: null });
  await first.call(current, save(matchId), { status: 410 });
  const tracking = await first.call('/api/track', png, {
    headers: {
      ...header('后来区'),
      'X-Jingyu-Match': matchId,
      'X-Jingyu-Seq': '1',
    },
  });
  assert.equal(tracking.state, 'tracking');
  await first.call('/api/track/end', { matchId, keep: true }, labeled);
  assert.equal(await nameAt(first.call), label);
  assert.deepEqual(await first.call(memories), { items: [] });
  await first.call(current, save(matchId), labeled);
  await first.close();
  const again = await fixture(t, options);
  assert.deepEqual(await again.call(current), { current: null });
  assert.deepEqual(await again.call(memories), {
    items: [
      {
        id: matchId,
        route: 'personal',
        at: first.now(),
        place: label,
        score: result.score,
        appliedThreshold: 60,
        hasSnapshot: true,
      },
    ],
  });
  assert.deepEqual(await again.call(memories, { id: matchId, action: 'snapshot' }), {
    type: 'image/jpeg',
    bytes: jpeg,
  });
  await again.call(photo, jpeg);
  assert.equal(await nameAt(again.call), null);
  await again.call(memories, { id: matchId, action: 'delete' });
  assert.deepEqual(await again.call(memories), { items: [] });
});

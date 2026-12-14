import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { makeService } from '../server/service.mjs';
import { createWhaleProfile } from '../server/whale-profile.mjs';
import * as profiles from '../server/whale-personal.mjs';
import {
  at,
  chat,
  current,
  find,
  fixture,
  ingest,
  jpeg,
  location,
  memories,
  photo,
  position,
  profile,
  receiving,
  sandbox,
  token,
} from './jingyu-service-personal-fixture.mjs';

// Entirely synthetic. The entry-point tests never issue a transport command.
const days = (restingBpm) =>
  Array.from({ length: 7 }, (_, i) => ({
    date: '2024-03-0' + (i + 1),
    restingBpm,
    sleepHours: 7,
    steps: 8000,
  }));
const publicReplay = { sender: days(63), peer: days(68) };
const profileFactory = ({ now }, role) =>
  profiles.createPublicReplayProfile({ now, days: publicReplay[role] });
const demo = { demoPeer: true, profileFactory };
const entry = { real: true, publicReplay, demoPeer: true };
const senderSettings = {
  userId: '只属于本人',
  gender: 'masculine',
  preference: 'feminine',
  threshold: 70,
};
const peerSettings = { userId: '小屿', gender: 'feminine', preference: 'masculine', threshold: 75 };
const ai = { demoPeer: 'ai' };
const empty = { state: 'empty' };
const on = { enabled: true },
  off = { enabled: false };
const status = (status) => ({ status });
const invite = (matchId) => ({ action: 'invite', kind: 'voice', matchId });
const accept = (id) => ({ action: 'accept', id });
const prepare = (matchId) => ({ action: 'prepare', matchId, text: '你好' });
const deliver = (matchId, draftId) => ({
  action: 'deliver',
  matchId,
  draftId,
  clientId: 'only-here',
  gesture: 'none',
});
const compose = chat + '/compose',
  media = chat + '/media';
const noPrivate = (value) =>
  assert.doesNotMatch(
    JSON.stringify(value),
    /只属于本人|南门|对端私有|latitude|longitude|accuracy|timestamp|restingBpm|preference|gender|private-first-frame/,
  );

async function configure({ call, peer }) {
  await call(profile, senderSettings);
  await peer(profile, peerSettings);
  await peer(receiving, on);
}

test('R2.4 启动与 HTTP 构造只接受显式布尔开关、两套公开回放与独立授权', async (t) => {
  for (const patch of [
    { demoPeer: 'true' },
    { demoPeer: 1 },
    { demoPeer: null },
    { publicReplay: undefined },
    { bound: false },
  ])
    await assert.rejects(fixture(t, { ...entry, ...patch }), /invalid_demo_peer/);
  await assert.rejects(
    fixture(t, { ...entry, publicReplay: { sender: publicReplay.sender } }),
    /invalid_public_replay/,
  );
  const now = () => at;
  const settings = { token: token() };
  const whale = profileFactory({ now }, 'sender');
  const build = (patch) =>
    makeService({
      settings,
      peerToken: token(),
      now,
      whale,
      peerWhale: profileFactory({ now }, 'peer'),
      demoPeer: true,
      ...patch,
    });
  for (const patch of [
    { demoPeer: 'ai' },
    { demoPeer: 1 },
    { whale: undefined },
    { peerWhale: undefined },
    { peerToken: undefined },
    { whale: profiles.createPersonalProfile({ now }) },
    { whale: createWhaleProfile({ now }) },
  ])
    assert.throws(() => build(patch), /invalid_demo_peer/);
  assert.throws(
    () => build({ peerWhale: profiles.createPersonalProfile({ now }) }),
    /profile_source_mismatch/,
  );
  assert.throws(() => build({ peerWhale: whale }), /distinct_profiles_required/);
  assert.throws(() => build({ peerToken: settings.token }), /distinct_tokens_required/);
});

test('R2.4 两端仅自己的档案带演示标记，接收须经独立授权主动打开，专用 peer 不落盘', async (t) => {
  const f = await fixture(t, entry);
  const { call, peer } = f;
  assert.deepEqual(await peer(receiving), off);
  assert.equal((await peer(chat)).mode, 'agora');
  assert.equal(Object.hasOwn(await call('/api/ready'), 'demoPeer'), false);
  for (const [request, patch, bpm] of [
    [call, senderSettings, 63],
    [peer, peerSettings, 68],
  ]) {
    const fresh = await request(profile);
    assert.equal(fresh.settings.onboarded, false);
    const updated = await request(profile, patch);
    for (const value of [fresh, updated]) {
      assert.equal(value.source, 'public-replay');
      assert.equal(value.demoPeer, 'ai');
      assert.equal(value.portrait.restingBpm, bpm);
      assert.equal(Object.hasOwn(value.settings, 'demoPeer'), false);
    }
    assert.equal(updated.settings.userId, patch.userId);
    assert.deepEqual(await request(profile), updated);
    await request(profile, ai, status(400));
    await request(ingest, {}, status(403));
  }
  assert.deepEqual(await call(find, ai), empty);
  await call(receiving, on, status(403));
  await call(find, ai, { role: 'other', status: 401 });
  await peer(find, ai, status(403));
  await peer(photo, jpeg, status(401));
  for (const path of [current, memories, profile + '/status'])
    await peer(path, undefined, status(403));
  await peer(receiving, on);
  const found = await call(find, ai);
  assert.equal(found.state, 'found');
  assert.equal(found.demoPeer, 'ai');
  const root = f.file + '.public-replay';
  assert.ok(existsSync(join(root, 'sender.json')));
  assert.equal(existsSync(join(root, 'peer.json')), false);
  await peer(receiving, off);
  assert.deepEqual(await call(current), { current: null });
});

test('R2.4 切换启动模式不读写普通 peer 档，不继承小屿的设置或接收授权', async (t) => {
  const root = sandbox(t);
  const plain = { real: true, publicReplay, root };
  const first = await fixture(t, plain);
  const prior = await first.peer(profile, { ...peerSettings, userId: '普通合成档', threshold: 80 });
  await first.close();
  const path = join(first.file + '.public-replay', 'peer.json');
  const bytes = readFileSync(path);
  renameSync(path, path + '.saved');
  // The ordinary entry refuses this path. Demo startup must not inspect it.
  symlinkSync(path + '.saved', path);
  const dedicated = await fixture(t, { ...entry, root });
  assert.equal((await dedicated.peer(profile)).settings.preference, null);
  await configure(dedicated);
  assert.equal((await dedicated.call(find, ai)).state, 'found');
  await dedicated.close();
  unlinkSync(path);
  renameSync(path + '.saved', path);
  const restart = await fixture(t, { ...entry, root });
  assert.equal((await restart.call(profile)).settings.userId, senderSettings.userId);
  assert.equal((await restart.peer(profile)).settings.preference, null);
  assert.deepEqual(await restart.peer(receiving), off);
  assert.deepEqual(await restart.call(find, ai), empty);
  await restart.close();
  assert.deepEqual(readFileSync(path), bytes);
  const normal = await fixture(t, { ...plain, demoPeer: false });
  assert.deepEqual(await normal.peer(profile), prior);
  for (const request of [normal.call, normal.peer]) {
    assert.equal(Object.hasOwn(await request(profile), 'demoPeer'), false);
    assert.equal(Object.hasOwn(await request(profile, { threshold: 75 }), 'demoPeer'), false);
  }
  await normal.peer(receiving, on);
  await normal.call(find, ai, status(400));
  assert.deepEqual(await normal.call(find, {}), empty);
  await normal.locate();
  const pair = await normal.call(find, {});
  assert.equal(pair.state, 'found');
  assert.equal(Object.hasOwn(pair, 'demoPeer'), false);
  normal.tick(30_001);
  assert.deepEqual(await normal.call(current), { current: null });
});

test('R2.4 仅显式选择能找到 AI，双端合格定位和已生效演示轮均不向旧入口授权', async (t) => {
  const f = await fixture(t, demo);
  await configure(f);
  const { call, peer } = f;
  assert.deepEqual(await call(find, {}), empty);
  await f.locate();
  assert.deepEqual(await call(find, {}), empty);
  for (const body of [
    null,
    [],
    true,
    'ai',
    { demoPeer: true },
    { demoPeer: 'AI' },
    { ...ai, place: '南门' },
    { ...ai, position: position(at) },
  ])
    assert.deepEqual(await call(find, body, status(400)), { error: 'invalid_nearby' });
  assert.deepEqual(await call(current), { current: null });
  const found = await call(find, ai);
  assert.equal(found.demoPeer, 'ai');
  assert.deepEqual(await call(find, {}), empty);
  assert.deepEqual(await call(find, ai), found);
  assert.equal((await peer(chat)).status, 'idle');
  assert.equal(f.buffers.length, 0);
  const personal = await fixture(t);
  await personal.call(profile, { preference: 'any' });
  await personal.call(find, ai, status(400));
  const ordinary = await personal.pair();
  assert.equal(ordinary.state, 'found');
  await personal.call(find, ai, status(400));
  assert.deepEqual(await personal.call(find, {}), ordinary);
});

test('R2.4 同场只代替定位，仍按双方档案、偏好与较高阈值重验，等分撤销', async (t) => {
  const { call, peer, whale, peerWhale, now } = await fixture(t, demo);
  await peer(receiving, on);
  assert.deepEqual(await call(find, ai, status(403)), { error: 'onboarding_required' });
  await call(profile, senderSettings);
  assert.deepEqual(await call(find, ai), empty);
  await peer(profile, { ...peerSettings, gender: 'other' });
  assert.deepEqual(await call(find, ai), empty);
  await peer(profile, { gender: 'feminine', preference: 'feminine' });
  assert.deepEqual(await call(find, ai), empty);
  await peer(profile, peerSettings);
  const side = (person) => ({
    settings: person.snapshot().settings,
    signal: person.signal(),
    position: position(now()),
  });
  const expected = profiles.nearbyMatch({
    sender: side(whale),
    peer: side(peerWhale),
    now: now(),
    radiusMeters: 100,
  });
  const found = await call(find, ai);
  assert.ok(expected.score > 75 && expected.score < 100);
  assert.deepEqual(found, {
    state: 'found',
    route: 'nearby',
    demoPeer: 'ai',
    canContact: true,
    score: expected.score,
    appliedThreshold: 75,
    matchId: found.matchId,
    expiresAt: at + 90_000,
  });
  await peer(profile, { threshold: found.score });
  assert.deepEqual(await call(current), { current: null });
  assert.deepEqual(await call(find, ai), empty);
  await call(chat, invite(found.matchId), status(410));
  await peer(profile, { threshold: 75 });
  await call(profile, { threshold: found.score - 1 });
  const retry = await call(find, ai);
  assert.notEqual(retry.matchId, found.matchId);
  assert.equal(retry.appliedThreshold, found.score - 1);
  await call(profile, { preference: 'masculine' });
  assert.deepEqual(await call(current), { current: null });
  await call(profile, senderSettings);
  assert.equal((await call(find, ai)).state, 'found');
  peerWhale.signal = () => null;
  assert.deepEqual(await call(current), { current: null });
  assert.deepEqual(await call(find, ai), empty);
});

test('R2.4 模拟同场不读写定位，不保留地点和照片，个人取景仍能使用本人位置', async (t) => {
  const f = await fixture(t, demo);
  const { call, peer } = f;
  await configure(f);
  await f.locate();
  const scan = await call(photo, jpeg);
  assert.equal(scan.route, 'personal');
  assert.equal(scan.canContact, false);
  assert.deepEqual(await call(find, {}), empty);
  assert.equal((await call(current)).current.place, '南门');
  await call(chat, invite(scan.matchId), status(403));
  const found = await call(find, ai);
  const { matchId, score, appliedThreshold } = found;
  const context = { at, route: 'nearby', score, appliedThreshold, place: null, hasSnapshot: false };
  assert.deepEqual(await call(current), { current: { ...context, matchId, saved: false } });
  await call(current, { action: 'save', matchId: scan.matchId }, status(410));
  await call(current, { action: 'like', matchId }, status(409));
  assert.equal(f.feedback.length, 0);
  await call(current, { action: 'save', matchId });
  const saved = await call(memories);
  assert.deepEqual(saved, { items: [{ ...context, id: matchId }] });
  await call(memories, { action: 'snapshot', id: matchId }, status(404));
  await peer(location, { position: position(at, { latitude: 45 }) });
  assert.deepEqual(await call(find, ai), found);
  await peer(location, { position: null });
  assert.deepEqual(await call(find, ai), found);
  assert.equal(f.buffers.length, 1);
  noPrivate([found, saved, f.logs, await peer(chat)]);
  const next = await call(photo, jpeg);
  assert.equal(next.route, 'personal');
  assert.equal(Object.hasOwn(next, 'demoPeer'), false);
  assert.equal((await call(current)).current.place, '南门');
  await call(chat, invite(matchId), status(410));
  await call(location, { position: null });
  assert.equal((await call(find, ai)).state, 'found');
  await call(photo, jpeg);
  assert.equal((await call(current)).current.place, null);
});

test('R2.4 无需定位刷新，原轮 90000 毫秒截止，迟到查询和草稿不能延长或复活授权', async (t) => {
  const f = await fixture(t, demo);
  await configure(f);
  const { call, peer, tick, begin } = f;
  const found = await call(find, ai);
  const { draftId } = await call(compose, prepare(found.matchId));
  tick(30_001);
  assert.deepEqual(await call(find, ai), found);
  tick(59_998);
  assert.deepEqual(await call(find, ai), found);
  const pending = await begin(find, ai);
  const unread = await call(chat, deliver(found.matchId, draftId));
  assert.equal(unread.expiresAt, found.expiresAt);
  tick(1);
  assert.deepEqual(await pending(200), empty);
  assert.deepEqual(await call(current), { current: null });
  await peer(chat, accept(unread.id), status(410));
  await call(chat, invite(found.matchId), status(410));
  await call(current, { matchId: found.matchId, action: 'save' }, status(410));
  assert.deepEqual(await call(find, {}), empty);
  const retry = await call(find, ai);
  assert.notEqual(retry.matchId, found.matchId);
  assert.equal(retry.expiresAt, f.now() + 90_000);
});

test('R2.4 分段上传只继承原轮接收和资格，关闭、退出和换轮挡住迟到请求，手机定位不干扰演示', async (t) => {
  const f = await fixture(t, demo);
  await configure(f);
  const { call, peer, begin } = f;
  const beforeStop = await begin(find, ai);
  await peer(receiving, off);
  await peer(receiving, on);
  assert.deepEqual(await beforeStop(200), empty);
  const beforeChange = await begin(find, ai);
  await peer(profile, { gender: 'other' });
  await peer(profile, peerSettings);
  assert.deepEqual(await beforeChange(200), empty);
  const duringFix = await begin(find, ai);
  await f.locate();
  const found = await duringFix(200);
  assert.equal(found.state, 'found');
  f.tick(30_001);
  assert.deepEqual(await call(find, ai), found);
  const { draftId } = await call(compose, prepare(found.matchId));
  const late = await begin(chat, deliver(found.matchId, draftId));
  await peer(receiving, off);
  assert.deepEqual(await call(current), { current: null });
  await peer(receiving, on);
  const retry = await call(find, ai);
  assert.notEqual(retry.matchId, found.matchId);
  assert.deepEqual(await late(410), { error: 'match_expired' });
  const beforeExit = await begin(find, ai);
  await call(current, { action: 'discard', matchId: retry.matchId });
  assert.deepEqual(await beforeExit(200), empty);
  await call(chat, invite(retry.matchId), status(410));
  const beforeScan = await begin(find, ai);
  const scan = await call(photo, jpeg);
  assert.deepEqual(await beforeScan(200), empty);
  assert.equal((await call(current)).current.matchId, scan.matchId);
});

test('R2.4 AI 仍须预览后单独同意才收到原信，回信仅在已同意会话有效', async (t) => {
  const frames = [];
  const f = await fixture(t, {
    ...demo,
    transport: {
      mode: 'agora',
      connected: () => true,
      exchange({ frame }) {
        frames.push(frame);
        return true;
      },
    },
    voiceAdapters: { textModel: async () => ({ safe: true, rating: 'friendly' }) },
  });
  const { call, peer } = f;
  await configure(f);
  await f.locate();
  const { matchId } = await call(find, ai);
  await peer(compose, prepare(matchId), status(403));
  const { draftId } = await call(compose, prepare(matchId));
  assert.deepEqual(frames, []);
  assert.equal((await peer(chat)).status, 'idle');
  const delivery = deliver(matchId, draftId);
  const { id } = await call(chat, delivery);
  const unread = await peer(chat);
  assert.equal(unread.status, 'unread');
  assert.deepEqual(unread.messages, []);
  assert.deepEqual(unread.preview, { rating: 'friendly' });
  assert.match(unread.from, /^小鲸[A-F0-9]{4}$/);
  assert.doesNotMatch(JSON.stringify([frames, unread]), /你好|matchId|score|draftId/);
  const reply = { action: 'send', id, text: '也很高兴认识你', clientId: 'reply-one' };
  await call(chat, accept(id), status(403));
  await peer(chat, reply, status(403));
  assert.deepEqual(
    frames.map((item) => item.action),
    ['deliver'],
  );
  const accepted = await peer(chat, accept(id));
  assert.equal(accepted.messages[0].text, '你好');
  assert.deepEqual(
    frames.map((item) => item.action),
    ['deliver', 'accept', 'send'],
  );
  await call(chat, delivery);
  await peer(chat, reply);
  await peer(chat, reply);
  assert.deepEqual(
    (await call(chat)).messages.map((item) => item.text),
    ['你好', reply.text],
  );
  assert.equal(frames.length, 4);
  await peer(media, { id }, status(403));
  await call(chat, { action: 'end', id });
  assert.deepEqual((await peer(chat)).messages, []);
  await peer(chat, reply, status(410));
  await call(chat, invite(matchId), status(410));
  noPrivate([frames, unread, accepted, f.logs]);
  assert.doesNotMatch(JSON.stringify(f.logs), /你好|很高兴/);
});

test('R2.4 语聊拒绝迟到同意和提前领房，按角色领房，不抢占已接通会话，失联立即撤销', async (t) => {
  const packets = [],
    grants = [];
  let disconnect,
    hold,
    confirmed = false;
  const transport = {
    mode: 'agora',
    connected: () => true,
    onDisconnect(callback) {
      disconnect = callback;
    },
    exchange({ frame }) {
      packets.push(frame);
      if (!hold) return confirmed;
      hold.arrived.resolve();
      return hold.ack.promise;
    },
    media({ id, role }) {
      grants.push(role);
      const channel = 'inert-room';
      if (role === 'sender')
        return {
          mode: 'agora',
          connection: {
            baseURL: 'https://offline.invalid/',
            channel,
            uid: 'aiui-' + id,
            token: token(),
          },
        };
      return { mode: 'agora', appId: token(), channel, uid: 'agent-' + id, token: token() };
    },
  };
  const f = await fixture(t, { ...demo, transport });
  await configure(f);
  const { call, peer } = f;
  const failed = await call(find, ai);
  assert.deepEqual(packets, []);
  assert.deepEqual(await call(chat, invite(failed.matchId), status(503)), {
    error: 'rtm_unconfirmed',
  });
  await call(chat, invite(failed.matchId), status(410));
  assert.deepEqual(await call(current), { current: null });
  confirmed = true;
  const first = await call(find, ai);
  assert.notEqual(first.matchId, failed.matchId);
  const pending = await call(chat, invite(first.matchId));
  assert.equal(pending.status, 'pending');
  hold = { arrived: Promise.withResolvers(), ack: Promise.withResolvers() };
  const delayed = peer(chat, accept(pending.id), status(409));
  await hold.arrived.promise;
  await peer(receiving, off);
  assert.deepEqual(await delayed, { error: 'stale_operation' });
  hold.ack.resolve(true);
  hold = undefined;
  await call(media, { id: pending.id }, status(403));
  assert.deepEqual(await call(current), { current: null });
  await peer(receiving, on);
  const next = await call(find, ai);
  const { id } = await call(chat, invite(next.matchId));
  await call(chat, accept(id), status(403));
  await peer(media, { id }, status(403));
  const early = await f.begin(media, { id });
  assert.equal((await peer(chat, accept(id))).status, 'accepted');
  assert.deepEqual(await early(403), { error: 'voice_not_allowed' });
  assert.deepEqual(grants, []);
  assert.equal((await call(media, { id })).connection.uid, 'aiui-' + id);
  assert.equal((await peer(media, { id })).uid, 'agent-' + id);
  await peer(receiving, off);
  assert.deepEqual(await call(current), { current: null });
  await peer(receiving, on);
  assert.deepEqual(await call(find, ai), empty);
  assert.equal((await peer(chat)).status, 'accepted');
  disconnect();
  assert.equal((await call(chat)).status, 'ended');
  await peer(media, { id }, status(403));
  await call(chat, invite(next.matchId), status(410));
  assert.deepEqual(grants, ['sender', 'peer']);
  assert.deepEqual(await call(find, {}), empty);
  assert.equal((await call(find, ai)).state, 'found');
  noPrivate([packets, f.logs]);
  assert.doesNotMatch(JSON.stringify(packets), /matchId|score|appliedThreshold|demoPeer/);
});

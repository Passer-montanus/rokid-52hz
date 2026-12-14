import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createJingyuHttp } from '../server/jingyu-http.mjs';
import { createPersonalProfile } from '../server/whale-personal.mjs';
import {
  fixture,
  sandbox,
  token,
  at,
  jpeg,
  png,
  webp,
  position,
  profile,
  ingest,
  location,
  find,
  photo,
  chat,
  receiving,
  current,
  memories,
} from './jingyu-service-personal-fixture.mjs';

const empty = { state: 'empty' };
const ok = { ok: true };
const error = (status) => ({ status });
const invite = (matchId, kind = 'voice') => ({ action: 'invite', matchId, kind });
const accept = (id) => ({ action: 'accept', id });
const save = (matchId) => ({ matchId, action: 'save' });
const media = chat + '/media';
const compose = chat + '/compose';
const prepare = (matchId) => ({ matchId, action: 'prepare', text: '你好' });
const deliver = (matchId, draftId) => ({
  matchId,
  action: 'deliver',
  draftId,
  clientId: 'only-here',
  gesture: 'none',
});
const noPrivate = (value) =>
  assert.doesNotMatch(
    JSON.stringify(value),
    /latitude|longitude|accuracy|timestamp|南门|对端私有|signal|gender|heartRate|preference|features|posture|outline|frequency|restingBpm|boxes|mask|private-first/i,
  );

test('3-03 双方资料与可见、接收、偏好、定位和双阈值共同门控，附近结果和回忆都无图', async (t) => {
  const { call, peer, setup, locate, buffers, logs, feedback } = await fixture(t, {
    detector: null,
  });
  await setup('sender', { gender: 'feminine', preference: 'masculine', threshold: 92 });
  await locate();
  assert.deepEqual(await call(find, {}), empty);
  await peer(receiving, { enabled: true });
  assert.deepEqual(await call(find, {}), empty);
  await setup('peer', { gender: 'other', preference: 'any', threshold: 95 });
  assert.deepEqual(await call(find, {}), empty);
  await peer(profile, { gender: 'masculine', preference: 'masculine' });
  assert.deepEqual(await call(find, {}), empty);
  await peer(profile, { preference: 'feminine' });
  await peer(receiving, { enabled: false });
  assert.deepEqual(await call(find, {}), empty);
  await peer(receiving, { enabled: true });
  const found = await call(find, {});
  const { matchId } = found;
  assert.deepEqual(found, {
    state: 'found',
    route: 'nearby',
    canContact: true,
    score: 100,
    appliedThreshold: 95,
    matchId,
    expiresAt: at + 90_000,
  });
  assert.equal(buffers.length, 0);
  assert.deepEqual(await call(current), {
    current: {
      matchId,
      route: 'nearby',
      at,
      place: '南门',
      score: 100,
      appliedThreshold: 95,
      hasSnapshot: false,
      saved: false,
    },
  });
  noPrivate([found, logs, await peer(chat)]);
  assert.deepEqual(await call(current, { matchId, action: 'like' }, error(409)), {
    error: 'feedback_unavailable',
  });
  assert.equal(feedback.length, 0);
  await call(current, save(matchId));
  assert.deepEqual(await call(memories), {
    items: [
      {
        id: matchId,
        route: 'nearby',
        at,
        place: '南门',
        score: 100,
        appliedThreshold: 95,
        hasSnapshot: false,
      },
    ],
  });
  await call(memories, { action: 'snapshot', id: matchId }, error(404));
  await peer(profile, { threshold: 99 });
  await call(chat, invite(matchId), error(410));
  const next = await call(find, {});
  assert.notEqual(next.matchId, matchId);
  assert.equal(next.appliedThreshold, 99);
  await peer(ingest, { source: 'manual', windows: [{ at, active: false, heartRateBpm: 125 }] });
  await call(ingest, { source: 'manual', windows: [{ at, active: false, heartRateBpm: 65 }] });
  assert.deepEqual(await call(find, {}), empty);
  await call(chat, invite(next.matchId), error(410));
});

test('3-03 / 3-05 定位拒绝、失真、过远和超时不能匹配，重开也不能继承旧写信或语聊许可', async (t) => {
  const f = await fixture(t);
  const { call, peer, now, tick } = f;
  let found = await f.pair();
  for (const invalid of [
    null,
    {},
    { position: null, role: 'peer' },
    { position: position(now()), place: ' ' },
    { position: position(now()), place: 'x'.repeat(49) },
    { position: position(now()), place: '南\n门' },
    ...[
      { latitude: 91 },
      { longitude: -181 },
      { timestamp: now() + 1 },
      { timestamp: 1.5 },
      { accuracy: 0 },
      { accuracy: '5' },
      { account: 'peer' },
    ].map((patch) => ({ position: position(now(), patch) })),
  ]) {
    assert.deepEqual(await call(location, invalid, error(400)), { error: 'invalid_position' });
  }
  for (const patch of [null, { accuracy: 31 }, { latitude: 25.054 }, { timestamp: at - 30_001 }]) {
    const draft = await call(compose, prepare(found.matchId));
    assert.deepEqual(await peer(location, { position: patch && position(now(), patch) }), ok);
    assert.deepEqual(await call(find, {}), empty);
    assert.deepEqual(await call(current), { current: null });
    await call(chat, invite(found.matchId), error(410));
    await call(chat, deliver(found.matchId, draft.draftId), error(410));
    await f.locate();
    const next = await call(find, {});
    assert.notEqual(next.matchId, found.matchId);
    found = next;
  }
  const pending = await call(chat, invite(found.matchId));
  await peer(receiving, { enabled: false });
  await peer(receiving, { enabled: true });
  await peer(chat, accept(pending.id), error(410));
  await call(chat, invite(found.matchId), error(410));
  const active = await call(find, {});
  tick(30_000);
  assert.deepEqual(await call(find, {}), active);
  tick(1);
  await call(chat, invite(active.matchId), error(410));
  assert.deepEqual(await call(find, {}), empty);
  await f.locate();
  const retry = await call(find, {});
  assert.notEqual(retry.matchId, active.matchId);
  await call(location, { position: null });
  assert.deepEqual(await call(find, {}), empty);
  await call(current, save(retry.matchId), error(410));
});

test('3-03 R1.2 每 12 秒刷新定位保留原轮、地名与草稿，90 秒到期不能靠刷新续轮', async (t) => {
  const { call, peer, pair, now, tick, locate, begin } = await fixture(t);
  const found = await pair();
  const original = await call(current);
  const { draftId } = await call(compose, prepare(found.matchId));
  for (let i = 1; i <= 7; i++) {
    tick(12_000);
    const simultaneous = await begin(find, {});
    await call(location, {
      position: position(now(), { latitude: 25.052 + i * 0.00001 }),
      place: '新地名',
    });
    await peer(location, { position: position(now(), { accuracy: 6 }) });
    assert.deepEqual(await simultaneous(200), found);
    assert.deepEqual(await call(find, {}), found);
    assert.deepEqual(await call(current), original);
  }
  const unread = await call(chat, deliver(found.matchId, draftId));
  assert.equal(unread.status, 'unread');
  assert.equal(unread.expiresAt, found.expiresAt);
  tick(6_000);
  await locate();
  assert.deepEqual(await call(current), { current: null });
  await peer(chat, accept(unread.id), error(410));
  await call(chat, invite(found.matchId), error(410));
  const next = await call(find, {});
  assert.equal(next.state, 'found');
  assert.notEqual(next.matchId, found.matchId);
  assert.equal(next.expiresAt, now() + 90_000);
});

test('3-03 R1.2 双向同意后独立会话沿用各自主动加入与心跳，定位失效不能另发邀请', async (t) => {
  const { call, peer, pair, tick } = await fixture(t);
  const { matchId } = await pair();
  const { id } = await call(chat, invite(matchId));
  await call(media, { id }, error(403));
  await peer(media, { id }, error(403));
  await call(chat, accept(id), error(403));
  const accepted = await peer(chat, accept(id));
  assert.equal(accepted.status, 'accepted');
  assert.equal(accepted.expiresAt, at + 90_000);
  await peer(receiving, { enabled: false });
  await call(location, { position: null });
  assert.deepEqual(await call(current), { current: null });
  await call(chat, invite(matchId), error(410));
  for (let i = 0; i < 3; ++i) {
    tick(12_000);
    assert.equal((await call(chat)).status, 'accepted');
    assert.equal((await peer(chat)).status, 'accepted');
  }
  assert.deepEqual(await call(media, { id }), { mode: 'local' });
  assert.deepEqual(await peer(media, { id }), { mode: 'local' });
  tick(15_000);
  await call(media, { id }, error(403));
  assert.equal((await peer(chat)).status, 'expired');
});

test('3-03 旧半包不能跨过定位撤销、超时、重开接收或新的个人拍摄', async (t) => {
  const { call, peer, pair, tick, begin, now, locate } = await fixture(t);
  const { matchId } = await pair();
  const old = await begin(location, { position: position(now()) }, 'peer');
  await peer(location, { position: null });
  assert.deepEqual(await old(409), { error: 'stale_operation' });
  assert.deepEqual(await call(find, {}), empty);
  const before = await begin(find, {});
  await locate();
  assert.deepEqual(await before(200), empty);
  await call(chat, invite(matchId), error(410));
  const fresh = await call(find, {});
  const outgoing = await begin(chat, invite(fresh.matchId));
  await peer(receiving, { enabled: false });
  await peer(receiving, { enabled: true });
  await outgoing(410);
  const again = await call(find, {});
  tick(29_900);
  const late = await begin(location, { position: position(now()) });
  tick(101);
  await late(200);
  await peer(location, { position: position(now()) });
  await call(chat, invite(again.matchId), error(410));
  const delayed = await begin(find, {});
  const scan = await call(photo, jpeg);
  assert.deepEqual(await delayed(200), empty);
  assert.equal((await call(current)).current.matchId, scan.matchId);
  const nearby = await call(find, {});
  assert.equal(nearby.route, 'nearby');
  await call(current, save(scan.matchId), error(410));
});

test('3-03 / 3-05 模拟在途 RTM 回执、撤销和断连，旧确认不换轮或泄露附近数据', async (t) => {
  const packets = [];
  let lost,
    hold,
    online = true;
  const transport = {
    mode: 'agora',
    onDisconnect(callback) {
      lost = callback;
    },
    connected: () => online,
    async exchange({ frame }) {
      packets.push(frame);
      if (hold) {
        hold.arrived.resolve();
        return hold.ack.promise;
      }
      return true;
    },
  };
  let notified = 0;
  const f = await fixture(t, {
    transport,
    notifications: {
      async submitVoice() {
        notified++;
      },
      async submit() {
        notified++;
      },
    },
  });
  const { call, peer, pair, locate } = f;
  const first = await pair();
  hold = { arrived: Promise.withResolvers(), ack: Promise.withResolvers() };
  const delayed = call(chat, invite(first.matchId), error(409));
  await hold.arrived.promise;
  await peer(location, { position: null });
  assert.deepEqual(await delayed, { error: 'stale_operation' });
  hold.ack.resolve(true);
  hold = null;
  assert.equal((await peer(chat)).status, 'idle');
  await locate();
  const next = await call(find, {});
  const pending = await call(chat, invite(next.matchId));
  assert.equal(pending.status, 'pending');
  const inFlight = await f.begin(location, { position: position(f.now()) }, 'peer');
  online = false;
  lost();
  online = true;
  assert.deepEqual(await inFlight(409), { error: 'stale_operation' });
  assert.equal((await peer(chat)).status, 'ended');
  await peer(chat, accept(pending.id), error(410));
  await call(chat, invite(next.matchId), error(410));
  assert.deepEqual(await call(find, {}), empty);
  await locate();
  const retry = await call(find, {});
  assert.notEqual(retry.matchId, next.matchId);
  const { id } = await call(chat, invite(retry.matchId));
  assert.equal((await peer(chat, accept(id))).status, 'accepted');
  await call(chat, { action: 'end', id });
  await call(chat, invite(retry.matchId), error(410));
  noPrivate([packets, f.logs]);
  assert.equal(notified, 0);
  assert.doesNotMatch(JSON.stringify(packets), /score|appliedThreshold|matchId/);
});

test('3-03 RTM 未确认和迟到同意不会签发媒体，重试需重新验证', async (t) => {
  let mode = 'fail',
    grants = 0;
  const ack = Promise.withResolvers(),
    arrived = Promise.withResolvers();
  const transport = {
    mode: 'agora',
    connected: () => true,
    exchange() {
      if (mode === 'hold') {
        arrived.resolve();
        return ack.promise;
      }
      return mode !== 'fail';
    },
    media() {
      grants++;
      throw Error();
    },
  };
  const { call, peer, pair, tick } = await fixture(t, { transport });
  const first = await pair();
  assert.deepEqual(await call(chat, invite(first.matchId), error(503)), {
    error: 'rtm_unconfirmed',
  });
  await call(chat, invite(first.matchId), error(410));
  mode = 'ok';
  const next = await call(find, {});
  const { id } = await call(chat, invite(next.matchId));
  tick(25_000);
  mode = 'hold';
  const acceptance = peer(chat, accept(id), error(409));
  await arrived.promise;
  tick(5_001);
  ack.resolve(true);
  await acceptance;
  await call(media, { id }, error(403));
  assert.equal(grants, 0);
  assert.deepEqual(await call(current), { current: null });
});

test('3-02 / 3-04 R1.3 授权按引用隔离，快照独立且只读活跃首帧，清除后不从历史恢复', async (t) => {
  let time = at;
  const now = () => time;
  const whale = createPersonalProfile({ now });
  const { encounter } = createJingyuHttp({
    settings: { token: token() },
    now,
    whale,
    memoriesDir: join(sandbox(t), 'private'),
  });
  t.after(() => encounter.close());
  const { scope, moment } = encounter;
  const idle = scope('assistant');
  assert.ok(idle);
  assert.equal(moment.context(idle), null);
  assert.equal(moment.snapshot(idle), null);
  await assert.rejects(moment.command(idle, 'save'), { status: 410, code: 'match_expired' });
  function shot(source, follow = false) {
    const matchId = encounter.beginScan();
    const snapshot = Buffer.from(source);
    const view = {
      state: 'found',
      score: 88,
      appliedThreshold: 72,
      boxes: [[0.2, 0.1, 0.5, 0.75]],
      features: 'never public',
      bytes: source,
    };
    const features = { posture: 'tilted', outline: 'compact' };
    const result = encounter.finishScan(matchId, view, follow, { snapshot, features });
    assert.ok(!Object.hasOwn(result, 'features') && !Object.hasOwn(result, 'bytes'));
    return { matchId, snapshot, grant: scope('assistant') };
  }
  const first = shot(jpeg);
  const { grant, matchId } = first;
  const detail = {
    matchId,
    route: 'personal',
    at,
    place: null,
    score: 88,
    appliedThreshold: 72,
    hasSnapshot: true,
    saved: false,
  };
  assert.notEqual(grant, idle);
  assert.deepEqual(moment.context(grant), detail);
  moment.context(grant).score = 0;
  assert.deepEqual(moment.context(grant), detail);
  for (const forged of [
    undefined,
    null,
    {},
    { ...grant },
    { matchId },
    matchId,
    idle,
    scope('id'),
  ]) {
    assert.equal(moment.context(forged), null);
    assert.equal(moment.snapshot(forged), null);
    await assert.rejects(moment.command(forged, 'save'), { status: 410 });
  }
  assert.equal(scope('text'), undefined);
  await assert.rejects(moment.command(grant, 'upload'), { status: 400 });
  const copy = moment.snapshot(grant);
  assert.deepEqual(copy, { bytes: jpeg, mimeType: 'image/jpeg' });
  assert.notEqual(copy.bytes.buffer, first.snapshot.buffer);
  copy.bytes.fill(0);
  assert.deepEqual(moment.snapshot(grant).bytes, jpeg);
  assert.deepEqual(await moment.command(grant, 'save'), { ...ok, saved: true });
  assert.deepEqual(moment.context(grant), { ...detail, saved: true });
  assert.deepEqual(moment.snapshot(grant).bytes, jpeg);
  const second = shot(png, true);
  assert.equal(second.grant, undefined);
  assert.ok(first.snapshot.every((byte) => byte === 0));
  assert.equal(moment.context(grant), null);
  assert.equal(moment.snapshot(grant), null);
  await assert.rejects(moment.command(grant, 'like'), { status: 410 });
  encounter.endFollow({ matchId: second.matchId, keep: true });
  const next = scope('assistant');
  assert.deepEqual(moment.snapshot(next), { bytes: png, mimeType: 'image/png' });
  await moment.command(next, 'discard');
  assert.deepEqual(await moment.command(next, 'discard'), { ...ok, saved: false });
  assert.ok(second.snapshot.every((byte) => byte === 0));
  assert.equal(moment.snapshot(next), null);
  const standalone = scope('assistant');
  assert.notEqual(standalone, idle);
  assert.equal(moment.context(standalone), null);
  const third = shot(webp);
  assert.deepEqual(moment.snapshot(third.grant), { bytes: webp, mimeType: 'image/webp' });
  await assert.rejects(moment.command(next, 'discard'), { status: 410 });
  time += 90_000;
  assert.equal(moment.context(third.grant), null);
  assert.equal(moment.snapshot(third.grant), null);
  assert.ok(third.snapshot.every((byte) => byte === 0));
  const last = shot(jpeg);
  await encounter.close();
  assert.equal(scope('assistant'), undefined);
  assert.equal(moment.snapshot(last.grant), null);
  assert.ok(last.snapshot.every((byte) => byte === 0));
});

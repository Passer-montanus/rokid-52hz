import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createEncounter } from '../server/encounter-state.mjs';
import { makeService } from '../server/service.mjs';
import {
  at,
  chat,
  current,
  find,
  fixture,
  frame,
  jpeg,
  memories,
  photo,
  png,
  profile,
  token,
} from './jingyu-service-personal-fixture.mjs';
import {
  action,
  compose,
  confirm,
  empty,
  entry,
  invite,
  prepare,
  replay,
  shared,
  stage,
  status,
  voice,
} from './jingyu-service-stage-fixture.mjs';

const local = { ...entry, stageLocal: true, snapshotOnMatch: true };
const still = { headers: { 'X-Jingyu-Follow': 'still' } };
const track = '/api/track';
const end = track + '/end';
const decide = (matchId, keep) => ({ matchId, keep });
const expired = { error: 'match_expired' };
const ok = { ok: true };
const update = (matchId, status) => ({
  headers: { 'X-Jingyu-Match': matchId, 'X-Jingyu-Seq': '1' },
  status,
});

test('R3.20 B07/B08 单拍仅给本人十秒候选，不可补帧、联系、提前问答或保存', async (t) => {
  const f = await stage(t, local);
  const { call, peer, begin, tick, buffers } = f;
  await call(photo, jpeg, { ...still, status: 403 });
  await f.setupPair();
  await peer(photo, jpeg, { ...still, status: 401 });
  // The time to confirm starts at recognition, not at the start of the upload.
  f.model.frame = () => {
    tick(1500);
    return frame();
  };
  const result = await call(photo, jpeg, still);
  const { matchId, stillUntil, expiresAt } = result;
  assert.equal(result.state, 'found');
  assert.equal(result.route, 'personal');
  assert.equal(result.follow, false);
  assert.equal(result.canContact, false);
  assert.equal(stillUntil, f.now() + 10_000);
  assert.equal(expiresAt, f.now() + 90_000);
  assert.equal(result.boxes.length, 1);
  assert.equal(buffers.length, 1);
  assert.ok(buffers[0].every((n) => n === 0));
  assert.deepEqual(await call(find, {}), empty);
  assert.deepEqual(await peer(shared), empty);
  assert.deepEqual(await call(current), { current: null });
  await call(confirm, { matchId }, status(410));
  await peer(end, decide(matchId, true), status(401));
  await call(end, decide(randomUUID(), true), status(410));
  await call(end, decide(matchId, 'true'), status(400));
  await call(chat, invite(matchId), status(410));
  await call(current, action(matchId, 'save'), status(410));
  await call(voice, {}, { status: 403, headers: { 'X-Jingyu-Moment': matchId } });
  const earlySave = await begin(current, action(matchId, 'save'));
  tick(9_999);
  assert.deepEqual(await call(track, png, update(matchId, 410)), expired);
  assert.deepEqual(await call(end, decide(matchId, true)), ok);
  assert.deepEqual(await earlySave(410), expired);
  tick(1);
  assert.equal(f.now(), stillUntil);
  assert.deepEqual(await call(end, decide(matchId, true)), ok);
  assert.deepEqual(await call(track, png, update(matchId, 410)), expired);
  assert.equal(buffers.length, 1);
  const detail = (await call(current)).current;
  assert.equal(detail.matchId, matchId);
  assert.equal(detail.hasSnapshot, true);
  assert.equal(detail.saved, false);
  assert.deepEqual(await call(memories), { items: [] });
  await call(chat, invite(matchId), status(403));
  await call(compose, prepare(matchId), status(403));
  assert.deepEqual(await peer(shared), empty);
  assert.equal((await peer(chat)).status, 'idle');
  assert.deepEqual(await call(current, action(matchId, 'save')), { ok: true, saved: true });
  const snapshot = { action: 'snapshot', id: matchId };
  await peer(memories, snapshot, status(403));
  assert.deepEqual(await call(memories, snapshot), { type: 'image/jpeg', bytes: jpeg });
  tick(expiresAt - f.now());
  assert.deepEqual(await call(current), { current: null });
  assert.deepEqual(await call(end, decide(matchId, true), status(410)), expired);
});

test('R3.20 B07/B12 单拍取消、退出、恰满十秒及迟到保留均不能碰到下一轮', async (t) => {
  const f = await stage(t, entry);
  const { call, begin, tick } = f;
  await call(profile, { preference: 'any' });
  for (const stop of ['cancel', 'discard', 'timeout']) {
    const { matchId, stillUntil } = await call(photo, jpeg, still);
    const lateKeep = await begin(end, decide(matchId, true));
    const lateCancel = await begin(end, decide(matchId, false));
    tick(9_999);
    assert.deepEqual(await call(track, png, update(matchId, 410)), expired);
    await call(photo, jpeg, { ...still, status: 409 });
    if (stop === 'cancel') assert.deepEqual(await call(end, decide(matchId, false)), ok);
    if (stop === 'discard')
      assert.deepEqual(await call(current, action(matchId, 'discard')), { ok: true, saved: false });
    if (stop === 'timeout') {
      tick(1);
      assert.equal(f.now(), stillUntil);
    }
    assert.deepEqual(await call(end, decide(matchId, true), status(410)), expired);
    assert.deepEqual(await call(current), { current: null });
    const next = await call(photo, png, still);
    assert.notEqual(next.matchId, matchId);
    assert.deepEqual(await lateKeep(410), expired);
    assert.deepEqual(await call(current), { current: null });
    await call(end, decide(next.matchId, true));
    assert.deepEqual(await lateCancel(410), expired);
    await call(current, action(matchId, 'save'), status(410));
    assert.equal((await call(current)).current.matchId, next.matchId);
    await call(current, action(next.matchId, 'discard'));
  }
  assert.deepEqual(await call(memories), { items: [] });
});

test('R3.20 B07 单拍坏帧、未命中和检测失败无需保留或清场即可重试', async (t) => {
  const f = await stage(t, local);
  await f.call(profile, { preference: 'any' });
  await f.call(photo, Buffer.alloc(64), { ...still, status: 422 });
  f.model.frame = () => ({
    ...frame(),
    boxes: [],
    faces: [],
    poses: [],
    mask: Array.from({ length: 108 }, () => []),
  });
  assert.deepEqual(await f.call(photo, jpeg, still), empty);
  f.model.frame = () => {
    throw Error('model_unavailable');
  };
  await f.call(photo, jpeg, { ...still, status: 503 });
  assert.equal(f.buffers.length, 2);
  assert.ok(f.buffers.every((buffer) => buffer.every((n) => n === 0)));
  assert.deepEqual(await f.call(current), { current: null });
  assert.deepEqual(await f.call(memories), { items: [] });
  assert.deepEqual(await f.peer(shared), empty);
  f.model.frame = frame;
  const retry = await f.call(photo, jpeg, still);
  assert.equal(retry.stillUntil, f.now() + 10_000);
  assert.deepEqual(await f.call(end, decide(retry.matchId, false)), ok);
});

test('R3.22 B07 连续与省略请求头同样停在首帧，单拍头严格区分且旧档拒绝', async (t) => {
  const f = await stage(t, local);
  await f.call(profile, { preference: 'any' });
  for (const value of ['Still', 'still, 1', '0', 'true']) {
    assert.deepEqual(
      await f.call(photo, jpeg, {
        headers: { 'X-Jingyu-Follow': value },
        status: 400,
      }),
      { error: 'invalid_follow' },
    );
  }
  assert.equal(f.buffers.length, 0);
  for (const headers of [{}, { 'X-Jingyu-Follow': '1' }]) {
    const match = await f.call(photo, jpeg, { headers });
    assert.equal(match.follow, false);
    assert.equal(match.stillUntil, f.now() + 10000);
    f.tick(3000);
    await f.call(track, png, update(match.matchId, 410));
    f.tick(7000);
    await f.call(end, decide(match.matchId, true), status(410));
  }
  for (const publicReplay of [undefined, replay]) {
    const old = await fixture(t, { real: true, bound: false, publicReplay });
    if (publicReplay) await old.call(profile, { preference: 'any' });
    else await old.setup();
    assert.deepEqual(await old.call(photo, jpeg, { ...still, status: 400 }), {
      error: 'invalid_follow',
    });
    assert.equal(old.buffers.length, 0);
    const shot = await old.call(photo, jpeg);
    assert.equal(shot.state, 'found');
    assert.equal('stillUntil' in shot || 'follow' in shot, false);
    assert.equal((await old.call(current)).current.matchId, shot.matchId);
  }
});

test('R3.20 B07 无穿戴档案的基础服务也不能将 still 静默视为普通拍照', async (t) => {
  const key = token();
  const app = makeService({
    settings: { token: key },
    speechFactory: () => ({ close() {}, sweep() {} }),
    profile: () => assert.fail('unexpected profile read'),
  });
  t.after(() => app.close());
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const reply = await fetch('http://127.0.0.1:' + app.server.address().port + photo, {
    method: 'POST',
    body: jpeg,
    signal: AbortSignal.timeout(5000),
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'image/jpeg', ...still.headers },
  });
  assert.equal(reply.status, 400);
  assert.deepEqual(await reply.json(), { error: 'invalid_follow' });
});

test('R3.20 B07/B08 单拍无后续请求也按期擦除首帧，取消、传输失败和关服均释放', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let time = at;
  const nearby = { stageWearable: true, place: () => null, sweep() {}, clear() {} };
  const enc = createEncounter({ now: () => time, bound: true, personal: { nearby } });
  t.after(() => enc.close());
  const view = { state: 'found', boxes: frame().boxes, score: 80, appliedThreshold: 65 };
  for (const reason of ['timeout', 'cancel', 'failure', 'close']) {
    const snapshot = Buffer.from(jpeg);
    const matchId = enc.beginScan();
    const found = enc.finishScan(matchId, view, false, { snapshot });
    assert.equal(found.stillUntil, time + 10_000);
    assert.equal(enc.scope('assistant'), undefined);
    assert.throws(() => enc.beginTrack(matchId, '1'), { code: 'match_expired' });
    time += 9_999;
    t.mock.timers.tick(9_999);
    assert.deepEqual(snapshot, jpeg);
    if (reason === 'timeout') {
      time++;
      t.mock.timers.tick(1);
    }
    if (reason === 'cancel') enc.endFollow(decide(matchId, false));
    if (reason === 'failure') enc.failScan(matchId);
    if (reason === 'close') await enc.close();
    assert.ok(
      snapshot.every((n) => n === 0),
      reason,
    );
    assert.throws(() => enc.endFollow(decide(matchId, true)), { code: 'match_expired' });
  }
});

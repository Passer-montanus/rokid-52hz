import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { nearbyMatch } from '../server/whale-personal.mjs';
import {
  chat,
  current,
  find,
  jpeg,
  memories,
  photo,
  position,
  profile,
  receiving,
} from './jingyu-service-personal-fixture.mjs';
import {
  action,
  compose,
  confirm,
  empty,
  entry,
  invite,
  media,
  off,
  on,
  prepare,
  presence,
  shared,
  stage,
  status,
  voice,
  windowState,
} from './jingyu-service-stage-fixture.mjs';

const local = { ...entry, stageLocal: true };
const idOnly = ({ matchId }) => ({ matchId });
const ok = { ok: true };
const allowed = [
  'appliedThreshold',
  'canContact',
  'expiresAt',
  'matchId',
  'route',
  'score',
  'state',
];
const discard = (matchId) => action(matchId, 'discard');
const expired = { error: 'match_expired' };
const limited = { error: 'role' };
const keep = (matchId, keep) => ({ matchId, keep });

test('R3.20 B06/B09 peer 才能登记，sender 才能发起和确认，双方读 current 只见本轮结果', async (t) => {
  const f = await stage(t, local);
  const { call, peer, register } = f;
  for (const path of [presence, shared, confirm, find])
    await call(path, path === shared ? undefined : {}, { role: 'other', status: 401 });
  assert.deepEqual(await call(presence, windowState(), status(403)), limited);
  assert.deepEqual(await peer(find, {}, status(403)), limited);
  assert.deepEqual(await peer(confirm, { matchId: randomUUID() }, status(403)), limited);
  await call(shared, {}, status(405));
  await peer(shared, {}, status(405));
  await peer(presence, undefined, status(405));
  await call(confirm, undefined, status(405));
  await call(profile, { preference: 'any' });
  await call(find, { demoPeer: 'ai' }, status(400));
  assert.deepEqual(await register(), ok);
  assert.deepEqual(await call(find, {}), empty);
  assert.deepEqual(await peer(shared), empty);
  await peer(profile, { preference: 'any' });
  await register({ online: false });
  const original = await peer(profile);
  for (const body of [
    null,
    [],
    'online',
    {},
    { online: true, visible: true },
    windowState({ online: 'yes' }),
    windowState({ visible: 1 }),
    windowState({ sender: true }),
    windowState({ frequencyHz: '51.8' }),
    windowState({ frequencyHz: 46.9 }),
    windowState({ frequencyHz: 57.1 }),
    windowState({ frequencyHz: 51.85 }),
    windowState({ enabled: true }),
    windowState({ position: position(f.now()) }),
    windowState({ score: 100 }),
  ]) {
    assert.deepEqual(await peer(presence, body, status(400)), { error: 'invalid_presence' });
    assert.deepEqual(await call(find, {}), empty);
  }
  assert.deepEqual(await peer(profile), original);
  await register({ visible: false });
  assert.deepEqual(await call(find, {}), empty);
  await register({ online: false, visible: true });
  assert.deepEqual(await call(find, {}), empty);
  await register();
  const candidate = await call(find, {});
  assert.deepEqual(Object.keys(candidate).sort(), allowed);
  for (const body of [null, [], {}, { matchId: 1 }, { ...idOnly(candidate), role: 'sender' }])
    await call(confirm, body, status(400));
  await call(confirm, { matchId: randomUUID() }, status(410));
  assert.deepEqual(await peer(shared), empty);
  const result = await call(confirm, idOnly(candidate));
  assert.equal(result.canContact, false);
  for (const read of [peer, call]) assert.deepEqual(await read(shared), result);
  assert.deepEqual(await peer(receiving), off);
  assert.deepEqual(await call(memories), { items: [] });
  assert.equal((await peer(chat)).status, 'idle');
});

test('R3.20 B02/B06 仅窗口在线且频率在本人区间内可命中，边界计入，评分沿用双向偏好和较高阈值', async (t) => {
  const f = await stage(t);
  const { call, peer, register } = f;
  await call(profile, { preference: 'feminine' });
  await peer(profile, { preference: 'masculine' });
  const sender = await call(profile);
  const receiver = await peer(profile);
  assert.deepEqual(await call(find, {}), empty);
  const { lowHz, highHz } = sender.portrait.band;
  for (const frequencyHz of [47, 51.1, lowHz, 51.8, highHz, 52.7, 57, null]) {
    await register({ frequencyHz });
    const latest = await peer(profile);
    const hz = frequencyHz ?? receiver.portrait.frequencyHz;
    assert.equal(latest.portrait.frequencyHz, hz);
    assert.equal(latest.portrait.historyHz.at(-1).frequencyHz, hz);
    assert.equal(latest.portrait.trendHz.at(-1), hz);
    assert.equal(f.peerWhale.signal().frequencyHz, hz);
    assert.deepEqual(latest.live, receiver.live);
    assert.deepEqual(latest.settings, receiver.settings);
    assert.deepEqual(await call(profile), sender);
    const found = await call(find, {});
    if (hz < lowHz || hz > highHz) {
      assert.deepEqual(found, empty);
      continue;
    }
    const legacySide = (person) => ({
      settings: person.snapshot().settings,
      signal: person.signal(),
      position: position(f.now()),
    });
    const score = nearbyMatch({
      sender: legacySide(f.whale),
      peer: legacySide(f.peerWhale),
      now: f.now(),
      radiusMeters: 100,
    });
    assert.ok(
      score && found.score === score.score && found.appliedThreshold === score.appliedThreshold,
    );
    assert.equal(found.route, 'nearby');
    assert.equal(found.canContact, false);
    await call(current, discard(found.matchId));
  }
  await register({ frequencyHz: 51.8 });
  const found = await call(find, {});
  assert.ok(found.score > 75 && found.score < 100);
  for (const edit of [peer, call]) {
    await edit(profile, { threshold: found.score });
    assert.deepEqual(await call(find, {}), empty);
    await edit(profile, { threshold: found.score - 1 });
    assert.equal((await call(find, {})).appliedThreshold, found.score - 1);
    await edit(profile, { threshold: 75 });
  }
  await peer(profile, { gender: 'other' });
  assert.deepEqual(await call(find, {}), empty);
  await peer(profile, { gender: 'feminine' });
  await call(profile, { gender: 'other' });
  assert.deepEqual(await call(find, {}), empty);
  await peer(profile, { preference: 'any' });
  assert.equal((await call(find, {})).state, 'found');
  assert.deepEqual(f.feedback, []);
});

test('R3.20 B07/B09 鲸跃确认前只发候选，无草稿、问答、邀请、投递、媒体或对端可见权限', async (t) => {
  const f = await stage(t, local);
  const { call, peer, begin } = f;
  await f.setupPair();
  const candidate = await call(find, {});
  const { matchId } = candidate;
  assert.equal(candidate.canContact, false);
  assert.deepEqual(await call(find, {}), candidate);
  for (const request of [call, peer]) {
    assert.deepEqual(await request(shared), empty);
    assert.equal((await request(chat)).status, 'idle');
    await request(media, { id: matchId }, status(403));
  }
  assert.deepEqual(await call(current), { current: null });
  await call(current, action(matchId, 'save'), status(410));
  await call(voice, {}, { status: 403, headers: { 'X-Jingyu-Moment': matchId } });
  await call('/dictate/id' + voice, {}, status(403));
  await call('/dictate/text' + voice, {}, status(403));
  await call(compose, prepare(matchId), status(410));
  await call(chat, invite(matchId), status(410));
  await call(chat, invite(matchId, 'text'), status(410));
  await call(
    chat,
    { action: 'deliver', matchId, draftId: randomUUID(), clientId: 'before', gesture: 'none' },
    status(403),
  );
  await call('/api/track/end', keep(matchId, true), status(410));
  const lateInvite = await begin(chat, invite(matchId));
  const lateDraft = await begin(compose, prepare(matchId));
  const lateSave = await begin(current, action(matchId, 'save'));
  const accepted = await call(confirm, { matchId });
  assert.deepEqual(accepted, { ...candidate, canContact: true });
  await lateInvite(410);
  await lateDraft(410);
  await lateSave(410);
  assert.deepEqual(await call(confirm, { matchId }), accepted);
  for (const request of [call, peer]) assert.deepEqual(await request(shared), accepted);
  assert.equal((await peer(chat)).status, 'idle');
  assert.deepEqual(await call(memories), { items: [] });
  await call(photo, jpeg, status(409));
  assert.equal(f.buffers.length, 0);
  const receipt = await call(current, discard(matchId));
  assert.deepEqual(await call(current, discard(matchId)), receipt);
  assert.deepEqual(await peer(shared), empty);
  assert.deepEqual(await call(confirm, { matchId }, status(410)), expired);
});

test('R3.20 B07/B12 退出与鲸跃并行时，退出只撤销原标识，不能被迟到的确认反转', async (t) => {
  const f = await stage(t, local);
  await f.setupPair();
  const candidate = await f.call(find, {});
  const stop = await f.begin(current, discard(candidate.matchId));
  const retry = await f.begin(current, discard(candidate.matchId));
  await f.call(confirm, idOnly(candidate));
  assert.deepEqual(await stop(200), { ok: true, saved: false });
  assert.deepEqual(await f.peer(shared), empty);
  await f.call(confirm, idOnly(candidate), status(410));
  const newer = await f.pair();
  await retry(410);
  assert.deepEqual(await f.peer(shared), newer);
  assert.deepEqual(await f.call(memories), { items: [] });
});

test('R3.20 B06/B07/B12 窗口维持 12 秒，重连、隐身、调频、失效和退回都不能恢复旧轮', async (t) => {
  const f = await stage(t, local);
  const { call, peer, tick, register } = f;
  let result = await f.pair(false);
  tick(11999);
  assert.deepEqual(await peer(shared), result);
  tick(1);
  assert.deepEqual(await peer(shared), empty);
  assert.deepEqual(await call(find, {}), empty);
  await register();
  assert.deepEqual(await call(confirm, idOnly(result), status(410)), expired);
  for (const stop of [
    () => register({ visible: false }),
    () => register({ online: false }),
    () => register({ frequencyHz: 47 }),
    () => tick(12000),
    () => tick(-1),
  ]) {
    const candidate = await call(find, {});
    assert.equal(candidate.state, 'found');
    assert.notEqual(candidate.matchId, result.matchId);
    result = await call(confirm, idOnly(candidate));
    await stop();
    assert.deepEqual(await call(shared), empty);
    assert.deepEqual(await peer(shared), empty);
    await register();
    assert.deepEqual(await peer(shared), empty);
    await call(confirm, idOnly(candidate), status(410));
  }
  const next = await call(find, {});
  await call(current, discard(next.matchId));
  assert.deepEqual(await call(current, discard(next.matchId)), { ok: true, saved: false });
  const second = await call(find, {});
  await call(confirm, idOnly(next), status(410));
  await call(current, discard(next.matchId), status(410));
  const last = await call(confirm, idOnly(second));
  for (let i = 1; i < 30; i++) {
    tick(3000);
    await register();
    assert.deepEqual(await peer(shared), last);
  }
  tick(3000);
  assert.equal(f.now(), last.expiresAt);
  assert.deepEqual(await peer(shared), empty);
  assert.notEqual((await call(find, {})).matchId, last.matchId);
});

test('R3.20 B06/B07 慢请求不能借后续窗口、偏好或新轮，旧关闭也不覆盖新登记', async (t) => {
  const f = await stage(t, local);
  const { call, peer, register, begin, tick } = f;
  await f.setupPair();
  const old = await begin(presence, windowState({ frequencyHz: 47 }), 'peer');
  const oldToggle = await begin(receiving, off, 'peer');
  const probe = await begin(find, {});
  await register({ online: false });
  await register({ frequencyHz: 51.8 });
  await old(409);
  await oldToggle(409);
  assert.deepEqual(await probe(200), empty);
  assert.equal((await peer(profile)).portrait.frequencyHz, 51.8);
  assert.deepEqual(await peer(receiving), on);
  const lateClose = await begin(presence, windowState({ online: false }), 'peer');
  await register();
  await lateClose(409);
  const lateFind = await begin(find, {});
  const first = await call(find, {});
  const lateConfirm = await begin(confirm, idOnly(first));
  await call(current, discard(first.matchId));
  assert.deepEqual(await lateFind(200), empty);
  const replacement = await call(find, {});
  await lateConfirm(410);
  assert.deepEqual(await peer(shared), empty);
  const renewed = await begin(presence, windowState(), 'peer');
  tick(12000);
  await renewed(409);
  await call(confirm, idOnly(replacement), status(410));
  assert.deepEqual(await call(find, {}), empty);
  await register();
  const oldProfileProbe = await begin(find, {});
  await peer(profile, { preference: 'any' });
  assert.deepEqual(await oldProfileProbe(200), empty);
});

test('R3.20 B02/B03/B07 眼前命中独占本轮，迟到附近结果不得打断，必须保留后才可操作', async (t) => {
  const f = await stage(t, { ...local, snapshotOnMatch: true });
  const { call, peer, begin, tick } = f;
  await f.setupPair();
  const delayed = await begin(find, {});
  const image = await call(photo, jpeg, {
    headers: { 'X-Jingyu-Place': encodeURIComponent('不应保留') },
  });
  assert.equal(image.route, 'personal');
  assert.equal(image.follow, false);
  assert.equal(image.canContact, false);
  assert.deepEqual(await delayed(200), empty);
  assert.deepEqual(await call(find, {}), empty);
  assert.deepEqual(await peer(shared), empty);
  const { matchId } = image;
  await call(confirm, { matchId }, status(410));
  await call(current, action(matchId, 'save'), status(410));
  assert.deepEqual(await call(current), { current: null });
  await call('/api/track/end', keep(matchId, true));
  assert.equal((await call(current)).current.place, null);
  await call(chat, invite(matchId), status(403));
  await call(compose, prepare(matchId), status(403));
  await call('/api/track/end', keep(matchId, false));
  assert.deepEqual(await call(current), { current: null });
  assert.deepEqual(await call(memories), { items: [] });
  assert.equal((await peer(chat)).status, 'idle');
  const second = await call(photo, jpeg);
  tick(10000);
  await call('/api/track/end', keep(second.matchId, true), status(410));
  assert.equal((await call(find, {})).route, 'nearby');
});

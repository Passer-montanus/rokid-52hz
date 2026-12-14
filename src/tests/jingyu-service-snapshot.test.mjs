import assert from 'node:assert/strict';
import test from 'node:test';
import * as profiles from '../server/whale-personal.mjs';
import {
  fixture,
  frame,
  jpeg,
  png,
  token,
  photo,
  profile,
  current,
  memories,
  location,
  position,
  chat,
  receiving,
  history,
  ingest,
} from './jingyu-service-personal-fixture.mjs';

const follow = {
  headers: { 'X-Jingyu-Follow': '1', 'X-Jingyu-Place': encodeURIComponent('鲸湾区') },
};
const track = (id) => ({ headers: { 'X-Jingyu-Match': id, 'X-Jingyu-Seq': '1' } });
const save = (matchId) => ({ matchId, action: 'save' });
const status = (status) => ({ status });
const days = Array.from({ length: 7 }, (_, i) => ({
  date: '2024-03-0' + (i + 1),
  restingBpm: 64,
  sleepHours: 7,
  steps: 8100,
}));

async function prepare(call, replay) {
  if (!replay) await call(ingest, history);
  const person = await call(profile, { threshold: 60 });
  assert.equal(person.source, replay ? 'public-replay' : 'personal');
  assert.equal(person.settings.preference, null);
  assert.equal((await call(profile, { preference: 'any' })).settings.onboarded, true);
}

for (const replay of [false, true]) {
  const mode = replay ? '公开回放' : '本人档';
  test(
    'R2.3 ' + mode + '真入口空帧可重试，命中按单拍立即授权，90 秒内可主动记录且不续时',
    async (t) => {
      const { call, model, tick, now } = await fixture(t, {
        real: true,
        bound: false,
        snapshotOnMatch: true,
        publicReplay: replay ? { sender: days } : undefined,
      });
      await prepare(call, replay);
      model.frame = () => ({ ...frame(), faces: [], boxes: [], poses: [] });
      assert.deepEqual(await call(photo, png, follow), { state: 'empty' });
      assert.deepEqual(await call(current), { current: null });
      model.frame = frame;
      const single = await call(photo, jpeg);
      const hit = await call(photo, jpeg, follow);
      assert.equal(hit.state, 'found');
      assert.equal(hit.route, 'personal');
      assert.equal(hit.canContact, false);
      assert.equal(Object.hasOwn(hit, 'follow'), false);
      assert.deepEqual(hit, { ...single, matchId: hit.matchId });
      const { matchId, score, appliedThreshold } = hit;
      const at = now();
      assert.equal(hit.expiresAt, at + 90_000);
      const detail = {
        matchId,
        route: 'personal',
        at,
        place: '约·鲸湾区',
        score,
        appliedThreshold,
        hasSnapshot: true,
        saved: false,
      };
      assert.deepEqual((await call(current)).current, detail);
      await call(location, { position: position(now()), place: '后来地名' });
      await call(profile, { threshold: 99 });
      tick(5_000);
      assert.deepEqual((await call(current)).current, detail);
      assert.deepEqual(await call(memories), { items: [] });
      tick(84_999);
      assert.deepEqual(await call(current, save(matchId)), { ok: true, saved: true });
      tick(1);
      assert.deepEqual(await call(current), { current: null });
      await call(current, save(matchId), status(410));
      assert.deepEqual(await call(memories, { id: matchId, action: 'snapshot' }), {
        type: 'image/jpeg',
        bytes: jpeg,
      });
      assert.equal((await call(memories)).items[0].place, detail.place);
    },
  );

  test('R2.3 ' + mode + '不自动问答或标注，停留后本人可主动发问，换轮和退出撤销', async (t) => {
    const sessions = [];
    const { call, feedback, tick } = await fixture(t, {
      bound: false,
      snapshotOnMatch: true,
      profileFactory: replay
        ? ({ now }) => profiles.createPublicReplayProfile({ now, days })
        : undefined,
      voiceEnv: {
        AGORA_APP_ID: token(),
        AGORA_APP_CERTIFICATE: token(),
        AGORA_WHIP_BASE_URL: 'https://offline.invalid/',
      },
      voiceAdapters: {
        agentFactory:
          ({ moment }) =>
          ({ grant }) => ({
            async start() {
              sessions.push({ moment, grant });
            },
            async stop() {},
          }),
        captions: {
          subscribe(_connection, callbacks) {
            callbacks.onState('connected');
            return { ready: Promise.resolve(), async close() {} };
          },
          async close() {},
        },
      },
    });
    await prepare(call, replay);
    const first = await call(photo, jpeg, follow);
    tick(5_000);
    assert.deepEqual(sessions, []);
    assert.deepEqual(feedback, []);
    assert.deepEqual(await call(memories), { items: [] });
    const ask = (matchId, status = 201) =>
      call(
        '/voice/sessions',
        { captionMode: 'relay' },
        {
          status,
          headers: { 'X-Jingyu-Moment': matchId },
        },
      );
    const { id } = await ask(first.matchId);
    assert.deepEqual(sessions, []);
    await call('/voice/sessions/' + id + '/start', undefined, { method: 'POST' });
    const [{ moment, grant }] = sessions;
    assert.equal(moment.context(grant).matchId, first.matchId);
    assert.deepEqual(await call(memories), { items: [] });
    const next = await call(photo, png, follow);
    assert.equal(moment.context(grant), null);
    assert.equal(moment.snapshot(grant), null);
    await assert.rejects(moment.command(grant, 'save'), { status: 410, code: 'match_expired' });
    await ask(first.matchId, 410);
    await call(current, { matchId: next.matchId, action: 'like' });
    assert.equal(feedback.length, 1);
    await call(current, { matchId: next.matchId, action: 'discard' });
    assert.deepEqual(await call(current), { current: null });
    await call(current, save(next.matchId), status(410));
    await ask(next.matchId, 410);
    assert.deepEqual(await call(memories), { items: [] });
  });
}

test('R2.3 仍鉴权并拒绝非法跟随头，不接受追踪流或停止命令，个人轮不能联络，附近仍需同意', async (t) => {
  const f = await fixture(t, { snapshotOnMatch: true });
  const { call, peer, buffers } = f;
  await f.setup();
  await peer(receiving, { enabled: true });
  const { matchId } = await call(photo, jpeg, follow);
  for (const bad of ['0', 'true', '1, 1', '2', '']) {
    assert.deepEqual(await call(photo, png, { headers: { 'X-Jingyu-Follow': bad }, status: 400 }), {
      error: 'invalid_follow',
    });
  }
  await peer(photo, png, { ...follow, status: 401 });
  await call('/api/track', png, { ...track(matchId), status: 410 });
  await call('/api/track/end', { matchId, keep: true }, status(410));
  assert.equal(buffers.length, 1);
  assert.equal((await call(current)).current.matchId, matchId);
  await call(chat, { matchId, action: 'invite', kind: 'voice' }, status(403));
  await call(chat + '/compose', { matchId, action: 'suggest' }, status(403));
  const nearby = await f.pair();
  assert.equal(nearby.route, 'nearby');
  assert.equal(nearby.canContact, true);
  assert.equal((await call(current)).current.hasSnapshot, false);
  const pending = await call(chat, { matchId: nearby.matchId, action: 'invite', kind: 'voice' });
  assert.equal(pending.status, 'pending');
  await call(chat + '/media', { id: pending.id }, status(403));
});

test('R2.3 省略、false 或真值字符串与数字均保留原跟随，失跟立即撤销', async (t) => {
  for (const snapshotOnMatch of [undefined, false, 'true', '1', 1]) {
    const f = await fixture(t, { real: true, bound: false, snapshotOnMatch });
    await f.setup();
    const hit = await f.call(photo, jpeg, follow);
    assert.equal(hit.follow, true);
    assert.deepEqual(await f.call(current), { current: null });
    await f.call(current, save(hit.matchId), status(410));
    f.model.frame = () => ({ ...frame(), boxes: [] });
    const lost = await f.call('/api/track', png, track(hit.matchId));
    assert.equal(lost.state, 'lost');
    await f.call('/api/track/end', { matchId: hit.matchId, keep: true }, status(410));
    await f.call(current, save(hit.matchId), status(410));
    await f.close();
  }
});

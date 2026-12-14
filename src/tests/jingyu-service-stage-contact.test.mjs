import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createAgoraTransport } from '../server/encounter-agora.mjs';
import {
  chat,
  current,
  find,
  memories,
  profile,
  receiving,
  token,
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
  shared,
  stage,
  status,
  voice,
} from './jingyu-service-stage-fixture.mjs';

const local = { ...entry, stageLocal: true, detector: null };
const play = chat + '/play',
  clip = chat + '/clip';
const accept = (id) => ({ action: 'accept', id });
const end = (id) => ({ action: 'end', id });
const reply = (id) => ({
  action: 'send',
  text: '你好，很高兴认识你！',
  clientId: randomUUID(),
  id,
});
const deliver = (matchId, draftId) => ({
  action: 'deliver',
  matchId,
  draftId,
  clientId: randomUUID(),
  gesture: 'pat',
});
const clipHeaders = (draftId) => ({ 'Content-Type': 'audio/wav', 'X-Jingyu-Draft': draftId });
const localGrant = { mode: 'local' };
const mediaDenied = { error: 'voice_not_allowed' };
const silentWav = () => {
  const bytes = Buffer.alloc(44 + 640);
  bytes.write('RIFF');
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(16000, 24);
  bytes.writeUInt32LE(32000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(640, 40);
  return bytes;
};

test('R3.20 B03/B09/B10 关闭接收同频仍在，新旧写信、附声、发送、邀聊和听写均被拒绝', async (t) => {
  const f = await stage(t, local);
  const { call, peer, begin } = f;
  const match = await f.pair();
  const { matchId } = match;
  const { draftId } = await call(compose, prepare(matchId));
  const send = deliver(matchId, draftId);
  const slowDraft = await begin(compose, prepare(matchId));
  const slowSend = await begin(chat, send);
  const slowInvite = await begin(chat, invite(matchId));
  await peer(receiving, off);
  const disabled = { ...match, canContact: false };
  for (const request of [call, peer]) assert.deepEqual(await request(shared), disabled);
  await call(compose, prepare(matchId), status(403));
  await call(compose, { action: 'suggest', matchId }, status(403));
  await call(clip, silentWav(), { status: 410, headers: clipHeaders(draftId) });
  await call(chat, send, status(403));
  await call(chat, invite(matchId), status(403));
  await call('/dictate/text' + voice, {}, status(403));
  const beforeEnable = await begin(chat, invite(matchId));
  await peer(receiving, on);
  await slowDraft(409);
  await slowSend(403);
  await slowInvite(503);
  await beforeEnable(410);
  await call(chat, send, status(410));
  assert.deepEqual(await peer(shared), match);
  assert.equal((await peer(chat)).status, 'idle');
  const pending = await call(chat, invite(matchId));
  const late = await begin(chat, accept(pending.id), 'peer');
  await peer(receiving, off);
  assert.equal((await peer(chat)).status, 'ended');
  assert.deepEqual(await peer(shared), disabled);
  await peer(receiving, on);
  await late(410);
  await peer(chat, accept(pending.id), status(410));
  await call(media, { id: pending.id }, status(403));
  assert.deepEqual(await call(shared), match);
  assert.deepEqual(await call(memories), { items: [] });
});

test('R3.20 B10 本机两端独立操作，收下前只含语气，收下后主动播放、回复、撤销和重试', async (t) => {
  const f = await stage(t, local);
  const { call, peer, begin } = f;
  const { matchId } = await f.pair();
  await call(chat, invite(matchId, 'text'), status(400));
  const suggestions = await call(compose, { action: 'suggest', matchId });
  assert.equal(suggestions.source, 'local');
  assert.equal(suggestions.questions.length, 3);
  const text = suggestions.questions[0];
  const draft = await call(compose, prepare(matchId, text));
  assert.equal(draft.source, 'local');
  const wav = silentWav();
  const headers = clipHeaders(draft.draftId);
  await peer(clip, wav, { headers, status: 403 });
  assert.deepEqual(await call(clip, wav, { headers }), { ok: true });
  assert.equal((await peer(chat)).status, 'idle');
  const send = { ...deliver(matchId, draft.draftId), hasVoice: true };
  await peer(chat, send, status(403));
  const first = await call(chat, send);
  const { id } = first;
  assert.equal(first.status, 'unread');
  assert.equal(first.mode, 'local');
  assert.deepEqual(first.preview, { rating: draft.rating });
  assert.deepEqual(first.messages, []);
  assert.deepEqual(await call(chat, send), first);
  await call(chat, { ...send, gesture: 'stroke' }, status(409));
  assert.deepEqual(await peer(chat), first);
  const raw = JSON.stringify(first);
  for (const value of [
    text,
    'hasVoice',
    'gesture',
    'clientId',
    'draftId',
    'matchId',
    'frequencyHz',
    'heartRateBpm',
  ])
    assert.equal(raw.includes(value), false, value);
  const audio = { id, clientId: send.clientId };
  await peer(play, audio, status(403));
  await call(chat, accept(id), status(403));
  await peer(chat, reply(id), status(403));
  const earlyReply = await begin(chat, reply(id), 'peer');
  const released = await peer(chat, accept(id));
  await earlyReply(403);
  assert.equal(released.status, 'accepted');
  assert.equal('preview' in released, false);
  assert.deepEqual(released.messages, [
    {
      clientId: send.clientId,
      from: 'sender',
      text,
      gesture: send.gesture,
      hasVoice: true,
    },
  ]);
  assert.deepEqual(await peer(chat, accept(id)), released);
  assert.deepEqual(await call(chat, send), released);
  await call(play, audio, status(403));
  await peer(play, { ...audio, clientId: 'different' }, status(403));
  assert.deepEqual(await peer(play, audio), { type: 'audio/wav', bytes: wav });
  await peer(media, { id }, status(403));
  const answer = reply(id);
  const answered = await peer(chat, answer);
  assert.equal(answered.messages.length, 2);
  assert.deepEqual(await peer(chat, answer), answered);
  assert.deepEqual(await call(chat), answered);
  await peer(chat, { ...answer, text: '改动' }, status(409));
  const closed = await peer(chat, end(id));
  assert.equal(closed.status, 'ended');
  assert.deepEqual(closed.messages, []);
  await peer(play, audio, status(403));
  await call(chat, send, status(403));
  await peer(chat, answer, status(410));
  await call(chat, end(id), status(410));
  assert.deepEqual(await call(shared), empty);
  assert.deepEqual(await call(memories), { items: [] });
});

test('R3.22 B10 原话直接成稿，不限范例或关键词，收下后原文可回复', async (t) => {
  const f = await stage(t, local);
  const { call, peer } = f;
  const { matchId } = await f.pair();
  const text = '嗨，你手里那本书好看吗？展位 A2026，方便加个微信吗？';
  for (const bad of ['', '  ', 'a'.repeat(201), 'a\u0000b'])
    await call(compose, prepare(matchId, bad), status(400));
  const short = await call(compose, prepare(matchId, '你手里那本书好看吗？'));
  assert.equal(short.rating, 'unrated');
  const draft = await call(compose, prepare(matchId, text));
  assert.equal(draft.source, 'local');
  assert.equal(draft.rating, 'unrated');
  const { id } = await call(chat, deliver(matchId, draft.draftId));
  assert.deepEqual((await peer(chat)).messages, []);
  assert.equal((await peer(chat, accept(id))).messages[0].text, text);
  const message = '我很喜欢，要一起看看吗？';
  await peer(chat, { ...reply(id), text: message });
  assert.equal((await call(chat)).messages[1].text, message);
});

test('R3.20 B10/B12 拒收、撤销、超时、关窗与停止收信均不释放正文或未使用许可', async (t) => {
  for (const reason of ['decline', 'cancel', 'timeout', 'window', 'disabled']) {
    const f = await stage(t, local);
    const { call, peer, tick, register } = f;
    const match = await f.pair();
    const { matchId } = match;
    const draft = await call(compose, prepare(matchId));
    const sent = await call(chat, deliver(matchId, draft.draftId));
    const { id } = sent;
    if (reason === 'decline') await peer(chat, { action: reason, id });
    if (reason === 'cancel') await call(chat, { action: reason, id });
    if (reason === 'window') await register({ online: false });
    if (reason === 'disabled') await peer(receiving, off);
    if (reason === 'timeout') {
      for (let i = 0; i < 10; i++) {
        tick(9000);
        await register();
      }
    }
    const terminal = await peer(chat);
    assert.deepEqual(terminal.messages, []);
    assert.equal('preview' in terminal, false);
    assert.equal(['declined', 'cancelled', 'expired', 'ended'].includes(terminal.status), true);
    await peer(chat, accept(id), status(410));
    await peer(play, { id, clientId: 'unread' }, status(403));
    const result = await call(shared);
    assert.deepEqual(result, reason === 'disabled' ? { ...match, canContact: false } : empty);
    await f.close();
  }
});

test('R3.20 B11 本机同意不会开麦，双方各主动申请一次，抢先、重复、旧轮和结束后不能加入', async (t) => {
  const f = await stage(t, local);
  const { call, peer, begin } = f;
  const { matchId } = await f.pair();
  const pending = await call(chat, invite(matchId));
  const { id } = pending;
  assert.equal(pending.status, 'pending');
  assert.equal(pending.kind, 'voice');
  assert.deepEqual(await peer(chat), pending);
  await call(chat, invite(matchId), status(409));
  await call(chat, accept(id), status(403));
  for (const fn of [call, peer])
    assert.deepEqual(await fn(media, { id }, status(403)), mediaDenied);
  const lateJoin = await begin(media, { id });
  const accepted = await peer(chat, accept(id));
  assert.equal(accepted.status, 'accepted');
  await peer(chat, accept(id), status(409));
  assert.deepEqual(await lateJoin(403), mediaDenied);
  const evidence = async () => (await call(profile + '/status')).fields;
  const before = await evidence();
  assert.equal(before.senderMedia.value, 'unknown');
  assert.equal(before.peerMedia.value, 'unknown');
  assert.deepEqual(await call(media, { id }), localGrant);
  const senderOnly = await evidence();
  assert.equal(senderOnly.senderMedia.value, 'simulated');
  assert.equal(senderOnly.peerMedia.value, 'unknown');
  assert.deepEqual(await peer(media, { id }), localGrant);
  for (const fn of [call, peer]) {
    assert.deepEqual(await fn(media, { id }, status(409)), { error: 'media_already_issued' });
    assert.deepEqual(await fn(media, { id: matchId }, status(403)), mediaDenied);
  }
  assert.doesNotMatch(JSON.stringify(await peer(chat)), /token|channel|connection|uid/);
  assert.equal((await call(chat, end(id))).status, 'ended');
  assert.equal((await evidence()).senderMedia.value, 'unknown');
  for (const fn of [call, peer]) {
    await fn(media, { id }, status(403));
    assert.deepEqual(await fn(shared), empty);
  }
  const next = await call(find, {});
  const reset = await peer(chat);
  assert.equal(reset.status, 'idle');
  assert.ok(!('id' in reset) && !('from' in reset));
  const confirmed = await call(confirm, { matchId: next.matchId });
  assert.notEqual(confirmed.matchId, matchId);
  await call(chat, invite(matchId), status(410));
  const second = await call(chat, invite(next.matchId));
  await peer(chat, accept(id), status(409));
  await peer(chat, { action: 'decline', id: second.id });
  assert.equal((await call(chat)).status, 'declined');
  await call(current, action(next.matchId, 'discard'), status(410));
  await peer(media, { id: second.id }, status(403));
});

test('R3.22 双端在场跨多轮时限，草稿、未读、回信持续有效，关窗即时撤回', async (t) => {
  const f = await stage(t, local);
  const { call, peer, tick, register } = f;
  const { matchId } = await f.pair();
  const text = '书展 A2026，下午 3 点见！';
  const { draftId } = await call(compose, prepare(matchId, text));
  async function keepAlive(expected) {
    for (let n = 0; n < 22; n++) {
      tick(5000);
      await register();
      assert.equal((await call(shared)).matchId, matchId);
      assert.equal((await peer(shared)).matchId, matchId);
      assert.equal((await call(chat)).status, expected);
      assert.equal((await peer(chat)).status, expected);
    }
  }
  await keepAlive('idle');
  const { id } = await call(chat, deliver(matchId, draftId));
  await keepAlive('unread');
  assert.equal((await peer(chat, accept(id))).messages[0].text, text);
  await keepAlive('accepted');
  await peer(chat, reply(id));
  assert.equal((await call(chat)).messages.length, 2);
  await register({ online: false });
  assert.deepEqual(await call(shared), empty);
  assert.deepEqual((await call(chat)).messages, []);
});

test('R3.20 B11/B12 过期来电、单端沉默、退出、关窗与停止收信撤销媒体及旧互动', async (t) => {
  for (const reason of ['timeout', 'silent', 'discard', 'window', 'disabled']) {
    const f = await stage(t, local);
    const { call, peer, register, tick } = f;
    const { matchId } = await f.pair();
    const { id } = await call(chat, invite(matchId));
    if (reason === 'timeout') {
      for (let i = 0; i < 3; i++) {
        tick(10000);
        await register();
      }
      await peer(chat, accept(id), status(410));
    } else {
      await peer(chat, accept(id));
      await call(media, { id });
      if (reason === 'discard') await call(current, action(matchId, 'discard'));
      if (reason === 'window') await register({ online: false });
      if (reason === 'disabled') await peer(receiving, off);
      if (reason === 'silent') {
        tick(8000);
        await register();
        await call(chat);
        tick(7000);
      }
    }
    const after = await call(chat);
    assert.ok(['ended', 'expired'].includes(after.status));
    assert.deepEqual(after.messages, []);
    await peer(media, { id }, status(403));
    await peer(chat, accept(id), status(410));
    if (reason === 'disabled') {
      assert.equal((await call(shared)).canContact, false);
      await peer(receiving, on);
      await peer(media, { id }, status(403));
    } else assert.deepEqual(await peer(shared), empty);
    await f.close();
  }
});

// Exercise the actual transport encoder, grant signer and revocation logic.
// Substitute the browser pair at its boundary. No SDK login or external fetch.
async function bridge(t, { hold, textModel } = {}) {
  let f;
  const packets = [];
  const endpoints = [];
  const paused = Promise.withResolvers();
  const control = { hold, closed: 0 };
  const transport = createAgoraTransport({
    env: {
      AGORA_APP_ID: token(),
      AGORA_APP_CERTIFICATE: token(),
      AGORA_WHIP_BASE_URL: 'https://offline.invalid/',
    },
    now: () => f.now(),
    async openPair(params) {
      endpoints.push(params);
      return {
        async publish(role, wire) {
          const { frame } = JSON.parse(wire);
          packets.push(frame);
          const receive = () => params.receive(role === 'sender' ? 'peer' : 'sender', wire);
          if (frame.action === control.hold) paused.resolve(receive);
          else receive();
        },
        async close() {
          control.closed++;
        },
      };
    },
  });
  f = await stage(t, {
    transport,
    voiceAdapters: {
      textModel: textModel ?? (async () => ({ safe: true, rating: 'friendly' })),
    },
  });
  return { ...f, packets, endpoints, control, paused: paused.promise };
}

test(
  'R3.20 B03/B10 替身中投递和收下必须等对端精确回执，停止收信后迟到回执不释放内容',
  { timeout: 5000 },
  async (t) => {
    for (const hold of ['deliver', 'accept', 'send']) {
      const f = await bridge(t, { hold });
      const { call, peer, packets } = f;
      const match = await f.pair();
      const { matchId } = match;
      const draft = await call(compose, prepare(matchId));
      const letter = deliver(matchId, draft.draftId);
      let pending;
      if (hold === 'deliver') {
        pending = call(chat, letter, status(503));
      } else {
        const { id } = await call(chat, letter);
        pending = peer(chat, accept(id), status(409));
      }
      const lateAck = await f.paused;
      const before = await peer(chat);
      assert.equal(before.status, hold === 'deliver' ? 'idle' : 'unread');
      assert.deepEqual(before.messages, []);
      assert.doesNotMatch(
        JSON.stringify(packets[0]),
        /手里|你好|gesture|hasVoice|附近|frequencyHz|clientId|text":"/,
      );
      if (hold !== 'send') assert.ok(packets.every((packet) => packet.action !== 'send'));
      await peer(receiving, off);
      await peer(receiving, on);
      lateAck();
      await pending;
      assert.deepEqual(await peer(shared), match);
      assert.deepEqual((await peer(chat)).messages, []);
      assert.equal(packets.filter((m) => m.action === 'deliver').length, 1);
      await call(chat, letter, status(410));
      await f.close();
      assert.equal(f.control.closed, 1);
    }
  },
);

test(
  'R3.20 B10/B11 重新开启接收后，上一份迟到的语聊请求不能打断新建议请求',
  { timeout: 5000 },
  async (t) => {
    const started = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const f = await bridge(t, {
      textModel: async ({ signal }) => {
        started.resolve(signal);
        return answer.promise;
      },
    });
    const { matchId } = await f.pair();
    const late = await f.begin(chat, invite(matchId));
    await f.peer(receiving, off);
    await f.peer(receiving, on);
    const draft = f.call(compose, { action: 'suggest', matchId });
    const signal = await started.promise;
    await late(503);
    answer.resolve({ safe: true, questions: ['今天好吗？', '你喜欢读书吗？', '你喜欢看海吗？'] });
    assert.equal((await draft).questions.length, 3);
    assert.equal(signal.aborted, false);
    assert.equal(f.packets.length, 0);
    assert.equal((await f.peer(chat)).status, 'idle');
  },
);

test(
  'R3.20 B10 慢建议和在途邀请可撤回，恢复接收后不得补发或恢复草稿',
  { timeout: 5000 },
  async (t) => {
    const started = Promise.withResolvers();
    const answer = Promise.withResolvers();
    const f = await bridge(t, {
      hold: 'invite',
      textModel: async ({ signal }) => {
        started.resolve(signal);
        return answer.promise;
      },
    });
    const { call, peer, packets } = f;
    const match = await f.pair();
    const draft = call(compose, { action: 'suggest', matchId: match.matchId }, status(409));
    const signal = await started.promise;
    await peer(receiving, off);
    assert.ok(signal.aborted);
    await peer(receiving, on);
    answer.resolve({ safe: true, questions: ['今天好吗？', '你喜欢读书吗？', '你喜欢看海吗？'] });
    await draft;
    assert.equal(packets.length, 0);
    const pending = call(chat, invite(match.matchId), status(503));
    const lateAck = await f.paused;
    assert.equal((await peer(chat)).status, 'idle');
    await peer(receiving, off);
    await peer(receiving, on);
    lateAck();
    await pending;
    assert.equal((await peer(chat)).status, 'idle');
    assert.deepEqual(await call(shared), match);
    assert.equal(packets.length, 1);
  },
);

test(
  'R3.20 B11/B12 离线 RTM 双桥收到同意再分别签发同房不同身份，断开立即清场',
  { timeout: 5000 },
  async (t) => {
    const f = await bridge(t, { hold: 'accept' });
    const { call, peer, packets, endpoints } = f;
    const { matchId } = await f.pair();
    assert.equal(endpoints.length, 0);
    const { id } = await call(chat, invite(matchId));
    const accepted = peer(chat, accept(id));
    const ack = await f.paused;
    assert.equal((await call(chat)).status, 'pending');
    await call(media, { id }, status(403));
    ack();
    assert.equal((await accepted).status, 'accepted');
    assert.deepEqual(
      packets.map((p) => p.action),
      ['invite', 'accept'],
    );
    const receiver = await peer(media, { id });
    const sender = await call(media, { id });
    assert.equal(sender.mode, 'agora');
    assert.equal(receiver.mode, 'agora');
    assert.equal(sender.connection.channel, receiver.channel);
    assert.notEqual(sender.connection.uid, receiver.uid);
    assert.notEqual(sender.connection.token, receiver.token);
    assert.equal('connection' in receiver || 'appId' in sender, false);
    await peer(media, { id }, status(409));
    await call(media, { id }, status(409));
    const snapshot = await call(chat);
    assert.doesNotMatch(JSON.stringify(snapshot), /token|channel|connection|appId|uid/);
    endpoints[0].disconnected();
    assert.deepEqual(await peer(shared), empty);
    assert.equal((await call(chat)).status, 'ended');
    await call(media, { id }, status(403));
    assert.deepEqual(await call(find, {}), empty);
    await f.register();
    const next = await call(find, {});
    assert.notEqual(next.matchId, matchId);
    await call(confirm, { matchId: next.matchId });
    endpoints[0].disconnected();
    assert.equal((await peer(shared)).matchId, next.matchId);
    await f.close();
    assert.equal(f.control.closed, 1);
  },
);

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import {
  chat,
  current,
  frame,
  jpeg,
  memories,
  photo,
  profile,
  receiving,
  sandbox,
  token,
} from './jingyu-service-personal-fixture.mjs';
import {
  action,
  entry,
  shared,
  stage,
  status,
  voice,
  empty,
  on,
  off,
} from './jingyu-service-stage-fixture.mjs';

const model = '/voice/model';
const stopFollow = '/api/track/end';
const relay = { captionMode: 'relay' };
const headers = (matchId) => ({ 'X-Jingyu-Moment': matchId });
const save = (matchId) => action(matchId, 'save');
const discard = (matchId) => action(matchId, 'discard');
const getPic = (id) => ({ id, action: 'snapshot' });
const ok = { ok: true, saved: true };
const reserve = (f, matchId, status = 201) =>
  f.call(voice, relay, { status, headers: headers(matchId) });
const run = (f, id, method, status = 200) =>
  f.call(voice + '/' + id + '/' + method, undefined, { method: 'POST', status });
async function personal(f) {
  const { matchId, route, follow } = await f.call(photo, jpeg, {
    headers: { 'X-Jingyu-Follow': '1' },
  });
  assert.equal(route, 'personal');
  assert.equal(follow, false);
  await f.call(stopFollow, { matchId, keep: true });
  return matchId;
}

test('R3.20 B04/B08 已存个人记录才允许反馈，重开可复核，不学习、不跨端，删除后不复活', async (t) => {
  const opts = { ...entry, root: sandbox(t) };
  const f = await stage(t, opts);
  const { call, peer } = f;
  await f.setupPair();
  const file = join(f.file + '.stage-wearable', 'sender.json');
  const before = readFileSync(file);
  const scan = await call(photo, jpeg);
  const id = scan.matchId;
  const like = action(id, 'like');
  await call(current, like, status(410));
  await call(stopFollow, { matchId: id, keep: true });
  await call(current, like, status(409));
  assert.deepEqual(await call(memories), { items: [] });
  assert.deepEqual(await call(current, save(id)), ok);
  assert.deepEqual(await call(current, save(id)), ok);
  assert.equal('feedback' in (await call(memories)).items[0], false);
  const root = join(f.file + '.stage-wearable', 'memories');
  chmodSync(root, 0o755);
  try {
    assert.deepEqual(await call(current, like, status(503)), { error: 'memory_unavailable' });
  } finally {
    chmodSync(root, 0o700);
  }
  assert.equal('feedback' in (await call(memories)).items[0], false);
  assert.deepEqual(await call(current, like), ok);
  assert.deepEqual(await call(current, like), ok);
  assert.equal((await call(memories)).items[0].feedback, 'like');
  await peer(current, like, status(403));
  await peer(memories, undefined, status(403));
  await peer(memories, getPic(id), status(403));
  await peer(memories, { id, action: 'dislike' }, status(403));
  assert.deepEqual(await peer(shared), empty);
  assert.equal((await peer(chat)).status, 'idle');
  assert.deepEqual(await call(current, discard(id)), ok);
  const again = await call(photo, jpeg);
  assert.equal(again.score, scan.score);
  await call(stopFollow, { matchId: again.matchId, keep: false });
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(readdirSync(root), [id + '.jym']);
  await f.close();
  const next = await stage(t, opts);
  const record = (await next.call(memories)).items[0];
  assert.equal(record.feedback, 'like');
  assert.equal(record.place, null);
  assert.deepEqual(await next.call(memories, { id, action: 'dislike' }), ok);
  assert.equal((await next.call(memories)).items[0].feedback, 'dislike');
  assert.deepEqual(await next.call(memories, getPic(id)), { type: 'image/jpeg', bytes: jpeg });
  assert.deepEqual(readFileSync(file), before);
  await next.call(memories, { id, action: 'delete' });
  await next.call(memories, { id, action: 'like' }, status(404));
  await next.call(current, save(id), status(410));
  assert.deepEqual(await next.call(memories), { items: [] });
});

test('R3.20 B04/B08 无存储时不能假报保存，附近不绑定快照、特征和心动标记', async (t) => {
  const f = await stage(t, { ...entry, persistent: false });
  await f.call(profile, { preference: 'any' });
  const first = await personal(f);
  await f.call(current, save(first), status(503));
  assert.equal((await f.call(current)).current.saved, false);
  await f.call(current, action(first, 'like'), status(409));
  assert.deepEqual(await f.call(current, discard(first)), { ok: true, saved: false });
  assert.deepEqual(readdirSync(f.root), []);

  const other = await stage(t, entry);
  const { matchId } = await other.pair(false);
  const detail = (await other.call(current)).current;
  assert.equal(detail.hasSnapshot, false);
  assert.equal(detail.place, null);
  assert.deepEqual(await other.call(current, save(matchId)), ok);
  await other.call(memories, getPic(matchId), status(404));
  await other.call(current, action(matchId, 'like'), status(409));
  await other.peer(current, undefined, status(403));
  assert.doesNotMatch(
    JSON.stringify(await other.peer(shared)),
    /saved|features|place|snapshot|feedback/i,
  );
});

// Inject room, model, mic PCM and ASR events in process. Never open a device,
// launch a caption browser, or connect to a voice service.
function speech() {
  const seen = {
    agents: [],
    stopped: [],
    models: [],
    rooms: [],
    replies: [],
    turns: [],
    feeds: [],
    inputs: [],
    playback: [],
  };
  const voiceEnv = Object.freeze({
    AGORA_APP_ID: token(),
    AGORA_APP_CERTIFICATE: token(),
    AGORA_WHIP_BASE_URL: 'https://offline.invalid/',
    GEMINI_API_KEY: token(),
    JINGYU_ASSISTANT: 'gemini-live',
    JINGYU_DEMO_PEER: 'ai',
  });
  const voiceAdapters = {
    agentFactory: ({ dictation, modelEnv }) => {
      assert.equal(modelEnv.JINGYU_PUBLIC_REPLAY, '1');
      assert.equal(modelEnv.JINGYU_STAGE_WEARABLE, '1');
      assert.equal(modelEnv.JINGYU_DEMO_PEER, undefined);
      return ({ grant }) => ({
        async start() {
          seen.agents.push({ dictation, grant });
        },
        async stop() {
          seen.stopped.push('agent');
        },
      });
    },
    captions: {
      subscribe(_, callbacks) {
        seen.feeds.push(callbacks);
        callbacks.onState('connected');
        return {
          ready: Promise.resolve(),
          async close() {
            seen.stopped.push('captions');
          },
        };
      },
      async close() {},
    },
    live: {
      async connectRoom(room) {
        seen.rooms.push(room);
        return {
          async play(data) {
            seen.playback.push(data);
          },
          async jpeg(encoded, mimeType) {
            assert.equal(mimeType, 'image/jpeg');
            assert.deepEqual(Buffer.from(encoded, 'base64'), jpeg);
            return encoded;
          },
          async close() {
            seen.stopped.push('room');
          },
        };
      },
      async connectModel(options) {
        seen.models.push(options);
        queueMicrotask(() => options.callbacks.onmessage({ setupComplete: {} }));
        return {
          sendClientContent(data) {
            seen.turns.push(data);
          },
          sendToolResponse(data) {
            seen.replies.push(...data.functionResponses);
          },
          sendRealtimeInput(data) {
            seen.inputs.push(data);
          },
          close() {
            seen.stopped.push('model');
          },
        };
      },
    },
  };
  return { seen, options: { voiceAdapters, voiceEnv } };
}

test('R3.22 直接询问首帧文字，不发送整图，读完清除副本', async (t) => {
  const { options, seen } = speech();
  const copies = [];
  const f = await stage(t, {
    ...options,
    detector: {
      analyze: async () => frame(),
      async readText(bytes, signal) {
        assert.equal(signal.aborted, false);
        assert.deepEqual(bytes, jpeg);
        copies.push(bytes);
        return '春日书展 A2026 52 Hz';
      },
    },
  });
  await f.setupPair();
  const id = await personal(f);
  const session = await reserve(f, id);
  await run(f, session.id, 'start');
  const live = seen.models[0];
  assert.match(JSON.stringify(live.config), /read_visible_text/);
  const ask = (id, args) =>
    live.callbacks.onmessage({
      toolCall: { functionCalls: [{ id, name: 'read_visible_text', args }] },
    });
  live.callbacks.onmessage({
    serverContent: { inputTranscription: { text: '牌子上写的什么？' }, turnComplete: true },
  });
  ask('ocr', {});
  await flush();
  assert.deepEqual(seen.replies[0].response, { ok: true, text: '春日书展 A2026 52 Hz' });
  assert.deepEqual(copies[0], Buffer.alloc(jpeg.length));
  ask('ocr2', { path: 'other' });
  await flush();
  assert.equal(seen.replies[1].response.ok, false);
  assert.equal(copies.length, 1);
  assert.equal(seen.turns.length, 0);
  await run(f, session.id, 'stop');
  ask('expired', {});
  await flush();
  assert.equal(copies.length, 1);
});

test('R3.20 B07/B08 单拍保留、发起问答、授权看图分开，退出后旧会话不再取图', async (t) => {
  const { options, seen } = speech();
  const f = await stage(t, options);
  await f.setupPair();
  const still = { headers: { 'X-Jingyu-Follow': 'still' } };
  const { matchId, stillUntil } = await f.call(photo, jpeg, still);
  await reserve(f, matchId, 403);
  await reserve(f, 'none', 403);
  f.tick(9000);
  await f.call(stopFollow, { matchId, keep: true });
  f.tick(2000);
  assert.ok(f.now() > stillUntil);
  assert.equal(seen.rooms.length + seen.models.length, 0);
  assert.deepEqual(await f.call(memories), { items: [] });
  await f.peer(voice, relay, { status: 401, headers: headers(matchId) });
  const session = await reserve(f, matchId);
  assert.equal(seen.rooms.length, 0);
  await run(f, session.id, 'start');
  assert.equal(seen.turns.length, 0);
  const requestPhoto = () =>
    seen.models[0].callbacks.onmessage({
      serverContent: { inputTranscription: { text: '看看这张快照' }, turnComplete: true },
    });
  requestPhoto();
  await flush();
  assert.equal(seen.turns.length, 1);
  const image = seen.turns[0].turns[0].parts[0].inlineData;
  assert.deepEqual(Buffer.from(image.data, 'base64'), jpeg);
  assert.deepEqual(await f.call(current, discard(matchId)), { ok: true, saved: false });
  const next = await f.call(photo, jpeg, still);
  requestPhoto();
  await flush();
  assert.equal(seen.turns.length, 1);
  assert.deepEqual(seen.stopped.toSorted(), ['model', 'room']);
  await run(f, session.id, 'renew', 410);
  f.tick(10_000);
  await reserve(f, next.matchId, 410);
  assert.deepEqual(await f.call(memories), { items: [] });
  assert.deepEqual(await f.peer(shared), empty);
});

test('R3.20 B05/B12 昵称听写不能跨越寻找或借用结束后新开的授权', async (t) => {
  const { options, seen } = speech();
  const f = await stage(t, options);
  await f.setupPair();
  await f.call(model, { selected: 'minimax' });
  const path = '/dictate/id' + voice;
  const first = await f.call(path, relay, status(201));
  const endpoint = (method, status = 200) =>
    f.call(path + '/' + first.id + '/' + method, undefined, { method: 'POST', status });
  await endpoint('start');
  assert.equal(seen.agents[0].dictation, true);
  const late = await f.begin(path, relay);
  const matchId = await personal(f);
  await flush();
  assert.deepEqual(seen.stopped.toSorted(), ['agent', 'captions']);
  await endpoint('renew', 410);
  await f.call(current, discard(matchId));
  assert.deepEqual(await late(403), { error: 'GRANT_REQUIRED' });
  await endpoint('captions?after=0', 410);
  const next = await f.call(path, relay, status(201));
  assert.notEqual(first.id, next.id);
  assert.equal(seen.agents.length, 1);
});

test('R3.20 B04/B08/B10 收信撤回即停本轮写信听写，保留本人问答，关窗后两者均失效', async (t) => {
  const { options, seen } = speech();
  const f = await stage(t, options);
  const { matchId } = await f.pair();
  const assistant = await reserve(f, matchId);
  await run(f, assistant.id, 'start');
  await f.call(model, { selected: 'minimax' });
  const path = '/dictate/text' + voice;
  const take = await f.call(path, relay, status(201));
  const control = (name, status = 200) =>
    f.call(path + '/' + take.id + '/' + name, undefined, { method: 'POST', status });
  await control('start');
  assert.equal(seen.agents[0].dictation, true);
  seen.feeds[0].onUpdate([{ id: 'draft', role: 'user', text: '只是一份草稿', status: 'final' }]);
  assert.equal((await control('captions?after=0')).messages[0].text, '只是一份草稿');
  assert.equal((await f.peer(chat)).status, 'idle');
  const late = await f.begin(path, relay);
  await f.peer(receiving, off);
  await flush();
  assert.deepEqual(seen.stopped.toSorted(), ['agent', 'captions']);
  await f.call(path, relay, status(403));
  await control('renew', 410);
  await run(f, assistant.id, 'renew');
  await f.peer(receiving, on);
  await late(403);
  await control('captions?after=0', 410);
  assert.deepEqual((await run(f, assistant.id, 'captions?after=0')).messages, []);
  await f.register({ online: false });
  await flush();
  assert.deepEqual(seen.stopped.toSorted(), ['agent', 'captions', 'model', 'room']);
  await run(f, assistant.id, 'renew', 410);
  await f.call(path, relay, status(403));
  assert.deepEqual(await f.peer(shared), empty);
  assert.doesNotMatch(JSON.stringify([f.logs, await f.peer(chat)]), /只是一份草稿/);
});

test('R3.20 B04/B05 仅列可用模型，修改不建会，预约后切换只影响新会话，重开保留选择', async (t) => {
  const { options, seen } = speech();
  const root = sandbox(t);
  const f = await stage(t, { ...options, root });
  const { call, peer } = f;
  await f.setupPair();
  const id = await personal(f);
  assert.equal((await call('/api/ready')).voice, true);
  assert.deepEqual(await call(model), {
    selected: 'gemini-live',
    available: ['gemini-live', 'minimax'],
  });
  await peer(model, undefined, status(401));
  await peer(model, { selected: 'minimax' }, status(401));
  await peer(voice, relay, status(401));
  const first = await reserve(f, id);
  assert.equal((await call(model, { selected: 'minimax' })).selected, 'minimax');
  assert.equal(seen.agents.length + seen.rooms.length + seen.models.length, 0);
  await run(f, first.id, 'start');
  assert.equal(seen.agents.length, 0);
  assert.equal(seen.models.length, 1);
  assert.equal(seen.rooms[0].uid, first.whip.uid);
  assert.equal(seen.rooms[0].channel, first.whip.channel);
  assert.deepEqual(await run(f, first.id, 'stop'), { stopped: true });
  const second = await reserve(f, id);
  await run(f, second.id, 'start');
  assert.equal(seen.agents[0].dictation, false);
  assert.equal(seen.models.length, 1);
  await run(f, second.id, 'stop');
  assert.deepEqual(seen.stopped.toSorted(), ['agent', 'captions', 'model', 'room']);
  await call(model, { selected: 'gemini-live' });
  await f.close();
  const saved = join(root, 'voice-model.json');
  assert.deepEqual(JSON.parse(readFileSync(saved)), { selected: 'gemini-live' });
  const next = await stage(t, {
    ...options,
    root,
    voiceEnv: { ...options.voiceEnv, JINGYU_ASSISTANT: 'minimax' },
  });
  assert.equal((await next.call(model)).selected, 'gemini-live');
  await next.close();
  const removed = await stage(t, {
    ...options,
    root,
    voiceEnv: { ...options.voiceEnv, GEMINI_API_KEY: '' },
  });
  assert.deepEqual(await removed.call(model), { selected: null, available: ['minimax'] });
  assert.equal((await removed.call('/api/ready')).voice, false);
  await removed.call(model, { selected: 'gemini-live' }, status(409));
  assert.equal(seen.models.length, 1);
});

test('R3.20 B04/B08 独立录入与字幕，本人明确授权才发当轮快照，回执、停播和迟到回调隔离', async (t) => {
  const { options, seen } = speech();
  const f = await stage(t, options);
  const { call, peer } = f;
  await f.setupPair();
  const id = await personal(f);
  assert.equal(seen.rooms.length, 0);
  await reserve(f, 'none', 410);
  await reserve(f, randomUUID(), 410);
  const session = await reserve(f, id);
  await run(f, session.id, 'start');
  const live = seen.models[0];
  const emit = (serverContent) => live.callbacks.onmessage({ serverContent });
  const say = (text) => emit({ inputTranscription: { text }, turnComplete: true });
  const tools = (calls) => live.callbacks.onmessage({ toolCall: { functionCalls: calls } });
  assert.doesNotMatch(
    JSON.stringify(live.config),
    /模拟|公开样本|演示|public-replay|demoPeer|小屿|userId|recording|agent-/i,
  );
  assert.equal(seen.turns.length, 0);
  seen.rooms[0].onInput('AAE=');
  assert.deepEqual(seen.inputs, [{ audio: { data: 'AAE=', mimeType: 'audio/pcm;rate=16000' } }]);
  emit({
    inputTranscription: { text: '我的问题' },
    outputTranscription: { text: '本轮回答' },
    modelTurn: { parts: [{ inlineData: { data: 'AQI=', mimeType: 'audio/pcm;rate=24000' } }] },
    turnComplete: true,
  });
  await flush();
  assert.deepEqual(seen.playback, ['AQI=']);
  const transcript = await run(f, session.id, 'captions?after=0');
  assert.deepEqual(
    transcript.messages.map((line) => [line.role, line.text, line.status]),
    [
      ['user', '我的问题', 'final'],
      ['assistant', '本轮回答', 'final'],
    ],
  );
  await peer(voice + '/' + session.id + '/captions?after=0', undefined, {
    method: 'POST',
    status: 401,
  });
  tools([
    { id: 'a', name: 'read_frequency', args: {} },
    { id: 'b', name: 'read_encounter', args: {} },
    { id: 'c', name: 'read_session', args: {} },
    { id: 'd', name: 'record_encounter', args: { action: 'like' } },
  ]);
  await flush();
  assert.equal(seen.replies.length, 4);
  assert.equal(seen.replies[0].response.frequencyHz, 51.6);
  assert.equal(seen.replies[2].response.model, 'gemini-live');
  assert.equal(seen.replies[3].response.ok, false);
  assert.doesNotMatch(
    JSON.stringify(seen.replies),
    /模拟|公开样本|演示|public-replay|小屿|userId|心率|steps|attribution/i,
  );
  emit({ outputTranscription: { text: '看看这张快照' }, turnComplete: true });
  emit({ inputTranscription: { text: '看看这张快照' }, interrupted: true });
  say('不要保存这次相遇');
  say('我心动了');
  await flush();
  assert.equal(seen.turns.length, 0);
  assert.deepEqual(await call(memories), { items: [] });
  say('看看这张快照');
  await flush();
  assert.equal(seen.turns.length, 1);
  const image = seen.turns[0].turns[0].parts[0].inlineData;
  assert.deepEqual(Buffer.from(image.data, 'base64'), jpeg);
  assert.equal((await call(current)).current.saved, false);
  say('请帮我保存这次相遇');
  await flush();
  const saved = await call(memories);
  assert.equal(saved.items.length, 1);
  assert.equal(saved.items[0].id, id);
  const messages = (await run(f, session.id, 'captions?after=0')).messages;
  assert.ok(messages.some((line) => line.role === 'assistant' && line.text === '已记下这次相遇。'));
  say('标记为误判');
  await flush();
  assert.deepEqual(await call(memories), saved);
  assert.deepEqual(f.feedback, []);
  assert.deepEqual(await call(current, discard(id)), ok);
  await flush();
  assert.deepEqual(seen.stopped.toSorted(), ['model', 'room']);
  assert.deepEqual(await run(f, session.id, 'stop'), { stopped: true });
  await run(f, session.id, 'renew', 410);
  await run(f, session.id, 'captions?after=0', 410);
  seen.rooms[0].onInput('late');
  say('保存这次相遇');
  say('看看这张快照');
  await flush();
  assert.equal(seen.inputs.length, 1);
  assert.equal(seen.turns.length, 1);
  assert.deepEqual(await call(memories), saved);
  assert.deepEqual(await peer(shared), empty);
  assert.doesNotMatch(
    JSON.stringify([await peer(chat), f.logs]),
    /我的问题|本轮回答|保存这次相遇|private-first-frame|token|agent-|aiui-/i,
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as next } from 'node:timers/promises';
import {
  bindMomentCaptions,
  voiceAction,
  encounterPrompt,
} from '../server/voice/encounter-live.js';
import { createGeminiLive, createLiveHistory } from '../server/voice/gemini-live.js';
import { deviceEvent } from '../scripts/live-lan.mjs';
import {
  fixture,
  token,
  at,
  jpeg,
  photo,
  current,
  memories,
  location,
  position,
} from './jingyu-service-personal-fixture.mjs';

const context = {
  matchId: 'internal',
  route: 'personal',
  at,
  score: 93,
  appliedThreshold: 90,
  place: '书店',
  hasSnapshot: true,
  saved: false,
};
const user = (text, id = 'first') => ({ id, role: 'user', status: 'final', text });
const voice = '/voice/sessions';
const post = { method: 'POST' };
const headersFor = (id = 'none') => ({ 'X-Jingyu-Moment': id });
const relay = { captionMode: 'relay' };
const reserve = (f, id = 'none') => f.call(voice, relay, { headers: headersFor(id), status: 201 });
const action = (f, r, verb, status = 200) =>
  f.call(voice + '/' + r.id + '/' + verb, undefined, { ...post, status });

test('只匹配明确的单一指令，问句、否定、转述与含糊看图请求无副作用', () => {
  for (const phrase of [
    '鲸遇，帮我记下这次相遇。',
    '请把这一刻保存下来',
    '保存这次相遇！',
    '记下这次心动吧',
    '帮我记住这一刻，谢谢你。',
  ])
    assert.equal(voiceAction(phrase), 'save', phrase);
  for (const [phrase, id] of [
    ['放弃这次临时记录', undefined],
    ['放弃这次记录', 'discard'],
    ['这次心动了', 'like'],
    ['这次是误判', 'dislike'],
    ['请帮我看看这张快照。', 'snapshot'],
  ])
    assert.equal(voiceAction(phrase), id);
  for (const phrase of [
    null,
    42,
    '',
    '不要帮我记录',
    '没让你保存',
    '保存吗',
    '记下这次相遇？',
    '我在想要不要保存',
    '保存，然后发送',
    '我想看看这张快照',
    '看看照片',
    '分析刚刚的快照',
    '看看这张快照还是算了',
    '她说记下来',
    '比如“记住”',
    '试试看\n保存',
    '记下'.repeat(60),
    '替我说声 Hi',
  ])
    assert.equal(voiceAction(phrase), undefined, String(phrase));
});

test('独立问答与个人相遇的提示词分离，只提取当轮可参与对话的字段', () => {
  const selected = encounterPrompt(
    { ...context, lat: 25.052, person: 'other-user', features: 'hidden', bpm: 149, token: 'x-key' },
    { live: true },
  );
  assert.match(selected, /书店/);
  assert.match(selected, /超出":3/);
  assert.match(selected, /快照可用":true/);
  assert.doesNotMatch(selected, /internal|25\.052|other-user|hidden|149|x-key/);
  assert.match(encounterPrompt(null), /独立问答/);
  assert.match(
    encounterPrompt({ ...context, place: null, route: 'nearby', hasSnapshot: false }),
    /地点":"未知/,
  );
  assert.match(encounterPrompt(context), /快照可用":false/);
  for (const bad of [
    { at: NaN },
    { at: -1 },
    { score: 90 },
    { score: 102 },
    { appliedThreshold: '1' },
    { route: 'other' },
  ])
    assert.throws(() => encounterPrompt({ ...context, ...bad }), /invalid_moment/);
});

test('指令只消费本人同一条终稿一次，拒绝被打断后重放的句子、模型输出、过期语音', async () => {
  const grant = {};
  let active = grant,
    feed,
    closed = 0;
  const performed = [],
    receipts = [];
  const bound = bindMomentCaptions(
    {
      subscribe(_, c) {
        feed = c;
        return {
          ready: Promise.resolve(),
          close() {
            closed++;
          },
        };
      },
    },
    {
      grant,
      current: () => active,
      moment: {
        context: () => context,
        async command(cap, op) {
          assert.equal(cap, grant);
          performed.push(op);
          return { ok: true, saved: true };
        },
      },
    },
  );
  const sub = bound.subscribe({}, { onUpdate: (msgs) => receipts.push(msgs.at(-1)) });
  const save = user('保存这次相遇');
  feed.onUpdate([
    { ...save, role: 'assistant' },
    { ...user('保存', 'broken'), status: 'interrupted' },
    { ...save, status: 'in-progress' },
  ]);
  feed.onUpdate([user('保存', 'broken'), user('不要保存', 'n')]);
  feed.onUpdate([user('保存', 'n')]);
  await next();
  assert.deepEqual(performed, []);
  feed.onUpdate([save]);
  feed.onUpdate([save]);
  await next();
  assert.deepEqual(performed, ['save']);
  assert.equal(receipts.at(-1).text, '已记下这次相遇。');
  feed.onUpdate([user('我心动了', 'pending')]);
  active = {};
  await next();
  feed.onUpdate([user('放弃这次相遇', 'late')]);
  await next();
  assert.deepEqual(performed, ['save']);
  await sub.close();
  assert.equal(closed, 1);
});

test('显式看图只交付一次副本，完成或异步失权后都擦除副本', async () => {
  for (const cancel of [false, true]) {
    const grant = {},
      bytes = Buffer.from('only the temporary copy');
    let feed,
      shows = 0,
      active = grant;
    const pending = Promise.withResolvers();
    const module = bindMomentCaptions(
      {
        subscribe(_, c) {
          feed = c;
          return {
            async showSnapshot(pic) {
              shows++;
              assert.equal(pic.bytes, bytes);
              assert.equal(pic.bytes[0], 111);
            },
          };
        },
      },
      {
        moment: { context: () => context, snapshot: () => pending.promise },
        grant,
        current: () => active,
      },
    );
    const sub = module.subscribe({}, { onUpdate() {} });
    feed.onUpdate([user('看看这张快照')]);
    await next();
    if (cancel) active = {};
    pending.resolve({ bytes, mimeType: 'image/jpeg' });
    await next();
    assert.equal(shows, cancel ? 0 : 1);
    assert.ok(bytes.every((b) => b === 0));
    await sub.close();
  }
});

test('语音保存失败不显示成功，不向日志带出错误内容', async () => {
  const grant = {};
  let feed, last;
  const logs = [];
  const binding = bindMomentCaptions(
    {
      subscribe(_, c) {
        feed = c;
        return {};
      },
    },
    {
      grant,
      current: () => grant,
      log: (event) => logs.push(event),
      moment: {
        context: () => context,
        command() {
          throw Error('private detail');
        },
      },
    },
  );
  binding.subscribe(
    {},
    {
      onUpdate: (m) => {
        last = m.at(-1);
      },
    },
  );
  feed.onUpdate([user('记下这次相遇。')]);
  await next();
  assert.match(last.text, /没有完成/);
  assert.deepEqual(logs, ['assistant.command_failed']);
});

test('Gemini 流字幕的两路分片各自拼合，打断不确认未完成的用户输入，历史有界', () => {
  let view;
  const h = createLiveHistory((v) => {
    view = v;
  });
  h.receive({ inputTranscription: { text: '记下' } });
  const prior = view;
  h.receive({ outputTranscription: { text: '听到了' } });
  h.receive({ inputTranscription: { text: '这次相遇。' } });
  assert.equal(prior[0].text, '记下');
  assert.equal(view[0].text, '记下这次相遇。');
  assert.equal(view[0].status, 'in-progress');
  h.receive({ interrupted: true });
  assert.ok(view.every((m) => m.interrupted));
  h.receive({ inputTranscription: { text: '你好', finished: true } });
  h.receive({ outputTranscription: { text: '你好呀' } });
  h.receive({ turnComplete: true });
  assert.ok(view.slice(-2).every((m) => m.status === 'final'));
  assert.equal(view.at(-2).id, 'user:2');
  for (let i = 0; i < 35; i++)
    h.receive({ inputTranscription: { text: '短句' + i }, turnComplete: true });
  assert.equal(h.snapshot().length, 20);
  h.clear();
  assert.equal(h.snapshot().length, 0);
});

function rig() {
  const hooks = {
    rooms: [],
    models: [],
    stops: [],
    events: [],
    fromModel: [],
    toModel: [],
    toolResponses: [],
    turns: [],
    encoded: [],
  };
  const live = {
    async connectRoom(opts) {
      hooks.rooms.push(opts);
      return {
        async play(value) {
          hooks.fromModel.push(value);
        },
        async close() {
          hooks.stops.push('room');
        },
        async jpeg(value, type) {
          hooks.encoded.push({ value, type });
          if (hooks.compression) await hooks.compression.promise;
          return 'anBlZw==';
        },
      };
    },
    async connectModel(opts) {
      hooks.models.push(opts);
      queueMicrotask(() => opts.callbacks.onmessage({ setupComplete: {} }));
      return {
        sendToolResponse(r) {
          hooks.toolResponses.push(...r.functionResponses);
        },
        sendRealtimeInput(value) {
          hooks.toModel.push(value);
        },
        sendClientContent(value) {
          hooks.turns.push(value);
        },
        close() {
          hooks.stops.push('model');
          opts.callbacks.onclose({});
        },
      };
    },
  };
  const env = {
    AGORA_APP_ID: token(),
    AGORA_APP_CERTIFICATE: token(),
    AGORA_WHIP_BASE_URL: 'https://offline.invalid/',
    JINGYU_ASSISTANT: 'gemini-live',
    GEMINI_API_KEY: 'offline-test-key',
  };
  return { hooks, live, env, options: { voiceEnv: env, voiceAdapters: { live } } };
}
const speak = (hooks, text) =>
  hooks.models
    .at(-1)
    .callbacks.onmessage({ serverContent: { inputTranscription: { text }, turnComplete: true } });

test('云端无凭据时不偷换模型，独立 Gemini 不依赖 MiniMax 听写密钥', async (t) => {
  for (const variant of ['missing', 'unknown', 'valid']) {
    const { options } = rig();
    if (variant === 'missing') delete options.voiceEnv.GEMINI_API_KEY;
    if (variant === 'unknown') options.voiceEnv.JINGYU_ASSISTANT = 'other-provider';
    const f = await fixture(t, options);
    await f.call('/api/whale', { preference: 'any' });
    const state = await f.call('/api/ready');
    assert.equal(state.voice, variant === 'valid');
    assert.equal(state.ready, false);
    if (variant !== 'valid') await f.call(voice, relay, { headers: headersFor(), status: 503 });
    else {
      const r = await reserve(f);
      await action(f, r, 'start');
      await action(f, r, 'stop');
    }
  }
});

test('无相遇时仍可主动问，有效的双向音频和字幕不产生虚构记录', async (t) => {
  const { options, hooks, env } = rig();
  const f = await fixture(t, options);
  await f.call(voice, relay, { status: 403 });
  await f.call('/api/whale', { preference: 'any' });
  await f.call(voice, relay, { status: 410 });
  const reservation = await reserve(f);
  assert.ok(!JSON.stringify(reservation).includes(env.GEMINI_API_KEY));
  assert.equal(hooks.rooms.length, 0);
  await Promise.all([action(f, reservation, 'start'), action(f, reservation, 'start')]);
  assert.equal(hooks.models.length, 1);
  assert.equal(hooks.rooms.length, 1);
  const [g] = hooks.models;
  assert.match(g.config.systemInstruction, /独立问答/);
  assert.equal(hooks.rooms[0].uid, reservation.whip.uid);
  hooks.rooms[0].onInput('AAE=');
  assert.deepEqual(hooks.toModel, [{ audio: { data: 'AAE=', mimeType: 'audio/pcm;rate=16000' } }]);
  const emit = (s) => g.callbacks.onmessage({ serverContent: s });
  emit({
    modelTurn: { parts: [{ inlineData: { data: 'AQI=', mimeType: 'audio/pcm;rate=24000' } }] },
  });
  await next();
  assert.deepEqual(hooks.fromModel, ['AQI=']);
  emit({ interrupted: true });
  await next();
  assert.deepEqual(hooks.fromModel, ['AQI=', null]);
  speak(hooks, '帮我记下这次相遇。');
  await next();
  const frame = await action(f, reservation, 'captions?after=0');
  assert.equal(frame.messages.at(-1).text, '当前没有可用的相遇。');
  assert.deepEqual((await f.call(memories)).items, []);
  await action(f, reservation, 'stop');
  assert.deepEqual(hooks.stops.sort(), ['model', 'room']);
  hooks.rooms[0].onInput('late');
  assert.equal(hooks.toModel.length, 1);
  assert.doesNotMatch(JSON.stringify(f.logs), /offline-test-key|记下|AAE=|AQI=/);
});

test('快照转码未结束就改拍或停麦，迟到的图文整轮不发送', async (t) => {
  for (const end of ['change', 'stop']) {
    const { options, hooks } = rig();
    const f = await fixture(t, options);
    await f.setup();
    const first = await f.call(photo, jpeg);
    const session = await reserve(f, first.matchId);
    await action(f, session, 'start');
    hooks.compression = Promise.withResolvers();
    speak(hooks, '看看这张快照');
    await next();
    assert.equal(hooks.encoded.length, 1);
    if (end === 'change') await f.call(photo, jpeg);
    else await action(f, session, 'stop');
    hooks.compression.resolve();
    await next();
    assert.equal(hooks.toModel.length, 0);
    assert.equal(hooks.turns.length, 0);
    assert.deepEqual((await f.call(memories)).items, []);
  }
});

test('相遇绑定、明确看图、记录与喜欢落在同一轮，改拍后不回流历史', async (t) => {
  const { options, hooks } = rig();
  const f = await fixture(t, options);
  await f.setup();
  await f.call(location, { position: position(at), place: '南门' });
  const first = await f.call(photo, jpeg);
  await f.call(voice, relay, { headers: headersFor(), status: 410 });
  const r = await reserve(f, first.matchId);
  await action(f, r, 'start');
  const model = hooks.models[0];
  assert.doesNotMatch(model.config.systemInstruction, /南门|通常一两句/);
  model.callbacks.onmessage({
    toolCall: { functionCalls: [{ name: 'read_encounter', id: 'read-1', args: {} }] },
  });
  await next();
  assert.equal(hooks.toolResponses[0].response.encounter.地点, '南门');
  assert.doesNotMatch(
    JSON.stringify(hooks.toolResponses),
    /25\.052|121\.031|posture|outline|private-first-frame/,
  );
  assert.doesNotMatch(
    model.config.systemInstruction,
    /25\.052|121\.031|posture|outline|private-first-frame/,
  );
  assert.ok(!model.config.systemInstruction.includes(first.matchId));
  model.callbacks.onmessage({
    serverContent: { outputTranscription: { text: '记下这次相遇。' }, turnComplete: true },
  });
  speak(hooks, '可以帮我看看照片吗？');
  await next();
  assert.equal(hooks.encoded.length, 0);
  assert.equal((await f.call(current)).current.saved, false);
  speak(hooks, '请帮我看看这张快照。');
  await next();
  assert.equal(hooks.encoded.length, 1);
  assert.deepEqual(hooks.encoded[0], { value: jpeg.toString('base64'), type: 'image/jpeg' });
  assert.equal(hooks.toModel.length, 0);
  assert.equal(hooks.turns.length, 1);
  const shot = hooks.turns[0];
  assert.equal(shot.turnComplete, true);
  assert.equal(shot.turns.length, 1);
  assert.equal(shot.turns[0].role, 'user');
  const parts = shot.turns[0].parts;
  assert.equal(parts.length, 2);
  assert.deepEqual(parts[0], { inlineData: { data: 'anBlZw==', mimeType: 'image/jpeg' } });
  assert.match(parts[1].text, /当轮快照/);
  assert.doesNotMatch(parts[1].text, /一句话|色块/);
  assert.doesNotMatch(parts[1].text, /红色|蓝色|黄色|绿色|南门|25\.052|121\.031|posture|outline/);
  speak(hooks, '记下这次相遇。');
  speak(hooks, '记下这次相遇。');
  speak(hooks, '这次心动了。');
  await next();
  assert.equal((await f.call(current)).current.saved, true);
  assert.equal(f.feedback.length, 1);
  const { items } = await f.call(memories);
  assert.equal(items.length, 1);
  assert.equal(items[0].id, first.matchId);
  const second = await f.call(photo, jpeg);
  assert.notEqual(second.matchId, first.matchId);
  await action(f, r, 'renew', 410);
  speak(hooks, '这次没心动。');
  speak(hooks, '看看这张快照');
  await next();
  assert.equal(f.feedback.length, 1);
  assert.equal(hooks.encoded.length, 1);
  assert.equal((await f.call(current)).current.saved, false);
  await f.call(voice, relay, { headers: headersFor(first.matchId), status: 410 });
  assert.doesNotMatch(
    JSON.stringify(f.logs),
    /南门|快照|private-first-frame|25\.052|offline-test-key/,
  );
});

test('附近问答不披露对端资料，允许保存无图记录，拒绝伪造照片', async (t) => {
  const { options, hooks } = rig();
  const f = await fixture(t, options);
  const { matchId } = await f.pair();
  const r = await reserve(f, matchId);
  await action(f, r, 'start');
  const prompt = hooks.models[0].config.systemInstruction;
  assert.match(prompt, /附近双方同频/);
  assert.doesNotMatch(prompt, /对端私有|25\.052|121\.031/);
  speak(hooks, '看看这张快照');
  await next();
  assert.equal(hooks.encoded.length, 0);
  speak(hooks, '记住这次相遇。');
  await next();
  assert.equal((await f.call(memories)).items[0].hasSnapshot, false);
});

test('慢速预约不能由独立提问改绑到新相遇，失效令牌在读请求体前也被拒绝', async (t) => {
  const { options, hooks } = rig();
  const f = await fixture(t, options);
  await f.setup();
  const finish = await f.begin(voice, relay, 'sender', headersFor());
  await f.call(photo, jpeg);
  await finish(410);
  assert.equal(hooks.rooms.length, 0);
});

test('Gemini 或声网在启动中迟到，关闭会话后两边资源各回收一次', async () => {
  const { env } = rig();
  const service = createGeminiLive({
    env,
    moment: { context: () => null },
    startupMs: 30,
    connectModel: () => model.promise,
    connectRoom: () => rtc.promise,
  });
  const rtc = Promise.withResolvers(),
    model = Promise.withResolvers();
  let closed = 0;
  const sub = service.subscribe(
    { channel: 'r', userId: 's', agentUserId: 'b' },
    { onState() {}, onUpdate() {} },
  );
  const agent = service.createAgent({ channel: 'r', uid: 's', botUid: 'b', active: () => true });
  const pending = agent.start();
  await sub.close();
  await assert.rejects(pending, /live_unavailable/);
  model.resolve({
    close() {
      closed++;
    },
  });
  rtc.resolve({
    close() {
      closed++;
    },
  });
  await next();
  assert.equal(closed, 2);
  await service.close();
});

test('启动或运行期间断线会失败并关闭，任何一边迟到也不能恢复使用', async (t) => {
  for (const mode of ['startup', 'lost']) {
    const { options, hooks } = rig();
    if (mode === 'startup')
      options.voiceAdapters.live.connectModel = async () => {
        throw Error('no cloud');
      };
    const f = await fixture(t, options);
    await f.call('/api/whale', { preference: 'any' });
    const r = await reserve(f);
    await action(f, r, 'start', mode === 'startup' ? 502 : 200);
    if (mode === 'lost') hooks.rooms[0].onFailure();
    await next();
    await action(f, r, 'renew', 410);
    await action(f, r, 'stop');
    assert.equal(hooks.stops.filter((k) => k === 'room').length, 1);
    if (mode === 'lost') assert.equal(hooks.stops.filter((k) => k === 'model').length, 1);
  }
});

test('真机证据只记录外部已知事件，排除本机和任何带参数请求', () => {
  const req = {
    method: 'POST',
    socket: { remoteAddress: '192.168.0.7', localAddress: '192.168.0.9' },
    url: '/api/audio/incoming',
  };
  const e = deviceEvent(req, 204, new Set());
  assert.equal(e.event, '/api/audio/incoming');
  assert.equal(e.status, 204);
  assert.equal(deviceEvent(req, 204, new Set(['192.168.0.7'])), undefined);
  assert.equal(
    deviceEvent({ ...req, url: '/api/audio/incoming?text=do-not-log' }, 204, new Set()),
    undefined,
  );
  assert.ok(!JSON.stringify(e).includes('192.168'));
});

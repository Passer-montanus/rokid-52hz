import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import { assistantTools, liveApi } from '../server/voice/live-api.js';
import {
  bindMomentCaptions,
  encounterPrompt,
  voiceAction,
} from '../server/voice/encounter-live.js';
import { createGeminiLive } from '../server/voice/gemini-live.js';
import {
  connectMiniMax,
  miniTurn,
  pcmBlocks,
  segmentSpeech,
  speechSlices,
} from '../server/voice/minimax-live.js';
import { createPeerReply } from '../server/voice/xiaoyu.js';
import { createTextModel } from '../server/jingyu-text-model.mjs';
import { liveEvent } from '../scripts/live-lan.mjs';
import { eventSocket, eventFetch, liveHost } from '../server/voice/event-transport.js';
import { modelRequest } from '../server/voice/model-request.js';

const ctx = {
  route: 'personal',
  at: Date.UTC(2026, 11, 12, 10),
  score: 86,
  appliedThreshold: 75,
  place: '约·明月区',
  hasSnapshot: true,
  saved: false,
  matchId: 'not-visible',
  latitude: 54,
  features: { posture: 'level' },
};
const profile = () => ({
  settings: { userId: 'not-visible', threshold: 75 },
  source: 'public-replay',
  live: { heartRateBpm: 61 },
  portrait: { frequencyHz: 52.1, days: 27, restingBpm: 61 },
});
const active = () => true;
const flags = { live: true, publicReplay: true, demoPeer: true };
const user = (text, id = 'u1', status = 'final') => ({ id, role: 'user', text, status });
const apiCall = (name, id = name, args = {}) => ({ name, id, args });
const record = (id, action = 'save') => apiCall('record_encounter', id, { action });
const env = { GEMINI_API_KEY: 'offline', MINIMAX_LLM_API_KEY: 'offline' };
const llm = {
  url: 'https://offline.invalid/chat',
  api_key: 'offline',
  params: { model: 'MiniMax-M3' },
};

test('Live 的配置只给应用、场景与权限，数值、图像和账号只按授权路径处理', async () => {
  const prompt = encounterPrompt(ctx, { ...flags, tools: true });
  assert.doesNotMatch(
    prompt,
    /86|明月|not-visible|52\.1|喜欢|语气|简短|人设|扮演|固定|字数|字内|只说/u,
  );
  assert.doesNotMatch(JSON.stringify(assistantTools), /userId|matchId|token|url|latitude|开场白/u);
  let context = ctx;
  const logs = [];
  const api = liveApi({
    active,
    context: () => context,
    profile,
    flags,
    model: 'gemini-live',
    log: (...a) => logs.push(a),
  });
  const a = await api(apiCall('read_encounter'));
  assert.equal(a.encounter.心动分, 86);
  assert.equal(a.encounter.地点, '约·明月区');
  assert.equal(a.encounter.粗略定位, true);
  assert.equal(a.encounter.超出, 11);
  assert.equal(a.encounter.快照可用, true);
  assert.deepEqual(await api(apiCall('read_frequency')), {
    ok: true,
    source: 'public-replay',
    frequencyHz: 52.1,
    days: 27,
    threshold: 75,
  });
  assert.equal((await api(apiCall('read_session'))).model, 'gemini-live');
  assert.doesNotMatch(JSON.stringify(a), /not-visible|latitude|posture|level|Bpm/);
  context = null;
  assert.deepEqual(await api(apiCall('read_encounter', 'new')), { ok: true, encounter: null });
  assert.equal((await api(apiCall('read_session', 'new2'))).hasEncounter, false);
  assert.doesNotMatch(JSON.stringify(logs), /明月|52|86|not-visible/);
});
test('模型无权指定别的轮次，不能借查询读取快照、精确位置或历史，重试与跨轮均受限', async () => {
  let valid = true,
    number = 0;
  const api = liveApi({
    active: () => valid,
    context: () => ctx,
    profile,
    flags,
    record: async () => {
      number++;
      await tick();
      return { ok: true };
    },
  });
  for (const c of [
    apiCall('read_encounter', 'x', { matchId: 'x' }),
    apiCall('read_frequency', 'y', { token: 'x' }),
    record('z', 'snapshot'),
    apiCall('read_session', 's', null),
    apiCall('read_history'),
    apiCall('__proto__'),
  ])
    assert.equal((await api(c)).ok, false);
  const [a, b] = await Promise.all([api(record('1')), api(record('1'))]);
  assert.deepEqual(a, b);
  assert.equal(a.ok, true);
  assert.equal(number, 1);
  assert.equal((await api(record('1', 'like'))).error, 'conflict');
  const pending = api(record('2'));
  valid = false;
  assert.equal((await pending).error, 'expired');
  assert.equal((await api(record('1'))).error, 'expired');
  assert.equal(number, 1);
});
function harness() {
  const writes = [],
    logs = [],
    captions = [];
  let cb,
    grant = {},
    valid = true;
  const source = {
    subscribe(c, callbacks) {
      cb = callbacks;
      return { ready: Promise.resolve(), close() {} };
    },
  };
  const wrap = bindMomentCaptions(source, {
    grant,
    current: () => (valid ? grant : null),
    profile,
    model: 'minimax',
    flags: { ...flags, live: false },
    moment: {
      context: () => ctx,
      command: async (k, action) => {
        assert.equal(k, grant);
        writes.push(action);
        return { ok: true, saved: true };
      },
    },
    log: (...a) => logs.push(a),
  });
  const sub = wrap.subscribe({}, { onUpdate: (rows) => captions.push(rows) });
  return {
    writes,
    logs,
    cb,
    sub,
    captions,
    expire() {
      valid = false;
    },
  };
}
test('明确的自然说法由模型选择保存，快捷口令与并行工具请求共用一笔写入', async () => {
  const phrase = '麻烦你把刚刚的心动瞬间收藏起来。';
  assert.equal(voiceAction(phrase), undefined);
  const x = harness();
  x.cb.onUpdate([user(phrase)]);
  assert.deepEqual(x.writes, []);
  const results = await Promise.all([x.cb.api(record('a')), x.cb.api(record('b'))]);
  assert.ok(results.every((r) => r.ok && r.saved));
  assert.deepEqual(x.writes, ['save']);
  assert.equal(x.captions.flat().filter((m) => m.id.startsWith('receipt:')).length, 1);
  x.cb.onTurnEnd();
  x.cb.onUpdate([user('请帮我记下这次相遇。', 'u2')]);
  assert.equal((await x.cb.api(record('c'))).saved, true);
  assert.deepEqual(x.writes, ['save', 'save']);
  x.expire();
  assert.equal((await x.cb.api(record('d'))).error, 'expired');
  await x.sub.close();
});
test('最终识别稍晚时可以成功，未确认的口令或跨轮授权不会被复用', async () => {
  const h = harness();
  let r = h.cb.api(record('a'));
  await tick();
  h.cb.onUpdate([user('请把这段回忆保存起来。')]);
  assert.equal((await r).ok, true);
  const ctrl = new AbortController();
  h.cb.onTurnEnd(true);
  r = h.cb.api({ ...record('b'), signal: ctrl.signal });
  await tick();
  ctrl.abort();
  h.cb.onUpdate([user('麻烦你把刚刚的心动瞬间收藏起来。', 'u2')]);
  assert.equal((await r).ok, false);
  h.expire();
  assert.deepEqual(h.writes, ['save']);
});
test('建议、转述、否定、疑问、失效和下一句尚未结束均不给模型写权限', async () => {
  const texts = [
    '不要帮我保存这次相遇',
    '如果我想保存这次相遇呢',
    '帮我把这段回忆保存起来吗？',
    '朋友说“保存这次相遇”',
    '算了',
    '这个分数说明什么',
    '我在举例，请帮我保存',
  ];
  await Promise.all(
    [...texts, 'partial', 'role', 'interrupted', 'ended'].map(async (text) => {
      const h = harness();
      const yes = user('请把这段回忆保存起来。');
      if (text === 'partial') h.cb.onUpdate([yes, user('别', 'u2', 'in-progress')]);
      else if (text === 'role') h.cb.onUpdate([{ ...yes, role: 'assistant' }]);
      else if (text === 'interrupted') h.cb.onUpdate([{ ...yes, interrupted: true }]);
      else if (text === 'ended') {
        h.cb.onUpdate([yes, { role: 'assistant', status: 'final', id: 'a', text: '收到' }]);
        h.cb.onTurnEnd(false);
      } else h.cb.onUpdate([user(text)]);
      assert.equal((await h.cb.api(record('a'))).ok, false, text);
      assert.deepEqual(h.writes, []);
      await h.sub.close();
    }),
  );
});
test('Gemini 原生函数应答保留 ID，撤销后同批未开始的写操作和迟到应答均作废', async () => {
  let sdk,
    outputs = [],
    calls = 0;
  const held = Promise.withResolvers();
  const bridge = createGeminiLive({
    env,
    moment: { context: () => ctx },
    async connectRoom() {
      return { close() {}, play() {} };
    },
    async connectModel(o) {
      sdk = o;
      queueMicrotask(() => o.callbacks.onmessage({ setupComplete: {} }));
      return { sendToolResponse: (r) => outputs.push(r), close() {} };
    },
  });
  const sub = bridge.subscribe(
    { channel: 'c', userId: 'u', agentUserId: 'b' },
    {
      onUpdate() {},
      onState() {},
      api: async ({ name }) => {
        calls++;
        if (calls === 2) await held.promise;
        return { ok: true, name };
      },
    },
  );
  const agent = bridge.createAgent({
    channel: 'c',
    uid: 'u',
    botUid: 'b',
    active,
    onFailure() {
      assert.fail();
    },
  });
  await sub.ready;
  await agent.start();
  assert.deepEqual(sdk.config.tools[0].functionDeclarations, assistantTools);
  assert.doesNotMatch(sdk.config.systemInstruction, /明月|86/);
  const recv = sdk.callbacks.onmessage;
  recv({ toolCall: { functionCalls: [apiCall('read_session', '1')] } });
  await tick();
  assert.equal(outputs[0].functionResponses[0].id, '1');
  recv({ toolCall: { functionCalls: [apiCall('read_frequency', '2'), record('3')] } });
  recv({ toolCallCancellation: { ids: ['2', '3'] } });
  held.resolve();
  await tick();
  assert.equal(calls, 2);
  assert.equal(outputs.length, 1);
  await sub.close();
  recv({ toolCall: { functionCalls: [record('4')] } });
  assert.equal(calls, 2);
  await bridge.close();
});
test('MiniMax 模型请求带工具声明并复用同一轮工具结果，推理过程不会成为语音正文', async () => {
  const posted = [],
    executed = [];
  const controller = new AbortController();
  const tool = {
    type: 'function',
    id: 't1',
    function: { name: 'read_encounter', arguments: '{}' },
  };
  const fetcher = async (url, options) => {
    assert.equal(url, llm.url);
    posted.push(JSON.parse(options.body));
    const message =
      posted.length === 1
        ? { content: '', tool_calls: [tool], reasoning_content: 'hidden' }
        : { content: '<think>hidden</think>来自公开样本的 86 分。' };
    return Response.json({
      choices: [{ finish_reason: posted.length === 1 ? 'tool_calls' : 'stop', message }],
    });
  };
  const text = await miniTurn({
    llm,
    fetcher,
    history: [{ role: 'user', content: '刚才是多少分' }],
    tools: assistantTools,
    signal: controller.signal,
    execute: async (calls) => {
      executed.push(...calls);
      return calls.map((c) => ({ ...c, response: { ok: true, score: 86 } }));
    },
  });
  assert.equal(text, '来自公开样本的 86 分。');
  assert.equal(executed.length, 1);
  assert.equal(posted.length, 2);
  assert.ok(
    posted.every((p) => p.model === 'MiniMax-M3' && !p.thinking && !p.temperature && !p.max_tokens),
  );
  assert.equal(posted[1].messages.at(-1).tool_call_id, 't1');
  assert.equal(posted[1].messages.at(-2).reasoning_content, 'hidden');
});
test('同一条模型指令含重复编号、未知工具、畸形参数或超量调用时整批拒绝', async () => {
  const t = { type: 'function', id: '1', function: { name: 'read_session', arguments: '{}' } };
  for (const calls of [
    [t, t],
    [{ ...t, function: { name: 'other', arguments: '{}' } }],
    [{ ...t, function: { ...t.function, arguments: '{]' } }],
    Array(9).fill(t),
  ]) {
    let count = 0;
    await assert.rejects(
      miniTurn({
        llm,
        fetcher: async () => Response.json({ choices: [{ message: { tool_calls: calls } }] }),
        history: [],
        tools: assistantTools,
        signal: new AbortController().signal,
        execute: async () => {
          count++;
        },
      }),
    );
    assert.equal(count, 0);
  }
});
test('输入结束先于模型调用时保留本句，明确中断或完成应答后不沿用', async () => {
  const x = harness();
  x.cb.onUpdate([user('麻烦你把刚刚的心动瞬间收藏起来。')]);
  x.cb.onTurnEnd(false);
  assert.equal((await x.cb.api(record('accepted'))).ok, true);
  x.cb.onUpdate([{ role: 'assistant', id: 'm', status: 'final', text: '收到' }]);
  x.cb.onTurnEnd(false);
  assert.equal((await x.cb.api(record('after'))).ok, false);
  assert.deepEqual(x.writes, ['save']);
});
test('Gemini 的未确认工具请求只等同编号终稿，否定、换句、取消和明确终稿分别处理', async () => {
  await Promise.all(
    ['confirmed', 'negated', 'other', 'cancelled'].map(async (scenario) => {
      let c;
      const writes = [];
      const lease = {};
      const s = bindMomentCaptions(
        {
          subscribe(_, cb) {
            c = cb;
            return { ready: Promise.resolve() };
          },
        },
        {
          model: 'gemini-live',
          grant: lease,
          current: () => lease,
          flags,
          profile,
          moment: {
            context: () => ctx,
            command: async (g, op) => {
              writes.push(op);
              return { ok: true, saved: true };
            },
          },
        },
      ).subscribe({}, { onUpdate() {} });
      const yes = '麻烦你把刚刚的心动瞬间收藏起来。';
      c.onUpdate([user('麻烦你把刚刚的', 'u1', 'in-progress')]);
      const ctl = new AbortController();
      const val = await c.api({ ...record('v'), signal: ctl.signal });
      assert.equal(val.pending, true);
      assert.equal(writes.length, 0);
      if (scenario === 'cancelled') ctl.abort();
      c.onUpdate([
        user(scenario === 'negated' ? '别保存了' : yes, scenario === 'other' ? 'u2' : 'u1'),
      ]);
      await tick();
      assert.deepEqual(writes, scenario === 'confirmed' ? ['save'] : []);
      await s.close();
    }),
  );
});
test('流式语音在下半段到来前即可输出，跨块 WAV 头与奇数字节正确处理，消费后清零', async () => {
  const w = Buffer.alloc(44);
  w.write('RIFF');
  w.write('WAVEfmt ', 8);
  w.writeUInt32LE(16, 16);
  w.writeUInt16LE(1, 20);
  w.writeUInt16LE(1, 22);
  w.writeUInt32LE(24000, 24);
  w.writeUInt16LE(16, 34);
  w.write('data', 36);
  const pcm = Buffer.alloc(7206, 42);
  let controller;
  const body = new ReadableStream({
    start(c) {
      controller = c;
    },
  });
  const it = pcmBlocks(
    new Response(body, { headers: { 'Content-Type': 'audio/mpeg' } }),
    new AbortController().signal,
  );
  controller.enqueue(w.subarray(0, 9));
  controller.enqueue(w.subarray(9));
  controller.enqueue(pcm.subarray(0, 4801));
  const one = await it.next();
  assert.deepEqual(one.value, pcm.subarray(0, 4800));
  controller.enqueue(pcm.subarray(4801));
  controller.close();
  const two = await it.next();
  assert.deepEqual(two.value, pcm.subarray(4800));
  assert.ok(one.value.every((v) => !v));
  assert.ok((await it.next()).done);
  assert.ok(two.value.every((v) => !v));
});
test('格式错误、文本错误页、非单声道、截断或过大语音不能送进播放器', async () => {
  const w = Buffer.alloc(620);
  w.write('RIFF');
  w.write('WAVEfmt ', 8);
  w.writeUInt32LE(16, 16);
  w.writeUInt16LE(2, 22);
  for (const r of [
    new Response(w),
    Response.json({ message: 'not pcm' }),
    new Response(Buffer.alloc(225)),
    new Response(Buffer.alloc(24)),
    new Response(Buffer.alloc(128), { headers: { 'content-length': '9900000' } }),
    new Response(Buffer.alloc(150), { status: 401 }),
  ]) {
    const it = pcmBlocks(r, new AbortController().signal);
    await assert.rejects(it.next(), /minimax_unavailable/);
  }
});
test('本机语音活动检测不会把静音和轻碰当作完整语句，末尾静音收束，不复用已关闭的片段', () => {
  let started = 0;
  const utterances = [];
  const input = segmentSpeech({
    onSpeech: () => started++,
    onUtterance: (b) => utterances.push(b),
  });
  const silence = Buffer.alloc(3200).toString('base64'),
    voice = Buffer.alloc(3200, 29).toString('base64');
  for (let i = 0; i < 12; i++) input.feed(silence);
  input.feed(voice);
  for (let i = 0; i < 7; i++) input.feed(silence);
  assert.equal(utterances.length, 0);
  input.feed(voice);
  input.feed(voice);
  for (let i = 0; i < 6; i++) input.feed(silence);
  assert.equal(utterances.length, 1);
  assert.ok(utterances[0].includes(29));
  input.feed(voice);
  input.close();
  assert.equal(utterances.length, 1);
  assert.equal(started, 3);
});
test('MiniMax 真实媒体适配器的纯听写只交原话，零问答、零工具、零合成，退出后不处理迟到音频', async () => {
  const events = [];
  let heard = 0,
    buffer;
  const connect = connectMiniMax({
    dictation: true,
    audio: {
      hear: async (b) => {
        heard++;
        buffer = b;
        return '书店';
      },
    },
    fetcher: () => assert.fail(),
  });
  const stream = await connect({
    config: {},
    callbacks: { onmessage: (v) => events.push(v), onerror: () => assert.fail() },
  });
  const push = (byte) =>
    stream.sendRealtimeInput({ audio: { data: Buffer.alloc(6400, byte).toString('base64') } });
  push(24);
  push(0);
  push(0);
  push(0);
  await tick();
  assert.equal(heard, 1);
  assert.ok(buffer.every((v) => !v));
  assert.deepEqual(
    events.filter((v) => v.serverContent).map((v) => v.serverContent),
    [{ inputTranscription: { text: '书店', finished: true }, turnComplete: true }],
  );
  stream.close();
  push(24);
  push(0);
  push(0);
  push(0);
  await tick();
  assert.equal(heard, 1);
});
test('语音 MiniMax 接通模型工具、授权回执和分段回音，打断后不再发布旧段', async () => {
  let stream, pcm;
  const events = [];
  let n = 0;
  const resume = Promise.withResolvers();
  const connect = connectMiniMax({
    dictation: false,
    audio: {
      llm,
      hear: async () => '我们的分数是多少',
      async *speak(text, signal) {
        assert.equal(text, '86 分。');
        pcm = Buffer.alloc(4800, 21);
        yield pcm;
        await resume.promise;
        if (!signal.aborted) yield pcm;
      },
    },
    fetcher: async (url, options) => {
      const request = JSON.parse(options.body);
      assert.equal(request.tools.length, 4);
      if (n++ === 0)
        return Response.json({
          choices: [
            {
              message: {
                tool_calls: [
                  {
                    id: 'call',
                    type: 'function',
                    function: { name: 'read_encounter', arguments: '{}' },
                  },
                ],
              },
            },
          ],
        });
      assert.equal(JSON.parse(request.messages.at(-1).content).encounter.心动分, 86);
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '86 分。' } }],
      });
    },
  });
  stream = await connect({
    config: { systemInstruction: '鲸遇', tools: [{ functionDeclarations: assistantTools }] },
    callbacks: {
      onmessage(m) {
        events.push(m);
        if (m.toolCall)
          stream.sendToolResponse({
            functionResponses: m.toolCall.functionCalls.map((c) => ({
              ...c,
              response: { ok: true, encounter: { 心动分: 86 } },
            })),
          });
      },
      onerror() {
        assert.fail('unexpected rejected turn');
      },
    },
  });
  const push = (byte) =>
    stream.sendRealtimeInput({ audio: { data: Buffer.alloc(6400, byte).toString('base64') } });
  push(26);
  push(0);
  push(0);
  push(0);
  await tick();
  await tick();
  assert.equal(n, 2);
  assert.equal(events.filter((m) => m.serverContent?.modelTurn).length, 1);
  assert.equal(events.filter((m) => m.serverContent?.outputTranscription).length, 1);
  push(22);
  resume.resolve();
  await tick();
  assert.equal(events.filter((m) => m.serverContent?.modelTurn).length, 1);
  assert.ok(events.some((m) => m.serverContent?.interrupted));
  stream.close();
});
test('合成时保留完整短句，长回答不单独发送引号、标记或表情，不删减正文', () => {
  const sentence = '“你好，你也喜欢这家书店吗？”';
  assert.deepEqual(speechSlices(sentence), [sentence]);
  for (const answer of [
    sentence.repeat(9) + '。✨',
    '海'.repeat(80) + '”',
    '鲸'.repeat(80) + '**',
    '海'.repeat(79) + '𠮷野家。',
  ]) {
    const sections = speechSlices(answer);
    assert.equal(sections.join(''), answer);
    assert.ok(sections.every((t) => /[\p{L}\p{N}]/u.test(t) && t.isWellFormed()));
  }
  for (const value of ['”', '  。！', '✨', '***']) assert.throws(() => speechSlices(value));
});
test('MiniMax 已出声的回复流中断只结束这句，下一句能继续，未出声时明确报错', async () => {
  const events = [],
    logs = [];
  let turns = 0,
    errors = 0;
  const connect = connectMiniMax({
    audio: {
      llm,
      hear: async () => '请说下一个话题。',
      async *speak() {
        if (turns !== 3) yield Buffer.alloc(6400, 20);
        if (turns !== 2) throw Error('truncated');
      },
    },
    fetcher: async () => {
      turns++;
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '第' + turns + '轮。' } }],
      });
    },
    log: (...entry) => logs.push(entry),
  });
  const stream = await connect({
    config: { systemInstruction: '鲸遇' },
    callbacks: {
      onmessage: (m) => events.push(m.serverContent),
      onerror() {
        errors++;
      },
    },
  });
  async function speak() {
    for (const byte of [25, 0, 0, 0])
      stream.sendRealtimeInput({ audio: { data: Buffer.alloc(6400, byte).toString('base64') } });
    await tick();
    await tick();
  }
  await speak();
  assert.equal(errors, 0);
  assert.equal(events.at(-1).interrupted, true);
  assert.equal(logs.at(-1)[0], 'minimax.turn_failed');
  await speak();
  assert.equal(events.at(-1).turnComplete, true);
  await speak();
  assert.equal(turns, 3);
  assert.equal(errors, 1);
  assert.equal(events.filter((m) => m?.outputTranscription).length, 2);
  assert.equal(events.filter((m) => m?.modelTurn).length, 2);
  stream.close();
});
function textSocket(sent, result, fail = false) {
  return async (options) => {
    const { callbacks, config } = options;
    const key = config.tools[0].functionDeclarations[0].name;
    assert.equal(config.systemInstruction, undefined);
    sent.push(key);
    queueMicrotask(() => callbacks.onmessage({ setupComplete: {} }));
    return {
      sendClientContent(request) {
        assert.ok(request.turnComplete);
        if (fail) return callbacks.onerror();
        callbacks.onmessage({ toolCall: { functionCalls: [{ name: key, args: result[key] }] } });
      },
      close() {
        sent.push('closed');
      },
    };
  };
}
test('信件建议在请求开头选定模型，发起后切换不改变在途请求，下一次用新模型', async () => {
  const choices = ['喜欢逛书店吗？', '常去看展吗？', '最近在读什么书？'];
  const expected = { safe: true, questions: choices };
  const sent = [],
    requests = [];
  let model = 'gemini-live';
  const compose = createTextModel(
    env,
    async (_, options) => {
      requests.push(JSON.parse(options.body));
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(expected) } }],
      });
    },
    () => model,
    textSocket(sent, { submit_letter_check: expected }),
  );
  const input = { action: 'suggest', signal: AbortSignal.timeout(2000) };
  const first = compose(input);
  model = 'minimax';
  assert.deepEqual(await first, expected);
  assert.equal(requests.length, 0);
  assert.deepEqual(sent, ['submit_letter_check', 'closed']);
  const second = compose(input);
  model = 'gemini-live';
  assert.deepEqual(await second, expected);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, llm.params.model);
  assert.equal(JSON.parse(requests[0].messages.at(-1).content).action, 'suggest');
  assert.doesNotMatch(requests[0].messages[0].content, /你是|扮演|人设/u);
});
test('信件检查和小屿回信都使用用户指定的模型，凭据缺失或连接失败不会换模型', async () => {
  const sent = [],
    web = [],
    selected = { id: 'gemini-live' };
  const signal = AbortSignal.timeout(5000);
  const socket = textSocket(sent, {
    submit_letter_check: { safe: true, rating: 'friendly' },
    submit_reply: { text: '最近在读小说。' },
  });
  const request = async (url, options) => {
    web.push(JSON.parse(options.body));
    return Response.json({
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: web.length === 1 ? '{"safe":true,"rating":"friendly"}' : '喜欢书店。',
          },
        },
      ],
    });
  };
  const compose = createTextModel(env, request, () => selected.id, socket);
  const reply = createPeerReply(env, request, socket);
  const messages = [{ role: 'sender', text: '最近喜欢读什么？', id: 'not-visible' }];
  const input = { action: 'prepare', text: messages[0].text, signal };
  assert.equal((await compose(input)).rating, 'friendly');
  assert.equal(await reply(messages, signal, selected.id), '最近在读小说。');
  assert.deepEqual(sent, ['submit_letter_check', 'closed', 'submit_reply', 'closed']);
  assert.equal(web.length, 0);
  selected.id = 'minimax';
  assert.equal((await compose(input)).rating, 'friendly');
  assert.equal(await reply(messages, signal, selected.id), '喜欢书店。');
  assert.equal(web.length, 2);
  assert.ok(
    web.every((v) => v.model === 'MiniMax-M3' && !JSON.stringify(v).includes('not-visible')),
  );
  for (const bad of [null, undefined, 'unknown']) {
    selected.id = bad;
    await assert.rejects(compose(input));
    await assert.rejects(reply(messages, signal, bad));
  }
  const failing = createPeerReply(env, request, textSocket(sent, {}, true));
  await assert.rejects(failing(messages, signal, 'gemini-live'));
  assert.equal(web.length, 2);
});
test('握手只采纳指定域名下验证成功的一个连接，关闭慢连接与不受信连接', async () => {
  class S extends EventEmitter {
    constructor() {
      super();
      this.destroyed = false;
    }
    destroy() {
      this.destroyed = true;
      this.emit('close');
    }
    setTimeout() {
      return this;
    }
  }
  const sockets = [];
  const dial = (options) => {
    assert.equal(options.servername, liveHost);
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.port, 443);
    const s = new S();
    sockets.push(s);
    if (options.host !== 'slow')
      queueMicrotask(() => {
        s.authorized = options.host === 'ok';
        s.emit('secureConnect');
      });
    return s;
  };
  const lookup = async () => ['bad', 'slow', 'ok'].map((address) => ({ address }));
  await assert.rejects(eventSocket('other.invalid', lookup, dial), /unsupported_origin/);
  assert.equal(sockets.length, 0);
  const winner = await eventSocket(liveHost, lookup, dial);
  assert.equal(winner, sockets[2]);
  assert.deepEqual(
    sockets.map((s) => s.destroyed),
    [true, true, false],
  );
  await assert.rejects(
    eventFetch('https://other.invalid/v1/audio/speech', {
      method: 'POST',
      signal: new AbortController().signal,
      body: '{}',
    }),
    /invalid_gateway/,
  );
});
test('短时限流或传输失败只重试当前模型请求，拒绝长时间限流和无权请求，关停立即取消', async () => {
  const url = 'https://offline.invalid/chat';
  let hits = 0;
  const f = modelRequest(async (u, o) => {
    assert.equal(u, url);
    hits++;
    return hits === 1 ? new Response('', { status: 429 }) : Response.json({ ok: true });
  });
  const signal = new AbortController().signal;
  assert.ok((await f(url, { signal })).ok);
  assert.equal(hits, 2);
  for (const status of [401, 403, 429]) {
    hits = 0;
    const stop = modelRequest(async () => {
      hits++;
      return new Response('', { status, headers: { 'retry-after': '120' } });
    });
    assert.equal((await stop(url, { signal })).status, status);
    assert.equal(hits, 1);
  }
  const ctrl = new AbortController();
  const cancelled = modelRequest(async () => {
    throw new TypeError('offline');
  });
  const inFlight = cancelled(url, { signal: ctrl.signal });
  await tick();
  ctrl.abort();
  await assert.rejects(inFlight);
});
test('实机与模型日志只允许固定事件，用户提问、地名、姓名和工具参数不会进入日志', () => {
  assert.deepEqual(liveEvent('voice.reserved', 'id', 'gemini-live'), {
    event: 'voice.reserved',
    kind: 'id',
    model: 'gemini-live',
  });
  assert.deepEqual(liveEvent('assistant.tool', 'read_frequency', true), {
    event: 'assistant.tool',
    kind: 'read_frequency',
    ok: true,
  });
  for (const a of [
    ['assistant.tool', 'read_encounter', { name: 'x' }],
    ['voice.reserved', 'secret', 'minimax'],
    ['device.request', '/api/whale/account', 'secret'],
    ['assistant.tool', 'secret', true],
    ['minimax.turn_failed', 'secret'],
  ])
    assert.equal(liveEvent(...a), undefined);
});

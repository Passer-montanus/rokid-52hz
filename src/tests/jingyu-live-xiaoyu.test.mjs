import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { startXiaoyu } from '../scripts/live-xiaoyu.mjs';
import { createPeerVoice, createPeerReply } from '../server/voice/xiaoyu.js';

const profile = { source: 'public-replay', demoPeer: 'ai', ready: true };
function sandbox() {
  const status = {
    enabled: false,
    who: profile,
    sends: [],
    events: [],
    actions: [],
    state: { mode: 'agora', status: 'idle' },
  };
  status.open = (kind = 'text') => {
    status.state = {
      mode: 'agora',
      id: randomUUID(),
      kind,
      status: kind === 'text' ? 'unread' : 'pending',
      expiresAt: Date.now() + 15000,
      messages: kind === 'text' ? [{ from: 'sender', text: '你好呀', clientId: randomUUID() }] : [],
    };
    return status.state;
  };
  status.api = async (path, body) => {
    if (body) status.actions.push(body.action || path);
    if (path === '/api/whale') return { ...status.who, settings: body };
    if (path === '/api/encounter/receiving') {
      if (body) status.enabled = body.enabled;
      return { enabled: status.enabled };
    }
    if (path === '/api/encounter/media') return { id: status.state.id };
    assert.equal(path, '/api/encounter');
    const state = status.state;
    if (body) {
      assert.equal(state.id, body.id);
      switch (body.action) {
        case 'accept':
          state.status = 'accepted';
          break;
        case 'end':
          state.status = 'ended';
          break;
        case 'send':
          status.sends.push(body.text);
          state.messages.push({ from: 'peer', text: body.text, clientId: body.clientId });
          break;
        default:
          assert.fail('unexpected action');
      }
    }
    return structuredClone(state);
  };
  return status;
}
function listen(t, box, overrides = {}) {
  return startXiaoyu({
    api: box.api,
    selectedModel: () => 'gemini-live',
    reply: async () => '很高兴遇到你！',
    voice: async () => {
      throw Error('no_media');
    },
    pollMs: 8,
    report: (event) => box.events.push(event),
    ...overrides,
  }).then((bot) => {
    t.after(() => bot.close());
    return bot;
  });
}
async function until(fn) {
  const limit = performance.now() + 2000;
  while (!fn()) {
    assert.ok(performance.now() < limit, 'condition not reached');
    await wait(7);
  }
}
test('小屿按每段对话锁定选择，信中改设置不换模型，下一次来电采纳新选择', async (t) => {
  const box = sandbox(),
    models = [];
  let model = 'minimax',
    selections = 0;
  const bot = await listen(t, box, {
    selectedModel: () => {
      selections++;
      return model;
    },
    reply: async (_, signal, selected) => {
      models.push(selected);
      return '今天想读小说。';
    },
    voice: async ({ selected }) => {
      models.push(selected);
      return { close() {} };
    },
  });
  const state = box.open();
  await until(() => bot.read().messages.length === 2);
  model = 'gemini-live';
  state.messages.push({ from: 'sender', text: '在哪儿读？', clientId: randomUUID() });
  await until(() => bot.read().messages.length === 4);
  state.status = 'ended';
  await until(() => bot.read().phase === 'ended');
  const call = box.open('voice');
  await until(() => bot.read().phase === 'voice');
  model = 'minimax';
  await wait(25);
  call.status = 'ended';
  await until(() => bot.read().phase === 'ended');
  assert.equal(selections, 2);
  assert.deepEqual(models, ['minimax', 'minimax', 'gemini-live']);
  assert.deepEqual(
    box.events.filter((x) => x.startsWith('text-') || x.startsWith('voice-')),
    ['text-minimax', 'voice-gemini-live'],
  );
});
test('小屿未取得有效选择时不应答或替换成别的模型', async (t) => {
  const box = sandbox();
  const bot = await listen(t, box, {
    selectedModel: () => null,
    reply: () => assert.fail('unexpected reply'),
  });
  box.open();
  await until(() => box.actions.includes('end'));
  assert.equal(bot.read().phase, 'error');
  assert.ok(!box.actions.includes('accept'));
  assert.equal(box.sends.length, 0);
});
test('小屿拒绝本人档、未开启演示、旧会话、接收已开启和模拟传输，未写入设置', async (t) => {
  for (const patch of [
    { who: { ...profile, source: 'personal' } },
    { who: { ...profile, demoPeer: null } },
    { who: { ...profile, ready: false } },
    { enabled: true },
    { state: { mode: 'simulated', status: 'idle' } },
    { state: { mode: 'agora', status: 'accepted' } },
  ]) {
    const box = Object.assign(sandbox(), patch);
    await assert.rejects(listen(t, box), /demo_peer_unavailable/);
    assert.deepEqual(box.actions, []);
  }
});
test('同一封来信只回应一次，后续来信继续回应，离开立即清空', async (t) => {
  const box = sandbox(),
    bot = await listen(t, box);
  const state = box.open();
  await until(() => bot.read().messages.length === 2);
  const snapshot = bot.read();
  snapshot.messages[0].text = '变更';
  assert.equal(bot.read().messages[0].text, '你好呀');
  await wait(40);
  assert.equal(box.sends.length, 1);
  state.messages.push({ from: 'sender', text: '最近读什么？', clientId: randomUUID() });
  await until(() => bot.read().messages.length === 4);
  assert.equal(box.sends.length, 2);
  assert.equal(box.actions.filter((x) => x === 'accept').length, 1);
  state.status = 'ended';
  await until(() => bot.read().phase === 'ended');
  assert.deepEqual(bot.read().messages, []);
  assert.ok(!JSON.stringify(box.events).includes('你好'));
});
test('推理期间收到新信只回应最新一封，关闭接收后迟到推理不能发信', async (t) => {
  const box = sandbox(),
    first = Promise.withResolvers(),
    last = Promise.withResolvers();
  const prompts = [];
  const bot = await listen(t, box, {
    reply: async (messages, signal) => {
      prompts.push({ from: messages.at(-1).text, signal });
      if (prompts.length === 1) return first.promise;
      if (prompts.length === 2) return '我也喜欢科幻';
      return last.promise;
    },
  });
  t.after(() => {
    first.resolve('过时');
    last.resolve('迟到');
  });
  const state = box.open();
  await until(() => prompts.length === 1);
  state.messages.push({ from: 'sender', text: '科幻', clientId: randomUUID() });
  first.resolve('过时');
  await until(() => box.sends.length === 1);
  assert.deepEqual(box.sends, ['我也喜欢科幻']);
  assert.equal(prompts[1].from, '科幻');
  state.messages.push({ from: 'sender', text: '新问题', clientId: randomUUID() });
  await until(() => prompts.length === 3);
  await bot.setEnabled(false);
  assert.ok(prompts[2].signal.aborted);
  last.resolve('迟到');
  await wait(32);
  assert.equal(box.enabled, false);
  assert.deepEqual(box.sends, ['我也喜欢科幻']);
  assert.deepEqual(bot.read().messages, []);
});
test('语音只在同意后领一次授权，主动问好和话后回复分开标记，关闭中断通话', async (t) => {
  const box = sandbox();
  let bound,
    closed = 0;
  const bot = await listen(t, box, {
    voice: async (opts) => {
      bound = opts;
      return {
        async close() {
          closed++;
        },
      };
    },
  });
  box.open('voice');
  await until(() => bot.read().phase === 'voice');
  assert.ok(box.actions.indexOf('accept') < box.actions.indexOf('/api/encounter/media'));
  assert.equal(box.actions.filter((x) => x === '/api/encounter/media').length, 1);
  const hi = { role: 'peer', text: '你好' },
    me = { role: 'sender', text: '你好呀' },
    answer = { role: 'peer', text: '有什么好玩的吗？' };
  bound.update({ captions: [hi], outgoing: true });
  assert.ok(box.events.includes('greeted'));
  assert.ok(!box.events.includes('answered'));
  bound.update({ captions: [hi, me], incoming: true });
  assert.ok(!box.events.includes('answered'));
  bound.update({ captions: [hi, me, answer] });
  assert.ok(box.events.includes('answered'));
  assert.equal(bot.read().captions.length, 3);
  await bot.setEnabled(false);
  assert.ok(bound.signal.aborted);
  assert.equal(closed, 1);
  bound.update({ captions: [answer], incoming: true });
  assert.deepEqual(bot.read().captions, []);
  assert.equal(bot.read().incoming, false);
});
test('接收关闭后才成功连接的房间立即清理，旧回调不覆盖新轮', async (t) => {
  const box = sandbox(),
    late = Promise.withResolvers();
  let opts,
    closed = 0;
  const bot = await listen(t, box, {
    voice: async (o) => {
      opts = o;
      return late.promise;
    },
  });
  box.open('voice');
  await until(() => opts);
  await bot.setEnabled(false);
  await bot.setEnabled(true);
  box.open();
  await until(() => box.sends.length === 1);
  late.resolve({
    async close() {
      closed++;
    },
  });
  await until(() => closed === 1);
  opts.onFailure();
  opts.update({ phase: 'voice', outgoing: true });
  assert.equal(bot.read().phase, 'text');
  assert.equal(bot.read().outgoing, false);
});
test('回信仅使用最后八条文字，不发身份、照片或授权，不接收工具请求或分析', async () => {
  const input = Array.from({ length: 12 }, (_, i) => ({
    role: i % 2 ? 'sender' : 'peer',
    text: '第' + i + '封',
    token: 'discarded',
    photo: 'discarded',
  }));
  let response, posted;
  const engine = createPeerReply({ MINIMAX_LLM_API_KEY: 'stand-in' }, async (_, opts) => {
    assert.equal(opts.redirect, 'error');
    posted = JSON.parse(opts.body);
    return Response.json({ choices: [{ finish_reason: 'stop', message: response }] });
  });
  const signal = new AbortController().signal;
  response = { content: ' 你好\n好呀 ' };
  assert.equal(await engine(input, signal, 'minimax'), '你好 好呀');
  assert.ok(posted.messages.length <= 9);
  assert.equal(posted.messages[1].role, 'user');
  assert.equal(posted.messages.at(-1).content, '第11封');
  assert.ok(!JSON.stringify(posted).includes('discarded'));
  for (const reject of [
    { content: '<think>推理</think>收到' },
    { content: '你好', tool_calls: [{}] },
    { content: 'https://example.org/' },
    { content: '字'.repeat(201) },
  ]) {
    response = reject;
    await assert.rejects(engine(input, signal, 'minimax'), /reply_unavailable/);
  }
});
function voiceRig() {
  const control = new AbortController(),
    appId = randomUUID().replaceAll('-', '');
  const grant = {
    mode: 'agora',
    channel: 'jy-' + randomUUID(),
    uid: 'agent-' + randomUUID(),
    appId,
    token: 'temporary',
  };
  const events = { plays: [], turns: [], sent: [], changes: [], failed: 0, ends: 0 };
  const start = createPeerVoice(
    { AGORA_RTC_APP_ID: appId, GEMINI_API_KEY: 'offline' },
    {
      async join(o) {
        events.room = o;
        return {
          async play(data) {
            events.plays.push(data);
          },
          async close() {
            events.ends++;
          },
        };
      },
      async connectModel(o) {
        events.model = o;
        queueMicrotask(() => o.callbacks.onmessage({ setupComplete: {} }));
        return {
          sendClientContent(data) {
            events.turns.push(data);
          },
          sendRealtimeInput(data) {
            events.sent.push(data);
          },
          close() {
            events.ends++;
          },
        };
      },
    },
  );
  return {
    events,
    grant,
    control,
    open: (value = grant) =>
      start({
        grant: value,
        selected: 'gemini-live',
        signal: control.signal,
        onFailure() {
          events.failed++;
        },
        update(p) {
          events.changes.push(p);
        },
      }),
  };
}
test('拒绝跨项目、错误角色、错误渠道或无令牌，拒绝前不连接模型和 RTC', async () => {
  const { open, grant, events } = voiceRig();
  for (const patch of [
    { mode: 'simulation' },
    { uid: 'aiui-' + randomUUID() },
    { channel: randomUUID() },
    { appId: 'other' },
    { token: '' },
  ]) {
    await assert.rejects(open({ ...grant, ...patch }), /invalid_peer_media/);
  }
  assert.equal(events.model, undefined);
  assert.equal(events.room, undefined);
});
test('只对已入房发起者问好，先说话则跳过问好，音量、显示和断开分离', async () => {
  const a = voiceRig(),
    b = voiceRig(),
    c = voiceRig();
  const rooms = await Promise.all([a.open(), b.open(), c.open()]);
  const pcm = Buffer.alloc(480, 31).toString('base64'),
    quiet = Buffer.alloc(480).toString('base64');
  a.events.room.onJoined();
  a.events.room.onJoined();
  b.events.room.onJoined();
  b.events.room.onInput(pcm);
  await wait(887);
  assert.deepEqual(
    [a, b, c].map((v) => v.events.turns.length),
    [1, 0, 0],
  );
  assert.equal(a.events.room.uid, 'aiui-' + a.grant.uid.slice(6));
  assert.equal(b.events.changes[0].incoming, true);
  assert.equal(b.events.sent.length, 1);
  a.events.room.onInput(quiet);
  assert.equal(a.events.changes.length, 0);
  const send = (data) =>
    a.events.model.callbacks.onmessage({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { data, mimeType: 'audio/pcm;rate=24000' } }] },
      },
    });
  send(quiet);
  await until(() => a.events.plays.length === 1);
  assert.equal(a.events.changes.length, 0);
  send(pcm);
  await until(() => a.events.changes.some((v) => v.outgoing === true));
  a.control.abort();
  await Promise.all(rooms.map((r) => r.close()));
  send(pcm);
  a.events.room.onInput(pcm);
  await wait(16);
  assert.equal(a.events.plays.length, 2);
  assert.equal(a.events.failed, 0);
  assert.equal(a.events.ends, 2);
});

test('关闭状态启动不抢回接收，明确开启之前无人自动接受', async (t) => {
  const box = sandbox();
  const bot = await listen(t, box, { initiallyEnabled: false });
  assert.equal(box.enabled, false);
  assert.equal(bot.read().enabled, false);
  assert.deepEqual(box.actions, ['/api/whale']);
  await bot.setEnabled(true);
  assert.equal(box.enabled, true);
});
test('两种挂断顺序均按已结束，媒体先停的短暂间隔不泄漏字幕，不发送额外挂断', async (t) => {
  for (const mediaFirst of [true, false]) {
    const box = sandbox();
    let binding,
      closed = 0;
    const bot = await listen(t, box, {
      voice: async (o) => {
        binding = o;
        return {
          async close() {
            closed++;
          },
        };
      },
    });
    const state = box.open('voice');
    await until(() => bot.read().phase === 'voice');
    binding.update({ outgoing: true, captions: [{ role: 'peer', text: '再见' }] });
    if (!mediaFirst) state.status = 'ended';
    binding.onFailure();
    binding.onFailure();
    binding.update({ incoming: true, captions: [{ role: 'sender', text: '旧字幕' }] });
    assert.deepEqual(bot.read().captions, []);
    assert.equal(bot.read().incoming, false);
    if (mediaFirst) {
      await wait(165);
      state.status = 'ended';
    }
    await until(() => box.events.includes('ended'));
    assert.ok(!box.events.includes('failed'));
    assert.equal(bot.read().phase, 'ended');
    assert.equal(closed, 1);
    assert.ok(!box.actions.includes('end'));
    await bot.close();
  }
});
test('媒体真正中断，服务端始终处于已同意才显示失败，旧错误不影响新轮', async (t) => {
  const box = sandbox();
  let binding;
  const bot = await listen(t, box, {
    voice: async (o) => {
      binding = o;
      return { async close() {} };
    },
  });
  box.open('voice');
  await until(() => bot.read().phase === 'voice');
  binding.onFailure();
  await until(() => box.events.includes('failed'));
  assert.equal(bot.read().phase, 'error');
  assert.equal(box.actions.filter((x) => x === 'end').length, 1);
  box.open();
  await until(() => box.sends.length === 1);
  binding.onFailure();
  assert.equal(bot.read().phase, 'text');
});
test('核对旧挂断期间关闭接收或换轮，迟到状态不得关闭新会话', async (t) => {
  const box = sandbox();
  let binding;
  const bot = await listen(t, box, {
    voice: async (o) => {
      binding = o;
      return { async close() {} };
    },
  });
  box.open('voice');
  await until(() => bot.read().phase === 'voice');
  binding.onFailure();
  await bot.setEnabled(false);
  assert.ok(binding.signal.aborted);
  await bot.setEnabled(true);
  box.open();
  await until(() => box.sends.length === 1);
  await wait(175);
  assert.deepEqual(box.sends, ['很高兴遇到你！']);
  assert.equal(bot.read().phase, 'text');
  assert.ok(!box.events.includes('failed'));
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLensApi } from '../agent/pages/meet/api.js';
import { createLens } from '../agent/pages/meet/lens.js';
import { rehearsal } from '../lens-preview/rehearsal.mjs';
import { createInvitation } from '../agent/pages/meet/encounter.js';
import { createVoicePorts, remoteMeter } from '../agent/pages/meet/speech.js';
import { createHttpVoiceBackend } from '../agent/lib/agora-aiui/http-backend.js';

const config = {
  role: 'sender',
  synthetic: false,
  url: 'https://lens.invalid',
  authorization: 'Bearer fixture',
};
const account = 'aiui-69b93003-4fac-434a-9c1d-112466c5bb29';
const connection = {
  baseURL: 'https://whip.invalid',
  channel: 'offline',
  token: 'fixture-only',
  uid: account,
};
const response = (body, status = 200) => new Response(JSON.stringify(body), { status });
const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

// Only OS and wire boundaries are replaced. Exercise the app's own session,
// analyser, consent checks, WHIP options and HTTP reservation code end to end.
function media(t, { amplitude = 0, deny = false } = {}) {
  const trace = [],
    nodes = [],
    endpoints = [];
  const track = Object.assign(new EventTarget(), {
    readyState: 'live',
    kind: 'audio',
    stop() {
      this.readyState = 'ended';
      trace.push('mic-stop');
    },
  });
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  function install(key, value) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => (old ? Object.defineProperty(globalThis, key, old) : delete globalThis[key]));
  }
  install('navigator', {
    mediaDevices: {
      async getUserMedia(options) {
        assert.ok(options.audio && !options.video);
        trace.push('mic');
        if (deny) throw Error('denied');
        return stream;
      },
    },
  });
  class Node {
    gain = {};
    constructor(kind) {
      this.kind = kind;
      nodes.push(this);
    }
    connect(node) {
      this.next = node;
    }
    disconnect() {
      this.next = null;
      this.closed = true;
    }
    getFloatTimeDomainData(buffer) {
      // A loud local microphone must never create remote playback evidence.
      buffer.fill(this.kind === 'remote' ? amplitude : 0.6);
    }
  }
  class Audio extends EventTarget {
    state = 'suspended';
    destination = {};
    async resume() {
      this.state = 'running';
    }
    createAnalyser() {
      return new Node(this.local ? 'remote' : (this.local = 'local'));
    }
    createGain() {
      return new Node('gain');
    }
    createMediaStreamSource(input) {
      return new Node(input === stream ? 'microphone' : 'speaker');
    }
    async close() {
      trace.push('audio-close');
      this.state = 'closed';
    }
  }
  install('AudioContext', Audio);
  class Whip {
    peerConnection = new EventTarget();
    constructor(url, options) {
      endpoints.push({ url, options });
      this.peerConnection.addTransceiver = (audio, opts) => {
        assert.equal(audio, track);
        assert.equal(opts.direction, 'sendrecv');
      };
    }
    async connect() {
      trace.push('connect');
    }
    async waitForConnection() {
      this.peerConnection.connectionState = 'connected';
      this.peerConnection.dispatchEvent(
        Object.assign(new Event('track'), {
          track: { kind: 'audio' },
          streams: [{}],
        }),
      );
    }
    async close() {
      trace.push('whip-close');
    }
  }
  install('WHIPSession', Whip);
  return { trace, nodes, endpoints, track };
}

test('R2.6 独立问答、改名与写信听写、语聊领票经真实语音库遇到偏好 403 时均不打开麦克风', async (t) => {
  const { trace, endpoints } = media(t);
  const attempts = [];
  const reject = async (url) => {
    attempts.push(new URL(url).pathname);
    return response({ error: 'onboarding_required' }, 403);
  };
  for (const path of ['assistant', 'id', 'letter', 'peer']) {
    const r = rehearsal(createLens, { mode: 'nearby' });
    t.after(() => r.app.hide());
    Object.assign(
      r.voice,
      createVoicePorts(config, {
        runtime: silentRuntime([]),
        backend: (options) => createHttpVoiceBackend({ ...options, fetch: reject }),
      }),
    );
    r.api.media = createLensApi(config, reject).media;
    if (path === 'peer') {
      await r.jump('invite');
      await r.clock.advance(2800);
      assert.equal(r.app.view().phase, 'approved');
      await r.press('Enter');
    } else if (path === 'letter') {
      await r.jump('letter');
      await r.press('ArrowDown');
      await r.press('Enter');
    } else if (path === 'id') {
      await r.jump('profile');
      await r.select(0);
      await r.press('Enter');
    } else await r.jump('solo');
    await flush();
    assert.equal(r.app.view().phase, 'preference', path);
    assert.equal(r.app.view().first, true);
    r.app.hide();
    assert.equal(r.clock.pending(), 0);
  }
  assert.deepEqual(attempts, [
    '/voice/sessions',
    '/dictate/id/voice/sessions',
    '/dictate/text/voice/sessions',
    '/api/encounter/media',
  ]);
  assert.equal(trace.includes('mic'), false);
  assert.equal(endpoints.length, 0);
});

test('R2.6 语音预约仅为明确的偏好 403 开启引导，其他拒绝与格式错误保持原错误', async () => {
  for (const [status, body, code] of [
    [403, { error: 'onboarding_required' }, 'ONBOARDING_REQUIRED'],
    [401, { error: 'onboarding_required' }, 'BACKEND'],
    [403, { error: 'origin' }, 'BACKEND'],
    [403, null, 'BACKEND'],
  ]) {
    const service = createHttpVoiceBackend({
      baseURL: config.url,
      authorization: config.authorization,
      fetch: async () => (body ? response(body, status) : new Response('malformed', { status })),
    });
    await assert.rejects(service.createSession({ captionMode: 'relay', moment: 'none' }), { code });
  }
});

for (const uid of [account, 21001]) {
  test('2-04 R1.4 本人同意后单独加入，语聊 WHIP 原样传递 ' + typeof uid + ' UID', async (t) => {
    const { trace, endpoints, track, nodes } = media(t);
    const time = 1800000000000;
    let poll, result;
    const calls = [];
    const clock = {
      now: () => time,
      setTimeout(fn, ms) {
        if (ms === 900) poll = fn;
        return 1;
      },
      clearTimeout() {},
    };
    const api = createLensApi(config, async (url, opts) => {
      const data = opts.body && JSON.parse(opts.body);
      assert.equal(opts.headers.Authorization, config.authorization);
      assert.ok(!('X-Jingyu-Moment' in opts.headers));
      calls.push(data?.action || (url.endsWith('/media') ? 'media' : 'poll'));
      if (url.endsWith('/media')) {
        assert.deepEqual(data, { id: 'invite' });
        return response({ mode: 'agora', connection: { ...connection, uid } });
      }
      assert.ok(url.endsWith('/api/encounter'));
      return response({
        id: 'invite',
        mode: 'agora',
        kind: 'voice',
        messages: [],
        expiresAt: time + 30000,
        status: data ? 'pending' : 'accepted',
        revision: data ? 1 : 2,
      });
    });
    const scope = createInvitation({
      api,
      clock,
      kind: 'voice',
      matchId: 'pair',
      onFrame: (frame) => {
        result = frame;
      },
      onEnd: assert.fail,
    });
    t.after(() => scope.close());
    await scope.start();
    assert.equal(result.status, 'pending');
    await assert.rejects(scope.media(), /expired/);
    await poll();
    assert.equal(result.status, 'accepted');
    assert.deepEqual(calls, ['invite', 'poll']);
    assert.deepEqual(trace, []);
    const room = createVoicePorts(config, { backend: assert.fail }).chat(
      ({ signal }) => scope.media(signal),
      { state() {} },
    );
    t.after(() => room.stop());
    await room.start();
    assert.deepEqual(calls, ['invite', 'poll', 'media']);
    assert.equal(endpoints.length, 1);
    const { url, options } = endpoints[0];
    const expected =
      typeof uid === 'string' ? 'stringuid=' + account : 'stringuid=aiui-21001&Uid=21001';
    assert.equal(url, connection.baseURL + '/pub/offline?' + expected + '&duplex=true');
    assert.equal(new URL(url).searchParams.has('Uid'), typeof uid !== 'string');
    assert.equal(options.mediaMode, 'duplex');
    assert.equal(await options.authorization(), 'Bearer fixture-only');
    assert.deepEqual(trace, ['mic', 'connect']);
    const done = room.stop();
    assert.equal(track.readyState, 'ended');
    assert.ok(nodes.every((n) => n.closed));
    await done;
    scope.close();
    await flush();
    assert.equal(calls.at(-1), 'end');
  });
}

function relay(messages, requestLog, { fallback = false } = {}) {
  return (options) =>
    createHttpVoiceBackend({
      ...options,
      fetch: async (url, opts) => {
        assert.equal(opts.headers.Authorization, config.authorization);
        assert.equal(opts.method, 'POST');
        const path = url.slice(config.url.length);
        requestLog.push({ path, ...opts });
        if (path.endsWith('/voice/sessions')) {
          if (fallback && opts.body) return response({ error: 'INVALID_SESSION_OPTIONS' }, 400);
          return response({
            id: 'talk',
            ...(fallback ? {} : { captionMode: 'relay' }),
            whip: { ...connection, tokenExpiresAt: Date.now() + 120000 },
          });
        }
        if (path.endsWith('/start')) return response({ agent: 'running' });
        if (path.endsWith('/stop')) return response({ stopped: true });
        if (path.includes('/captions?')) {
          return response({ status: 'connected', revision: 1, messages: await messages });
        }
        throw Error('unexpected_path');
      },
    });
}

const receipt = { role: 'assistant', id: 'receipt:1', text: '已记下这次相遇。', status: 'final' };
const answer = { role: 'assistant', id: 'cloud', text: '可以先说声你好。', status: 'final' };
const wearer = { role: 'user', id: 'self', text: '记下这次相遇。', status: 'final' };
function silentRuntime(marks) {
  return {
    get speechSynthesis() {
      throw Error('must not initialize TTS');
    },
    get SpeechAudioPlayer() {
      throw Error('must not construct speech player');
    },
    fetch(url, opts) {
      assert.equal(opts.method, 'POST');
      assert.equal(opts.body, undefined);
      assert.equal(opts.redirect, 'error');
      assert.deepEqual(opts.headers, { Authorization: config.authorization });
      marks.push(url.split('/').at(-1));
      return Promise.resolve({});
    },
  };
}
for (const [moment, amplitude, messages] of [
  ['none', 0, [wearer, receipt]],
  ['personal-1', 0.06, [wearer, answer, receipt]],
  ['personal-batched', 0, [receipt, wearer, answer]],
  ['nearby-1', 0, [wearer, answer]],
]) {
  test('2-04 R1.2 / R1.3 助手 WHIP 回执、字幕与远端实际电平相互独立 ' + moment, async (t) => {
    const { nodes, trace, track, endpoints } = media(t, { amplitude });
    const marks = [],
      requests = [],
      captions = [],
      statuses = [];
    const call = createVoicePorts(config, {
      backend: relay(messages, requests),
      runtime: silentRuntime(marks),
    }).speech(
      'assistant',
      {
        state() {},
        fail: assert.fail,
        audioStatus: (v) => statuses.push(v),
        caption: (m) => captions.push(m),
      },
      { moment },
    );
    t.after(() => call.stop());
    await call.start();
    await flush();
    assert.equal(requests[0].path, '/voice/sessions');
    assert.equal(requests[0].headers['X-Jingyu-Moment'], moment);
    assert.deepEqual(JSON.parse(requests[0].body), { captionMode: 'relay' });
    assert.equal(endpoints.length, 1);
    assert.ok(endpoints[0].url.endsWith('?stringuid=' + account + '&duplex=true'));
    assert.equal(nodes.find((n) => n.kind === 'remote').next.gain.value, 1);
    assert.equal(nodes.find((n) => n.kind === 'speaker').next.kind, 'remote');
    assert.equal(captions[0].role, 'user');
    assert.equal(captions[0].text, wearer.text);
    assert.equal(captions.at(-1).role, messages.includes(answer) ? 'assistant' : 'receipt');
    if (messages.includes(answer)) assert.equal(captions.at(-1).text, answer.text);
    assert.equal(
      captions.filter((m) => m.role === 'receipt').length,
      Number(messages.includes(receipt)),
    );
    if (messages[0] === receipt)
      assert.deepEqual(
        captions.map((m) => m.role),
        ['user', 'receipt', 'assistant'],
      );
    assert.equal(marks.includes('answer'), messages.includes(answer));
    assert.equal(marks.includes('heard'), true);
    assert.equal(marks.includes('incoming'), amplitude > 0);
    assert.deepEqual(statuses, amplitude ? ['incoming'] : []);
    assert.ok(marks.includes('rtc'));
    assert.ok(marks.every((m) => ['rtc', 'incoming', 'answer', 'heard'].includes(m)));
    const stop = call.stop();
    assert.ok(nodes.every((n) => n.closed));
    assert.equal(track.readyState, 'ended');
    await stop;
    assert.ok(requests.slice(1).every((r) => !('X-Jingyu-Moment' in r.headers)));
    assert.equal(requests.filter((r) => r.path.endsWith('/stop')).length, 1);
    assert.ok(requests.every((r) => !r.url && !r.body?.includes(wearer.text)));
    assert.ok(trace.includes('audio-close'));
  });
}

test('2-04 静音、暂停、无电平、回执、迟到原声和停播时清理', () => {
  let value = -60,
    time = 0,
    next = 0;
  const tasks = new Map(),
    marks = [],
    statuses = [];
  const clock = {
    now: () => time,
    setTimeout(fn, delay) {
      tasks.set(++next, { fn, delay });
      return next;
    },
    clearTimeout(id) {
      tasks.delete(id);
    },
  };
  const meter = remoteMeter({
    voice: { getAudioLevels: () => ({ local: 0, remote: value }) },
    status: (v) => statuses.push(v),
    report: (code) => marks.push(code),
    clock,
  });
  const state = { media: 'connected', audio: 'running', speakerMuted: false, volume: 1 };
  meter.started();
  meter.answer(receipt);
  meter.answer({ ...answer, interrupted: true });
  assert.deepEqual(marks, []);
  assert.equal([...tasks.values()][0].delay, 9000);
  for (value of [-60, -48, NaN, Infinity]) meter.sample(state);
  value = -28;
  for (const patch of [
    { audio: 'suspended' },
    { speakerMuted: true },
    { volume: 0 },
    { media: 'connecting' },
  ])
    meter.sample({ ...state, ...patch });
  assert.deepEqual(marks, []);
  meter.answer(answer);
  meter.answer(answer);
  assert.deepEqual(marks, ['answer']);
  assert.equal(tasks.size, 1);
  const [alarm] = tasks.values();
  assert.equal(alarm.delay, 3500);
  tasks.clear();
  time += 3500;
  alarm.fn();
  assert.deepEqual(statuses, ['silent']);
  meter.sample(state);
  meter.sample(state);
  assert.deepEqual(statuses, ['silent', 'incoming']);
  assert.deepEqual(marks, ['answer', 'incoming']);
  time += 5000;
  meter.answer({ ...answer, id: 'later' });
  assert.equal(tasks.size, 1);
  meter.close();
  assert.equal(tasks.size, 0);
  meter.sample(state);
  meter.answer({ ...answer, id: 'late' });
  assert.deepEqual(marks, ['answer', 'incoming', 'answer']);
});

test('2-04 旧 relay 协商重试保留本轮标头，非法 scope 拒绝，听写和旧模拟不带标头', async () => {
  const requests = [];
  const backend = relay([], requests, { fallback: true })({
    baseURL: config.url,
    authorization: config.authorization,
  });
  await backend.createSession({ captionMode: 'relay', moment: 'personal-1' });
  assert.equal(requests.length, 2);
  assert.ok(requests.every((r) => r.headers['X-Jingyu-Moment'] === 'personal-1'));
  await assert.rejects(backend.createSession({ moment: 'x\r\ny' }));
  assert.equal(requests.length, 2);
  for (const [purpose, synthetic] of [
    ['id', false],
    ['text', false],
    ['assistant', true],
    ['assistant', undefined],
  ]) {
    let opts;
    const call = createVoicePorts(
      { ...config, synthetic },
      {
        backend: () => ({
          createSession: async (v) => {
            opts = v;
            return { id: 'talk', captionMode: 'relay' };
          },
          getCaptions: () => new Promise(() => {}),
        }),
        runtime: {},
        session: ({ backend }) =>
          Object.assign(new EventTarget(), {
            async start() {
              await backend.createSession({});
            },
            stop() {},
            setSpeakerMuted() {},
            getState: () => ({ lifecycle: 'running' }),
          }),
      },
    ).speech(purpose, { state() {} }, { moment: 'not-applicable' });
    await call.start();
    call.stop();
    assert.ok(!('moment' in opts));
  }
});

test('2-04 麦克风拒绝时释放会话，无云答复、无二次播放', async (t) => {
  const { trace } = media(t, { deny: true });
  const requests = [],
    marks = [];
  const call = createVoicePorts(config, {
    backend: relay([], requests),
    runtime: silentRuntime(marks),
  }).speech('assistant', { state() {}, fail: assert.fail, caption: assert.fail });
  t.after(() => call.stop());
  await assert.rejects(call.start(), { code: 'MICROPHONE' });
  await call.stop();
  assert.ok(trace.includes('audio-close'));
  assert.ok(!trace.includes('connect'));
  assert.equal(requests[0].headers['X-Jingyu-Moment'], 'none');
  assert.equal(requests.at(-1).path, '/voice/sessions/talk/stop');
  assert.deepEqual(marks, []);
});

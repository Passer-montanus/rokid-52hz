import { exampleClip } from '../lens-preview/sample.mjs';
import { createLens } from '../agent/pages/meet/lens.js';
import { createWhaleProfile } from '../server/whale-profile.mjs';
import { validateClip } from '../server/jingyu-clips.mjs';
import { validClip, FIRST_LETTER_MS, LEAP, SWIPES } from '../agent/pages/meet/model.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createVoicePorts } from '../agent/pages/meet/speech.js';
import { createLensApi } from '../agent/pages/meet/api.js';

const config = { url: 'https://sim.invalid', authorization: 'simulator' };
const flush = async () => {
  for (let i = 0; i < 16; i++) await Promise.resolve();
};
const fixtureConnection = {
  baseURL: 'https://whip.invalid',
  channel: 'offline',
  uid: 12,
  token: 'test-fixture',
};
function inject(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else delete globalThis[name];
  });
}
// Exercise the repository's own AgoraVoiceSession. Replace only the OS/WebRTC
// objects. No browser permission, capture hardware, credential or SDK network.
function mediaFixture(t, delay = false) {
  const capture = Promise.withResolvers(),
    calls = [],
    nodes = [];
  class Track extends EventTarget {
    readyState = 'live';
    kind = 'audio';
    stop() {
      this.readyState = 'ended';
      calls.push('track-stop');
    }
  }
  const track = new Track();
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] };
  inject(t, 'navigator', {
    mediaDevices: {
      getUserMedia: async (opts) => {
        assert.ok(opts.audio && !opts.video);
        calls.push('capture');
        return delay ? capture.promise : stream;
      },
    },
  });
  class Node {
    gain = {};
    constructor() {
      nodes.push(this);
    }
    disconnect() {
      this.stopped = true;
    }
    connect() {}
    getFloatTimeDomainData(data) {
      data.fill(0);
    }
  }
  class Audio extends EventTarget {
    state = 'suspended';
    destination = {};
    async resume() {
      this.state = 'running';
    }
    createGain() {
      return new Node();
    }
    createMediaStreamSource() {
      return new Node();
    }
    createAnalyser() {
      return new Node();
    }
    async close() {
      this.state = 'closed';
      calls.push('audio-close');
    }
  }
  inject(t, 'AudioContext', Audio);
  let pc;
  const negotiated = [];
  class Whip {
    constructor(url, opts) {
      calls.push('whip');
      assert.ok(
        url.startsWith('https://whip.invalid/pub/offline?') &&
          !url.includes(fixtureConnection.token),
      );
      assert.equal(opts.mediaMode, 'duplex');
      pc = new EventTarget();
      this.peerConnection = pc;
      pc.addTransceiver = (audio, options) => {
        negotiated.push(track.enabled);
        assert.equal(audio, track);
        assert.equal(options.direction, 'sendrecv');
        calls.push('sendrecv');
      };
    }
    async connect() {
      calls.push('connect');
    }
    async waitForConnection() {
      pc.connectionState = 'connected';
    }
    async close() {
      calls.push('whip-close');
    }
  }
  inject(t, 'WHIPSession', Whip);
  return { capture, calls, nodes, track, stream, negotiated, pc: () => pc };
}

test('2-06 真实会话封装和合成 WHIP，独立双工、停止上行、断开音频和连接', async (t) => {
  const media = mediaFixture(t);
  let last;
  const voice = createVoicePorts(config, {
    backend: () => assert.fail('peer should never start a managed agent'),
  });
  const room = voice.chat(
    async ({ signal }) => {
      assert.ok(!signal.aborted);
      media.calls.push('grant');
      return fixtureConnection;
    },
    {
      state: (s) => {
        last = s;
      },
    },
  );
  assert.deepEqual(media.calls, []);
  await room.start();
  assert.equal(last.lifecycle, 'running');
  assert.equal(last.media, 'connected');
  assert.deepEqual(media.calls, ['grant', 'whip', 'capture', 'sendrecv', 'connect']);
  const pc = media.pc();
  pc.connectionState = 'disconnected';
  pc.dispatchEvent(new Event('connectionstatechange'));
  assert.equal(last.media, 'disconnected');
  const done = room.stop();
  assert.equal(media.track.readyState, 'ended');
  await done;
  assert.equal(media.calls.filter((c) => c === 'whip-close').length, 1);
  assert.equal(media.calls.filter((c) => c === 'audio-close').length, 1);
  assert.ok(media.nodes.every((node) => node.stopped));
  room.stop();
  assert.equal(media.calls.filter((c) => c === 'track-stop').length, 1);
});

test('2-06 同意失效或离开后媒体许可才返回，全程不申请麦克风', async (t) => {
  const media = mediaFixture(t);
  const grant = Promise.withResolvers();
  const room = createVoicePorts(config).chat(() => grant.promise, { state() {} });
  const wait = assert.rejects(room.start());
  await flush();
  await room.stop();
  grant.resolve(fixtureConnection);
  await wait;
  await flush();
  assert.deepEqual(media.calls, ['audio-close']);
});

test('2-06 离开时系统仍在申请采音，迟到音轨也同步停止', async (t) => {
  const media = mediaFixture(t, true);
  const room = createVoicePorts(config).chat(() => fixtureConnection, { state() {} });
  const wait = assert.rejects(room.start());
  await flush();
  assert.ok(media.calls.includes('capture'));
  await room.stop();
  media.capture.resolve(media.stream);
  await flush();
  await wait;
  assert.equal(media.track.readyState, 'ended');
  assert.ok(!media.calls.includes('connect'));
});

test('2-03 / 2-06 ID、文字、问答分流，听写只取用户最终稿，问答不提交系统不可取消的 TTS', async (t) => {
  const media = mediaFixture(t);
  for (const purpose of ['id', 'text', 'assistant']) {
    media.track.readyState = 'live';
    let base,
      count = 0,
      bye = 0,
      final,
      caption,
      systemPlayback = 0;
    const history = [
      { id: '1', role: 'user', text: '模拟最终', status: 'final' },
      { id: '2', role: 'user', text: '模拟打断', status: 'final', interrupted: true },
      { id: '3', role: 'user', text: '模拟中间', status: 'in-progress' },
      { id: '4', role: 'assistant', text: '合成回复', status: 'final' },
    ];
    const backend = (opts) => {
      base = opts.baseURL;
      return {
        createSession: async (o) => {
          assert.equal(o.captionMode, 'relay');
          return { id: 'x', captionMode: 'relay', whip: fixtureConnection };
        },
        startAgent: async () => {},
        stopSession: async () => {
          bye++;
        },
        getCaptions: async () => {
          count++;
          return { messages: history, revision: 1, status: 'connected' };
        },
      };
    };
    const runtime = {
      speechSynthesis: { speak: () => systemPlayback++ },
      SpeechSynthesisUtterance: class {},
      fetch: async (_, options) => {
        assert.ok(!options.body);
        return {};
      },
    };
    const call = createVoicePorts(config, { runtime, backend }).speech(purpose, {
      state() {},
      final: (value) => {
        final = value;
      },
      caption: (message) => {
        caption = message;
      },
      fail: () => assert.fail('unexpected failure'),
    });
    await call.start();
    await flush();
    await call.stop();
    assert.equal(bye, 1);
    assert.equal(count, 1);
    assert.equal(systemPlayback, 0);
    assert.equal(media.track.readyState, 'ended');
    assert.equal(base, config.url + (purpose === 'assistant' ? '' : '/dictate/' + purpose));
    if (purpose === 'assistant') {
      assert.equal(final, undefined);
      assert.equal(caption.text, '合成回复');
    } else {
      assert.equal(final, '模拟最终');
      assert.equal(caption, undefined);
    }
  }
});

test('2-03 / 2-06 缺少听写服务时不采音，晚到最终稿不触发任何回调', async (t) => {
  const media = mediaFixture(t);
  const disabled = createVoicePorts(config, {
    backend: () => ({
      createSession: async () => {
        throw Error('service');
      },
      startAgent: async () => {},
      stopSession: async () => {},
    }),
  }).speech('id', { state() {} });
  await assert.rejects(disabled.start(), (e) => e.code === 'BACKEND');
  await disabled.stop();
  assert.ok(!media.calls.includes('capture'));
  const pending = Promise.withResolvers();
  let delivered = 0;
  const call = createVoicePorts(config, {
    backend: () => ({
      createSession: async () => ({ id: 'x', captionMode: 'relay', whip: fixtureConnection }),
      startAgent: async () => {},
      stopSession: async () => {},
      getCaptions: () => pending.promise,
    }),
  }).speech('text', {
    state() {},
    final() {
      delivered++;
    },
  });
  await call.start();
  await call.stop();
  pending.resolve({
    messages: [{ id: 'x', role: 'user', status: 'final', text: '过期' }],
    revision: 1,
    status: 'connected',
  });
  await flush();
  assert.equal(delivered, 0);
});

test('2-03 / 2-04 / 2-06 HTTP 双端固定角色、路径和请求体，错误不显示原始后端内容', async () => {
  const requests = [];
  const api = createLensApi(config, async (url, options) => {
    requests.push([url.slice(config.url.length), options]);
    return { ok: true, json: async () => ({ stage: '52hz', vision: true }) };
  });
  await api.profile();
  await api.save({ preference: 'any' });
  await api.ready();
  const bytes = new ArrayBuffer(8);
  await api.match(bytes);
  await api.encounter({ action: 'invite', matchId: 'm', kind: 'voice' });
  await api.encounter();
  await api.media('r');
  assert.deepEqual(
    requests.map(([url, opts]) => opts.method + ' ' + url),
    [
      'GET /api/whale',
      'POST /api/whale',
      'GET /api/ready',
      'POST /api/match',
      'POST /api/encounter',
      'GET /api/encounter',
      'POST /api/encounter/media',
    ],
  );
  for (const [, opts] of requests) {
    assert.equal(opts.headers.Authorization, config.authorization);
    assert.ok(!String(opts.body).includes('role'));
    assert.equal(opts.cache, 'no-store');
  }
  assert.equal(requests[3][1].body, bytes);
  assert.equal(requests[6][1].body, JSON.stringify({ id: 'r' }));
  for (const [status, code] of [
    [401, 'private'],
    [403, 'origin'],
    [410, 'expired'],
    [429, 'busy'],
    [504, 'timeout'],
  ]) {
    const rejected = createLensApi(config, async () => ({
      ok: false,
      status,
      json: async () => ({ error: 'private text' }),
    }));
    await assert.rejects(rejected.ready(), (e) => e.message === code);
  }
});

// Exercise the production lens, caption relay, managed Agora session and
// recorder together. Only WebRTC, OS and backend are synthetic.
function virtualMediaClock(t) {
  let now = 1750000000000,
    key = 0;
  const jobs = new Map();
  const set = (fn, ms, repeat = false) => {
    const id = key++;
    jobs.set(id, { fn, at: now + ms, period: repeat ? ms : 0 });
    return id;
  };
  const clear = (id) => {
    assert.ok(Number.isInteger(id));
    jobs.delete(id);
  };
  for (const [name, fn] of Object.entries({
    setTimeout: set,
    clearTimeout: clear,
    setInterval: (fn, ms) => set(fn, ms, true),
    clearInterval: clear,
  }))
    inject(t, name, fn);
  t.mock.method(Date, 'now', () => now);
  const settle = async () => {
    await flush();
    await flush();
    await flush();
  };
  return {
    now: () => now,
    setTimeout: set,
    clearTimeout: clear,
    size: () => jobs.size,
    settle,
    async step(ms) {
      await settle();
      const end = now + ms;
      while (jobs.size) {
        const [id, job] = Array.from(jobs.entries()).sort((a, b) => a[1].at - b[1].at)[0];
        if (job.at > end) break;
        now = job.at;
        if (job.period) job.at += job.period;
        else jobs.delete(id);
        job.fn();
        await settle();
      }
      now = end;
      await settle();
    },
  };
}
async function microphoneCase(t, { attach = true, mode = 'good' } = {}) {
  const media = mediaFixture(t, mode === 'permission');
  if (mode === 'poll') media.track.addEventListener = undefined;
  const clock = virtualMediaClock(t),
    trace = [],
    gate = Promise.withResolvers(),
    captions = Promise.withResolvers(),
    encoding = Promise.withResolvers(),
    requests = [],
    recordings = [];
  class Recorder {
    static isTypeSupported(kind) {
      return kind === 'audio/wav' && mode !== 'unsupported';
    }
    constructor(stream, options) {
      recordings.push(this);
      assert.equal(stream, media.stream);
      assert.equal(options.mimeType, 'audio/wav');
      this.state = 'inactive';
    }
    start() {
      this.state = 'recording';
      trace.push('record');
    }
    stop() {
      assert.equal(media.track.readyState, 'live');
      this.state = 'inactive';
      trace.push('seal');
      if (mode === 'noevent') return;
      const bytes = exampleClip(mode === 'over' ? 80001 : 80000);
      const data = {
        size: bytes.byteLength,
        arrayBuffer: () => (mode === 'encode' ? encoding.promise : Promise.resolve(bytes)),
      };
      this.ondataavailable?.({ data });
      this.onstop?.();
    }
  }
  const backend = () => ({
    createSession: async () => ({ id: 'mock', captionMode: 'relay', whip: fixtureConnection }),
    startAgent: async () => {
      trace.push('connecting');
      await gate.promise;
    },
    getCaptions: async () => captions.promise,
    stopSession: async () => {
      trace.push('release');
    },
  });
  const voice = createVoicePorts(config, { backend, runtime: { MediaRecorder: Recorder } });
  const profile = createWhaleProfile({ seed: 'first-letter', now: clock.now });
  profile.update({ preference: 'any' });
  const api = {
    ready: async () => true,
    profile: async () => profile.snapshot(),
    capture: async () => new ArrayBuffer(12),
    match: async () => ({
      state: 'found',
      w: 640,
      h: 480,
      mask: [
        [20, 50],
        [20, 51],
      ],
      boxes: [[0.1, 0.2, 0.2, 0.6]],
      lock: 0,
      score: 96,
      matchId: 'round',
      expiresAt: clock.now() + 90000,
    }),
    compose: async (body) => {
      requests.push(body.action);
      throw Error('unexpected');
    },
    encounter: async (body) => {
      requests.push(body.action);
      throw Error('unexpected');
    },
  };
  const app = createLens({ voice, api, clock });
  const press = async (code, ms = 255) => {
    await clock.step(ms);
    app.press(code);
    await clock.settle();
  };
  const E = 'Enter',
    D = 'ArrowDown',
    U = 'ArrowUp';
  app.open();
  await press(E);
  await clock.step(900);
  for (let i = 0; i < SWIPES; i++) await press(i % 2 ? D : U, 140);
  await clock.step(LEAP.end);
  await press(E);
  await press(attach ? U : D);
  await press(E);
  assert.equal(app.view().phase, 'dictate');
  const ready = async () => {
    gate.resolve();
    await clock.settle();
  };
  const final = async () => {
    captions.resolve({
      revision: 2,
      status: 'connected',
      messages: [
        { role: 'user', text: '还没说完', status: 'in-progress' },
        { role: 'user', text: '打断', status: 'final', interrupted: true },
        { role: 'assistant', text: '不是本人', status: 'final' },
        { role: 'user', text: '第一句👩‍🚀', status: 'final' },
        { role: 'user', text: '第二句', status: 'final' },
      ],
    });
    await clock.settle();
  };
  const finish = async () => {
    app.hide();
    await clock.settle();
    assert.equal(media.track.readyState, 'ended');
    assert.equal(media.calls.filter((x) => x === 'capture').length, 1);
    assert.equal(media.calls.filter((x) => x === 'track-stop').length, 1);
    assert.deepEqual(requests, []);
    assert.equal(clock.size(), 0);
  };
  return { app, media, clock, trace, requests, recordings, ready, press, final, finish, encoding };
}

for (const attach of [false, true]) {
  for (const early of [false, true]) {
    test(
      '2-18 / 2-23 合成音轨，握手不上行、单轨、首句、截止和清理 ' +
        (attach ? '附声' : '文字') +
        (early ? '早停' : '到点'),
      async (t) => {
        const f = await microphoneCase(t, { attach });
        const { app, media, clock, trace, recordings } = f;
        assert.deepEqual(media.negotiated, [false]);
        assert.ok(trace.includes('connecting'));
        await clock.step(2200);
        assert.equal(media.track.enabled, false);
        assert.equal(app.view().inputAt, undefined);
        assert.equal(recordings.length, 0);
        await f.ready();
        assert.equal(media.track.enabled, true);
        assert.equal(app.view().inputAt, clock.now());
        assert.equal(recordings.length, attach ? 1 : 0);
        await clock.step(early ? 860 : FIRST_LETTER_MS - 1);
        assert.equal(media.track.readyState, 'live');
        assert.equal(media.track.enabled, true);
        if (attach) assert.equal(recordings[0].state, 'recording');
        if (!early) {
          await clock.step(1);
          assert.equal(media.track.readyState, 'ended');
          assert.equal(media.track.enabled, false);
          assert.equal(app.view().finalizing, true);
          if (attach) assert.equal(recordings[0].state, 'inactive');
          assert.equal(trace.includes('release'), false);
          await clock.step(625);
        }
        await f.final();
        assert.equal(media.track.readyState, 'ended');
        assert.equal(media.track.enabled, false);
        assert.equal(app.view().phase, 'review');
        assert.equal(app.view().draft, '第一句👩‍🚀');
        assert.equal(app.view().hasVoice, attach);
        assert.equal(trace.filter((x) => x === 'seal').length, attach ? 1 : 0);
        assert.equal(trace.filter((x) => x === 'release').length, 1);
        await clock.step(14000);
        assert.equal(app.view().phase, 'review');
        await f.finish();
      },
    );
  }
}

for (const mode of ['permission', 'encode', 'over', 'unsupported', 'noevent', 'poll']) {
  test('2-18 / 2-23 录音边界及迟到清理 ' + mode, async (t) => {
    const f = await microphoneCase(t, { mode });
    if (mode === 'permission') {
      f.app.hide();
      f.media.capture.resolve(f.media.stream);
      await f.clock.settle();
      assert.equal(f.recordings.length, 0);
      assert.equal(f.media.negotiated.length, 0);
    } else {
      await f.ready();
      if (mode === 'poll') {
        await f.clock.step(FIRST_LETTER_MS + 1100);
        assert.equal(f.app.view().finalizing, true);
        await f.final();
        assert.equal(f.app.view().phase, 'review');
      } else {
        await f.final();
        if (mode === 'encode') {
          f.app.hide();
          const bytes = exampleClip();
          f.encoding.resolve(bytes);
          await f.clock.settle();
          assert.ok(!new Uint8Array(bytes).some(Boolean));
        } else {
          if (mode === 'noevent') await f.clock.step(1300);
          assert.equal(f.app.view().phase, 'clipError');
          assert.equal(f.app.view().canRetry, false);
          await f.press('ArrowUp');
          assert.equal(f.app.view().phase, 'review');
          assert.equal(f.app.view().hasVoice, false);
        }
      }
    }
    await f.finish();
  });
}

test('2-18 二进制 WAV 用独立草稿头，不混进 JSON。评级、拦截、送达不可用逐码对齐', async () => {
  const requests = [];
  const api = createLensApi(config, async (url, options) => {
    requests.push([url.slice(config.url.length), options]);
    return { ok: true, json: async () => ({ ok: true }) };
  });
  const controller = new AbortController();
  const sample = exampleClip();
  await api.compose({ action: 'suggest', matchId: 'this-round' }, controller.signal);
  await api.compose({ action: 'prepare', matchId: 'this-round', text: '你好' }, controller.signal);
  await api.attachVoice('this-draft', sample, controller.signal);
  const receipt = {
    action: 'deliver',
    matchId: 'this-round',
    draftId: 'this-draft',
    gesture: 'pat',
    clientId: 'one',
    hasVoice: true,
  };
  await api.encounter(receipt, controller.signal);
  assert.deepEqual(
    requests.map((pair) => pair[0]),
    ['/api/encounter/compose', '/api/encounter/compose', '/api/encounter/clip', '/api/encounter'],
  );
  const clip = requests[2][1];
  assert.equal(clip.headers['Content-Type'], 'audio/wav');
  assert.equal(clip.headers['X-Jingyu-Draft'], 'this-draft');
  assert.equal(clip.body, sample);
  assert.equal(clip.signal, controller.signal);
  assert.equal(clip.cache, 'no-store');
  assert.equal(clip.redirect, 'error');
  assert.equal(clip.credentials, 'omit');
  assert.deepEqual(JSON.parse(requests[3][1].body), receipt);
  for (const error of [
    'content_rejected',
    'invalid_rating',
    'delivery_unavailable',
    'invalid_clip',
    'clip_unavailable',
    'compose_unavailable',
  ]) {
    const failed = createLensApi(config, async () => ({
      ok: false,
      status: error === 'delivery_unavailable' ? 503 : 422,
      json: async () => ({ error, debug: '这个字段不能显示' }),
    }));
    await assert.rejects(failed.encounter(receipt), (e) => e.message === error);
  }
});

test('2-18 / 2-23 镜片与服务对 WAV 长度、采样、通道、完整块、格式和填充独立校验', () => {
  function compare(bytes, expected) {
    assert.equal(validClip(bytes), expected);
    const serverCheck = () => validateClip(Buffer.from(bytes));
    if (expected) assert.doesNotThrow(serverCheck);
    else assert.throws(serverCheck);
  }
  compare(exampleClip(80000), true);
  compare(exampleClip(80001), false);
  compare(exampleClip(0), false);
  compare(exampleClip(100, 7999), false);
  compare(exampleClip(100, 96000), true);
  compare(exampleClip(100, 96001), false);
  const good = exampleClip();
  for (const index of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const invalid = good.slice();
    new Uint8Array(invalid)[index] ^= 0x44;
    compare(invalid, false);
  }
  const extended = new Uint8Array(good.byteLength + 2);
  extended.set(new Uint8Array(good, 0, 36));
  extended.set(new Uint8Array(good, 36), 38);
  new DataView(extended.buffer).setUint32(4, extended.length - 8, true);
  extended[16] = 18;
  compare(extended.buffer, true);
  extended[36] = 1;
  compare(extended.buffer, false);
  const odd = exampleClip(1),
    view = new DataView(odd);
  view.setUint16(34, 8, true);
  view.setUint16(32, 1, true);
  view.setUint32(28, 8000, true);
  view.setUint32(40, 1, true);
  compare(odd, true);
  view.setUint32(4, odd.byteLength - 9, true);
  compare(odd.slice(0, -1), false);
  const giant = exampleClip(1048575, 96000),
    v = new DataView(giant);
  v.setUint16(22, 2, true);
  v.setUint16(32, 4, true);
  v.setUint32(28, 384000, true);
  compare(giant, false);
});

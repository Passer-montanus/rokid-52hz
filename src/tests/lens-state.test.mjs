import { exampleClip } from '../lens-preview/sample.mjs';
import { validClip, FIRST_LETTER_MS, FINAL_GRACE_MS } from '../agent/pages/meet/model.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLens, messagePages } from '../agent/pages/meet/lens.js';
import {
  chargeRule,
  chargeKeys,
  LEAP,
  SWIPES,
  SWIPE_WINDOW,
  DEFAULT_CHARGE_LEVEL,
  readMatch,
  readProfile,
  stroke,
  readBand,
  spokenName,
} from '../agent/pages/meet/model.js';
import { hintOpacity, chargeState } from '../agent/pages/meet/paint.js';
import { mapBox, photoSize, viewport } from '../agent/pages/meet/geometry.js';

const flush = async () => {
  for (let i = 0; i < 14; i++) await Promise.resolve();
};
function virtualClock() {
  let ms = 1741000000000,
    seq = 0;
  const timers = new Map();
  const clock = {
    now: () => ms,
    setTimeout(f, t) {
      timers.set(++seq, { time: ms + t, f });
      return seq;
    },
    clearTimeout: (id) => {
      assert.ok(Number.isInteger(id), 'Ink requires an integer timer handle');
      timers.delete(id);
    },
    size: () => timers.size,
    async step(delta) {
      const end = ms + delta;
      await flush();
      for (;;) {
        const next = Array.from(timers.entries()).sort((a, b) => a[1].time - b[1].time)[0];
        if (!next || next[1].time > end) break;
        timers.delete(next[0]);
        ms = next[1].time;
        next[1].f();
        await flush();
      }
      ms = end;
      await flush();
    },
  };
  return clock;
}
const tap = 'Enter',
  up = 'ArrowUp',
  down = 'ArrowDown',
  back = 'Backspace';

async function fixture({ first = false, muted = false, cloud = false } = {}) {
  const clock = virtualClock(),
    trace = [],
    actions = [],
    calls = [];
  const settings = {
    onboarded: !first,
    userId: '小鲸1234',
    preference: first ? null : 'any',
    threshold: 90,
  };
  const snapshot = () => ({
    source: 'simulated',
    sampledAt: clock.now(),
    settings: { ...settings },
    live: { heartRateBpm: 70 + ((clock.now() / 1000) % 10), steps: 1240 },
    portrait: {
      days: 28,
      frequencyHz: 51.48,
      sleepHours: 7.2,
      restingBpm: 65.2,
      trendHz: [51, 51.4, 51.48],
    },
  });
  const found = () => ({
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
  });
  let peer, prepared, sent;
  const writes = [],
    clips = [];
  const api = {
    compose: async (body, signal) => {
      assert.ok(!signal.aborted);
      writes.push({ ...body });
      if (body.action === 'suggest')
        return {
          source: 'local',
          questions: ['你喜欢海边的落日吗？', '想去哪里散步？', '最近常听什么歌？'],
        };
      assert.equal(body.action, 'prepare');
      prepared = body.text;
      return {
        source: 'local',
        draftId: 'draft-' + writes.length,
        rating: 'friendly',
        expiresAt: clock.now() + 45000,
      };
    },
    attachVoice: async (draftId, bytes, signal) => {
      assert.ok(!signal.aborted);
      clips.push({ draftId, bytes });
      return { ok: true };
    },
    profile: async () => {
      trace.push('read');
      return snapshot();
    },
    ready: async () => {
      trace.push('check');
      return true;
    },
    capture: async (signal, alt) => {
      trace.push(alt ? 'alt' : 'photo');
      return new ArrayBuffer(12);
    },
    match: async () => {
      trace.push('upload');
      return found();
    },
    save: async (fields) => {
      trace.push('save');
      Object.assign(settings, fields);
      settings.onboarded = settings.preference !== null;
      return snapshot();
    },
    encounter: async (command, signal) => {
      if (signal?.aborted) throw Error('cancelled');
      if (!command) {
        trace.push('heartbeat');
        return structuredClone(peer);
      }
      actions.push(command);
      if (command.action === 'invite')
        peer = {
          id: 'pair',
          kind: command.kind,
          mode: cloud ? 'agora' : 'local',
          revision: 1,
          status: 'pending',
          expiresAt: clock.now() + 30000,
          messages: [],
        };
      if (command.action === 'deliver') {
        sent = {
          from: 'sender',
          text: prepared,
          clientId: command.clientId,
          gesture: command.gesture,
          ...(command.hasVoice ? { hasVoice: true } : {}),
        };
        peer = {
          id: 'pair',
          kind: 'text',
          status: 'unread',
          from: settings.userId,
          revision: 1,
          mode: cloud ? 'agora' : 'local',
          expiresAt: clock.now() + 90000,
          messages: [],
          preview: { rating: 'friendly' },
        };
      }
      if (command.action === 'send') {
        peer.messages.push({ text: command.text, clientId: command.clientId, from: 'sender' });
        peer.revision++;
      }
      return structuredClone(peer);
    },
    media: async () => {
      trace.push('media');
      return cloud
        ? {
            mode: 'agora',
            connection: {
              channel: 'test',
              uid: 21,
              token: 'synthetic',
              baseURL: 'https://example.invalid',
            },
          }
        : { mode: 'local' };
    },
  };
  const voice = {
    speech(purpose, events, options = {}) {
      const call = {
        events,
        options,
        purpose,
        start: async () => {
          trace.push('voice');
          events.state({ lifecycle: 'running', media: 'connected' });
          if (options.firstLetter) events.inputReady();
        },
        stopInput: () => trace.push('input-stop'),
        stop: () => trace.push('stop'),
        resume: async () => trace.push('resume'),
      };
      calls.push(call);
      return call;
    },
    chat(connection, events) {
      const call = voice.speech('peer', events);
      call.start = async () => {
        await connection({});
        trace.push('mic');
        events.state({ lifecycle: 'running', media: 'connected' });
      };
      return call;
    },
  };
  const sound = {
    play(name) {
      if (muted) throw Error('silent');
      trace.push(name);
    },
    stop() {
      trace.push('silence');
    },
  };
  const app = createLens({ api, voice, clock, sound, exit: () => trace.push('exit') });
  const view = () => app.view(),
    phase = () => view().phase;
  async function key(code, delta = 260) {
    await clock.step(delta);
    app.press(code);
    await flush();
  }
  async function go(...keys) {
    for (const code of keys) await key(code);
  }
  async function match() {
    await key(tap);
    await clock.step(900);
    assert.equal(phase(), 'found');
  }
  async function charge(gap = 140) {
    const total = chargeRule(view().match?.chargeLevel).swipes;
    for (let i = 0; i < total; i++) await key(i % 2 ? down : up, gap);
  }
  async function menu() {
    await match();
    await charge();
    await clock.step(LEAP.end);
    assert.equal(phase(), 'interact');
  }
  async function writeQuestion() {
    await go(tap, tap, tap, tap, down);
    assert.equal(phase(), 'confirmLetter');
  }
  async function deliverQuestion() {
    await menu();
    await writeQuestion();
    await key(tap);
    assert.equal(phase(), 'unread');
  }
  async function inviteVoice() {
    await menu();
    await go(down, tap);
    assert.equal(phase(), 'pending');
  }
  async function accept() {
    peer.status = 'accepted';
    if (peer.kind === 'text') {
      peer.messages = [sent];
      delete peer.preview;
    }
    peer.revision++;
    peer.expiresAt = clock.now() + 90000;
    await clock.step(910);
  }
  const count = (name) => trace.filter((t) => t === name).length;
  app.open();
  await flush();
  return {
    app,
    api,
    voice,
    sound,
    trace,
    actions,
    calls,
    clock,
    key,
    go,
    phase,
    view,
    match,
    charge,
    menu,
    deliverQuestion,
    inviteVoice,
    writeQuestion,
    writes,
    clips,
    accept,
    count,
    settings,
    found,
    snapshot,
    peer: () => peer,
    last: () => calls.at(-1),
  };
}

test('2-01 首帧后 2000 ms 进故事、5000 ms 滚选可操作，未完成不跳过，不拍照不开麦', async () => {
  const f = await fixture({ first: true });
  assert.equal(f.phase(), 'intro');
  assert.equal(f.count('intro'), 1);
  await f.clock.step(1999);
  assert.equal(f.phase(), 'intro');
  await f.clock.step(1);
  assert.equal(f.phase(), 'story');
  await f.clock.step(2999);
  assert.equal(f.phase(), 'story');
  await f.clock.step(1);
  assert.equal(f.phase(), 'preference');
  assert.equal(f.count('silence'), 1);
  assert.equal(f.view().cursor, 1);
  f.app.press(down);
  assert.equal(f.view().cursor, 2);
  f.app.hide();
  assert.equal(f.clock.size(), 0);
  f.app.open();
  await flush();
  assert.equal(f.phase(), 'intro');
  await f.clock.step(2100);
  f.app.hide();
  await f.clock.step(4000);
  assert.equal(f.phase(), 'hidden');
  assert.equal(f.clock.size(), 0);
  for (const what of ['photo', 'upload', 'voice', 'save']) assert.equal(f.count(what), 0);
});
for (const elapsed of [300, 2300, 4999]) {
  test('2-01 跳过 ' + elapsed + ' ms，停乐、同一手势不误选，新一次轻点不被吞', async () => {
    const f = await fixture({ first: true });
    await f.key(tap, elapsed);
    f.app.press(tap, 'tap');
    f.app.press(tap);
    assert.equal(f.phase(), 'preference');
    assert.equal(f.count('save'), 0);
    assert.equal(f.count('silence'), 1);
    assert.equal(f.clock.size(), 0);
    await f.key(tap, 145);
    assert.equal(f.phase(), 'preference');
    assert.equal(f.count('save'), 0);
    await f.key(tap, 95);
    assert.equal(f.phase(), 'welcome');
    assert.equal(f.settings.preference, 'any');
    assert.equal(f.count('save'), 1);
    await f.clock.step(1999);
    assert.equal(f.phase(), 'welcome');
    await f.clock.step(1);
    assert.equal(f.phase(), 'ready');
    f.app.hide();
    f.app.open();
    await flush();
    assert.equal(f.phase(), 'ready');
  });
}
test('2-01 静音不阻塞，不限一次提交，失败保留首次，成功再开到首页', async () => {
  const f = await fixture({ first: true, muted: true });
  const save = f.api.save;
  f.api.save = async () => {
    throw Error('settings_unavailable');
  };
  await f.key(tap);
  assert.equal(f.phase(), 'preference');
  assert.equal(f.view().cursor, 1);
  assert.equal(f.count('save'), 0);
  await f.key(tap);
  assert.equal(f.phase(), 'saveError');
  assert.equal(f.settings.onboarded, false);
  f.app.hide();
  f.app.open();
  await flush();
  assert.equal(f.phase(), 'intro');
  f.api.save = save;
  await f.go(tap, tap);
  assert.equal(f.phase(), 'welcome');
  assert.equal(f.settings.preference, 'any');
  await f.key(tap);
  assert.equal(f.phase(), 'ready');
  assert.equal(f.count('photo'), 0);
});
test('2-02 数据新鲜度、断联去旧值、重连不触发拍摄或采音、后台停止刷新', async () => {
  const f = await fixture();
  assert.equal(f.view().sample.band, null);
  const before = f.view().sample.sampledAt;
  await f.key(up);
  assert.equal(f.phase(), 'data');
  await f.clock.step(5000);
  assert.ok(f.view().sample.sampledAt > before);
  const read = f.api.profile;
  f.api.profile = async () => {
    throw Error('offline');
  };
  await f.clock.step(5000);
  assert.equal(f.view().sample, null);
  assert.equal(f.view().offline, true);
  f.api.profile = read;
  await f.clock.step(4000);
  assert.equal(f.view().offline, false);
  const empty = f.snapshot();
  empty.portrait = {};
  assert.equal(readProfile(empty, f.clock.now()).sample.band, null);
  assert.equal(readProfile(f.snapshot(), f.clock.now() + 15000).sample, null);
  f.app.hide();
  const reads = f.count('read');
  await f.clock.step(90000);
  assert.equal(f.count('read'), reads);
  assert.equal(f.count('photo') + f.count('voice'), 0);
  assert.equal(f.clock.size(), 0);
});
test('2-02 旧刷新与启动回包均不能越过离开或新设置', async () => {
  const f = await fixture(),
    delay = Promise.withResolvers(),
    old = f.snapshot();
  f.api.profile = () => delay.promise;
  await f.key(up);
  await f.go(back, down, down, down, tap, tap, up, tap);
  assert.equal(f.settings.threshold, 91);
  delay.resolve(old);
  await flush();
  assert.equal(f.view().settings.threshold, 91);
  const late = Promise.withResolvers();
  f.app.hide();
  f.api.profile = () => late.promise;
  f.app.open();
  f.app.hide();
  late.resolve(old);
  await flush();
  assert.equal(f.phase(), 'hidden');
});
test('2-03 ID 预览确认、逐级取消、失败可重试，拒权后可退出', async () => {
  const f = await fixture();
  await f.go(down, tap);
  assert.equal(f.phase(), 'id');
  assert.equal(f.calls.length, 0);
  await f.key(tap);
  assert.equal(f.last().purpose, 'id');
  f.last().events.final('昵称测试');
  assert.equal(f.phase(), 'review');
  assert.equal(f.count('save'), 0);
  f.last().events.final('晚到');
  assert.equal(f.view().draft, '昵称测试');
  assert.equal(f.count('stop'), 1);
  await f.key(back);
  assert.equal(f.phase(), 'id');
  assert.equal(f.settings.userId, '小鲸1234');
  await f.key(tap);
  f.last().events.fail({ code: 'MICROPHONE' });
  assert.equal(f.phase(), 'listenError');
  await f.key(tap);
  f.last().events.final('十三个字以上的过长名字不应通过');
  assert.equal(f.phase(), 'listenError');
  assert.equal(f.count('save'), 0);
  await f.key(tap);
  f.last().events.final('星海');
  await f.key(tap);
  assert.equal(f.phase(), 'settings');
  assert.equal(f.settings.userId, '星海');
  assert.equal(f.count('save'), 1);
  await f.go(back, back);
  assert.equal(f.count('exit'), 1);
  assert.equal(f.clock.size(), 0);
});
test('2-03 偏好复用、阈值上下界和保存失败、自检不拍照', async () => {
  const f = await fixture();
  await f.go(down, down, tap);
  assert.equal(f.phase(), 'preference');
  await f.go(down, tap);
  assert.equal(f.settings.preference, 'feminine');
  await f.go(down, tap, tap);
  for (let i = 0; i < 14; i++) f.app.press(up);
  assert.equal(f.view().value, 99);
  await f.key(back);
  assert.equal(f.settings.threshold, 90);
  await f.key(tap);
  for (let i = 0; i < 115; i++) f.app.press(down);
  assert.equal(f.view().value, 0);
  const save = f.api.save;
  f.api.save = async () => {
    throw Error('offline');
  };
  await f.key(tap);
  assert.equal(f.phase(), 'saveError');
  assert.equal(f.settings.threshold, 90);
  f.api.save = save;
  await f.key(tap);
  assert.equal(f.settings.threshold, 0);
  await f.go(back, down, tap);
  assert.equal(f.phase(), 'probeResult');
  assert.equal(f.count('photo'), 0);
  f.api.ready = async () => {
    throw Error('private');
  };
  await f.key(tap);
  assert.doesNotMatch(f.view().tip, /热点/);
  await f.key(back);
  assert.equal(f.view().cursor, 3);
  f.app.hide();
  f.app.open();
  await flush();
  await f.key(down);
  assert.equal(f.view().settings.threshold, 0);
});
test('2-04 单拍、连击去重、超时后晚到不回跳、错误不冒充空结果', async () => {
  const f = await fixture(),
    late = Promise.withResolvers();
  f.api.match = () => late.promise;
  await f.key(tap);
  await f.key(tap, 60);
  assert.equal(f.count('photo'), 1);
  assert.equal(f.count('find'), 1);
  assert.equal(f.phase(), 'search');
  await f.clock.step(14940);
  assert.equal(f.phase(), 'error');
  f.api.match = async () => ({ state: 'empty' });
  await f.key(tap);
  await f.clock.step(900);
  assert.equal(f.phase(), 'empty');
  assert.equal(f.view().title, '仍需孤独遨游');
  late.resolve(f.found());
  await flush();
  assert.equal(f.phase(), 'empty');
  await f.key(tap);
  assert.equal(f.count('photo'), 3);
  await f.clock.step(900);
  await f.key(back);
  assert.equal(f.phase(), 'ready');
  assert.equal(f.count('voice'), 0);
});
test('2-04 取景取消、断网不上传、坏响应与未知比例、相机手动重试', async () => {
  const f = await fixture(),
    delayed = Promise.withResolvers();
  const capture = f.api.capture,
    ready = f.api.ready;
  f.api.capture = () => delayed.promise;
  await f.go(tap, back);
  delayed.resolve(new ArrayBuffer(5));
  await flush();
  assert.equal(f.phase(), 'ready');
  assert.equal(f.count('upload'), 0);
  f.api.capture = capture;
  f.api.ready = async () => {
    throw Error('offline');
  };
  await f.key(tap);
  assert.equal(f.phase(), 'error');
  assert.equal(f.count('upload'), 0);
  f.api.ready = ready;
  f.api.capture = async () => {
    throw Error('camera');
  };
  await f.key(tap);
  f.api.capture = capture;
  await f.key(tap);
  assert.equal(f.count('alt'), 1);
  assert.equal(f.phase(), 'found');
  f.app.hide();
  await f.clock.step(18000);
  assert.equal(f.phase(), 'hidden');
  for (const invalid of [
    { score: 101 },
    { lock: 1 },
    { matchId: null },
    { boxes: [[1, 0, 1, 1]] },
    { mask: [[3, 1]] },
    { expiresAt: 1 },
  ])
    assert.throws(() => readMatch({ ...f.found(), ...invalid }, f.clock.now(), f.settings));
});
test('2-04 按真实照片宽高等比居中，旋转 JPEG、未知字节及两种镜片', () => {
  const jpg = Uint8Array.from([255, 216, 255, 192, 0, 8, 8, 1, 224, 2, 128, 0]);
  assert.deepEqual(photoSize(jpg.buffer), { w: 640, h: 480 });
  const exif = [
    255, 225, 0, 32, 69, 120, 105, 102, 0, 0, 77, 77, 0, 42, 0, 0, 0, 8, 0, 1, 1, 18, 0, 3, 0, 0, 0,
    1, 0, 6, 0, 0, 0, 0,
  ];
  assert.deepEqual(photoSize(Uint8Array.from([255, 216, ...exif, ...jpg.slice(2)]).buffer), {
    w: 480,
    h: 640,
  });
  assert.equal(photoSize(new ArrayBuffer(1)), null);
  for (const h of [168, 352])
    for (const frame of [
      { w: 720, h: 1280 },
      { w: 1440, h: 810 },
    ]) {
      const area = viewport(480, h, frame),
        box = mapBox(area, [0.5, 0.25, 0.25, 0.5]);
      assert.ok(Math.abs(area.w / area.h - frame.w / frame.h) < 0.0001);
      assert.equal(box.x, 240);
      assert.ok(box.y > 0 && box.y + box.h < h);
      assert.equal(box.w, area.w / 4);
    }
});
test('2-05 / 2-13 慢滑、同向、瞬时重复与轻点不开菜单，六次快速交替只开菜单', async () => {
  const f = await fixture();
  await f.match();
  for (const dir of [up, down, up, down]) await f.key(dir, 501);
  for (let i = 0; i < 5; i++) await f.key(up, 160);
  for (const dir of [down, up, down, up]) await f.key(dir, 1);
  assert.equal(f.phase(), 'found');
  await f.charge(150);
  assert.equal(f.phase(), 'pair');
  assert.ok(f.view().energy > 0);
  await f.clock.step(LEAP.end);
  assert.equal(f.phase(), 'interact');
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.actions, []);
  await f.key(back);
  assert.equal(f.phase(), 'found');
  await f.key(tap);
  await f.clock.step(1000);
  assert.equal(f.phase(), 'found');
  await f.charge();
  await f.clock.step(LEAP.end);
  assert.equal(f.phase(), 'interact');
  const seed = stroke(null, 1, 1);
  assert.ok(stroke(seed, -1, 100).energy > stroke(seed, -1, 391).energy);
});
test('2-05 过期不可邀约，主动重拍不沿用许可', async () => {
  const f = await fixture();
  await f.menu();
  await f.clock.step(90000);
  assert.equal(f.phase(), 'expired');
  await f.key(tap);
  assert.equal(f.count('photo'), 2);
  assert.equal(f.actions.length, 0);
});
test('2-06 / 2-18 投送无原话，同意后才回复，编辑 16 秒持续保活，200 字完整翻阅和确认', async () => {
  const f = await fixture();
  await f.deliverQuestion();
  assert.deepEqual(f.actions, [
    {
      action: 'deliver',
      matchId: 'round',
      draftId: 'draft-2',
      clientId: f.actions[0].clientId,
      gesture: 'none',
    },
  ]);
  assert.equal(f.view().messages, undefined);
  assert.equal(f.calls.length, 0);
  await f.accept();
  assert.equal(f.phase(), 'text');
  assert.equal(f.calls.length, 0);
  await f.key(tap);
  assert.equal(f.last().purpose, 'text');
  await f.clock.step(16000);
  assert.ok(f.count('heartbeat') > 15);
  f.last().events.final('字'.repeat(201));
  assert.equal(f.phase(), 'listenError');
  await f.key(tap);
  f.last().events.final('字'.repeat(200));
  assert.equal(f.phase(), 'review');
  assert.equal(messagePages(f.view()).length, 6);
  await f.clock.step(16000);
  assert.ok(f.count('heartbeat') >= 34);
  for (let i = 0; i < 5; i++) await f.key(tap);
  assert.equal(f.actions.length, 1);
  await f.key(tap);
  assert.equal(f.phase(), 'text');
  assert.equal(f.actions[1].action, 'send');
  assert.equal(f.actions[1].text.length, 200);
  assert.ok(f.actions[1].clientId);
  f.peer().messages.push({ clientId: 'r', from: 'peer', text: '回音' });
  f.peer().revision++;
  await f.clock.step(910);
  assert.equal(messagePages(f.view())[0].text, '回音');
  await f.key(back);
  assert.equal(f.actions.at(-1).action, 'end');
  assert.equal(f.view().messages, undefined);
});
test('2-06 拒绝、对端撤销、过期、结束均不能恢复旧消息或启动媒体', async () => {
  for (const status of ['declined', 'cancelled', 'expired', 'ended']) {
    const f = await fixture();
    await f.inviteVoice();
    f.peer().status = status;
    f.peer().revision++;
    await f.clock.step(901);
    assert.equal(f.phase(), status === 'expired' ? 'expired' : 'notice');
    assert.equal(f.count('media') + f.count('mic'), 0);
    const polls = f.count('heartbeat');
    await f.clock.step(4000);
    assert.equal(f.count('heartbeat'), polls);
  }
});
test('2-06 本地模拟语聊同意后仍需轻点，云端独立 WHIP 替身只在主动加入后开麦，双方结束', async () => {
  for (const cloud of [false, true])
    for (const localEnd of [false, true]) {
      const f = await fixture({ cloud });
      await f.inviteVoice();
      await f.accept();
      assert.equal(f.phase(), 'approved');
      assert.equal(f.count('media'), 0);
      await f.key(tap);
      assert.equal(f.count('media'), 1);
      assert.equal(f.phase(), 'room');
      assert.equal(f.count('mic'), Number(cloud));
      if (!cloud) {
        assert.equal(f.view().title, '语聊未接通');
        assert.equal(f.view().listening, false);
        assert.equal(f.view().connected, false);
      }
      if (localEnd) await f.key(back);
      else {
        f.peer().status = 'ended';
        f.peer().revision++;
        await f.clock.step(910);
      }
      assert.equal(f.phase(), 'notice');
      assert.equal(f.count('stop'), Number(cloud));
      assert.equal(f.count('voice'), 0);
    }
});
test('2-06 后台退出、邀请回包迟到、停止后转写晚到', async () => {
  const f = await fixture();
  await f.menu();
  const invite = Promise.withResolvers(),
    real = f.api.encounter;
  f.api.encounter = (cmd) => (cmd?.action === 'invite' ? invite.promise : real(cmd));
  await f.go(down, tap, back);
  invite.resolve({ status: 'pending', id: 'obsolete', kind: 'voice' });
  await flush();
  assert.deepEqual(f.actions, [{ action: 'cancel', id: 'obsolete' }]);
  assert.equal(f.phase(), 'notice');
  f.app.hide();
  assert.equal(f.clock.size(), 0);
  const g = await fixture();
  await g.deliverQuestion();
  await g.accept();
  await g.key(tap);
  g.app.hide();
  await flush();
  g.last().events.final('旧结果');
  assert.equal(g.phase(), 'hidden');
  assert.equal(g.clock.size(), 0);
  assert.equal(g.count('stop'), 1);
  assert.equal(g.actions.at(-1).action, 'end');
});
test('2-06 断网、过时 revision、换 id 时不能误入房，超时停止轮询', async () => {
  const f = await fixture({ cloud: true });
  await f.inviteVoice();
  f.peer().revision = 0;
  f.peer().status = 'accepted';
  await f.clock.step(1000);
  assert.equal(f.phase(), 'pending');
  await f.clock.step(3500);
  assert.equal(f.phase(), 'notice');
  assert.equal(f.count('media'), 0);
  const g = await fixture({ cloud: true });
  await g.inviteVoice();
  await g.accept();
  await g.key(tap);
  g.peer().id = 'unrelated';
  g.peer().revision++;
  await g.clock.step(910);
  assert.equal(g.phase(), 'notice');
  assert.equal(g.count('stop'), 1);
  const h = await fixture();
  await h.deliverQuestion();
  await h.accept();
  await h.key(tap);
  h.last().events.final('仅限预览');
  h.app.offline();
  assert.equal(h.phase(), 'notice');
  assert.equal(h.view().draft, undefined);
  assert.equal(
    h.actions.some((c) => c.action === 'send'),
    false,
  );
});
test('2-06 问问鲸遇单独开启，无配对请求。暂停恢复、后台/双击丢弃字幕和晚到状态', async () => {
  for (const hide of [false, true]) {
    const f = await fixture();
    await f.menu();
    await f.go(up, tap);
    assert.equal(f.last().purpose, 'assistant');
    assert.equal(f.actions.length, 0);
    f.last().events.state({ lifecycle: 'running', audio: 'suspended' });
    await f.key(tap);
    assert.equal(f.count('resume'), 1);
    f.last().events.caption({ text: '助手示例', role: 'assistant' });
    if (hide) f.app.hide();
    else await f.key(back);
    f.last().events.caption({ text: '晚到示例' });
    assert.equal(f.view().caption, undefined);
    assert.equal(f.count('stop'), 1);
    assert.equal(f.phase(), hide ? 'hidden' : 'interact');
  }
});
test('2-03 带内部空格与句号的 ID 先规范再预览，确认前无请求，正文保持原样', async () => {
  for (const [input, expected] of [
    [' 小屿  0724。', '小屿 0724'],
    ['  Blue   Sea.  ', 'Blue Sea'],
    ['e\u0301'.repeat(12), 'é'.repeat(12)],
  ]) {
    const f = await fixture();
    await f.go(down, tap, tap);
    f.last().events.final(input);
    assert.equal(f.view().draft, expected);
    assert.equal(f.count('save'), 0);
    await f.key(tap);
    assert.equal(f.settings.userId, expected);
  }
  for (const input of ['海 12345678901', '\nBlue Sea', 'Blue\tSea', '海\u200b 123', '。'])
    assert.equal(spokenName(input), '');
  const f = await fixture();
  await f.deliverQuestion();
  await f.accept();
  await f.key(tap);
  f.last().events.final('你好，海。');
  assert.equal(f.view().draft, '你好，海。');
});
test('2-04 双击返回后紧随的 bindtap 不误拍，单击的两路事件只触发一次', async () => {
  const f = await fixture();
  f.api.match = async () => ({ state: 'empty' });
  f.app.press(tap, 'tap');
  f.app.press(tap, 'key');
  await f.clock.step(1000);
  assert.equal(f.phase(), 'empty');
  assert.equal(f.count('photo'), 1);
  f.app.press(back);
  await f.clock.step(40);
  f.app.press(tap, 'tap');
  assert.equal(f.phase(), 'ready');
  assert.equal(f.count('photo'), 1);
});
test('2-07 动态范围取自当期样本，7、14、28 天及近端舍入，缺失或异常无虚构单值', async () => {
  const f = await fixture();
  const band = { lowHz: 51.2, highHz: 53.4, days: 7, maxDays: 28 };
  f.api.profile = async () => {
    const r = f.snapshot();
    r.portrait.band = band;
    return r;
  };
  for (const [days, low, high, label] of [
    [7, 51.2, 53.4, '51.2–53.4 Hz'],
    [14, 51.7, 52.9, '51.7–52.9 Hz'],
    [28, 52.31, 52.34, '52.31–52.34 Hz'],
  ]) {
    Object.assign(band, { days, lowHz: low, highHz: high });
    await f.clock.step(5000);
    assert.deepEqual(f.view().sample.band, { label, days, maxDays: 28 });
    await f.clock.step(5000);
    assert.equal(f.view().sample.band.label, label);
  }
  for (const invalid of [
    null,
    { ...band, days: 6 },
    { ...band, days: 29 },
    { ...band, maxDays: 30 },
    { ...band, lowHz: 90 },
    { ...band, highHz: NaN },
    { ...band, highHz: 52.31 },
  ])
    assert.equal(readBand(invalid), null);
  const good = f.api.profile;
  f.api.profile = async () => {
    const r = await good();
    r.sampledAt -= 20000;
    return r;
  };
  await f.clock.step(5000);
  assert.equal(f.view().sample, null);
  f.api.profile = good;
  await f.clock.step(5000);
  assert.equal(f.view().sample.band.days, 28);
});
test('2-06 长消息翻到一半回翻、双击返回只放弃草稿，未发送也不复活，重新听写保持正文', async () => {
  const f = await fixture();
  await f.deliverQuestion();
  await f.accept();
  await f.key(tap);
  const text = Array.from({ length: 200 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('');
  const listen = f.last();
  listen.events.final(text);
  assert.equal(
    messagePages(f.view())
      .map((p) => p.text)
      .join(''),
    text,
  );
  await f.go(tap, down, up);
  assert.equal(f.view().page, 1);
  assert.equal(messagePages(f.view())[1].text, text.slice(36, 72));
  await f.key(back);
  assert.equal(f.phase(), 'text');
  assert.equal(f.view().draft, undefined);
  listen.events.final(text);
  assert.equal(f.phase(), 'text');
  assert.equal(f.actions.length, 1);
  await f.key(tap);
  f.last().events.final(text);
  await f.go(tap, tap, tap, tap, tap);
  assert.equal(f.view().page, 5);
  await f.go(up, tap);
  assert.equal(f.actions.length, 1);
  await f.key(tap);
  assert.equal(f.actions[1].text, text);
  assert.equal(f.actions.length, 2);
});
test('2-08 四项设置滑动只改焦点，不做自检、不写入，保存回显与离线失败回退', async () => {
  const f = await fixture();
  await f.key(down);
  assert.equal(f.phase(), 'settings');
  for (let i = 0; i < 4; i++) {
    assert.equal(f.view().cursor, i);
    await f.key(down);
  }
  await f.key(up);
  assert.equal(f.view().cursor, 3);
  assert.equal(f.count('check') + f.count('save'), 0);
  f.api.ready = async () => {
    throw Error('offline');
  };
  await f.key(tap);
  assert.equal(f.view().title, '未连到 Mac');
  await f.key(back);
  assert.equal(f.view().cursor, 3);
  await f.go(up, tap, tap);
  for (let i = 0; i < 9; i++) f.app.press(up);
  await f.key(tap);
  assert.equal(f.view().settings.threshold, 99);
  assert.equal(f.view().tip, '已保存');
  await f.go(back, up, up, tap, tap);
  const id = '小鲸想去看蓝色的太平洋啊';
  f.last().events.final(id);
  await f.key(tap);
  assert.equal(f.view().settings.userId, id);
  await f.key(tap);
  assert.equal(f.view().name, id);
  await f.go(back, back);
  assert.equal(f.phase(), 'ready');
});
test('2-06 Mac → 本地同意服务 → 镜片连续收组合表情，略过坏正文，继续收发与翻页', async (t) => {
  const { createEncounter } = await import('../server/encounter-state.mjs');
  const { snapshot } = await import('../mac/web/conversation.mjs');
  const { validBody, glyphs } = await import('../agent/pages/meet/model.js');
  const f = await fixture();
  const server = createEncounter({ now: f.clock.now, bound: true });
  t.after(() => server.close());
  assert.deepEqual(server.receiving('peer'), { enabled: false });
  server.receiving('peer', { enabled: true });
  const winner = server.finishScan(server.beginScan(), f.found());
  f.api.match = async () => winner;
  f.api.compose = (body, signal) => server.compose('sender', body, signal);
  let inject = false,
    serial = 0;
  f.api.encounter = async (command) => {
    if (command) return server.command('sender', command, () => f.settings.userId);
    const frame = server.read('sender');
    if (inject) frame.messages.push({ clientId: 'invalid', from: 'peer', text: '\u200d' });
    return frame;
  };
  await f.deliverQuestion();
  const { id } = snapshot(server.read('peer'), 'local');
  await server.command('peer', { action: 'accept', id });
  await f.clock.step(910);
  const lines = ['你好🐳', '我也喜欢👩‍🚀', '下一条也收到啦'];
  for (const text of lines) {
    await server.command('peer', { action: 'send', id, text, clientId: 'p' + ++serial });
    inject = serial === 2;
    await f.clock.step(910);
    assert.equal(f.phase(), 'text');
    assert.equal(f.view().messages.length, serial + 1);
    assert.equal(messagePages(f.view())[0].text, text);
  }
  await f.key(tap);
  const outgoing = '鲸'.repeat(35) + '👩‍🚀' + '海'.repeat(162);
  assert.equal(Array.from(outgoing).length, 200);
  f.last().events.final(outgoing);
  const pages = messagePages(f.view());
  assert.ok(pages[0].text.endsWith('👩‍🚀'));
  assert.equal(pages.map((p) => p.text).join(''), outgoing);
  assert.equal(glyphs('🌊👩‍🚀👩🏾‍🌾e\u0301').length, 4);
  for (const _ of pages) await f.key(tap);
  const received = snapshot(server.read('peer'), 'local').messages;
  assert.equal(received.length, 5);
  assert.equal(received.at(-1).text, outgoing);
  assert.equal(f.phase(), 'text');
  f.app.hide();
  await flush();
  assert.equal(server.read('peer').messages.length, 0);
  for (const valid of ['👩‍🚀', '鲸'.repeat(200), '🐳'.repeat(200), 'Blue Sea', 'Ａ。', 'e\u0301'])
    assert.ok(validBody(valid));
  for (const invalid of [
    '🐳'.repeat(201),
    ' ',
    '\u200d',
    '\u200d\u0301',
    'a\nb',
    'a\x7fb',
    'a\ud800b',
    'a\udc00b',
    ...[0x200b, 0x200c, 0x200e, 0x200f, 0x2028, 0x2029, 0x202a, 0x202e, 0x2060, 0x206f, 0xfeff].map(
      (n) => 'a' + String.fromCodePoint(n) + 'b',
    ),
  ])
    assert.ok(!validBody(invalid));
  assert.equal(spokenName('👩‍🚀'), '');
});
test('2-09 不人为延迟真实命中，回到结果不复播，移动和滑动都不会自行再拍', async () => {
  const f = await fixture(),
    pending = Promise.withResolvers();
  f.api.match = () => pending.promise;
  await f.key(tap);
  assert.equal(f.phase(), 'search');
  await f.clock.step(73);
  pending.resolve(f.found());
  await flush();
  assert.equal(f.phase(), 'found');
  assert.equal(f.view().at, f.clock.now());
  assert.equal(f.view().settled, false);
  await f.charge();
  await f.clock.step(1010);
  await f.key(back);
  assert.equal(f.view().settled, true);
  await f.clock.step(5000);
  assert.equal(f.count('photo'), 1);
  await f.key(back);
  assert.equal(f.phase(), 'ready');
  assert.equal(f.view().match, undefined);
});

test('2-02 / 2-07 静态数据页按采样时间清屏，等待中的请求不延寿，过旧响应不回滚设置', async () => {
  const f = await fixture(),
    refresh = Promise.withResolvers();
  const original = f.api.profile,
    old = f.snapshot();
  f.app.hide();
  f.api.profile = async () => ({ ...old, sampledAt: f.clock.now() - 14900 });
  f.app.open();
  await flush();
  assert.ok(f.view().sample);
  f.api.profile = () => refresh.promise;
  await f.key(up, 10);
  assert.equal(f.phase(), 'data');
  await f.clock.step(89);
  assert.ok(f.view().sample);
  await f.clock.step(1);
  assert.equal(f.view().sample, null);
  assert.equal(f.view().offline, true);
  refresh.resolve(f.snapshot());
  await flush();
  assert.ok(f.view().sample);
  const stale = f.snapshot();
  stale.sampledAt -= 50;
  stale.settings.threshold = 30;
  f.api.profile = async () => stale;
  await f.clock.step(5000);
  assert.equal(f.view().sample, null);
  f.api.profile = original;
  await f.clock.step(4000);
  assert.ok(f.view().sample);
  await f.go(back, down);
  assert.equal(f.view().settings.threshold, 90);
  f.app.hide();
  assert.equal(f.clock.size(), 0);
});

test('2-03 ID 与画像服务均拒绝不可见字与超过 48 码点的单字组合', async () => {
  const { createWhaleProfile } = await import('../server/whale-profile.mjs');
  const profile = createWhaleProfile({ seed: 'lens-id' });
  for (const raw of [
    '\u3164',
    '\u115f',
    '🐳' + '\u0301'.repeat(48),
    ' A B C D E F G ',
    '\u200d',
    '\u2060',
  ]) {
    assert.throws(() => profile.update({ userId: raw }));
    assert.equal(spokenName(raw), '');
  }
  for (const raw of ['小屿  0724', 'Blue Sea', '🐳' + '\u0301'.repeat(47)]) {
    const response = profile.update({ userId: raw });
    assert.equal(spokenName(raw), response.settings.userId);
  }
});

test('2-04 / 2-09 仅框无轮廓、背景错位和零宽线段均不可用，允许手动重试', async () => {
  const f = await fixture();
  for (const mask of [[[]], [[120, 156]], [[22, 22]]]) {
    f.api.match = async () => ({ ...f.found(), mask });
    await f.key(tap);
    assert.equal(f.phase(), 'error');
    assert.equal(f.view().title, '结果不完整');
  }
  assert.equal(f.actions.length, 0);
  f.api.match = async () => f.found();
  await f.key(tap);
  assert.equal(f.phase(), 'found');
});

test('2-06 服务拒绝草稿仍保留同意和心跳，改正可发，消息上限仍可阅读和主动结束', async () => {
  const f = await fixture();
  await f.deliverQuestion();
  await f.accept();
  const service = f.api.encounter;
  let error = 'invalid_message';
  f.api.encounter = async (body, signal) => {
    if (body?.action === 'send' && error) throw Error(error);
    return service(body, signal);
  };
  await f.key(tap);
  f.last().events.final('需要修正的草稿');
  await f.key(tap);
  assert.equal(f.phase(), 'listenError');
  assert.equal(f.view().title, '请重新听写');
  const before = f.count('heartbeat');
  await f.clock.step(16000);
  assert.ok(f.count('heartbeat') - before > 15);
  error = null;
  await f.key(tap);
  f.last().events.final('改过的内容');
  await f.key(tap);
  assert.equal(f.phase(), 'text');
  assert.equal(f.view().messages.at(-1).text, '改过的内容');
  error = 'message_limit';
  await f.key(tap);
  f.last().events.final('满额');
  await f.key(tap);
  assert.ok(f.view().full);
  assert.equal(f.view().messages.at(-1).text, '改过的内容');
  const calls = f.calls.length;
  await f.key(tap);
  assert.equal(f.calls.length, calls);
  assert.equal(f.actions.filter((c) => c.action === 'end').length, 0);
  await f.key(back);
  assert.equal(f.actions.at(-1).action, 'end');
});

test('2-06 发起确认未建立 pending 时不信任提前返回的已同意快照', async () => {
  const f = await fixture();
  await f.menu();
  const real = f.api.encounter;
  f.api.encounter = async (body) => ({ ...(await real(body)), status: 'accepted' });
  await f.go(down, tap);
  assert.equal(f.phase(), 'notice');
  assert.equal(f.count('media') + f.calls.length, 0);
  assert.equal(f.count('heartbeat'), 0);
});

test('2-06 翻阅长回复时保留当前位置，新消息提示到翻回首页消失，过期停止问答', async () => {
  const f = await fixture();
  await f.deliverQuestion();
  await f.accept();
  f.peer().messages.push({ from: 'peer', clientId: 'first', text: '海'.repeat(36) + '第二页' });
  f.peer().revision++;
  await f.clock.step(901);
  await f.key(down);
  assert.equal(messagePages(f.view())[f.view().page].text, '第二页');
  f.peer().messages.push({ from: 'peer', clientId: 'second', text: '新消息' });
  f.peer().revision++;
  await f.clock.step(901);
  assert.equal(messagePages(f.view())[f.view().page].text, '第二页');
  assert.ok(f.view().unread);
  await f.go(up, up);
  assert.equal(f.view().page, 0);
  assert.equal(f.view().unread, false);
  await f.key(back);
  assert.equal(f.view().pages, undefined);
  const g = await fixture();
  g.api.match = async () => ({ ...g.found(), expiresAt: g.clock.now() + LEAP.end + 3200 });
  await g.menu();
  await g.go(up, tap);
  assert.equal(g.phase(), 'assistant');
  await g.clock.step(2000);
  assert.equal(g.phase(), 'expired');
  assert.equal(g.count('stop'), 1);
  g.last().events.caption({ text: '迟到' });
  assert.equal(g.view().caption, undefined);
});

test('2-10 四行设置进入心动设置，预览无取景，取消、失败不改，保存重开和离线恢复', async () => {
  const f = await fixture();
  const saves = [];
  const realSave = f.api.save,
    realProfile = f.api.profile;
  f.api.save = (fields, signal) => {
    saves.push({ ...fields });
    return realSave(fields, signal);
  };
  await f.go(down, down, down, tap);
  assert.equal(f.phase(), 'heartSettings');
  assert.equal(f.view().settings.impactStyle, 'shy');
  await f.go(down, tap, up);
  assert.equal(f.phase(), 'impactStyle');
  assert.equal(f.view().value, 'excited');
  assert.equal(f.view().saved, 'shy');
  assert.equal(f.view().match, undefined);
  await f.key(back);
  assert.equal(f.view().cursor, 1);
  assert.equal(f.view().settings.impactStyle, 'shy');
  assert.equal(saves.length, 0);
  f.api.save = async () => {
    throw Error('offline');
  };
  await f.go(tap, down, tap);
  assert.equal(f.phase(), 'saveError');
  await f.key(back);
  assert.equal(f.phase(), 'heartSettings');
  assert.equal(f.view().settings.impactStyle, 'shy');
  f.api.save = (fields, signal) => {
    saves.push({ ...fields });
    return realSave(fields, signal);
  };
  await f.go(tap, down, tap);
  assert.equal(f.phase(), 'heartSettings');
  assert.equal(f.view().cursor, 1);
  assert.equal(f.view().tip, '已保存');
  assert.equal(f.view().settings.impactStyle, 'excited');
  await f.go(up, tap, up, tap);
  assert.equal(f.view().settings.threshold, 91);
  assert.equal(f.view().settings.impactStyle, 'excited');
  assert.deepEqual(saves, [{ impactStyle: 'excited' }, { threshold: 91 }]);
  await f.key(back);
  assert.equal(f.phase(), 'settings');
  assert.equal(f.view().cursor, 2);
  assert.equal(f.count('photo') + f.count('voice') + f.count('check'), 0);
  f.app.hide();
  f.api.profile = async () => {
    throw Error('offline');
  };
  f.app.open();
  await flush();
  assert.equal(f.phase(), 'bootError');
  assert.equal(saves.length, 2);
  f.api.profile = realProfile;
  await f.key(tap);
  assert.equal(f.phase(), 'ready');
  await f.key(down);
  assert.equal(f.view().settings.impactStyle, 'excited');
  await f.go(back, tap);
  assert.equal(f.view().match.impactStyle, 'excited');
  assert.equal(f.view().match.appliedThreshold, 91);
  f.app.hide();
  assert.equal(f.clock.size(), 0);
});

test('2-10 / 2-11 旧档只补 shy，不影响首开。服务阈值优先，旧服务只取本拍快照，坏值不可邀约', async () => {
  const f = await fixture({ first: true });
  const s = f.snapshot();
  assert.equal(readProfile(s, f.clock.now()).settings.impactStyle, 'shy');
  assert.equal(readProfile(s, f.clock.now()).settings.onboarded, false);
  for (const impactStyle of ['other', 1, null, '']) {
    assert.throws(() =>
      readProfile({ ...s, settings: { ...s.settings, impactStyle } }, f.clock.now()),
    );
  }
  const g = await fixture();
  const original = g.snapshot();
  original.settings.impactStyle = 'excited';
  g.app.hide();
  g.api.profile = async () => original;
  g.app.open();
  await flush();
  const slow = Promise.withResolvers();
  g.api.match = () => slow.promise;
  await g.key(tap);
  original.settings.impactStyle = 'shy';
  original.settings.threshold = 99;
  slow.resolve({ ...g.found(), impactStyle: 'shy', appliedThreshold: 95 });
  await flush();
  assert.equal(g.view().match.impactStyle, 'excited');
  assert.equal(g.view().match.appliedThreshold, 95);
  const shot = { threshold: 80, impactStyle: 'shy' };
  assert.equal(readMatch(g.found(), g.clock.now(), shot).appliedThreshold, 80);
  assert.throws(() => readMatch(g.found(), g.clock.now()), /result/);
  for (const appliedThreshold of [96, 97, 100, -1, 1.2, NaN, '85', null]) {
    assert.throws(
      () => readMatch({ ...g.found(), appliedThreshold }, g.clock.now(), shot),
      /result/,
    );
  }
  await g.key(back);
  g.api.match = async () => ({ ...g.found(), appliedThreshold: 96 });
  await g.key(tap);
  assert.equal(g.phase(), 'error');
  assert.equal(g.view().match, undefined);
  assert.equal(g.actions.length, 0);
});

test('2-10 / 2-11 心动试听仅随触点响一次，切换、退场、立即配对和重新进入均不漏声', async () => {
  const { impactTiming, impactIntensity } = await import('../agent/pages/meet/model.js');
  for (const style of ['shy', 'excited']) {
    const { contact } = impactTiming(style);
    const f = await fixture(),
      audio = [];
    f.sound.impact = (...note) => audio.push(note);
    f.settings.impactStyle = style;
    f.app.hide();
    f.app.open();
    await flush();
    f.api.match = async () => ({ ...f.found(), appliedThreshold: 95 });
    await f.key(tap);
    await f.clock.step(contact - 1);
    assert.deepEqual(audio, []);
    await f.clock.step(1);
    assert.deepEqual(audio, [[style, impactIntensity(96, 95)]]);
    const stops = f.count('silence');
    await f.charge(70);
    assert.equal(f.phase(), 'pair');
    assert.ok(f.count('silence') > stops);
    await f.clock.step(1000);
    await f.key(back);
    await f.clock.step(3000);
    assert.equal(f.view().settled, true);
    assert.equal(audio.length, 1);
    await f.go(back, tap, back);
    await f.clock.step(2000);
    assert.equal(f.phase(), 'ready');
    assert.equal(audio.length, 1);
    await f.key(tap);
    await f.charge(70);
    await f.clock.step(LEAP.end);
    assert.equal(f.phase(), 'interact');
    assert.equal(audio.length, 1);
    assert.equal(f.calls.length, 0);
    assert.equal(f.actions.length, 0);
    f.app.hide();
    assert.equal(f.clock.size(), 0);
    const editor = await fixture();
    editor.sound.impact = (...note) => audio.push(note);
    await editor.go(down, down, down, tap, down, tap, down, back);
    await editor.clock.step(2200);
    assert.equal(audio.length, 1);
    assert.equal(editor.count('photo'), 0);
  }
});

test('2-11 全部 5050 个有效分数组合只由增量决定，拒绝相等、越界和非整数', async () => {
  const { impactIntensity, impactTiming } = await import('../agent/pages/meet/model.js');
  const { impactMotion } = await import('../agent/pages/meet/paint.js');
  let pairs = 0;
  for (let threshold = 0; threshold <= 99; threshold++) {
    let last = 0;
    assert.throws(() => impactIntensity(threshold, threshold));
    for (let score = threshold + 1; score <= 100; score++) {
      const delta = score - threshold,
        strength = impactIntensity(score, threshold);
      assert.ok(strength > last && strength < 1);
      assert.equal(strength, delta / (delta + 6));
      last = strength;
      pairs++;
    }
  }
  assert.equal(pairs, 5050);
  for (const score of [-1, 0, 100.1, 101, Infinity, NaN, null, '96'])
    assert.throws(() => impactIntensity(score, 0));
  for (const style of ['shy', 'excited']) {
    const { contact, settled } = impactTiming(style);
    assert.equal(contact, style === 'shy' ? 1040 : 635);
    assert.equal(settled - contact, 530);
    const pose = (score, cut, t) => impactMotion(style, impactIntensity(score, cut), t);
    for (let t = 0; t <= 3000; t += 11) assert.deepEqual(pose(96, 95, t), pose(81, 80, t));
    const low = pose(96, 95, contact + 179),
      high = pose(96, 85, contact + 179);
    assert.ok(high.x < low.x && high.y < low.y);
    for (const field of ['tail', 'particles', 'heartRadius', 'pulse', 'expression'])
      assert.ok(high[field] > low[field], field);
    const at = pose(96, 85, contact),
      prior = pose(96, 85, contact - 1);
    assert.ok(Math.hypot(prior.x - at.x, prior.y - at.y) < 1.5);
    if (style === 'shy') assert.equal(pose(96, 85, 680).tail, pose(96, 85, 770).tail);
    else assert.ok(pose(96, 85, 225).x < pose(96, 85, 0).x);
  }
});

test('2-04 / 2-09 / 2-11 静止、转头、平移、遮挡与交叉仅画原照。旧位置可能落在第二人身上，不自动发邀', async () => {
  const { drawLens } = await import('../agent/pages/meet/hud.js');
  const f = await fixture();
  const box = [0.2, 0.1, 0.2, 0.8];
  const shot = {
    ...f.found(),
    w: 960,
    h: 540,
    appliedThreshold: 95,
    boxes: [box],
    mask: Array.from({ length: 108 }, (_, i) => (i >= 11 && i <= 96 ? [42, 74, 118, 150] : [])),
  };
  f.api.match = async () => {
    f.trace.push('upload');
    return shot;
  };
  await f.match();
  const frame = f.view().match;
  const before = JSON.stringify(frame);
  for (const h of [168, 352]) {
    const area = viewport(480, h, frame),
      locked = mapBox(area, box);
    const edges = [];
    let positions = 0;
    const ctx = new Proxy(
      {
        measureText: () => ({ width: 100 }),
        fillRect(x, y, w, h) {
          if (this.fillStyle === 'rgba(64,255,94,0.95)') edges.push([x, y, w, h]);
        },
      },
      { get: (o, k) => (k in o ? o[k] : () => {}) },
    );
    // Scene changes are reference coordinates only. The lens receives exactly
    // one photo and no positions from later instants, even if the subjects swap.
    for (const [reference, first, other] of [
      ['static', 0.3, 0.7],
      ['turn', 0.08, 0.48],
      ['move', 0.52, 0.7],
      ['occluded', null, 0.3],
      ['cross', 0.7, 0.3],
      ['departed', null, null],
    ]) {
      const cover = (x) =>
        x !== null && area.x + area.w * x > locked.x && area.x + area.w * x < locked.x + locked.w;
      assert.equal(cover(first), reference === 'static');
      assert.equal(cover(other), ['occluded', 'cross'].includes(reference));
      const marks = [];
      for (let n = 0; n < 20; n++) {
        edges.length = 0;
        drawLens(ctx, 480, h, f.view(), f.view().at + 2100 + positions++ * 75);
        assert.ok(
          edges.length > 0 &&
            edges.every(([x]) => x >= locked.x - 2 && x <= locked.x + locked.w + 2),
        );
        marks.push(JSON.stringify(edges));
      }
      assert.equal(new Set(marks).size, 1);
    }
    assert.equal(positions, 120);
  }
  assert.equal(JSON.stringify(f.view().match), before);
  assert.equal(f.count('photo'), 1);
  assert.equal(f.count('upload'), 1);
  assert.equal(f.actions.length + f.calls.length, 0);
  await f.key(back);
  assert.equal(f.view().match, undefined);
  f.app.hide();
  assert.equal(f.clock.size(), 0);
});

// Every synthetic frame has a unique buffer. No device, image file or listener.
function followFixture(f, { firstDelay = 70, updateDelay = 60, style = 'shy' } = {}) {
  const log = {
    grants: 0,
    opens: 0,
    stops: 0,
    frames: [],
    scores: [],
    ends: [],
    updates: [],
    busy: 0,
    peak: 0,
  };
  const delay = (ms) => new Promise((resolve) => f.clock.setTimeout(resolve, ms));
  const geometry = (seq = 0) => {
    const x = 32 + (seq % 12) * 2;
    return {
      w: 960,
      h: 540,
      boxes: [[x / 192, 0.1, 30 / 192, 0.8]],
      lock: 0,
      mask: Array.from({ length: 108 }, (_, i) =>
        i >= 11 && i <= 96 ? [x, x + 30, 123, 153] : [],
      ),
    };
  };
  const response = (id, seq) => ({ state: 'tracking', matchId: id, seq, ...geometry(seq) });
  const opened = [];
  f.settings.impactStyle = style;
  f.api.openFollow = (signal) => {
    log.opens++;
    let closed = false;
    const handle = {
      async next(nextSignal) {
        assert.ok(!closed && !nextSignal.aborted && !signal.aborted);
        const bytes = Uint8Array.from([255, 216, 255, 192, 0, 8, 8, 2, 28, 3, 192, 0]).buffer;
        log.frames.push({ at: f.clock.now(), bytes });
        return bytes;
      },
      stop() {
        assert.equal(closed, false, 'source.stop called twice');
        closed = true;
        log.stops++;
      },
    };
    opened.push(handle);
    return handle;
  };
  f.api.match = async (bytes, signal, follow) => {
    assert.equal(follow, true);
    log.scores.push(f.clock.now());
    assert.equal(signal.aborted, false);
    const matchId = 'round-' + log.scores.length;
    if (firstDelay) await delay(firstDelay);
    return { ...f.found(), ...geometry(), matchId, follow: true, appliedThreshold: 95 };
  };
  f.api.track = async (bytes, id, seq, signal) => {
    assert.equal(signal.aborted, false);
    assert.equal(new Uint8Array(bytes)[0], 255);
    log.updates.push({ at: f.clock.now(), id, seq });
    log.busy++;
    log.peak = Math.max(log.peak, log.busy);
    if (updateDelay) await delay(updateDelay);
    log.busy--;
    return {
      ...response(id, seq),
      score: 100,
      impactStyle: 'excited',
      appliedThreshold: 0,
      expiresAt: f.clock.now() + 1000000,
    };
  };
  f.api.stopFollow = async (id, keep) => {
    log.ends.push({ id, keep, stops: log.stops });
    return { ok: true };
  };
  return { log, geometry, opened, response };
}
test('2-12 单源帧首帧 70 ms，更新 60 ms，5 Hz 串行只换几何。分数、阈值、动效、到期与进度均冻结', async () => {
  for (const style of ['shy', 'excited']) {
    const f = await fixture(),
      { log } = followFixture(f, { style });
    f.app.hide();
    f.app.open();
    await flush();
    await f.key(tap);
    assert.equal(log.frames.length, 1);
    assert.equal(f.phase(), 'search');
    await f.clock.step(69);
    assert.equal(f.phase(), 'search');
    await f.clock.step(1);
    assert.equal(f.phase(), 'found');
    const first = f.view();
    assert.equal(first.at - first.frameAt, 70);
    assert.equal(first.following, true);
    await f.clock.step(130);
    assert.equal(log.updates.length, 1);
    await f.key(up, 10);
    const gesture = f.view().gesture;
    await f.clock.step(50);
    assert.equal(f.view().seq, 1);
    assert.equal(f.clock.now() - f.view().frameAt, 60);
    assert.equal(f.view().gesture, gesture);
    assert.notDeepEqual(first.match.boxes, f.view().match.boxes);
    await f.clock.step(1800);
    assert.equal(f.view().seq, 10);
    assert.equal(log.frames.length, 11);
    assert.equal(log.scores.length, 1);
    assert.equal(log.peak, 1);
    assert.deepEqual(
      log.updates.map((u) => u.seq),
      Array.from({ length: 10 }, (_, i) => i + 1),
    );
    assert.ok(log.frames.every((frame, i) => frame.at === first.frameAt + 200 * i));
    assert.equal(first.at, f.view().at);
    for (const field of ['score', 'appliedThreshold', 'impactStyle', 'matchId', 'expiresAt'])
      assert.equal(f.view().match[field], first.match[field]);
    assert.equal(f.view().match.impactStyle, style);
    assert.equal(f.count('photo') + f.calls.length + f.actions.length, 0);
    await f.key(back);
    assert.equal(f.phase(), 'ready');
    assert.equal(log.stops, 1);
    assert.deepEqual(log.ends, [{ id: 'round-1', keep: false, stops: 1 }]);
    assert.ok(log.frames.every((frame) => new Uint8Array(frame.bytes).every((v) => v === 0)));
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});
test('2-12 处理变慢时降频，停帧即使返回不了也在上一帧取景后 1200 ms 撤标、停摄、清许可', async () => {
  const f = await fixture(),
    { log } = followFixture(f, { firstDelay: 0, updateDelay: 470 });
  const late = Promise.withResolvers(),
    normal = f.api.track;
  f.api.track = (bytes, id, seq, signal) =>
    seq === 3 ? late.promise : normal(bytes, id, seq, signal);
  await f.key(tap);
  const at = f.view().frameAt;
  await f.clock.step(1141);
  assert.equal(f.view().seq, 2);
  assert.equal(log.peak, 1);
  assert.deepEqual(
    log.frames.map((m) => m.at - at),
    [0, 200, 671, 1142].slice(0, 3),
  );
  await f.clock.step(1);
  assert.equal(log.frames.length, 4);
  const last = f.view().frameAt;
  await f.clock.step(last + 1199 - f.clock.now());
  assert.equal(f.phase(), 'found');
  await f.clock.step(1);
  assert.equal(f.phase(), 'lost');
  assert.equal(f.clock.now() - last, 1200);
  assert.equal(f.view().match, undefined);
  assert.equal(log.stops, 1);
  assert.equal(log.ends[0].keep, false);
  assert.equal(log.frames.length, 4);
  assert.equal(f.clock.size(), 0);
  assert.ok(new Uint8Array(log.frames[3].bytes).every((b) => b === 0));
  await f.key(tap);
  assert.equal(f.view().match.matchId, 'round-2');
  late.resolve({ state: 'lost', seq: 3, matchId: 'round-1' });
  await flush();
  assert.equal(f.view().match.matchId, 'round-2');
  assert.equal(log.ends.length, 1);
  assert.equal(f.actions.length, 0);
  f.app.hide();
  assert.equal(log.stops, 2);
});
test('2-12 首帧人群遮挡、普通空景、错误、服务回退单拍和超时均先释放相机', async () => {
  for (const reason of ['ambiguous', 'empty', 'error', 'unsupported', 'stale']) {
    const f = await fixture(),
      { log } = followFixture(f, { firstDelay: 0 });
    const deferred = Promise.withResolvers();
    f.api.match = async () => {
      if (reason === 'error') throw Error('timeout');
      if (reason === 'stale') return deferred.promise;
      if (reason === 'unsupported') return f.found();
      return reason === 'empty' ? { state: 'empty' } : { state: 'empty', reason: 'ambiguous' };
    };
    await f.key(tap);
    if (reason === 'stale') await f.clock.step(1200);
    assert.equal(f.phase(), { unsupported: 'found', stale: 'lost' }[reason] || reason);
    assert.equal(log.stops, 1);
    assert.equal(log.frames.length, 1);
    assert.equal(f.count('photo'), 0);
    assert.equal(f.actions.length, 0);
    if (reason === 'ambiguous') assert.match(f.view().title, /人群遮挡/);
    if (reason === 'unsupported') assert.equal(f.view().following, false);
    else assert.equal(f.view().match, undefined);
    deferred.resolve({ ...f.found(), matchId: 'obsolete', follow: true });
    await flush();
    if (reason === 'stale') assert.deepEqual(log.ends, [{ id: 'obsolete', keep: false, stops: 1 }]);
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});
test('2-12 交叉、遮挡、离开、错序、跨轮、尺寸突变、坏轮廓和网络异常立即停摄，旧资格无法发邀', async () => {
  for (const kind of [
    'lost',
    'staleSeq',
    'another',
    'size',
    'mask',
    'offline',
    'timeout',
    'expired',
  ]) {
    const f = await fixture(),
      { log, response } = followFixture(f, { firstDelay: 0 });
    f.api.track = async (_, id, seq) => {
      const valid = response(id, seq);
      if (kind === 'timeout' || kind === 'expired') throw Error(kind);
      return {
        ...valid,
        ...({
          lost: { state: 'lost' },
          staleSeq: { seq: 0 },
          another: { matchId: 'r2' },
          size: { w: 640 },
          mask: { mask: [[]] },
        }[kind] || {}),
      };
    };
    await f.key(tap);
    await f.key(up, 100);
    if (kind === 'offline') f.app.offline();
    else await f.clock.step(100);
    assert.equal(f.phase(), kind === 'expired' ? 'expired' : 'lost');
    assert.equal(log.stops, 1);
    assert.equal(log.ends[0].keep, false);
    assert.equal(f.view().gesture, undefined);
    assert.equal(f.view().match, undefined);
    await f.charge();
    assert.equal(f.actions.length + f.calls.length, 0);
    assert.equal(log.opens, 1);
    assert.equal(f.clock.size(), 0);
  }
});

test('2-12 / 2-13 快 5 次仍更新，第 6 次本地立刻停摄再保留许可，后续滑动零发邀，返回无空间位置', async () => {
  for (const direction of [up, down]) {
    const f = await fixture(),
      { log } = followFixture(f, { firstDelay: 0, updateDelay: 0 });
    await f.key(tap);
    const sequence =
      direction === up ? [up, down, up, down, up, down] : [down, up, down, up, down, up];
    for (const [index, code] of sequence.entries()) {
      await f.key(code, 160);
      if (index < 5) {
        assert.equal(f.phase(), 'found');
        assert.equal(f.view().gesture.count, index + 1);
        assert.equal(log.stops, 0);
        assert.equal(log.ends.length, 0);
        if (index === 4) assert.equal(f.view().seq, 4);
      }
    }
    assert.equal(f.phase(), 'pair');
    assert.equal(f.view().gesture, undefined);
    assert.deepEqual(log.ends, [{ id: 'round-1', keep: true, stops: 1 }]);
    const frames = log.frames.length;
    for (const code of [...sequence, ...sequence, ...sequence, ...sequence]) await f.key(code, 120);
    assert.equal(f.phase(), 'interact');
    assert.equal(f.actions.length + f.calls.length, 0);
    await f.key(back);
    assert.equal(f.phase(), 'found');
    assert.equal(f.view().settled, true);
    assert.equal(f.view().following, false);
    assert.equal(f.view().match.boxes, undefined);
    assert.equal(f.view().match.mask, undefined);
    assert.equal(f.view().gesture, undefined);
    await f.key(tap);
    await f.clock.step(500);
    assert.equal(f.phase(), 'found');
    assert.equal(log.frames.length, frames);
    await f.charge();
    await f.clock.step(LEAP.end);
    assert.equal(f.phase(), 'interact');
    assert.equal(f.actions.length, 0);
    await f.writeQuestion();
    await f.key(tap);
    assert.deepEqual(f.actions, [
      {
        action: 'deliver',
        matchId: 'round-1',
        draftId: 'draft-2',
        clientId: f.actions[0].clientId,
        gesture: 'none',
      },
    ]);
    assert.equal(log.ends.length, 1);
    assert.equal(log.opens, 1);
    assert.equal(f.calls.length, 0);
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});
test('2-12 正常进菜单须有停摄确认，迟到/失败/断网不得延用资格；超过许可原期限退场', async () => {
  for (const mode of ['reject', 'late', 'offline', 'return', 'hide']) {
    const f = await fixture(),
      { log } = followFixture(f, { firstDelay: 0, updateDelay: 0 });
    const slow = Promise.withResolvers();
    f.api.stopFollow = () => slow.promise;
    await f.key(tap);
    await f.charge();
    assert.equal(log.stops, 1);
    assert.equal(f.phase(), 'pair');
    assert.ok(f.view().confirming);
    if (mode === 'reject') slow.reject(Error('expired'));
    if (mode === 'offline') f.app.offline();
    if (mode === 'return') f.app.press(back);
    if (mode === 'hide') f.app.hide();
    await f.clock.step(1800);
    slow.resolve({ ok: true });
    await flush();
    assert.equal(f.phase(), mode === 'return' ? 'ready' : mode === 'hide' ? 'hidden' : 'lost');
    assert.equal(f.view().match, undefined);
    assert.equal(f.actions.length + f.calls.length, 0);
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
  const f = await fixture(),
    { log } = followFixture(f, { firstDelay: 0, updateDelay: 0 });
  f.api.match = async () => ({
    ...f.found(),
    follow: true,
    w: 960,
    h: 540,
    expiresAt: f.clock.now() + 450,
  });
  await f.key(tap);
  await f.clock.step(450);
  assert.equal(f.phase(), 'expired');
  assert.equal(log.stops, 1);
  assert.equal(log.ends[0].keep, false);
  assert.equal(f.clock.size(), 0);
});
test('2-12 拒权不自动切换，编码不支持须手动单拍，能力缺失用单拍，迟到授权立即关闭', async () => {
  for (const mode of ['missing', 'permission', 'codec', 'late', 'hang']) {
    const f = await fixture(),
      { log } = followFixture(f, { firstDelay: 0 });
    const delayed = Promise.withResolvers();
    if (mode === 'permission')
      f.api.openFollow = async () => {
        throw Error('permission');
      };
    if (mode === 'missing') f.api.openFollow = () => null;
    if (mode === 'late') f.api.openFollow = () => delayed.promise;
    if (mode === 'codec' || mode === 'hang')
      f.api.openFollow = () => ({
        next: async () => {
          if (mode === 'hang') return delayed.promise;
          throw Error('followUnavailable');
        },
        stop: () => log.stops++,
      });
    f.api.match = async (_, signal, follow) => {
      assert.equal(follow, false);
      return f.found();
    };
    await f.key(tap);
    if (mode === 'missing') {
      assert.equal(f.count('photo'), 1);
      assert.equal(f.view().following, false);
    } else if (mode === 'late') {
      f.app.hide();
      delayed.resolve({ next: () => assert.fail(), stop: () => log.stops++ });
      await flush();
      assert.equal(log.stops, 1);
      assert.equal(f.phase(), 'hidden');
    } else {
      if (mode === 'hang') await f.clock.step(1200);
      assert.equal(f.phase(), 'error');
      assert.equal(f.count('photo'), 0);
      if (mode === 'permission') {
        assert.equal(f.view().title, '请允许相机权限');
        await f.clock.step(16000);
        assert.equal(f.count('photo'), 0);
      } else {
        assert.match(f.view().tip, /单拍/);
        assert.equal(log.stops, 1);
        await f.key(tap);
        assert.equal(f.count('photo'), 1);
        assert.equal(f.phase(), 'found');
        delayed.resolve(new ArrayBuffer(3));
        await flush();
        assert.equal(f.phase(), 'found');
      }
    }
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});
test('2-13 轻点、持续低频、同向、重复、抖动、慢一拍、短行程无旁路，过时退潮再发力', async () => {
  const f = await fixture();
  await f.match();
  const codes = [up, down, up, down, up, down];
  for (const gap of [15, 59, 241, 270, 300, 301, 510]) {
    for (let i = 0; i < 42; i++) await f.key(codes[i % 6], gap);
    assert.equal(f.phase(), 'found', 'gap ' + gap);
    await f.clock.step(800);
  }
  for (let i = 0; i < 15; i++) await f.key(up, 130);
  assert.equal(f.view().gesture.count, 1);
  await f.key(tap);
  assert.equal(f.view().gesture, null);
  f.app.press(tap, 'tap');
  await f.clock.step(500);
  for (const code of codes.slice(0, 5)) {
    await f.key(code, 140);
    f.app.press(code);
  }
  assert.equal(f.view().gesture.count, 5);
  await f.clock.step(300);
  assert.equal(f.view().gesture.count, 5);
  await f.clock.step(1);
  assert.equal(f.view().gesture, null);
  assert.equal(f.view().falling.count, 5);
  await f.clock.step(440);
  assert.equal(f.view().falling, null);
  for (const [i, code] of codes.entries()) await f.key(code, i === 3 ? 301 : 140);
  assert.equal(f.phase(), 'found');
  assert.equal(f.view().gesture.count, 3);
  await f.key(tap);
  await f.key(down, 120);
  assert.equal(f.view().gesture.count, 1);
  await f.clock.step(800);
  for (const code of codes) {
    await f.clock.step(120);
    f.app.press(code, 'rail', 0.49);
  }
  assert.equal(f.phase(), 'found');
  assert.equal(f.view().gesture?.count ?? 0, 0);
  for (const code of codes) {
    await f.clock.step(120);
    f.app.press(code, 'rail', 0.5);
  }
  assert.equal(f.phase(), 'pair');
  assert.equal(f.actions.length, 0);
  assert.equal(f.calls.length, 0);
});
test('2-13 各边界包含 60 ms、300 ms 与总时长 1200 ms，断网/返家/隐藏/新轮不借力', async () => {
  for (const deltas of [
    [60, 60, 60, 60, 60, 60],
    [140, 300, 180, 240, 240, 240],
    [140, 240, 240, 240, 240, 240],
  ]) {
    const f = await fixture();
    await f.match();
    for (const [i, gap] of deltas.entries()) await f.key(i % 2 ? down : up, gap);
    assert.equal(f.phase(), 'pair');
    assert.equal(f.actions.length, 0);
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
  for (const mode of ['offline', 'home', 'hide']) {
    const f = await fixture();
    await f.match();
    for (const code of [up, down, up, down, up]) await f.key(code, 160);
    if (mode === 'offline') f.app.offline();
    else if (mode === 'home') f.app.press(back);
    else {
      f.app.hide();
      f.app.open();
      await flush();
    }
    assert.ok(!f.view().gesture);
    await f.key(tap);
    await f.key(down, 120);
    assert.equal(f.phase(), 'found');
    assert.equal(f.view().gesture.count, 1);
    assert.equal(f.actions.length, 0);
  }
});

test('2-14 三档设置来自同一份规则，旧档默认逐浪，非法档位不改资料，保存取消和失联重开分离', async () => {
  assert.equal(DEFAULT_CHARGE_LEVEL, 'wave');
  assert.equal(SWIPES, 6);
  assert.equal(SWIPE_WINDOW, 1200);
  assert.deepEqual(
    chargeKeys.map((key) => Object.values(chargeRule(key))),
    [
      ['微澜', 4, 260, 780],
      ['逐浪', 6, 240, 1200],
      ['潮涌', 8, 220, 1540],
    ],
  );
  const f = await fixture(),
    saved = [];
  assert.equal(readProfile(f.snapshot(), f.clock.now()).settings.chargeLevel, 'wave');
  for (const level of [1, null, {}, '', 'other', 'constructor', 'toString']) {
    assert.throws(() =>
      readProfile(
        { ...f.snapshot(), settings: { ...f.settings, chargeLevel: level } },
        f.clock.now(),
      ),
    );
    assert.throws(() => chargeRule(level));
    assert.equal(f.settings.chargeLevel, undefined);
  }
  const save = f.api.save,
    profile = f.api.profile;
  f.api.save = async (fields) => {
    saved.push({ ...fields });
    return save(fields);
  };
  await f.go(down, down, down, tap, up, tap);
  assert.equal(f.phase(), 'chargeLevel');
  assert.equal(f.view().value, 'wave');
  await f.go(up, back);
  assert.equal(f.view().cursor, 2);
  assert.deepEqual(saved, []);
  assert.equal(f.view().settings.chargeLevel, 'wave');
  const failed = async () => {
    throw Error('offline');
  };
  f.api.save = failed;
  await f.go(tap, down, tap);
  assert.equal(f.phase(), 'saveError');
  await f.key(back);
  assert.equal(f.phase(), 'heartSettings');
  assert.equal(f.view().cursor, 2);
  assert.equal(f.view().settings.chargeLevel, 'wave');
  f.api.save = async (fields) => {
    saved.push({ ...fields });
    return save(fields);
  };
  for (const next of ['surge', 'ripple', 'wave', 'surge']) {
    await f.go(tap, down);
    assert.equal(f.view().value, next);
    await f.key(tap);
    assert.equal(f.phase(), 'heartSettings');
    assert.equal(f.view().settings.chargeLevel, next);
    assert.equal(f.view().settings.threshold, 90);
    assert.equal(f.view().settings.impactStyle, 'shy');
    assert.deepEqual(saved.at(-1), { chargeLevel: next });
  }
  await f.key(back);
  assert.equal(f.phase(), 'settings');
  assert.equal(f.view().cursor, 2);
  assert.equal(f.count('photo') + f.count('leap') + f.calls.length + f.actions.length, 0);
  f.app.hide();
  f.api.profile = failed;
  f.app.open();
  await flush();
  assert.equal(f.phase(), 'bootError');
  f.api.profile = profile;
  await f.key(tap);
  await f.match();
  assert.equal(f.view().match.chargeLevel, 'surge');
  assert.equal(saved.length, 4);
  f.app.hide();
  assert.equal(f.clock.size(), 0);
});

test('2-13 / 2-14 各档精确边界、持续偏慢、同向、颤动、短行程、余滑，仅蓄满一次进入双鲸', async () => {
  for (const level of chargeKeys) {
    const { swipes, average, window } = chargeRule(level);
    const f = await fixture();
    f.settings.chargeLevel = level;
    f.app.hide();
    f.app.open();
    await flush();
    await f.match();
    assert.equal(f.view().match.chargeLevel, level);
    for (const gap of [average + 1, 300, 301, 59]) {
      for (let i = 0; i < swipes * 3; i++) await f.key(i % 2 ? down : up, gap);
      assert.equal(f.phase(), 'found');
      assert.equal(f.count('leap'), 0);
      await f.clock.step(900);
    }
    for (let i = 0; i < swipes + 2; i++) await f.key(up, 140);
    assert.equal(f.view().gesture.count, 1);
    await f.key(tap);
    for (let i = 0; i < swipes * 2; i++) {
      await f.clock.step(120);
      f.app.press(i % 2 ? down : up, 'rail', 0.499);
    }
    assert.equal(f.phase(), 'found');
    assert.equal(f.count('leap'), 0);
    const begin = f.clock.now();
    for (let i = 0; i < swipes; i++) {
      if (i) await f.clock.step(average);
      assert.equal(f.phase(), 'found');
      f.app.press(i % 2 ? down : up, 'rail', 0.5);
    }
    assert.equal(f.clock.now() - begin, window);
    assert.equal(f.phase(), 'pair');
    assert.equal(f.count('leap'), 1);
    const at = f.view().at;
    for (const code of [up, down, tap, up, down, up, tap]) await f.key(code, 140);
    assert.equal(f.count('leap'), 1);
    assert.equal(f.phase(), 'pair');
    await f.clock.step(LEAP.end - 1 - (f.clock.now() - at));
    assert.equal(f.phase(), 'pair');
    await f.clock.step(1);
    assert.equal(f.phase(), 'interact');
    for (const key of [up, down, up, down]) await f.key(key, 100);
    assert.equal(f.calls.length + f.actions.length, 0);
    assert.equal(f.count('media'), 0);
    await f.key(back);
    assert.equal(f.view().match.chargeLevel, level);
    assert.equal(f.view().gesture, undefined);
    assert.equal(f.count('photo'), 1);
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});
test('2-11 / 2-14 发起时冻结档位，首帧和后续跟随均不能替换节奏或本拍增量', async () => {
  for (const level of chargeKeys) {
    const f = await fixture(),
      { log } = followFixture(f, { firstDelay: 100, updateDelay: 0, style: 'excited' });
    f.settings.chargeLevel = level;
    f.app.hide();
    f.app.open();
    await flush();
    const a = f.api.match,
      b = f.api.track;
    f.api.match = async (...args) => ({ ...(await a(...args)), chargeLevel: 'invalid' });
    f.api.track = async (...args) => ({ ...(await b(...args)), chargeLevel: 'invalid' });
    await f.key(tap);
    f.settings.chargeLevel = level === 'surge' ? 'ripple' : 'surge';
    await f.clock.step(500);
    const m = f.view().match;
    assert.equal(m.chargeLevel, level);
    assert.equal(m.impactStyle, 'excited');
    assert.equal(m.score - m.appliedThreshold, 1);
    assert.ok(f.view().seq > 0);
    await f.charge(130);
    assert.equal(f.phase(), 'pair');
    assert.equal(f.count('leap'), 1);
    assert.equal(log.stops, 1);
    assert.equal(log.scores.length, 1);
    assert.equal(log.ends[0].keep, true);
    await f.clock.step(LEAP.end);
    await f.writeQuestion();
    await f.key(tap);
    assert.deepEqual(f.actions, [
      {
        action: 'deliver',
        gesture: 'none',
        clientId: f.actions[0].clientId,
        draftId: 'draft-2',
        matchId: 'round-1',
      },
    ]);
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});
test('2-14 双鲸声音无能力也可完成；确认迟到、拒绝、打断、隐藏和重新打开不重播', async () => {
  for (const cancel of ['back', 'hide', 'offline', 'complete']) {
    const f = await fixture({ muted: cancel === 'complete' });
    for (let n = 0; n < 3; n++) {
      await f.match();
      await f.charge(108);
      assert.equal(f.phase(), 'pair');
      assert.equal(f.count('leap'), cancel === 'complete' ? 0 : n + 1);
      const before = f.count('silence');
      if (cancel === 'back') await f.key(back);
      if (cancel === 'hide') f.app.hide();
      if (cancel === 'offline') f.app.offline();
      await f.clock.step(LEAP.end + 100);
      assert.ok(f.count('silence') > before);
      assert.equal(
        f.phase(),
        { back: 'found', hide: 'hidden', offline: 'lost', complete: 'interact' }[cancel],
      );
      assert.equal(f.actions.length + f.calls.length, 0);
      f.app.hide();
      assert.equal(f.clock.size(), 0);
      f.app.open();
      await flush();
    }
    f.app.hide();
  }
  for (const ok of [false, true]) {
    const f = await fixture();
    followFixture(f, { firstDelay: 0, updateDelay: 0 });
    const barrier = Promise.withResolvers();
    f.api.stopFollow = () => barrier.promise;
    await f.key(tap);
    await f.charge();
    await f.clock.step(600);
    assert.equal(f.count('leap'), 0);
    barrier.resolve({ ok });
    await flush();
    assert.equal(f.count('leap'), Number(ok));
    if (ok) assert.equal(f.view().at, f.clock.now());
    await f.clock.step(LEAP.end);
    assert.equal(f.phase(), ok ? 'interact' : 'lost');
    f.app.hide();
  }
});

test('2-15 移动跟随不重置 10 秒时钟，未完成的尝试与点按不提前催促，文案只浮现一轮', async () => {
  const f = await fixture(),
    { log } = followFixture(f, { firstDelay: 0, updateDelay: 0 });
  await f.key(tap);
  const hitAt = f.view().at;
  const hint = () => hintOpacity(f.view(), f.clock.now());
  assert.equal(hint(), 0);
  await f.key(tap);
  f.app.press(tap, 'tap');
  assert.equal(hint(), 0);
  await f.key(up, 130);
  await f.key(down, 130);
  await f.clock.step(400);
  assert.ok(chargeState(f.view(), f.clock.now()).falling);
  assert.equal(hint(), 0);
  await f.clock.step(9900 - (f.clock.now() - hitAt));
  assert.equal(hint(), 0);
  assert.equal(f.view().at, hitAt);
  assert.ok(f.view().seq > 40);
  await f.clock.step(100);
  assert.equal(hint(), 0);
  await f.clock.step(240);
  assert.equal(hint(), 0.5);
  await f.clock.step(400);
  assert.equal(hint(), 1);
  await f.clock.step(2040);
  assert.equal(hint(), 0.5);
  await f.clock.step(320);
  assert.equal(hint(), 0);
  assert.equal(f.clock.now() - hitAt, 13000);
  assert.equal(f.view().at, hitAt);
  assert.equal(f.view().seq, 65);
  assert.equal(log.scores.length, 1);
  await f.key(tap);
  await f.clock.step(10100);
  assert.equal(hint(), 0);
  assert.equal(f.actions.length + f.calls.length, 0);
  f.app.hide();
  assert.equal(f.clock.size(), 0);
});

test('2-15 手势和失跟优先，成功后从菜单返回不再次浮字，退出或后台后新轮独立计时', async () => {
  for (const kind of ['sliding', 'interrupted', 'lost', 'back', 'hide', 'full']) {
    const f = await fixture();
    followFixture(f, { firstDelay: 0, updateDelay: 0 });
    await f.key(tap);
    const seen = () => hintOpacity(f.view(), f.clock.now());
    await f.clock.step(kind === 'interrupted' ? 10800 : 9900);
    if (kind === 'sliding' || kind === 'interrupted') {
      if (kind === 'interrupted') assert.equal(seen(), 1);
      await f.key(up, 20);
      await f.key(down, 120);
      assert.equal(seen(), 0);
      await f.clock.step(850);
      assert.equal(seen(), 0);
      assert.equal(f.phase(), 'found');
    } else if (kind === 'full') {
      await f.charge(80);
      assert.equal(f.phase(), 'pair');
      await f.clock.step(LEAP.end);
      await f.key(back);
      assert.equal(f.view().settled, true);
      await f.clock.step(11000);
      assert.equal(seen(), 0);
    } else {
      if (kind === 'lost') f.app.offline();
      if (kind === 'back') f.app.press(back);
      if (kind === 'hide') {
        f.app.hide();
        f.app.open();
        await flush();
      }
      await f.clock.step(1100);
      assert.ok(!f.view().match);
      await f.key(tap);
      await f.clock.step(800);
      assert.equal(seen(), 0);
      await f.clock.step(10200);
      assert.equal(seen(), 1);
    }
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});

test('2-16 语聊等待态只显示本人昵称与类型，撤回、拒绝和超时均不启动麦克风', async () => {
  const kind = 'voice';
  for (const action of ['withdraw', 'return', 'declined', 'timeout']) {
    const f = await fixture();
    await f.inviteVoice();
    const pending = f.view();
    assert.equal(pending.kind, kind);
    assert.equal(pending.name, f.settings.userId);
    assert.equal(pending.mode, 'local');
    assert.equal(pending.messages, undefined);
    assert.deepEqual(f.actions, [{ action: 'invite', matchId: 'round', kind }]);
    await f.clock.step(1830);
    assert.equal(f.view().at, pending.at);
    if (action === 'declined') {
      f.peer().status = action;
      f.peer().revision++;
      await f.clock.step(910);
    }
    if (action === 'timeout') await f.clock.step(30001);
    if (action === 'withdraw' || action === 'return') await f.key(action === 'return' ? back : tap);
    assert.equal(f.phase(), action === 'timeout' ? 'expired' : 'notice');
    assert.match(
      f.view().title,
      action === 'timeout' ? /超时/ : action === 'declined' ? /婉拒/ : /撤回/,
    );
    assert.equal(f.view().name, undefined);
    assert.equal(f.view().messages, undefined);
    if (action === 'withdraw' || action === 'return')
      assert.deepEqual(f.actions.at(-1), { action: 'cancel', id: 'pair' });
    f.peer().status = 'accepted';
    f.peer().revision++;
    await f.clock.step(3500);
    assert.equal(f.calls.length + f.count('media') + f.count('mic'), 0);
    assert.equal(
      f.actions.some((a) => a.action === 'send'),
      false,
    );
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});

const greeting = '你好，很高兴认识你！';
const warningText = '你怎么这么安静？';
const wiped = (clip) => !new Uint8Array(clip).some(Boolean);
async function letterDictation(f, withVoice, text, bytes) {
  await f.go(tap, withVoice ? up : down, tap);
  assert.equal(f.phase(), 'dictate');
  assert.equal(f.last().purpose, 'text');
  assert.equal(f.last().options.attachVoice, withVoice);
  f.last().events.final(text, bytes);
  await flush();
}
async function letterTone(f) {
  await f.menu();
  await f.go(tap, tap, tap, tap);
  assert.equal(f.phase(), 'tone');
}

test('2-17 / 2-19 只有动作步骤识别拍、摸，可不附动作；另行确认且投送只带服务端草稿标识', async () => {
  for (const gesture of ['none', 'pat', 'stroke']) {
    const f = await fixture();
    await letterTone(f);
    assert.equal(f.writes.length, 2);
    const [suggest, prepare] = f.writes;
    assert.deepEqual(suggest, { action: 'suggest', matchId: 'round' });
    assert.deepEqual(prepare, {
      action: 'prepare',
      matchId: 'round',
      text: '你喜欢海边的落日吗？',
    });
    assert.equal(f.view().rating, 'friendly');
    assert.equal(f.view().draftId, undefined);
    assert.equal(f.view().draft, undefined);
    await f.key(up);
    assert.equal(f.view().draft, prepare.text);
    await f.key(tap);
    assert.equal(f.writes.length, 2, 'checking the original does not regenerate a draft');
    if (gesture === 'none') await f.key(down);
    else {
      await f.key(tap);
      assert.equal(f.phase(), 'attachment');
      if (gesture === 'pat') await f.key(tap);
      else {
        f.app.press(up, 'rail', 0.31);
        await f.clock.step(120);
        f.app.press(down, 'rail', 0.4);
        assert.equal(f.view().sweep, null);
        await f.key(up);
        await f.key(down, 1101);
        assert.equal(f.phase(), 'attachment');
        await f.key(down);
        await f.key(up, 150);
      }
    }
    assert.equal(f.phase(), 'confirmLetter');
    assert.equal(f.view().gesture, gesture);
    await f.clock.step(10);
    f.app.press(tap, 'tap');
    await flush();
    assert.deepEqual(f.actions, []);
    await f.key(tap);
    assert.equal(f.phase(), 'unread');
    const body = f.actions[0];
    assert.deepEqual(body, {
      action: 'deliver',
      matchId: 'round',
      draftId: 'draft-2',
      clientId: body.clientId,
      gesture,
    });
    assert.ok(body.clientId);
    assert.equal(f.actions.length, 1);
    assert.equal(f.view().messages, undefined);
    assert.equal(f.view().draft, undefined);
    assert.deepEqual(f.view().preview, { rating: 'friendly' });
    assert.equal(f.calls.length + f.clips.length, 0);
    await f.key(tap);
    assert.deepEqual(f.actions[1], { action: 'cancel', id: 'pair' });
    assert.equal(f.phase(), 'notice');
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});

test('2-17 首封长原话先逐页核对，退回、重说、上翻及复核不泄漏、不意外提交', async () => {
  const original = '海'.repeat(35) + '👩‍🚀' + '鲸'.repeat(162);
  assert.equal(Array.from(original).length, 200);
  const f = await fixture();
  await f.menu();
  const accidental = exampleClip();
  await letterDictation(f, false, original, accidental);
  assert.ok(wiped(accidental));
  assert.equal(f.view().hasVoice, false);
  const pages = messagePages(f.view());
  assert.equal(pages.length, 6);
  assert.equal(pages.map((x) => x.text).join(''), original);
  assert.ok(pages[0].text.endsWith('👩‍🚀'));
  await f.go(tap, tap, up);
  assert.equal(f.view().page, 1);
  await f.key(back);
  assert.equal(f.phase(), 'compose');
  assert.equal(f.view().draft, undefined);
  assert.deepEqual(f.writes, []);
  await f.key(tap);
  f.last().events.final(original + 'a');
  assert.equal(f.phase(), 'listenError');
  assert.deepEqual(f.writes, []);
  await f.key(tap);
  f.last().events.final(original);
  for (let i = 1; i < pages.length; i++) {
    await f.key(tap);
    assert.equal(f.view().page, i);
    assert.equal(f.writes.length, 0);
  }
  await f.key(tap);
  assert.equal(f.phase(), 'tone');
  assert.equal(f.writes[0].text, original);
  await f.key(back);
  assert.equal(f.view().page, 0);
  assert.equal(f.view().draft, original);
  await f.go(back, back);
  assert.equal(f.phase(), 'interact');
  assert.equal(f.actions.length, 0);
  f.app.hide();
  assert.equal(f.clock.size(), 0);
});

test('2-17 / 2-19 暂不可用、内容拦截、非法评级或旧自由摘要一律中止，不把模型输出交给界面', async () => {
  for (const error of [
    'unknown',
    'obsolete',
    'content_rejected',
    'invalid_rating',
    'compose_timeout',
    'compose_unavailable',
    'draft_expired',
  ]) {
    const f = await fixture();
    await f.menu();
    await f.go(tap, tap, tap);
    f.api.compose = async () => {
      if (['unknown', 'obsolete'].includes(error))
        return {
          source: 'model',
          draftId: 'private-draft',
          rating: error === 'unknown' ? 'unsafe' : 'friendly',
          expiresAt: f.clock.now() + 35000,
          ...(error === 'obsolete' ? { summary: '不能显示的猜测' } : {}),
        };
      throw Error(error);
    };
    await f.key(tap);
    assert.equal(f.phase(), error === 'draft_expired' ? 'expired' : 'composeError');
    assert.doesNotMatch(JSON.stringify(f.view()), /不能显示|private-draft|落日|unsafe/);
    assert.equal(f.actions.length, 0);
    if (error === 'content_rejected') assert.match(f.view().title, /换一句/);
    if (error === 'invalid_rating') assert.match(f.view().title, /无法判断/);
    if (error !== 'draft_expired') {
      await f.key(tap);
      assert.equal(f.phase(), 'compose');
    }
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
  const f = await fixture();
  await f.menu();
  await f.key(tap);
  f.api.compose = async () => ({ source: 'model', questions: ['重复', '重复', '问题'] });
  await f.key(tap);
  assert.equal(f.phase(), 'composeError');
  assert.equal(f.view().questions, undefined);
});

test('2-17 / 2-18 未决检查、上传与迟到结果在取消、过期、切后台或弱网时清理', async () => {
  for (const interrupted of [
    'prepare',
    'timeout',
    'hide',
    'offline',
    'attach',
    'upload-timeout',
    'draft',
  ]) {
    const f = await fixture();
    await f.menu();
    const bytes = exampleClip();
    await letterDictation(f, true, greeting, bytes);
    const deferred = Promise.withResolvers();
    let signal;
    const result = {
      source: 'local',
      rating: 'friendly',
      draftId: 'private',
      expiresAt: f.clock.now() + 32000,
    };
    if (['attach', 'upload-timeout', 'draft'].includes(interrupted)) {
      if (interrupted === 'draft')
        f.api.compose = async () => ({ ...result, expiresAt: f.clock.now() + 690 });
      await f.go(tap, down);
      f.api.attachVoice = (id, b, s) => {
        assert.equal(b, bytes);
        signal = s;
        return deferred.promise;
      };
      await f.key(tap);
      assert.equal(f.phase(), 'attaching');
      if (interrupted === 'draft') await f.clock.step(172);
      else if (interrupted === 'upload-timeout') await f.clock.step(6900);
      else await f.key(back);
    } else {
      f.api.compose = (_, s) => {
        signal = s;
        return deferred.promise;
      };
      await f.key(tap);
      assert.equal(f.phase(), 'preparing');
      if (interrupted === 'prepare') await f.key(back);
      else if (interrupted === 'timeout') await f.clock.step(12300);
      else f.app[interrupted]();
    }
    const phase = {
      prepare: 'review',
      timeout: 'composeError',
      hide: 'hidden',
      offline: 'notice',
      attach: 'compose',
      'upload-timeout': 'clipError',
      draft: 'expired',
    }[interrupted];
    assert.equal(f.phase(), phase);
    assert.ok(signal.aborted);
    deferred.resolve(interrupted === 'prepare' ? result : { ok: true });
    await flush();
    assert.equal(f.phase(), phase);
    assert.deepEqual(f.actions, []);
    if (!['review', 'clipError'].includes(phase)) assert.ok(wiped(bytes), interrupted);
    f.app.hide();
    assert.ok(wiped(bytes));
    assert.equal(f.clock.size(), 0);
  }
});

test('2-18 只能主动附本人原声，移除、失败、重新确认和重试的上传顺序及清理', async () => {
  for (const mode of ['send', 'remove', 'missing', 'retry', 'text-only', 'permission', 'resay']) {
    const f = await fixture();
    await f.menu();
    const bytes = exampleClip();
    await f.go(tap, up, tap);
    assert.equal(f.last().options.attachVoice, true);
    assert.equal(f.view().attachVoice, true);
    const events = f.last().events;
    events.recording('recording');
    assert.equal(f.view().recording, 'recording');
    if (mode === 'permission') {
      events.fail(Error('permission'));
      assert.equal(f.phase(), 'listenError');
      await f.key(back);
      events.final(greeting, bytes);
      assert.ok(wiped(bytes));
      assert.equal(f.phase(), 'compose');
      assert.deepEqual(f.actions, []);
      assert.equal(f.clips.length, 0);
      f.app.hide();
      continue;
    }
    events.final(greeting, ['missing', 'resay'].includes(mode) ? null : bytes);
    if (mode === 'missing' || mode === 'resay') {
      assert.equal(f.phase(), 'clipError');
      assert.equal(f.view().canRetry, false);
      if (mode === 'missing') await f.key(up);
      else {
        await f.key(tap);
        assert.equal(f.last().options.attachVoice, true);
        f.last().events.final(greeting, bytes);
      }
    }
    assert.equal(f.phase(), 'review');
    assert.equal(f.view().hasVoice, mode !== 'missing');
    assert.equal(f.view().draft, greeting);
    assert.equal(f.clips.length, 0);
    await f.go(tap, down);
    assert.equal(f.phase(), 'confirmLetter');
    assert.equal(f.clips.length, 0);
    const upload = f.api.attachVoice;
    let attempts = 0;
    f.api.attachVoice = async (...args) => {
      assert.ok(validClip(args[1]));
      assert.deepEqual(f.actions, []);
      if (++attempts === 1 && ['retry', 'text-only'].includes(mode)) throw Error('upload');
      return upload(...args);
    };
    if (mode === 'remove') {
      await f.key(up);
      assert.ok(wiped(bytes));
      assert.equal(f.view().hasVoice, false);
    }
    await f.key(tap);
    if (['retry', 'text-only'].includes(mode)) {
      assert.equal(f.phase(), 'clipError');
      assert.ok(f.view().canRetry);
      if (mode === 'text-only') {
        await f.key(up);
        assert.equal(f.phase(), 'confirmLetter');
        assert.equal(f.view().hasVoice, false);
        assert.ok(wiped(bytes));
        assert.deepEqual(f.actions, []);
      }
      await f.key(tap);
    }
    assert.equal(f.phase(), 'unread');
    const attached = ['send', 'retry', 'resay'].includes(mode);
    assert.equal(f.actions.length, 1);
    assert.equal(f.actions[0].hasVoice, attached ? true : undefined);
    assert.equal(f.clips.length, attached ? 1 : 0);
    assert.equal(attempts, mode === 'retry' ? 2 : mode === 'text-only' ? 1 : attached ? 1 : 0);
    if (mode !== 'missing') assert.ok(wiped(bytes));
    assert.equal(JSON.stringify(f.view()).includes(greeting), false);
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});

test('2-17 / 2-18 / 2-19 镜片双角色与真实本地服务贯通，先开接收、分别同意、原话和原声分权', async (t) => {
  const { createEncounter } = await import('../server/encounter-state.mjs');
  const { createInbox } = await import('../agent/pages/inbox/inbox.js');
  for (const mode of ['blocked', 'accept', 'decline', 'disable', 'cancel']) {
    const f = await fixture();
    const server = createEncounter({ bound: true, now: f.clock.now });
    t.after(() => server.close());
    const match = server.finishScan(server.beginScan(), f.found());
    const trace = [],
      sounds = [];
    let clientId;
    f.api.match = async () => match;
    f.api.compose = (body, signal) => server.compose('sender', body, signal);
    f.api.attachVoice = (id, bytes, signal) => {
      trace.push('attach');
      return server.attach('sender', id, async () => Buffer.from(new Uint8Array(bytes)), signal);
    };
    f.api.encounter = (body, signal) => {
      if (!body) return server.read('sender');
      if (body.action === 'deliver') clientId = body.clientId;
      trace.push(body.action);
      return server.command('sender', body, () => '外层不应出现的自由昵称', signal);
    };
    const peer = createInbox({
      clock: f.clock,
      synthetic: true,
      api: {
        receiving: (value) =>
          server.receiving('peer', value == null ? undefined : { enabled: value }),
        read: () => server.read('peer'),
        command: (action, id, signal) => server.command('peer', { action, id }, undefined, signal),
        async play(id, clientId) {
          trace.push('play');
          let out;
          await server.play('peer', { id, clientId }, server.scope('play'), async (data) => {
            out = Uint8Array.from(data).buffer;
          });
          return out;
        },
      },
      playClip(bytes) {
        assert.ok(validClip(bytes));
        sounds.push('start');
        return { stop: () => sounds.push('stop') };
      },
    });
    const press = async (code) => {
      await f.clock.step(250);
      peer.press(code);
      await flush();
    };
    peer.open();
    await flush();
    assert.equal(peer.view().phase, 'off');
    if (mode !== 'blocked') {
      await press(tap);
      assert.equal(peer.view().phase, 'idle');
    }
    await f.menu();
    const raw = mode === 'accept' ? warningText : greeting;
    const bytes = exampleClip();
    await letterDictation(f, true, raw, bytes);
    await f.key(tap);
    assert.equal(f.view().rating, mode === 'accept' ? 'caution' : 'friendly');
    await f.go(tap, up, down);
    assert.equal(f.phase(), 'confirmLetter');
    assert.deepEqual(trace, []);
    await f.key(tap);
    await flush();
    assert.deepEqual(trace, ['attach', 'deliver']);
    assert.ok(wiped(bytes));
    if (mode === 'blocked') {
      assert.equal(f.phase(), 'notice');
      assert.equal(f.view().title, '暂时无法送达');
      await press(tap);
      await f.clock.step(2400);
      assert.equal(server.read('peer').status, 'idle');
      assert.deepEqual(trace, ['attach', 'deliver']);
      await f.go(tap, tap);
      assert.equal(f.phase(), 'compose');
    } else {
      assert.equal(f.phase(), 'unread');
      await f.clock.step(910);
      const unread = server.read('peer');
      const { id } = unread;
      assert.match(unread.from, /^小鲸[0-9A-F]{4}$/);
      assert.deepEqual(unread.preview, { rating: mode === 'accept' ? 'caution' : 'friendly' });
      assert.equal(unread.messages.length, 0);
      assert.equal(server.scope('play'), undefined);
      assert.doesNotMatch(JSON.stringify(unread), /外层|怎么|认识|draftId|summary|questions|score/);
      assert.throws(() => server.play('peer', { id, clientId }, undefined, assert.fail));
      assert.equal(peer.view().phase, 'preview');
      assert.equal(peer.view().trustedId, undefined);
      if (mode === 'cancel') await f.key(tap);
      else if (mode === 'disable') {
        await press(down);
        await press(tap);
      } else {
        await press(tap);
        assert.equal(peer.view().phase, 'decision');
        assert.equal(peer.view().trustedId, unread.from);
        assert.doesNotMatch(JSON.stringify(peer.view()), /怎么|认识|draftId/);
        if (mode === 'accept') await press(down);
        await press(tap);
        await flush();
      }
      await f.clock.step(905);
      if (mode === 'accept') {
        assert.equal(peer.view().phase, 'letter');
        assert.equal(peer.view().pages[0].text, raw);
        assert.equal(f.phase(), 'text');
        assert.equal(f.view().messages[0].text, raw);
        assert.deepEqual(sounds, []);
        assert.deepEqual(trace, ['attach', 'deliver']);
        assert.throws(() =>
          server.play('sender', { id, clientId }, server.scope('play'), assert.fail),
        );
        await press(tap);
        assert.deepEqual(sounds, ['start']);
        await press(back);
        await f.clock.step(905);
        assert.deepEqual(sounds, ['start', 'stop']);
      } else {
        assert.equal(sounds.length, 0);
        assert.ok(!['text', 'letter'].includes(f.phase()));
        assert.ok(!['decision', 'letter', 'preview', 'badge'].includes(peer.view().phase));
      }
      assert.equal(server.scope('play'), undefined);
      assert.throws(() => server.play('peer', { id, clientId }, id, assert.fail));
    }
    peer.hide();
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});

test('2-17 / 2-19 未确认送达须由本人重试同一草稿，错评级、附音或非空未读回执不能放行', async () => {
  for (const cause of ['lost', 'invalid-rating', 'voice', 'gesture', 'summary', 'plaintext']) {
    const f = await fixture();
    await f.menu();
    await f.writeQuestion();
    const base = f.api.encounter;
    const deliveries = [];
    f.api.encounter = async (body, signal) => {
      const frame = await base(body, signal);
      if (body?.action === 'deliver' && deliveries.push(body) === 1) {
        if (cause === 'lost') throw Error('rtm_unconfirmed');
        if (cause === 'voice') frame.preview.hasVoice = true;
        if (cause === 'gesture') frame.preview.gesture = 'stroke';
        if (cause === 'invalid-rating') frame.preview.rating = 'unknown';
        if (cause === 'summary') frame.preview.summary = 'not permitted';
        if (cause === 'plaintext') frame.messages = [{ text: 'not permitted' }];
      }
      return frame;
    };
    await f.key(tap);
    assert.equal(f.phase(), 'deliveryError', cause);
    assert.doesNotMatch(JSON.stringify(f.view()), /not permitted/);
    await f.clock.step(3500);
    assert.equal(deliveries.length, 1);
    await f.key(tap);
    assert.deepEqual(deliveries[0], deliveries[1]);
    assert.equal(f.phase(), 'unread');
    await f.accept();
    assert.equal(f.phase(), 'text');
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});

test('2-17 / 2-19 晚到投递只撤回自己的旧信，同意回执必须属于同一封信', async () => {
  const f = await fixture();
  await f.menu();
  await f.writeQuestion();
  const late = Promise.withResolvers(),
    base = f.api.encounter;
  f.api.encounter = (body, signal) =>
    body?.action === 'deliver' ? late.promise : base(body, signal);
  await f.key(tap);
  assert.equal(f.phase(), 'delivering');
  await f.key(back);
  assert.equal(f.phase(), 'notice');
  late.resolve({ id: 'late', kind: 'text', status: 'unread' });
  await flush();
  assert.deepEqual(f.actions, [{ action: 'cancel', id: 'late' }]);
  assert.equal(f.phase(), 'notice');
  f.app.hide();
  for (const change of [
    (m) => (m.clientId = 'other'),
    (m) => (m.text = '错误原话'),
    (m) => (m.gesture = 'pat'),
    (m) => (m.from = 'peer'),
    (m) => (m.hasVoice = true),
  ]) {
    const g = await fixture();
    await g.deliverQuestion();
    const mock = g.api.encounter;
    g.api.encounter = async (body, signal) => {
      const raw = await mock(body, signal);
      if (raw.status === 'accepted') change(raw.messages[0]);
      return raw;
    };
    await g.accept();
    assert.equal(g.phase(), 'notice');
    assert.equal(g.view().messages, undefined);
    assert.equal(g.calls.length, 0);
    g.app.hide();
    assert.equal(g.clock.size(), 0);
  }
});

test('2-23 首封听写从输入就绪计时，两种模式 9999 ms 仍可说话，10000 ms 同步停采，稍晚终稿只供确认', async () => {
  assert.equal(FIRST_LETTER_MS, 10000);
  for (const attach of [false, true]) {
    const f = await fixture();
    await f.menu();
    const speech = f.voice.speech;
    f.voice.speech = (purpose, events, options) => {
      const scope = speech(purpose, events, options);
      scope.start = async () => events.state({ lifecycle: 'running', media: 'connected' });
      return scope;
    };
    await f.go(tap, attach ? up : down, tap);
    const { events, options } = f.last();
    assert.deepEqual(options, { firstLetter: true, attachVoice: attach });
    assert.equal(f.view().inputAt, undefined);
    await f.clock.step(19500);
    assert.equal(f.phase(), 'dictate');
    const stale = exampleClip();
    events.final('握手前的旧稿', stale);
    assert.ok(wiped(stale));
    const at = f.clock.now();
    events.inputReady();
    if (attach) events.recording('recording');
    await f.clock.step(9800);
    events.inputReady();
    await f.clock.step(199);
    assert.equal(f.view().inputAt, at);
    assert.equal(f.view().finalizing, false);
    assert.equal(f.count('input-stop'), 0);
    assert.equal(f.count('stop'), 0);
    if (attach) assert.equal(f.view().recording, 'recording');
    await f.clock.step(1);
    assert.equal(f.count('input-stop'), 1);
    assert.equal(f.view().finalizing, true);
    assert.equal(f.view().recording, null);
    assert.equal(f.count('stop'), 0);
    events.recording('recording');
    assert.equal(f.view().recording, null);
    await f.clock.step(800);
    const bytes = attach ? exampleClip(80000) : undefined;
    events.final(greeting, bytes);
    await flush();
    assert.equal(f.phase(), 'review');
    assert.equal(f.view().draft, greeting);
    assert.equal(f.view().hasVoice, attach);
    assert.equal(f.count('stop'), 1);
    assert.equal(f.count('input-stop'), 1);
    const late = exampleClip();
    events.final('第二句', late);
    assert.ok(wiped(late));
    await f.clock.step(11500);
    assert.equal(f.phase(), 'review');
    assert.deepEqual(f.actions, []);
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.clips, []);
    await f.key(back);
    assert.equal(f.phase(), 'compose');
    if (bytes) assert.ok(wiped(bytes));
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});

test('2-23 先说完、无终稿、缺附件、用户取消、重说与跨轮迟到结果互不污染', async () => {
  for (const scenario of [
    'early',
    'empty',
    'delayed',
    'cancel',
    'missing',
    'late-clip',
    'offline',
    'hide',
  ]) {
    const f = await fixture();
    await f.menu();
    await f.go(tap, up, tap);
    const old = f.last().events;
    if (scenario === 'early') {
      await f.clock.step(373);
      old.final(greeting, exampleClip());
      assert.equal(f.phase(), 'review');
      await f.clock.step(10400);
      assert.equal(f.view().draft, greeting);
    } else if (scenario === 'empty') {
      old.final('   ');
      assert.equal(f.phase(), 'listenError');
    } else {
      await f.clock.step(FIRST_LETTER_MS);
      assert.equal(f.view().finalizing, true);
      if (scenario === 'cancel') await f.key(back);
      if (scenario === 'hide') f.app.hide();
      if (scenario === 'offline') f.app.offline();
      if (scenario === 'missing') {
        old.final(greeting);
        assert.equal(f.phase(), 'clipError');
      }
      if (scenario === 'delayed' || scenario === 'late-clip') {
        await f.clock.step(FINAL_GRACE_MS - 1);
        assert.equal(f.phase(), 'dictate');
        await f.clock.step(1);
        assert.equal(f.phase(), 'listenError');
        assert.match(f.view().title, /没听清/);
        await f.clock.step(5200);
        assert.equal(f.calls.length, 1);
        await f.key(tap);
        assert.equal(f.calls.length, 2);
        assert.equal(f.phase(), 'dictate');
      }
      const previous = f.phase(),
        late = exampleClip();
      old.final('上一轮', late);
      old.inputReady();
      assert.equal(f.phase(), previous);
      assert.ok(wiped(late));
      if (scenario === 'delayed') {
        const fresh = f.last().events;
        fresh.final('新一句', exampleClip());
        assert.equal(f.view().draft, '新一句');
      }
    }
    assert.equal(f.count('input-stop'), scenario === 'delayed' ? 2 : 1);
    assert.equal(f.actions.length + f.writes.length + f.clips.length, 0);
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});

test('2-23 仅首封启用时限，推荐问题、ID、获准文字回复、助手、语聊和阅读沿用各自时钟', async () => {
  for (const scene of ['id', 'question', 'reply', 'assistant', 'voice']) {
    const f = await fixture({ cloud: true });
    if (scene === 'id') await f.go(down, tap, tap);
    if (scene === 'question') {
      await f.menu();
      await f.go(tap, tap);
    }
    if (scene === 'reply') {
      await f.deliverQuestion();
      await f.accept();
      await f.key(tap);
    }
    if (scene === 'assistant') {
      await f.menu();
      await f.go(up, tap);
    }
    if (scene === 'voice') {
      await f.inviteVoice();
      await f.accept();
      await f.key(tap);
    }
    const phase = f.phase();
    assert.ok(['dictate', 'questions', 'assistant', 'room'].includes(phase), scene);
    if (f.last()) assert.ok(!f.last().options.firstLetter && !f.last().options.attachVoice);
    await f.clock.step(14000);
    assert.equal(f.phase(), phase);
    assert.equal(f.count('input-stop'), 0);
    if (scene === 'reply') {
      f.last().events.final('回复');
      assert.equal(f.phase(), 'review');
      await f.clock.step(16500);
      assert.equal(f.view().draft, '回复');
      assert.ok(f.count('heartbeat') >= 30);
    }
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});

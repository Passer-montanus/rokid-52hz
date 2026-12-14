import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as idle } from 'node:timers/promises';
import { createLens } from '../agent/pages/meet/lens.js';
import { createLensApi } from '../agent/pages/meet/api.js';
import {
  chargeRule,
  LEAP,
  MAX_FRAME_AGE_MS,
  FOLLOW_INTERVAL_MS,
  SWIPE_GAP,
  SWIPE_DECAY,
  impactIntensity,
  FIRST_LETTER_MS,
  FINAL_GRACE_MS,
} from '../agent/pages/meet/model.js';
import { syntheticShot, syntheticSource } from '../mac/web/scenes.mjs';
import { startLocal } from '../mac/host.mjs';
import { demoSpeech, SAMPLE, TRANSCRIPT_DELAY_MS } from '../mac/web/demo-speech.mjs';
import { hintOpacity } from '../agent/pages/meet/paint.js';

// Only this instance's clock advances. The application, proxy, service,
// eligibility checks and tracker use their normal implementations.
async function run(
  t,
  { chargeLevel = 'wave', impactStyle = 'shy', threshold = 95, scene = 'moving', speech } = {},
) {
  let time = Date.now();
  const timers = new Map();
  const clock = {
    now: () => time,
    setTimeout(fn, ms) {
      const ticket = {};
      timers.set(ticket, { fn, at: time + Math.max(0, ms) });
      return ticket;
    },
    clearTimeout(ticket) {
      timers.delete(ticket);
    },
  };
  const app = await startLocal({ now: clock.now, seed: 'jingyu-demo', recognitionMs: 0 });
  const requests = [],
    frames = [],
    releases = [],
    stops = [],
    effects = [],
    impacts = [];
  let current,
    active = 0,
    peak = 0;
  const pending = new Set();
  const api = createLensApi({ url: app.sender, authorization: 'simulator' }, async (url, opts) => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path === '/api/track/end') stops.push(JSON.parse(opts.body).keep);
    if (path === '/api/track') peak = Math.max(peak, ++active);
    try {
      return await fetch(url, { ...opts, headers: { ...opts.headers, 'X-Jingyu-View': '1' } });
    } finally {
      if (path === '/api/track') active--;
    }
  });
  await api.save({ preference: 'any', chargeLevel, impactStyle, threshold });
  for (const name of Object.keys(api)) {
    const send = api[name];
    api[name] = (...args) => {
      const job = send(...args);
      pending.add(job);
      const done = () => pending.delete(job);
      job.then(done, done);
      return job;
    };
  }
  api.openFollow = (signal) =>
    syntheticSource(scene, signal, {
      onFrame: (seq) => frames.push(seq),
      onStop: () => releases.push(time),
    });
  api.capture = async () => syntheticShot(scene).buffer;
  const sound = {
    play(name) {
      current = name;
      effects.push(name);
    },
    impact(style, strength) {
      impacts.push({ style, strength });
    },
    stop() {
      current = undefined;
    },
  };
  const lens = createLens({ api, clock, sound, voice: speech?.(clock) });
  t.after(async () => {
    lens.hide();
    await drain();
    await app.close();
    assert.equal(timers.size, 0);
    assert.ok(peak <= 1);
    assert.equal(current, undefined);
    assert.equal(app.listening(), false);
  });
  const enabled = await fetch(app.peer + '/api/encounter/receiving', {
    method: 'POST',
    headers: { 'X-Jingyu-View': '1', 'Content-Type': 'application/json' },
    body: '{"enabled":true}',
  });
  assert.deepEqual(await enabled.json(), { enabled: true });
  async function drain() {
    do {
      await idle();
      if (pending.size) await Promise.allSettled([...pending]);
      await idle();
    } while (pending.size);
  }
  async function advance(ms) {
    const end = time + ms;
    let jobs = 0;
    while (true) {
      const ready = [...timers]
        .filter(([, job]) => job.at <= end)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!ready) break;
      assert.ok(++jobs < 2000, '计时器循环');
      const [ticket, job] = ready;
      timers.delete(ticket);
      time = job.at;
      job.fn();
      await drain();
    }
    time = end;
    await drain();
  }
  const press = (code, distance) => lens.press(code, 'key', distance);
  async function strokes(count, { gap = 130, distance = 0.78, same = false, offset = 0 } = {}) {
    for (let n = 0; n < count; n++) {
      if (n) await advance(gap);
      press(same || (n + offset) % 2 === 0 ? 'ArrowUp' : 'ArrowDown', distance);
    }
    await drain();
  }
  async function find(which = scene) {
    scene = which;
    press('Enter');
    await drain();
    return lens.view();
  }
  lens.open();
  await drain();
  assert.equal(lens.view().phase, 'ready');
  return {
    api,
    lens,
    advance,
    press,
    strokes,
    find,
    drain,
    frames,
    stops,
    releases,
    effects,
    impacts,
    view: lens.view,
    now: clock.now,
    calls: (path) => requests.filter((p) => p === path).length,
    current: () => current,
    timers,
    async peer(body) {
      const response = await fetch(app.peer + '/api/encounter', {
        method: body ? 'POST' : 'GET',
        headers: { 'X-Jingyu-View': '1', 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(response.status, 200);
      return response.json();
    },
  };
}
for (const impactStyle of ['shy', 'excited']) {
  test(
    '4-11 / 4-13 ' +
      impactStyle +
      ' 连续位置刷新不改首次阈值、节奏、动效、起点和许可，停摄先于跃出再到菜单',
    async (t) => {
      const r = await run(t, { impactStyle, chargeLevel: 'surge' });
      const first = await r.find();
      assert.ok(
        first.phase === 'found' && first.match.follow && first.match.appliedThreshold === 95,
      );
      await r.api.save({
        impactStyle: impactStyle === 'shy' ? 'excited' : 'shy',
        threshold: 97,
        chargeLevel: 'ripple',
      });
      await r.advance(2600);
      assert.equal(r.calls('/api/match'), 1);
      assert.equal(r.calls('/api/track'), 13);
      assert.equal(r.view().at, first.at);
      assert.equal(r.view().seq, 13);
      assert.equal(r.view().frameAt - first.at, 2600);
      assert.notDeepEqual(r.view().match.boxes, first.match.boxes);
      for (const key of [
        'score',
        'chargeLevel',
        'impactStyle',
        'appliedThreshold',
        'matchId',
        'expiresAt',
      ])
        assert.ok(r.view().match[key] === first.match[key]);
      assert.deepEqual(r.impacts, [{ style: impactStyle, strength: impactIntensity(96, 95) }]);
      await r.strokes(6);
      assert.equal(r.view().phase, 'found');
      assert.equal(r.view().gesture.count, 6);
      await r.advance(130);
      await r.strokes(2);
      assert.equal(r.view().phase, 'pair');
      assert.equal(r.view().confirming, false);
      assert.equal(r.releases.length, 1);
      assert.deepEqual(r.stops, [true]);
      assert.equal(r.current(), 'leap');
      assert.equal(r.releases[0], r.view().at);
      const count = r.frames.length;
      await r.strokes(4);
      await r.advance(LEAP.end - 390 - 1);
      assert.equal(r.view().phase, 'pair');
      await r.advance(1);
      assert.equal(r.view().phase, 'interact');
      assert.equal(r.current(), undefined);
      assert.equal(r.view().cursor, 0);
      assert.deepEqual(r.effects, ['find', 'leap']);
      assert.equal(r.frames.length, count);
      assert.equal(r.calls('/api/encounter'), 0);
      assert.equal(r.calls('/api/encounter/media'), 0);
      r.press('Backspace');
      assert.ok(r.view().settled && !r.view().following && !('boxes' in r.view().match));
      assert.equal(hintOpacity(r.view(), r.now() + 11100), 0);
      await r.advance(13000);
      assert.equal(r.frames.length, count);
      assert.equal(r.impacts.length, 1);
      assert.equal(r.calls('/api/match'), 1);
    },
  );
}

test('4-11 / 4-12 卡住的 HTTP 回包不积帧，1200 ms 上限撤旧轮廓。迟到位置不能重启本轮', async (t) => {
  const r = await run(t);
  const first = await r.find(),
    track = r.api.track;
  const blocked = Promise.withResolvers();
  let received = 0;
  r.api.track = async (...args) => {
    const data = await track(...args);
    received++;
    await blocked.promise;
    return data;
  };
  await r.strokes(2);
  await r.advance(MAX_FRAME_AGE_MS - 131);
  assert.equal(r.now() - first.frameAt, 1199);
  assert.ok(r.view().phase === 'found' && received === 1 && r.calls('/api/track') === 1);
  await r.advance(1);
  assert.equal(r.view().phase, 'lost');
  assert.ok(!r.view().gesture && !r.view().match);
  assert.equal(r.now() - first.frameAt, MAX_FRAME_AGE_MS);
  assert.deepEqual(r.stops, [false]);
  assert.equal(r.releases.length, 1);
  await r.strokes(8);
  assert.equal(r.calls('/api/encounter'), 0);
  await assert.rejects(
    r.api.encounter({ action: 'invite', kind: 'text', matchId: first.match.matchId }),
    /expired/,
  );
  r.api.track = track;
  const fresh = await r.find();
  blocked.resolve();
  await r.advance(FOLLOW_INTERVAL_MS * 2);
  assert.ok(
    r.view().phase === 'found' &&
      r.view().seq === 2 &&
      r.view().match.matchId === fresh.match.matchId,
  );
  assert.equal(r.calls('/api/match'), 2);
  assert.ok(!r.view().gesture && !r.view().falling);
});

test('4-11 / 4-12 隐藏、断网、迟到授权、切轮和失跟均停止合成源并清空进度', async (t) => {
  const r = await run(t);
  const open = r.api.openFollow;
  const granted = Promise.withResolvers();
  r.api.openFollow = () => granted.promise;
  assert.equal((await r.find()).phase, 'search');
  r.lens.hide();
  let stopped = 0;
  granted.resolve({ next: () => assert.fail('迟到授权不得取景'), stop: () => stopped++ });
  await r.drain();
  assert.equal(stopped, 1);
  assert.equal(r.timers.size, 0);
  assert.equal(r.calls('/api/match'), 0);
  r.api.openFollow = open;
  r.lens.open();
  await r.drain();
  assert.equal((await r.find('denied')).phase, 'error');
  await r.advance(12000);
  assert.equal(r.calls('/api/match'), 0);
  assert.equal((await r.find('ambiguous')).phase, 'ambiguous');
  assert.equal(r.calls('/api/track'), 0);
  assert.equal(r.releases.length, 1);
  await r.advance(300);
  await r.find('approaching');
  await r.advance(970);
  await r.strokes(4);
  assert.equal(r.view().gesture.count, 4);
  await r.advance(100);
  assert.equal(r.view().phase, 'lost');
  assert.equal(r.releases.length, 2);
  await r.find('moving');
  await r.strokes(2);
  assert.equal(r.view().gesture.count, 2);
  r.lens.offline();
  await r.drain();
  assert.equal(r.view().phase, 'lost');
  assert.equal(r.releases.length, 3);
  await r.advance(500);
  await r.find();
  await r.strokes(3);
  assert.equal(r.view().gesture.count, 3);
  r.press('Backspace');
  await r.drain();
  assert.equal(r.view().phase, 'ready');
  assert.equal(r.releases.length, 4);
  await r.advance(350);
  await r.find();
  await r.strokes(5);
  r.lens.hide();
  await r.drain();
  const total = r.frames.length;
  await r.advance(15000);
  assert.equal(r.frames.length, total);
  assert.equal(r.releases.length, 5);
  assert.equal(r.timers.size, 0);
  assert.equal(r.calls('/api/encounter'), 0);
  assert.equal(r.calls('/api/encounter/media'), 0);
  assert.ok(r.stops.every((keep) => keep === false));
});

for (const [level, n, average] of [
  ['ripple', 4, 260],
  ['wave', 6, 240],
  ['surge', 8, 220],
]) {
  test(
    '4-12 / 4-13 ' +
      level +
      ' 点按、同向、抖动、小幅、低频、半途降速和超平均均不可过，恰好达标只跃起一次',
    async (t) => {
      const r = await run(t, { chargeLevel: level, scene: 'group' });
      const state = await r.find();
      assert.equal(state.phase, 'found');
      assert.equal(state.match.chargeLevel, level);
      assert.equal(chargeRule(level).swipes, n);
      assert.equal(chargeRule(level).average, average);
      await r.advance(250);
      r.press('Enter');
      for (const pattern of [
        { same: true },
        { distance: 0.49 },
        { gap: 49 },
        { gap: 325 },
        { gap: average + 2 },
      ]) {
        await r.advance(820);
        await r.strokes(n * 2, pattern);
        assert.equal(r.view().phase, 'found');
        assert.equal(r.effects.includes('leap'), false);
      }
      await r.advance(800);
      await r.strokes(n - 1);
      await r.advance(SWIPE_GAP + 1);
      assert.ok(r.view().falling && !r.view().gesture);
      await r.advance(SWIPE_DECAY + 10);
      assert.ok(!r.view().falling);
      await r.strokes(2);
      assert.equal(r.view().gesture.count, 2);
      assert.equal(r.view().phase, 'found');
      await r.advance(800);
      await r.strokes(n, { distance: 0.5, gap: average });
      assert.equal(r.view().phase, 'pair');
      assert.deepEqual(r.effects, ['find', 'leap']);
      await r.advance(LEAP.splash);
      assert.equal(r.view().phase, 'pair');
      await r.advance(LEAP.end - LEAP.splash);
      assert.equal(r.view().phase, 'interact');
      assert.equal(r.calls('/api/encounter'), 0);
      assert.equal(r.calls('/api/encounter/media'), 0);
      r.press('Backspace');
      await r.strokes(n);
      assert.equal(r.view().phase, 'pair');
      r.lens.hide();
      assert.equal(r.current(), undefined);
      assert.deepEqual(r.effects, ['find', 'leap', 'leap']);
      await r.advance(3000);
      assert.equal(r.view().phase, 'hidden');
      assert.equal(r.timers.size, 0);
    },
  );
}

test('4-12 首拍超时不带蓄力到下一轮，按键余势不产生任何邀请或麦克风许可', async (t) => {
  const r = await run(t, { scene: 'group' });
  const first = await r.find();
  await r.advance(first.match.expiresAt - r.now() - 650);
  await r.strokes(5);
  await r.advance(130);
  assert.equal(r.view().phase, 'expired');
  assert.ok(!r.view().gesture && !r.view().match);
  await r.find();
  await r.strokes(3);
  assert.equal(r.view().phase, 'found');
  assert.equal(r.view().gesture.count, 3);
  assert.equal(r.calls('/api/encounter'), 0);
  assert.equal(r.calls('/api/encounter/media'), 0);
});

test('4-14 位置刷新不重置 10 秒，轻点不催促，重新蓄力让提示退场，退回、新拍、隐藏均无残留', async (t) => {
  const r = await run(t);
  const find = await r.find();
  const opacity = () => hintOpacity(r.view(), r.now());
  await r.advance(1050);
  r.press('Enter');
  assert.equal(opacity(), 0);
  await r.advance(8949);
  assert.equal(opacity(), 0);
  await r.advance(260);
  const rising = opacity();
  assert.ok(rising > 0 && rising < 1);
  await r.advance(900);
  assert.equal(opacity(), 1);
  assert.ok(r.view().at === find.at && r.view().seq >= 54);
  r.press('ArrowUp');
  assert.equal(opacity(), 0);
  await r.advance(940);
  assert.equal(opacity(), 0);
  r.press('Backspace');
  await r.advance(400);
  const second = await r.find();
  assert.ok(find.at !== second.at && opacity() === 0);
  await r.advance(12600);
  const falling = opacity();
  assert.ok(falling > 0 && falling < 1);
  await r.advance(400);
  assert.equal(opacity(), 0);
  await r.advance(12000);
  assert.equal(opacity(), 0);
  assert.equal(r.calls('/api/encounter'), 0);
  r.lens.hide();
  assert.equal(r.timers.size, 0);
  assert.equal(r.releases.length, 2);
});

// The browser tests above the HTTP boundary use the fixed Mac voice. These
// boundary tests need only a short synthetic PCM fixture, never uploaded.
function fixtureAudio() {
  const body = Buffer.alloc(44 + 1600);
  body.write('RIFF');
  body.writeUInt32LE(body.length - 8, 4);
  body.write('WAVEfmt ', 8);
  body.writeUInt32LE(16, 16);
  body.writeUInt16LE(1, 20);
  body.writeUInt16LE(1, 22);
  body.writeUInt32LE(8000, 24);
  body.writeUInt32LE(16000, 28);
  body.writeUInt16LE(2, 32);
  body.writeUInt16LE(16, 34);
  body.write('data', 36);
  body.writeUInt32LE(body.length - 44, 40);
  return Uint8Array.from(body).buffer;
}

async function beginSentence(
  t,
  { attached = false, choice = 'limit', wait = false, broken = false } = {},
) {
  const unlock = Promise.withResolvers();
  const opened = [],
    sealed = [],
    stopped = [],
    options = [],
    bytes = [];
  let preset = choice;
  const speech = (clock) => {
    const port = demoSpeech('', undefined, {
      clock,
      select: () => (wait ? unlock.promise : preset),
      request: async (path) => {
        assert.equal(path, '/demo-voice.wav');
        const wav = broken ? new ArrayBuffer(12) : fixtureAudio();
        bytes.push(wav);
        return { ok: true, arrayBuffer: async () => wav };
      },
    });
    return {
      synthetic: true,
      speech(purpose, events, config) {
        options.push({ purpose, ...config });
        const stream = port.speech(
          purpose,
          {
            ...events,
            inputReady() {
              opened.push(clock.now());
              events.inputReady();
            },
          },
          config,
        );
        return {
          start: stream.start,
          stopInput() {
            sealed.push(clock.now());
            stream.stopInput();
          },
          stop() {
            stopped.push(clock.now());
            stream.stop();
          },
        };
      },
    };
  };
  const r = await run(t, { speech });
  const tap = async (code = 'Enter') => {
    await r.advance(260);
    r.press(code);
    await r.drain();
  };
  await r.find();
  await r.strokes(6);
  await r.advance(LEAP.end);
  assert.equal(r.view().phase, 'interact');
  await tap();
  assert.equal(r.view().phase, 'compose');
  for (let i = 0; i < (attached ? 2 : 1); i++) r.press('ArrowDown');
  await tap();
  assert.equal(r.view().phase, 'dictate');
  assert.deepEqual(options, [{ purpose: 'text', firstLetter: true, attachVoice: attached }]);
  const untouched = async () => {
    assert.equal((await r.peer()).status, 'idle');
    for (const path of [
      '/api/encounter',
      '/api/encounter/clip',
      '/api/encounter/compose',
      '/api/encounter/media',
      '/voice/sessions',
    ])
      assert.equal(r.calls(path), 0, path);
  };
  return {
    ...r,
    unlock: () => unlock.resolve(choice),
    opened,
    sealed,
    stopped,
    bytes,
    options,
    tap,
    untouched,
    set: (value) => (preset = value),
  };
}

for (const attached of [false, true]) {
  const label = attached ? '带合成样音' : '仅转文字';
  test(
    '4-22 ' + label + ' 准备期不计时，9999 ms 仍可输入，10000 ms 锁住一次，终稿晚到只供本人审阅',
    async (t) => {
      assert.equal(FIRST_LETTER_MS, 10000);
      assert.equal(FINAL_GRACE_MS, 2600);
      const r = await beginSentence(t, { attached, wait: true });
      await r.advance(12450);
      assert.equal(r.opened.length + r.sealed.length + r.stopped.length, 0);
      r.unlock();
      await r.drain();
      const start = r.now();
      assert.deepEqual(r.opened, [start]);
      assert.equal(r.view().inputAt, start);
      await r.advance(FIRST_LETTER_MS - 1);
      assert.equal(r.sealed.length, 0);
      assert.equal(r.view().finalizing, false);
      await r.advance(1);
      assert.equal(r.view().finalizing, true);
      assert.deepEqual(r.sealed, [start + 10000]);
      assert.equal(r.stopped.length, 0);
      await r.untouched();
      await r.advance(TRANSCRIPT_DELAY_MS - 1);
      assert.equal(r.view().phase, 'dictate');
      await r.advance(1);
      assert.equal(r.view().phase, 'review');
      assert.ok(r.view().draft === SAMPLE && r.view().hasVoice === attached);
      assert.equal(r.sealed.length, 1);
      assert.equal(r.stopped.length, 1);
      await r.advance(11000);
      assert.equal(r.view().phase, 'review');
      await r.untouched();
      await r.tap('Backspace');
      assert.equal(r.view().phase, 'compose');
      assert.ok(r.bytes.every((b) => new Uint8Array(b).every((x) => !x)));
    },
  );
  test(
    '4-22 ' + label + ' 无结果过宽限才转重说，不能自动重启、丢掉附件选项或自动发送',
    async (t) => {
      const r = await beginSentence(t, { attached, choice: 'empty' });
      await r.advance(FIRST_LETTER_MS + FINAL_GRACE_MS - 1);
      assert.equal(r.view().phase, 'dictate');
      await r.advance(1);
      assert.equal(r.view().phase, 'listenError');
      await r.advance(3000);
      assert.equal(r.opened.length, 1);
      assert.equal(r.stopped.length, 1);
      r.set('early');
      await r.tap();
      assert.deepEqual(r.options[1], r.options[0]);
      await r.advance(6000);
      assert.equal(r.view().phase, 'review');
      assert.ok(r.view().hasVoice === attached && r.view().draft === SAMPLE);
      assert.equal(r.sealed.length, 2);
      assert.ok(r.sealed[1] - r.opened[1] < FIRST_LETTER_MS);
      await r.untouched();
    },
  );
  test('4-22 ' + label + ' 等稿时退出，迟来的第一句话和录音不能进入下一次写信', async (t) => {
    const r = await beginSentence(t, { attached });
    await r.advance(FIRST_LETTER_MS);
    r.press('Backspace');
    assert.equal(r.view().phase, 'compose');
    r.set('empty');
    await r.tap();
    await r.advance(1000);
    assert.equal(r.view().phase, 'dictate');
    assert.ok(!r.view().draft && !r.view().finalizing);
    assert.ok(r.bytes.every((b) => new Uint8Array(b).every((x) => !x)));
    await r.untouched();
    r.lens.hide();
    await r.advance(14000);
    assert.equal(r.view().phase, 'hidden');
    assert.equal(r.timers.size, 0);
    assert.equal(r.stopped.length, 2);
  });
}
test('4-22 合成样音缺字节须显式报错，不能自动回退为纯文字', async (t) => {
  const r = await beginSentence(t, { attached: true, choice: 'early', broken: true });
  await r.advance(5100);
  assert.equal(r.view().phase, 'clipError');
  await r.advance(8000);
  assert.equal(r.view().phase, 'clipError');
  await r.untouched();
});

test('4-22 键盘准备不是说话时间，建议问题和同意后的回复沿用独立会话时限', async (t) => {
  let provide;
  const settings = [];
  const r = await run(t, {
    speech: (clock) => {
      const port = demoSpeech(
        '',
        (final) => {
          provide = final;
          return () => {
            provide = null;
          };
        },
        { clock },
      );
      return {
        synthetic: true,
        speech(purpose, events, options) {
          settings.push(options);
          return port.speech(purpose, events, options);
        },
      };
    },
  });
  const tap = async (key) => {
    await r.advance(265);
    r.press(key || 'Enter');
    await r.drain();
  };
  await r.find();
  await r.strokes(6);
  await r.advance(LEAP.end);
  await tap();
  await tap('ArrowDown');
  await tap();
  await r.advance(12300);
  assert.ok(
    r.view().phase === 'dictate' && r.view().inputAt == null && typeof provide === 'function',
  );
  provide(SAMPLE);
  assert.equal(r.view().phase, 'review');
  await tap('Backspace');
  await tap('ArrowUp');
  await tap();
  assert.equal(r.view().phase, 'questions');
  await r.advance(12200);
  assert.equal(r.view().phase, 'questions');
  assert.equal(settings.length, 1);
  await tap();
  assert.equal(r.view().phase, 'review');
  await tap();
  assert.equal(r.view().phase, 'tone');
  await tap('ArrowDown');
  assert.equal(r.view().phase, 'confirmLetter');
  await tap();
  assert.equal(r.view().phase, 'unread');
  const { id } = await r.peer();
  await r.advance(10200);
  assert.equal(r.view().phase, 'unread');
  await r.peer({ action: 'accept', id });
  await r.advance(1050);
  assert.equal(r.view().phase, 'text');
  await tap();
  await r.advance(11500);
  assert.ok(r.view().phase === 'dictate' && r.view().purpose === 'text');
  assert.ok(!settings.at(-1).firstLetter && !settings.at(-1).attachVoice);
  provide('你好🐳');
  assert.equal(r.view().phase, 'review');
  assert.equal((await r.peer()).messages.length, 1);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createLens, OPENING_MS, WELCOME_MS, ENDING_MS } from '../agent/pages/meet/lens.js';
import { createLensApi } from '../agent/pages/meet/api.js';
import {
  DAY_MS,
  FRESH_MS,
  LEAP,
  SWIPE_GAP,
  SWIPE_DECAY,
  readProfile,
} from '../agent/pages/meet/model.js';
import { drawLens } from '../agent/pages/meet/hud.js';
import { openingPose } from '../agent/pages/meet/paint.js';
import { captionPages } from '../agent/pages/meet/realhud.js';
import { rehearsal } from '../lens-preview/rehearsal.mjs';

const screens = [168, 352];
const first = '我游过大海，找到了你。',
  second = '一起去找让你心动的人吧。';
function scene(t, options = {}) {
  const r = rehearsal(createLens, { mode: 'nearby', wearable: true, local: true, ...options });
  t.after(async () => {
    r.app.hide();
    await r.clock.advance(0);
    assert.equal(r.clock.pending(), 0);
    assert.ok(r.calls.every((call) => call.stopped));
  });
  return r;
}

// Capture the production draw commands, including luminance. The offline
// canvas test separately checks the actual font metrics and rasterized pixels.
function paint(state, h, now = state.at) {
  const words = [],
    moves = [],
    turns = [],
    boxes = [];
  let flushes = 0;
  const ctx = new Proxy(
    {
      flush() {
        flushes++;
      },
      measureText(v) {
        return { width: Array.from(v).length * parseInt(this.font.split(' ')[1]) };
      },
      fillText(v, x, y) {
        const size = parseInt(this.font.split(' ')[1]);
        const alpha = Number(this.fillStyle.match(/,([\d.e+-]+)\)$/)?.[1] ?? 1);
        words.push({ v, x, y, alpha, size });
      },
      translate(...args) {
        moves.push(args);
      },
      rotate(a) {
        turns.push(a);
      },
      fillRect(...args) {
        boxes.push(args);
      },
    },
    { get: (o, k) => (k in o ? o[k] : () => {}) },
  );
  drawLens(ctx, 480, h, state, now);
  assert.equal(flushes, 1);
  assert.ok(boxes.flat().every(Number.isFinite));
  const values = words.map((w) => w.v);
  const text = values.join(' ');
  assert.doesNotMatch(text, /模拟|演示|公开样本|测试|合成|NaN|undefined|null|local|wearable/);
  return { words, values, text, moves, turns, boxes };
}

for (const h of screens) {
  test('R3.20 P01 入水到故事连续，字幕从零逐句上浮，到第 5 秒才显示选择 ' + h, async (t) => {
    const sounds = [];
    const r = scene(t, {
      firstVisit: true,
      sound: { play: (x) => sounds.push(x), stop: () => sounds.push('stop') },
    });
    const { app, clock } = r;
    await r.jump('home');
    assert.equal(app.view().phase, 'intro');
    const base = clock.now();
    const poses = [1990, 2000, 2010].map((age) => openingPose(age, h === 168));
    for (let i = 1; i < poses.length; i++) {
      const a = poses[i - 1],
        b = poses[i];
      assert.ok(Math.hypot(a.x - b.x, a.y - b.y) < 1.3);
      assert.equal(b.angle, 0);
      assert.equal(b.u, a.u);
      assert.equal(b.swimTime - a.swimTime, 10);
      assert.equal(b.visible, true);
    }
    assert.ok(openingPose(750, h === 168).angle > 0);
    let lastFirst, lastSecond;
    for (const age of [
      1990, 2000, 2010, 2200, 2450, 2520, 3199, 3200, 3210, 3420, 3720, 4820, 4900, 4999,
    ]) {
      await clock.advance(base + age - clock.now());
      assert.equal(app.view().phase, age < 2000 ? 'intro' : 'story');
      const { words, values, moves } = paint(app.view(), h, clock.now());
      assert.equal(moves.length, 1);
      assert.deepEqual(values, [
        ...(age <= 2000 ? [] : age <= 3200 ? [first] : [first, second]),
        '轻点跳过',
      ]);
      if (age > 2000 && age <= 2520) {
        assert.ok(words[0].alpha > (lastFirst?.alpha ?? 0));
        assert.ok(words[0].y <= (lastFirst?.y ?? Infinity));
        lastFirst = words[0];
      }
      if (age >= 2520 && age <= 4820) assert.equal(words[0].alpha, 1);
      if (age > 3200 && age <= 3720) {
        assert.ok(words[1].alpha > (lastSecond?.alpha ?? 0));
        assert.ok(words[1].y <= (lastSecond?.y ?? Infinity));
        lastSecond = words[1];
      }
      if (age > 4820) assert.ok(words.every((w) => w.alpha < 1));
      if (age === 3720) {
        assert.equal(words[1].alpha, 1);
        assert.ok(words[0].y + words[0].size < words[1].y);
        if (h === 168)
          assert.ok(words.every((w) => w.x - (Array.from(w.v).length * w.size) / 2 > 142));
      }
    }
    await clock.advance(1);
    const next = paint(app.view(), h);
    assert.equal(app.view().phase, 'preference');
    assert.ok(next.values.includes('你期待遇见谁？'));
    assert.deepEqual(
      sounds.filter((x) => x !== 'stop'),
      ['intro'],
    );
    assert.equal(sounds.at(-1), 'stop');
    assert.deepEqual(r.trace, []);
  });

  test('R3.20 P09–P12 对方只读同频、封信不取内容、来电与无字收尾 ' + h, () => {
    const base = { real: true, role: 'peer', at: 0 };
    for (const canContact of [false, true]) {
      const same = paint(
        { ...base, phase: 'interact', canContact, rows: [{ id: 'invite', label: '代发' }] },
        h,
        120,
      );
      assert.equal(same.text.replace(/\s/g, ''), '同频了');
      assert.equal(same.moves.length, 2);
    }
    const closed = { ...base, phase: 'incomingLetter', rating: 'caution' };
    for (const k of ['text', 'body', 'gesture', 'messages', 'audio', 'hasVoice', 'clip'])
      Object.defineProperty(closed, k, { get: () => assert.fail('封信提前读取了 ' + k) });
    const x = [];
    for (const elapsed of [200, 1100, 3550, 4100, 4650, 12000]) {
      const out = paint(closed, h, elapsed);
      assert.equal(out.text, '可能冒犯');
      x.push(out.moves.at(-1)[0]);
    }
    assert.ok(x[0] < x[1] && x[2] < x[3] && x[3] < x[4]);
    assert.deepEqual(x.slice(-2), [432, 432]);
    assert.match(paint({ ...closed, step: 'choice' }, h, 100).text, /可能冒犯 收下 婉拒/);
    assert.equal(paint({ ...closed, step: 'dismiss' }, h, 1450).text, '');
    const call = { ...base, phase: 'incomingCall' };
    assert.match(paint(call, h).text, /语聊邀请 同意 婉拒/);
    assert.match(paint({ ...call, step: 'accepted' }, h).text, /已同意.*麦克风已关.*加入语聊/);
    for (const step of ['talk', 'local'])
      assert.equal(paint({ ...call, mode: 'local', step }, h).text, '语聊未接通 麦克风已关');
    for (const age of [0, 600, ENDING_MS - 1]) {
      const out = paint({ ...base, phase: 'ending' }, h, age);
      assert.equal(out.text, '');
      assert.equal(out.moves.length, age < 1160 ? 2 : 1);
    }
  });
}

test('R3.20 P01/P02 每次跳过只停声，不读昵称、不跳转、不产生输入回声', async (t) => {
  for (const elapsed of [0, 1990, 2000, 2510, 3390, 4980]) {
    const log = [],
      r = scene(t, {
        firstVisit: true,
        sound: { play: (x) => log.push(x), stop: () => log.push('quiet') },
      });
    for (const key of [
      'save',
      'accountName',
      'syncAccount',
      'position',
      'nearby',
      'locate',
      'encounter',
      'openFollow',
      'voiceModels',
    ])
      r.api[key] = () => {
        log.push(key);
        throw Error('not_allowed');
      };
    await r.jump('home');
    await r.clock.advance(elapsed);
    const { app, clock } = r;
    app.press('Enter');
    app.press('Enter', 'tap');
    await clock.advance(275);
    app.press('Enter', 'tap');
    await clock.advance(OPENING_MS + 10);
    assert.equal(app.view().phase, 'preference');
    assert.equal(app.view().cursor, 1);
    assert.deepEqual(
      log.filter((x) => x !== 'quiet'),
      ['intro'],
    );
    assert.equal(log.at(-1), 'quiet');
    assert.deepEqual(r.calls, []);
    app.press('Backspace');
    assert.equal(app.view().phase, 'hidden');
    app.open();
    await clock.advance(0);
    assert.equal(app.view().phase, 'preference');
    assert.equal(log.filter((x) => x === 'intro').length, 1);
  }
});

for (const [move, cursor, choice, selected] of [
  ['ArrowUp', 0, 'masculine', '想遇见男生'],
  [null, 1, 'any', '性别不限'],
  ['ArrowDown', 2, 'feminine', '想遇见女生'],
]) {
  test('R3.20 P02 上下循环，单次保存并锁定 ' + choice + '，双屏保存结果和复访', async (t) => {
    const r = scene(t, { firstVisit: true }),
      { app, clock } = r;
    const gate = Promise.withResolvers(),
      saved = [],
      write = r.api.save;
    r.api.save = async (patch) => {
      saved.push(patch);
      await gate.promise;
      return write(patch);
    };
    await r.jump('home');
    await clock.advance(OPENING_MS);
    for (let i = 0; i < 3; i++) app.press('ArrowUp');
    if (move) app.press(move);
    await clock.advance(230);
    assert.equal(app.view().cursor, cursor);
    for (const h of screens) {
      const wheel = paint(app.view(), h, clock.now());
      const active = wheel.words.find(
        (w) => ['男生', '不限', '女生'].includes(w.v) && w.alpha === 1,
      );
      assert.equal(active.v, ['男生', '不限', '女生'][cursor]);
      assert.equal(active.x, 310);
    }
    app.press('Enter');
    await clock.advance(410);
    app.press('ArrowDown');
    app.press('Enter');
    app.press('Enter', 'tap');
    assert.equal(app.view().phase, 'saving');
    assert.equal(app.view().cursor, cursor);
    assert.deepEqual(saved, [{ preference: choice }]);
    gate.resolve();
    await clock.advance(0);
    assert.equal(app.view().phase, 'welcome');
    for (const h of screens) {
      const out = paint(app.view(), h, clock.now());
      assert.deepEqual(out.values, ['心动偏好已保存', selected, '可在设置中修改']);
      assert.ok(out.words[1].size > out.words[0].size);
    }
    await clock.advance(WELCOME_MS - 1);
    assert.equal(app.view().phase, 'welcome');
    await clock.advance(1);
    assert.equal(app.view().phase, 'ready');
    app.hide();
    app.open();
    await clock.advance(0);
    assert.equal(app.view().phase, 'ready');
    assert.deepEqual(saved, [{ preference: choice }]);
  });
}

test('R3.20 P02 写入成功但未收到回执，先重读，读失败只重读，旧请求不得换页', async (t) => {
  const r = scene(t, { firstVisit: true }),
    { api, app, clock } = r;
  const late = Promise.withResolvers(),
    write = api.save,
    read = api.profile;
  const log = [];
  await r.jump('home');
  api.save = async (patch) => {
    log.push('post');
    await write(patch);
    return late.promise;
  };
  api.profile = async () => {
    log.push('get');
    if (log.length === 2) throw Error('offline');
    return read();
  };
  await clock.advance(OPENING_MS);
  await r.press('Enter');
  await clock.advance(6200);
  assert.equal(app.view().phase, 'saveError');
  assert.equal(app.view().uncertain, true);
  await r.press('Enter');
  assert.equal(app.view().phase, 'welcome');
  assert.deepEqual(log, ['post', 'get', 'get']);
  await r.press('Enter');
  await r.press('ArrowDown');
  late.resolve(await read());
  await clock.advance(WELCOME_MS + 500);
  assert.equal(app.view().phase, 'settings');
  assert.equal(log.filter((x) => x === 'post').length, 1);
});

test('R3.20 P03/P04 两屏按本人读数分别过期，历史快照保留，独立步数与空值正确', async (t) => {
  const r = scene(t),
    { clock, app } = r;
  await r.jump('home');
  const home = app.view();
  assert.deepEqual(home.sample, { sampledAt: clock.now(), bpm: 74, steps: 4386 });
  assert.equal(home.history.band.label, '51.2–52.6 Hz');
  await r.press('ArrowUp');
  const data = app.view();
  assert.deepEqual(data.sample, home.sample);
  for (const h of screens) {
    const text = paint(home, h).text;
    assert.match(text, /Hz.*74.*次\/分/);
    assert.match(text.replace(/\s/g, ''), /向海而歌/);
    assert.doesNotMatch(text, /轻点|开麦|录音/);
    assert.match(paint(data, h).text, /心率 74 次\/分 步数 4,386 步 睡眠 7.2 小时 静息 65 次\/分/);
    const expired = home.at + FRESH_MS;
    assert.doesNotMatch(paint(home, h, expired).text, /74|次\/分/);
    assert.match(paint(data, h, expired).text, /心率 — 步数 — 睡眠 7.2 小时 静息 65 次\/分/);
  }
  await clock.advance(5000);
  assert.ok(app.view().sample.steps > data.sample.steps);
  assert.notEqual(app.view().sample.bpm, data.sample.bpm);
  assert.deepEqual(app.view().history, data.history);
  const frame = await r.api.profile();
  const parse = (live) => readProfile({ ...frame, live }, clock.now()).sample;
  assert.deepEqual(parse({ heartRateBpm: 0, steps: 0 }), {
    sampledAt: clock.now(),
    bpm: null,
    steps: 0,
  });
  assert.deepEqual(parse({ heartRateBpm: 116, steps: -1 }), {
    sampledAt: clock.now(),
    bpm: 116,
    steps: null,
  });
  assert.equal(parse({ heartRateBpm: 999, steps: -1 }), null);
  assert.equal(readProfile({ ...frame, wearable: false }, clock.now()).sample, null);
  assert.throws(() => readProfile({ ...frame, demoPeer: 'ai' }, clock.now()), /profile/);
});

test('R3.20 P04 时间轴中间值、反向、边界、空值恢复与 UTC 缺日均不挪动最新读数', async (t) => {
  const r = scene(t),
    { app, clock, api } = r;
  await r.jump('frequency');
  const start = app.view();
  const rows = start.history.historyHz;
  assert.equal(rows.length, 30);
  for (const [direction, distance, days] of [
    ['Right', undefined, 7],
    ['Left', undefined, 14],
    ['Left', undefined, 30],
    ['Left', 1, 30],
    ['Right', 0.5, 18],
    ['Left', 0.25, 24],
    ['Right', undefined, 14],
    ['Right', undefined, 7],
    ['Left', NaN, 7],
  ]) {
    app.press('Arrow' + direction, 'key', distance);
    assert.equal(app.view().daysShown, days);
    for (const h of screens) {
      const out = paint(app.view(), h, clock.now() + 350);
      assert.match(out.text, /上界 52\.6 下界 51\.2 ≈ 51\.6 Hz/);
      assert.doesNotMatch(out.text, /51\.9/);
      assert.equal(out.values.at(-1), '12/11');
      assert.equal(out.moves.at(-1)[0], 240);
    }
  }
  for (let days = 6; days <= 31; days++) {
    app.zoom(days);
    assert.equal(app.view().daysShown, Math.max(7, Math.min(30, days)));
  }
  const raw = await api.profile();
  const parse = (historyHz) =>
    readProfile({ ...raw, portrait: { ...raw.portrait, historyHz } }, clock.now()).history;
  const gap = [...rows.slice(0, -5), ...rows.slice(-4)];
  const observed = parse(gap);
  assert.deepEqual(observed.historyHz, gap);
  assert.equal(observed.historyHz.at(-1).at - observed.historyHz.at(-5).at, 5 * DAY_MS);
  for (const broken of [
    undefined,
    [],
    [rows[1], rows[1], rows.at(-1)],
    [{ ...rows.at(-1), at: clock.now() }],
    [{ ...rows.at(-1), frequencyHz: 51.9 }],
    [{ ...rows[3], lowHz: 150 }, rows.at(-1)],
    [...rows].reverse(),
  ]) {
    const history = parse(broken);
    assert.deepEqual(history.historyHz, []);
    assert.match(paint({ ...start, history }, 168).text, /频率积累中/);
  }
  const original = api.profile;
  api.profile = async () => ({ ...raw, portrait: null, ready: false });
  await clock.advance(5000);
  assert.match(paint(app.view(), 352).text, /频率积累中/);
  api.profile = original;
  await clock.advance(5000);
  assert.match(paint(app.view(), 352).text, /≈ 51\.6 Hz/);
  assert.equal(app.view().daysShown, 30);
  app.press('Backspace');
  assert.equal(app.view().phase, 'data');
  app.press('Backspace');
  assert.equal(app.view().phase, 'ready');
});

test('R3.20 P05 一级四项均可见，二级编辑、网络失败逐层回到原焦点', async (t) => {
  const r = scene(t, { modelState: { selected: 'minimax' } }),
    { app } = r;
  await r.jump('settings');
  const keys = () => app.view().rows.map((row) => row.id);
  assert.deepEqual(keys(), ['profile', 'heart', 'voiceModel', 'probe']);
  for (const h of screens)
    assert.match(paint(app.view(), h).text, /我的资料.*心动设置.*语音模型.*MiniMax.*网络自检/);
  const enter = async (i, phase) => {
    await r.select(i);
    assert.equal(app.view().phase, phase);
  };
  const back = (phase, cursor) => {
    app.press('Backspace');
    assert.equal(app.view().phase, phase);
    assert.equal(app.view().cursor, cursor);
  };
  await enter(0, 'profile');
  assert.deepEqual(keys(), ['id', 'gender', 'preference']);
  for (const [i, phase] of ['id', 'gender', 'preference'].entries()) {
    await enter(i, phase);
    back('profile', i);
  }
  back('settings', 0);
  await enter(1, 'heartSettings');
  for (const [i, phase] of ['threshold', 'impactStyle', 'chargeLevel'].entries()) {
    await enter(i, phase);
    back('heartSettings', i);
  }
  back('settings', 1);
  await enter(2, 'voiceModel');
  back('settings', 2);
  await enter(3, 'probeResult');
  assert.doesNotMatch(app.view().title, /已连接/);
  back('settings', 3);
  back('ready', 0);
});

for (const mode of ['personal', 'nearby']) {
  for (const [chargeLevel, count] of [
    ['ripple', 4],
    ['wave', 6],
    ['surge', 8],
  ]) {
    test(
      'R3.20 P07 ' + mode + ' ' + chargeLevel + ' 只算独立往返，退潮再蓄，鲸跃前后不能穿透',
      async (t) => {
        const log = [];
        const r = scene(t, { mode, sound: { play: (x) => log.push(x) } }),
          { clock, app } = r;
        await r.api.save({ chargeLevel });
        await r.jump('found');
        assert.equal(app.view().match.chargeLevel, chargeLevel);
        for (let i = 0; i < 6; i++) await r.press('Enter');
        assert.equal(app.view().phase, 'found');
        assert.equal(app.view().gesture, undefined);
        app.press('ArrowDown', 'key', 0.1);
        app.press('ArrowUp');
        app.press('ArrowUp');
        assert.equal(app.view().gesture.count, 1);
        await clock.advance(180);
        app.press('ArrowUp');
        assert.equal(app.view().gesture.count, 1);
        await clock.advance(180);
        app.press('ArrowDown');
        assert.equal(app.view().gesture.count, 2);
        await clock.advance(SWIPE_GAP + 2);
        assert.equal(app.view().gesture, null);
        assert.equal(app.view().falling.count, 2);
        await clock.advance(SWIPE_DECAY);
        assert.equal(app.view().falling, null);
        for (let i = 0; i < count; i++) {
          await r.press(i % 2 ? 'ArrowDown' : 'ArrowUp', 190);
          if (i < count - 1) {
            assert.equal(app.view().gesture.count, i + 1);
            assert.equal(r.trace.includes('confirm'), false);
          }
        }
        assert.equal(app.view().phase, 'pair');
        assert.equal(app.view().match, undefined);
        assert.deepEqual(log, ['find', 'leap']);
        assert.equal(r.trace.filter((x) => x === 'confirm').length, Number(mode === 'nearby'));
        assert.equal(r.trace.filter((x) => x === 'keep').length, Number(mode === 'personal'));
        await clock.advance(LEAP.end - 1);
        app.press('Enter');
        app.press('ArrowDown');
        assert.equal(app.view().phase, 'pair');
        await clock.advance(1);
        app.press('ArrowDown');
        app.press('Enter');
        assert.equal(app.view().phase, mode === 'nearby' ? 'interact' : 'personal');
        assert.equal(app.view().cursor, 0);
        assert.deepEqual(r.calls, []);
        assert.equal(
          r.trace.some((x) => ['save', 'invite', 'deliver', 'join'].includes(x)),
          false,
        );
        app.press('Backspace');
        assert.equal(app.view().phase, 'ending');
        await clock.advance(ENDING_MS);
        assert.equal(app.view().phase, 'ready');
        await r.jump('complete');
        assert.equal(app.view().phase, mode === 'nearby' ? 'interact' : 'personal');
      },
    );
  }
}

test('R3.20 P06/P07 迟到候选与确认只清自己的授权，双击后不重开取景', async (t) => {
  for (const endpoint of ['nearby', 'confirmNearby']) {
    const r = scene(t),
      { app, clock, api } = r;
    const old = api[endpoint],
      late = Promise.withResolvers();
    let result;
    api[endpoint] = async (...args) => {
      result = await old(...args);
      return late.promise;
    };
    if (endpoint === 'nearby') {
      await r.jump('home');
      await r.press('Enter');
      assert.equal(app.view().phase, 'locating');
    } else {
      await r.jump('found');
      for (let i = 0; i < 6; i++) await r.press(i % 2 ? 'ArrowDown' : 'ArrowUp', 190);
      assert.equal(app.view().phase, 'pair');
      assert.equal(app.view().confirming, true);
    }
    app.press('Backspace');
    if (endpoint === 'confirmNearby') {
      assert.equal(app.view().phase, 'search');
      assert.equal(app.view().paused, true);
      assert.equal(app.view().capturing, false);
      app.press('Backspace');
    }
    assert.equal(app.view().phase, 'ready');
    api[endpoint] = old;
    await r.press('Enter');
    await clock.advance(1440);
    assert.equal(app.view().phase, 'found');
    const current = app.view().match.matchId;
    assert.notEqual(result.matchId, current);
    late.resolve(result);
    await clock.advance(2500);
    assert.equal(app.view().phase, 'found');
    assert.equal(app.view().match.matchId, current);
    assert.equal(r.current().matchId, current);
    assert.ok(!r.trace.includes('camera') && !r.trace.includes('invite'));
  }
});

test('R3.20 P07/P09 间隔期权限来自同一候选，错轮、错分、伪造位置不能露出互动', async (t) => {
  for (const override of [
    { matchId: 'other-round' },
    { score: 81 },
    { position: {} },
    { canContact: 1 },
  ]) {
    const r = scene(t),
      { api, app } = r;
    const confirm = api.confirmNearby;
    api.confirmNearby = async (...args) => ({ ...(await confirm(...args)), ...override });
    await r.jump('complete');
    assert.equal(app.view().phase, 'options');
    assert.deepEqual(
      app.view().rows.map((x) => x.id),
      ['ask', 'find'],
    );
    assert.ok(!r.trace.some((x) => ['join', 'deliver', 'invite', 'camera'].includes(x)));
  }
});

test('R3.20 P08 仅字幕不构成收音、播放或保存回执，问题与长回答完整分页，过期回调不再可见', async (t) => {
  const r = scene(t, { mode: 'personal', modelState: { selected: 'minimax' } });
  const { app, clock } = r;
  let callbacks,
    stopped = 0;
  r.voice.speech = (purpose, events) => {
    assert.equal(purpose, 'assistant');
    callbacks = events;
    return {
      start() {},
      stop() {
        stopped++;
      },
    };
  };
  await r.jump('complete');
  assert.equal(callbacks, undefined);
  await r.press('Enter');
  const question = '刚才遇见的人也喜欢看海，如果想问她下一次会在哪里看海，应该怎么开口？';
  const answer =
    '可以先聊此刻的海浪，等她回应，再聊下一次。🌊 试试这样问。今天的海风很舒服，下次你还会来这里吗？'.repeat(
      2,
    );
  for (const h of screens) {
    const wait = paint(app.view(), h);
    assert.doesNotMatch(wait.text, /聆听|我在听|已连接|开麦|接通/);
  }
  callbacks.caption({ role: 'user', text: '更早的问题' });
  callbacks.caption({ role: 'user', text: question });
  callbacks.caption({ role: 'assistant', text: answer });
  const state = app.view();
  assert.equal(state.question, question);
  assert.equal(state.listening, false);
  assert.ok(!state.connected && !state.saved);
  for (const h of screens) {
    const pages = captionPages(answer, h === 168);
    assert.ok(pages.length >= 3 && pages.every((p) => p.length <= 2));
    assert.equal(pages.flat().join(''), answer);
    const shown = [];
    for (let i = 0; i < pages.length; i++) {
      const out = paint(state, h, clock.now() + 3800 * i);
      assert.match(out.text, /MiniMax/);
      assert.doesNotMatch(out.text, /聆听中|麦克风已开启|已记录|已收到原声|更早的问题/);
      const faded = out.words.find((w) => w.alpha === 0.58);
      assert.ok(faded);
      shown.push(faded.v.replaceAll('…', ''));
      for (const line of pages[(pages.length - 1 + i) % pages.length]) {
        const foreground = out.words.find((w) => w.v === line);
        assert.ok(foreground.alpha > faded.alpha && foreground.size > faded.size);
      }
    }
    assert.ok(shown.join('').includes(question));
  }
  callbacks.caption({ role: 'receipt', text: '已收到请求' });
  assert.equal(app.view().transcript, answer);
  assert.ok(!app.view().saved);
  app.press('Backspace');
  assert.equal(stopped, 1);
  await clock.advance(1000);
  callbacks.caption({ role: 'assistant', text: '迟到的旧话' });
  assert.equal(app.view().phase, 'personal');
  assert.equal(app.view().question, undefined);
  assert.equal(app.view().transcript, undefined);
  assert.deepEqual(
    app.view().rows.map((x) => x.id),
    ['ask', 'save'],
  );
});

test('R3.20 P11 未确认的旧本地入房许可，在结束、离屏或断线后不得重放', async (t) => {
  for (const action of ['end', 'hide', 'offline']) {
    const r = scene(t),
      { app, clock, api } = r;
    const late = Promise.withResolvers();
    let calls = 0;
    api.media = async () => {
      calls++;
      return late.promise;
    };
    await r.jump('invite');
    await clock.advance(2700);
    assert.equal(app.view().phase, 'approved');
    assert.equal(calls, 0);
    await r.press('Enter');
    assert.equal(app.view().phase, 'joining');
    if (action === 'end') app.press('Backspace');
    else app[action]();
    const expected = { end: 'ending', hide: 'hidden', offline: 'options' }[action];
    assert.equal(app.view().phase, expected);
    late.resolve({ mode: 'local' });
    await clock.advance(0);
    assert.equal(app.view().phase, expected);
    assert.equal(calls, 1);
    assert.deepEqual(r.calls, []);
    assert.equal(r.current(), null);
  }
});

for (const h of screens) {
  test('R3.20 P08 captionsOnly 只在本机去掉模型和传图说明，留海浪、问题、回答与故障 ' + h, () => {
    const s = {
      phase: 'assistant',
      real: true,
      wearable: true,
      at: 0,
      route: 'personal',
      question: '你也喜欢看海吗？',
      transcript: '海浪的声音很温柔。',
      answer: true,
    };
    for (const voiceModel of [undefined, 'gemini-live', 'minimax']) {
      const local = paint({ ...s, voiceModel, captionsOnly: true }, h, 980);
      assert.deepEqual(local.values, ['鲸遇', s.question, s.transcript]);
      const [, q, a] = local.words;
      assert.ok(q.alpha < a.alpha && q.size < a.size && q.y < a.y);
      const wave = local.boxes.filter(([, y]) => y > h - 55).map(([x]) => x);
      assert.ok(Math.min(...wave) < 130 && Math.max(...wave) > 350);
      assert.ok(wave.length > 55);
      const native = paint({ ...s, voiceModel, captionsOnly: false }, h, 980);
      assert.match(
        native.text,
        voiceModel === 'minimax'
          ? /MiniMax.*直接问画面里的字/
          : voiceModel === 'gemini-live'
            ? /Gemini Live.*直接问画面里的字/
            : /模型未确认.*默认不传图/,
      );
    }
    const textOnly = { ...s, captionsOnly: true };
    const waiting = paint({ ...textOnly, transcript: '', answer: false }, h);
    assert.match(waiting.text, /准备中/);
    assert.doesNotMatch(waiting.text, /正在连接|连接中|我在听|聆听中|开麦/);
    const fault = paint({ ...textOnly, audioStatus: 'silent', noCaptions: true }, h);
    assert.match(fault.text, /未检测到原声/);
    assert.match(fault.text, /字幕不可用/);
    assert.match(
      paint({ ...textOnly, localNotice: '已收到请求' }, h).text,
      /本机回执 · 已收到请求/,
    );
    assert.match(paint({ ...s, captionsOnly: 'true' }, h).text, /模型未确认.*默认不传图/);
  });
}

function oneShot(t, extra = {}) {
  const history = [],
    releases = [];
  const r = scene(t, {
    mode: 'personal',
    issue: 'still',
    render: (s) => history.push(s.phase),
    ...extra,
  });
  const stop = r.api.stopFollow;
  r.api.stopFollow = (id, keep) => {
    releases.push({ id, keep });
    return stop(id, keep);
  };
  return { ...r, history, releases };
}

test('R3.20 单拍仅限穿戴本人，历史请求头、拒绝权限和显式改用单拍互不串用', async (t) => {
  for (const [wearable, issue] of [
    [true, 'still'],
    [false, 'still'],
    [true, 'camera'],
    [true, 'broken'],
  ]) {
    const r = oneShot(t, { wearable, issue }),
      { api, app, clock } = r;
    const original = api.match,
      images = [];
    let takes = 0;
    api.capture = async () => {
      takes++;
      return new ArrayBuffer(12);
    };
    if (issue === 'broken')
      api.openFollow = () => ({
        next() {
          throw Error('followUnavailable');
        },
        stop() {},
      });
    api.match = (...args) => {
      images.push(args.slice(2));
      return original(...args);
    };
    await r.jump('found');
    if (issue === 'camera') {
      assert.equal(app.view().phase, 'options');
      assert.doesNotMatch(app.view().tip, /单拍/);
      await r.press('Enter');
      await clock.advance(6000);
      assert.equal(takes, 0);
      assert.deepEqual(images, []);
      continue;
    }
    if (issue === 'broken') {
      assert.equal(app.view().phase, 'options');
      assert.match(app.view().tip, /再次寻找将改用单拍/);
      await clock.advance(10000);
      assert.equal(takes, 0);
      await r.press('Enter');
      await clock.advance(1440 + 1399);
      assert.equal(takes, 0);
      await clock.advance(1);
    }
    assert.equal(app.view().phase, 'found');
    assert.equal(app.view().following, false);
    assert.equal(takes, 1);
    assert.deepEqual(images, wearable ? [[false, undefined, true]] : [[false, undefined]]);
    assert.equal(app.view().match.stillUntil != null, wearable);
    await r.complete();
    assert.equal(app.view().phase, 'personal');
    assert.equal(r.releases.filter((x) => x.keep).length, Number(wearable));
  }
});

test('R3.20 穿戴单拍只接受唯一目标、正确路由与绝对期限，损坏时不进入交互', async (t) => {
  for (const patch of [
    { follow: true },
    { follow: undefined },
    { stillUntil: undefined },
    { stillUntil: '10000' },
    { stillUntil: NaN },
    { ttl: 0 },
    { ttl: 10001 },
    { expiresIn: 9800 },
    { mask: [] },
    { mask: [[1, 2]] },
    { lock: 1 },
    {
      boxes: [
        [0.1, 0.1, 0.4, 0.6],
        [0.5, 0.1, 0.2, 0.3],
      ],
    },
    { canContact: true },
    { score: 0 },
    { appliedThreshold: 99 },
    { demoPeer: 'ai' },
    { state: 'empty' },
  ]) {
    const r = oneShot(t);
    const original = r.api.match;
    let id;
    r.api.match = async (...args) => {
      const value = await original(...args);
      id = value.matchId;
      if ('ttl' in patch) return { ...value, stillUntil: r.clock.now() + patch.ttl };
      if ('expiresIn' in patch) return { ...value, expiresAt: r.clock.now() + patch.expiresIn };
      return { ...value, ...patch };
    };
    await r.jump('found');
    assert.equal(r.app.view().phase, 'options', JSON.stringify(patch));
    assert.equal(r.app.view().match, undefined);
    assert.ok(!r.history.includes('found') && !r.history.includes('pair'));
    assert.deepEqual(r.releases, [{ id, keep: false }]);
    assert.equal(r.current(), null);
    assert.deepEqual(r.calls, []);
  }
});

test('R3.20 单拍满值后的失败、过期、取消和迟到保留回执都不能进入鲸跃', async (t) => {
  for (const end of ['reject', 'extra', 'error', 'timeout', 'ttl', 'back', 'hide', 'offline']) {
    const r = oneShot(t),
      { clock, app, api } = r;
    const keep = Promise.withResolvers();
    const original = api.stopFollow;
    api.stopFollow = async (id, value) => {
      const reply = await original(id, value);
      if (!value) return reply;
      if (end === 'error') throw Error('offline');
      if (end === 'reject') return { ok: false };
      if (end === 'extra') return { ok: true, matchId: 'not-this-round' };
      return keep.promise;
    };
    await r.jump('found');
    const id = app.view().match.matchId;
    if (end === 'ttl') await clock.advance(8800);
    for (let i = 0; i < 6; i++) await r.press(i % 2 ? 'ArrowDown' : 'ArrowUp', 180);
    assert.equal(app.view().match, undefined);
    if (!['reject', 'extra', 'error'].includes(end)) {
      assert.equal(app.view().phase, 'retaining');
      assert.equal(app.view().rows, undefined);
      app.press('Enter');
      app.press('ArrowDown');
      assert.equal(app.view().phase, 'retaining');
      if (end === 'ttl') await clock.advance(120);
      if (end === 'timeout') await clock.advance(1800);
      if (end === 'back') app.press('Backspace');
      if (end === 'hide' || end === 'offline') app[end]();
    }
    assert.equal(
      app.view().phase,
      end === 'back' ? 'search' : end === 'hide' ? 'hidden' : 'options',
      end,
    );
    assert.deepEqual(r.releases, [
      { id, keep: true },
      { id, keep: false },
    ]);
    assert.equal(r.current(), null);
    keep.resolve({ ok: true });
    await clock.advance(LEAP.end + 500);
    assert.ok(!r.history.includes('pair') && !r.history.includes('personal'));
    assert.equal(r.trace.includes('save'), false);
    assert.deepEqual(r.calls, []);
  }
});

test('R3.20 单拍收到稍迟的结果不补帧，不借到达时刻延长 10 秒候选期限', async (t) => {
  const r = oneShot(t),
    { clock, api, app } = r;
  const gate = Promise.withResolvers();
  let frame;
  const match = api.match;
  api.match = async (...args) => {
    frame = await match(...args);
    return gate.promise;
  };
  await r.jump('found');
  assert.equal(app.view().phase, 'search');
  const until = frame.stillUntil;
  await clock.advance(1850);
  gate.resolve(frame);
  await clock.advance(0);
  assert.equal(app.view().phase, 'found');
  assert.equal(app.view().match.stillUntil, until);
  await clock.advance(until - clock.now() - 1);
  assert.equal(app.view().phase, 'found');
  await clock.advance(1);
  assert.equal(app.view().phase, 'options');
  assert.deepEqual(r.releases, [{ id: frame.matchId, keep: false }]);
  assert.equal(r.trace.filter((x) => x === 'match').length, 1);
});

test('R3.20 穿戴单拍上传时退回，立即清空像素，旧解析完成后只释放旧标识', async (t) => {
  const r = oneShot(t),
    { app, api, clock } = r;
  const gate = Promise.withResolvers(),
    posted = [];
  const bytes = new Uint8Array(12).fill(7);
  let signal, stale, wire;
  api.capture = async () => bytes.buffer;
  const original = api.match;
  const transport = createLensApi(
    { url: 'http://127.0.0.1', role: 'sender', synthetic: false, authorization: 'offline' },
    async (url, options) => {
      assert.equal(new URL(url).pathname, '/api/match');
      wire = options.headers;
      signal = options.signal;
      stale = await original(options.body, signal, false, undefined, true);
      return { ok: true, json: () => gate.promise };
    },
  );
  api.match = transport.match;
  api.stopFollow = async (id, keep) => {
    posted.push({ id, keep });
    return { ok: true };
  };
  await r.jump('found');
  assert.equal(wire['X-Jingyu-Follow'], 'still');
  assert.equal(wire['X-Jingyu-Place'], undefined);
  assert.ok(bytes.every((n) => n === 7));
  app.press('Backspace');
  assert.ok(signal.aborted && bytes.every((n) => n === 0));
  assert.equal(app.view().phase, 'ready');
  api.match = original;
  await r.press('Enter');
  await clock.advance(1440 + 1400);
  const next = app.view().match.matchId;
  assert.notEqual(next, stale.matchId);
  gate.resolve(stale);
  await clock.advance(0);
  assert.equal(app.view().match.matchId, next);
  assert.deepEqual(posted, [{ id: stale.matchId, keep: false }]);
  assert.deepEqual(r.calls, []);
});

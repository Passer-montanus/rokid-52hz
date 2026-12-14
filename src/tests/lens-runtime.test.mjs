import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createLens } from '../agent/pages/meet/lens.js';
import {
  LEAP,
  chargeKeys,
  chargeRule,
  tideFraction,
  LEAP_LINE,
} from '../agent/pages/meet/model.js';
import { chargeState, demoTide, hintOpacity, leapPose } from '../agent/pages/meet/paint.js';
import { drawLens } from '../agent/pages/meet/hud.js';
import { createSound } from '../agent/pages/meet/sound.js';
import { createVoicePorts } from '../agent/pages/meet/speech.js';
import { createPlayback, createReader } from '../agent/pages/meet/output.js';
import { createWhaleProfile } from '../server/whale-profile.mjs';
import { rehearsal, virtualClock } from '../lens-preview/rehearsal.mjs';

const flush = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};
function strictTimers() {
  let next = 0;
  const tasks = new Map(),
    invalid = [];
  function add(fn, t) {
    if (!Number.isInteger(t) || t < 0) invalid.push('delay');
    tasks.set(next, fn);
    return next++;
  }
  function clear(id) {
    if (!Number.isInteger(id)) {
      invalid.push('handle');
      throw TypeError('i32');
    }
    tasks.delete(id);
  }
  return {
    setTimeout: add,
    setInterval: add,
    clearInterval: clear,
    clearTimeout: clear,
    handles: tasks,
    invalid,
    now: () => Date.now(),
  };
}
function canvas() {
  const text = [],
    lines = [],
    rectangles = [];
  const ctx = new Proxy(
    {
      text,
      lines,
      rectangles,
      fillRect: (...args) => rectangles.push(args),
      measureText: (value) => ({
        width: Array.from(value).length * parseInt(ctx.font.split(' ')[1]),
      }),
      fillText(value, x, y) {
        const size = parseInt(ctx.font.split(' ')[1]);
        const width = ctx.measureText(value).width;
        const left =
          ctx.textAlign === 'center' ? x - width / 2 : ctx.textAlign === 'right' ? x - width : x;
        text.push({
          value,
          x,
          y,
          left,
          right: left + width,
          top: y - size / 2,
          bottom: y + size / 2,
          size,
        });
      },
      stroke: () => lines.push(ctx.lineWidth),
    },
    { get: (o, k) => (k in o ? o[k] : () => {}) },
  );
  return ctx;
}

async function meetPage(env) {
  const src = await readFile(new URL('../agent/pages/meet/index.ink', import.meta.url), 'utf8');
  const setup = src
    .match(/<script setup>([\s\S]+?)<\/script>/)[1]
    .replace(/^\s*import .*?;$/gm, '')
    .replace('export default', 'globalThis.page =');
  vm.runInNewContext(setup, env);
  const page = env.page;
  page.setData = (patch) => Object.assign(page.data, patch);
  return page;
}
test('2-12 / 2-19 / 2-23 Ink 发起入口按配置隔离角色和合成取景、听写，启动参数不能越权', async () => {
  for (const role of ['peer', 'sender', undefined]) {
    const mock = { openFollow: () => null, voice: { speech: assert.fail } };
    const config = role === 'sender' ? { role, ...mock } : { role };
    let closed = 0,
      created = 0;
    const env = {
      config,
      window: {
        close() {
          closed++;
        },
        innerWidth: 480,
        innerHeight: 168,
      },
      wx: { createCanvasContext: assert.fail },
      openFollow: assert.fail,
      captureStill: assert.fail,
      createVoicePorts: () => nativeVoice,
      createLensApi: () => ({}),
      createSound: () => ({}),
      createLens(ports) {
        created++;
        assert.equal(ports.voice, role === 'sender' ? mock.voice : nativeVoice);
        assert.equal(ports.api.openFollow, role === 'sender' ? mock.openFollow : env.openFollow);
        return { hide() {} };
      },
    };
    const nativeVoice = { speech: assert.fail };
    const page = await meetPage(env);
    page.onLoad({ role: role === 'peer' ? 'sender' : 'peer', ...mock });
    page.onShow();
    if (role === 'peer') page.onReady();
    assert.equal(closed, Number(role === 'peer'));
    assert.equal(created, Number(role !== 'peer'));
    page.onUnload();
  }
});
for (const height of [352, 168]) {
  test(
    'R3.20 Ink 键始于开场，跨页抬起和 bindtap 不能替用户保存，切后台同样隔离 ' + height,
    async (t) => {
      const r = rehearsal(createLens, { wearable: true, firstVisit: true });
      const { clock, api } = r,
        ctx = canvas();
      const saved = [];
      const save = api.save;
      api.save = async (patch) => {
        saved.push(patch);
        return save(patch);
      };
      const page = await meetPage({
        window: { innerWidth: 480, innerHeight: height, close: assert.fail },
        config: { role: 'sender', synthetic: false },
        ...clock,
        Date: { now: clock.now },
        wx: { createCanvasContext: () => ctx },
        createLens: (ports) => createLens({ ...ports, clock }),
        createVoicePorts: () => ({}),
        createSound: () => ({}),
        drawLens,
        captureStill: assert.fail,
        openFollow: assert.fail,
        createLensApi: () => api,
      });
      page.onLoad();
      page.onShow();
      page.onReady();
      t.after(() => {
        page.onUnload();
        assert.equal(clock.pending(), 0);
      });
      const enter = { code: 'Enter', preventDefault() {} };
      await clock.advance(4999);
      assert.equal(page.data.phase, 'story');
      page.onKeyDown(enter);
      page.activate();
      await clock.advance(2);
      page.onKeyDown({ ...enter, repeat: true });
      page.onKeyUp(enter);
      page.activate();
      await clock.advance(400);
      assert.equal(page.data.phase, 'preference');
      assert.deepEqual(saved, []);
      page.onKeyDown(enter);
      page.onHide();
      page.onShow();
      await clock.advance(0);
      page.onKeyUp(enter);
      page.activate();
      await clock.advance(400);
      assert.equal(page.data.phase, 'preference');
      assert.deepEqual(saved, []);
      page.onKeyDown(enter);
      page.onKeyUp(enter);
      page.activate();
      await clock.advance(0);
      assert.deepEqual(saved, [{ preference: 'any' }]);
      assert.equal(page.data.phase, 'welcome');
      page.onKeyDown(enter);
      await clock.advance(2000);
      page.onKeyUp(enter);
      page.activate();
      await clock.advance(400);
      assert.equal(page.data.phase, 'ready');
      assert.equal(r.trace.includes('nearby'), false);
    },
  );
  test('2-01 / 2-08 Ink 页面首帧、静态菜单、隐藏、重入、卸载均不清空句柄 ' + height, async () => {
    const clock = strictTimers(),
      ctx = canvas();
    const profile = createWhaleProfile({ seed: 'ink-lens' });
    profile.update({ preference: 'any' });
    let reads = 0,
      photos = 0;
    const env = {
      window: { innerWidth: 480, innerHeight: height },
      config: {},
      ...clock,
      wx: {
        createCanvasContext() {
          return ctx;
        },
      },
      createLens: (ports) => createLens({ ...ports, clock }),
      createVoicePorts: () => ({}),
      createSound: () => ({}),
      drawLens,
      captureStill: () => photos++,
      openFollow: () => null,
      createLensApi: () => ({
        profile: async () => {
          reads++;
          return profile.snapshot();
        },
      }),
    };
    const page = await meetPage(env);
    page.onLoad();
    page.onShow();
    page.onReady();
    await flush();
    assert.equal(reads, 1);
    assert.equal(page.data.phase, 'ready');
    assert.equal(page.data.height, height);
    page.onKeyUp({ code: 'ArrowDown', preventDefault() {} });
    page.paint();
    assert.equal(page.data.phase, 'settings');
    assert.ok(ctx.text.some((c) => c.value === '网络自检'));
    page.onHide();
    page.onHide();
    assert.equal(clock.handles.size, 0);
    page.onShow();
    await flush();
    assert.equal(reads, 2);
    page.onUnload();
    assert.equal(clock.handles.size, 0);
    assert.equal(photos, 0);
    assert.deepEqual(clock.invalid, []);
  });
  test('2-07 / 2-08 两种镜片的 Hz 标签、当前设置、双重焦点和文字边界 ' + height, () => {
    const start = Date.now(),
      settings = { threshold: 99, userId: '小鲸想去看蓝色的太平洋啊', preference: 'any' };
    function painted(state, t = 0) {
      const ctx = canvas();
      drawLens(ctx, 480, height, { at: start, ...state }, start + t);
      for (const item of ctx.text) {
        assert.ok(
          item.left >= 0 && item.right <= 480 && item.top >= 0 && item.bottom <= height,
          'text outside lens',
        );
        assert.ok(item.size >= 12);
      }
      return {
        text: ctx.text.map((i) => i.value),
        lines: ctx.lines,
        all: ctx.text,
        rects: ctx.rectangles,
      };
    }
    for (const days of [7, 14, 28]) {
      const sample = {
        band: { label: '51.21–51.24 Hz', days },
        trend: [51.2, 51.24],
        sampledAt: start,
        sleep: 7.3,
        steps: 12000,
        bpm: 88,
      };
      const home = painted({ phase: 'ready', sample });
      assert.equal(home.text.filter((t) => t.includes('Hz')).length, 1);
      const unit = home.all.find((i) => i.value === 'Hz');
      assert.ok(unit.x < 230);
      const digitRects = home.rects.filter(
        ([x, y, width, h]) =>
          x >= 14 && x < unit.x && Math.abs(y - unit.y) < 13 && width > 0 && h > 0,
      );
      assert.ok(digitRects.length > 30);
      assert.ok(home.text.includes('88') && home.text.includes('次/分'));
      const metrics = painted({ phase: 'data', sample });
      for (const value of [
        '心率',
        '88',
        '次/分',
        '步数',
        '12,000',
        '步',
        '静息',
        '—',
        '睡眠',
        '7.3',
        '小时',
      ])
        assert.ok(metrics.text.includes(value), value);
      const frequency = painted({ phase: 'frequency', sample, daysShown: days });
      assert.ok(frequency.text.includes('近 ' + days + ' 日'));
      assert.ok(frequency.text.includes('频率积累中'));
      assert.ok(!painted({ phase: 'ready', sample }, 15000).text.some((t) => t.includes('Hz')));
      assert.ok(
        !painted({ phase: 'ready', sample: { ...sample, band: null } }).text.some((t) =>
          t.includes('Hz'),
        ),
      );
    }
    for (let cursor = 0; cursor < 4; cursor++) {
      const result = painted({ phase: 'settings', settings, cursor });
      assert.deepEqual(
        result.text.filter((t) => ['用户 ID', '心动性别', '心动设置', '网络自检'].includes(t)),
        ['用户 ID', '心动性别', '心动设置', '网络自检'],
      );
      assert.ok(result.lines.includes(2));
      for (const value of [settings.userId, '性别不限', '99 分 · 害羞', '轻点检查'])
        assert.ok(result.text.includes(value));
    }
    for (const phase of ['review', 'text', 'assistant']) {
      const text = '鲸'.repeat(36);
      const state = {
        phase,
        page: 0,
        draft: text,
        caption: text,
        mode: 'local',
        messages: [{ from: 'peer', text }],
      };
      const out = painted(state);
      assert.ok(out.text.filter((v) => v === '鲸'.repeat(18)).length === 2);
    }
  });
}

test('2-01 / 2-06 严格计时器下，音乐未就绪、播报未开始、听写连接失败、反复释放安全', async (t) => {
  const clock = strictTimers();
  const nativeClear = globalThis.clearTimeout,
    nativeInterval = globalThis.clearInterval;
  t.after(() => {
    globalThis.clearTimeout = nativeClear;
    globalThis.clearInterval = nativeInterval;
  });
  globalThis.clearTimeout = clock.clearTimeout;
  globalThis.clearInterval = clock.clearInterval;
  let closes = 0;
  const audio = createSound({
    clock,
    Context: class {
      resume() {
        throw Error('unavailable');
      }
      close() {
        closes++;
      }
    },
  });
  audio.play('intro');
  audio.stop();
  assert.equal(closes, 1);
  const voice = new EventTarget();
  voice.stop = () => {};
  voice.setSpeakerMuted = () => {};
  const ports = createVoicePorts(
    { url: 'https://sim.invalid' },
    { session: () => voice, backend: () => ({}), runtime: {} },
  );
  for (const type of ['id', 'text', 'assistant']) {
    const call = ports.speech(type, {});
    call.stop();
    call.stop();
  }
  createReader(() => {}).close();
  createPlayback({ voice, report() {}, state() {} }).close();
  assert.deepEqual(clock.invalid, []);
  assert.equal(clock.handles.size, 0);
});

function pendingSounds(clock) {
  const instances = [];
  const ignore = () => {};
  class Context {
    currentTime = 0;
    gate = Promise.withResolvers();
    closes = 0;
    nodes = [];
    constructor() {
      instances.push(this);
    }
    resume() {
      return this.gate.promise;
    }
    makeNode() {
      const level = {
        setValueAtTime: ignore,
        linearRampToValueAtTime: ignore,
        exponentialRampToValueAtTime: ignore,
      };
      const node = {
        gain: level,
        frequency: level,
        connect: ignore,
        start: ignore,
        stop(at) {
          if (at === undefined) this.stopped = true;
        },
        disconnect() {
          this.disconnected = true;
        },
      };
      this.nodes.push(node);
      return node;
    }
    createOscillator() {
      return this.makeNode();
    }
    createGain() {
      return this.makeNode();
    }
    close() {
      this.closes++;
    }
  }
  return { sound: createSound({ Context, clock, ink: true }), instances };
}

test('P01 Ink 立即跳过同步停声，未完成的加载与迟到的失败只回收各自的音频环境', async () => {
  const clock = virtualClock(),
    { sound, instances } = pendingSounds(clock);
  sound.play('intro');
  sound.stop();
  sound.stop();
  const [intro] = instances;
  assert.ok(intro.nodes.length > 0 && intro.nodes.every((n) => n.stopped && n.disconnected));
  assert.equal(intro.closes, 0);
  await clock.advance(950);
  assert.equal(intro.closes, 0);
  sound.play('find');
  const second = instances[1];
  intro.gate.reject(Error('initialization failed'));
  second.gate.resolve();
  await clock.advance(0);
  assert.equal(intro.closes, 1);
  assert.ok(second.nodes.every((n) => !n.disconnected));
  sound.mute(true);
  assert.ok(second.nodes.every((n) => n.disconnected));
  await clock.advance(899);
  assert.equal(second.closes, 0);
  await clock.advance(1);
  assert.equal(second.closes, 1);
  sound.mute(false);
  sound.play('intro');
  sound.stop();
  await clock.advance(5000);
  instances[2].gate.resolve();
  await clock.advance(5000);
  assert.equal(instances[2].closes, 1);
  assert.equal(clock.pending(), 0);
});

for (const hideFirst of [true, false]) {
  test('P01/P12 Ink 卸载同步关闭跳过、替换和鲸跃的上下文，隐藏在先 ' + hideFirst, async () => {
    const clock = virtualClock(),
      { sound, instances } = pendingSounds(clock);
    const page = await meetPage({
      window: { innerWidth: 480, innerHeight: 168, close: assert.fail },
      config: { role: 'sender', synthetic: false },
      ...clock,
      Date: { now: clock.now },
      wx: { createCanvasContext: canvas },
      createLens: (ports) => {
        assert.equal(ports.sound, sound);
        return { open: () => sound.play('intro'), hide: () => sound.stop() };
      },
      createVoicePorts: () => ({}),
      createSound: (options) => {
        assert.equal(options.ink, true);
        return sound;
      },
      drawLens,
      captureStill: assert.fail,
      openFollow: assert.fail,
      createLensApi: () => ({}),
    });
    page.onLoad();
    page.onShow();
    page.onReady();
    sound.stop(); // Unresolved intro. Ordinary skip must not close its worklet.
    sound.play('find');
    instances[1].gate.resolve();
    await clock.advance(60);
    sound.play('leap');
    instances[2].gate.resolve();
    await clock.advance(280);
    if (hideFirst) page.onHide();
    assert.deepEqual(
      instances.map((c) => c.closes),
      [0, 0, 0],
    );
    assert.ok(clock.pending() >= 3);
    page.onUnload();
    assert.equal(clock.pending(), 0);
    assert.deepEqual(
      instances.map((c) => c.closes),
      [1, 1, 1],
    );
    assert.ok(instances.every((c) => c.nodes.every((n) => n.stopped && n.disconnected)));
    page.onUnload();
    sound.stop();
    sound.play('find');
    instances[0].gate.reject(Error('late rejection'));
    await clock.advance(10000);
    assert.deepEqual(
      instances.map((c) => c.closes),
      [1, 1, 1],
    );
    assert.equal(clock.pending(), 0);
  });
}

test('2-01 原创心动乐和寻找声效可取消、静音，全部节点与音频环境释放', async () => {
  const clock = strictTimers(),
    episodes = [];
  class Context {
    currentTime = 0;
    destination = {};
    constructor() {
      this.closed = false;
      this.nodes = [];
      episodes.push(this);
    }
    resume() {
      return Promise.resolve();
    }
    createOscillator() {
      const osc = {
        frequency: {
          setValueAtTime(hz) {
            osc.hz = hz;
          },
          exponentialRampToValueAtTime() {},
        },
        connect() {},
        disconnect() {
          osc.disconnected = true;
        },
        start(t) {
          osc.started = t;
        },
        stop(t) {
          osc.stopped = t ?? true;
        },
      };
      this.nodes.push(osc);
      return osc;
    }
    createGain() {
      const gain = {
        gain: {
          setValueAtTime() {},
          linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
        disconnect() {
          gain.disconnected = true;
        },
      };
      this.nodes.push(gain);
      return gain;
    }
    close() {
      this.closed = true;
    }
  }
  const s = createSound({ Context, clock });
  s.play('intro');
  assert.ok(episodes[0].nodes.length > 10);
  s.play('find');
  assert.equal(episodes.length, 2);
  assert.ok(episodes[0].closed);
  s.mute(true);
  s.play('find');
  assert.equal(episodes.length, 2);
  assert.ok(
    episodes.every((e) => e.closed && e.nodes.every((n) => n.disconnected && (!n.hz || n.stopped))),
  );
  assert.equal(clock.handles.size, 0);
  assert.deepEqual(clock.invalid, []);
});
for (const h of [168, 352])
  for (const impactStyle of ['shy', 'excited']) {
    test(
      '2-09 / 2-10 ' + impactStyle + ' 单拍标记入场、碰撞、淡出、稳定、返回、空结果、退出 ' + h,
      async () => {
        const { cornerOpacity } = await import('../agent/pages/meet/paint.js');
        const { impactTiming } = await import('../agent/pages/meet/model.js');
        const timing = impactTiming(impactStyle);
        const match = {
          impactStyle,
          appliedThreshold: 91,
          w: 960,
          h: 540,
          score: 97,
          mask: Array.from({ length: 108 }, () => [10, 24, 84, 111, 156, 174]),
          boxes: [[0.4, 0.03, 0.22, 0.94]],
        };
        function trace(time, phase = 'found', settled = false) {
          const ctx = canvas(),
            strokes = [],
            pixels = [],
            whales = [],
            clear = [];
          let ellipse = false;
          ctx.beginPath = () => {
            ellipse = false;
          };
          ctx.ellipse = () => {
            ellipse = true;
          };
          ctx.stroke = () =>
            strokes.push({ ellipse, alpha: Number(ctx.strokeStyle.match(/,([^,]+)\)$/)[1]) });
          ctx.fillRect = (x, y, w, h) => pixels.push({ x, y, w, h, color: ctx.fillStyle });
          ctx.translate = (x, y) => whales.push([x, y]);
          ctx.clearRect = (...rect) => clear.push(rect);
          drawLens(ctx, 480, h, { phase, match, at: 0, settled }, time);
          const corners = strokes.filter((s) => !s.ellipse),
            rings = strokes.filter((s) => s.ellipse);
          return { corners, rings, pixels, whales, clear, labels: ctx.text.map((i) => i.value) };
        }
        const early = trace(0),
          impact = trace(timing.contact),
          middle = trace(timing.midpoint),
          stable = trace(timing.settled),
          later = trace(timing.settled + 1120);
        for (const f of [early, impact, middle, stable, later]) {
          assert.ok(f.labels.includes('97 分'));
          assert.ok(f.labels.includes('单拍结果'));
          assert.ok(!f.labels.some((x) => /快滑|蓄力|还差|来回|追浪|打开互动/.test(x)));
          assert.equal(f.whales.length, 2);
          assert.deepEqual(f.clear, [[0, 0, 480, h]]);
          assert.ok(f.pixels.some((p) => p.color === 'rgba(64,255,94,0.95)'));
        }
        assert.equal(early.corners.length, 4);
        assert.ok(early.corners.every((c) => c.alpha > 0));
        assert.equal(impact.corners.length, 4);
        assert.ok(impact.corners.every((c) => c.alpha === 1));
        assert.equal(impact.rings.length, 0);
        const nose = impact.whales[0][0] + 23 * (h < 215 ? 0.55 : 1);
        const boxCenter = 240 + 0.01 * Math.min(444, ((h < 215 ? 118 : 256) * 960) / 540);
        assert.ok(Math.abs(nose - boxCenter) < 0.1);
        assert.equal(middle.corners.length, 4);
        assert.ok(middle.corners.every((c) => c.alpha === 0.5));
        for (let ms = timing.contact + 1; ms <= timing.settled; ms++)
          assert.ok(cornerOpacity(ms, impactStyle) <= cornerOpacity(ms - 1, impactStyle));
        assert.equal(stable.corners.length, 0);
        assert.equal(stable.rings.length, 0);
        assert.notDeepEqual(stable.whales, later.whales);
        const outline = (f) => f.pixels.filter((p) => p.color === 'rgba(64,255,94,0.95)');
        assert.deepEqual(outline(stable), outline(later));
        for (const ms of [0, 200, timing.contact, timing.midpoint, 4500]) {
          const returned = trace(ms, 'found', true);
          assert.equal(returned.corners.length + returned.rings.length, 0);
          assert.equal(outline(returned).length, 0);
          assert.ok(returned.labels.includes('本轮已拍 · 相机已关'));
          assert.ok(returned.labels.includes('97 分'));
        }
        for (const phase of ['empty', 'hidden']) {
          const f = trace(3000, phase);
          assert.ok(!f.labels.includes('97 分'));
          assert.equal(f.corners.length, 0);
          assert.deepEqual(f.clear, [[0, 0, 480, h]]);
          if (phase === 'hidden') assert.equal(f.pixels.length, 0);
        }
      },
    );
  }

test('2-01 / 2-04 / 2-10 Ink 只提供词法计时器时，声音可播至终点并可立即打断', async () => {
  const raw = await readFile(new URL('../agent/pages/meet/sound.js', import.meta.url), 'utf8');
  const source =
    raw
      .replace(/^import .*?;$/gm, '')
      .replace('export function createSound', 'function createSound') +
    '\nthis.soundFactory=createSound;';
  for (const globals of ['both', 'lexical', 'property', 'neither']) {
    const clock = strictTimers(),
      created = [];
    class Context {
      currentTime = 0;
      destination = {};
      tones = [];
      closed = 0;
      constructor() {
        created.push(this);
      }
      resume() {
        return Promise.resolve();
      }
      close() {
        this.closed++;
      }
      createOscillator() {
        const tone = {
          frequency: {
            setValueAtTime(hz, time) {
              tone.hz = hz;
              tone.time = time;
            },
            exponentialRampToValueAtTime() {},
          },
          connect() {},
          start() {},
          stop() {},
          disconnect() {
            tone.released = true;
          },
        };
        this.tones.push(tone);
        return tone;
      }
      createGain() {
        return {
          gain: {
            setValueAtTime() {},
            linearRampToValueAtTime() {},
            exponentialRampToValueAtTime() {},
          },
          connect() {},
          disconnect() {},
        };
      }
    }
    const sandbox = { ...clock, window: {}, globalThis: {}, LEAP };
    if (globals === 'lexical' || globals === 'both') sandbox.AudioContext = Context;
    if (globals === 'property' || globals === 'both') sandbox.globalThis.AudioContext = Context;
    vm.runInNewContext(source, sandbox);
    assert.equal(sandbox.globalThis.setTimeout, undefined);
    const prod = sandbox.soundFactory();
    prod.play('intro');
    if (globals === 'neither') {
      assert.equal(created.length, 0);
      assert.equal(clock.handles.size, 0);
      continue;
    }
    await flush();
    assert.equal(created[0].closed, 0);
    assert.ok(created[0].tones.length > 10);
    assert.equal(clock.handles.size, 1);
    clock.handles.get(0)();
    assert.equal(created[0].closed, 1);
    prod.play('find');
    assert.equal(created[1].closed, 0);
    prod.stop();
    assert.equal(created[1].closed, 1);
    assert.equal(prod.impact, undefined);
    const demo = sandbox.soundFactory({ audition: true });
    demo.impact('excited', 0.5);
    const double = created.at(-1).tones.filter((t) => t.hz < 150);
    assert.equal(double.length, 2);
    assert.ok(Math.abs(double[1].time - double[0].time - 0.28) < 1e-6);
    demo.impact('shy', 0.5);
    assert.equal(created.at(-1).tones.filter((t) => t.hz < 150).length, 1);
    assert.deepEqual(
      created
        .at(-1)
        .tones.slice(1)
        .map((t) => Math.round(t.hz)),
      [494, 740, 988],
    );
    demo.mute(true);
    demo.impact('excited', 1);
    assert.equal(created.length, 4);
    prod.play('leap');
    const cue = created.at(-1).tones;
    assert.equal(cue.length, 10);
    assert.deepEqual(
      cue.filter((item) => item.hz < 150).map((item) => item.time),
      [0, 0.19],
    );
    assert.deepEqual(
      cue.slice(3, 6).map((item) => Math.round(item.hz)),
      [494, 740, 988],
    );
    assert.equal(cue[3].time, LEAP.launch / 1000);
    assert.equal(cue[5].time, LEAP.crest / 1000);
    assert.equal(cue[6].time, LEAP.splash / 1000);
    prod.mute(true);
    prod.play('leap');
    assert.equal(created.length, 5);
    assert.ok(created.every((a) => a.closed === 1 && a.tones.every((t) => t.released)));
    assert.equal(clock.handles.size, 0);
    assert.deepEqual(clock.invalid, []);
  }
});
test('2-06 缺少 Intl.Segmenter 时仍保留常见组合字形，连续连接符不吞整段文字', async () => {
  const source = (
    await readFile(new URL('../agent/pages/meet/model.js', import.meta.url), 'utf8')
  ).replace(/\bexport /g, '');
  const host = { Intl: undefined };
  vm.runInNewContext(source, host);
  assert.deepEqual(Array.from(host.glyphs('鲸👩‍🚀👩🏾‍🌾e\u0301🇨🇳')), ['鲸', '👩‍🚀', '👩🏾‍🌾', 'e\u0301', '🇨🇳']);
  assert.equal(host.glyphs('海\u200d'.repeat(100)).length, 100);
});

for (const h of [168, 352]) {
  test('2-13 / 2-14 / 2-15 水面实绘与预览共用起点、增量、退潮及鲸跃时序 ' + h, () => {
    const origin = 45000;
    const match = {
      impactStyle: 'shy',
      appliedThreshold: 92,
      score: 96,
      w: 960,
      h: 540,
      mask: Array.from({ length: 108 }, () => [71, 119]),
      boxes: [[0.39, 0.09, 0.21, 0.86]],
    };
    function frame(state, ms) {
      const ctx = canvas(),
        pixels = [],
        poses = [];
      ctx.fillRect = (x, y, w, h) => pixels.push({ x, y, w, h });
      ctx.translate = (x, y) => poses.push([x, y]);
      drawLens(ctx, 480, h, { at: origin, ...state }, origin + ms);
      const labels = ctx.text.map((t) => t.value);
      assert.doesNotMatch(labels.join('|'), /快滑|蓄力|还差|打开互动|百分|%|undefined|null|NaN/);
      return { pixels, poses, labels };
    }
    function rim(f, settings) {
      const width = h === 168 ? 3 : settings ? 4 : 5;
      const rows = f.pixels
        .filter((r) => r.x >= 15 && r.x < 105 && r.w === width && r.h === 2)
        .map((p) => p.y);
      assert.ok(rows.length >= 12);
      rows.sort((a, b) => a - b);
      return rows[Math.floor(rows.length / 2)];
    }
    let previous = 0;
    for (const [cursor, level] of chargeKeys.entries()) {
      const { average, swipes } = chargeRule(level);
      const settings = { phase: 'chargeLevel', value: level, saved: level, cursor };
      const found = { phase: 'found', match: { ...match, chargeLevel: level }, following: true };
      const start = tideFraction(level);
      assert.ok(Math.abs(start - [0.714, 0.826, 0.938][cursor]) < 1e-8);
      assert.ok(start - previous >= 0.08);
      previous = start;
      for (const count of [0, 2, swipes - 1, swipes]) {
        const y = tideFraction(level, count) * h;
        const previewAt = count === 0 ? 0 : 1450 + count * average * 0.86;
        assert.ok(Math.abs(demoTide(level, previewAt).fraction * h - y) < 0.001);
        assert.ok(Math.abs(rim(frame(settings, previewAt), true) - y) < 5);
        const gesture = count
          ? {
              at: origin + 2300,
              started: origin + 2300 - 120 * (count - 1),
              count,
              energy: 0.75,
              direction: 1,
            }
          : null;
        const active = { ...found, gesture };
        assert.ok(Math.abs(chargeState(active, origin + 2390).amount - count / swipes) < 0.001);
        const drawn = frame(active, 2390);
        assert.ok(Math.abs(rim(drawn, false) - y) < 5);
        assert.ok(drawn.labels.includes('96 分'));
        assert.ok(Math.abs(rim(frame(active, 3100), false) - start * h) < 4);
      }
      assert.equal(tideFraction(level, swipes), LEAP_LINE);
      const ebb = 1450 + swipes * average * 0.86 + 745;
      assert.equal(demoTide(level, ebb).fraction, start);
      for (const time of [0, 9900, 10000, 10030, 10500, 12850, 13000]) {
        const displayed = frame(found, time).labels.some((x) => x.includes('心跳'));
        assert.equal(displayed, time > 10000 && time < 13000);
        assert.equal(hintOpacity({ ...found, at: origin }, origin + time) > 0, displayed);
      }
    }
    const { launch, crest, splash, end } = LEAP;
    const poses = [0, 185, launch, crest, splash, 1400, end].map(leapPose);
    assert.ok(poses[1].y > poses[0].y && poses[1].squash < poses[0].squash);
    assert.equal(Math.abs(poses[2].y), 0);
    assert.equal(Math.abs(poses[4].y), 0);
    assert.ok(poses[3].y < -90 && poses[5].y > 0 && poses[6].follow === 1);
    for (const elapsed of [0, 185, launch, crest, splash, 1380, end - 30]) {
      const result = frame({ phase: 'pair' }, elapsed);
      assert.deepEqual(result.labels, []);
      assert.ok(result.poses.length >= 2 && result.pixels.length > 65);
    }
  });
  test('2-21 / 2-23 首封听写、握手和等待转写的实绘不越界、不冒充采音 ' + h, () => {
    for (const attachVoice of [false, true]) {
      for (const ms of [-100, 0, 1900, 9999, 10000, 12599]) {
        const state = {
          phase: 'dictate',
          purpose: 'letter',
          firstLetter: true,
          attachVoice,
          at: 0,
          title: '正在连接',
          inputAt: ms < 0 ? undefined : 100,
          recording: attachVoice && ms >= 0 && ms < 10000 ? 'recording' : null,
          finalizing: ms >= 10000,
        };
        const c = canvas();
        drawLens(c, 480, h, state, ms + 100);
        const words = c.text.map((t) => t.value).join('|');
        assert.equal(c.text.length, 1);
        assert.ok(
          c.text.every((t) => t.left >= 0 && t.right <= 480 && t.top >= 0 && t.bottom <= h),
        );
        assert.equal(words.includes('正在录原声'), attachVoice && ms >= 0 && ms < 10000);
        assert.equal(words.includes('正在转写'), ms >= 10000);
        assert.equal(words.includes('正在连接'), ms < 0);
        assert.doesNotMatch(words, /undefined|null|NaN|\d/);
      }
    }
  });
}

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path/posix';
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { drawLens } from '../agent/pages/meet/hud.js';
import { createLens } from '../agent/pages/meet/lens.js';
import { rehearsal } from '../lens-preview/rehearsal.mjs';
import { buildCandidate } from '../lens-preview/candidate.mjs';
import { build } from '../lens-preview/build.mjs';
import { lensBundle } from '../mac/ink-source.mjs';

const file = (path) => readFile(new URL('../' + path, import.meta.url), 'utf8');

// Stress the layout with a square advance for every glyph, including spaces.
// This is a bounds check, not an optical or native font measurement.
function canvas() {
  const words = [];
  const ctx = new Proxy(
    {
      words,
      clearRect() {
        words.length = 0;
      },
      measureText(value) {
        return { width: [...value].length * parseInt(ctx.font.split(' ')[1]) };
      },
      fillText(value, x, y) {
        const size = parseInt(ctx.font.split(' ')[1]);
        const { width } = ctx.measureText(value);
        const left = x - { left: 0, center: width / 2, right: width }[ctx.textAlign];
        words.push({
          value,
          left,
          right: left + width,
          top: y - size / 2,
          bottom: y + size / 2,
          size,
        });
      },
    },
    { get: (o, k) => (k in o ? o[k] : () => {}) },
  );
  return ctx;
}
function draw(s, at, h) {
  const ctx = canvas();
  drawLens(ctx, 480, h, s, at);
  const all = ctx.words.map((word) => word.value).join(' | ');
  assert.doesNotMatch(all, /NaN|undefined|Infinity|模拟|公开样本|同频演示|测试/);
  const message = s.phase + ' / ' + h + ' / ' + all;
  for (const [i, a] of ctx.words.entries()) {
    assert.ok(
      a.size >= 10 && a.left >= 0 && a.right <= 480 && a.top >= 0 && a.bottom <= h,
      message + ' ' + JSON.stringify(a),
    );
    for (const b of ctx.words.slice(i + 1))
      assert.ok(
        a.right <= b.left || a.left >= b.right || a.top >= b.bottom || a.bottom <= b.top,
        message + ' ' + JSON.stringify([a, b]),
      );
  }
  return all;
}

for (const h of [168, 352]) {
  test(
    '2-05 / R2.0 双尺寸逐层文字在镜片内，数据来源仅内部保留，分值和即时状态独立 ' + h,
    async () => {
      for (const replay of [false, true])
        for (const mode of ['solo', 'personal', 'nearby']) {
          const r = rehearsal(createLens, { replay, mode, margin: 16 });
          const targets = [
            'home',
            'choose',
            'data',
            'settings',
            'gender',
            'preference',
            'heartSettings',
            'profile',
            'frequency',
            'found',
            'complete',
            'result',
            'solo',
            ...(mode === 'personal'
              ? ['feedback', 'record', 'ask']
              : mode === 'nearby'
                ? ['invite', 'letter', 'ask']
                : []),
          ];
          for (const target of targets) {
            await r.jump(target);
            const state = r.app.view;
            const now = r.clock.now;
            const page = state();
            const line = draw(page, now(), h);
            assert.equal(page.replay, replay);
            assert.doesNotMatch(line, /公开样本|模拟|同频演示/);
            if (replay && ['ready', 'data'].includes(page.phase)) {
              assert.equal(page.sample, null);
              assert.equal(page.history.band.label, '51.2–52.6 Hz');
              assert.doesNotMatch(line, /个人历史|实时 \d|采样 \d|74 bpm|\d+ 步/);
              if (page.phase === 'data') {
                assert.match(line, /心率.*—.*步数.*—.*睡眠.*7.2.*小时.*静息.*65.*次\/分/);
              } else assert.match(line, /Hz.*暂无心率/);
            }
            if (page.phase === 'interact') {
              assert.equal(page.score, replay ? 91 : 100);
              assert.match(line, /同 频 了.*写一封信.*邀请语聊.*问问鲸遇/);
              assert.doesNotMatch(line, /个人心动|跟随|单拍/);
            }
            if (page.phase === 'found') {
              assert.equal(page.match.score, replay ? 91 : 100);
              assert.equal(page.rows, undefined);
              assert.doesNotMatch(
                line,
                /发送文字|实时聊天|附近配对|蓄力|轻点开麦|问问鲸遇|记录此刻/,
              );
              if (page.following) {
                const stale = draw(page, page.frameAt + 1200, h);
                assert.match(stale, /画面已过期/);
                assert.doesNotMatch(stale, /分|跟随中|Hi|记录此刻/);
              } else assert.equal(page.match.boxes, undefined);
            }
            if (page.phase === 'personal') {
              assert.match(line, /分.*问问鲸遇.*(记录此刻|查看记录)/);
              assert.doesNotMatch(line, /标注|反馈|语聊|写一封信/);
            }
            if (page.phase === 'assistant') {
              if (page.route === 'personal') assert.match(line, /模型未确认.*默认不传图/);
              else assert.doesNotMatch(line, /快照|发图|传图|Gemini Live/);
              const call = r.calls.at(-1);
              call.events.audioStatus('incoming');
              call.events.caption({ role: 'receipt', text: '本机已收到请求。' });
              const receipt = draw(state(), now(), h);
              assert.match(receipt, /本机回执/);
              assert.doesNotMatch(receipt, /已收到原声/);
              call.events.caption({ role: 'assistant', text: '我'.repeat(60) });
              assert.equal(state().caption.length, 36);
              const merged = draw(state(), now(), h);
              assert.match(merged, /已收到原声/);
              assert.match(merged, /本机回执 · 本机已收到请求/);
              await r.clock.advance(3000);
              assert.doesNotMatch(draw(state(), now(), h), /本机回执/);
              call.events.audioStatus('silent');
              call.events.noCaptions();
              assert.match(draw({ ...state(), saved: true }, now(), h), /未检测到原声/);
            }
            for (let index = 0; index < (page.rows?.length || 0); index++) {
              const view = state();
              const row = view.rows[view.cursor];
              assert.ok(draw(view, now(), h).includes(row.label), row.label);
              await r.press('ArrowDown');
            }
            if (target === 'heartSettings') {
              await r.select(0);
              assert.equal(state().replay, replay);
              assert.doesNotMatch(draw(state(), now(), h), /公开样本/);
            }
          }
          r.app.hide();
          assert.equal(r.clock.pending(), 0);
        }
    },
  );
}

test('2-05 真机镜片包只包含发起端，模块路径大小写可解析，普通模拟权限不扩大', async () => {
  const files = await lensBundle('https://offline.invalid', { device: true });
  assert.equal(files['configuration.js'], undefined);
  const app = JSON.parse(files['app.json']);
  assert.deepEqual(app.pages, ['pages/meet/index']);
  assert.deepEqual(app.permissions.toSorted(), [
    'CAMERA',
    'GEOLOCATION',
    'INTERNET',
    'RECORD_AUDIO',
  ]);
  assert.ok(!Object.keys(files).some((name) => name.startsWith('pages/inbox/')));
  assert.match(files['AGENTS.md'], /公开样本/);
  assert.match(files['AGENTS.md'], /AI 小屿/);
  assert.match(files['AGENTS.md'], /看看这张快照/);
  const legacy = await lensBundle('https://offline.invalid');
  assert.ok(!JSON.parse(legacy['app.json']).permissions.includes('GEOLOCATION'));
  assert.match(legacy['configuration.js'], /synthetic:true/);
  files['configuration.js'] = 'export default {role:"sender",synthetic:false};';
  const visited = new Set();
  function resolve(name) {
    if (visited.has(name)) return;
    assert.ok(Object.hasOwn(files, name), name);
    visited.add(name);
    for (const [, path] of files[name].matchAll(
      /(?:import|export)\s+(?:[^;]+?\s+from\s+)?['"]([^'"]+)['"]/g,
    )) {
      if (path === 'wx') continue;
      assert.ok(path.startsWith('.'), path);
      resolve(join(dirname(name), path));
    }
  }
  resolve('app.js');
  resolve('pages/meet/index.ink');
  for (const name of [
    'hud',
    'menus',
    'realhud',
    'visibility',
    'location',
    'speech',
    'api',
    'lens',
    'model',
    'encounter',
    'capture',
  ])
    assert.ok(visited.has('pages/meet/' + name + '.js'), name);
});

test('2-05 离线候选和旧版入口都能由当前绘制模块原样重建', async () => {
  for (const [name, compile] of [
    ['candidate', buildCandidate],
    ['index', build],
  ]) {
    const html = await file('lens-preview/' + name + '.html');
    assert.equal(html === (await compile()), true, name + ' needs rebuilding');
    assert.doesNotMatch(
      html,
      /\bfetch\(|getUserMedia|createCameraContext|Authorization:|<script[^>]*\bsrc=/i,
    );
    if (name === 'candidate') {
      assert.match(html, /connect-src 'none'/);
      assert.doesNotMatch(
        html,
        /https?:\/\/|localStorage|sessionStorage|indexedDB|\.geolocation\b|XMLHttpRequest|WebSocket|MediaRecorder/,
      );
      assert.equal(html.match(/<script>/g).length, 1);
    }
  }
});

// Run the generated script, not an alternate preview implementation. The
// document and paint calls are in memory. No browser process or listener.
async function controls() {
  const html = await file('lens-preview/candidate.html');
  class Element {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.dataset = {};
      this.attributes = {};
      this.value = '';
      this.textContent = '';
    }
    append(...items) {
      this.children.push(...items);
    }
    replaceChildren(...items) {
      this.children = items;
    }
    setAttribute(key, value) {
      this.attributes[key] = value;
    }
    querySelectorAll(tag) {
      return this.children.filter((el) => el.tagName === tag.toUpperCase());
    }
    getContext() {
      return (this.ctx ??= canvas());
    }
    getBoundingClientRect() {
      return { left: 12, top: 23, width: this.width / 2, height: this.height / 2 };
    }
  }
  const elements = Object.fromEntries(
    [...html.matchAll(/<(\w+)[^>]*\bid="(\w+)"/g)].map(([, tag, id]) => [id, new Element(tag)]),
  );
  const $ = (id) => elements[id];
  for (const [, key] of html.matchAll(/<button data-key="(\w+)"/g)) {
    const b = new Element('button');
    b.dataset.key = key;
    $('keys').append(b);
  }
  $('lens').width = 480;
  $('lens').height = 352;
  $('margin').value = '4';
  $('source').value = 'personal';
  const events = {};
  function addEventListener(event, fn) {
    events[event] = fn;
  }
  const env = vm.createContext({
    AbortController,
    document: { getElementById: $, addEventListener, createElement: (tag) => new Element(tag) },
    window: { addEventListener },
    requestAnimationFrame: (fn) => {
      events.tick = fn;
    },
  });
  new vm.Script(html.match(/<script>([\s\S]+?)<\/script>/)[1]).runInContext(env);
  const flush = async () => {
    for (let i = 0; i < 100; i++) await Promise.resolve();
  };
  await flush();
  const app = () => vm.runInContext('scene.app.view()', env);
  const text = () =>
    $('lens')
      .ctx.words.map((w) => w.value)
      .join(' ');
  async function click(parent, label) {
    const btn = $(parent).children.find(
      (item) =>
        item.textContent === label ||
        item.children[0]?.textContent === label ||
        item.dataset.key === label,
    );
    assert.ok(btn, parent + ' / ' + label);
    await btn.onclick();
    await flush();
  }
  async function hit(word) {
    const w = $('lens').ctx.words.find((w) => w.value === word);
    assert.ok(w, word + ' / ' + text());
    await $('lens').onclick({
      clientX: 12 + (w.left + w.right) / 4,
      clientY: 23 + (w.top + w.bottom) / 4,
    });
    await flush();
  }
  return { $, events, app, text, click, hit, flush };
}

test('2-05 / R3.22 单文件逐层按钮、缩放命中区、样本切换、改名、回执、首帧固定和语聊均可操作', async () => {
  const { $, app, text, events, click, hit, flush } = await controls();
  assert.equal(app().phase, 'ready');
  assert.equal(typeof events.tick, 'function');
  await click('keys', 'Enter');
  assert.equal(app().phase, 'search');
  await click('keys', 'Backspace');
  assert.equal(app().phase, 'ready');
  await click('keys', 'ArrowUp');
  await click('keys', 'ArrowUp');
  assert.equal(app().phase, 'choose');
  $('word').value = '说句话';
  $('word').onchange();
  assert.match(text(), /说句话/);
  $('restore').onclick();
  assert.match(text(), /问问鲸遇/);
  await hit('问问鲸遇');
  assert.equal(app().phase, 'assistant');
  assert.equal(app().route, undefined);
  await click('actions', '结束问答');
  assert.equal(app().phase, 'ready');
  $('source').value = 'public-replay';
  await $('source').onchange();
  assert.equal(app().replay, true);
  assert.doesNotMatch(text(), /公开样本|实时 \d/);
  assert.match(text(), /暂无心率/);
  $('source').value = 'wearable';
  await $('source').onchange();
  assert.equal(app().wearable, true);
  assert.match(text(), /次\/分/);
  for (const h of [352, 168]) {
    await click('sizes', '480 × ' + h);
    assert.equal($('lens').height, h);
    await click('modes', '个人心动');
    assert.equal(app().phase, 'found');
    assert.equal(app().match.route, 'personal');
    assert.doesNotMatch(text(), /公开样本|轻点开麦/);
    $('margin').value = '9';
    $('margin').oninput();
    await $('margin').onchange();
    assert.equal(app().match.score - app().match.appliedThreshold, 9);
    assert.equal(app().rows, undefined);
    await click('keys', 'Enter');
    assert.equal(app().phase, 'found');
    await click('layers', '心动提示');
    assert.match(text(), /问问鲸遇.*记录此刻/);
    assert.doesNotMatch(text(), /Hi|想记住这一刻/);
    await hit('问问鲸遇');
    assert.equal(app().route, 'personal');
    await click('extra', '演示本人说「记下这次相遇」');
    assert.match(text(), /本机回执/);
    assert.equal(app().saved, true);
    await click('keys', 'Enter');
    assert.equal(app().phase, 'personal');
    await click('layers', '心动提示');
    await hit('记录此刻');
    assert.equal(app().saved, true);
    assert.doesNotMatch(text(), /心动反馈/);
    await hit('查看记录');
    assert.equal(app().phase, 'recordDetail');
    await click('keys', 'Enter');
    await hit('这次是误触');
    assert.equal(app().feedback, 'dislike');
    await click('layers', '滑动涨潮');
    assert.equal(app().phase, 'found');
    assert.equal(app().following, false);
    assert.equal(app().match.follow, false);
    assert.ok(app().match.stillUntil > app().at);
    assert.ok(!$('extra').children.some((item) => item.textContent === '演示失跟'));
    assert.match($('summary').textContent, /位置已固定/);
    await click('layers', '设置');
    await click('keys', 'ArrowUp');
    assert.equal(app().cursor, 3);
    assert.equal(app().rows[2].id, 'voiceModel');
    await hit('网络自检');
    assert.equal(app().phase, 'probeResult');
    await click('modes', '附近配对');
    assert.equal(app().phase, 'found');
    await click('layers', '配对成功');
    assert.match(text(), /同 频 了/);
    assert.doesNotMatch(text(), /公开样本|模拟/);
    await click('extra', '关闭接收');
    assert.doesNotMatch(text(), /写一封信|邀请语聊/);
    assert.equal(app().rows.length, 1);
    await click('extra', '开启接收');
    await hit('邀请语聊');
    await click('extra', '演示对方同意');
    assert.equal(app().phase, 'approved');
    await click('keys', 'Enter');
    assert.equal(app().phase, 'room');
    assert.match(text(), /语聊未接通.*麦克风已关/);
    await click('keys', 'Backspace');
    assert.equal(app().phase, 'ending');
    await click('layers', '配对成功');
    await click('extra', '对方离线');
    assert.equal(app().phase, 'options');
    await click('layers', '写信');
    assert.equal(app().phase, 'compose');
    await click('layers', '我的频率');
    assert.match(text(), /近 7 日.*上界 52\.6.*下界 51\.2.*≈ 51\.6 Hz/);
    const top = (word) => $('lens').ctx.words.find((w) => w.value === word).top;
    assert.ok(top('52.6') < top('≈ 51.6 Hz') && top('≈ 51.6 Hz') < top('51.2'));
    await click('actions', '← 拉长时间');
    assert.equal(app().daysShown, 14);
    const c = $('lens');
    c.onpointerdown({ clientX: 120, clientY: 60, pointerId: 1, button: 0 });
    await c.onpointerup({ clientX: 79, clientY: 60, pointerId: 1 });
    assert.equal(app().daysShown, 22);
    await c.onclick({ clientX: 79, clientY: 60 });
    assert.equal(app().phase, 'frequency');
    await click('actions', '缩短时间 →');
    assert.equal(app().daysShown, 14);
  }
  $('source').value = 'personal';
  await $('source').onchange();
  assert.doesNotMatch(text(), /公开样本/);
  await click('modes', '个人心动');
  await click('layers', '滑动涨潮');
  assert.equal(app().following, true);
  await click('extra', '演示失跟');
  assert.equal(app().phase, 'options');
  await click('layers', '首页');
  events.keydown({ code: 'ArrowUp', target: { tagName: 'BODY' }, preventDefault() {} });
  await flush();
  assert.equal(app().phase, 'data');
  events.pagehide();
  assert.equal(app().phase, 'hidden');
});

test('2-01 至 2-04 / R2.0 Ink 真实页面生命周期和 HTTP 请求在假端口联通，页面数据不含敏感内容', () =>
  checkEntry([
    ['personal', true, 168],
    ['nearby', true, 352],
    ['personal', false, 352],
    ['nearby', false, 168],
  ]));

test('R2.4 / R2.5 两尺寸 Ink 入口先切换语音模型再同频演示，失焦撤销且不自动恢复问询', () =>
  checkEntry([
    ['demo', true, 168],
    ['demo', true, 352],
  ]));

test('R2.6 Ink 两尺寸首次、失焦和恢复不跳引导，确认后同步，页面数据没有昵称', () =>
  checkEntry([
    ['personal', false, 168, true],
    ['demo', true, 352, true],
  ]));

async function checkEntry(cases) {
  const setup = (await file('agent/pages/meet/index.ink'))
    .match(/<script setup>([\s\S]+?)<\/script>/)[1]
    .replace(/^\s*import .*?;$/gm, '')
    .replace('export default', 'globalThis.page =');
  const { createLensApi } = await import('../agent/pages/meet/api.js');
  for (const [mode, replay, h, firstVisit = false] of cases) {
    const demo = mode === 'demo';
    let selected = 'gemini-live';
    const r = rehearsal(createLens, { mode, replay, firstVisit });
    const { clock, api } = r;
    let accountReads = 0;
    const config = {
      role: 'sender',
      synthetic: false,
      url: 'https://offline.invalid/',
      authorization: 'Bearer fixture',
      get openFollow() {
        throw Error('synthetic camera accessed');
      },
      get voice() {
        throw Error('synthetic voice accessed');
      },
    };
    const requests = [],
      frames = [],
      states = [];
    async function fetcher(url, options) {
      const { headers, method, body } = options;
      const path = url.slice(config.url.length - 1);
      requests.push({ path, method, headers, body });
      const data = typeof body === 'string' ? JSON.parse(body) : body;
      let result;
      switch (path) {
        case '/voice/model':
          if (method === 'POST') selected = data.selected;
          result = { selected, available: ['gemini-live', 'minimax'] };
          break;
        case '/api/whale':
          result = method === 'POST' ? await api.save(data) : await api.profile();
          if (firstVisit) result.nameSource = 'generated';
          break;
        case '/api/whale/account':
          assert.equal(method, 'POST');
          assert.deepEqual(data, { userName: '合成昵称' });
          result = await api.profile();
          result.nameSource = 'rokid';
          result.settings.userId = '回执鲸名';
          break;
        case '/api/nearby/position':
          result = await api.position(data);
          break;
        case '/api/nearby/match':
          result = data?.demoPeer === 'ai' ? await api.demoNearby() : await api.nearby();
          break;
        case '/api/ready':
          result = {
            stage: '52hz',
            source: replay ? 'public-replay' : 'personal',
            ready: true,
            vision: true,
            voice: true,
          };
          break;
        case '/api/match':
          result = await api.match(data, options.signal, headers['X-Jingyu-Follow'] === '1');
          break;
        case '/api/track':
          result = await api.track(
            data,
            headers['X-Jingyu-Match'],
            Number(headers['X-Jingyu-Seq']),
          );
          break;
        case '/api/track/end':
          result = await api.stopFollow(data.matchId, data.keep);
          break;
        case '/api/moment':
          result = data ? await api.command(data.matchId, data.action) : await api.moment();
          break;
        default:
          throw Error('unexpected request');
      }
      return { ok: true, json: async () => result };
    }
    const ctx = canvas();
    let created = 0;
    const focusListeners = new Map();
    const env = {
      config,
      window: {
        innerWidth: 480,
        innerHeight: h,
        close: assert.fail,
        addEventListener: (type, fn) => focusListeners.set(type, fn),
        removeEventListener: (type, fn) => {
          if (focusListeners.get(type) === fn) focusListeners.delete(type);
        },
      },
      wx: { createCanvasContext: () => ctx },
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
      createVoicePorts(c) {
        created++;
        assert.equal(c, config);
        return r.voice;
      },
      createSound: () => ({}),
      createLensApi: (c) => ({
        ...createLensApi(c, fetcher),
        locate: api.locate,
        accountName: async () => {
          accountReads++;
          return '合成昵称';
        },
      }),
      createLens: (ports) => createLens({ ...ports, clock }),
      drawLens: (...args) => drawLens(...args, clock.now()),
      captureStill: assert.fail,
      openFollow() {
        const handle = api.openFollow();
        return {
          ...handle,
          async next() {
            const bytes = new Uint8Array(24).fill(7);
            frames.push(bytes);
            return bytes.buffer;
          },
        };
      },
    };
    vm.runInNewContext(setup, env);
    const p = env.page;
    p.setData = (delta) => {
      Object.assign(p.data, delta);
      states.push({ ...p.data });
    };
    p.onLoad({ role: 'peer', synthetic: true });
    assert.equal(focusListeners.size, 2);
    p.onHide();
    p.onReady();
    assert.equal(requests.length, 0);
    assert.equal(created, 1);
    p.onShow();
    await clock.advance(0);
    if (firstVisit) {
      assert.equal(p.data.phase, 'intro');
      focusListeners.get('blur')();
      assert.equal(p.lens.view().phase, 'hidden');
      focusListeners.get('focus')();
      await clock.advance(0);
      assert.equal(p.data.phase, 'preference');
      p.onHide();
      p.onShow();
      await clock.advance(0);
      assert.equal(p.data.phase, 'preference');
      assert.equal(accountReads, 0);
      assert.deepEqual(
        requests.map((v) => v.path),
        Array(3).fill('/api/whale'),
      );
      assert.ok(states.every((v) => ['boot', 'intro', 'preference'].includes(v.phase)));
      p.onKeyUp({ code: 'ArrowDown', preventDefault() {} });
      p.onKeyUp({ code: 'Enter', preventDefault() {} });
      p.activate();
      await clock.advance(0);
      assert.equal(p.data.phase, 'welcome');
      assert.equal(accountReads, 0);
      await clock.advance(2000);
      await clock.advance(0);
      assert.equal(p.data.phase, 'ready');
      assert.equal(accountReads, 1);
      assert.deepEqual(
        requests.slice(3).map((v) => [v.method, v.path, v.body]),
        [
          ['POST', '/api/whale', '{"preference":"feminine"}'],
          ['GET', '/voice/model', undefined],
          ['POST', '/api/whale/account', '{"userName":"合成昵称"}'],
        ],
      );
      p.onKeyUp({ code: 'ArrowDown', preventDefault() {} });
      assert.equal(p.lens.view().settings.userId, '回执鲸名');
      assert.equal(p.lens.view().settings.gender, 'masculine');
      assert.doesNotMatch(JSON.stringify(states), /合成昵称|回执鲸名|Bearer/);
      assert.deepEqual(r.trace, []);
      p.onUnload();
      assert.equal(clock.pending(), 0);
      assert.equal(focusListeners.size, 0);
      continue;
    }
    assert.equal(p.data.phase, 'ready');
    assert.equal(p.data.height, h);
    assert.equal(p.lens.view().replay, replay);
    assert.deepEqual(
      requests.map((v) => v.path),
      ['/api/whale', '/voice/model'],
    );
    const press = async (code) => {
      await clock.advance(230);
      p.onKeyUp({ code, preventDefault() {} });
      if (code === 'Enter') p.activate();
      // A search crosses multiple async JSON/fetch boundaries before painting.
      for (let i = 0; i < 3; i++) await clock.advance(0);
    };
    if (demo) {
      await press('ArrowDown');
      await press('ArrowUp');
      await press('ArrowUp');
      assert.equal(p.lens.view().rows[2].detail, 'Gemini Live');
      await press('Enter');
      assert.equal(p.data.phase, 'voiceModel');
      await press('ArrowDown');
      await press('Enter');
      assert.equal(p.lens.view().rows[2].detail, 'MiniMax');
      assert.equal(p.lens.view().tip, '下次对话生效');
      assert.equal(requests.at(-1).body, '{"selected":"minimax"}');
      await press('Backspace');
    }
    if (demo) {
      await press('ArrowUp');
      await press('ArrowUp');
      assert.equal(p.data.phase, 'choose');
      await press('ArrowUp');
    }
    assert.equal(r.calls.length, 0);
    await press('Enter');
    const nearby = mode === 'nearby' || demo;
    if (!nearby) {
      assert.equal(p.data.phase, 'search');
      await clock.advance(400);
    }
    assert.equal(p.data.phase, 'found');
    const routeRequests = requests.filter((v) => v.path !== '/voice/model');
    if (demo) {
      assert.deepEqual(
        routeRequests.map((x) => x.path),
        ['/api/whale', '/api/nearby/match'],
      );
      assert.equal(routeRequests[1].body, '{"demoPeer":"ai"}');
      assert.deepEqual(r.trace, ['demo']);
      assert.equal(frames.length, 0);
    } else {
      assert.deepEqual(
        routeRequests.slice(1, 3).map((x) => x.path),
        ['/api/nearby/position', '/api/nearby/match'],
      );
      assert.deepEqual(JSON.parse(routeRequests[2].body), {});
      assert.deepEqual(Object.keys(JSON.parse(routeRequests[1].body).position).toSorted(), [
        'accuracy',
        'latitude',
        'longitude',
        'timestamp',
      ]);
    }
    assert.equal(r.calls.length, 0);
    const id = r.current().matchId;
    if (!nearby) {
      assert.equal(routeRequests[3].path, '/api/ready');
      assert.equal(routeRequests[4].headers['X-Jingyu-Follow'], '1');
      await clock.advance(230);
      assert.ok(
        requests.some((v) => v.path === '/api/track' && v.headers['X-Jingyu-Match'] === id),
      );
    }
    await press('Enter');
    assert.equal(p.data.phase, 'found');
    assert.equal(r.calls.length, 0);
    for (let i = 0; i < 6; i++) await press(i % 2 ? 'ArrowDown' : 'ArrowUp');
    assert.equal(p.data.phase, 'pair');
    assert.equal(p.lens.view().match, undefined);
    await clock.advance(2250);
    assert.equal(p.data.phase, nearby ? 'interact' : 'personal');
    if (nearby) await press('ArrowUp');
    await press('Enter');
    assert.equal(p.data.phase, 'assistant');
    assert.equal(p.lens.view().voiceModel, selected);
    assert.deepEqual(r.calls[0].options, { moment: id });
    assert.equal(frames.length > 0, !nearby);
    assert.ok(frames.every((array) => array.every((v) => v === 0)));
    const opened = r.calls[0];
    opened.events.caption({ role: 'assistant', text: '看看这张快照' });
    await clock.advance(1000);
    assert.ok(
      requests.some((v) => v.method === 'GET' && v.path === '/api/moment' && v.body === undefined),
    );
    assert.ok(!requests.some((v) => v.method === 'POST' && v.path === '/api/moment'));
    focusListeners.get('blur')();
    assert.equal(p.lens.view().phase, 'hidden');
    p.onHide();
    focusListeners.get('focus')();
    await clock.advance(0);
    assert.equal(p.lens.view().phase, 'hidden');
    assert.equal(opened.stopped, true);
    assert.equal(ctx.words.length, 0);
    assert.equal(clock.pending(), 0);
    assert.equal(
      requests.filter((v) => v.path === '/api/nearby/position' && v.body === '{"position":null}')
        .length,
      demo ? 0 : 1,
    );
    assert.deepEqual(JSON.parse(requests.at(-1).body), { matchId: id, action: 'discard' });
    assert.ok(
      requests.every(
        (v) =>
          v.headers.Authorization === config.authorization && !('X-Jingyu-Moment' in v.headers),
      ),
    );
    assert.ok(
      requests.every(
        (v) => !v.path.includes('?') && !v.path.includes(id) && !String(v.body).includes('快照'),
      ),
    );
    assert.ok(
      states.every((view) =>
        Object.keys(view).every((k) => ['width', 'height', 'phase', 'title', 'cursor'].includes(k)),
      ),
    );
    assert.doesNotMatch(JSON.stringify(states), /看看这张快照|latitude|review-|Bearer/);
    assert.equal(JSON.stringify(states).includes('小屿'), demo);
    p.onShow();
    await clock.advance(0);
    assert.equal(p.data.phase, 'ready');
    if (!nearby) {
      await press('Enter');
      assert.equal(p.data.phase, 'search');
      const captures = frames.length;
      focusListeners.get('blur')();
      assert.equal(p.lens.view().phase, 'hidden');
      assert.equal(ctx.words.length, 0);
      assert.equal(clock.pending(), 0);
      await clock.advance(8000);
      assert.equal(frames.length, captures);
      focusListeners.get('focus')();
      await clock.advance(0);
      assert.equal(p.data.phase, 'ready');
      assert.equal(r.calls.length, 1);
    }
    await press('ArrowUp');
    await press('ArrowUp');
    await press('Enter');
    assert.deepEqual(r.calls[1].options, { moment: 'none' });
    p.onUnload();
    assert.equal(focusListeners.size, 0);
    assert.equal(p.lens, null);
    assert.equal(r.calls[1].stopped, true);
    assert.equal(clock.pending(), 0);
    const count = states.length;
    opened.events.caption({ role: 'receipt', text: 'late' });
    await clock.advance(10000);
    assert.equal(states.length, count);
  }
}

for (const h of [168, 352]) {
  test('R2.6 两档首选、改偏好与模型都能直达，缩放点击、退出和重试不越过引导 ' + h, async () => {
    const { $, app, text, events, click, hit } = await controls();
    await click('sizes', '480 × ' + h);
    for (const source of ['personal', 'public-replay']) {
      $('source').value = source;
      await $('source').onchange();
      await click('layers', '初次引导');
      assert.equal(app().phase, 'intro');
      await click('keys', 'Enter');
      assert.equal(app().first, true);
      assert.match(text(), /你期待遇见谁.*男生.*不限.*女生.*双击退出/);
      await $('lens').onclick({ clientX: 12, clientY: 23 });
      assert.equal(app().phase, 'preference');
      await click('keys', 'ArrowDown');
      assert.equal(app().cursor, 2);
      await click('keys', 'ArrowUp');
      assert.equal(app().cursor, 1);
      assert.equal(app().first, true);
      await click('actions', '双击退出');
      assert.equal(app().phase, 'hidden');
      await click('actions', '重新打开');
      for (const target of ['首页', '问问鲸遇', '语音模型', '改偏好']) {
        await click('layers', target);
        assert.equal(app().phase, 'preference');
        assert.equal(app().first, true);
      }
      $('issue').value = 'firstSave';
      await $('issue').onchange();
      await hit('女生');
      assert.equal(app().phase, 'saveError');
      assert.match(text(), /轻点重试/);
      await click('keys', 'Enter');
      assert.equal(app().phase, 'welcome');
      assert.match(text(), /心动偏好已保存.*想遇见女生.*可在设置中修改/);
      await click('keys', 'Enter');
      assert.equal(app().phase, 'ready');
      await click('layers', '设置');
      assert.equal(app().settings.preference, 'feminine');
      assert.equal(app().settings.gender, 'masculine');
      await click('layers', '改偏好');
      assert.equal(app().first, false);
      assert.match(text(), /心动偏好/);
      assert.equal(app().cursor, 2);
      await hit('男生');
      assert.equal(app().settings.gender, 'feminine');
      await click('layers', '我的性别');
      await click('keys', 'ArrowUp');
      await hit('暂不填写');
      await click('layers', '改偏好');
      await click('actions', '女生');
      assert.equal(app().settings.gender, null);
      await click('layers', '语音模型');
      assert.match(text(), /语音模型.*Gemini Live.*按指令看快照.*MiniMax.*仅语音/);
      await hit('MiniMax');
      assert.match(text(), /下次对话生效/);
      assert.doesNotMatch(text(), /下次问询生效/);
    }
    events.pagehide();
  });

  test('R2.6 两档首选、单次确认、失败与 12 码点昵称不越界 ' + h, async () => {
    for (const replay of [false, true]) {
      const r = rehearsal(createLens, { replay, firstVisit: true, issue: 'firstSave' });
      const words = () => draw(r.app.view(), r.clock.now(), h);
      await r.jump('first');
      assert.match(words(), /鲸 遇/);
      await r.press('Enter');
      assert.match(words(), /你期待遇见谁/);
      await r.select(1);
      assert.match(words(), /不限.*轻点重试/);
      await r.press('Enter');
      assert.match(words(), /心动偏好已保存.*性别不限.*可在设置中修改/);
      await r.clock.advance(2000);
      assert.equal(r.app.view().phase, 'ready');
      await r.api.save({ userId: '甲'.repeat(12) });
      await r.jump('settings');
      assert.match(words(), /甲{12}/);
      await r.select(0);
      assert.match(words(), /甲{12}/);
      r.app.hide();
      assert.equal(r.clock.pending(), 0);
    }
  });

  test('R2.5 设置、单项和当前勾选在镜片内，个人问询只提示所选模型的能力 ' + h, async (t) => {
    for (const replay of [false, true]) {
      const r = rehearsal(createLens, {
        mode: 'personal',
        replay,
        modelState: { selected: 'gemini-live' },
      });
      t.after(() => r.app.hide());
      const words = () => draw(r.app.view(), r.clock.now(), h);
      await r.jump('settings');
      await r.press('ArrowUp');
      await r.press('ArrowUp');
      assert.match(words(), /语音模型.*Gemini Live/);
      await r.press('Enter');
      const menu = words();
      assert.match(menu, /语音模型/);
      assert.match(menu, /当前 Gemini Live/);
      assert.match(menu, /Gemini Live.*按指令看快照.*MiniMax.*声网 RTC · 仅语音/);
      await r.select(1);
      assert.match(words(), /下次对话生效/);
      await r.jump('ask');
      assert.match(words(), /MiniMax.*仅语音/);
      assert.doesNotMatch(words(), /快照|传图|Gemini|Live/);
      await r.jump('voiceModel');
      assert.match(words(), /当前 MiniMax/);
      await r.select(0);
      await r.jump('ask');
      assert.match(words(), /默认不传图.*看看这张快照.*Gemini Live/);
      r.setIssue('miniOnly');
      await r.jump('voiceModel');
      assert.match(words(), /尚未选择/);
      assert.match(words(), /MiniMax/);
      assert.doesNotMatch(words(), /Gemini|快照/);
      r.setIssue('modelDown');
      await r.jump('ask');
      assert.match(words(), /模型未确认/);
      assert.doesNotMatch(words(), /看看这张快照|Gemini|MiniMax/);
    }
  });

  test('R2.5 候选可点选切换模型、分档预览、失败重读和返回 ' + h, async () => {
    const { $, app, text, events, click, hit } = await controls();
    await click('sizes', '480 × ' + h);
    await click('modes', '个人心动');
    await click('layers', '设置');
    await click('keys', 'ArrowUp');
    await hit('语音模型');
    assert.equal(app().phase, 'voiceModel');
    assert.equal($('edit').hidden, true);
    assert.match(text(), /当前 Gemini Live/);
    await hit('MiniMax');
    assert.match(text(), /下次对话生效/);
    await click('layers', '问问鲸遇');
    assert.match(text(), /MiniMax.*仅语音/);
    assert.doesNotMatch(text(), /Gemini|快照|传图/);
    $('source').value = 'public-replay';
    await $('source').onchange();
    await click('layers', '语音模型');
    assert.match(text(), /当前 Gemini Live/);
    await click('keys', 'Backspace');
    assert.equal(app().phase, 'settings');
    for (const problem of ['modelDown', 'noModels', 'miniOnly', 'modelSave']) {
      $('issue').value = problem;
      await $('issue').onchange();
      if (problem === 'miniOnly') {
        assert.equal(app().rows.length, 1);
        assert.doesNotMatch(text(), /Gemini/);
        await hit('MiniMax');
        assert.match(text(), /下次对话生效/);
      } else if (problem === 'modelSave') {
        await hit('Gemini Live');
        assert.match(text(), /保存未确认/);
        await click('keys', 'Enter');
        assert.match(text(), /当前 MiniMax/);
      } else {
        assert.equal(app().phase, 'modelError');
        assert.match(text(), /重新读取/);
        assert.doesNotMatch(text(), /生效|已保存/);
      }
    }
    events.pagehide();
  });

  test('R2.4 全流程保留 AI 小屿身份及内部分值，隐藏来源，文案不相叠 ' + h, async (t) => {
    const r = rehearsal(createLens, { mode: 'demo', replay: true, margin: 25 });
    t.after(() => r.app.hide());
    const words = () => draw(r.app.view(), r.clock.now(), h);
    await r.jump('choose');
    assert.match(words(), /问问鲸遇.*寻找同频.*遇见小屿.*AI 小屿/);
    await r.press('ArrowUp');
    assert.match(words(), /AI 小屿/);
    await r.press('Enter');
    assert.equal(r.app.view().phase, 'found');
    await r.complete();
    assert.equal(r.app.view().score, 100);
    assert.match(words(), /AI 小屿.*同频了.*写一封信.*邀请语聊.*问问鲸遇/);
    assert.doesNotMatch(words(), /附近配对成功|取景|定位|跟随|相机/);
    await r.select(0);
    assert.match(words(), /写给 AI 小屿/);
    for (const phase of ['questions', 'review', 'tone', 'attachment', 'confirmLetter', 'unread']) {
      await r.press('Enter');
      assert.equal(r.app.view().phase, phase);
      assert.match(words(), /AI 小屿/);
    }
    await r.clock.advance(2700);
    assert.match(words(), /AI 小屿回信.*公园/);
    await r.press('ArrowDown');
    assert.match(words(), /AI 小屿.*我的消息/);
    await r.jump('invite');
    assert.match(words(), /AI 小屿.*语聊邀请.*未开麦/);
    await r.clock.advance(2700);
    assert.match(words(), /AI 小屿已同意.*轻点加入并开麦/);
    await r.press('Enter');
    assert.match(words(), /AI 小屿.*语音通道已连接.*双击挂断/);
    await r.jump('ask');
    await r.clock.advance(1500);
    assert.match(words(), /鲸遇.*与 AI 小屿同频/);
    assert.doesNotMatch(words(), /快照|传图|附近配对成功/);
    r.userReceipt();
    await r.clock.advance(1500);
    await r.press('Enter');
    assert.match(words(), /AI 小屿.*同频/);
    assert.equal(r.app.view().score, 100);
    assert.equal(r.app.view().saved, true);
    await r.press('Backspace');
    assert.doesNotMatch(words(), /AI 小屿/);
  });

  test('R2.4 离线候选可缩放点选小屿、重走回信和加入、关闭接收、到期与退回普通档 ' + h, async () => {
    const { $, app, text, events, click, hit } = await controls();
    await click('sizes', '480 × ' + h);
    await click('modes', 'AI 小屿');
    assert.equal($('source').value, 'public-replay');
    assert.equal(app().phase, 'choose');
    assert.equal(app().cursor, 0);
    assert.match(text(), /遇见小屿.*AI 小屿/);
    await hit('遇见小屿');
    assert.equal(app().phase, 'found');
    await click('layers', '与小屿同频');
    assert.equal(app().phase, 'interact');
    assert.match(text(), /AI 小屿.*同频/);
    assert.doesNotMatch(text(), /公开样本|模拟/);
    assert.doesNotMatch(
      $('extra')
        .children.map((x) => x.textContent)
        .join(' '),
      /位置/,
    );
    await hit('邀请语聊');
    assert.match(text(), /未开麦/);
    await click('extra', '查看小屿回应');
    assert.equal(app().phase, 'approved');
    await click('keys', 'Enter');
    assert.equal(app().phase, 'room');
    await click('keys', 'Backspace');
    assert.equal(app().phase, 'ending');
    assert.equal(text(), '');
    await click('layers', '回信示例');
    assert.equal(app().phase, 'text');
    assert.match(text(), /AI 小屿回信.*公园/);
    await click('layers', '与小屿同频');
    await click('extra', '小屿关闭接收');
    assert.equal(app().phase, 'choose');
    assert.equal(app().cursor, 2);
    await click('layers', '与小屿同频');
    await click('extra', '演示 90 秒到期');
    assert.equal(app().phase, 'choose');
    assert.equal(app().cursor, 2);
    for (const issue of ['noMatch', 'peerOff', 'noPreference']) {
      $('issue').value = issue;
      await $('issue').onchange();
      if (issue === 'noPreference') {
        assert.equal(app().phase, 'preference');
        assert.match(text(), /你期待遇见谁/);
        await hit('女生');
        assert.equal(app().phase, 'welcome');
        await click('keys', 'Enter');
        assert.equal(app().phase, 'ready');
        continue;
      }
      assert.equal(app().phase, 'choose');
      assert.ok(app().tip);
      assert.equal(app().cursor, 2);
      assert.doesNotMatch(text(), /个人取景|请对准/);
    }
    $('source').value = 'personal';
    await $('source').onchange();
    await click('keys', 'ArrowUp');
    await click('keys', 'ArrowUp');
    assert.equal(app().rows.length, 2);
    assert.doesNotMatch(text(), /AI 小屿|同频演示|公开样本/);
    events.pagehide();
    assert.equal(app().phase, 'hidden');
  });

  test('R2.2 双尺寸取景主提示、遮挡和单拍次提示不越界，重试焦点可见 ' + h, async () => {
    for (const issue of ['coarse', 'still', 'denied', 'empty', 'obstructed']) {
      const r = rehearsal(createLens, { mode: 'personal', replay: true, issue });
      await r.jump('aim');
      const words = () => draw(r.app.view(), r.clock.now(), h);
      const text = words();
      assert.match(text, issue === 'still' ? /即将单拍/ : /取景中/);
      assert.equal(r.app.view().capturing, issue !== 'still');
      assert.doesNotMatch(text, /个人取景|模式选择/);
      assert.doesNotMatch(text, /假人|开麦|重新寻找|示例区|模拟|分/);
      const ctx = canvas();
      drawLens(ctx, 480, h, r.app.view(), r.clock.now());
      const largest = ctx.words.toSorted((a, b) => b.size - a.size)[0];
      assert.equal(largest.value, issue === 'still' ? '即将单拍' : '取景中');
      if (issue === 'coarse') {
        assert.match(r.app.view().note, /附近定位不准/);
        await r.clock.advance(400);
        assert.match(words(), /取景中/);
        await r.clock.advance(1000);
        assert.match(words(), /请避开遮挡/);
        await r.clock.advance(1000);
        assert.equal(r.app.view().phase, 'found');
        assert.equal(r.app.view().match.route, 'personal');
        assert.doesNotMatch(words(), /公开样本|请避开遮挡/);
      } else if (issue === 'still') {
        assert.match(text, /即将单拍/);
        await r.clock.advance(1400);
        assert.equal(r.app.view().following, false);
        assert.doesNotMatch(words(), /取景中/);
      } else if (issue === 'denied') {
        assert.match(r.app.view().note, /定位权限/);
      } else {
        await r.clock.advance(6400);
        assert.equal(r.app.view().phase, 'options');
        assert.equal(r.app.view().rows[r.app.view().cursor].id, 'find');
        assert.match(words(), /问问鲸遇.*重新寻找/);
      }
      r.app.hide();
      assert.equal(r.clock.pending(), 0);
    }
  });

  test('R2.2 离线候选可逐帧检查、暂停继续、结束重试和切换问询 ' + h, async () => {
    const { $, app, text, events, click } = await controls();
    await click('sizes', '480 × ' + h);
    await click('modes', '个人心动');
    await click('layers', '个人取景');
    assert.equal(app().phase, 'search');
    assert.match(text(), /取景中/);
    $('issue').value = 'coarse';
    await $('issue').onchange();
    await events.tick(15000);
    assert.equal(app().attempt, 0);
    assert.match(app().note, /附近定位不准/);
    await click('actions', '查看下一帧');
    assert.equal(app().attempt, 1);
    assert.equal(app().phase, 'search');
    await click('actions', '查看下一帧');
    assert.equal(app().attempt, 2);
    assert.match(text(), /请避开遮挡/);
    await click('actions', '查看下一帧');
    assert.equal(app().phase, 'found');
    $('issue').value = 'still';
    await $('issue').onchange();
    assert.match(text(), /即将单拍/);
    await click('actions', '演示单拍');
    assert.equal(app().phase, 'found');
    assert.equal(app().following, false);
    $('issue').value = 'obstructed';
    await $('issue').onchange();
    await click('actions', '继续播放');
    await events.tick(18000);
    await events.tick(18200);
    assert.match(text(), /请避开遮挡/);
    await click('extra', '查看本轮结果');
    assert.equal(app().phase, 'options');
    assert.equal(app().rows[app().cursor].id, 'find');
    await click('keys', 'Enter');
    assert.equal(app().phase, 'search');
    await click('actions', '双击返回');
    assert.equal(app().phase, 'ready');
    $('issue').value = 'empty';
    await $('issue').onchange();
    await click('extra', '查看本轮结果');
    await click('actions', '问问鲸遇');
    assert.equal(app().phase, 'assistant');
    assert.equal(app().route, undefined);
    events.pagehide();
    assert.equal(app().phase, 'hidden');
  });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createInbox, COLLAPSE_MS } from '../agent/pages/inbox/inbox.js';
import { createInboxApi, playClip } from '../agent/pages/inbox/api.js';
import {
  drawCourier,
  drawLetterResponse,
  DECLINE_MS,
  GESTURE_MS,
  drawCallBadge,
  CALL_FLASH_MS,
  callBadgeHit,
} from '../agent/pages/meet/courier.js';
import { drawInbox } from '../agent/pages/inbox/paint.js';
import { drawLens } from '../agent/pages/meet/hud.js';
import { messageLines, glyphs } from '../agent/pages/meet/model.js';
import { exampleClip } from '../lens-preview/sample.mjs';

const E = 'Enter',
  U = 'ArrowUp',
  D = 'ArrowDown',
  B = 'Backspace';
const phrase = '嗨，你也在看晚霞吗？要不要一起等星星出来？';
const flush = async () => {
  for (let i = 0; i < 16; i++) await Promise.resolve();
};
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function timing() {
  let serial = 0,
    ms = 1700000000000;
  const jobs = new Map();
  return {
    now: () => ms,
    setTimeout(fn, delay) {
      assert.ok(Number.isInteger(delay) && delay >= 0);
      jobs.set(serial, { fn, at: ms + delay });
      return serial++;
    },
    clearTimeout(id) {
      assert.ok(Number.isInteger(id));
      jobs.delete(id);
    },
    size: () => jobs.size,
    async step(delta = 0) {
      await flush();
      const until = ms + delta;
      for (;;) {
        const next = Array.from(jobs.entries()).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > until) break;
        const [key, { fn, at }] = next;
        jobs.delete(key);
        ms = at;
        fn();
        await flush();
      }
      ms = until;
      await flush();
    },
  };
}
function fixtures({ enabled = false, raw = phrase, synthetic = true } = {}) {
  const clock = timing(),
    commands = [],
    switches = [],
    plays = [],
    sounds = [],
    phases = [];
  let status = { revision: 0, status: 'idle', messages: [] },
    counter = 0,
    attachment;
  function incoming({
    rating = 'friendly',
    gesture = 'pat',
    hasVoice = true,
    kind = 'text',
    from = '小鲸0A2D',
    ms = 90000,
  } = {}) {
    attachment = { gesture, ...(hasVoice ? { hasVoice: true } : {}) };
    status = {
      revision: status.revision + 1,
      id: 'test-' + ++counter,
      status: kind === 'text' ? 'unread' : 'pending',
      kind,
      from,
      mode: 'local',
      messages: [],
      expiresAt: clock.now() + ms,
      ...(kind === 'text' ? { preview: { rating } } : {}),
    };
    return status;
  }
  function retire(why) {
    status = { id: status.id, status: why, revision: status.revision + 1, messages: [] };
  }
  const api = {
    async read() {
      return structuredClone(status);
    },
    async receiving(value) {
      if (value !== undefined) {
        switches.push(value);
        enabled = value;
        if (!value && status.status !== 'accepted') retire('ended');
      }
      return { enabled };
    },
    async command(action, id) {
      commands.push({ action, id });
      assert.equal(id, status.id);
      if (action === 'accept') {
        const { preview, ...prior } = status;
        status = {
          ...prior,
          revision: status.revision + 1,
          status: 'accepted',
          messages:
            status.kind === 'voice'
              ? []
              : [{ from: 'sender', clientId: 'letter-1', text: raw, ...attachment }],
        };
      } else retire(action === 'decline' ? 'declined' : 'ended');
      return structuredClone(status);
    },
    async play(id, clientId, signal) {
      plays.push({ id, clientId, signal });
      return exampleClip();
    },
  };
  function playClip(bytes, events) {
    const handle = {
      bytes,
      events,
      stopped: 0,
      stop() {
        this.stopped++;
      },
    };
    sounds.push(handle);
    return handle;
  }
  const app = createInbox({ api, clock, playClip, synthetic, render: (s) => phases.push(s.phase) });
  const key = async (code, ms = 250, source) => {
    await clock.step(ms);
    app.press(code, source);
    await flush();
  };
  const open = async () => {
    app.open();
    await flush();
  };
  const view = () => app.view(),
    phase = () => view().phase;
  return {
    app,
    api,
    clock,
    switches,
    plays,
    commands,
    sounds,
    phases,
    incoming,
    retire,
    open,
    key,
    view,
    phase,
    current: () => status,
    accept: async () => {
      await key(E);
      await key(D);
      await key(E);
    },
    async reply(text, from = 'peer') {
      status.messages.push({ from, clientId: 'reply' + status.revision, text });
      status.revision++;
      await clock.step(901);
    },
  };
}

test('2-19 接收权限独立，启动只读，角色不符或缺凭据时禁用网络；读写开关、播放各用专用方法', async () => {
  const calls = [];
  const opts = { url: 'https://example.invalid/', authorization: 'Bearer fixture' };
  const fetcher = async (url, o) => {
    calls.push({ url, ...o });
    return {
      ok: true,
      json: async () => ({ enabled: true }),
      arrayBuffer: async () => exampleClip(),
    };
  };
  for (const denied of [null, opts, { role: 'peer' }, { ...opts, role: 'sender' }]) {
    const api = createInboxApi(denied, fetcher);
    assert.equal(api, null);
    const inbox = createInbox({ api });
    inbox.open();
    assert.equal(inbox.view().phase, 'locked');
    inbox.press(E);
    inbox.hide();
  }
  assert.equal(calls.length, 0);
  const api = createInboxApi({ ...opts, role: 'peer' }, fetcher);
  await api.receiving();
  await api.read();
  await api.receiving(true);
  await api.command('accept', 'a');
  await api.play('a', 'first');
  assert.deepEqual(
    calls.map((item) => [
      item.method,
      item.url.replace('https://example.invalid/api/encounter', ''),
      item.body && JSON.parse(item.body),
    ]),
    [
      ['GET', '/receiving', undefined],
      ['GET', '', undefined],
      ['POST', '/receiving', { enabled: true }],
      ['POST', '', { action: 'accept', id: 'a' }],
      ['POST', '/play', { id: 'a', clientId: 'first' }],
    ],
  );
  assert.ok(
    calls.every(
      (o) =>
        o.credentials === 'omit' &&
        o.redirect === 'error' &&
        o.cache === 'no-store' &&
        o.headers.Authorization === opts.authorization,
    ),
  );
});

test('2-19 / 2-20 默认关闭，点开只到拒收焦点，重复键、轮询、收起和重开都不产生同意', async () => {
  const f = fixtures();
  await f.open();
  assert.equal(f.phase(), 'off');
  assert.deepEqual(f.switches, []);
  await f.key(E);
  await f.key(E, 1, 'tap');
  assert.deepEqual(f.switches, [true]);
  assert.equal(f.phase(), 'idle');
  const first = f.incoming();
  await f.clock.step(899);
  assert.equal(f.phase(), 'preview');
  const at = f.view().at;
  await f.clock.step(3999);
  assert.equal(f.view().at, at);
  assert.equal(f.phase(), 'preview');
  assert.equal(COLLAPSE_MS, 4000);
  await f.clock.step(1);
  assert.equal(f.phase(), 'badge');
  assert.doesNotMatch(JSON.stringify(f.view()), /0A2D|pat|hasVoice|摸一摸|晚霞/);
  await f.clock.step(5600);
  assert.equal(f.phase(), 'badge');
  await f.key(E);
  assert.equal(f.phase(), 'decision');
  assert.equal(f.view().cursor, 0);
  assert.equal(f.view().trustedId, first.from);
  await f.key(D, 60);
  await f.key(E, 21, 'tap');
  assert.deepEqual(f.commands, []);
  await f.key(B);
  assert.equal(f.phase(), 'badge');
  f.app.hide();
  assert.equal(f.clock.size(), 0);
  await f.open();
  assert.equal(f.phase(), 'badge');
  await f.key(E);
  await f.key(E);
  assert.deepEqual(f.commands, [{ action: 'decline', id: first.id }]);
  assert.equal(f.phase(), 'diving');
  await f.clock.step(DECLINE_MS);
  assert.equal(f.phase(), 'idle');
  assert.equal(f.plays.length, 0);
  f.incoming();
  await f.clock.step(900);
  await f.key(U);
  assert.equal(f.phase(), 'switch');
  await f.key(E);
  assert.deepEqual(f.switches, [true, false]);
  assert.equal(f.phase(), 'off');
  await f.key(E);
  assert.equal(f.phase(), 'idle');
  assert.equal(f.commands.length, 1);
  f.app.hide();
  assert.equal(f.clock.size(), 0);
});

test('2-19 撤回、过期、拒收、无效字段、未授权代号和网络阻塞不会泄露原话或自动申请播放', async () => {
  for (const change of [
    (x) => (x.preview.rating = 'unknown'),
    (x) => (x.preview.summary = 'secret'),
    (x) => (x.preview.hasVoice = false),
    (x) => (x.preview.hasVoice = true),
    (x) => (x.preview.gesture = 'pat'),
    (x) => x.messages.push({ text: 'secret' }),
    (x) => (x.preview.gesture = 'say'),
  ]) {
    const f = fixtures({ enabled: true });
    change(f.incoming());
    await f.open();
    assert.equal(f.phase(), 'offline');
    assert.doesNotMatch(JSON.stringify(f.view()), /secret/);
    assert.deepEqual(f.commands, []);
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
  const f = fixtures({ enabled: true });
  f.incoming({ from: '任意内容', ms: 755 });
  await f.open();
  await f.key(E);
  assert.equal(f.view().trustedId, '已绑定的 Ta');
  await f.key(D);
  await f.clock.step(255);
  assert.equal(f.phase(), 'expired');
  assert.equal(f.clock.size(), 0);
  assert.deepEqual(f.commands, []);
  assert.equal(f.plays.length, 0);
  f.incoming();
  await f.key(E);
  assert.equal(f.phase(), 'preview');
  f.retire('cancelled');
  await f.clock.step(900);
  assert.equal(f.phase(), 'idle');
  assert.equal(f.view().note, '对方已撤回');
  const request = deferred();
  let signal;
  f.api.read = (s) => {
    signal = s;
    return request.promise;
  };
  await f.clock.step(4400);
  assert.equal(f.phase(), 'offline');
  assert.equal(signal.aborted, true);
  request.resolve(f.incoming());
  await flush();
  assert.equal(f.phase(), 'offline');
  assert.equal(f.clock.size(), 0);
  f.app.hide();
});

test('2-18 / 2-20 只在首条原话所属页播放；跨到回复就停止，返回须重新点，迟到音频清零', async () => {
  const raw = '鲸'.repeat(35) + '👩‍🚀' + phrase;
  const f = fixtures({ enabled: true, raw });
  const note = f.incoming({ gesture: 'stroke', rating: 'caution' });
  await f.open();
  await f.accept();
  assert.equal(f.phase(), 'letter');
  assert.equal(f.plays.length, 0);
  assert.equal(f.view().pages[0].text, '鲸'.repeat(35) + '👩‍🚀');
  assert.equal(
    f
      .view()
      .pages.map((x) => x.text)
      .join(''),
    raw,
  );
  await f.reply('我的回复');
  await f.reply('Ta 后来的文字', 'sender');
  await f.key(E);
  assert.equal(f.sounds.length, 1);
  assert.equal(f.view().playing, true);
  assert.deepEqual([f.plays[0].id, f.plays[0].clientId], [note.id, 'letter-1']);
  await f.key(D);
  assert.equal(f.view().page, 1);
  assert.equal(f.view().hasVoice, true);
  assert.equal(f.sounds[0].stopped, 0);
  await f.key(D);
  assert.equal(f.view().page, 2);
  assert.equal(f.view().hasVoice, false);
  assert.equal(f.sounds[0].stopped, 1);
  assert.ok(!new Uint8Array(f.sounds[0].bytes).some(Boolean));
  assert.equal(f.view().playing, false);
  await f.key(E);
  await f.key(D);
  await f.key(E);
  assert.equal(f.plays.length, 1);
  assert.equal(f.view().hasVoice, false);
  await f.key(U);
  await f.key(U);
  assert.equal(f.view().hasVoice, true);
  const pending = deferred();
  let signal;
  f.api.play = (_, __, s) => {
    signal = s;
    return pending.promise;
  };
  await f.key(E);
  await f.key(D);
  assert.equal(signal.aborted, true);
  const late = exampleClip();
  pending.resolve(late);
  await flush();
  assert.ok(!new Uint8Array(late).some(Boolean));
  assert.equal(f.sounds.length, 1);
  await f.key(B);
  assert.equal(f.phase(), 'hidden');
  assert.equal(f.clock.size(), 0);
  assert.deepEqual(
    f.commands.map((x) => x.action),
    ['accept', 'end'],
  );
  assert.doesNotMatch(JSON.stringify(f.view()), /晚霞/);
});

test('2-17 / 2-20 按邻近标点或均衡行长分行，组合表情、空格、原句保持不变', () => {
  assert.deepEqual(messageLines(phrase), ['嗨，你也在看晚霞吗？', '要不要一起等星星出来？']);
  for (let n = 19; n <= 36; n++) {
    for (const glyph of ['海', '👩‍🚀', '🇨🇳', 'e\u0301', '👍🏽']) {
      const sample = ' ' + glyph.repeat(n - 2) + ' ';
      const result = messageLines(sample);
      assert.equal(result.length, 2);
      assert.equal(result.join(''), sample);
      assert.ok(result.every((line) => glyphs(line).length <= 18));
      assert.ok(Math.abs(glyphs(result[0]).length - glyphs(result[1]).length) <= 1);
    }
  }
});

function inkCanvas(height) {
  const rect = [],
    text = [];
  let flushed = 0,
    matrix = [1, 0, 0, 1, 0, 0];
  const stack = [];
  function transform(e, f, g, h, x, y) {
    const [a, b, c, d, tx, ty] = matrix;
    matrix = [
      a * e + c * f,
      b * e + d * f,
      a * g + c * h,
      b * g + d * h,
      a * x + c * y + tx,
      b * x + d * y + ty,
    ];
  }
  const ctx = new Proxy(
    {
      save() {
        stack.push(matrix);
      },
      restore() {
        matrix = stack.pop();
      },
      translate(x, y) {
        transform(1, 0, 0, 1, x, y);
      },
      scale(x, y) {
        transform(x, 0, 0, y, 0, 0);
      },
      rotate(angle) {
        const c = Math.cos(angle),
          s = Math.sin(angle);
        transform(c, s, -s, c, 0, 0);
      },
      measureText(value) {
        return { width: glyphs(value).length * parseInt(ctx.font.split(' ')[1]) };
      },
      fillText(value, x, y) {
        const size = parseInt(ctx.font.split(' ')[1]),
          w = ctx.measureText(value).width;
        const left = x - (ctx.textAlign === 'left' ? 0 : ctx.textAlign === 'center' ? w / 2 : w);
        text.push({ value, left, right: left + w, top: y - size / 2, bottom: y + size / 2, size });
      },
      fillRect(x, y, w, h) {
        const [a, b, c, d, tx, ty] = matrix;
        const X = a * x + c * y + tx,
          Y = b * x + d * y + ty;
        rect.push({
          x: X + Math.min(0, a * w) + Math.min(0, c * h),
          y: Y + Math.min(0, b * w) + Math.min(0, d * h),
          w: Math.abs(a * w) + Math.abs(c * h),
          h: Math.abs(b * w) + Math.abs(d * h),
          color: ctx.fillStyle,
        });
      },
      clearRect() {
        rect.length = text.length = 0;
      },
      flush() {
        flushed++;
      },
    },
    { get: (o, k) => (k in o ? o[k] : () => {}) },
  );
  const bounds = (local = true) => {
    for (const { value, left, right, top, bottom } of text)
      assert.ok(left >= 0 && right <= 480 && top >= 0 && bottom <= height, value + ' clipped');
    if (local)
      for (const { x, y, w, h } of rect)
        assert.ok(
          x >= 0 && y >= 0 && x + w <= 480 && y + h <= height,
          JSON.stringify({ x, y, w, h }),
        );
    assert.ok(flushed);
    assert.equal(stack.length, 0);
  };
  return { ctx, text, rect, bounds, labels: () => text.map((x) => x.value) };
}

async function inboxScript() {
  const source = await readFile(new URL('../agent/pages/inbox/index.ink', import.meta.url), 'utf8');
  return source
    .match(/<script setup>([\s\S]+?)<\/script>/)[1]
    .replace(/^\s*import .*?;$/gm, '')
    .replace('export default', 'globalThis.page=');
}
test('2-24 双尺寸遍历全部整数点击坐标，耳机每一帧留在触区内，无重复键副作用', async () => {
  const script = await inboxScript();
  for (const height of [168, 352]) {
    const env = {};
    vm.runInNewContext(script, env);
    const f = fixtures({ enabled: true });
    // Advance only the key debounce clock. Network timers are covered by
    // the lifecycle tests; here a single synthetic invitation stays pending.
    const clock = timing();
    let at = clock.now();
    clock.now = () => at;
    f.incoming({ kind: 'voice', ms: 100000000 });
    const inbox = createInbox({ api: f.api, clock, playClip: assert.fail });
    const page = env.page;
    Object.assign(page, { inbox, data: { width: 480, height } });
    inbox.open();
    await flush();
    assert.equal(inbox.view().phase, 'preview');
    let opened = 0;
    for (let y = 0; y < height; y++)
      for (let x = 0; x < 480; x++) {
        const inside = x >= 350 && x <= 470 && y >= 10 && y <= 74;
        const old = inbox.view().phase;
        at += 251;
        page.activate({ clientX: x, clientY: y });
        if (!inside) {
          assert.equal(inbox.view().phase, old);
          continue;
        }
        opened++;
        assert.equal(inbox.view().phase, 'decision');
        assert.equal(inbox.view().cursor, 0);
        page.onKeyUp({ code: E, repeat: true, preventDefault() {} });
        page.activate();
        assert.equal(inbox.view().phase, 'decision');
        inbox.press(B);
        assert.equal(inbox.view().phase, 'badge');
      }
    assert.equal(opened, 121 * 65);
    inbox.hide();
    assert.equal(clock.size() + f.plays.length + f.commands.length, 0);
    const g = inkCanvas(height);
    for (let t = 0; t <= CALL_FLASH_MS; t += 10) {
      g.ctx.clearRect();
      drawCallBadge(g.ctx, 480, height, t);
      assert.equal(g.text.length, 0);
      assert.ok(
        g.rect.every((r) => callBadgeHit(480, r.x, r.y) && callBadgeHit(480, r.x + r.w, r.y + r.h)),
      );
    }
  }
});

for (const height of [168, 352]) {
  test(
    '2-16 / 2-20 双端实绘只有小信与未读点，三角加文字始终可辨，主动展开仅有代号和选项，同意前无动作 ' +
      height,
    async () => {
      const g = inkCanvas(height);
      for (const phase of ['preview', 'badge']) {
        const shapes = {};
        for (const rating of ['friendly', 'caution']) {
          for (const at of [0, 230, 3999, 4000, 7300]) {
            drawInbox(
              g.ctx,
              480,
              height,
              {
                at: 0,
                phase,
                kind: 'text',
                rating,
                preview: { gesture: 'pat', hasVoice: true },
                trustedId: '小鲸0001',
              },
              at,
            );
            g.bounds();
            assert.deepEqual(g.labels(), rating === 'caution' ? ['可能冒犯'] : []);
            if (rating === 'caution') assert.ok(g.text[0].size >= 17);
            assert.ok(g.rect.every((r) => r.x > 220 && r.y <= 80));
            assert.equal(g.rect.filter((r) => r.color === '#000000').length, 1);
            shapes[rating] = g.rect.length;
          }
        }
        assert.ok(shapes.friendly > 55, 'sealed envelope and unread dot');
        assert.ok(
          shapes.caution - shapes.friendly > 30,
          'triangle graphic, not a text-only change',
        );
        drawInbox(g.ctx, 480, height, { at: 0, phase, kind: 'voice' }, 0);
        g.bounds();
        assert.deepEqual(g.labels(), []);
        assert.notEqual(g.rect.length, shapes.friendly);
      }
      for (const rating of ['friendly', 'caution']) {
        for (const gesture of ['none', 'pat', 'stroke']) {
          const preview = { rating, gesture, hasVoice: true };
          drawInbox(
            g.ctx,
            480,
            height,
            {
              at: 0,
              phase: 'decision',
              cursor: 0,
              kind: 'text',
              trustedId: '小鲸0A2D',
              mode: 'local',
              preview,
              synthetic: true,
            },
            200,
          );
          g.bounds();
          const shown = g.labels().join('|');
          assert.match(shown, /小鲸0A2D/);
          assert.match(shown, /拒收\|同意/);
          assert.doesNotMatch(shown, /附合成样音|原声|拍一拍|摸一摸|模拟 ·|滑动选择/);
          assert.doesNotMatch(shown, /语气友好|晚霞/);
          assert.equal(shown.includes('可能冒犯'), rating === 'caution');
          for (const phase of ['tone', 'confirmLetter', 'unread']) {
            drawLens(
              g.ctx,
              480,
              height,
              {
                at: 0,
                phase,
                ...preview,
                preview,
                mode: 'local',
                source: 'local',
                synthetic: true,
              },
              10,
            );
            g.bounds();
            const labels = g.labels().join('|');
            assert.equal(labels.includes('可能冒犯'), phase !== 'unread' && rating === 'caution');
            assert.doesNotMatch(labels, /友好|摘要|晚霞|undefined|null/);
            assert.ok(g.rect.length > 55);
          }
        }
      }
      drawInbox(
        g.ctx,
        480,
        height,
        {
          at: 0,
          phase: 'letter',
          pages: [{ from: 'sender', text: phrase }],
          page: 0,
          hasVoice: true,
        },
        100,
      );
      g.bounds();
      assert.deepEqual(g.labels().slice(1, 3), messageLines(phrase));
      assert.match(g.labels().join('|'), /播放原声/);
      drawInbox(
        g.ctx,
        480,
        height,
        { at: 0, phase: 'letter', pages: [{ from: 'peer', text: '嗨' }], page: 0, hasVoice: false },
        100,
      );
      assert.doesNotMatch(g.labels().join('|'), /播放|原声/);
    },
  );

  test(
    '2-19 / 2-20 / 2-24 Ink 启动参数不授权，bindtap 直传坐标判界、按键去重与隐藏清屏 ' + height,
    async () => {
      const script = await inboxScript();
      for (const [role, kind] of [
        ['sender', 'text'],
        ['peer', 'text'],
        ['peer', 'voice'],
      ]) {
        const f = fixtures({ enabled: true }),
          g = inkCanvas(height);
        f.incoming({ rating: 'caution', kind });
        const denied = role !== 'peer';
        const env = {
          config: { role, synthetic: true },
          window: { innerWidth: 480, innerHeight: height, close() {} },
          wx: { createCanvasContext: () => g.ctx },
          createInboxApi: (config) => (config.role === 'peer' ? f.api : null),
          setTimeout: f.clock.setTimeout,
          clearTimeout: f.clock.clearTimeout,
          playClip: assert.fail,
          createInbox: (ports) => createInbox({ ...ports, clock: f.clock }),
          drawInbox,
        };
        vm.runInNewContext(script, env);
        const page = env.page;
        page.setData = (patch) => Object.assign(page.data, patch);
        page.onLoad({ role: 'peer', action: 'accept', id: 'test-1', text: phrase, play: true });
        page.onShow();
        page.onReady();
        await flush();
        assert.equal(page.data.phase, denied ? 'locked' : 'preview');
        assert.equal(page.data.height, height);
        assert.doesNotMatch(JSON.stringify(page.data), /小鲸|晚霞|stroke|pat|friendly|caution/);
        page.onKeyUp({ code: E, repeat: true, preventDefault() {} });
        assert.equal(page.data.phase, denied ? 'locked' : 'preview');
        if (kind === 'voice') {
          for (const event of [
            { clientX: 120, clientY: 142 },
            { clientX: 0, clientY: 0 },
            { clientX: 0, clientY: 42 },
            { clientX: 410, clientY: 0 },
            { clientX: 0, clientY: 42, detail: { x: 410, y: 42 } },
            { clientX: 410 },
            { clientY: 42 },
            { clientX: NaN, clientY: 42 },
            { detail: { x: 120, y: 142 } },
            { changedTouches: [{ clientX: 120, clientY: 142 }] },
          ]) {
            page.activate(event);
            assert.equal(page.data.phase, 'preview');
          }
          page.activate({ clientX: 410, clientY: 42 });
          assert.equal(page.data.phase, 'decision');
        }
        page.onKeyUp({ code: E, preventDefault() {} });
        page.activate();
        await flush();
        assert.equal(page.data.phase, denied ? 'locked' : 'decision');
        assert.equal(page.data.cursor, 0);
        assert.deepEqual(f.commands, []);
        assert.deepEqual(f.plays, []);
        page.onHide();
        assert.equal(f.clock.size(), 0);
        assert.deepEqual(g.text, []);
        page.onShow();
        await flush();
        assert.equal(page.data.phase, denied ? 'locked' : 'badge');
        if (kind === 'voice') {
          await f.clock.step(330);
          page.activate({ clientX: 120, clientY: 142 });
          assert.equal(page.data.phase, 'badge');
          page.onKeyUp({ code: E, preventDefault() {} });
          assert.equal(page.data.phase, 'decision');
          assert.equal(page.data.cursor, 0);
          assert.deepEqual(f.commands, []);
        }
        page.onNetworkStatus({ online: false });
        page.onUnload();
        assert.equal(f.clock.size(), 0);
      }
    },
  );
}

test('2-19 关闭接收不终止已同意对话；语聊另需主动加入，文字不切换语聊', async () => {
  const f = fixtures({ enabled: true });
  f.incoming({ kind: 'voice' });
  await f.open();
  await f.accept();
  assert.equal(f.phase(), 'approved');
  await f.api.receiving(false);
  await f.clock.step(905);
  assert.equal(f.phase(), 'approved');
  assert.equal(f.plays.length, 0);
  await f.key(E);
  assert.equal(f.phase(), 'room');
  await f.key(B);
  assert.equal(f.clock.size(), 0);
  assert.equal(f.current().status, 'ended');
  const g = fixtures({ enabled: true });
  g.incoming({ hasVoice: false });
  await g.open();
  await g.accept();
  await g.key(E);
  assert.equal(g.phase(), 'letter');
  assert.deepEqual(g.plays, []);
  g.app.hide();
  assert.equal(g.clock.size(), 0);
});

test('2-18 / 2-19 结束、切后台、断网和迟到确认不复活原文；音频异常可再次手动请求', async () => {
  const f = fixtures({ enabled: true });
  f.incoming();
  await f.open();
  const ack = deferred(),
    command = f.api.command;
  f.api.command = (action, id, signal) =>
    action === 'accept' ? ack.promise : command(action, id, signal);
  await f.accept();
  assert.equal(f.phase(), 'answering');
  f.app.hide();
  ack.resolve(await command('accept', f.current().id));
  await flush();
  assert.equal(f.phase(), 'hidden');
  assert.equal(f.current().status, 'ended');
  assert.equal(f.clock.size(), 0);
  assert.equal(f.plays.length, 0);
  for (const kind of ['offline', 'hide', 'expired']) {
    const g = fixtures({ enabled: true });
    g.incoming();
    await g.open();
    await g.accept();
    const play = g.api.play;
    g.api.play = async () => new ArrayBuffer(4);
    await g.key(E);
    assert.equal(g.view().failed, true);
    assert.equal(g.sounds.length, 0);
    g.api.play = play;
    await g.key(E);
    await g.key(E);
    assert.equal(g.sounds[0].stopped, 1);
    await g.key(E);
    assert.equal(g.sounds.length, 2);
    if (kind === 'expired') {
      g.retire('expired');
      await g.clock.step(901);
    } else g.app[kind]();
    assert.equal(g.sounds[1].stopped, 1);
    assert.doesNotMatch(JSON.stringify(g.view()), /晚霞/);
    g.app.hide();
    assert.equal(g.clock.size(), 0);
  }
});

test('2-18 单次内存播放正常结束、取消解码、错误和缺 Web Audio 均只释放一次', async () => {
  for (const kind of ['end', 'cancel', 'error', 'duration', 'missing']) {
    const trace = [],
      decode = deferred(),
      bytes = exampleClip();
    let node;
    class Context {
      async resume() {}
      decodeAudioData() {
        return decode.promise;
      }
      createBufferSource() {
        return (node = {
          connect() {},
          disconnect() {},
          start() {
            trace.push('start');
          },
          stop() {
            trace.push('stop');
          },
        });
      }
      async close() {
        trace.push('close');
      }
    }
    const handle = playClip(
      bytes,
      { ended: () => trace.push('ended'), fail: () => trace.push('fail') },
      kind === 'missing' ? null : Context,
    );
    await flush();
    if (kind === 'cancel') handle.stop();
    if (kind === 'error') decode.reject(Error('codec'));
    else decode.resolve({ duration: kind === 'duration' ? 20 : 0.2 });
    await flush();
    if (kind === 'end') node.onended();
    handle.stop();
    handle.stop();
    assert.deepEqual(
      trace,
      kind === 'end'
        ? ['start', 'stop', 'close', 'ended']
        : kind === 'cancel'
          ? ['close']
          : kind === 'missing'
            ? ['fail']
            : ['close', 'fail'],
    );
    assert.ok(!new Uint8Array(bytes).some(Boolean));
  }
});

test('2-21 / 2-22 一封信只按有效同意回执演一次，刷新、回翻、追加、重入都不重演', async () => {
  for (const gesture of ['none', 'pat', 'stroke']) {
    const raw = '静'.repeat(35) + '👩‍🚀' + '海'.repeat(162);
    const f = fixtures({ enabled: true, raw });
    f.incoming({ gesture });
    await f.open();
    await f.key(E);
    assert.deepEqual(f.view().preview, { rating: 'friendly' });
    assert.doesNotMatch(JSON.stringify(f.view()), /gesture|pat|stroke|hasVoice|原声|海/);
    const ack = deferred(),
      original = f.api.command;
    f.api.command = async (action, id) => {
      if (action === 'accept') await ack.promise;
      return original(action, id);
    };
    await f.key(D);
    await f.key(E);
    assert.equal(f.phase(), 'answering');
    await f.clock.step(1200);
    assert.equal(f.view().pages, undefined);
    assert.equal(f.view().gesture, undefined);
    ack.resolve();
    await flush();
    const first = f.view();
    assert.equal(first.phase, 'letter');
    assert.equal(first.pages.length, 6);
    assert.equal(first.pages.map((x) => x.text).join(''), raw);
    assert.equal(first.gesture, gesture === 'none' ? undefined : gesture);
    if (gesture !== 'none') assert.equal(first.gestureAt, f.clock.now());
    await f.reply('我也在看星星。');
    assert.equal(f.view().gestureAt, first.gestureAt);
    await f.clock.step(GESTURE_MS - 902);
    assert.equal(f.view().gesture, first.gesture);
    await f.clock.step(1);
    assert.ok(!f.view().gesture);
    assert.ok(!f.view().gestureAt);
    for (let page = 1; page <= 6; page++) {
      await f.key(D);
      assert.ok(!f.view().gesture);
      assert.equal(f.view().hasVoice, page < 6);
    }
    for (let page = 5; page >= 0; page--) {
      await f.key(U);
      assert.ok(!f.view().gesture);
    }
    await f.clock.step(4500);
    assert.equal(f.plays.length, 0);
    const restored = fixtures({ enabled: true });
    restored.api.read = async () => structuredClone(f.current());
    await restored.open();
    assert.equal(restored.phase(), 'letter');
    assert.ok(!restored.view().gesture);
    assert.equal(restored.plays.length, 0);
    restored.app.hide();
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});

test('2-22 同意后冻结首条，刷新不得换原话、动作或原声归属', async () => {
  for (const patch of [
    { text: '被替换的原话' },
    { gesture: 'stroke' },
    { clientId: 'another' },
    { hasVoice: undefined },
  ]) {
    for (const sameRevision of [true, false]) {
      const f = fixtures({ enabled: true, raw: '海'.repeat(170) + '👩‍🚀' });
      f.incoming({ gesture: 'pat' });
      await f.open();
      await f.accept();
      await f.key(E);
      assert.equal(f.sounds.length, 1);
      const changed = f.current();
      Object.assign(changed.messages[0], patch);
      if (!sameRevision) changed.revision++;
      await f.clock.step(901);
      assert.equal(f.phase(), 'expired');
      assert.equal(f.sounds[0].stopped, 1);
      assert.equal(f.plays.length, 1);
      assert.ok(!f.view().pages && !f.view().gesture);
      assert.deepEqual(
        f.commands.map((c) => c.action),
        ['accept', 'end'],
      );
      f.app.hide();
      assert.equal(f.clock.size(), 0);
    }
  }
});

test('2-22 拒收立即锁定并发送，约一秒下潜不接受旁路操作，迟到回执、失败和下一封信隔离', async () => {
  for (const reason of ['ok', 'late', 'disconnect', 'error', 'expired', 'back', 'hide', 'new']) {
    const f = fixtures({ enabled: true });
    f.incoming({ ms: reason === 'expired' ? 1220 : 90000 });
    await f.open();
    await f.key(E);
    const ack = deferred(),
      original = f.api.command;
    let posts = 0;
    f.api.command = (action, id) => {
      posts++;
      assert.equal(action, 'decline');
      if (reason === 'new' || reason === 'ok') return original(action, id);
      return ack.promise;
    };
    await f.key(E);
    assert.equal(f.phase(), 'diving');
    assert.equal(posts, 1);
    assert.doesNotMatch(
      JSON.stringify(f.view()),
      /preview|trustedId|gesture|hasVoice|text|clientId|原话/,
    );
    await f.key(D, 120);
    await f.key(E, 242);
    assert.equal(posts, 1);
    assert.equal(f.phase(), 'diving');
    if (reason === 'ok') {
      await f.clock.step(DECLINE_MS - 363);
      assert.equal(f.phase(), 'diving');
      await f.clock.step(1);
      assert.equal(f.phase(), 'idle');
      assert.equal(f.view().quiet, true);
    } else if (reason === 'new') {
      f.incoming({ rating: 'caution' });
      await f.clock.step(540);
      assert.equal(f.phase(), 'preview');
      await f.clock.step(DECLINE_MS);
      assert.equal(f.view().rating, 'caution');
    } else if (reason === 'late') {
      await f.clock.step(DECLINE_MS);
      assert.equal(f.phase(), 'answering');
      ack.resolve(await original('decline', f.current().id));
      await flush();
      assert.equal(f.phase(), 'idle');
      assert.equal(f.view().quiet, true);
    } else {
      if (reason === 'error') ack.reject(Error('offline'));
      if (reason === 'disconnect') f.app.offline();
      if (reason === 'expired') await f.clock.step(400);
      if (reason === 'back') await f.key(B);
      if (reason === 'hide') f.app.hide();
      await flush();
      ack.resolve({ status: 'declined', id: 'test-1', revision: 2 });
      await f.clock.step(1300);
      assert.equal(
        f.phase(),
        reason === 'expired' ? 'expired' : ['hide', 'back'].includes(reason) ? 'hidden' : 'offline',
      );
    }
    assert.equal(f.plays.length, 0);
    assert.equal(posts, 1);
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});

for (const height of [168, 352]) {
  test(
    '2-16 / 2-21 / 2-22 实绘小鲸分型、未开信不泄露手势、一次双拍或抚摸、潜水退到全透明 ' + height,
    () => {
      const frame = (fn, kind, t) => {
        const g = inkCanvas(height);
        fn(g.ctx, 480, height, kind, t);
        assert.equal(g.text.length, 0);
        return g.rect;
      };
      const postal = frame(drawCourier, 'text', 0),
        headset = frame(drawCourier, 'voice', 0);
      assert.ok(postal.length > 170 && headset.length > 170);
      assert.notDeepEqual(postal, headset);
      assert.notDeepEqual(postal, frame(drawCourier, 'text', 280));
      for (const time of [0, 220, 470, 760, 1030]) {
        const diving = frame(drawLetterResponse, 'decline', time);
        assert.ok(diving.length > 0);
        assert.deepEqual(frame(drawLetterResponse, 'none', time), []);
      }
      const sealVisible = (t) =>
        frame(drawLetterResponse, 'decline', t).some(
          (r) => r.color === '#000000' && r.w > 30 && r.h > 20,
        );
      assert.ok(sealVisible(0));
      assert.equal(sealVisible(630), false);
      assert.deepEqual(frame(drawLetterResponse, 'decline', DECLINE_MS), []);
      for (const action of ['pat', 'stroke']) {
        const response = frame(drawLetterResponse, action, 385);
        assert.ok(response.length > 90);
        assert.notDeepEqual(response, frame(drawLetterResponse, action, 800));
        assert.deepEqual(frame(drawLetterResponse, action, GESTURE_MS), []);
      }
      assert.notDeepEqual(
        frame(drawLetterResponse, 'pat', 401),
        frame(drawLetterResponse, 'stroke', 401),
      );
      const g = inkCanvas(height);
      const at = 4800;
      for (const time of [0, 200, 520, 902, 1079, 1080, 1590]) {
        drawInbox(g.ctx, 480, height, { phase: 'diving', at, origin: 310 }, at + time);
        assert.equal(g.text.length, 0);
        assert.equal(g.rect.length === 0, time >= DECLINE_MS);
      }
      drawInbox(g.ctx, 480, height, { phase: 'idle', enabled: true, quiet: true, at }, at + 2400);
      assert.equal(g.text.length + g.rect.length, 0);
      const raw = '鲸'.repeat(17) + '👩‍🚀' + '星'.repeat(18);
      for (const gesture of ['pat', 'stroke']) {
        for (const ms of [0, 120, 405, 720, 1130, 1239]) {
          drawInbox(
            g.ctx,
            480,
            height,
            {
              phase: 'letter',
              at,
              gesture,
              gestureAt: at,
              page: 0,
              pages: [{ text: raw, from: 'sender' }],
            },
            at + ms,
          );
          const words = g.text.filter(
            (row) => row.value.includes('鲸') || row.value.includes('星'),
          );
          assert.equal(words.map((row) => row.value).join(''), raw);
          assert.ok(
            words.every(
              (row) =>
                row.top >= (height === 168 ? 72 : 156) && row.bottom < (height === 168 ? 126 : 250),
            ),
          );
        }
      }
    },
  );
}

for (const height of [168, 352]) {
  test('2-24 角落耳机、心与短波零文字，先轻闪、后静留、点外不展开 ' + height, async () => {
    const g = inkCanvas(height),
      t = 180000;
    function image(phase, ms) {
      drawInbox(g.ctx, 480, height, { phase, kind: 'voice', at: t }, t + ms);
      g.bounds();
      assert.deepEqual(g.text, []);
      assert.ok(
        g.rect.every((r) => r.x >= 356 && r.x + r.w <= 464 && r.y >= 18 && r.y + r.h <= 65),
      );
      const sides = g.rect.filter((r) => r.x < 389 || r.x > 431);
      assert.equal(sides.length, 12);
      assert.ok(g.rect.some((r) => r.x > 400 && r.x < 410 && r.color === '#40ff5e'));
      return g.rect.slice();
    }
    assert.equal(CALL_FLASH_MS, 4000);
    const initial = image('preview', 0),
      flash = image('preview', 631),
      last = image('preview', 4000);
    assert.notDeepEqual(initial, flash);
    assert.deepEqual(last, image('badge', 0));
    assert.deepEqual(last, image('badge', 21000));
    const direct = inkCanvas(height);
    drawCallBadge(direct.ctx, 480, height, 47000);
    assert.deepEqual(last, direct.rect);
    assert.deepEqual(direct.text, []);
    assert.equal(callBadgeHit(480, 349, 32), false);
    assert.equal(callBadgeHit(480, 471, 54), false);
    assert.equal(callBadgeHit(480, 410, 76), false);
    assert.equal(callBadgeHit(480, 410, 42), true);
    const f = fixtures({ enabled: true });
    f.incoming({ kind: 'voice', ms: 30000 });
    await f.open();
    f.app.tapAt(480, 110, height / 2);
    assert.equal(f.phase(), 'preview');
    await f.clock.step(3999);
    assert.equal(f.phase(), 'preview');
    await f.clock.step(1);
    assert.equal(f.phase(), 'badge');
    await f.clock.step(12500);
    assert.equal(f.phase(), 'badge');
    assert.equal(f.commands.length, 0);
    f.app.tapAt(480, 405, 38);
    assert.equal(f.phase(), 'decision');
    assert.equal(f.view().cursor, 0);
    drawInbox(g.ctx, 480, height, f.view(), f.clock.now());
    g.bounds();
    assert.ok(g.rect.length > initial.length * 2);
    assert.match(g.labels().join('|'), /语聊邀请 · 未开麦\|拒绝\|同意/);
    await f.key(D, 55);
    await f.key(E, 24);
    assert.equal(f.commands.length, 0);
    await f.key(B);
    assert.equal(f.phase(), 'badge');
    await f.key(E);
    assert.equal(f.phase(), 'decision');
    assert.equal(f.view().cursor, 0);
    await f.key(D);
    await f.key(E);
    assert.equal(f.phase(), 'approved');
    await f.key(E, 16, 'tap');
    assert.equal(f.phase(), 'approved');
    await f.clock.step(900);
    assert.equal(f.phase(), 'approved');
    await f.key(E);
    assert.equal(f.phase(), 'room');
    assert.equal(f.plays.length, 0);
    await f.key(B);
    assert.equal(f.phase(), 'hidden');
    assert.equal(f.clock.size(), 0);
    assert.deepEqual(
      f.commands.map((x) => x.action),
      ['accept', 'end'],
    );
  });
}

test('2-24 拒绝、撤回、关停、过期和网络中断都清除旧耳机；迟到同意不能替下一轮进房', async () => {
  for (const reason of ['decline', 'cancel', 'off', 'expire', 'late', 'offline']) {
    const f = fixtures({ enabled: true });
    f.incoming({ kind: 'voice', ms: 30000 });
    await f.open();
    if (reason === 'decline') {
      await f.key(E);
      await f.key(E);
      assert.equal(f.commands[0].action, 'decline');
    }
    if (reason === 'cancel') {
      f.retire('cancelled');
      await f.clock.step(900);
    }
    if (reason === 'off') {
      await f.key(U);
      await f.key(E);
    }
    if (reason === 'expire') {
      await f.clock.step(30000);
      assert.equal(f.phase(), 'expired');
    }
    if (reason === 'offline') f.app.offline();
    if (reason === 'late') {
      const answer = deferred();
      const api = f.api.command;
      const old = f.current();
      const clean = [];
      f.api.command = (action, id) =>
        action === 'accept' ? answer.promise : clean.push([action, id]);
      await f.accept();
      assert.equal(f.phase(), 'answering');
      f.app.hide();
      f.incoming({ kind: 'voice' });
      await f.open();
      assert.equal(f.phase(), 'preview');
      answer.resolve({ ...old, status: 'accepted', revision: old.revision + 1 });
      await flush();
      assert.deepEqual(clean, [['end', old.id]]);
      assert.equal(f.phase(), 'preview');
      f.api.command = api;
      f.retire('cancelled');
      await f.clock.step(920);
    }
    assert.ok(!['preview', 'badge', 'decision', 'approved', 'room'].includes(f.phase()), reason);
    assert.ok(!f.phases.includes('room'));
    assert.equal(f.plays.length, 0);
    f.app.hide();
    assert.equal(f.clock.size(), 0);
  }
});

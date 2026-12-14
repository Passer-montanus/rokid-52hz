import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { stage, whale, current, inbox, presence } from './v03-fixture.mjs';
import { localChromium, safePage, browserTest } from './v03-chromium.mjs';

async function wait(page, phase, step) {
  try {
    await page.waitForFunction(
      (phase, step) => {
        const info = document.querySelector('canvas')?.dataset;
        return info?.phase === phase && (!step || info.step === step);
      },
      { timeout: 7500 },
      phase,
      step,
    );
  } catch {
    const state = await page.evaluate(() => document.querySelector('canvas')?.dataset?.phase);
    assert.fail('镜片期望 ' + phase + (step ? ' / ' + step : '') + '，实际 ' + state);
  }
}
async function tap(page, code = 'Enter') {
  if (code === 'Enter') await delay(270);
  await page.keyboard.press(code);
}
async function swipe(page) {
  for (let i = 0; i < 6; i++) {
    await tap(page, i % 2 ? 'ArrowDown' : 'ArrowUp');
    await delay(130);
  }
  await wait(page, 'pair');
}
async function canvasChecks(page) {
  await page.evaluateOnNewDocument(() => {
    window.words = [];
    window.peripherals = [];
    const text = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (value, ...args) {
      if (this.canvas.id === 'lens') {
        words.push({
          value: String(value),
          time: performance.now(),
          phase: this.canvas.dataset.phase,
        });
        if (words.length > 10000) words.splice(0, 1000);
      }
      return text.call(this, value, ...args);
    };
    for (const [owner, method] of [
      [navigator.mediaDevices, 'getUserMedia'],
      [navigator.geolocation, 'getCurrentPosition'],
    ]) {
      if (owner)
        owner[method] = () => {
          peripherals.push(method);
          throw Error('no_device');
        };
    }
  });
}
async function review(page) {
  const { peripherals, flags } = await page.evaluate(() => ({
    peripherals,
    flags: words
      .filter(({ value }) => /模拟|公开样本|测试数据|同频演示|Demo|小屿/i.test(value))
      .map((item) => item.value)
      .slice(0, 4),
  }));
  assert.deepEqual(peripherals, []);
  assert.deepEqual(flags, []);
  page.checkLocal();
}
async function wearer(t, ready = true) {
  const s = await stage(t);
  if (ready) await s.api.save({ preference: 'any' });
  const browser = await localChromium(t);
  const mine = await safePage(t, browser, s.wearer);
  await canvasChecks(mine);
  await mine.goto(s.wearer);
  if (ready) await wait(mine, 'ready');
  return { s, browser, mine };
}
async function openOther(browser, mine, s) {
  const target = browser.waitForTarget((obj) => obj.url() === s.peer + '/', { timeout: 7000 });
  await mine.click('#partner');
  const peer = await (await target).page();
  await peer.bringToFront();
  await wait(peer, 'intro');
  assert.equal(
    await peer.evaluate(() => document.querySelector('#status').textContent),
    '镜片已打开',
  );
  await tap(peer);
  await wait(peer, 'preference');
  await tap(peer);
  await wait(peer, 'welcome');
  await wait(peer, 'ready');
  return peer;
}
async function receive(peer, enabled) {
  if ((await peer.$eval('#receiving', (e) => e.checked)) !== enabled) {
    const response = peer.waitForResponse(
      (r) => new URL(r.url()).pathname === inbox && r.request().method() === 'POST' && r.ok(),
    );
    await peer.click('#receiving');
    await response;
    await peer.waitForFunction(
      (e) =>
        !document.querySelector('#receiving').disabled &&
        document.querySelector('#receiving').checked === e,
      {},
      enabled,
    );
  }
  await peer.focus('canvas');
}

test(
  'Mac 首次字幕、滚选、保存、回访、两种屏高、图表缩放、设置和纯镜片模式',
  browserTest,
  async (t) => {
    const { mine, s } = await wearer(t, false);
    await wait(mine, 'intro');
    await wait(mine, 'story');
    await wait(mine, 'preference');
    const lines = await mine.evaluate(() =>
      words.filter((x) => x.value.includes('游过') || x.value.includes('心动的人')),
    );
    const a = lines.find((x) => x.value === '我游过大海，找到了你。');
    const b = lines.find((x) => x.value === '一起去找让你心动的人吧。');
    assert.ok(a && b && b.time - a.time > 600, '两句故事依次出现');
    await tap(mine, 'ArrowDown');
    const ack = mine.waitForResponse(
      (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === whale && r.ok(),
    );
    await tap(mine);
    await ack;
    await wait(mine, 'welcome');
    await wait(mine, 'ready');
    assert.equal((await s.api.profile()).settings.preference, 'feminine');
    await mine.click('#power');
    await wait(mine, 'ready');
    for (const height of [352, 168]) {
      await mine.click('[data-height="' + height + '"]');
      assert.equal(await mine.$eval('#lens', (c) => c.height), height);
      await tap(mine, 'ArrowUp');
      await wait(mine, 'data');
      await tap(mine);
      await wait(mine, 'frequency');
      for (const [code, days] of [
        ['ArrowLeft', 14],
        ['ArrowLeft', 30],
        ['ArrowLeft', 30],
        ['ArrowRight', 14],
        ['ArrowRight', 7],
      ]) {
        await tap(mine, code);
        assert.equal(await mine.$eval('#lens', (e) => Number(e.dataset.days)), days);
      }
      await tap(mine, 'Backspace');
      await wait(mine, 'data');
      await tap(mine, 'Backspace');
      await wait(mine, 'ready');
      await tap(mine, 'ArrowDown');
      await wait(mine, 'settings');
      await tap(mine);
      await wait(mine, 'profile');
      await tap(mine, 'Backspace');
      await wait(mine, 'settings');
      await tap(mine, 'Backspace');
      await wait(mine, 'ready');
      await mine.click('#project');
      assert.ok(
        await mine.evaluate(() =>
          ['header', 'footer', 'aside', '.buttons'].every(
            (sel) => getComputedStyle(document.querySelector(sel)).display === 'none',
          ),
        ),
      );
      await tap(mine, 'Escape');
    }
    await review(mine);
  },
);

test('Mac 个人取景滑动鲸跃、问答字幕、双击逐层返回和 P12 无文字回游', browserTest, async (t) => {
  const { mine } = await wearer(t);
  const hits = [];
  mine.on('request', (r) => hits.push(new URL(r.url()).pathname));
  await tap(mine);
  await wait(mine, 'found');
  assert.equal(await mine.$eval('#lens', (e) => e.dataset.route), 'personal');
  await tap(mine);
  await tap(mine);
  await wait(mine, 'found');
  await mine.click('canvas');
  await delay(80);
  await mine.click('canvas');
  await wait(mine, 'search');
  const last = hits.filter((s) => ['/api/match', '/api/track'].includes(s)).length;
  await delay(500);
  assert.equal(hits.filter((s) => ['/api/match', '/api/track'].includes(s)).length, last);
  await tap(mine);
  await wait(mine, 'found');
  await swipe(mine);
  await wait(mine, 'personal');
  await tap(mine);
  await wait(mine, 'assistant');
  await mine.waitForFunction(() => words.some((x) => x.value.includes('手里')));
  assert.ok(
    await mine.evaluate(() =>
      words.some((x) => x.phase === 'assistant' && x.value.includes('书展')),
    ),
  );
  assert.equal(
    await mine.evaluate(() =>
      words.some(
        (x) =>
          x.phase === 'assistant' && /模型未确认|默认不传图|Gemini|MiniMax|聆听中/.test(x.value),
      ),
    ),
    false,
  );
  await tap(mine, 'Backspace');
  await wait(mine, 'personal');
  await tap(mine, 'Backspace');
  await wait(mine, 'ending');
  await tap(mine);
  await wait(mine, 'ready');
  await delay(280);
  assert.deepEqual(
    await mine.evaluate(() =>
      words
        .filter((x) => x.phase === 'ending' && x.value.trim())
        .map((x) => x.value)
        .slice(0, 4),
    ),
    [],
  );
  assert.equal(hits.filter((s) => s === '/api/match').length, 2);
  assert.ok(!hits.includes('/voice/sessions'));
  await review(mine);
});

test('Mac 两个顶层窗口，未开收信也同频，关闭对方镜片后回到眼前取景', browserTest, async (t) => {
  const { mine, s, browser } = await wearer(t);
  const other = await openOther(browser, mine, s);
  await receive(other, false);
  await other.click('[data-height="168"]');
  await other.click('#project');
  assert.ok(
    await other.evaluate(
      () => getComputedStyle(document.querySelector('aside')).display === 'none',
    ),
  );
  await tap(other, 'Escape');
  await mine.bringToFront();
  await mine.focus('canvas');
  await tap(mine);
  await wait(mine, 'found');
  assert.equal(await mine.$eval('#lens', (e) => e.dataset.route), 'nearby');
  assert.deepEqual(await s.api.currentNearby(), { state: 'empty' });
  await swipe(mine);
  await wait(mine, 'interact');
  await wait(other, 'interact');
  assert.equal((await s.api.currentNearby()).canContact, false);
  await delay(360);
  assert.ok(
    !(await mine.evaluate(() =>
      words.some((x) => x.phase === 'interact' && /写一封信|邀请语聊/.test(x.value)),
    )),
  );
  await tap(mine, 'Backspace');
  await wait(mine, 'ending');
  await wait(mine, 'ready');
  await other.bringToFront();
  await wait(other, 'ready');
  const withdraw = other.waitForResponse(
    (r) =>
      new URL(r.url()).pathname === presence &&
      r.request().postData()?.includes('"online":false') &&
      r.ok(),
  );
  await other.click('#power');
  await withdraw;
  await wait(other, 'closed');
  await mine.bringToFront();
  await mine.focus('canvas');
  await tap(mine);
  await wait(mine, 'found');
  assert.equal(await mine.$eval('#lens', (e) => e.dataset.route), 'personal');
  await review(mine);
});

async function twoLenses(t) {
  const { mine, s, browser } = await wearer(t);
  const other = await openOther(browser, mine, s);
  await receive(other, true);
  await mine.bringToFront();
  await mine.focus('canvas');
  await tap(mine);
  await wait(mine, 'found');
  await swipe(mine);
  await wait(mine, 'interact');
  await wait(other, 'interact');
  assert.equal((await s.api.currentNearby()).canContact, true);
  await delay(360);
  return { mine, other, s };
}

test('Mac 书展来信，发信前保密，衔信后缩成未读，主动收下和回复', browserTest, async (t) => {
  const { mine, other } = await twoLenses(t);
  const actions = [];
  mine.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/encounter')
      actions.push(JSON.parse(r.postData()).action);
  });
  await tap(mine);
  await wait(mine, 'compose');
  await tap(mine, 'ArrowDown');
  await tap(mine);
  await wait(mine, 'review');
  await tap(mine);
  await wait(mine, 'tone');
  await tap(mine);
  await wait(mine, 'attachment');
  await tap(mine);
  await wait(mine, 'confirmLetter');
  assert.deepEqual(actions, []);
  await wait(other, 'interact');
  await tap(mine);
  await wait(other, 'incomingLetter', 'incoming');
  // The automatic fold is one continuous animation. The 'badge' step is
  // reserved for explicitly folding it using Back, so sample the real lens.
  await other.bringToFront();
  await other.waitForFunction(
    () => {
      const c = document.querySelector('canvas'),
        ctx = c.getContext('2d');
      const pixels = ctx.getImageData(407, c.height === 168 ? 7 : 18, 58, 46).data;
      let green = 0;
      for (let i = 1; i < pixels.length; i += 4) if (pixels[i] > 90) green++;
      return green > 45;
    },
    { timeout: 6700 },
  );
  await wait(other, 'incomingLetter');
  assert.deepEqual(actions, ['deliver']);
  await other.bringToFront();
  await other.focus('canvas');
  await tap(other);
  await wait(other, 'incomingLetter', 'choice');
  await tap(other);
  await wait(other, 'peerLetter');
  await wait(mine, 'text');
  await delay(1200);
  await tap(other);
  await wait(other, 'peerReply');
  await other.type('#entry', '我很喜欢，要一起看看吗？');
  await delay(260);
  await other.click('#review');
  await wait(other, 'peerReview');
  await tap(other);
  await wait(other, 'peerLetter');
  await mine.waitForFunction(() =>
    words.some((w) => w.phase === 'text' && w.value.includes('很喜欢')),
  );
  await review(mine);
});

test(
  'Mac 耳机小鲸直接给出同意和婉拒，接受不发起媒体请求，两次主动加入后仍不假报通话',
  browserTest,
  async (t) => {
    const { mine, other } = await twoLenses(t);
    const issued = [];
    for (const [page, name] of [
      [mine, 'wearer'],
      [other, 'peer'],
    ])
      page.on('request', (r) => {
        if (new URL(r.url()).pathname === '/api/encounter/media') issued.push(name);
      });
    await tap(mine, 'ArrowDown');
    await tap(mine);
    await wait(other, 'incomingCall', 'choice');
    await other.bringToFront();
    await other.focus('canvas');
    await tap(other);
    await wait(other, 'incomingCall', 'accepted');
    await wait(mine, 'approved');
    assert.deepEqual(issued, []);
    await tap(other);
    await wait(other, 'incomingCall', 'local');
    assert.deepEqual(issued, ['peer']);
    await mine.bringToFront();
    await mine.focus('canvas');
    await tap(mine);
    await wait(mine, 'room');
    assert.deepEqual(issued, ['peer', 'wearer']);
    await delay(320);
    assert.equal(
      await mine.evaluate(() =>
        words.some((w) => w.phase === 'room' && /已接通|通话中|已连接/.test(w.value)),
      ),
      false,
    );
    await tap(mine, 'Backspace');
    await wait(other, 'ready');
    await review(mine);
  },
);

test('P11 耳罩固定在眼后，头梁随鲸身起伏，通话两端共用画法，结束时摘下', browserTest, async (t) => {
  const { mine } = await wearer(t);
  const inspected = await mine.evaluate(async () => {
    const { drawLens } = await import('/agent/pages/meet/hud.js');
    const { whale } = await import('/agent/pages/meet/pixel.js');
    const lens = document.createElement('canvas'),
      reference = document.createElement('canvas');
    lens.width = reference.width = 480;
    const ctx = lens.getContext('2d', { willReadFrequently: true });
    const ref = reference.getContext('2d', { willReadFrequently: true });
    let checks = 0;
    for (const h of [168, 352]) {
      lens.height = reference.height = h;
      const mini = h === 168;
      // Sample centres in the whale's grid, not CSS pixels or retina pixels.
      function check(x, y, u, now, expected, flip = false, joy = 0.7) {
        x = Math.round(x);
        y = Math.round(y);
        const green = (a, b, canvas = ctx) => {
          const col = x + (a + 0.5) * u * (flip ? -1 : 1);
          const row = y + (b + 0.5) * u;
          const data = canvas.getImageData(Math.floor(col), Math.floor(row), 1, 1).data;
          return Math.round((data[1] * data[3]) / 255);
        };
        const arch = green(6, -11) > 230;
        const pad = green(-2, -3) > 230 && green(-2, -4) < 12 && green(-2, -6) > 230;
        const behind = green(17, -4) > 230;
        if (arch !== expected || pad !== expected || behind !== expected)
          throw Error('耳罩或头梁脱位 ' + [h, x, y, u, now, flip, arch, pad, behind]);
        ref.clearRect(0, 0, 480, h);
        whale(ref, x, y, u, now, { joy, flip });
        for (let a = 6; a <= 10; a++)
          for (let b = -2; b <= 1; b++)
            if (green(a, b) !== green(a, b, ref)) throw Error('遮挡眼睛 ' + [h, now, flip, a, b]);
        checks++;
      }
      for (const now of [0, 166, 380, 911, 1550, 2040, 2650, 4120, 6400]) {
        const y = h / 2 + (mini ? -9 : -28) + 2 * Math.sin(now / 580);
        for (const step of ['choice', 'accepted', 'joining', 'talk', 'local', 'end']) {
          drawLens(ctx, 480, h, { phase: 'incomingCall', step, at: 0 }, now);
          if (step === 'talk') {
            const gap = mini ? 92 : 116;
            check(240 - gap, y, mini ? 3 : 4, now, true, false, 0.58);
            check(240 + gap, y, mini ? 3 : 4, now + 230, true, true, 0.53);
          } else check(240, y + (mini ? 6 : 24), mini ? 3 : 5, now, step !== 'end');
        }
        for (const phase of ['invite', 'pending', 'approved', 'joining', 'room']) {
          drawLens(ctx, 480, h, { phase, real: true, wearable: true, at: 0 }, now);
          check(
            mini ? 122 : 240,
            (mini ? 78 : 108) + 2 * Math.sin(now * 0.0016),
            mini ? 3 : 5,
            now,
            true,
          );
        }
      }
    }
    return checks;
  });
  assert.equal(inspected, 216);
  await review(mine);
});

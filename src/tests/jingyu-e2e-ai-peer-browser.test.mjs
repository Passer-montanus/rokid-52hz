import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import puppeteer from 'puppeteer-core';
import { startAiPeerPanel } from '../mac/ai-peer-panel.mjs';
import { candidate, buildPreview } from './jingyu-e2e-ai-peer-preview.mjs';

const executablePath =
  process.env.PUPPETEER_EXECUTABLE_PATH ||
  [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].find(existsSync);
const browserTest = { timeout: 35000, skip: !executablePath && '需要本机项目测试用 Chrome' };
const speaker = (role, text) => ({ role, text });
const sender = (text) => speaker('sender', text);
const peer = (text) => speaker('peer', text);
const state = (phase = 'idle', extra = {}) => ({
  enabled: true,
  phase,
  expiresAt: Date.now() + 90000,
  captions: [],
  messages: [],
  incoming: false,
  outgoing: false,
  ...extra,
});

async function display(t, { offline = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'jingyu-ai-projection-'));
  const f = { value: state(), reads: [], switches: [], unexpected: 0, errors: 0, leaks: 0 };
  let panel, browser, page, offlineURL;
  t.after(async () => {
    try {
      if (page && !page.isClosed()) assert.equal(await page.evaluate(() => window.deviceRequests), 0);
      assert.equal(f.unexpected, 0);
      assert.equal(f.errors, 0);
      assert.equal(f.leaks, 0);
    } finally {
      await browser?.close();
      await panel?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  if (offline) {
    const source = await buildPreview();
    if (existsSync(candidate)) {
      assert.ok((await readFile(candidate, 'utf8')) === source, '请用 --write 重新生成小屿预览');
      offlineURL = candidate.href;
    } else {
      const file = join(root, 'preview.html');
      await writeFile(file, source);
      offlineURL = pathToFileURL(file).href;
    }
  } else
    panel = await startAiPeerPanel({
      read() {
        f.reads.push(performance.now());
        if (f.failed) throw Error('private_read_error');
        if (f.lifetime) {
          f.value = { ...f.value, expiresAt: Date.now() + f.lifetime };
          f.lifetime = 0;
        }
        return f.value;
      },
      async setEnabled(enabled) {
        f.switches.push(enabled);
        if (f.reject) throw Error('private_switch_error');
        if (f.wait) await f.wait;
        f.value = state('idle', { enabled });
      },
    });
  browser = await puppeteer.launch({
    executablePath,
    headless: true,
    pipe: true,
    userDataDir: join(root, 'profile'),
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, LANG: 'en_US.UTF-8' },
    args: [
      '--disable-background-networking',
      '--no-first-run',
      '--disable-component-update',
      '--disable-sync',
      '--disable-extensions',
      '--no-proxy-server',
      '--use-mock-keychain',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
  });
  page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.setViewport({ width: 1280, height: 720 });
  await page.setRequestInterception(true);
  page.on('request', (request) => {
    const url = new URL(request.url());
    const allowed = offline
      ? request.url() === offlineURL
      : url.origin === panel.url &&
        !url.search &&
        !url.hash &&
        ['/', '/ai-peer.css', '/ai-peer.mjs', '/favicon.ico', '/api/state', '/api/enabled'].includes(
          url.pathname,
        ) &&
        !request.headers().authorization &&
        (request.method() === 'GET' ||
          (url.pathname === '/api/enabled' &&
            request.method() === 'POST' &&
            /^{"enabled":(true|false)}$/.test(request.postData())));
    if (!allowed) {
      f.unexpected++;
      void request.abort('blockedbyclient');
    } else void request.continue();
  });
  page.on('pageerror', () => f.errors++);
  page.on('console', (msg) => {
    if (/private_|合成私密|请勿显示/.test(msg.text())) f.leaks++;
  });
  await page.evaluateOnNewDocument(() => {
    window.deviceRequests = 0;
    const forbidden = () => {
      window.deviceRequests++;
      throw Error('fixture_only');
    };
    Object.defineProperty(navigator, 'geolocation', {
      value: { getCurrentPosition: forbidden, watchPosition: forbidden },
    });
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: forbidden, enumerateDevices: forbidden },
    });
    Object.defineProperty(navigator, 'permissions', { value: { query: forbidden } });
    window.WebSocket =
      window.RTCPeerConnection =
      window.AudioContext =
        class {
          constructor() {
            forbidden();
          }
        };
    const native = window.fetch.bind(window);
    // Hold a completed read across an exit / expired grant. The pending
    // JSON intentionally ignores AbortSignal to simulate a late callback.
    window.fetch = async (url, opts) => {
      const response = await native(url, opts);
      if (url !== '/api/state' || !window.holdNext) return response;
      window.holdNext = false;
      const value = await response.json();
      return {
        ok: true,
        json: () =>
          new Promise((resolve) => {
            window.releaseRead = () => {
              delete window.releaseRead;
              resolve(value);
            };
          }),
      };
    };
  });
  await page.goto(offline ? offlineURL : panel.url);
  const phase = (name) =>
    page.waitForFunction((expected) => document.body.dataset.phase === expected, {}, name);
  const text = (selector) => page.$eval(selector, (node) => node.textContent);
  const flag = (selector, name) => page.$eval(selector, (node, attr) => node.getAttribute(attr), name);
  await phase(offline ? 'text' : 'idle');
  return Object.assign(f, { page, phase, text, flag, panel });
}

test(
  'R2.4 投屏从待机到文字、邀请、语聊和结束，隔离内容与双向音频活动，只读无设备操作',
  browserTest,
  async (t) => {
    const f = await display(t);
    const { page, phase, text, flag } = f;
    assert.equal(await text('h1'), '鲸遇 · AI 小屿');
    assert.equal(await text('.badge'), '公开样本 · 模拟附近');
    assert.equal(await text('#text-route'), '声网 RTM 文字 · 模型由眼镜选择');
    assert.equal(await text('#voice-route'), '声网 RTC 语聊 · 模型由眼镜选择');
    assert.doesNotMatch(await text('main'), /Gemini Live|MiniMax/);
    assert.match(await text('footer'), /不使用 Mac 麦克风.*关闭页面不会停止服务/s);
    assert.equal(await flag('#switch', 'aria-checked'), 'true');
    const unsafe = '<img src="/unexpected" onerror="window.deviceRequests++">合成私密 & 🐳';
    const messages = [sender(unsafe), peer('你好，欢迎写信。'), sender('第二次问好。')];
    f.value = state('unread', { messages });
    await phase('unread');
    assert.equal(await text('#history'), '');
    f.value = state('writing', { messages });
    await phase('writing');
    assert.equal(await text('#history .turn p'), unsafe);
    assert.equal(await page.$('#history img'), null);
    assert.equal(await text('#channel'), await text('#text-route'));
    f.value = state('text', { messages: [...messages, peer('合成回复二')] });
    await phase('text');
    assert.deepEqual(await page.$$eval('#history strong', (nodes) => nodes.map((n) => n.textContent)), [
      '佩戴者',
      'AI 小屿',
      '佩戴者',
      'AI 小屿',
    ]);
    assert.equal(await page.evaluate(() => !!document.querySelector('#waiting').hidden), true);
    const captions = [sender('语音测试一'), peer('语音回复一'), sender('语音测试二'), peer('语音回复二')];
    for (const current of ['invited', 'joining']) {
      f.value = state(current, { messages, captions });
      await phase(current);
      assert.equal(await text('#history'), '');
    }
    f.value = state('voice', { messages, captions, incoming: true });
    await phase('voice');
    assert.equal(await text('#channel'), await text('#voice-route'));
    assert.equal(await text('#incoming'), '检测到声音');
    assert.equal(await text('#outgoing'), '暂无音频活动');
    assert.doesNotMatch(await text('body'), /合成私密|已听到|已听见/);
    assert.equal((await page.$$('#history p')).length, 4);
    f.value = state('voice', { captions: [peer('新字幕')], outgoing: true });
    await page.waitForFunction(() => document.querySelector('#outgoing').textContent === '检测到声音');
    assert.equal(await text('#incoming'), '暂无音频活动');
    assert.equal(await text('#history p'), '新字幕');
    f.value = state('ended', { captions, messages, incoming: true, outgoing: true });
    await phase('ended');
    assert.equal(await text('#history'), '');
    assert.equal(await text('#countdown'), '');
    assert.equal(await page.$('[data-active="true"]'), null);
    const spacings = f.reads
      .slice(1)
      .map((time, i) => time - f.reads[i])
      .sort((a, b) => a - b);
    const median = spacings[Math.floor(spacings.length / 2)];
    t.diagnostic('前台读取间隔中位数 ' + Math.round(median) + ' ms');
    assert.ok(median > 590 && median < 910);
    assert.equal(await page.evaluate(() => window.deviceRequests), 0);
    await page.close();
    assert.deepEqual(f.switches, []);
  },
);

test('R2.4 只有点击开关才操作，异步失败可重试，待确认防连击，关闭页不关闭角色', browserTest, async (t) => {
  const f = await display(t);
  const { page, phase, text, flag } = f;
  f.value = state('text', { messages: [sender('合成私密')] });
  await phase('text');
  f.reject = true;
  await page.click('#switch');
  await page.waitForSelector('#notice:not([hidden])');
  await phase('text');
  assert.match(await text('#notice'), /未获确认/);
  assert.doesNotMatch(await text('body'), /private_/);
  assert.equal(await flag('#switch', 'aria-checked'), 'true');
  f.reject = false;
  const approval = Promise.withResolvers();
  f.wait = approval.promise;
  try {
    await page.evaluate(() => {
      document.querySelector('#switch').click();
      document.querySelector('#switch').click();
    });
    await phase('switching');
    assert.equal(await text('#history'), '');
    assert.equal(await page.$eval('#switch', (button) => button.disabled), true);
  } finally {
    approval.resolve();
    f.wait = undefined;
  }
  await phase('off');
  assert.deepEqual(f.switches, [false, false]);
  assert.equal(await flag('#switch', 'aria-checked'), 'false');
  assert.equal(await text('#notice'), '');
  await page.click('#switch');
  await phase('idle');
  assert.equal(await flag('#switch', 'aria-checked'), 'true');
  f.value = state('error', { enabled: false });
  await phase('error');
  assert.match(await text('#connection'), /异常/);
  assert.equal(await flag('#switch', 'aria-checked'), 'false');
  await page.close();
  assert.deepEqual(f.switches, [false, false, true]);
});
async function holdRead(page) {
  await page.evaluate(() => {
    window.holdNext = true;
  });
  await page.waitForFunction(() => typeof window.releaseRead === 'function');
}

async function releaseOld(page) {
  const shown = await page.evaluate(async () => {
    const history = document.querySelector('#history');
    let shown = false;
    const observer = new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes) if (node.textContent.includes('请勿显示')) shown = true;
    });
    observer.observe(history, { childList: true, subtree: true });
    window.releaseRead();
    await new Promise((resolve) => setTimeout(resolve, 70));
    observer.disconnect();
    return shown || history.textContent.includes('请勿显示');
  });
  assert.equal(shown, false);
}

async function assertCleared({ page, text }) {
  assert.equal(await text('#history'), '');
  assert.equal(await text('#countdown'), '');
  assert.equal(await page.$('[data-active="true"]'), null);
  assert.doesNotMatch(await text('body'), /合成私密|请勿显示/);
}

test('R2.4 失焦和隐藏立即清屏停读，返回重读，迟到文字不得覆盖新一轮', browserTest, async (t) => {
  const f = await display(t);
  const { page, phase, text } = f;
  f.value = state('text', { messages: [sender('请勿显示旧消息')] });
  await phase('text');
  await holdRead(page);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await phase('hidden');
  await assertCleared(f);
  const count = f.reads.length;
  await wait(850);
  assert.equal(f.reads.length, count);
  f.value = state('text', { messages: [peer('新轮文字')] });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await phase('text');
  await releaseOld(page);
  assert.equal(await text('#history p'), '新轮文字');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await phase('hidden');
  await assertCleared(f);
  f.value = state('voice', { incoming: true, captions: [peer('合成私密')] });
  await page.evaluate(() => {
    delete document.hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await phase('voice');
  assert.equal(await text('#history p'), '合成私密');
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await phase('hidden');
  await assertCleared(f);
  assert.deepEqual(f.switches, []);
});

test('R2.4 到期和断读清除字幕、倒计时与音频活动，旧响应不能重绘，恢复后只读', browserTest, async (t) => {
  const f = await display(t);
  const { page, phase, text } = f;
  f.lifetime = 1140;
  f.value = state('voice', { incoming: true, outgoing: true, captions: [peer('请勿显示上轮字幕')] });
  await phase('voice');
  assert.match(await text('#countdown'), /剩余 \d+ 秒/);
  assert.equal((await page.$$('[data-active="true"]')).length, 2);
  await holdRead(page);
  await phase('ended');
  await assertCleared(f);
  await releaseOld(page);
  await assertCleared(f);
  f.value = state('text', { messages: [sender('请勿显示超时内容')] });
  await phase('text');
  await holdRead(page);
  f.failed = true;
  await phase('offline');
  await assertCleared(f);
  await releaseOld(page);
  assert.equal(await page.$eval('#switch', (button) => button.disabled), true);
  assert.doesNotMatch(await text('body'), /private_/);
  f.failed = false;
  f.value = state('idle');
  await phase('idle');
  assert.equal(await page.$eval('#switch', (button) => button.disabled), false);
  await assertCleared(f);
  assert.deepEqual(f.switches, []);
});
async function checkLayout(page, sizes, { fit = false } = {}) {
  for (const [width, height] of sizes) {
    await page.setViewport({ width, height });
    const box = await page.evaluate(() => {
      const root = document.documentElement;
      const button = document.querySelector('#switch').getBoundingClientRect();
      const history = document.querySelector('#history');
      return {
        width: root.scrollWidth,
        height: root.scrollHeight,
        switchOK:
          button.left >= 0 &&
          button.right <= innerWidth &&
          button.height >= 42 &&
          button.bottom <= innerHeight,
        rowsOK: history.hidden || (history.clientWidth >= history.scrollWidth && history.clientHeight > 80),
      };
    });
    const context = width + '×' + height + ' ' + JSON.stringify(box);
    assert.ok(box.width <= width, context);
    assert.ok(box.switchOK, context);
    assert.ok(box.rowsOK, context);
    if (fit) assert.ok(box.height <= height + 1, context);
  }
}

test('R2.4 投屏短屏与长字幕布局，内容区独立滚动，保持无变化的已读位置', browserTest, async (t) => {
  const f = await display(t);
  const { page, phase } = f;
  const captions = Array.from({ length: 8 }, (_, i) =>
    i % 2 ? peer('小屿回答。') : sender('合成'.repeat(80) + 'x'.repeat(170)),
  );
  f.value = state('voice', { incoming: true, outgoing: true, captions });
  await phase('voice');
  await checkLayout(
    page,
    [
      [1024, 640],
      [1280, 720],
      [1366, 768],
      [1440, 900],
    ],
    { fit: true },
  );
  await page.$eval('#history', (node) => {
    node.scrollTop = 0;
  });
  await wait(900);
  assert.equal(await page.$eval('#history', (node) => node.scrollTop), 0);
  f.value = state('voice', { captions: [...captions, peer('本轮最新字幕')] });
  await page.waitForFunction(() => document.querySelector('#history').childElementCount === 9);
  assert.ok(
    await page.$eval('#history', (node) => node.scrollHeight - node.scrollTop <= node.clientHeight + 1),
  );
  await checkLayout(page, [
    [320, 730],
    [390, 844],
    [820, 920],
  ]);
  assert.deepEqual(f.switches, []);
});

test('R2.4 单文件候选无外部请求，支持接收开关与五种合成场景', browserTest, async (t) => {
  const f = await display(t, { offline: true });
  const { page, text, phase } = f;
  const choose = (n) => page.click('nav [data-demo="' + n + '"]');
  assert.equal(await text('nav b'), '离线预览 · 合成内容');
  assert.equal(await text('#channel'), '声网 RTM 文字 · 模型由眼镜选择');
  assert.equal((await page.$$('#history p')).length, 2);
  await page.click('#switch');
  await phase('off');
  assert.equal((await page.$$('nav button:disabled')).length, 5);
  await assertCleared(f);
  await page.click('#switch');
  await phase('idle');
  await choose(1);
  await phase('unread');
  assert.equal(await text('#history'), '');
  assert.match(await text('#countdown'), /剩余/);
  await phase('writing');
  assert.equal((await page.$$('#history p')).length, 1);
  await phase('text');
  assert.equal((await page.$$('#history p')).length, 2);
  await choose(2);
  await phase('invited');
  assert.equal(await text('#history'), '');
  await phase('joining');
  await phase('voice');
  assert.equal(await text('#channel'), '声网 RTC 语聊 · 模型由眼镜选择');
  await page.waitForFunction(() => document.querySelectorAll('#history p').length === 2);
  assert.equal((await page.$$('[data-active="true"]')).length, 2);
  await checkLayout(page, [
    [320, 740],
    [390, 844],
    [820, 920],
    [1024, 640],
    [1280, 720],
    [1440, 900],
  ]);
  await choose(3);
  await phase('ended');
  await assertCleared(f);
  await choose(4);
  await phase('error');
  await assertCleared(f);
  await choose(0);
  await phase('idle');
  assert.deepEqual(f.switches, []);
});

// Observe the fixture's actual call list and accepted state. Waiting for a
// parallel "entered" or "applied" signal can hang if that signal is missed.
async function waitForFixture(ready, message) {
  const deadline = performance.now() + 3000;
  while (!ready()) {
    if (performance.now() >= deadline) assert.fail(message);
    await wait(10);
  }
}

test('R2.4 短延迟不闪空，旧读不能撤销关停，失焦时完成的开关在返回后重读', browserTest, async (t) => {
  const f = await display(t);
  const { page, phase, text, flag } = f;
  f.value = state('text', { messages: [sender('请勿显示已关闭的对话')] });
  await phase('text');
  await holdRead(page);
  await wait(230);
  assert.equal(await text('#history p'), '请勿显示已关闭的对话');
  await page.click('#switch');
  await phase('off');
  await releaseOld(page);
  await assertCleared(f);
  assert.equal(await flag('#switch', 'aria-checked'), 'false');
  const approval = Promise.withResolvers();
  f.wait = approval.promise;
  try {
    await page.click('#switch');
    await phase('switching');
    await waitForFixture(() => f.switches.length >= 2, '重新开启的请求未到达接收端');
    assert.deepEqual(f.switches, [false, true]);
    assert.equal(f.value.enabled, false);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await phase('hidden');
  } finally {
    approval.resolve();
    f.wait = undefined;
  }
  await waitForFixture(() => f.value.enabled, '失焦后接收端未完成开启');
  await assertCleared(f);
  assert.equal(await text('#toggle-state'), '未确认');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await phase('idle');
  assert.equal(await flag('#switch', 'aria-checked'), 'true');
  assert.deepEqual(f.switches, [false, true]);
});

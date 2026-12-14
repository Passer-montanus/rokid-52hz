import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import puppeteer from 'puppeteer-core';
import { startStagePeer } from '../mac/stage-peer.mjs';
import { startJingyuAgora } from '../server/jingyu-main.mjs';

const chrome = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium-browser',
].find(existsSync);
const opts = { skip: !chrome && '需要本机 Chromium 或 Chrome', timeout: 35000 };
const profile = '/api/whale',
  chat = '/api/encounter',
  media = chat + '/media',
  receiving = chat + '/receiving';
const match = '/api/nearby/match',
  current = '/api/nearby/current',
  presence = '/api/nearby/presence';
const days = Array.from({ length: 7 }, (_, i) => ({
  date: '2024-03-0' + (i + 1),
  restingBpm: 62,
  sleepHours: 7,
  steps: 8333,
}));

// Exercise the shipping document, renderer and new server interfaces together.
// No private browser profile, physical media, sender credentials in Chromium,
// remote endpoint, or source-level test switch in the product.
async function setup(t, { onboarded = true, intercept } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'jingyu-stage-peer-'));
  const sender = randomUUID(),
    peerToken = randomUUID();
  let app,
    peer,
    browser,
    page,
    offset = 0;
  const errors = [],
    events = [],
    network = [];
  t.after(async () => {
    try {
      await browser?.close();
      await peer?.close();
      await app?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    assert.deepEqual(errors, []);
    assert.ok(
      network.every((path) => !path.includes('agora-sdk') && !path.includes('configuration')),
    );
    assert.ok(
      events.every(
        ([role, , path]) =>
          role !== 'peer' ||
          [profile, current, presence, chat, receiving, media, chat + '/play'].includes(path),
      ),
    );
  });
  app = await startJingyuAgora({
    env: { JINGYU_SENDER_TOKEN: sender, JINGYU_PEER_TOKEN: peerToken, JINGYU_BIND_LAN: '0' },
    publicReplay: { sender: days, peer: days },
    stageWearable: true,
    stageLocal: true,
    now: () => Date.now() + offset,
  });
  app.server.prependListener('request', (req) => {
    events.push([
      req.headers.authorization === 'Bearer ' + sender ? 'sender' : 'peer',
      req.method,
      req.url,
    ]);
  });
  const calls = (path, method = 'POST', role = 'peer') =>
    events.filter(([r, m, p]) => r === role && m === method && p === path).length;
  async function call(path, body, token = sender) {
    const result = await fetch(app.origin + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await result.json();
    assert.equal(result.status, 200, path + ' ' + (data.error || ''));
    return data;
  }
  const peerRead = (path) => call(path, undefined, peerToken);
  await call(profile, { preference: 'feminine' });
  if (onboarded) await call(profile, { preference: 'masculine' }, peerToken);
  peer = await startStagePeer({ origin: app.origin, peerToken, mode: 'local' });
  assert.equal(calls(presence), 0);
  assert.deepEqual(await call(match, {}), { state: 'empty' });
  browser = await puppeteer.launch({
    headless: true,
    executablePath: chrome,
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
      '--mute-audio',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    ],
  });
  page = await browser.newPage();
  page.setDefaultTimeout(5000);
  page.on('pageerror', (e) => errors.push(e.message));
  await page.setViewport({ width: 920, height: 640 });
  await page.setRequestInterception(true);
  page.on('request', (r) => {
    const url = new URL(r.url());
    if (url.origin !== peer.url) {
      errors.push(url.protocol);
      return void r.abort();
    }
    network.push(url.pathname);
    if (intercept?.(r, url.pathname)) return;
    void r.continue();
  });
  await page.evaluateOnNewDocument(() => {
    window.AudioContext = class {
      constructor() {
        throw Error('silent');
      }
    };
    window.usedMic = 0;
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      value: () => {
        window.usedMic++;
        throw Error('no_device');
      },
    });
    window.playLog = [];
    window.Audio = class {
      play() {
        window.playLog.push('play');
      }
      pause() {
        window.playLog.push('pause');
      }
      removeAttribute() {}
      load() {}
    };
    window.drawn = [];
    window.seen = new Set();
    const ctx = CanvasRenderingContext2D.prototype,
      clear = ctx.clearRect,
      fill = ctx.fillText;
    ctx.clearRect = function (...args) {
      if (this.canvas.id === 'lens' && args[2] === 480) window.drawn = [];
      return clear.apply(this, args);
    };
    ctx.fillText = function (value, ...args) {
      if (this.canvas.id === 'lens') {
        window.drawn.push(String(value));
        window.seen.add(String(value));
      }
      return fill.call(this, value, ...args);
    };
  });
  const state = () =>
    page.evaluate(() => [
      document.body.dataset.status,
      document.querySelector('#lens').dataset.phase,
      document.querySelector('#lens').dataset.step,
      window.drawn?.join(''),
    ]);
  const phase = async (name, step) => {
    try {
      await page.waitForFunction(
        (name, step) => {
          const lens = document.querySelector('#lens');
          return lens?.dataset.phase === name && (!step || lens.dataset.step === step);
        },
        {},
        name,
        step,
      );
    } catch {
      assert.fail('expected ' + [name, step].join('/') + ', got ' + JSON.stringify(await state()));
    }
  };
  const ink = () => page.evaluate(() => window.drawn.join(''));
  const key = async (code = 'Enter', ms = 0) => {
    if (ms) await delay(ms);
    await page.keyboard.press(code);
  };
  const tap = () => key('Enter', 350);
  const back = () => key('Backspace');
  const focus = () => page.focus('#lens');
  async function open() {
    await page.goto(peer.url);
    await phase(onboarded ? 'ready' : 'intro');
    await focus();
  }
  async function toggle(id, checked) {
    await page.waitForFunction((id) => !document.getElementById(id).disabled, {}, id);
    await page.click('#' + id);
    await page.waitForFunction(
      (id, value) => {
        const input = document.getElementById(id);
        return !input.disabled && input.checked === value;
      },
      {},
      id,
      checked,
    );
    await focus();
  }
  async function pair(allowed = true) {
    const candidate = await call(match, {});
    assert.equal(candidate.state, 'found');
    assert.equal(candidate.canContact, false);
    assert.deepEqual(await call(current), { state: 'empty' });
    assert.equal((await state())[1], 'ready');
    const { matchId } = candidate;
    assert.equal((await call('/api/nearby/confirm', { matchId })).canContact, allowed);
    await phase('interact');
    const same = await ink();
    assert.match(same, /同\s*频\s*了/);
    assert.doesNotMatch(same, /问问|记录|语聊|写信|写一封信|来信/);
    return matchId;
  }
  async function sendLetter(matchId, text = '你好，很高兴认识你！', audio = false) {
    const { draftId } = await call(chat + '/compose', { action: 'prepare', matchId, text });
    assert.equal((await state())[1], 'interact');
    if (audio) {
      // Ten milliseconds of zero-valued, mono 8 kHz PCM. Never use system audio.
      const header = Buffer.from(
        '52494646c400000057415645666d74201000000001000100401f0000803e00000200100064617461a0000000',
        'hex',
      );
      const clip = await fetch(app.origin + chat + '/clip', {
        method: 'POST',
        body: Buffer.concat([header, Buffer.alloc(160)]),
        headers: {
          authorization: 'Bearer ' + sender,
          'content-type': 'audio/wav',
          'x-jingyu-draft': draftId,
        },
      });
      assert.equal(clip.status, 200);
      assert.equal((await clip.json()).ok, true);
    }
    const sent = await call(chat, {
      action: 'deliver',
      matchId,
      draftId,
      clientId: randomUUID(),
      gesture: 'pat',
      ...(audio ? { hasVoice: true } : {}),
    });
    await phase('incomingLetter', 'incoming');
    return sent;
  }
  async function clean() {
    const [seen, usedMic] = await page.evaluate(() => [[...window.seen].join('|'), window.usedMic]);
    assert.doesNotMatch(seen, /模拟|公开样本|测试数据|演示|Demo|调试|声网听写|心动反馈|问问鲸遇/i);
    assert.equal(usedMic, 0);
    assert.ok(!seen.includes(sender) && !seen.includes(peerToken));
    assert.equal(
      await page.evaluate(() => document.documentElement.hasAttribute('data-window')),
      false,
    );
  }
  return {
    page,
    browser,
    peer,
    app,
    events,
    calls,
    call,
    peerRead,
    state,
    phase,
    ink,
    key,
    tap,
    back,
    focus,
    open,
    toggle,
    pair,
    sendLetter,
    clean,
    advance: (ms) => {
      offset += ms;
    },
  };
}

test(
  'M01/M02/M04 另一环回端口的用户链接打开独立顶层镜片，关窗撤回，直接打开也可用',
  opts,
  async (t) => {
    const { browser, peer, app, calls, call, open, page, phase, clean } = await setup(t);
    const source = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        '<a id="peer" href="' + peer.url + '" target="_blank" rel="noopener noreferrer">Open</a>',
      );
    });
    source.listen(0, '127.0.0.1');
    await once(source, 'listening');
    t.after(() => {
      source.close();
      source.closeAllConnections();
    });
    const launcher = await browser.newPage();
    await launcher.goto('http://127.0.0.1:' + source.address().port);
    assert.equal(calls(presence), 0);
    const opened = browser.waitForTarget((target) => target.url() === peer.url + '/', {
      timeout: 4500,
    });
    await launcher.click('#peer');
    const popup = await (await opened).page();
    await popup.bringToFront();
    await popup.waitForSelector('#lens[data-phase=ready]', { timeout: 5000 });
    assert.deepEqual(await popup.evaluate(() => [window.opener, document.referrer]), [null, '']);
    assert.equal((await call(match, {})).state, 'found');
    const removed = new Promise((resolve) => {
      function listener(req, res) {
        if (req.url !== presence) return;
        app.server.off('request', listener);
        res.once('finish', resolve);
      }
      app.server.on('request', listener);
    });
    await popup.close({ runBeforeUnload: true });
    await removed;
    assert.deepEqual(await call(match, {}), { state: 'empty' });
    await page.bringToFront();
    await open();
    await phase('ready');
    await clean();
  },
);

test('M02/M02a/M04/M05 首次独立偏好失败与重试、纵向选择、两屏缩放、鲸名和回访', opts, async (t) => {
  let held,
    submits = 0;
  const { page, open, call, peerRead, phase, state, ink, tap, key, back, focus, clean } =
    await setup(t, {
      onboarded: false,
      intercept(r, path) {
        if (path === profile && r.method() === 'POST' && ++submits === 1) {
          held = r;
          return true;
        }
      },
    });
  await open();
  assert.equal((await call(profile)).settings.preference, 'feminine');
  assert.deepEqual(await peerRead(receiving), { enabled: false });
  await key();
  await phase('preference');
  await key();
  assert.equal(submits, 0);
  const canvas = await page.$('#lens');
  const { x, y } = await canvas.boundingBox();
  await page.mouse.move(x + 150, y + 170);
  await page.mouse.down();
  await page.mouse.move(x + 150, y + 97, { steps: 4 });
  await page.mouse.up();
  await tap();
  await phase('saving');
  await key('Enter', 300);
  assert.equal(submits, 1);
  assert.equal((await peerRead(profile)).settings.onboarded, false);
  assert.deepEqual(JSON.parse(held.postData()), { preference: 'masculine' });
  await held.respond({ status: 400, contentType: 'application/json', body: '{}' });
  await phase('saveError');
  assert.match(await ink(), /你的选择 · 男生/);
  await page.click('[data-height="168"]');
  await tap();
  await phase('welcome');
  assert.match(await ink(), /心动偏好已保存想遇见男生可在设置中修改/);
  assert.equal(submits, 2);
  assert.equal((await peerRead(profile)).settings.preference, 'masculine');
  await tap();
  await phase('ready');
  await key();
  assert.equal((await state())[1], 'ready');
  assert.match(await ink(), /向海而歌/);
  await key('ArrowUp', 260);
  await phase('data');
  assert.match(await ink(), /心率.*睡眠|睡眠.*心率/);
  await tap();
  await phase('frequency');
  assert.match(await ink(), /近 7 日/);
  await key('ArrowLeft');
  assert.match(await ink(), /近 14 日/);
  await key('ArrowLeft');
  assert.match(await ink(), /近 30 日/);
  await key('ArrowRight');
  assert.match(await ink(), /近 14 日/);
  const box = await canvas.boundingBox();
  await page.mouse.move(box.x + 140, box.y + 70);
  await page.mouse.down();
  await page.mouse.move(box.x + 200, box.y + 70, { steps: 6 });
  await page.mouse.up();
  assert.match(await ink(), /近 10 日/);
  await page.click('[data-height="352"]');
  assert.match(await ink(), /近 10 日/);
  await page.click('#lens', { count: 2, delay: 40 });
  await phase('data');
  await back();
  await phase('ready');
  await key('ArrowDown');
  await phase('settings');
  assert.match(await ink(), /我的资料.*心动设置.*语音模型.*网络自检/);
  await tap();
  await phase('profile');
  await tap();
  await phase('peerNotice');
  await tap();
  await phase('peerName');
  await page.keyboard.type('Ocean');
  await tap();
  await phase('review');
  assert.notEqual((await peerRead(profile)).settings.userId, 'Ocean');
  await tap();
  await phase('profile');
  assert.equal((await peerRead(profile)).settings.userId, 'Ocean');
  assert.notEqual((await call(profile)).settings.userId, 'Ocean');
  assert.equal((await call(profile)).settings.preference, 'feminine');
  await back();
  await phase('settings');
  await key('ArrowDown');
  await tap();
  await phase('heartSettings');
  await back();
  await key('ArrowDown');
  await tap();
  await phase('modelError');
  assert.match(await ink(), /模型暂不可用/);
  await back();
  await key('ArrowDown');
  await tap();
  await phase('probeResult');
  assert.match(await ink(), /连接正常/);
  await page.click('#power');
  await phase('closed');
  await page.click('#power');
  await phase('ready');
  await focus();
  await tap();
  await phase('search');
  await back();
  await phase('ready');
  assert.equal((await peerRead(profile)).settings.userId, 'Ocean');
  await clean();
});

test(
  'M01/M04/M06/M07/M09 对方调频、可见、切焦、单录、挂起及断网，发起者确认后自动同频',
  opts,
  async (t) => {
    const { open, page, phase, toggle, ink, pair, calls, call, peerRead, clean, focus, key } =
      await setup(t);
    await open();
    const withdraw = async (stop) => {
      const receipt = page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === presence &&
          r.request().method() === 'POST' &&
          JSON.parse(r.request().postData()).online === false,
      );
      await stop();
      assert.equal((await receipt).status(), 200);
      assert.deepEqual(await call(match, {}), { state: 'empty' });
    };
    const hz = async (value) => {
      await page.$eval(
        '#frequency',
        (input, value) => {
          input.value = String(value);
          input.dispatchEvent(new Event('input'));
          input.dispatchEvent(new Event('change'));
        },
        value,
      );
      await page.waitForFunction(
        (value) =>
          !document.querySelector('#frequency').disabled &&
          document.querySelector('#hz').textContent === value.toFixed(1) + ' Hz',
        {},
        value,
      );
      assert.equal((await peerRead(profile)).portrait.frequencyHz, value);
    };
    const orig = (await peerRead(profile)).portrait.frequencyHz;
    const a = (await call(profile)).portrait.frequencyHz;
    await hz(47);
    assert.deepEqual(await call(match, {}), { state: 'empty' });
    await hz(51.8);
    assert.equal((await call(profile)).portrait.frequencyHz, a);
    await toggle('visible', false);
    await page.reload();
    await phase('ready');
    assert.equal(await page.$eval('#visible', (input) => input.checked), false);
    assert.equal(await page.$eval('#hz', (label) => label.textContent), '51.8 Hz');
    assert.deepEqual(await call(match, {}), { state: 'empty' });
    await page.click('#auto');
    await page.waitForFunction(
      (orig) => document.querySelector('#hz').textContent === orig.toFixed(1) + ' Hz',
      {},
      orig,
    );
    assert.deepEqual(await call(match, {}), { state: 'empty' });
    await toggle('visible', true);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await pair(false);
    await focus();
    await key('ArrowUp', 230);
    await key('Enter');
    assert.match(await ink(), /同 频 了/);
    assert.equal(calls(chat, 'GET'), 0);
    assert.equal(calls(chat), 0);
    await page.click('#project');
    for (const height of [352, 168]) {
      if (height === 168) {
        await key('Escape');
        await page.click('[data-height="168"]');
        await page.click('#project');
      }
      const layout = await page.evaluate(() => {
        const rect = document.querySelector('#lens').getBoundingClientRect();
        return [
          document.body.innerText.trim(),
          rect.width / rect.height,
          rect.width <= innerWidth && rect.height <= innerHeight + 0.01,
        ];
      });
      assert.equal(layout[0], '');
      assert.ok(Math.abs(layout[1] - 480 / height) < 0.001);
      assert.equal(layout[2], true);
    }
    await withdraw(() => page.evaluate(() => document.dispatchEvent(new Event('freeze'))));
    await phase('closed');
    const closedCount = calls(presence);
    await delay(3100);
    assert.equal(calls(presence), closedCount);
    await page.evaluate(() => document.dispatchEvent(new Event('resume')));
    await phase('ready');
    assert.equal(await page.evaluate(() => document.body.innerText.trim()), '');
    await key('Escape');
    await withdraw(() => page.evaluate(() => window.dispatchEvent(new Event('offline'))));
    await phase('peerNotice');
    assert.match(await ink(), /网络连接中断/);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await phase('ready');
    await withdraw(() => page.click('#power'));
    await phase('closed');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await phase('closed');
    assert.deepEqual(await call(match, {}), { state: 'empty' });
    await clean();
  },
);

test(
  'M03/M08/M10/M12 真正送达后小鲸衔信缩为未读点，单独收下后才读、预览后才回信，退出不重放',
  opts,
  async (t) => {
    const { open, page, pair, toggle, phase, ink, sendLetter, tap, key, back, call, calls, clean } =
      await setup(t);
    await open();
    await toggle('receiving', true);
    const id = await pair();
    const text = '你好，很高兴认识你！';
    await sendLetter(id, text);
    const dot = () =>
      page.evaluate(() => {
        const data = document
          .querySelector('#lens')
          .getContext('2d')
          .getImageData(447, 22, 9, 9).data;
        return data.some((v, i) => i % 4 === 1 && v > 60);
      });
    assert.equal(await dot(), false);
    await delay(4900);
    assert.equal(await dot(), true);
    assert.equal((await call(chat)).status, 'unread');
    assert.equal(calls(chat), 0);
    assert.equal(calls(chat + '/play'), 0);
    assert.doesNotMatch(await ink(), /收下|婉拒|认识你|拍一拍/);
    await key();
    await phase('incomingLetter', 'choice');
    assert.match(await ink(), /收下婉拒/);
    await page.click('#lens', { count: 2, delay: 35 });
    await phase('incomingLetter', 'badge');
    assert.equal((await call(chat)).status, 'unread');
    await tap();
    await phase('incomingLetter', 'choice');
    assert.equal(await page.evaluate((text) => window.seen.has(text), text), false);
    await tap();
    await phase('peerLetter');
    assert.match(await ink(), /很高兴认识你/);
    assert.equal((await call(chat)).messages.length, 1);
    await tap();
    await phase('peerReply');
    await page.keyboard.type('See you!');
    await tap();
    await phase('peerReview');
    assert.equal((await call(chat)).messages.length, 1);
    await back();
    await phase('peerReply');
    assert.equal(await page.$eval('#entry', (input) => input.value), 'See you!');
    await tap();
    await phase('peerReview');
    await tap();
    await phase('peerLetter');
    const result = await call(chat);
    assert.equal(result.messages.length, 2);
    assert.equal(result.messages[1].from, 'peer');
    assert.equal(result.messages[1].text, 'See you!');
    assert.equal(calls(chat), 2);
    await back();
    await phase('peerFolded');
    await back();
    await phase('ending');
    assert.equal((await call(chat)).status, 'ended');
    assert.equal(await ink(), '');
    await key();
    await phase('ready');
    assert.equal((await call(current)).state, 'empty');
    assert.equal(await page.$eval('#entry', (input) => input.value), '');
    assert.equal(calls(media), 0);
    await clean();
  },
);

test('M03/M10/M11 婉拒来信和语聊、关闭接收后再开，不会代同意或重放', opts, async (t) => {
  const { open, toggle, pair, sendLetter, tap, key, phase, call, calls, clean, ink } =
    await setup(t);
  await open();
  await toggle('receiving', true);
  await sendLetter(await pair());
  await tap();
  await phase('incomingLetter', 'choice');
  await key('ArrowDown');
  await tap();
  await phase('incomingLetter', 'dismiss');
  assert.equal((await call(chat)).status, 'declined');
  assert.equal(await ink(), '');
  await phase('ready');
  const invite = async (matchId) => {
    await call(chat, { matchId, action: 'invite', kind: 'voice' });
    await phase('incomingCall', 'choice');
    assert.match(await ink(), /收到语聊邀请同意婉拒/);
    assert.equal((await call(chat)).status, 'pending');
  };
  await invite(await pair());
  await key('ArrowUp', 310);
  await tap();
  await phase('ending');
  assert.equal((await call(chat)).status, 'declined');
  await phase('ready');
  const id = await pair();
  await invite(id);
  await toggle('receiving', false);
  await phase('interact');
  const now = await call(current);
  assert.equal(now.matchId, id);
  assert.equal(now.canContact, false);
  await toggle('receiving', true);
  await phase('interact');
  assert.notEqual((await call(chat)).status, 'pending');
  assert.equal(calls(media), 0);
  await clean();
});

test(
  'M11/M12 短屏 stageLocal 直接接听，双方仍逐次点按加入，许可后不启麦、不报接通、挂断清场',
  opts,
  async (t) => {
    const { open, page, phase, toggle, pair, tap, back, key, ink, call, calls, clean } =
      await setup(t);
    await open();
    await page.click('[data-height="168"]');
    await toggle('receiving', true);
    const matchId = await pair();
    const { id } = await call(chat, { action: 'invite', kind: 'voice', matchId });
    await phase('incomingCall', 'choice');
    assert.match(await ink(), /收到语聊邀请同意婉拒/);
    assert.equal(calls(chat), 0);
    await tap();
    await phase('incomingCall', 'accepted');
    assert.match(await ink(), /已同意 · 麦克风已关加入语聊/);
    await key();
    assert.equal((await call(chat)).status, 'accepted');
    assert.equal(calls(media), 0);
    assert.equal(calls(media, 'POST', 'sender'), 0);
    await tap();
    await phase('incomingCall', 'local');
    assert.equal(calls(media), 1);
    assert.equal(calls(media, 'POST', 'sender'), 0);
    assert.deepEqual(await call(media, { id }), { mode: 'local' });
    assert.equal(calls(media, 'POST', 'sender'), 1);
    await tap();
    await tap();
    assert.equal(calls(media), 1);
    assert.match(await ink(), /语聊未接通麦克风已关/);
    assert.doesNotMatch(
      await page.evaluate(() => [...window.seen].join('')),
      /正在语聊|已接通|已开麦|麦克风已开|\d\d:\d\d/,
    );
    assert.deepEqual(await page.evaluate(() => window.playLog), []);
    await back();
    await phase('ending');
    assert.equal(await ink(), '');
    assert.equal((await call(chat)).status, 'ended');
    await phase('ready');
    assert.match(await ink(), /向海而歌/);
    await clean();
  },
);

test('M10/M12 合成原声仅点按后读取，收起立即停播，过期后清除未送出的回复', opts, async (t) => {
  const {
    open,
    pair,
    page,
    toggle,
    sendLetter,
    phase,
    tap,
    back,
    key,
    ink,
    call,
    calls,
    advance,
    clean,
  } = await setup(t);
  await open();
  await toggle('receiving', true);
  await page.click('[data-height="168"]');
  await sendLetter(await pair(), '你好，很高兴认识你！', true);
  await tap();
  await phase('incomingLetter', 'choice');
  assert.doesNotMatch(await ink(), /认识你|播放原声/);
  await tap();
  await phase('peerLetter');
  assert.match(await ink(), /认识你！播放原声/);
  assert.equal(calls(chat + '/play'), 0);
  await tap();
  await page.waitForFunction(() => window.drawn.includes('停止播放'));
  assert.deepEqual(await page.evaluate(() => window.playLog), ['play']);
  assert.equal(calls(chat + '/play'), 1);
  await back();
  await phase('peerFolded');
  assert.deepEqual(await page.evaluate(() => window.playLog), ['play', 'pause']);
  await tap();
  await phase('peerLetter');
  await key('ArrowDown');
  await tap();
  await phase('peerReply');
  await page.keyboard.type('Still private');
  advance(31000);
  await phase('peerNotice');
  assert.match(await ink(), /已过期/);
  assert.equal((await call(chat)).status, 'expired');
  assert.equal(calls(chat), 1);
  assert.equal(await page.$eval('#entry', (el) => el.value), '');
  await tap();
  await phase('ready');
  assert.equal(calls(chat + '/play'), 1);
  await clean();
});

test('M04/M09/M12 关闭重开后丢弃上一个窗口迟到的同频结果', opts, async (t) => {
  const { page, call, open, phase, ink, calls, clean } = await setup(t);
  await open();
  await page.evaluate(() => {
    const send = window.fetch;
    window.fetch = async (...params) => {
      const response = await send(...params);
      if (params[0] !== '/api/nearby/current' || window.releaseOld) return response;
      const value = await response.clone().json();
      if (value.state !== 'found') return response;
      // Deliberately emulate a transport which has already read the bytes and
      // cannot cancel the final delivery after the visit has been destroyed.
      await new Promise((resolve) => {
        window.releaseOld = resolve;
      });
      window.deliveredOld = true;
      return new Response(JSON.stringify(value), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };
  });
  const { matchId } = await call(match, {});
  await call('/api/nearby/confirm', { matchId });
  await page.waitForFunction(() => !!window.releaseOld);
  await page.click('#power');
  await phase('closed');
  await page.click('#power');
  await phase('ready');
  await page.evaluate(() => window.releaseOld());
  await page.waitForFunction(() => window.deliveredOld);
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  assert.match(await ink(), /向海而歌/);
  assert.equal(await page.evaluate(() => window.seen.has('同 频 了')), false);
  assert.equal(calls(chat, 'GET'), 0);
  assert.equal((await call(current)).state, 'empty');
  await clean();
});

for (const [choice, label] of [
  ['any', '性别不限'],
  ['feminine', '想遇见女生'],
]) {
  test('M02 ' + label + '仅需一次保存，打断首次开场并重开不会跳过偏好', opts, async (t) => {
    const { page, open, key, phase, ink, tap, calls, peerRead, clean } = await setup(t, {
      onboarded: false,
    });
    await open();
    await page.click('#power');
    await phase('closed');
    await page.click('#power');
    await phase('intro');
    await key();
    await phase('preference');
    if (choice === 'feminine') await key('ArrowDown');
    assert.equal(calls(profile), 0);
    await tap();
    await phase('welcome');
    assert.equal(await ink(), '心动偏好已保存' + label + '可在设置中修改');
    assert.equal((await peerRead(profile)).settings.preference, choice);
    assert.equal(calls(profile), 1);
    await clean();
  });
}

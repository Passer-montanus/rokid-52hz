import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { stage, tempRoot } from './v03-fixture.mjs';
import { localChromium, safePage, browserTest } from './v03-chromium.mjs';
import { findInk, inkAsset } from '../mac/ink-source.mjs';
import { syntheticShot } from '../mac/web/scenes.mjs';
import { buildDevice } from '../scripts/stage/device.mjs';

const inkRoot = await findInk(process.env.INK_WEB_DIST);
const settings = {
  ...browserTest,
  skip: browserTest.skip || (!inkRoot && '需设置 INK_WEB_DIST 为 Ink Web SDK 目录'),
};
const entry = 'pages/meet/index.ink';

async function boot(t, browser, s, height, { still = false, wifi = false } = {}) {
  const built = await buildDevice({ root: await tempRoot(t), origin: s.wearer });
  const unzip = (...args) =>
    execFileSync('/usr/bin/unzip', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const files = {};
  for (const file of unzip('-Z1', built.path).trim().split('\n')) {
    if (file.startsWith('META-INF/') || !/\.(?:js|ink|json)$/.test(file)) continue;
    files[file] = unzip('-p', built.path, file);
  }
  // Replace just the throwaway authorization value in the in-memory test VFS.
  // Observe the existing Ink render callback. No test commands or state are
  // injected into the package itself, the controller or the model.
  files['configuration.js'] = files['configuration.js'].replace(/Bearer [\w-]+/, 'unused');
  assert.ok(files[entry].includes('this.paint();'));
  files[entry] = files[entry].replace(
    'this.paint();',
    'this.paint(); this.postMessage({phase:s.phase,cursor:s.cursor,days:s.daysShown||0,route:s.route||"",retryStill:!!s.tip?.includes("改用单拍"),pulse:!!s.sample?.bpm,steps:Number.isInteger(s.sample?.steps)});',
  );
  const page = await safePage(t, browser, s.wearer, async (path, request) => {
    if (wifi && path === '/api/whale') {
      const data =
        request.method() === 'POST'
          ? await s.api.save(JSON.parse(request.postData()))
          : await s.api.profile();
      const serverAt = Date.now();
      return {
        contentType: 'application/json',
        body: JSON.stringify({ ...data, serverAt, sampledAt: serverAt - 5000 }),
      };
    }
    if (path === '/check')
      return {
        contentType: 'text/html',
        body:
          '<!doctype html><meta charset=utf-8><canvas width=480 height=' + height + '></canvas>',
      };
    if (path.startsWith('/ink/')) {
      const data = await inkAsset(inkRoot, path.slice(5));
      return data
        ? {
            contentType: path.endsWith('.wasm') ? 'application/wasm' : 'text/javascript',
            body: data,
          }
        : { status: 404 };
    }
  });
  await page.goto(s.wearer + '/check');
  await page.evaluate(
    async ({ height, files, session, marker }) => {
      // Count lifetime events without recording any audio.
      const started = new WeakSet(),
        ended = new WeakSet();
      window.contexts = { opened: 0, closed: 0 };
      for (const method of ['resume', 'close']) {
        const native = AudioContext.prototype[method];
        AudioContext.prototype[method] = function (...args) {
          if (method === 'resume' && !started.has(this)) {
            started.add(this);
            window.contexts.opened++;
          }
          if (method === 'close' && started.has(this) && !ended.has(this)) {
            ended.add(this);
            window.contexts.closed++;
          }
          return native.apply(this, args);
        };
      }
      const { createInkView, setInkRequestInterceptor } = await import('/ink/index.js');
      window.events = [];
      window.deviceCalls = 0;
      window.photos = 0;
      window.streamAttempts = 0;
      window.observedPermissions = [];
      window.view = await createInkView({
        canvas: document.querySelector('canvas'),
        width: 480,
        height,
        scaleFactor: 1,
        themeName: 'yodaos-sprite-greenonly',
        permissionChecks: true,
        permissionRequests: true,
        scriptExecution: { timeoutMs: 10000 },
        onMessage: (e) => events.push(e.data),
        hostCapabilities: {
          permissions: {
            request: ({ permissions }) => {
              window.observedPermissions.push(...permissions);
              return permissions.map((name) => ({ name, granted: !!marker && name === 'camera' }));
            },
          },
          media: {
            takePhoto() {
              if (marker) {
                photos++;
                return { data: Uint8Array.from(marker), mimeType: 'image/jpeg' };
              }
              deviceCalls++;
              throw Error('camera_disabled');
            },
            getUserMedia(request) {
              if (marker && request.constraints?.video && !request.constraints.audio) {
                streamAttempts++;
                throw Error('followUnavailable');
              }
              deviceCalls++;
              throw Error('microphone_disabled');
            },
          },
        },
      });
      setInkRequestInterceptor(({ url, headers }) => {
        if (new URL(url, location.origin).origin !== location.origin) return { action: 'block' };
        const rewrite = { ...headers, 'X-View': session };
        for (const key of Object.keys(rewrite))
          if (key.toLowerCase() === 'authorization') delete rewrite[key];
        return { action: 'rewrite', headers: rewrite };
      });
      window.key = (code) => {
        view.focus();
        view.notifyUserInteraction();
        view.dispatchInput('keydown', code);
        view.dispatchInput('keyup', code);
      };
      window.reopen = () =>
        view.openBundle({
          appId: 'jingyu-v03-check',
          files,
          hostOptions: { initialTarget: '_blank', initialFocus: 'focus' },
        });
      window.reopen();
      view.startRendering();
    },
    {
      height,
      files,
      session: s.session,
      marker: still ? Array.from(syntheticShot('moving')) : null,
    },
  );
  const key = (code) => page.evaluate((k) => window.key(k), code);
  async function phase(name, days) {
    try {
      await page.waitForFunction(
        (p, n) => events.at(-1)?.phase === p && (!n || events.at(-1).days === n),
        {},
        name,
        days,
      );
    } catch {
      assert.fail(
        'Ink ' +
          height +
          ' 等待 ' +
          name +
          ' ' +
          (days || '') +
          '，最近状态 ' +
          (await page.evaluate(() => JSON.stringify(events.slice(-7)))),
      );
    }
  }
  return {
    page,
    key,
    phase,
    async done() {
      assert.equal(await page.evaluate(() => window.deviceCalls), 0);
      const requested = await page.evaluate(() => window.observedPermissions);
      if (still) assert.ok(requested.every((name) => name === 'camera'));
      else assert.deepEqual(requested, []);
      await page.evaluate(() => view.destroy());
      await delay(220);
      const { opened, closed } = await page.evaluate(() => window.contexts);
      assert.equal(closed, opened, '卸载时回收全部音频上下文');
      await page.close();
      page.checkLocal();
    },
  };
}

test('v0.3 AIX Wi-Fi 重装首次引导，保留已有偏好，重开和时差下仍有读数', settings, async (t) => {
  const browser = await localChromium(t);
  const clock = Date.now;
  t.mock.method(Date, 'now', () => clock() + 60000);
  const s = await stage(t);
  const before = await s.api.save({ preference: 'feminine' });
  const first = await boot(t, browser, s, 168, { wifi: true });
  await first.phase('intro');
  await first.phase('story');
  await first.phase('preference');
  assert.equal(await first.page.evaluate(() => events.at(-1).cursor), 2);
  await first.key('Enter');
  await first.phase('welcome');
  await first.phase('ready');
  assert.deepEqual((await s.api.profile()).settings, before.settings);
  assert.ok(await first.page.evaluate(() => events.at(-1).pulse && events.at(-1).steps));
  // Reopen the app inside the same Ink host. Destroying the whole host
  // discards its application storage and models a separate installation.
  const again = first;
  await again.page.evaluate(() => {
    events.length = 0;
    window.reopen();
  });
  await again.phase('ready');
  assert.ok(
    await again.page.evaluate(() => events.every((e) => ['boot', 'ready'].includes(e.phase))),
  );
  await again.key('ArrowUp');
  await again.phase('data');
  assert.ok(await again.page.evaluate(() => events.at(-1).pulse && events.at(-1).steps));
  await again.done();
  const reinstall = await boot(t, browser, s, 352, { wifi: true });
  await reinstall.phase('intro');
  await reinstall.done();
});

test('v0.3 AIX 在 Ink Web 的双尺寸首次、回访和频率读数，双击退回上一级', settings, async (t) => {
  const browser = await localChromium(t);
  for (const height of [352, 168]) {
    const s = await stage(t);
    const { page, key, phase, done } = await boot(t, browser, s, height);
    await phase('intro');
    await key('Enter');
    await phase('preference');
    await delay(330);
    await key('Enter');
    await phase('welcome');
    assert.equal((await s.api.profile()).settings.preference, 'any');
    await phase('ready');
    await key('ArrowUp');
    await phase('data');
    await key('Enter');
    await phase('frequency', 7);
    await key('ArrowLeft');
    await phase('frequency', 14);
    await key('ArrowLeft');
    await phase('frequency', 30);
    await key('ArrowRight');
    await phase('frequency', 14);
    await key('Backspace');
    await phase('data');
    await key('Backspace');
    await phase('ready');
    await key('ArrowDown');
    await phase('settings');
    await key('Backspace');
    await phase('ready');
    assert.equal(await page.evaluate(() => events.filter((e) => e.phase === 'welcome').length), 1);
    await done();
    const again = await boot(t, browser, s, height);
    await again.phase('ready');
    assert.equal(
      await again.page.evaluate(() =>
        events.some((e) => ['intro', 'story', 'preference', 'welcome'].includes(e.phase)),
      ),
      false,
    );
    await again.done();
  }
});

test(
  'v0.3 AIX Ink Web 跳过故事和鲸跃中途关闭，已静音与正在播放的上下文均回收',
  settings,
  async (t) => {
    const browser = await localChromium(t);
    for (const height of [168, 352]) {
      const s = await stage(t);
      const first = await boot(t, browser, s, height);
      await first.phase('intro');
      await first.key('Enter');
      await first.phase('preference');
      await delay(230);
      assert.ok(await first.page.evaluate(() => contexts.opened > 0));
      await first.done();
      await s.setup(false);
      const { page, key, phase, done } = await boot(t, browser, s, height);
      await phase('ready');
      await key('Enter');
      await phase('found');
      for (let i = 0; i < 6; i++) {
        await key(i % 2 ? 'ArrowDown' : 'ArrowUp');
        if (i < 5) await delay(145);
      }
      await phase('pair');
      await delay(280);
      assert.ok(
        await page.evaluate(() => contexts.opened >= 2 && contexts.closed < contexts.opened),
      );
      await done();
    }
  },
);

test('v0.3 AIX Ink Web，眼镜单击找人、六次交替滑动、双端同频和无穿透收尾', settings, async (t) => {
  const browser = await localChromium(t);
  for (const height of [352, 168]) {
    const s = await stage(t);
    await s.api.save({ preference: 'any' });
    const { page, key, phase, done } = await boot(t, browser, s, height);
    await phase('ready');
    await s.setup(false);
    await key('Enter');
    await phase('found');
    await delay(280);
    await key('Enter');
    await delay(260);
    await key('Enter');
    await phase('found');
    assert.deepEqual(await s.api.currentNearby(), { state: 'empty' });
    for (let i = 0; i < 6; i++) {
      await key(i % 2 ? 'ArrowDown' : 'ArrowUp');
      await delay(138);
    }
    await phase('pair');
    await phase('interact');
    const round = await s.other('/api/nearby/current');
    assert.equal(round.state, 'found');
    assert.equal(round.canContact, false);
    await delay(300);
    await key('Backspace');
    await phase('ending');
    await key('Enter');
    await key('ArrowDown');
    await phase('ready');
    await delay(300);
    assert.deepEqual(await s.api.currentNearby(), { state: 'empty' });
    assert.equal(
      await page.evaluate(() => events.filter((e) => e.phase === 'found').length >= 1),
      true,
    );
    assert.equal(await page.evaluate(() => events.at(-1).phase), 'ready');
    await done();
  }
});

test('v0.3 AIX Ink Web 仅单拍能力，滑满才允许个人操作，退出清除候选', settings, async (t) => {
  const browser = await localChromium(t);
  const clock = Date.now;
  for (const height of [168, 352]) {
    // Keep the real camera adapter, HTTP upload and service grant. Only
    // the Node service clock leads the independent Ink runtime by a minute.
    const wifi = height === 352;
    if (wifi) t.mock.method(Date, 'now', () => clock() + 60000);
    const s = await stage(t);
    await s.api.save({ preference: 'any' });
    const { page, key, phase, done } = await boot(t, browser, s, height, { still: true, wifi });
    if (wifi) {
      await phase('intro');
      await key('Enter');
      await phase('preference');
      await delay(330);
      await key('Enter');
      await phase('welcome');
    }
    const uploads = [],
      requests = [];
    page.on('request', (r) => {
      const path = new URL(r.url()).pathname;
      if (path === '/api/match') uploads.push(r.headers()['x-jingyu-follow']);
      requests.push(path);
    });
    await phase('ready');
    await key('Enter');
    await page.waitForFunction(() => ['options', 'found'].includes(events.at(-1)?.phase));
    if (await page.evaluate(() => events.at(-1).phase === 'options')) {
      // Some Ink hosts advertise a stream before its adapter is available.
      // A real stream failure must wait for another explicit gesture.
      const stats = await page.evaluate(() => ({
        photos,
        streamAttempts,
        observedPermissions,
        retry: events.at(-1).retryStill,
      }));
      assert.equal(stats.photos, 0, '连续取景失败不能自动拍照');
      assert.equal(stats.retry, true);
      assert.ok(stats.streamAttempts <= 1, '不得重复启用摄像头');
      assert.ok(stats.observedPermissions.every((name) => name === 'camera'));
      await delay(330);
      await key('Enter');
    }
    await phase('found');
    assert.deepEqual(uploads, ['still']);
    assert.equal(await page.evaluate(() => photos), 1);
    assert.equal((await s.api.moment()).current, null);
    await delay(2220); // the normal stream lease has expired, the still is in time
    await key('Enter');
    assert.equal((await s.api.moment()).current, null);
    assert.equal(requests.includes('/api/track/end'), false);
    for (let i = 0; i < 6; i++) {
      await key(i % 2 ? 'ArrowDown' : 'ArrowUp');
      await delay(142);
    }
    await phase('pair');
    await phase('personal');
    const { current } = await s.api.moment();
    assert.equal(current.route, 'personal');
    assert.equal(current.saved, false);
    assert.deepEqual(await s.api.currentNearby(), { state: 'empty' });
    assert.equal(requests.filter((path) => path === '/api/track/end').length, 1);
    assert.equal(requests.includes('/api/track'), false);
    assert.equal(requests.includes('/api/encounter/compose'), false);
    assert.equal(requests.includes('/voice/sessions'), false);
    await delay(300);
    await key('Backspace');
    await phase('ending');
    await phase('ready');
    assert.equal((await s.api.moment()).current, null);
    await done();
  }
});

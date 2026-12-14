import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createLens } from '../agent/pages/meet/lens.js';
import { createLensApi, readRokidName } from '../agent/pages/meet/api.js';
import { rehearsal } from '../lens-preview/rehearsal.mjs';

const config = {
  url: 'https://fixture.invalid',
  role: 'sender',
  synthetic: false,
  authorization: 'Bearer synthetic-lens',
};

function fixture(t, options = {}) {
  const phases = [];
  const r = rehearsal(createLens, {
    mode: 'personal',
    ...options,
    render: (page) => phases.push(page.phase),
  });
  t.after(async () => {
    r.app.hide();
    await r.clock.advance(0);
    assert.equal(r.clock.pending(), 0);
    assert.ok(r.calls.every((call) => call.stopped));
  });
  return { ...r, page: r.app.view, phases };
}

function denied(r) {
  assert.equal(r.page().phase, 'preference');
  assert.equal(r.page().first, true);
  assert.ok(r.calls.every((call) => call.stopped));
}

function account(getProfile) {
  return async () => ({ createOpenAPI: async () => ({ account: { getProfile } }) });
}

for (const replay of [false, true]) {
  const kind = replay ? '公开样本' : '普通档';
  test('R2.6 ' + kind + '未选每次进入优先引导，确认前连账号与模型都不读取', async (t) => {
    const r = fixture(t, { replay, firstVisit: true, modelState: { selected: 'gemini-live' } });
    const { profile, save, voiceModels } = r.api;
    const calls = [];
    r.api.profile = async () => {
      calls.push('read');
      const frame = await profile();
      // A stale choice must not override the server's explicit false.
      if (!frame.settings.onboarded) frame.settings.preference = 'feminine';
      return { ...frame, nameSource: 'generated' };
    };
    r.api.save = async (patch) => {
      calls.push(patch);
      return { ...(await save(patch)), nameSource: 'generated' };
    };
    r.api.voiceModels = async () => {
      calls.push('models');
      return voiceModels();
    };
    r.api.accountName = async () => {
      calls.push('name');
      return null;
    };
    r.api.syncAccount = async () => calls.push('unexpected');
    for (const target of ['home', 'settings', 'solo', 'ask', 'result', 'voiceModel']) {
      await r.jump(target);
      if (target === 'home') {
        assert.equal(r.page().phase, 'intro');
        await r.clock.advance(2000);
        assert.equal(r.page().phase, 'story');
        await r.clock.advance(3000);
      }
      denied(r);
      assert.equal(r.page().cursor, 1);
      await r.clock.advance(10000);
      await r.press('ArrowUp');
      assert.equal(r.page().cursor, 0);
      await r.press('ArrowDown');
      assert.equal(r.page().cursor, 1);
      denied(r);
      await r.press('Backspace');
      assert.equal(r.page().phase, 'hidden');
      assert.equal(r.clock.pending(), 0);
      assert.deepEqual(r.trace, []);
    }
    assert.ok(r.phases.every((phase) => ['boot', 'intro', 'story', 'preference'].includes(phase)));
    assert.deepEqual(calls, Array(6).fill('read'));
    r.app.open();
    await r.clock.advance(0);
    denied(r);
    assert.equal(calls.length, 7);
    await r.select(1);
    assert.equal(r.page().phase, 'welcome');
    assert.deepEqual(calls.slice(7), [{ preference: 'any' }]);
    await r.clock.advance(2000);
    assert.equal(r.page().phase, 'ready');
    assert.deepEqual(calls.slice(7), [{ preference: 'any' }, 'models', 'name']);
    assert.deepEqual(r.trace, []);
    await r.jump('home');
    assert.equal(r.page().phase, 'ready');
    assert.deepEqual(calls.slice(-3), ['read', 'models', 'name']);
  });

  test(
    'R2.6 ' + kind + '确认失败、错值、未确认、超时和迟到均不可进入，轻点重试同一选择',
    async (t) => {
      const r = fixture(t, { replay, firstVisit: true });
      const original = await r.api.profile();
      const history = [];
      const { save } = r.api;
      const late = Promise.withResolvers();
      let signal;
      r.api.save = async (patch, abort) => {
        history.push(patch);
        if (history.length === 1) throw Error('offline');
        if (history.length === 2) return original;
        if (history.length === 3)
          return {
            ...original,
            settings: { ...original.settings, preference: 'masculine', onboarded: true },
          };
        if (history.length === 4) {
          signal = abort;
          return late.promise;
        }
        return save(patch);
      };
      await r.jump('home');
      await r.press('Enter');
      await r.press('ArrowDown');
      for (let i = 0; i < 3; i++) {
        await r.press('Enter');
        assert.equal(r.page().phase, 'saveError');
        assert.equal(r.page().first, true);
      }
      await r.press('Enter');
      assert.equal(r.page().phase, 'saving');
      await r.clock.advance(6200);
      assert.equal(r.page().phase, 'saveError');
      assert.equal(signal.aborted, true);
      late.resolve({
        ...original,
        settings: { ...original.settings, preference: 'feminine', onboarded: true },
      });
      await r.clock.advance(0);
      assert.equal(r.page().phase, 'saveError');
      assert.ok(!r.phases.includes('ready'));
      assert.deepEqual(r.trace, []);
      await r.press('Enter');
      assert.equal(r.page().phase, 'welcome');
      await r.clock.advance(2000);
      assert.equal(r.page().phase, 'ready');
      assert.deepEqual(history, Array(5).fill({ preference: 'feminine' }));
      await r.press('ArrowDown');
      assert.equal(r.page().settings.gender, 'masculine');
    },
  );
}

test('R2.6 离屏与主动返回使旧读写失效，重进重新读取，未知状态可重试', async (t) => {
  const r = fixture(t, { firstVisit: true });
  const original = await r.api.profile();
  const confirmed = {
    ...original,
    settings: { ...original.settings, onboarded: true, preference: 'masculine' },
  };
  const reads = Promise.withResolvers();
  r.api.profile = () => reads.promise;
  r.app.open();
  r.app.hide();
  reads.resolve(confirmed);
  await r.clock.advance(0);
  assert.equal(r.page().phase, 'hidden');
  r.api.profile = async () => ({
    ...original,
    settings: { ...original.settings, onboarded: undefined },
  });
  await r.jump('home');
  assert.equal(r.page().phase, 'bootError');
  r.api.profile = async () => original;
  await r.press('Enter');
  assert.equal(r.page().phase, 'intro');
  await r.press('Enter');
  denied(r);
  for (const mode of ['back', 'hide']) {
    const late = Promise.withResolvers();
    let signal;
    r.api.save = (_, control) => {
      signal = control;
      return late.promise;
    };
    await r.press('Enter');
    if (mode === 'back') await r.press('Backspace');
    else {
      r.app.hide();
      r.app.open();
      await r.clock.advance(0);
    }
    denied(r);
    assert.ok(signal.aborted);
    late.resolve(confirmed);
    await r.clock.advance(0);
    denied(r);
  }
  assert.ok(!r.phases.includes('ready'));
  assert.deepEqual(r.trace, []);
});

test('R2.6 新的未确认标志优先于过期心率，轮询撤回首页与数据页', async (t) => {
  for (const page of ['home', 'data']) {
    const r = fixture(t);
    const first = await r.api.profile();
    await r.jump(page);
    r.api.profile = async () => ({
      ...first,
      sampledAt: first.sampledAt - 5000,
      settings: { ...first.settings, onboarded: false },
    });
    await r.clock.advance(5000);
    denied(r);
    assert.deepEqual(r.trace, []);
  }
});

test('R2.6 仅探测 open 和 userName，缺能力、拒绝、空值、取消都安全返回', async () => {
  const absent = async () => {
    throw Error('unavailable');
  };
  for (const load of [
    absent,
    async () => null,
    async () => ({}),
    async () => ({ createOpenAPI: absent }),
    async () => ({ createOpenAPI: () => ({}) }),
    account(undefined),
    account(absent),
    ...[null, undefined, '', '   ', 123, {}].map((userName) => account(() => ({ userName }))),
  ])
    assert.equal(await readRokidName(undefined, load), null);
  let reads = 0;
  const controller = new AbortController();
  assert.equal(
    await readRokidName(controller.signal, async () => ({
      createOpenAPI() {
        controller.abort();
        return {
          account: {
            getProfile() {
              reads++;
            },
          },
        };
      },
    })),
    null,
  );
  await readRokidName(controller.signal, async () => {
    reads++;
  });
  assert.equal(reads, 0);
  const fields = [];
  const profile = new Proxy(
    { userName: '甲'.repeat(13) },
    {
      get(obj, field) {
        if (field !== 'then') fields.push(field);
        return obj[field];
      },
      ownKeys() {
        throw Error('no enumeration');
      },
    },
  );
  assert.equal(
    await readRokidName(
      undefined,
      account(async () => profile),
    ),
    '甲'.repeat(13),
  );
  assert.deepEqual(fields, ['userName']);
  for (const settings of [
    { ...config, synthetic: true },
    { ...config, role: 'peer' },
  ]) {
    const api = createLensApi(settings, assert.fail);
    assert.equal(api.accountName, undefined);
    assert.equal(api.syncAccount, undefined);
  }
});

test(
  'R2.6 随机环回先确认偏好，再仅传完整昵称，12 码点及跨界字素按服务端回显',
  { timeout: 6000 },
  async (t) => {
    const r = fixture(t, { replay: true, firstVisit: true });
    const state = await r.api.profile();
    state.nameSource = 'generated';
    const names = [
      ['甲'.repeat(13), '甲'.repeat(12)],
      ['乙'.repeat(11) + '🇨🇳尾', '乙'.repeat(11)],
    ];
    const wire = [],
      unexpected = [];
    let index = 0;
    const server = createServer(async (req, res) => {
      try {
        assert.equal(req.socket.remoteAddress, '127.0.0.1');
        assert.equal(req.headers.authorization, config.authorization);
        assert.ok(!Object.keys(req.headers).some((k) => k.startsWith('x-jingyu-')));
        let raw = '';
        req.setEncoding('utf8');
        for await (const chunk of req) raw += chunk;
        const path = req.method + ' ' + req.url;
        wire.push(path);
        if (path === 'GET /api/whale') assert.equal(raw, '');
        else if (path === 'POST /api/whale') {
          assert.deepEqual(JSON.parse(raw), { preference: 'feminine' });
          Object.assign(state.settings, {
            preference: 'feminine',
            gender: 'masculine',
            onboarded: true,
          });
        } else if (path === 'POST /api/whale/account') {
          assert.ok(state.settings.onboarded);
          assert.equal(req.headers['content-type'], 'application/json');
          assert.deepEqual(JSON.parse(raw), { userName: names[index][0] });
          state.nameSource = 'rokid';
          state.settings.userId = names[index][1];
          state.settings.gender = index === 0 ? 'other' : null;
        } else assert.fail(path);
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify(state));
      } catch (error) {
        unexpected.push(error);
        res.writeHead(400);
        res.end('{}');
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const client = createLensApi({ ...config, url: 'http://127.0.0.1:' + server.address().port });
    let loaded, synced;
    const written = Promise.withResolvers();
    Object.assign(r.api, {
      profile: async (signal) => {
        const reply = await client.profile(signal);
        loaded.resolve();
        return reply;
      },
      async save(...args) {
        const result = await client.save(...args);
        written.resolve();
        return result;
      },
      accountName: (signal) =>
        readRokidName(
          signal,
          account(async () => {
            wire.push('getProfile');
            return { userName: names[index][0], privateField: 'should not be sent' };
          }),
        ),
      async syncAccount(name, signal) {
        try {
          return await client.syncAccount(name, signal);
        } finally {
          synced.resolve();
        }
      },
    });
    for (; index < names.length; index++) {
      loaded = Promise.withResolvers();
      synced = Promise.withResolvers();
      r.app.open();
      await loaded.promise;
      await r.clock.advance(0);
      if (!index) {
        assert.equal(r.page().phase, 'intro');
        await r.press('Enter');
        denied(r);
        assert.deepEqual(wire, ['GET /api/whale']);
        await r.select(2);
        await written.promise;
        await r.clock.advance(0);
        assert.equal(r.page().phase, 'welcome');
        await r.clock.advance(2000);
      }
      await synced.promise;
      await r.clock.advance(0);
      assert.deepEqual(unexpected, []);
      assert.equal(r.page().phase, 'ready');
      await r.press('ArrowDown');
      assert.equal(r.page().settings.userId, names[index][1]);
      assert.equal(r.page().settings.gender, state.settings.gender);
      assert.equal(r.page().rows[0].detail, state.settings.userId);
      r.app.hide();
    }
    assert.deepEqual(wire, [
      'GET /api/whale',
      'POST /api/whale',
      'getProfile',
      'POST /api/whale/account',
      'GET /api/whale',
      'getProfile',
      'POST /api/whale/account',
    ]);
    assert.deepEqual(r.trace, []);
  },
);

test('R2.6 自定义名、缺失或未知来源均不读账号；无资料和提交失败保留原名，下次打开重试', async (t) => {
  const r = fixture(t);
  const snapshot = await r.api.profile();
  let read = 0,
    post = 0;
  r.api.profile = async () => structuredClone(snapshot);
  r.api.accountName = async () => {
    read++;
    return '小舟';
  };
  r.api.syncAccount = async () => {
    post++;
    if (post === 1) throw Error('offline');
    if (post === 2) return {};
    return { ...snapshot, nameSource: 'rokid', settings: { ...snapshot.settings, userId: '小舟' } };
  };
  for (const source of ['custom', undefined, 'other']) {
    snapshot.nameSource = source;
    await r.jump('settings');
    assert.equal(r.page().settings.userId, snapshot.settings.userId);
  }
  assert.equal(read, 0);
  snapshot.nameSource = 'generated';
  const retry = r.api.accountName;
  for (const unavailable of [
    undefined,
    async () => {
      throw Error('denied');
    },
    async () => null,
    async () => '   ',
  ]) {
    r.api.accountName = unavailable;
    await r.jump('settings');
    assert.equal(r.page().settings.userId, snapshot.settings.userId);
  }
  assert.equal(post, 0);
  r.api.accountName = retry;
  for (let i = 0; i < 3; i++) {
    await r.jump('settings');
    assert.equal(r.page().settings.userId, i === 2 ? '小舟' : snapshot.settings.userId);
    assert.equal(post, i + 1);
    await r.press('Backspace');
    await r.clock.advance(6000);
    assert.equal(read, i + 1);
  }
});

test('R2.6 在设置中收到昵称回执只更新服务端资料，不移焦、不重开会话', async (t) => {
  const r = fixture(t, { modelState: { selected: 'minimax' } });
  const snapshot = await r.api.profile();
  const late = Promise.withResolvers();
  r.api.profile = async () => ({ ...snapshot, nameSource: 'rokid' });
  r.api.accountName = async () => '昵称原文';
  r.api.syncAccount = () => late.promise;
  await r.jump('settings');
  await r.press('ArrowUp');
  assert.equal(r.page().cursor, 3);
  late.resolve({
    ...snapshot,
    nameSource: 'rokid',
    settings: { ...snapshot.settings, userId: '服务端鲸名', gender: 'other' },
  });
  await r.clock.advance(0);
  assert.equal(r.page().rows[0].detail, '服务端鲸名');
  assert.equal(r.page().rows[2].detail, 'MiniMax');
  assert.equal(r.page().cursor, 3);
  await r.select(0);
  assert.equal(r.page().rows[1].detail, '其他');
  assert.deepEqual(r.trace, []);
});

test('R2.6 读取和提交各阶段超时、离屏、断网或主动改名后忽略迟到回执', async (t) => {
  for (const stage of ['read', 'post'])
    for (const end of ['timeout', 'hide', 'offline', 'rename']) {
      const r = fixture(t, { replay: true });
      const snapshot = await r.api.profile();
      const late = Promise.withResolvers();
      const original = snapshot.settings.userId;
      const stale = {
        ...snapshot,
        nameSource: 'rokid',
        settings: { ...snapshot.settings, userId: '旧回执' },
      };
      let posts = 0,
        signal;
      r.api.profile = async () => ({ ...snapshot, nameSource: 'generated' });
      r.api.accountName = async (s) => {
        signal = s;
        return stage === 'read' ? late.promise : '旧回执';
      };
      r.api.syncAccount = async () => {
        posts++;
        return late.promise;
      };
      await r.jump('home');
      assert.equal(r.page().phase, 'ready');
      assert.equal(signal.aborted, false);
      if (end === 'timeout') await r.clock.advance(4000);
      if (end === 'offline') r.app.offline();
      if (end === 'hide') {
        r.app.hide();
        r.api.accountName = async () => null;
        r.app.open();
        await r.clock.advance(0);
      }
      await r.press('ArrowDown');
      if (end === 'rename') {
        await r.select(0);
        assert.equal(r.page().phase, 'profile');
        await r.select(0);
        assert.equal(r.page().phase, 'id');
        assert.equal(signal.aborted, true);
        await r.press('Enter');
        await r.clock.advance(1300);
        assert.equal(r.page().phase, 'review');
        await r.press('Enter');
        assert.equal(r.page().phase, 'profile');
        assert.equal(r.page().settings.userId, '小海');
      }
      assert.equal(signal.aborted, true);
      late.resolve(stage === 'read' ? '旧回执' : stale);
      await r.clock.advance(0);
      assert.equal(posts, stage === 'read' ? 0 : 1);
      assert.equal(r.page().settings.userId, end === 'rename' ? '小海' : original);
    }
});

test('R2.6 真实请求返回 403 onboarding_required 优先停采、撤回与重选，普通拒绝不伪造门禁', async (t) => {
  for (const method of [
    'position',
    'nearby',
    'match',
    'track',
    'command',
    'compose',
    'encounter',
    'media',
    'syncAccount',
  ]) {
    const r = fixture(t, {
      mode: ['compose', 'encounter', 'media'].includes(method) ? 'nearby' : 'personal',
    });
    const rejected = [];
    const api = createLensApi(config, async (url, opts) => {
      rejected.push([new URL(url).pathname, opts.method]);
      return { ok: false, status: 403, json: async () => ({ error: 'onboarding_required' }) };
    });
    const original = r.api[method];
    r.api[method] = (...args) => {
      if (
        (method === 'position' && args[0].position === null) ||
        (method === 'command' && args[1] === 'discard')
      )
        return original(...args);
      return api[method](...args);
    };
    if (method === 'syncAccount') {
      const raw = await r.api.profile();
      r.api.profile = async () => ({ ...raw, nameSource: 'generated' });
      r.api.accountName = async () => '合成昵称';
      await r.jump('home');
    } else if (method === 'compose') {
      await r.jump('letter');
      await r.press('Enter');
    } else if (method === 'encounter' || method === 'media') {
      await r.jump('invite');
      if (method === 'media') {
        await r.clock.advance(2800);
        assert.equal(r.page().phase, 'approved');
        await r.press('Enter');
      }
    } else {
      await r.jump(method === 'command' ? 'record' : 'result');
      await r.clock.advance(1400);
    }
    assert.equal(rejected.length, 1, method);
    assert.equal(r.page().phase, 'preference', method);
    denied(r);
    if (['position', 'nearby'].includes(method)) assert.ok(!r.trace.includes('camera'));
    if (r.trace.includes('position') || method === 'position')
      assert.ok(r.trace.includes('withdraw'));
    if (r.trace.includes('camera'))
      assert.equal(r.trace.filter((v) => v === 'stopCamera').length, 1);
    await r.clock.advance(90000);
    denied(r);
    assert.equal(r.clock.pending(), 0);
  }
  const r = fixture(t);
  r.api.nearby = createLensApi(config, async () => ({
    ok: false,
    status: 403,
    json: async () => ({ error: 'origin' }),
  })).nearby;
  await r.jump('result');
  assert.equal(r.page().phase, 'options');
  assert.ok(!r.trace.includes('camera'));
});

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import test from 'node:test';
import { createLensApi } from '../agent/pages/meet/api.js';
import { createLens } from '../agent/pages/meet/lens.js';
import { readProfile, readRoute } from '../agent/pages/meet/model.js';
import { rehearsal } from '../lens-preview/rehearsal.mjs';

// Only an ephemeral IPv4 loopback listener and generated in-memory responses.
// Use the actual sender transport to catch mismatches hidden by method mocks.
test(
  'R2.4 / R2.5 随机环回验证原四字段、模型读写、两种匹配请求体与离开前台后 HTTP 迟到授权的撤销',
  { timeout: 8000 },
  async (t) => {
    const ready = Promise.withResolvers(),
      candidate = Promise.withResolvers(),
      matched = Promise.withResolvers();
    const r = fixture(t, {
      render(page) {
        if (page.phase === 'ready') ready.resolve();
        if (page.phase === 'found') candidate.resolve();
        if (page.phase === 'interact') matched.resolve();
      },
    });
    const mock = { ...r.api };
    const second = Promise.withResolvers(),
      release = Promise.withResolvers();
    const commands = [Promise.withResolvers(), Promise.withResolvers()];
    const requests = [],
      rejected = [];
    let count = 0,
      selected = 'gemini-live';
    const server = createServer(async (req, res) => {
      try {
        let body = '';
        for await (const chunk of req) body += chunk;
        const entry = [req.method, req.url, body];
        requests.push(entry);
        assert.equal(req.headers.authorization, 'Bearer lens-demo-fixture');
        assert.equal(req.socket.remoteAddress, '127.0.0.1');
        assert.deepEqual(
          Object.keys(req.headers).filter((k) => k.startsWith('x-jingyu-')),
          [],
        );
        if (body) assert.equal(req.headers['content-type'], 'application/json');
        let result;
        switch (req.method + ' ' + req.url) {
          case 'GET /voice/model':
            result = { selected, available: ['gemini-live', 'minimax'] };
            break;
          case 'POST /voice/model':
            assert.equal(body, '{"selected":"minimax"}');
            selected = JSON.parse(body).selected;
            result = { selected, available: ['gemini-live', 'minimax'] };
            break;
          case 'GET /api/whale':
            result = await mock.profile();
            break;
          case 'POST /api/whale':
            result = await mock.save(JSON.parse(body));
            break;
          case 'POST /api/nearby/match':
            if (body === '{}') result = await mock.nearby();
            else {
              assert.equal(body, '{"demoPeer":"ai"}');
              result = await mock.demoNearby();
              if (++count === 2) {
                second.resolve(result.matchId);
                await release.promise;
              }
            }
            break;
          case 'POST /api/moment': {
            const { matchId, action } = JSON.parse(body);
            result = await mock.command(matchId, action);
            break;
          }
          default:
            assert.fail('unexpected request ' + req.url);
        }
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
        res.end(JSON.stringify(result));
      } catch (error) {
        rejected.push(error.message);
        res.writeHead(400);
        res.end('{}');
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      release.resolve();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    });
    const { port } = server.address();
    assert.ok(port > 0 && ![8792, 8793].includes(port));
    const config = {
      role: 'sender',
      synthetic: false,
      url: 'http://127.0.0.1:' + port,
      authorization: 'Bearer lens-demo-fixture',
    };
    const client = createLensApi(config);
    assert.equal((await client.voiceModels()).selected, 'gemini-live');
    assert.equal((await client.setVoiceModel('minimax')).selected, 'minimax');
    assert.equal((await client.voiceModels()).selected, 'minimax');
    let index = 0;
    Object.assign(r.api, client, {
      locate: mock.locate,
      command: async (...args) => {
        const ack = await client.command(...args);
        commands[index++].resolve(ack);
        return ack;
      },
    });
    const saved = await client.save({ preference: 'any' });
    assert.equal(saved.demoPeer, 'ai');
    assert.deepEqual(await client.nearby(), { state: 'empty' });
    r.app.open();
    await ready.promise;
    await openPrivateMenu(r);
    assert.deepEqual(r.rowIds(), choice);
    assert.equal(requests.length, 6);
    await r.select(2);
    await candidate.promise;
    assert.equal(r.page().phase, 'found');
    await r.complete();
    await matched.promise;
    assert.deepEqual(r.rowIds(), interaction);
    const first = r.current().matchId;
    await r.press('Backspace');
    await commands[0].promise;
    await finish(r);
    await openPrivateMenu(r);
    await r.select(2);
    const late = await second.promise;
    assert.notEqual(first, late);
    assert.equal(r.page().phase, 'demo');
    r.app.hide();
    release.resolve();
    await commands[1].promise;
    assert.equal(r.page().phase, 'hidden');
    assert.deepEqual(rejected, []);
    assert.equal(r.current(), null);
    assert.equal(r.calls.length, 0);
    assert.deepEqual(requests, [
      ['GET', '/voice/model', ''],
      ['POST', '/voice/model', '{"selected":"minimax"}'],
      ['GET', '/voice/model', ''],
      ['POST', '/api/whale', '{"preference":"any"}'],
      ['POST', '/api/nearby/match', '{}'],
      ['GET', '/api/whale', ''],
      ['POST', '/api/nearby/match', '{"demoPeer":"ai"}'],
      ['POST', '/api/moment', JSON.stringify({ matchId: first, action: 'discard' })],
      ['POST', '/api/nearby/match', '{"demoPeer":"ai"}'],
      ['POST', '/api/moment', JSON.stringify({ matchId: late, action: 'discard' })],
    ]);
    assert.deepEqual(r.trace, ['nearby', 'demo', 'discard', 'demo', 'discard']);
  },
);

const settings = { mode: 'demo', replay: true };
const choice = ['ask', 'find', 'demo'];
const interaction = ['letter', 'invite', 'ask'];
function fixture(t, options = {}) {
  const r = rehearsal(createLens, { ...settings, ...options });
  const page = r.app.view;
  const rowIds = () => page().rows?.map((row) => row.id);
  t.after(async () => {
    r.app.hide();
    await r.clock.advance(0);
    assert.equal(r.clock.pending(), 0);
    assert.ok(r.calls.every((c) => c.stopped));
    assert.deepEqual(page(), { phase: 'hidden' });
  });
  return { ...r, page, rowIds };
}
async function openPrivateMenu(r) {
  assert.equal(r.page().phase, 'ready');
  await r.press('ArrowUp');
  await r.press('ArrowUp');
  assert.equal(r.page().phase, 'choose');
}
async function finish(r) {
  assert.equal(r.page().phase, 'ending');
  await r.clock.advance(1500);
  assert.equal(r.page().phase, 'ready');
}
function retry(r) {
  assert.equal(r.page().phase, 'choose');
  assert.deepEqual(r.rowIds(), choice);
  assert.equal(r.page().cursor, 2);
  assert.ok(r.page().tip);
}
function noSensors(r) {
  assert.deepEqual(
    r.trace.filter((event) =>
      ['locate', 'position', 'withdraw', 'nearby', 'camera', 'match', 'stopCamera'].includes(event),
    ),
    [],
  );
}

test('R2.4 仅真实公开回放档顶层的精确标记可以追加同频演示，旧入口没有对应请求', async (t) => {
  const r = fixture(t);
  const data = await r.api.profile();
  for (const source of ['personal', 'public-replay']) {
    for (const demoPeer of [
      undefined,
      null,
      false,
      true,
      'AI',
      'ai ',
      ['ai'],
      { ai: true },
      'ai',
    ]) {
      const expected = source === 'public-replay' && demoPeer === 'ai';
      r.api.profile = async () => ({
        ...data,
        source,
        demoPeer,
        settings: { ...data.settings, demoPeer: 'ai' },
      });
      await r.jump('choose');
      assert.deepEqual(r.rowIds(), expected ? choice : choice.slice(0, 2));
      assert.equal(r.page().demoPeer, expected ? 'ai' : undefined);
      assert.equal(r.calls.length, 0);
      assert.deepEqual(r.trace, []);
    }
  }
  const legacy = readProfile({ ...data, source: 'simulated' }, r.clock.now(), 'simulated');
  assert.equal(legacy.demoPeer, undefined);
  for (const [role, synthetic] of [
    ['peer', false],
    ['sender', true],
    ['sender', undefined],
  ]) {
    const client = createLensApi({ url: 'http://fixture.invalid', role, synthetic }, assert.fail);
    assert.equal(client.demoNearby, undefined);
  }
});

test('R2.4 档案刷新或保存去掉标记后，受控入口立即恢复两项，标记不写入设置', async (t) => {
  const r = fixture(t);
  const profile = r.api.profile;
  const plain = async () => {
    const { demoPeer, ...data } = await profile();
    return data;
  };
  await r.jump('home');
  r.api.profile = plain;
  await r.clock.advance(5000);
  await openPrivateMenu(r);
  assert.deepEqual(r.rowIds(), choice.slice(0, 2));
  r.api.profile = profile;
  await r.jump('gender');
  const save = r.api.save;
  r.api.save = async (patch) => {
    assert.deepEqual(patch, { gender: 'other' });
    await save(patch);
    return plain();
  };
  await r.select(3);
  assert.equal(r.page().phase, 'profile');
  await r.press('Backspace');
  await r.press('Backspace');
  await openPrivateMenu(r);
  assert.deepEqual(r.rowIds(), choice.slice(0, 2));
  await r.jump('gender');
  r.api.save = save;
  await r.select(0);
  await r.press('Backspace');
  await r.press('Backspace');
  await openPrivateMenu(r);
  assert.deepEqual(r.rowIds(), choice);
});

test('R2.4 独立入口上滑一次或下滑两次到第三项，主动轻点只发起候选，重复事件不误触', async (t) => {
  const r = fixture(t);
  for (const path of [['ArrowUp'], ['ArrowDown', 'ArrowDown']]) {
    await r.jump('home');
    await openPrivateMenu(r);
    for (const key of path) await r.press(key);
    assert.equal(r.page().cursor, 2);
    assert.deepEqual(
      r.page().rows.map(({ label }) => label),
      ['问问鲸遇', '寻找同频', '遇见小屿'],
    );
    assert.equal(r.page().rows[2].detail, 'AI 小屿');
    assert.deepEqual(r.trace, []);
    await r.press('Enter');
    r.app.press('Enter', 'tap');
    assert.equal(r.page().phase, 'found');
    await r.complete();
    assert.equal(r.page().phase, 'interact');
    assert.deepEqual(r.rowIds(), interaction);
    assert.deepEqual(r.trace, ['demo']);
    assert.equal(r.current().place, null);
    assert.equal(r.current().hasSnapshot, false);
    assert.equal(r.calls.length, 0);
    assert.equal(r.page().match, undefined);
    assert.equal(r.page().demoPeer, 'ai');
    await r.press('Backspace');
    assert.deepEqual(r.trace, ['demo', 'discard']);
    assert.equal(r.current(), null);
    await finish(r);
  }
});

test('R2.4 仍能独立问询和选择真实寻找，原路径不会携带或继承 AI 演示标记', async (t) => {
  const r = fixture(t);
  await r.jump('result');
  await r.press('Backspace');
  await finish(r);
  await openPrivateMenu(r);
  await r.select(0);
  assert.equal(r.calls.at(-1).options.moment, 'none');
  assert.equal(r.page().demoPeer, undefined);
  assert.deepEqual(r.trace, ['demo', 'discard', 'assistant']);
  await r.press('Backspace');
  await r.press('Enter');
  await r.clock.advance(400);
  assert.equal(r.page().phase, 'found');
  assert.equal(r.page().demoPeer, undefined);
  assert.equal(r.current().route, 'personal');
  assert.deepEqual(r.trace.slice(-6), [
    'locate',
    'position',
    'nearby',
    'camera',
    'match',
    'withdraw',
  ]);
  assert.equal(r.rowIds(), undefined);
  await r.complete();
  assert.deepEqual(r.rowIds(), ['ask', 'save']);
});

test('R2.6 演示匹配遇到偏好失效先重新选择，确认后才可重试', async (t) => {
  const r = fixture(t);
  r.setIssue('noPreference');
  await r.jump('result');
  assert.equal(r.page().phase, 'preference');
  assert.equal(r.page().first, true);
  assert.deepEqual(r.trace, ['demo']);
  await r.jump('reply');
  assert.equal(r.page().phase, 'preference');
  assert.deepEqual(r.trace, []);
  await r.select(1);
  assert.equal(r.page().phase, 'welcome');
  await r.clock.advance(2000);
  assert.equal(r.page().phase, 'ready');
  await r.jump('result');
  assert.equal(r.page().phase, 'interact');
  noSensors(r);
});

test('R2.4 空结果、接收关闭、断网和鉴权错误留在第三项，仍能主动重试', async (t) => {
  const r = fixture(t);
  const match = r.api.demoNearby;
  for (const [error, title] of [
    ['noMatch', '未与小屿同频'],
    ['peerOff', '小屿未开启接收'],
    ['offline', '未连到 Mac'],
    ['private', '设备授权无效'],
    ['timeout', '连接超时'],
  ]) {
    r.setIssue(error);
    r.api.demoNearby = ['offline', 'private', 'timeout'].includes(error)
      ? async () => {
          throw Error(error);
        }
      : match;
    await r.jump('result');
    retry(r);
    assert.equal(r.page().tip, title);
    await r.clock.advance(90000);
    assert.equal(r.calls.length, 0);
    assert.ok(r.trace.length <= 1);
    noSensors(r);
    r.setIssue('');
    r.api.demoNearby = match;
    await r.press('Enter');
    assert.equal(r.page().phase, 'found');
    await r.complete();
    assert.equal(r.page().phase, 'interact');
  }
});

test('R2.4 仅接受本次演示返回的无图、无地名、严格超阈值的可联络授权', async (t) => {
  const r = fixture(t);
  const demo = r.api.demoNearby;
  const grant = await demo();
  const now = r.clock.now();
  assert.throws(() => readRoute(grant, now, 'nearby'), /result/);
  assert.throws(
    () => readRoute({ ...grant, route: 'personal', canContact: false }, now, 'personal'),
    /result/,
  );
  const real = fixture(t, { mode: 'nearby' });
  real.api.nearby = async () => grant;
  await real.jump('result');
  assert.equal(real.page().phase, 'options');
  assert.deepEqual(real.trace, ['locate', 'position', 'discard', 'withdraw']);
  assert.equal(real.calls.length, 0);
  for (const patch of [
    { demoPeer: undefined },
    { demoPeer: true },
    { demoPeer: 'AI' },
    { route: 'personal' },
    { canContact: false },
    { score: 75 },
    { score: 100.1 },
    { appliedThreshold: 100 },
    { score: 101 },
    { expiresAt: now },
    { expiresAt: Infinity },
    { mask: [] },
    { boxes: [] },
    { follow: true },
    { place: '合成区' },
    { position: {} },
    { snapshot: 'sample' },
    { state: 'empty' },
    { state: 'other' },
    { matchId: 'none' },
    { matchId: 'bad id' },
  ]) {
    r.api.demoNearby = async () => ({ ...(await demo()), ...patch });
    await r.jump('result');
    retry(r);
    assert.deepEqual(r.trace, patch.matchId ? ['demo'] : ['demo', 'discard']);
    assert.equal(r.calls.length, 0);
  }
});

test('R2.4 最长 90 秒从本人确认开始计，短授权提前截止，轮询不续期或刷新位置', async (t) => {
  const r = fixture(t);
  const demo = r.api.demoNearby;
  const done = Promise.withResolvers();
  r.api.demoNearby = async () => {
    const grant = await demo();
    await done.promise;
    return { ...grant, expiresAt: r.clock.now() + 300000 };
  };
  await r.jump('result');
  assert.equal(r.page().phase, 'demo');
  await r.clock.advance(1800);
  done.resolve();
  await r.clock.advance(0);
  assert.equal(r.page().phase, 'found');
  const start = r.clock.now();
  await r.complete();
  assert.equal(r.page().phase, 'interact');
  await r.clock.advance(88199 - (r.clock.now() - start));
  assert.equal(r.page().phase, 'interact');
  assert.deepEqual(r.trace, ['demo']);
  await r.clock.advance(1);
  retry(r);
  assert.deepEqual(r.trace, ['demo', 'discard']);
  r.api.demoNearby = async () => ({
    ...(await demo()),
    expiresAt: r.clock.now() + 6 * 230 + 2250 + 1300,
  });
  await r.jump('ask');
  await r.clock.advance(1070);
  retry(r);
  assert.ok(r.calls[0].stopped);
  noSensors(r);
});

test('R2.4 助手仅绑定本轮，无图无位置，收回、错轮或伪造回执立即停麦', async (t) => {
  const r = fixture(t);
  const moment = r.api.moment;
  for (const patch of [
    null,
    { matchId: 'elsewhere' },
    { route: 'personal' },
    { demoPeer: 'unexpected' },
    { place: '合成区' },
    { hasSnapshot: true },
    { score: 0 },
  ]) {
    r.api.moment = async () => ({
      current: patch ? { ...(await moment()).current, ...patch } : null,
    });
    await r.jump('ask');
    const id = r.current().matchId;
    assert.equal(r.page().route, 'nearby');
    assert.equal(r.page().demoPeer, 'ai');
    assert.equal(r.calls[0].purpose, 'assistant');
    assert.deepEqual(r.calls[0].options, { moment: id });
    assert.deepEqual(r.trace, ['demo', 'assistant']);
    await r.clock.advance(900);
    retry(r);
    assert.ok(r.calls[0].stopped);
    assert.deepEqual(r.trace, ['demo', 'assistant', 'discard', 'stopVoice']);
    assert.equal(r.current(), null);
  }
});

test('R2.4 返回、断网、超时及后台均撤销迟到的专用授权，旧请求不能清掉已开始的新轮', async (t) => {
  for (const exit of ['back', 'offline', 'timeout', 'hide', 'new', 'same']) {
    const r = fixture(t);
    const original = r.api.demoNearby,
      command = r.api.command;
    const pending = Promise.withResolvers(),
      released = [];
    r.api.command = (id, action) => {
      released.push([id, action]);
      return command(id, action);
    };
    r.api.demoNearby = () => pending.promise;
    await r.jump('result');
    assert.equal(r.page().phase, 'demo');
    if (exit === 'hide') r.app.hide();
    else if (exit === 'offline') r.app.offline();
    else if (exit === 'timeout') await r.clock.advance(4000);
    else await r.press('Backspace');
    if (['new', 'same'].includes(exit)) {
      r.api.demoNearby = original;
      await openPrivateMenu(r);
      await r.select(2);
      await r.complete();
    }
    const prior = r.page();
    const id = exit === 'same' ? r.current().matchId : 'late-demo';
    pending.resolve({
      state: 'found',
      route: 'nearby',
      demoPeer: 'ai',
      canContact: true,
      score: 80,
      appliedThreshold: 75,
      matchId: id,
      expiresAt: r.clock.now() + 90000,
    });
    await r.clock.advance(0);
    assert.deepEqual(released, exit === 'same' ? [] : [[id, 'discard']]);
    assert.equal(prior, r.page());
    if (exit === 'new' || exit === 'same') assert.equal(r.page().phase, 'interact');
    assert.equal(r.calls.length, 0);
    noSensors(r);
  }
});

test('R2.4 写给小屿的原话需本人核对送出，未读只见预览，接受后才能显示回信', async (t) => {
  const r = fixture(t);
  await r.jump('letter');
  for (const phase of ['questions', 'review', 'tone', 'confirmLetter']) {
    await r.press(phase === 'confirmLetter' ? 'ArrowDown' : 'Enter');
    assert.equal(r.page().phase, phase);
    assert.equal(r.page().demoPeer, 'ai');
    assert.deepEqual(r.trace, ['demo']);
  }
  await r.press('Enter');
  assert.equal(r.page().phase, 'unread');
  assert.deepEqual(r.page().preview, { rating: 'friendly' });
  assert.doesNotMatch(JSON.stringify(r.page()), /公园|开心/);
  await r.clock.advance(2699);
  assert.equal(r.page().phase, 'unread');
  await r.clock.advance(1);
  assert.equal(r.page().phase, 'text');
  assert.equal(r.page().demoPeer, 'ai');
  assert.deepEqual(
    r.page().messages.map((x) => x.from),
    ['sender', 'peer'],
  );
  assert.match(r.page().messages[1].text, /公园/);
  assert.equal(r.page().pages[0].from, 'peer');
  assert.deepEqual(r.trace, ['demo', 'deliver', 'discard']);
  assert.deepEqual(r.calls, []);
  await r.press('Backspace');
  assert.equal(r.trace.at(-1), 'end');
  await finish(r);
});

test('R2.4 小屿同意后仍不开麦，本人加入只领一次媒体，双击挂断并清理心跳', async (t) => {
  const r = fixture(t);
  await r.jump('invite');
  assert.equal(r.page().phase, 'pending');
  await r.clock.advance(2700);
  assert.equal(r.page().phase, 'approved');
  assert.equal(r.page().demoPeer, 'ai');
  await r.clock.advance(12000);
  assert.deepEqual(r.trace, ['demo', 'invite', 'discard']);
  assert.equal(r.calls.length, 0);
  await r.press('Enter');
  r.app.press('Enter', 'tap');
  assert.equal(r.page().phase, 'room');
  assert.equal(r.page().demoPeer, 'ai');
  assert.deepEqual(r.trace, ['demo', 'invite', 'discard', 'peer', 'join']);
  await r.press('Backspace');
  await finish(r);
  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].stopped, true);
  assert.deepEqual(r.trace.slice(-2), ['stopVoice', 'end']);
  assert.equal(r.clock.pending(), 1, 'only profile refresh remains');
});

test('R2.4 邀请恰好到期时取消，截止前已获同意的会话走原有独立心跳', async (t) => {
  for (const remaining of [0, 1]) {
    const r = fixture(t);
    const start = r.api.demoNearby;
    // Six swipes and the leap, one explicit press, then the third heartbeat
    // (2700 ms) would confirm consent. The grant interval excludes its end.
    r.api.demoNearby = async () => ({
      ...(await start()),
      expiresAt: r.clock.now() + 6 * 230 + 2250 + 230 + 2700 + remaining,
    });
    await r.jump('invite');
    await r.clock.advance(2699);
    assert.equal(r.page().phase, 'pending');
    await r.clock.advance(2);
    assert.deepEqual(r.calls, []);
    assert.equal(r.current(), null);
    if (remaining === 0) {
      retry(r);
      assert.ok(r.trace.includes('cancel'));
      assert.equal(r.clock.pending(), 0);
    } else {
      assert.equal(r.page().phase, 'approved');
      await r.clock.advance(5000);
      assert.equal(r.page().phase, 'approved');
      await r.press('Backspace');
      assert.equal(r.trace.at(-1), 'end');
    }
    noSensors(r);
  }
});

test('R2.4 写信期间小屿关闭接收会清稿停麦，撤回后迟到的听写不能发送', async (t) => {
  const r = fixture(t);
  await r.jump('letter');
  await r.press('ArrowDown');
  await r.press('Enter');
  assert.equal(r.page().phase, 'dictate');
  const call = r.calls.at(-1);
  call.cancelReply();
  r.setIssue('peerOff');
  await r.clock.advance(2200);
  retry(r);
  assert.ok(call.stopped);
  const page = r.page();
  call.events.final('已退出的听写');
  assert.equal(r.page(), page);
  assert.doesNotMatch(JSON.stringify(r.page()), /已退出的听写/);
  assert.ok(!r.trace.includes('deliver'));
  noSensors(r);
});

test('R2.4 关闭接收、撤回邀请、批准后退出、后台与旧模拟媒体都不能自动加入', async (t) => {
  for (const reason of ['peerOff', 'cancel', 'approved', 'hide', 'local', 'late']) {
    const r = fixture(t);
    const response = Promise.withResolvers();
    const encounter = r.api.encounter;
    if (reason === 'local' || reason === 'late')
      r.api.encounter = async (body) => {
        const frame = await encounter(body);
        if (body?.action !== 'invite') return frame;
        if (reason === 'local') return { ...frame, mode: 'local' };
        await response.promise;
        return { ...frame, status: 'accepted' };
      };
    await r.jump('invite');
    if (reason === 'peerOff') {
      r.setIssue('peerOff');
      await r.clock.advance(900);
    } else if (reason === 'cancel') await r.press('Backspace');
    else if (reason === 'approved') {
      await r.clock.advance(2700);
      await r.press('Backspace');
    } else if (reason === 'hide' || reason === 'late') {
      r.app.hide();
      response.resolve();
      await r.clock.advance(0);
    }
    if (['cancel', 'approved'].includes(reason)) await finish(r);
    else if (!['hide', 'late'].includes(reason)) retry(r);
    assert.equal(r.calls.length, 0);
    assert.equal(r.trace.includes('join'), false);
    if (reason === 'late' || reason === 'approved') assert.equal(r.trace.at(-1), 'end');
    if (reason === 'cancel' || reason === 'hide') assert.ok(r.trace.includes('cancel'));
    noSensors(r);
  }
});

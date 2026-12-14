import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { AccessToken2 } from 'agora-token/src/AccessToken2.js';
import { createAgoraTransport } from '../server/encounter-agora.mjs';
import { createComposer } from '../server/jingyu-compose.mjs';
import { createEncounter } from '../server/encounter-state.mjs';
import { loginEndpoint } from '../server/encounter-rtm-browser.mjs';
import { agoraEndpoint } from '../agent/lib/agora-aiui/agora.js';

const hex = () => randomBytes(16).toString('hex');
const config = () => ({
  AGORA_RTM_APP_ID: hex(),
  AGORA_RTM_APP_CERTIFICATE: hex(),
  AGORA_RTC_APP_ID: hex(),
  AGORA_RTC_APP_CERTIFICATE: hex(),
  AGORA_WHIP_BASE_URL: 'https://whip.invalid/',
});
const verify = (token, cert) => {
  const parsed = new AccessToken2();
  assert.ok(parsed.from_string(token));
  assert.ok(parsed.verifySignature(cert));
  return parsed;
};
const sender = 'sender',
  peer = 'peer';

function fixture(t) {
  const env = config();
  const clock = { at: Date.now() };
  const now = () => clock.at;
  const links = [],
    wires = [];
  const stub = { auto: true };
  const openPair = async (params) => {
    const link = { ...params, closed: false };
    links.push(link);
    return {
      async publish(role, wire) {
        wires.push({ role, wire });
        if (stub.error) throw Error('simulated-network-failure');
        if (stub.auto) params.receive(role === peer ? sender : peer, wire);
        stub.published?.resolve();
      },
      async close() {
        link.closed = true;
      },
    };
  };
  const transport = createAgoraTransport({ env, now, openPair });
  const server = createEncounter({ bound: true, now, transport });
  server.receiving(peer, { enabled: true });
  t.after(() => server.close());
  const command = (role, body, signal) => server.command(role, body, () => '合成昵称', signal);
  function match() {
    const key = server.beginScan();
    return server.finishScan(key, { state: 'found', score: 97, boxes: [[0, 0, 0.5, 0.5]] }).matchId;
  }
  const invite = (kind = 'text') => command(sender, { action: 'invite', matchId: match(), kind });
  const accept = (id) => command(peer, { action: 'accept', id });
  const send = (id, clientId = 'msg') =>
    command(sender, { action: 'send', id, clientId, text: '合成文本' });
  return {
    env,
    links,
    wires,
    stub,
    server,
    transport,
    command,
    match,
    invite,
    accept,
    send,
    now,
    tick: (ms) => {
      clock.at += ms;
    },
  };
}

test('3-03 明确云模式缺少证书、部分覆盖、非法 WHIP 源均拒绝启动', () => {
  assert.throws(() => createAgoraTransport(), /rtm_unavailable/);
  const env = config();
  assert.throws(
    () => createAgoraTransport({ env: { ...env, AGORA_RTC_APP_CERTIFICATE: '' } }),
    /rtc_unavailable/,
  );
  assert.throws(
    () => createAgoraTransport({ env: { ...env, AGORA_WHIP_BASE_URL: 'http://unsafe.invalid/' } }),
    /whip_unavailable/,
  );
  const shared = {
    AGORA_APP_ID: hex(),
    AGORA_APP_CERTIFICATE: hex(),
    AGORA_WHIP_BASE_URL: env.AGORA_WHIP_BASE_URL,
  };
  assert.throws(
    () => createAgoraTransport({ env: { ...shared, AGORA_RTM_APP_ID: hex() } }),
    /rtm_unavailable/,
  );
  assert.equal(createAgoraTransport({ env: shared }).mode, 'agora');
});

test('3-03 真实令牌库离线校验 RTM 身份与单一权限，邀请应答和双向正文只走收件回调', async (t) => {
  const { env, links, wires, invite, accept, send, command, server } = fixture(t);
  const pending = await invite();
  const { id } = pending;
  assert.equal(pending.mode, 'agora');
  const link = links[0];
  assert.notEqual(link.ids.sender, link.ids.peer);
  for (const role of [sender, peer]) {
    const parsed = verify(link.tokenFor(role), env.AGORA_RTM_APP_CERTIFICATE);
    assert.equal(parsed.appId.toString(), env.AGORA_RTM_APP_ID);
    assert.equal(parsed.expire, 300);
    assert.equal(parsed.services.length, 1);
    assert.equal(parsed.getServices(2)[0].__user_id.toString(), link.ids[role]);
    assert.ok(!parsed.verifySignature(env.AGORA_RTC_APP_CERTIFICATE));
  }
  const offer = JSON.parse(wires[0].wire).frame;
  assert.deepEqual(Object.keys(offer).sort(), ['action', 'expiresAt', 'from', 'id', 'kind']);
  assert.match(offer.from, /^小鲸[A-F0-9]{4}$/);
  await accept(id);
  await send(id);
  await send(id);
  const b = await command(peer, { action: 'send', id, text: '合成回复', clientId: 'other' });
  assert.deepEqual(
    b.messages.map((m) => m.from),
    [sender, peer],
  );
  assert.equal(server.status().fields.transport.value, 'bridge_received');
  await command(sender, { action: 'end', id });
  assert.deepEqual(
    wires.map((w) => [w.role, JSON.parse(w.wire).frame.action]),
    [
      [sender, 'invite'],
      [peer, 'accept'],
      [sender, 'send'],
      [peer, 'send'],
      [sender, 'end'],
    ],
  );
  assert.deepEqual(server.read(peer).messages, []);
  assert.throws(() => link.tokenFor(sender));
  await nextTurn();
  assert.ok(link.closed);
});

test('3-03 发布成功、错误收件人、错误内容均不能代替目标收件；撤回抢占迟到的同意', async (t) => {
  const { links, wires, stub, invite, accept, command, server } = fixture(t);
  stub.auto = false;
  stub.published = Promise.withResolvers();
  const first = invite();
  await stub.published.promise;
  assert.equal(server.read(peer).status, 'idle');
  const link = links[0],
    wire = wires[0].wire;
  link.receive(sender, wire);
  link.receive(peer, wire + ' ');
  await nextTurn();
  assert.equal(server.read(peer).status, 'idle');
  link.receive(peer, wire);
  const { id } = await first;
  stub.published = Promise.withResolvers();
  const delayed = assert.rejects(accept(id), { status: 409 });
  await stub.published.promise;
  assert.equal(server.read(sender).status, 'pending');
  stub.auto = true;
  const cancelled = await command(sender, { action: 'cancel', id });
  link.receive(sender, wires[1].wire);
  await delayed;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(server.read(sender).status, 'cancelled');
});

test('3-03 迟到正文跨轮丢弃，断连不冒充在线，重新邀请不继承旧状态', async (t) => {
  const { links, wires, stub, invite, accept, send, server, command } = fixture(t);
  const { id } = await invite();
  await accept(id);
  await send(id);
  stub.auto = false;
  stub.published = Promise.withResolvers();
  const delayed = assert.rejects(send(id, 'late'));
  await stub.published.promise;
  const wire = wires.at(-1).wire;
  assert.equal(server.read(peer).messages.length, 1);
  links[0].disconnected();
  await delayed;
  assert.equal(server.read(sender).status, 'ended');
  assert.deepEqual(server.read(sender).messages, []);
  assert.equal(server.status().fields.transport.value, 'disconnected');
  stub.auto = true;
  const next = await invite();
  await accept(next.id);
  links[0].receive(peer, wire);
  links[0].disconnected();
  links[1].receive(peer, wire);
  assert.equal(server.read(peer).status, 'accepted');
  assert.deepEqual(server.read(peer).messages, []);
  await assert.rejects(command(peer, { action: 'end', id }), { status: 409 });
  stub.error = true;
  await assert.rejects(send(next.id), { status: 503 });
  assert.deepEqual(server.read(peer).messages, []);
  assert.equal(server.read(peer).status, 'ended');
});

test('3-04 真签名离线验签，WHIP 和 Web RTC 同房异 UID、无 RTM 权限、过期及断连拒发', async (t) => {
  const { invite, accept, server, env, transport, links, now, tick } = fixture(t);
  const { id } = await invite('voice');
  assert.throws(() => server.media(sender, { id }), { status: 403 });
  assert.throws(() => transport.media({ id, role: peer, expiresAt: now() + 10000 }));
  const accepted = await accept(id);
  const a = server.media(sender, { id }),
    b = server.media(peer, { id });
  assert.deepEqual(Object.keys(a).sort(), ['connection', 'mode']);
  assert.deepEqual(Object.keys(b).sort(), ['appId', 'channel', 'mode', 'token', 'uid']);
  assert.equal(a.connection.channel, b.channel);
  assert.notEqual(a.connection.uid, b.uid);
  assert.equal(a.mode, 'agora');
  assert.equal(b.mode, 'agora');
  assert.equal(b.appId, env.AGORA_RTC_APP_ID);
  assert.match(
    a.connection.uid,
    /^aiui-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
  );
  assert.equal(b.uid, 'agent-' + a.connection.uid.slice(5));
  const endpoint = new URL(agoraEndpoint(a.connection));
  assert.equal(endpoint.searchParams.has('Uid'), false);
  assert.equal(endpoint.searchParams.get('stringuid'), a.connection.uid);
  assert.equal(endpoint.searchParams.get('duplex'), 'true');
  for (const rtmId of Object.values(links[0].ids)) {
    assert.notEqual(rtmId.slice(2), a.connection.uid.slice(5));
  }
  assert.throws(() => transport.media({ id, role: 'other', expiresAt: accepted.expiresAt }));
  assert.throws(() => server.media(peer, { id, uid: a.connection.uid }), { status: 400 });
  const [header, body, signature] = a.connection.token.split('.');
  assert.equal(
    createHmac('sha256', env.AGORA_RTC_APP_CERTIFICATE)
      .update(header + '.' + body)
      .digest('base64url'),
    signature,
  );
  const payload = JSON.parse(Buffer.from(body, 'base64url'));
  assert.equal(payload.streamID, b.channel);
  assert.equal(payload.appID, b.appId);
  assert.equal(Object.hasOwn(payload, 'uid'), false);
  assert.ok(payload.exp * 1000 <= accepted.expiresAt);
  assert.ok(payload.exp * 1000 > now());
  const token = verify(b.token, env.AGORA_RTC_APP_CERTIFICATE);
  assert.equal(token.expire, 90);
  assert.equal(token.services.length, 1);
  const rtc = token.getServices(1)[0];
  assert.equal(rtc.__channel_name.toString(), b.channel);
  assert.equal(rtc.__uid.toString(), b.uid);
  assert.notEqual(rtc.__uid.toString(), a.connection.uid);
  assert.equal(rtc.__privileges[1], 90);
  for (const secret of [env.AGORA_RTM_APP_CERTIFICATE, env.AGORA_RTC_APP_CERTIFICATE])
    assert.ok(!JSON.stringify([server.status(), a, b]).includes(secret));
  tick(7000);
  const renewal = server.media(peer, { id });
  assert.equal(renewal.uid, b.uid);
  assert.equal(renewal.channel, b.channel);
  const verified = verify(renewal.token, env.AGORA_RTC_APP_CERTIFICATE);
  assert.equal(verified.expire, 83);
  assert.equal(verified.getServices(1)[0].__uid.toString(), b.uid);
  const renewedWhip = server.media(sender, { id }).connection;
  assert.equal(renewedWhip.uid, a.connection.uid);
  assert.equal(renewedWhip.channel, b.channel);
  assert.equal(agoraEndpoint(renewedWhip), endpoint.href);
  assert.deepEqual(JSON.parse(Buffer.from(renewedWhip.token.split('.')[1], 'base64url')), payload);
  links[0].disconnected();
  assert.throws(() => server.media(sender, { id }), { status: 403 });
  assert.throws(() => server.media(peer, { id }), { status: 403 });
  assert.equal(server.status().fields.peerMedia.value, 'unknown');
  const next = await invite('voice');
  await accept(next.id);
  const peerFirst = server.media(peer, { id: next.id });
  assert.notEqual(peerFirst.channel, b.channel);
  assert.notEqual(peerFirst.uid, b.uid);
  assert.equal(
    server.media(sender, { id: next.id }).connection.uid,
    'aiui-' + peerFirst.uid.slice(6),
  );
  tick(90000);
  assert.throws(() => server.media(peer, { id: next.id }), { status: 403 });
});

test('3-03 SDK 浏览器端只认预绑定 USER 私信，登录、续签、断连与注销按序执行', async (t) => {
  const events = [],
    listeners = {},
    received = [];
  let n = 0;
  class RTM {
    constructor(appId, userId, options) {
      events.push([appId, userId, options.logUpload]);
    }
    addEventListener(name, handler) {
      listeners[name] = handler;
    }
    async login({ token }) {
      events.push(['login', token]);
    }
    async renewToken(token) {
      events.push(['renew', token]);
    }
    async publish(uid, wire, opts) {
      events.push(['publish', uid, wire, opts]);
    }
    async logout() {
      events.push('logout');
    }
  }
  const globals = {
    AgoraRTM: { RTM },
    pairToken: async () => String(++n),
    pairDisconnected: async () => events.push('lost'),
    pairReceipt: async (wire) => received.push(wire),
  };
  const restore = new Map(
    [...Object.keys(globals), 'pairPublish', 'pairLogout'].map((k) => [k, globalThis[k]]),
  );
  t.after(() => {
    for (const [k, v] of restore)
      if (v === undefined) delete globalThis[k];
      else globalThis[k] = v;
  });
  Object.assign(globalThis, globals);
  await loginEndpoint({ appId: 'synthetic', userId: 'one', target: 'two' });
  await globalThis.pairPublish('payload');
  assert.deepEqual(events.slice(0, 3), [
    ['synthetic', 'one', false],
    ['login', '1'],
    [
      'publish',
      'two',
      'payload',
      { channelType: 'USER', customType: 'jingyu.r1', storeInHistory: false },
    ],
  ]);
  const msg = {
    channelType: 'USER',
    customType: 'jingyu.r1',
    publisher: 'two',
    message: 'payload',
  };
  listeners.message({ ...msg, publisher: 'other' });
  listeners.message({ ...msg, channelType: 'MESSAGE' });
  listeners.message({ ...msg, customType: 'wrong' });
  listeners.message(msg);
  assert.deepEqual(received, ['payload']);
  listeners.tokenPrivilegeWillExpire();
  await nextTurn();
  listeners.linkState({ currentState: 'DISCONNECTED' });
  await assert.rejects(globalThis.pairPublish('blocked'));
  await globalThis.pairLogout();
  assert.deepEqual(events.slice(3), [['renew', '2'], 'lost', 'logout']);
});

test('3-04 声网启动入口仅验证本机监听和独立授权，未邀请不建云会话，关闭后释放端口', async (t) => {
  const { startJingyuAgora } = await import('../server/jingyu-main.mjs');
  const env = { ...config(), JINGYU_SENDER_TOKEN: hex(), JINGYU_PEER_TOKEN: hex() };
  let warmups = 0,
    closes = 0;
  const worker = {
    warmup() {
      warmups++;
    },
    close() {
      closes++;
    },
  };
  const opts = { env, detector: worker, stylist: worker };
  for (const port of [8792, 8793, -1, 65536]) {
    await assert.rejects(
      startJingyuAgora({ ...opts, env: { ...env, JINGYU_PORT: String(port) } }),
      /invalid_development/,
    );
  }
  assert.equal(warmups, 0);
  const app = await startJingyuAgora(opts);
  t.after(() => (app.server.listening ? app.close() : undefined));
  assert.ok(app.origin.startsWith('http://127.0.0.1:'));
  const res = await fetch(app.origin + '/api/encounter', {
    headers: { Authorization: 'Bearer ' + env.JINGYU_PEER_TOKEN },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { mode: 'agora', status: 'idle', revision: 0, messages: [] });
  const self = await fetch(app.origin + '/api/ready', {
    headers: { Authorization: 'Bearer ' + env.JINGYU_SENDER_TOKEN },
  });
  assert.equal((await self.json()).voice, false);
  assert.equal(warmups, 2);
  await app.close();
  assert.equal(app.server.listening, false);
  assert.equal(closes, 2);

  // Verify the standalone entry also passes the explicitly supplied voice
  // configuration. Checking the capability must not allocate a cloud session.
  const configured = await startJingyuAgora({
    ...opts,
    env: {
      ...env,
      AGORA_APP_ID: hex(),
      AGORA_APP_CERTIFICATE: hex(),
      MINIMAX_LLM_API_KEY: hex(),
      MINIMAX_TTS_API_KEY: hex(),
    },
  });
  t.after(() => configured.close());
  const ready = await fetch(configured.origin + '/api/ready', {
    headers: { Authorization: 'Bearer ' + env.JINGYU_SENDER_TOKEN },
  });
  assert.equal(ready.status, 200);
  const capabilities = await ready.json();
  assert.equal(capabilities.voice, true);
  assert.equal(capabilities.source, 'personal');
  assert.equal(capabilities.ready, false);
  assert.doesNotMatch(JSON.stringify(capabilities), /token|certificate|[a-f0-9]{32}/i);
});

test('3-03 同时双向投送、在途重试只提交一次，结束抢占另一条待发消息', async (t) => {
  const { links, wires, stub, invite, accept, send, command, server } = fixture(t);
  const { id } = await invite();
  await accept(id);
  stub.auto = false;
  stub.published = Promise.withResolvers();
  const a = send(id),
    duplicate = send(id);
  const b = command(peer, { action: 'send', id, text: '并发回复', clientId: 'msg' });
  await stub.published.promise;
  await assert.rejects(command(sender, { action: 'send', id, text: '另一条', clientId: 'msg' }), {
    status: 409,
  });
  assert.equal(wires.length, 3);
  stub.auto = true;
  links[0].receive(peer, wires.at(-1).wire);
  const [first, again, last] = await Promise.all([a, duplicate, b]);
  assert.deepEqual(first, again);
  assert.equal(last.messages.length, 2);
  assert.equal(wires.length, 4);
  assert.deepEqual(
    last.messages.map((m) => m.from),
    [sender, peer],
  );
  stub.auto = false;
  stub.published = Promise.withResolvers();
  const sending = assert.rejects(send(id, 'another'));
  const queued = assert.rejects(
    command(peer, { action: 'send', id, text: '待发内容', clientId: 'more' }),
  );
  await stub.published.promise;
  stub.auto = true;
  const end = await command(peer, { action: 'end', id });
  await Promise.all([sending, queued]);
  assert.equal(end.status, 'ended');
  assert.ok(!JSON.stringify(wires).includes('待发内容'));
  assert.deepEqual(server.read(sender).messages, []);
});

test('3-02 / 3-03 等待回执时同意已过期，迟到应答不分配媒体且不混入下一轮', async (t) => {
  const { server, links, wires, stub, invite, accept, tick, now } = fixture(t);
  const pending = await invite('voice');
  stub.auto = false;
  stub.published = Promise.withResolvers();
  const job = assert.rejects(accept(pending.id));
  await stub.published.promise;
  tick(pending.expiresAt - now());
  links[0].receive(sender, wires.at(-1).wire);
  await job;
  assert.equal(server.read(sender).status, 'expired');
  assert.throws(() => server.media(peer, { id: pending.id }), { status: 403 });
  stub.auto = true;
  const next = await invite();
  assert.notEqual(next.id, pending.id);
  assert.equal(server.read(peer).status, 'pending');
});

test('3-03/3-06 未取得收件回调时明确未确认，不能推断断连或投送；重连不恢复旧授权', async (t) => {
  const { server, stub, invite, send, accept } = fixture(t);
  const { id } = await invite();
  await accept(id);
  stub.error = true;
  await assert.rejects(send(id), { status: 503 });
  const lost = server.status().fields.transport;
  assert.equal(lost.value, 'unknown');
  assert.equal(lost.reason, 'unconfirmed');
  assert.equal(server.read(sender).status, 'ended');
  assert.deepEqual(server.read(sender).messages, []);
  stub.error = false;
  const next = await invite();
  assert.equal(server.status().fields.transport.value, 'bridge_received');
  await assert.rejects(accept(id), { status: 409 });
  assert.equal(server.read(sender).id, next.id);
});

test('3-03 发布后收件回调缺失，8 秒截止时不确认投送，迟到回调不可恢复正文', async (t) => {
  const { server, stub, links, wires, invite, accept, send } = fixture(t);
  const { id } = await invite();
  await accept(id);
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.equal(ms, 8000);
    return timeout.signal;
  });
  stub.auto = false;
  stub.published = Promise.withResolvers();
  const job = assert.rejects(send(id), { status: 503, code: 'rtm_unconfirmed' });
  await stub.published.promise;
  assert.deepEqual(server.read(peer).messages, []);
  timeout.abort();
  await job;
  links[0].receive(peer, wires.at(-1).wire);
  assert.equal(server.read(sender).status, 'ended');
  assert.equal(server.status().fields.transport.reason, 'unconfirmed');
  assert.deepEqual(server.read(peer).messages, []);
});

test('3-03 真实模式浏览器启动失败不会产生邀请或降级为模拟', async (t) => {
  let attempts = 0;
  const transport = createAgoraTransport({
    env: config(),
    openPair: async () => {
      attempts++;
      throw Error('offline');
    },
  });
  const server = createEncounter({ now: Date.now, bound: true, transport });
  server.receiving(peer, { enabled: true });
  t.after(() => server.close());
  const key = server.beginScan();
  server.finishScan(key, { state: 'found', score: 94, boxes: [{}] });
  await assert.rejects(
    server.command(sender, { action: 'invite', kind: 'voice', matchId: key }, () => '昵称'),
    { status: 503 },
  );
  assert.equal(attempts, 1);
  assert.equal(server.read(peer).status, 'idle');
  assert.equal(server.read(peer).mode, 'agora');
  assert.equal(server.status().fields.transport.reason, 'unconfirmed');
  assert.ok(!transport.connected());
});

// Opt in to a real, isolated Chrome process. Only the local SDK script loads.
// Replace the SDK's network operations before the first constructor or login.
if (process.env.JINGYU_VERIFY_RTM_BROWSER === '1')
  test('3-03 / 3-15 离线 Chrome 双上下文载入官方 RTM 包，拦截外网，替身验证页面桥接和清理', async (t) => {
    const { default: puppeteer } = await import('puppeteer-core');
    const originalLaunch = puppeteer.launch.bind(puppeteer);
    const endpoints = new Map(),
      frames = [];
    let loaded = 0,
      external = 0,
      logouts = 0;
    t.mock.method(puppeteer, 'launch', async (options) => {
      const browser = await originalLaunch({
        ...options,
        args: [
          '--disable-background-networking',
          '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
        ],
      });
      const originalContext = browser.createBrowserContext.bind(browser);
      t.mock.method(browser, 'createBrowserContext', async () => {
        const context = await originalContext();
        const newPage = context.newPage.bind(context);
        t.mock.method(context, 'newPage', async () => {
          const page = await newPage();
          await page.setRequestInterception(true);
          page.on('request', (request) => {
            const u = new URL(request.url());
            if (u.hostname === '127.0.0.1' && u.protocol === 'http:') void request.continue();
            else {
              external++;
              void request.abort();
            }
          });
          await page.exposeFunction('fakeLogin', (id) => {
            endpoints.set(id, page);
          });
          await page.exposeFunction('fakeLogout', (id) => {
            endpoints.delete(id);
            logouts++;
          });
          await page.exposeFunction('fakePublish', (uid, event) => {
            frames.push(JSON.parse(event.message).frame);
            return endpoints
              .get(uid)
              .evaluate((packet) => globalThis.handleTestPacket(packet), event);
          });
          const addScript = page.addScriptTag.bind(page);
          t.mock.method(page, 'addScriptTag', async (options) => {
            const tag = await addScript(options);
            const checked = await page.evaluate(() => {
              const methods = ['login', 'publish', 'logout', 'renewToken', 'addEventListener'];
              const actual = globalThis.AgoraRTM.RTM;
              const valid = methods.every((k) => typeof actual.prototype[k] === 'function');
              globalThis.AgoraRTM = {
                RTM: class {
                  constructor(appId, id) {
                    this.id = id;
                  }
                  addEventListener(type, callback) {
                    if (type === 'message') globalThis.handleTestPacket = callback;
                  }
                  login({ token }) {
                    if (!token.startsWith('007')) throw Error('token');
                    return globalThis.fakeLogin(this.id);
                  }
                  logout() {
                    return globalThis.fakeLogout(this.id);
                  }
                  publish(target, message, opts) {
                    if (opts.storeInHistory !== false) throw Error('history');
                    return globalThis.fakePublish(target, { ...opts, publisher: this.id, message });
                  }
                },
              };
              return valid;
            });
            if (checked) loaded++;
            return tag;
          });
          return page;
        });
        return context;
      });
      return browser;
    });
    const transport = createAgoraTransport({ env: config() });
    const server = createEncounter({
      bound: true,
      transport,
      composer: createComposer({ model: async () => ({ safe: true, rating: 'friendly' }) }),
    });
    server.receiving(peer, { enabled: true });
    t.after(() => server.close());
    const key = server.beginScan();
    server.finishScan(key, { state: 'found', score: 99, boxes: [{}] });
    const text = '你好，很高兴认识你！';
    const { draftId } = await server.compose(sender, { action: 'prepare', matchId: key, text });
    const invite = await server.command(
      sender,
      { action: 'deliver', matchId: key, clientId: 'first', draftId, gesture: 'stroke' },
      () => '私有昵称',
    );
    assert.deepEqual(invite.preview, { rating: 'friendly' });
    assert.deepEqual(
      frames.map((frame) => frame.action),
      ['deliver'],
    );
    assert.doesNotMatch(
      JSON.stringify(frames),
      /你好|认识你|私有昵称|summary|draftId|clientId|gesture|hasVoice|stroke/,
    );
    assert.equal(loaded, 2);
    assert.equal(new Set(endpoints.values()).size, 2);
    const { id } = await server.command(peer, { action: 'accept', id: invite.id });
    const msg = await server.command(sender, {
      action: 'send',
      id,
      text: '合成文字',
      clientId: 'one',
    });
    assert.equal(msg.messages.length, 2);
    assert.deepEqual(
      frames.map((frame) => frame.action),
      ['deliver', 'accept', 'send', 'send'],
    );
    assert.equal(frames[2].text, text);
    assert.equal(frames[2].gesture, 'stroke');
    assert.equal(frames[3].gesture, undefined);
    await server.command(peer, { action: 'end', id });
    await server.close();
    assert.equal(endpoints.size, 0);
    assert.equal(logouts, 2);
    assert.equal(external, 0);
  });

test('3-03 R1.5 媒体拒绝错角色、非 UUIDv4、换号续签和混房，兼容旧数值工装', async (t) => {
  const { server, transport, invite, accept, command } = fixture(t);
  const { id } = await invite('voice');
  await accept(id);
  let who,
    channel = 'first';
  const jwt = hex();
  transport.media = ({ role }) => {
    const fields = { uid: who, channel, token: jwt };
    return role === sender
      ? { mode: 'agora', connection: { ...fields, baseURL: 'https://offline.invalid/' } }
      : { mode: 'agora', appId: 'offline', ...fields };
  };
  const suffix = randomUUID();
  const a = 'aiui-' + suffix,
    b = 'agent-' + suffix;
  const denied = (role, uid) => {
    who = uid;
    assert.throws(() => server.media(role, { id }), { status: 503, code: 'media_unavailable' });
  };
  for (const bad of [
    b,
    'aiui-123',
    // The version is in group three. A random second group can also start with 4.
    'aiui-00000000-4000-3000-8000-000000000000',
    a + '/suffix',
    '123',
    0,
    -1,
    1.5,
    4_294_967_295,
  ])
    denied(sender, bad);
  denied(peer, a);
  assert.equal(server.status().fields.senderMedia.value, 'unknown');
  who = b;
  assert.equal(server.media(peer, { id }).uid, b);
  denied(sender, 'aiui-' + randomUUID());
  denied(sender, 42);
  denied(peer, 'agent-' + randomUUID());
  channel = 'other';
  denied(sender, a);
  channel = 'first';
  who = a;
  assert.equal(server.media(sender, { id }).connection.uid, a);
  await command(sender, { action: 'end', id });
  const next = await invite('voice');
  await accept(next.id);
  channel = 'numeric';
  who = 12;
  assert.equal(server.media(sender, { id: next.id }).connection.uid, 12);
  assert.throws(() => server.media(peer, { id: next.id }), { status: 503 });
  who = 21;
  assert.equal(server.media(peer, { id: next.id }).uid, 21);
  who = 22;
  assert.throws(() => server.media(peer, { id: next.id }), { status: 503 });
  assert.ok(!JSON.stringify(server.status()).includes(jwt));
});

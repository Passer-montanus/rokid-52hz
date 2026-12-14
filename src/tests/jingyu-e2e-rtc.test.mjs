import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, writeFile, readdir, rm, stat, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as flush } from 'node:timers/promises';
import { prepareSender } from '../scripts/jingyu-sender.mjs';
import { startAgoraPeer } from '../mac/host.mjs';
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { voiceRoom } from '../mac/web/rtc.mjs';
import { receiver } from '../mac/web/conversation.mjs';
import { createSimulation } from '../mac/simulation.mjs';
import { syntheticShot } from '../mac/web/scenes.mjs';
import { createPersonalProfile } from '../server/whale-personal.mjs';
import { createAgoraTransport } from '../server/encounter-agora.mjs';
import { createRokidNotifications } from '../server/jingyu-notifications.mjs';
import { makeService } from '../server/service.mjs';
import { startJingyuAgora } from '../server/jingyu-main.mjs';
import { agoraEndpoint } from '../agent/lib/agora-aiui/agora.js';

const rnd = () => randomBytes(16).toString('hex');
function mockEnv() {
  return {
    JINGYU_SENDER_TOKEN: rnd(),
    JINGYU_PEER_TOKEN: rnd(),
    AGORA_APP_ID: rnd(),
    AGORA_APP_CERTIFICATE: rnd(),
    AGORA_WHIP_BASE_URL: 'https://whip.invalid/',
    AGORA_RTC_APP_ID: rnd(),
    AGORA_RTC_APP_CERTIFICATE: rnd(),
    AGORA_RTM_APP_ID: rnd(),
    AGORA_RTM_APP_CERTIFICATE: rnd(),
  };
}
test('4-03 私有眼镜副本只含发起身份和本地 RTM worker，拒绝错端口、共用身份和非内网地址', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'jingyu-sender-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'jingyu.env');
  const env = { ...mockEnv(), JINGYU_PORT: '44221', JINGYU_BIND_LAN: '1' };
  const write = (patch) =>
    writeFile(
      config,
      Object.entries({ ...env, ...patch })
        .map(([key, value]) => key + '=' + value)
        .join('\n'),
      { mode: 0o600 },
    );
  const origin = 'http://192.168.31.20:44221';
  const make = () => prepareSender({ root, origin });
  await write({});
  for (const invalid of [
    'http://192.168.1.2:8792',
    'http://10.0.0.2:8793',
    'http://192.168.1.2:44222',
    'http://127.0.0.1:44221',
    'http://172.32.0.1:44221',
    'http://example.invalid:44221',
    'http://a@192.168.31.20:44221',
    origin + '/',
    origin + '?key',
    origin + '#port',
  ]) {
    await assert.rejects(prepareSender({ root, origin: invalid }));
  }
  await chmod(config, 0o644);
  await assert.rejects(make());
  await chmod(config, 0o600);
  for (const invalid of [
    { JINGYU_PEER_TOKEN: env.JINGYU_SENDER_TOKEN },
    { JINGYU_BIND_LAN: '0' },
    { JINGYU_SENDER_TOKEN: 'bad' },
  ]) {
    await write(invalid);
    await assert.rejects(make());
  }
  assert.deepEqual(await readdir(root), ['jingyu.env']);
  await write({});
  const copy = await make();
  const second = await make();
  assert.notEqual(copy, second);
  assert.equal((await stat(copy)).mode & 0o777, 0o700);
  const all = await readdir(copy, { recursive: true });
  for (const required of [
    'app.js',
    'app.json',
    'pages/meet/index.ink',
    'workers/transcripts.js',
    'lib/agora-aiui/worker.js',
    'lib/agora-aiui/rtm-vendor.js',
    'configuration.js',
  ])
    assert.ok(all.includes(required));
  const cfgPath = join(copy, 'configuration.js');
  const senderConfig = (await readFile(cfgPath, 'utf8')).trim();
  const frontend = JSON.parse(senderConfig.slice('export default '.length, -1));
  assert.deepEqual(Object.keys(frontend).sort(), ['authorization', 'role', 'synthetic', 'url']);
  assert.equal(frontend.role, 'sender');
  assert.equal(frontend.synthetic, false);
  assert.ok(
    frontend.authorization === 'Bearer ' + env.JINGYU_SENDER_TOKEN && frontend.url === origin,
  );
  const privateValues = Object.entries(env).filter(
    ([key]) => key.startsWith('AGORA_') || key === 'JINGYU_PEER_TOKEN',
  );
  for (const name of all) {
    const path = join(copy, name);
    const attr = await stat(path);
    assert.equal(attr.mode & 0o077, 0);
    if (attr.isDirectory()) continue;
    const contents = await readFile(path, 'utf8');
    assert.ok(privateValues.every(([, value]) => !contents.includes(value)));
    if (path !== cfgPath) assert.ok(!contents.includes(env.JINGYU_SENDER_TOKEN));
  }
  const worker = await readFile(join(copy, 'lib/agora-aiui/rtm-vendor.js'), 'utf8');
  assert.ok(worker.length > 100000 && worker.includes('export default env.scope.AgoraRTM'));
  assert.ok(
    (await readFile(join(copy, 'pages/meet/index.ink'))).equals(
      await readFile(new URL('../agent/pages/meet/index.ink', import.meta.url)),
    ),
  );
});

test('4-03 对齐 jingyu-main 的真实启动与角色，拒绝错误身份及本机模式，未调用真实 RTM', async (t) => {
  const env = mockEnv();
  const fake = {
    warmup() {},
    close() {},
    analyze() {
      throw Error('no_images');
    },
  };
  const backend = await startJingyuAgora({ env, detector: fake, stylist: fake });
  const { origin } = backend;
  t.after(() => backend.close());
  for (const peerToken of [env.JINGYU_SENDER_TOKEN, rnd()])
    await assert.rejects(startAgoraPeer({ origin, peerToken }));
  const app = await startAgoraPeer({ origin, peerToken: env.JINGYU_PEER_TOKEN });
  t.after(() => app.close());
  assert.ok(!app.sender && app.url === app.peer);
  const response = await fetch(app.peer);
  const page = await response.text();
  assert.match(page, /data-mode="agora"/);
  assert.match(response.headers.get('permissions-policy'), /camera=\(\).*microphone=\(self\)/);
  assert.ok(!Object.values(env).some((x) => page.includes(x)));
  assert.equal(
    (await fetch(app.peer + '/api/whale/status', { headers: { 'X-Jingyu-View': '1' } })).status,
    403,
  );
  const sdk = await fetch(app.peer + '/agora-sdk.js');
  assert.ok(sdk.ok && (await sdk.text()).length > 100000);
  const simulation = createSimulation();
  const local = makeService({
    ...simulation,
    settings: { token: env.JINGYU_SENDER_TOKEN },
    peerToken: env.JINGYU_PEER_TOKEN,
  });
  t.after(() => local.close());
  local.server.listen(0, '127.0.0.1');
  await once(local.server, 'listening');
  await assert.rejects(
    startAgoraPeer({
      origin: 'http://127.0.0.1:' + local.server.address().port,
      peerToken: env.JINGYU_PEER_TOKEN,
    }),
    /agora_required/,
  );
});

async function isolated(t, { notifications, observe, textModel, simulated = false } = {}) {
  const env = mockEnv();
  let deliveries = 0,
    closed = 0;
  // The only RTM transport here is an in-memory receipt. Use real business
  // authorization, state transitions, role-bound token generation and proxies.
  const transport = createAgoraTransport({
    env,
    now: Date.now,
    openPair: async (params) => ({
      publish(role, wire) {
        deliveries++;
        observe?.(role, JSON.parse(wire).frame);
        params.receive(role === 'sender' ? 'peer' : 'sender', wire);
      },
      close() {
        closed++;
      },
    }),
  });
  // Only the nearby route can address another person. Both in-memory roles
  // use explicitly synthetic test inputs through the manual ingestion path.
  function person() {
    const value = createPersonalProfile();
    value.update({ preference: 'any', threshold: 60 });
    value.ingest({
      source: 'manual',
      days: Array.from({ length: 7 }, (_, i) => ({
        at: Date.now() - (i + 1) * 86400000,
        restingBpm: 60,
        sleepHours: 8,
        steps: 5000,
      })),
    });
    return value;
  }
  const backend = makeService({
    ...(simulated
      ? createSimulation({ now: Date.now, seed: 'jingyu-demo' })
      : { whale: person(), peerWhale: person() }),
    settings: { token: env.JINGYU_SENDER_TOKEN },
    peerToken: env.JINGYU_PEER_TOKEN,
    transport,
    notifications,
    voiceAdapters: textModel ? { textModel } : undefined,
    voiceEnv: env,
  });
  backend.server.listen(0, '127.0.0.1');
  await once(backend.server, 'listening');
  const origin = 'http://127.0.0.1:' + backend.server.address().port;
  let app;
  t.after(async () => {
    try {
      await app?.close();
    } finally {
      await backend.close();
    }
  });
  // The previous notification adapter is available only to the simulated
  // service. Never opt a real peer gateway into that profile for a test.
  if (!simulated) app = await startAgoraPeer({ origin, peerToken: env.JINGYU_PEER_TOKEN });
  async function call(url, token, path, data, status = 200) {
    const image = path === '/api/match';
    const result = await fetch(url + path, {
      headers: {
        ...(token ? { authorization: 'Bearer ' + token } : { 'x-jingyu-view': '1' }),
        'content-type': image ? 'application/octet-stream' : 'application/json',
      },
      method: data ? 'POST' : 'GET',
      body: image ? data : JSON.stringify(data),
      signal: AbortSignal.timeout(3500),
    });
    assert.equal(result.status, status, path);
    return result.json();
  }
  const sender = call.bind(null, origin, env.JINGYU_SENDER_TOKEN),
    peer = simulated
      ? call.bind(null, origin, env.JINGYU_PEER_TOKEN)
      : call.bind(null, app.peer, null);
  assert.deepEqual(await peer('/api/encounter/receiving'), { enabled: false });
  await peer('/api/encounter/receiving', { enabled: true });
  if (simulated) await sender('/api/whale', { preference: 'any', threshold: 60 });
  else
    for (const call of [sender, peer])
      await call('/api/nearby/position', {
        position: { latitude: 0, longitude: 0, accuracy: 9, timestamp: Date.now() },
      });
  const match = () =>
    simulated ? sender('/api/match', syntheticShot('group')) : sender('/api/nearby/match', {});
  const invite = async (kind) => {
    const { matchId } = await match();
    return sender('/api/encounter', { action: 'invite', kind, matchId });
  };
  return {
    app,
    sender,
    peer,
    invite,
    match,
    env,
    deliveries: () => deliveries,
    closed: () => closed,
  };
}

test('4-03 / 4-05 合成 RTM 收据，真实签发同频道不同身份，镜片 WHIP 与 Mac Web RTC 授权不混用', async (t) => {
  const { sender, peer, env, invite, deliveries, closed } = await isolated(t);
  const path = '/api/encounter',
    media = path + '/media';
  const { id } = await invite('voice');
  assert.equal(deliveries(), 1);
  for (const who of [sender, peer]) await who(media, { id }, 403);
  await peer(path, { action: 'accept', id });
  assert.equal(deliveries(), 2);
  const [glasses, web] = await Promise.all([sender(media, { id }), peer(media, { id })]);
  assert.deepEqual(Object.keys(web).sort(), ['appId', 'channel', 'mode', 'token', 'uid']);
  assert.deepEqual(Object.keys(glasses).sort(), ['connection', 'mode']);
  const whip = glasses.connection;
  assert.ok(
    whip.baseURL === env.AGORA_WHIP_BASE_URL &&
      new URL(agoraEndpoint(whip)).hostname === 'whip.invalid',
  );
  assert.ok(
    web.appId === env.AGORA_RTC_APP_ID && web.channel === whip.channel && web.uid !== whip.uid,
  );
  assert.ok(
    typeof web.uid === 'string' &&
      /^agent-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(web.uid) &&
      whip.uid === 'aiui-' + web.uid.slice('agent-'.length),
  );
  assert.ok(!new URL(agoraEndpoint(whip)).searchParams.has('Uid'));
  assert.ok(web.token.length > 40 && whip.token.length > 40 && web.token !== whip.token);
  const pageData = JSON.stringify([web, await peer(path)]);
  assert.ok(
    ![
      'JINGYU_PEER_TOKEN',
      'JINGYU_SENDER_TOKEN',
      'AGORA_RTC_APP_CERTIFICATE',
      'AGORA_APP_CERTIFICATE',
    ].some((key) => pageData.includes(env[key])),
  );
  const renewal = await peer(media, { id });
  assert.ok(renewal.uid === web.uid && renewal.channel === web.channel);
  const k = kit();
  Object.assign(k.grant, web);
  k.user.uid = whip.uid;
  const room = k.room();
  await room.join();
  assert.equal(k.last().phase, 'joined');
  k.conn.emit('user-published', k.user, 'audio');
  await flush();
  assert.equal(k.calls.at(-1), 'play');
  Object.assign(k.grant, renewal);
  k.conn.emit('token-privilege-will-expire');
  await flush();
  assert.ok(k.calls.includes('renew'));
  await room.stop();
  await peer(path, { action: 'end', id });
  await flush();
  assert.ok(closed() === 1 && deliveries() === 3);
  for (const who of [sender, peer]) await who(media, { id }, 403);
  const newer = await invite('voice');
  await peer(path, { action: 'accept', id: newer.id });
  const fresh = await peer(media, { id: newer.id });
  assert.ok(fresh.channel !== web.channel && fresh.uid !== web.uid);
  await peer(media, { id }, 403);
});

// A deterministic Web RTC double exercises the receiver's SDK callbacks. No
// real client, device, browser permission or network transport is used here.
function kit({ mode = 'agora', timeout = 3000 } = {}) {
  const calls = [],
    updates = [];
  const sdk = new EventEmitter(),
    conn = new EventEmitter(),
    mic = new EventEmitter();
  const grant = { mode, channel: rnd(), uid: 73, appId: rnd(), token: rnd() };
  const remote = {
    stop() {
      calls.push('remote-stop');
    },
    play() {
      calls.push('play');
    },
  };
  const user = { uid: 172, audioTrack: remote };
  let valid = true;
  const io = {
    async media() {
      calls.push('grant');
      return mode === 'local' ? { mode } : grant;
    },
    async load() {
      calls.push('load');
      return sdk;
    },
  };
  Object.assign(sdk, {
    setLogLevel(n) {
      if (n === 4) calls.push('quiet');
    },
    disableLogUpload() {
      calls.push('no-logs');
    },
    createClient({ mode }) {
      calls.push('client-' + mode);
      return conn;
    },
    async createMicrophoneAudioTrack() {
      calls.push('permission');
      return mic;
    },
  });
  Object.assign(mic, {
    async setEnabled(on) {
      calls.push(on ? 'unmute' : 'mute');
    },
    stop() {
      calls.push('mic-stop');
    },
    close() {
      calls.push('mic-close');
    },
  });
  Object.assign(conn, {
    async join(id, channel, token, uid) {
      if (
        !conn.listenerCount('user-published') ||
        !conn.listenerCount('token-privilege-will-expire') ||
        id !== grant.appId ||
        channel !== grant.channel ||
        token !== grant.token ||
        uid !== grant.uid
      )
        throw Error('bad_join');
      calls.push('join');
    },
    async publish(tracks) {
      if (tracks.length === 1 && tracks[0] === mic) calls.push('publish');
    },
    async subscribe(who, kind) {
      if (who === user && kind === 'audio') calls.push('subscribe');
    },
    async renewToken(token) {
      if (token === grant.token) calls.push('renew');
    },
    async leave() {
      calls.push('leave');
    },
  });
  const room = () =>
    voiceRoom({
      mode,
      timeout,
      allowed: () => valid,
      media: (signal) => io.media(signal),
      load: () => io.load(),
      update: (state) => updates.push(state),
    });
  return {
    sdk,
    conn,
    mic,
    user,
    calls,
    updates,
    io,
    grant,
    room,
    valid(value) {
      valid = value;
    },
    last: () => updates.at(-1),
  };
}

test('4-03 未许可和模拟房间不载入 SDK、不请求麦克风，主动加入与模拟静音分开', async () => {
  const k = kit({ mode: 'local' });
  k.valid(false);
  const room = k.room();
  await room.join();
  assert.deepEqual(k.calls, []);
  k.valid(true);
  await Promise.all([room.join(), room.join()]);
  assert.equal(k.last().phase, 'local');
  await room.mute();
  assert.ok(k.last().muted);
  await room.stop();
  assert.deepEqual(k.calls, ['grant']);
});

test('v0.2.4 R1.3 保留接收者字符串账号原值入房，续签不得换成另一人或数字', async () => {
  const tag = randomUUID();
  for (const replacement of ['agent-' + randomUUID(), 'aiui-' + tag, 73]) {
    const k = kit();
    k.grant.uid = 'agent-' + tag;
    k.user.uid = 'aiui-' + tag;
    const room = k.room();
    await room.join();
    assert.equal(k.last().phase, 'joined');
    assert.ok(k.calls.includes('join') && k.calls.includes('publish'));
    k.conn.emit('user-published', k.user, 'audio');
    await flush();
    assert.equal(k.calls.at(-1), 'play');
    k.grant.token = rnd();
    k.conn.emit('token-privilege-will-expire');
    await flush();
    assert.equal(k.calls.at(-1), 'renew');
    k.io.media = async () => ({ ...k.grant, uid: replacement });
    k.conn.emit('token-privilege-will-expire');
    await flush();
    assert.equal(k.last().reason, 'grant');
    assert.equal(k.calls.filter((name) => name === 'renew').length, 1);
    assert.deepEqual(k.calls.slice(-4), ['remote-stop', 'mic-stop', 'mic-close', 'leave']);
  }
});

test('v0.2.4 R1.3 错前缀、伪 UUID、数字字符串及越界账号均在加载 SDK 前拒绝', async () => {
  const tag = randomUUID();
  for (const uid of [
    'aiui-' + tag,
    'AGENT-' + tag,
    tag,
    'agent-' + tag + ' ',
    'agent-' + tag + '\n',
    'agent-' + tag.slice(0, 14) + '3' + tag.slice(15),
    'agent-' + tag.slice(0, 19) + '0' + tag.slice(20),
    'agent-42',
    '73',
    0,
    -1,
    1.5,
    4294967296,
    null,
    {},
  ]) {
    const k = kit();
    k.grant.uid = uid;
    await k.room().join();
    assert.equal(k.last().reason, 'grant');
    assert.deepEqual(k.calls, ['grant']);
  }
});

test('4-03 Web RTC 回调替身，先监听再入房，发布、仅订阅音频、恢复播放、静音、续签及幂等释放', async (t) => {
  const k = kit(),
    r = k.room();
  t.after(() => r.stop());
  await r.join();
  assert.equal(k.last().phase, 'joined');
  assert.deepEqual(k.calls, [
    'grant',
    'load',
    'quiet',
    'no-logs',
    'client-rtc',
    'permission',
    'join',
    'publish',
  ]);
  k.conn.emit('user-published', k.user, 'video');
  k.conn.emit('user-published', { uid: k.grant.uid }, 'audio');
  assert.ok(!k.calls.includes('subscribe'));
  k.conn.emit('user-published', k.user, 'audio');
  await flush();
  assert.ok(k.last().subscribed && k.calls.at(-1) === 'play');
  k.sdk.emit('autoplay-failed');
  assert.ok(k.last().blocked);
  r.play();
  assert.equal(k.last().blocked, false);
  await r.mute();
  await r.mute();
  assert.deepEqual(k.calls.slice(-2), ['mute', 'unmute']);
  k.conn.emit('token-privilege-will-expire');
  await flush();
  assert.equal(k.calls.at(-1), 'renew');
  k.conn.emit('user-unpublished', k.user, 'audio');
  assert.ok(!k.last().subscribed && k.calls.at(-1) === 'remote-stop');
  k.conn.emit('user-published', k.user, 'audio');
  await flush();
  await r.stop();
  await r.stop();
  assert.deepEqual(k.calls.slice(-4), ['remote-stop', 'mic-stop', 'mic-close', 'leave']);
  assert.ok([k.conn, k.sdk, k.mic].every((emitter) => emitter.eventNames().length === 0));
  const n = k.calls.length;
  k.conn.emit('user-published', k.user, 'audio');
  k.sdk.emit('autoplay-failed');
  await r.mute();
  assert.equal(n, k.calls.length);
});
test('4-03 拒权、缺 SDK、错误媒体许可、发布失败均可显式重试，重连及续签换频道立即撤销', async () => {
  const failure = async () => {
    throw Error('unavailable');
  };
  for (const [which, reason] of [
    ['load', 'sdk'],
    ['createMicrophoneAudioTrack', 'permission'],
    ['publish', 'publish'],
    ['media', 'grant'],
  ]) {
    const k = kit(),
      target = which === 'publish' ? k.conn : which === 'createMicrophoneAudioTrack' ? k.sdk : k.io;
    const prev = target[which];
    target[which] = which === 'media' ? async () => ({ mode: 'local' }) : failure;
    await k.room().join();
    assert.equal(k.last()?.reason, reason);
    assert.equal(k.calls.includes('publish'), false);
    if (reason === 'sdk' || reason === 'grant') assert.ok(!k.calls.includes('permission'));
    if (reason === 'publish') assert.ok(k.calls.includes('mic-close'));
    target[which] = prev;
    const retry = k.room();
    await retry.join();
    assert.equal(k.last().phase, 'joined');
    k.io.media = async () => ({ ...k.grant, channel: rnd() });
    k.conn.emit('token-privilege-will-expire');
    await flush();
    assert.ok(
      !k.calls.includes('renew') && k.last().reason === 'grant' && k.calls.at(-1) === 'leave',
    );
    await retry.stop();
  }
  for (const status of ['RECONNECTING', 'DISCONNECTED', 'DISCONNECTING']) {
    const k = kit(),
      r = k.room();
    await r.join();
    k.conn.emit('connection-state-change', status);
    assert.ok(k.last().reason === 'connection' && k.calls.includes('mic-close'));
    await r.stop();
  }
});
test('4-05 挂断后才获麦克风、入房成功或订阅回调均被丢弃，超时不会遗留设备', async () => {
  for (const phase of ['permission', 'join', 'subscribe', 'timeout']) {
    const k = kit({ timeout: phase === 'timeout' ? 45 : 2500 });
    const gate = Promise.withResolvers();
    if (phase === 'join') k.conn.join = () => gate.promise;
    else if (phase === 'subscribe') k.conn.subscribe = () => gate.promise;
    else k.sdk.createMicrophoneAudioTrack = () => gate.promise;
    const r = k.room(),
      pending = r.join();
    await flush();
    if (phase === 'subscribe') {
      await pending;
      k.conn.emit('user-published', k.user, 'audio');
    }
    if (phase === 'timeout') {
      await new Promise((resolve) => setTimeout(resolve, 70));
      assert.equal(k.last().reason, 'timeout');
    }
    await r.stop();
    const n = k.updates.length;
    gate.resolve(k.mic);
    await pending;
    await flush();
    assert.equal(k.updates.length, n);
    assert.ok(k.calls.includes('mic-close') && k.calls.includes('leave'));
    if (phase !== 'subscribe') assert.ok(!k.calls.includes('publish'));
    assert.ok(!k.calls.includes('play'));
  }
});

test('4-02 / 4-05 迟到同意、旧正文和撤销后的媒体回包不能越过重开边界', async (t) => {
  let now = 100;
  const states = [],
    commands = [];
  const offer = {
    mode: 'local',
    status: 'pending',
    revision: 3,
    kind: 'text',
    messages: [],
    from: '合成',
    id: rnd(),
    expiresAt: 9000,
  };
  const accepted = { ...offer, status: 'accepted', revision: 4 };
  const previous = {
    ...accepted,
    messages: [{ from: 'sender', clientId: 'old', text: '模拟旧正文' }],
  };
  let reply = offer;
  const deferred = Promise.withResolvers();
  const api = async (_path, cmd) => {
    if (!cmd) return reply;
    commands.push(cmd.action);
    if (cmd.action === 'accept') return deferred.promise;
    return { ...reply, status: 'ended', revision: 10, messages: [] };
  };
  const client = receiver({ mode: 'local', api, change: (s) => states.push(s), now: () => now });
  t.after(() => client.close());
  client.start();
  await flush();
  const pending = client.accept();
  client.close();
  reply = previous;
  client.start();
  deferred.resolve(previous);
  await pending;
  await flush();
  assert.ok(!client.allowed('text') && states.every((s) => !s.messages?.length));
  assert.equal(await client.send('测试', 'late'), false);
  assert.ok(commands.includes('end') && !commands.includes('send'));
  client.close();
  const fresh = receiver({ mode: 'local', api, change: (s) => states.push(s), now: () => now });
  fresh.start();
  await flush();
  assert.ok(!fresh.allowed('text') && states.at(-1).status === 'ended');
  fresh.close();

  const request = Promise.withResolvers();
  const voice = { ...offer, kind: 'voice', id: rnd(), revision: 11 };
  const v = receiver({
    mode: 'local',
    now: () => now,
    change: (s) => states.push(s),
    api: async (path, cmd) => {
      if (path.endsWith('/media')) return request.promise;
      if (cmd?.action === 'accept') return { ...voice, status: 'accepted', revision: 12 };
      return voice;
    },
  });
  t.after(() => v.close());
  v.start();
  await flush();
  assert.equal(await v.accept(), true);
  const media = v.media(new AbortController().signal);
  v.close();
  request.resolve({ mode: 'local' });
  await assert.rejects(media, /expired/);
  assert.equal(v.allowed('voice'), false);
});

const chrome =
  process.env.PUPPETEER_EXECUTABLE_PATH ||
  [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].find(existsSync);
test(
  '4-03 / 4-23 独立 Mac 页角落耳机、主动拒绝与加入，缺 SDK 可退，离线验证官方 Web SDK 导出',
  {
    skip: !chrome && '需要已安装的 Chrome',
    timeout: 22000,
  },
  async (t) => {
    const { app, sender, invite } = await isolated(t);
    const browser = await puppeteer.launch({
      executablePath: chrome,
      pipe: true,
      headless: true,
      args: [
        '--disable-background-networking',
        '--no-first-run',
        '--disable-component-update',
        '--disable-sync',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      ],
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(4800);
    let sdk = 0,
      media = 0;
    await page.setRequestInterception(true);
    page.on('request', (r) => {
      const url = new URL(r.url());
      if (url.origin !== app.peer) return void r.abort('blockedbyclient');
      if (url.pathname === '/agora-sdk.js' && ++sdk === 1) return void r.abort('failed');
      if (url.pathname === '/api/encounter/media') media++;
      void r.continue();
    });
    await page.evaluateOnNewDocument(() => {
      window.physicalCalls = 0;
      const forbidden = () => {
        window.physicalCalls++;
        throw Error('offline_only');
      };
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
        value: forbidden,
        writable: true,
        configurable: true,
      });
      window.WebSocket = class {
        constructor() {
          forbidden();
        }
      };
    });
    await page.goto(app.peer);
    await page.waitForSelector('[data-phase="idle"]');
    async function openCall() {
      await page.waitForSelector('.incoming canvas');
      assert.equal(await page.$('.invitation,#accept,#decline,.timer:not([hidden]),#join'), null);
      assert.equal(await page.$eval('.incoming', (el) => el.textContent), '');
      assert.equal(sdk + media, 0);
      await page.click('#call-badge');
      await page.waitForSelector('.invitation .choice:not([aria-disabled])');
      assert.equal(await page.evaluate(() => document.activeElement.id), 'decline');
    }
    await invite('voice');
    await openCall();
    await page.click('#fold');
    await openCall();
    await page.click('#decline');
    await page.waitForSelector('[data-phase="declined"]');
    assert.ok(sdk === 0 && media === 0);
    await invite('voice');
    await openCall();
    await page.click('#accept');
    await page.waitForSelector('#join:enabled');
    assert.ok(sdk === 0 && media === 0);
    await page.click('#join');
    await page.waitForSelector('[data-phase="error"] #join');
    assert.ok(sdk === 1 && media === 1);
    // Exercise only the real loader and type surface. No cloud join or capture.
    const loaded = await page.evaluate(async () => {
      const { loadWebRtc } = await import('/rtc.mjs');
      const rtc = await loadWebRtc();
      rtc.setLogLevel(4);
      rtc.disableLogUpload();
      return (
        rtc.VERSION === '4.24.9' &&
        ['on', 'off', 'createClient', 'createMicrophoneAudioTrack'].every(
          (name) => typeof rtc[name] === 'function',
        )
      );
    });
    assert.ok(loaded && sdk === 2);
    assert.equal(await page.evaluate(() => window.physicalCalls), 0);
    await page.click('#hangup');
    await page.waitForSelector('[data-phase="ended"]');
    assert.equal((await sender('/api/encounter')).status, 'ended');
  },
);

test('4-16 / 4-18 / 4-19 / 4-23 模型与通知均为本地替身，语聊与两类来信无内容，通知不代替同意', async (t) => {
  let rating = 'friendly';
  const notificationsSeen = [],
    actions = [];
  const example = '最近在听什么歌？';
  const guard = [];
  const notifications = createRokidNotifications({
    token: rnd(),
    accountId: rnd(),
    agentId: rnd(),
    // No network: check only the allowlisted fields, never retain the raw
    // envelope, credentials, original, user alias or transport identifiers.
    fetcher: async (_url, { body }) => {
      const { message } = JSON.parse(body);
      notificationsSeen.push(
        message.content === '鲸遇 · 新来信'
          ? 'friendly'
          : message.content === '△ 可能冒犯'
            ? 'caution'
            : message.content === '鲸遇 · 语聊邀请'
              ? 'voice'
              : 'invalid',
      );
      guard.push(
        message.tool.name === 'pages/inbox/index' &&
          Object.keys(message.tool.parameters.properties).length === 0 &&
          Object.keys(message).sort().join(',') === 'agent_id,content,tool' &&
          !body.includes(example) &&
          !body.includes('小鲸'),
      );
      // The second notification fails. Its failure cannot manufacture an
      // acceptance or suppress the already confirmed RTM delivery.
      return Response.json({ code: 1, data: { success: notificationsSeen.length !== 2 } });
    },
  });
  const { sender, peer, invite, match } = await isolated(t, {
    simulated: true,
    notifications,
    textModel: async () => ({ safe: true, rating }),
    observe: (role, frame) => {
      const { action } = frame;
      actions.push(role + '-' + action);
      if (action === 'deliver') {
        guard.push(
          Object.keys(frame).sort().join(',') === 'action,expiresAt,from,id,kind,preview' &&
            Object.keys(frame.preview).join(',') === 'rating' &&
            frame.preview.rating === rating &&
            !JSON.stringify(frame).includes(example),
        );
      } else if (action === 'send') {
        guard.push(
          actions.at(-2) === 'peer-accept' && frame.text === example && frame.from === 'sender',
        );
      }
    },
  });
  const path = '/api/encounter';
  for (const kind of ['friendly', 'caution']) {
    rating = kind;
    const { matchId } = await match();
    const drafted = await sender(path + '/compose', { action: 'prepare', matchId, text: example });
    assert.ok(drafted.source === 'model' && drafted.rating === kind);
    const command = {
      action: 'deliver',
      matchId,
      draftId: drafted.draftId,
      clientId: rnd(),
      gesture: 'pat',
    };
    const { id } = await sender(path, command);
    await sender(path, command);
    await flush();
    assert.equal(actions.at(-1), 'sender-deliver');
    assert.equal((await peer(path)).status, 'unread');
    if (kind === 'friendly') await peer(path, { action: 'decline', id });
    else {
      const accepted = await peer(path, { action: 'accept', id });
      assert.ok(accepted.messages.length === 1 && accepted.messages[0].text === example);
      await peer(path, { action: 'end', id });
    }
  }
  assert.deepEqual(actions, [
    'sender-deliver',
    'peer-decline',
    'sender-deliver',
    'peer-accept',
    'sender-send',
    'peer-end',
  ]);
  const call = await invite('voice');
  await flush();
  assert.equal((await peer(path)).status, 'pending');
  assert.equal(actions.at(-1), 'sender-invite');
  await peer(path, { action: 'decline', id: call.id });
  assert.deepEqual(notificationsSeen, ['friendly', 'caution', 'voice']);
  assert.ok(guard.length === 6 && guard.every(Boolean));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest, createServer } from 'node:http';
import { once } from 'node:events';
import { startStagePeer } from '../mac/stage-peer.mjs';
import { startJingyuAgora } from '../server/jingyu-main.mjs';

const presence = '/api/nearby/presence',
  current = '/api/nearby/current';
const chat = '/api/encounter',
  receiving = chat + '/receiving',
  media = chat + '/media',
  play = chat + '/play';
const profile = '/api/whale',
  match = '/api/nearby/match',
  confirm = '/api/nearby/confirm';
const on = { online: true, visible: true, frequencyHz: null };
const off = { ...on, online: false, visible: false };
const empty = { state: 'empty' };
const days = Array.from({ length: 7 }, (_, i) => ({
  date: '2024-03-0' + (i + 1),
  restingBpm: 64,
  sleepHours: 7,
  steps: 8300,
}));

// All credentials, history and HTTP listeners in these tests are throwaway.
// Setting no file keeps the real stage role profiles entirely in memory.
async function pair(t) {
  const sender = randomUUID(),
    peerToken = randomUUID();
  let now = Date.now();
  const app = await startJingyuAgora({
    env: { JINGYU_SENDER_TOKEN: sender, JINGYU_PEER_TOKEN: peerToken, JINGYU_BIND_LAN: '0' },
    publicReplay: { sender: days, peer: days },
    stageWearable: true,
    stageLocal: true,
    now: () => now,
  });
  const events = [];
  app.server.prependListener('request', (req) => {
    events.push([
      req.headers.authorization === 'Bearer ' + peerToken ? 'peer' : 'sender',
      req.method,
      req.url,
    ]);
  });
  const host = await startStagePeer({ origin: app.origin, peerToken, mode: 'local' });
  t.after(async () => {
    await host.close();
    await app.close();
  });
  async function send(path, body, status = 200, headers = {}) {
    const response = await fetch(app.origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + sender,
        ...headers,
      },
      body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
    const result = await response.json();
    assert.equal(response.status, status, path + ' ' + String(result.error ?? ''));
    return result;
  }
  const page = await windowClient(host.url);
  async function setup(enabled = true) {
    await send(profile, { preference: 'feminine' });
    await page(presence, on);
    await page(profile, { preference: 'masculine' });
    await page(receiving, { enabled });
  }
  async function matched() {
    const candidate = await send(match, {});
    assert.equal(candidate.state, 'found');
    assert.equal(candidate.canContact, false);
    assert.deepEqual(await page(current), empty);
    const result = await send(confirm, { matchId: candidate.matchId });
    assert.deepEqual(await page(current), result);
    return result.matchId;
  }
  return {
    sender,
    peerToken,
    app,
    host,
    events,
    page,
    send,
    setup,
    matched,
    tick: (n) => {
      now += n;
    },
  };
}
async function windowClient(url) {
  const response = await fetch(url);
  assert.equal(response.status, 200);
  const html = await response.text();
  const key = html.match(/data-window="([0-9a-f]+)"/)?.[1];
  assert.ok(key);
  async function client(path, body, status = 200, visit = 1, more = {}) {
    const post = body !== undefined;
    const result = await fetch(url + path, {
      headers: {
        'x-jingyu-window': key,
        'x-jingyu-visit': String(visit),
        ...(post ? { origin: url, 'content-type': 'application/json' } : {}),
        ...more,
      },
      method: post ? 'POST' : 'GET',
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    assert.equal(result.status, status, path);
    if (result.headers.get('content-type') === 'audio/wav')
      return Buffer.from(await result.arrayBuffer());
    return result.json();
  }
  return Object.assign(client, { html, key });
}
function raw(url, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (response) => {
      response.resume();
      resolve(response);
    });
    req.once('error', reject);
    req.end();
  });
}

test('M01/M02 仅用户激活的本机顶层链接和直接打开可加载，未激活不触及服务', async (t) => {
  const { app, host, page, events, peerToken, sender } = await pair(t);
  assert.deepEqual(events, []);
  assert.ok(
    !page.html.includes(peerToken) &&
      !page.html.includes(sender) &&
      !page.html.includes(app.origin),
  );
  assert.doesNotMatch(page.html, /模拟|演示|公开样本|测试数据|demo|调试|iframe/i);
  const headers = {
    'sec-fetch-site': 'same-site',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-dest': 'document',
    'sec-fetch-user': '?1',
  };
  const open = await raw(host.url, headers);
  assert.equal(open.statusCode, 200);
  assert.equal(open.headers['x-frame-options'], 'DENY');
  assert.match(open.headers['permissions-policy'], /microphone=\(\)/);
  assert.match(open.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal((await raw(host.url, { ...headers, 'sec-fetch-site': 'none' })).statusCode, 200);
  for (const patch of [
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-mode': 'cors' },
    { 'sec-fetch-mode': 'no-cors' },
    { 'sec-fetch-dest': 'iframe' },
    { 'sec-fetch-dest': 'frame' },
    { 'sec-fetch-user': '?0' },
    { 'sec-fetch-user': '' },
    { 'x-forwarded-host': 'other' },
    { origin: 'http://127.0.0.1:11111' },
    { host: 'other.invalid' },
    { authorization: 'Bearer ' + peerToken },
  ])
    assert.equal((await raw(host.url, { ...headers, ...patch })).statusCode, 403);
  const { ['sec-fetch-user']: _, ...unactivated } = headers;
  assert.equal((await raw(host.url, unactivated)).statusCode, 403);
  assert.equal((await raw(host.url, headers, 'POST')).statusCode, 403);
  for (const suffix of [profile, presence, '/mac/web/stage-peer.mjs', '/?peer=true'])
    assert.equal(
      (
        await raw(host.url + suffix, {
          ...headers,
          'x-jingyu-window': page.key,
          'x-jingyu-visit': '1',
        })
      ).statusCode,
      403,
    );
  for (const dest of ['document', 'iframe', 'frame', 'object', 'embed'])
    assert.equal(
      (
        await raw(host.url + profile, {
          ...headers,
          'sec-fetch-site': 'same-origin',
          'sec-fetch-dest': dest,
          'x-jingyu-window': page.key,
          'x-jingyu-visit': '1',
        })
      ).statusCode,
      403,
    );
  for (const path of [
    '/mac/stage-gateway.mjs',
    '/agent/configuration.js',
    '/agent/pages/meet/api.js',
    '/agent/pages/meet/capture.js',
    '/agent/pages/meet/speech.js',
    '/agora-sdk.js',
    '/inbox-bundle',
    '/api/memories',
    '/api/moment',
    '/api/whale/ingest',
    match,
    confirm,
    '/voice/model',
    '/api/nearby/position',
    '/api/encounter/compose',
    '/api/encounter/clip',
    '/api/whale?role=sender',
  ])
    assert.equal((await raw(host.url + path)).statusCode, 404);
  assert.equal((await raw(host.url + profile)).statusCode, 403);
  await page(profile, undefined, 410);
  await page(presence, on, 403, 1, { 'x-jingyu-window': 'wrong' });
  await page(presence, on, 403, 1, { origin: 'null' });
  assert.deepEqual(events, []);
  await assert.rejects(
    startStagePeer({ origin: 'https://example.invalid', peerToken }),
    /isolated_origin/,
  );
  await assert.rejects(startStagePeer({ origin: app.origin, peerToken: 'x' }), /isolated_peer/);
  const wrong = await startStagePeer({ origin: app.origin, peerToken: sender, mode: 'local' });
  try {
    const w = await windowClient(wrong.url);
    await w(presence, on, 403);
    assert.deepEqual(events, [['sender', 'GET', receiving]]);
  } finally {
    await wrong.close();
  }
});

test('M02/M05/M06 真实 stageLocal 档案、非对称调频、收信与附近资格互相独立', async (t) => {
  const { host, page, send, events, setup, matched } = await pair(t);
  for (const body of [
    { ...on, online: 1 },
    { ...on, visible: null },
    { ...on, role: 'sender' },
    ...['51.8', 46.9, 57.1, 51.85, []].map((frequencyHz) => ({ ...on, frequencyHz })),
  ])
    await page(presence, body, 400);
  assert.equal(events.length, 0);
  await setup(false);
  const other = await windowClient(host.url);
  await other(presence, on, 409);
  await other(profile, undefined, 403);
  await other(presence, off);
  const a = await send(profile);
  assert.equal(a.settings.preference, 'feminine');
  assert.equal((await page(profile)).settings.preference, 'masculine');
  for (const patch of [
    { source: 'personal' },
    { onboarded: true },
    { threshold: 100 },
    { preference: 'other' },
    { gesture: 'pat' },
    {},
  ])
    await page(profile, patch, 400);
  const b = await page(profile, {
    userId: '小汐',
    impactStyle: 'excited',
    chargeLevel: 'surge',
    threshold: 71,
  });
  assert.equal(b.settings.userId, '小汐');
  assert.equal(b.settings.chargeLevel, 'surge');
  assert.deepEqual(await page(receiving), { enabled: false });
  await page(receiving, '{"enabled":false,"enabled":true}', 400);
  await page(receiving, { enabled: true, role: 'peer' }, 400);
  assert.equal(
    events.filter(
      ([role, method, path]) => role === 'peer' && method === 'POST' && path === receiving,
    ).length,
    1,
  );
  for (const hz of [47, 57, a.portrait.band.lowHz, a.portrait.band.highHz, 51.8, null]) {
    await page(presence, { ...on, frequencyHz: hz });
    const peer = await page(profile);
    const last = peer.portrait.historyHz.at(-1);
    assert.equal(peer.portrait.historyHz.length, 30);
    assert.equal(peer.portrait.frequencyHz, hz ?? b.portrait.frequencyHz);
    assert.equal(last.frequencyHz, peer.portrait.frequencyHz);
    assert.equal(last.lowHz, peer.portrait.band.lowHz);
    assert.equal(last.highHz, peer.portrait.band.highHz);
    assert.notEqual(last.lowHz + last.highHz, last.frequencyHz * 2);
    assert.deepEqual(peer.live, b.live);
    assert.deepEqual(peer.settings, b.settings);
    assert.deepEqual(await send(profile), a);
    if (hz === 47 || hz === 57) assert.deepEqual(await send(match, {}), empty);
    else {
      const matchId = await matched();
      assert.equal((await page(current)).canContact, false);
      await send('/api/moment', { matchId, action: 'discard' });
    }
  }
  await page(presence, { ...on, visible: false });
  assert.deepEqual(await send(match, {}), empty);
  await page(presence, on);
  const id = await matched();
  await page(receiving, { enabled: true });
  assert.equal((await page(current)).canContact, true);
  const invite = await send(chat, { action: 'invite', kind: 'voice', matchId: id });
  assert.equal((await page(chat)).status, 'pending');
  await page(receiving, { enabled: false });
  assert.equal((await page(current)).matchId, id);
  assert.equal((await page(current)).canContact, false);
  await page(chat, { action: 'accept', id: invite.id }, 403);
  await page(receiving, { enabled: true });
  await page(current);
  assert.notEqual((await page(chat)).status, 'pending');
  await page(presence, off);
  assert.deepEqual(await send(match, {}), empty);
  await page(presence, on, 410);
  await page(presence, on, 200, 2);
  await page(presence, off, 200, 1);
  assert.deepEqual(await page(current, undefined, 200, 2), empty);
  assert.equal((await page(profile, undefined, 200, 2)).settings.userId, '小汐');
  assert.equal((await send(match, {})).state, 'found');
  await Promise.all([host.close(), host.close()]);
  assert.deepEqual(await send(match, {}), empty);
});

function silence() {
  const wav = Buffer.alloc(204);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  return wav;
}

test('M03/M08/M10 送达和显式收下分离，附声、回复按 id 和回执授权，关闭后清空', async (t) => {
  const { setup, matched, send, page, events } = await pair(t);
  await setup();
  const matchId = await matched();
  const text = '你好，很高兴认识你！';
  const { draftId } = await send(chat + '/compose', { action: 'prepare', matchId, text });
  assert.equal((await page(chat)).status, 'idle');
  const wav = silence();
  await send(chat + '/clip', wav, 200, { 'content-type': 'audio/wav', 'x-jingyu-draft': draftId });
  const clientId = randomUUID();
  const { id } = await send(chat, {
    action: 'deliver',
    draftId,
    matchId,
    gesture: 'pat',
    hasVoice: true,
    clientId,
  });
  const unopened = await page(chat);
  assert.equal(unopened.status, 'unread');
  assert.deepEqual(unopened.messages, []);
  assert.doesNotMatch(JSON.stringify(unopened), /pat|hasVoice|认识你|draftId|settings|sampledAt/);
  const reply = { id, action: 'send', text: '海边见！', clientId: randomUUID() };
  await page(chat, reply, 403);
  await page(play, { id, clientId }, 403);
  await page(chat, { action: 'accept', id: randomUUID() }, 403);
  await page(chat, { action: 'invite', id }, 403);
  await page(chat, { action: 'deliver', id }, 403);
  const accepted = await page(chat, { action: 'accept', id });
  assert.deepEqual(accepted.messages[0], {
    from: 'sender',
    text,
    gesture: 'pat',
    clientId,
    hasVoice: true,
  });
  assert.equal(
    events.some(([, , url]) => url === play),
    false,
  );
  await page(media, { id }, 403);
  await page(play, { id, clientId: randomUUID() }, 403);
  assert.deepEqual(await page(play, { id, clientId }), wav);
  assert.equal((await page(chat, reply)).messages.length, 2);
  assert.equal((await page(chat, reply)).messages.length, 2);
  assert.equal((await send(chat)).messages.at(-1).text, reply.text);
  await page(presence, off);
  await page(play, { id, clientId }, 410);
  await page(chat, reply, 410);
  await page(presence, on, 200, 2);
  assert.deepEqual(await page(current, undefined, 200, 2), empty);
  await page(chat, { id, action: 'accept' }, 403, 2);
});

test('M11/M12 本机两端各自手动加入且只发一次许可，旧窗口与过期邀请均不能重用', async (t) => {
  const { setup, matched, send, page, events, tick } = await pair(t);
  await setup();
  const matchId = await matched();
  const { id } = await send(chat, { action: 'invite', kind: 'voice', matchId });
  const count = () => events.filter(([role, , path]) => role === 'peer' && path === media).length;
  await page(media, { id }, 403);
  assert.equal((await page(chat)).status, 'pending');
  await page(media, { id }, 403);
  assert.equal((await page(chat, { action: 'accept', id })).status, 'accepted');
  assert.equal(count(), 0);
  await page(media, { id: randomUUID() }, 403);
  await page(chat, { id, action: 'send', clientId: randomUUID(), text: '无权回复' }, 403);
  assert.deepEqual(await page(media, { id }), { mode: 'local' });
  assert.deepEqual(await send(media, { id }), { mode: 'local' });
  await page(media, { id }, 409);
  assert.equal(count(), 1);
  assert.equal((await page(chat, { id, action: 'end' })).status, 'ended');
  await page(media, { id }, 403);
  assert.deepEqual(await page(current), empty);
  const next = await matched();
  const nextCall = await send(chat, { action: 'invite', kind: 'voice', matchId: next });
  await page(chat);
  tick(12001);
  assert.deepEqual(await page(current), empty);
  await page(chat, { id: nextCall.id, action: 'accept' }, 403);
  await page(media, { id: nextCall.id }, 403);
  assert.equal(count(), 1);
  assert.deepEqual(await send(match, {}), empty);
});

// A loopback responder can release replies in an order that is hard to
// reproduce on a fast Mac. Its profile is taken from the in-memory stage.
async function controlled(t, mode = 'local') {
  const { send, peerToken } = await pair(t);
  const own = await send(profile, { preference: 'masculine' }, 200, {
    authorization: 'Bearer ' + peerToken,
  });
  const id = randomUUID(),
    now = Date.now();
  const found = {
    state: 'found',
    route: 'nearby',
    matchId: randomUUID(),
    expiresAt: now + 80000,
    score: 93,
    appliedThreshold: 75,
    canContact: true,
  };
  const topic = {
    mode,
    kind: 'voice',
    from: '小鲸AB12',
    id,
    revision: 1,
    status: 'pending',
    expiresAt: now + 20000,
    messages: [],
  };
  const routes = {
    [profile]: () => own,
    [receiving]: () => ({ enabled: true }),
    [current]: () => found,
    [presence]: () => ({ ok: true }),
    [chat]: () => topic,
    [media]: () => ({ mode }),
  };
  const calls = [];
  const server = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts).toString()) : undefined;
    calls.push([req.url, body]);
    if (req.headers.authorization !== 'Bearer ' + peerToken || !routes[req.url])
      return res.writeHead(403).end();
    const result = await routes[req.url](body);
    if (!res.destroyed)
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = await startStagePeer({
    origin: 'http://127.0.0.1:' + server.address().port,
    peerToken,
    mode,
  });
  t.after(async () => {
    try {
      await host.close();
    } finally {
      server.close();
      server.closeAllConnections();
    }
  });
  const page = await windowClient(host.url);
  const start = async () => {
    await page(presence, on);
    await page(current);
    return page(chat);
  };
  return { routes, own, found, topic, start, page, calls, now };
}

test('M03/M05/M08 个人或错角色档案不能上线，回执只投影本端字段，拒绝旁路或沿用旧同意', async (t) => {
  const { own, page, found, topic, routes, calls } = await controlled(t);
  for (const extra of [
    { source: 'personal' },
    { wearable: false },
    { role: 'sender' },
    { demoPeer: 'ai' },
  ]) {
    routes[profile] = () => ({ ...own, ...extra });
    await page(presence, on, 403);
  }
  assert.equal(
    calls.some(([path]) => path === presence),
    false,
  );
  const hidden = 'private-fragment';
  const extra = {
    assistant: hidden,
    position: hidden,
    communication: hidden,
    camera: hidden,
    draft: hidden,
    token: hidden,
    feedback: hidden,
  };
  routes[profile] = () => ({
    ...own,
    ...extra,
    live: { ...own.live, ...extra },
    settings: { ...own.settings, ...extra },
    portrait: {
      ...own.portrait,
      ...extra,
      historyHz: own.portrait.historyHz.map((row) => ({ ...row, ...extra })),
    },
  });
  routes[current] = () => ({ ...found, ...extra });
  await page(presence, on);
  assert.ok(!JSON.stringify(await page(profile)).includes(hidden));
  assert.deepEqual(await page(current), found);
  routes[chat] = () => ({
    ...topic,
    ...extra,
    kind: 'text',
    status: 'accepted',
    messages: [{ from: 'sender', text: hidden, clientId: randomUUID(), gesture: 'pat' }],
  });
  const denied = await page(chat, undefined, 410);
  assert.ok(!JSON.stringify(denied).includes(hidden));
  await page(media, { id: topic.id }, 403);
  assert.equal(
    calls.some(([path]) => path === media),
    false,
  );
});

test('M03/M10 轮询先于收下回执也不解封，较早的未读包晚到不覆盖正文，结束回执可晚于清场', async (t) => {
  const { page, topic, start, routes } = await controlled(t);
  const { id } = topic;
  const unread = { ...topic, kind: 'text', status: 'unread', preview: { rating: 'friendly' } };
  const accepted = {
    ...topic,
    kind: 'text',
    revision: 2,
    status: 'accepted',
    messages: [{ from: 'sender', text: '海上见', clientId: randomUUID(), gesture: 'stroke' }],
  };
  routes[chat] = () => unread;
  assert.deepEqual(await start(), unread);
  const old = Promise.withResolvers(),
    first = Promise.withResolvers();
  routes[chat] = () => {
    first.resolve();
    return old.promise;
  };
  const late = page(chat);
  await first.promise;
  const approve = Promise.withResolvers(),
    ready = Promise.withResolvers();
  routes[chat] = (body) => {
    if (body?.action === 'accept') {
      ready.resolve();
      return approve.promise;
    }
    return accepted;
  };
  const receipt = page(chat, { action: 'accept', id });
  await ready.promise;
  assert.deepEqual(await page(chat), unread);
  await page(chat, { action: 'accept', id }, 409);
  await page(chat, { action: 'send', id, text: '拒绝透传', clientId: randomUUID() }, 403);
  approve.resolve(accepted);
  assert.deepEqual(await receipt, accepted);
  old.resolve(unread);
  assert.deepEqual(await late, accepted);
  const done = Promise.withResolvers(),
    ended = Promise.withResolvers();
  routes[chat] = () => {
    ended.resolve();
    return done.promise;
  };
  const result = page(chat, { action: 'end', id });
  await ended.promise;
  routes[current] = () => empty;
  assert.deepEqual(await page(current), empty);
  await page(chat, { action: 'send', id, text: '收尾后拒绝', clientId: randomUUID() }, 403);
  done.resolve({ ...accepted, status: 'ended', revision: 3, messages: [] });
  assert.equal((await result).status, 'ended');
});

test('M11 仍在同频但语聊同意已过期时，网关在转发本机加入前拒绝', async (t) => {
  const { topic, now, start, page, calls, routes } = await controlled(t);
  const { id } = topic;
  await start();
  routes[chat] = () => ({ ...topic, status: 'accepted', revision: 2, expiresAt: now + 2500 });
  await page(chat, { id, action: 'accept' });
  const clock = t.mock.method(Date, 'now', () => now + 2501);
  try {
    await page(media, { id }, 403);
  } finally {
    clock.mock.restore();
  }
  assert.equal(
    calls.some(([path]) => path === media),
    false,
  );
});

test('M11 非本机模式严格检查 Web RTC 身份，拒绝本机回执和发起端连接字段', async (t) => {
  const { topic, start, page, calls, routes } = await controlled(t, 'agora');
  const { id } = topic;
  const grant = {
    mode: 'agora',
    uid: 'agent-' + randomUUID(),
    appId: randomUUID(),
    token: randomUUID(),
    channel: randomUUID(),
  };
  await start();
  await page(media, { id }, 403);
  assert.equal(
    calls.some(([path]) => path === media),
    false,
  );
  routes[chat] = () => ({ ...topic, status: 'accepted', revision: 2 });
  await page(chat, { id, action: 'accept' });
  for (const bad of [
    { mode: 'local' },
    { ...grant, connection: { uid: 1 } },
    { ...grant, uid: 'aiui-' + randomUUID() },
  ]) {
    routes[media] = () => bad;
    const denied = await page(media, { id }, 502);
    assert.ok(!JSON.stringify(denied).includes(grant.token));
  }
  routes[media] = () => ({ ...grant, otherSecret: randomUUID() });
  assert.deepEqual(await page(media, { id }), grant);
});

test(
  'M11 未同意时只收到加入请求头也应立即拒绝，不等正文携带之后的许可',
  { timeout: 3500 },
  async (t) => {
    const { page, host, setup, matched, send, events } = await pair(t);
    await setup();
    const { id } = await send(chat, { matchId: await matched(), action: 'invite', kind: 'voice' });
    await page(chat);
    const request = httpRequest(host.url + media, {
      method: 'POST',
      headers: {
        origin: host.url,
        'content-type': 'application/json',
        'content-length': JSON.stringify({ id }).length,
        'x-jingyu-window': page.key,
        'x-jingyu-visit': '1',
      },
    });
    t.after(() => request.destroy());
    const response = once(request, 'response');
    request.flushHeaders();
    const [denied] = await response;
    denied.resume();
    assert.equal(denied.statusCode, 403);
    assert.equal(
      events.some(([, , path]) => path === media),
      false,
    );
    await page(chat, { id, action: 'accept' });
    assert.deepEqual(await page(media, { id }), { mode: 'local' });
    assert.equal(events.filter(([, , path]) => path === media).length, 1);
  },
);

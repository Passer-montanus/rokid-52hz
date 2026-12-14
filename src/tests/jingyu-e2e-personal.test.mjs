import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import puppeteer from 'puppeteer-core';
import { startAgoraPeer, startLocal } from '../mac/host.mjs';
import { peerGateway } from '../mac/personal-gateway.mjs';
import { packSender } from '../scripts/jingyu-sender.mjs';
import { createPersonalProfile, createPublicReplayProfile } from '../server/whale-personal.mjs';
import { makeService } from '../server/service.mjs';

const exec = promisify(execFile);
const random = () => randomBytes(24).toString('hex');
const positionUrl = '/api/nearby/position',
  nearby = '/api/nearby/match',
  receiving = '/api/encounter/receiving';
const profile = '/api/whale',
  ingest = '/api/whale/ingest';
const headers = { 'x-jingyu-view': '1', 'content-type': 'application/json' };
const localOrigin = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
};
const fix = () => ({
  position: { latitude: 0, longitude: 0, accuracy: 10, timestamp: Date.now() },
});
const batch = (n = 7) => ({
  source: 'manual',
  days: Array.from({ length: n }, (_, i) => ({
    at: (Math.floor(Date.now() / 86400000) - i - 1) * 86400000,
    restingBpm: 61,
    sleepHours: 7.75,
    steps: 6123,
  })),
});
const jpeg = Buffer.from([0xff, 0xd8, ...Buffer.from('test-only-jingyu-image-never-log')]);
const geometry = () => ({
  w: 960,
  h: 640,
  mask: Array.from({ length: 108 }, () => [48, 132]),
  faces: [{ rect: [0.4, 0.16, 0.08, 0.115], confidence: 0.98, pixels: 90 }],
  boxes: [[0.3, 0.11, 0.28, 0.84, 0.8]],
  poses: [
    [
      [1, 0.34, 0.33, 0.97],
      [2, 0.54, 0.33, 0.97],
    ],
  ],
});

// No launch entry, native model, credentials or cloud clients. Only the
// matcher, authenticated service and peer gateway run on random loopback ports.
async function setup(t, replay = false) {
  const root = await mkdtemp(join(tmpdir(), 'jingyu-private-test-'));
  const token = random(),
    peerToken = random();
  // Made-up, intentionally gapped days, never a copy of either participant.
  const person = (offset) =>
    replay
      ? createPublicReplayProfile({
          days: [1, 2, 4, 6, 7, 8, 9].map((day) => ({
            date: '2001-01-0' + day,
            restingBpm: 61 + offset,
            sleepHours: 7.75,
            steps: 6100 + day + offset,
          })),
        })
      : createPersonalProfile();
  const whale = person(0),
    peerWhale = person(1);
  const paths = new Set(),
    logs = [];
  let app, browser;
  const backend = makeService({
    settings: { token },
    peerToken,
    whale,
    peerWhale,
    memoriesDir: join(root, 'memories'),
    detector: { analyze: geometry },
    transport: { mode: 'agora', connected: () => true, exchange: async () => true },
    voiceAdapters: { textModel: async () => ({ safe: true, rating: 'friendly' }) },
    log: (...parts) => logs.push(parts),
  });
  backend.server.on('request', (req) => {
    paths.add(req.url);
  });
  t.after(async () => {
    try {
      await browser?.close();
      await app?.close();
      assert.ok(!app?.listening());
    } finally {
      await backend.close();
      await rm(root, { recursive: true, force: true });
    }
    assert.ok([...paths].every((path) => /^\/api\/[a-z/]+$/.test(path)));
    assert.ok(
      ![
        token,
        peerToken,
        'restingBpm',
        '6123',
        'latitude',
        'longitude',
        'snapshot-opaque',
        'test-only-jingyu',
        '用户别名',
        '合成海星',
        'never_forward',
        '甲'.repeat(11),
      ].some((value) => JSON.stringify(logs).includes(value)),
    );
  });
  const origin = await localOrigin(backend.server);
  app = await startAgoraPeer({ origin, peerToken });
  function client(base, authorization) {
    return async (path, data, expected = 200, extra = {}) => {
      const image = Buffer.isBuffer(data);
      const result = await fetch(base + path, {
        method: data === undefined ? 'GET' : 'POST',
        headers: {
          ...headers,
          ...(authorization ? { authorization: 'Bearer ' + authorization } : {}),
          ...(image ? { 'content-type': 'image/jpeg' } : {}),
          ...extra,
        },
        redirect: 'error',
        body: image ? data : JSON.stringify(data),
        signal: AbortSignal.timeout(5500),
      });
      assert.equal(result.status, expected, path);
      assert.equal(result.headers.get('cache-control'), 'no-store');
      return result.json();
    };
  }
  return {
    root,
    origin,
    token,
    peerToken,
    whale,
    peerWhale,
    app,
    paths,
    peer: client(app.peer),
    sender: client(origin, token),
    setBrowser: (value) => {
      browser = value;
    },
  };
}

test('v0.2.4 4-02/03 真实接收入口验证角色和 personal 来源，仅允许本人资料、导入、定位与原接收操作', async (t) => {
  const { app, origin, token, peerToken, whale, peerWhale, peer, sender } = await setup(t);
  await assert.rejects(startAgoraPeer({ origin, peerToken: token }));
  await assert.rejects(startAgoraPeer({ origin, peerToken: random() }));
  const page = await fetch(app.peer);
  assert.match(
    page.headers.get('permissions-policy'),
    /camera=\(\), geolocation=\(self\), microphone=\(self\)/,
  );
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const markup = await page.text();
  assert.ok(!markup.includes('模拟') && !markup.includes(token) && !markup.includes(peerToken));
  assert.equal((await fetch(app.peer + profile)).status, 403);
  for (const foreign of [{ origin }, { 'sec-fetch-site': 'cross-site' }])
    await peer(profile, undefined, 403, foreign);
  for (const path of [
    '/api/whale/status',
    '/api/whale/account',
    '/api/memories',
    '/api/moment',
    '/api/match',
    nearby,
    profile + '?role=sender',
    '/voice/sessions',
    '/inbox-bundle',
    '/lens-bundle',
  ])
    await peer(path, undefined, 403);
  for (const path of ['/api/memories', '/api/moment', '/api/match', nearby, '/voice/sessions'])
    await peer(path, {}, 403);
  for (const path of [
    '/scenes.mjs',
    '/sender.mjs',
    '/demo-speech.mjs',
    '/ink.mjs',
    '/foreground.mjs',
  ])
    assert.equal((await fetch(app.peer + path)).status, 404);
  await peer(profile, { threshold: 99, role: 'sender' }, 400);
  await peer('/api/whale/account', { userName: '用户别名' }, 403);
  await peer(profile, { userId: '用户别名' }, 400);
  await peer(profile, { threshold: 100 }, 400);
  await peer(ingest, { ...batch(), source: 'simulated' }, 400);
  await peer(ingest, { ...batch(), days: [{ ...batch().days[0], source: 'demo' }] }, 400);
  await peer(ingest, { ...batch(), days: [{ ...batch().days[0], userId: '用户别名' }] }, 400);
  await peer(
    ingest,
    {
      ...batch(),
      moments: [
        {
          at: Date.now(),
          source: 'device',
          liked: true,
          features: { posture: 'level', outline: 'medium' },
        },
      ],
    },
    400,
  );
  await peer(ingest, { ...batch(), role: 'sender' }, 400);
  await peer(ingest, { junk: 'x'.repeat(1024 * 1024) }, 413);
  await peer(positionUrl, { ...fix(), role: 'sender' }, 400);
  await peer(positionUrl, { position: { ...fix().position, accuracy: 40 } }, 400);
  await peer(positionUrl, { position: { ...fix().position, timestamp: Date.now() - 31000 } }, 400);
  assert.equal(peerWhale.snapshot().ready, false);
  const original = whale.snapshot();
  const view = await peer(profile, { gender: 'other', preference: 'any', threshold: 85 });
  assert.deepEqual(view, {
    source: 'personal',
    ready: false,
    portrait: null,
    settings: { gender: 'other', preference: 'any', threshold: 85 },
  });
  const data = batch();
  data.moments = [
    { at: Date.now() - 1, liked: true, features: { posture: null, outline: 'medium' } },
  ];
  data.windows = Array.from({ length: 150 }, (_, i) => ({
    at: Date.now() - 5000 - i,
    heartRateBpm: 78,
    active: false,
  }));
  assert.ok(JSON.stringify(data).length > 4096);
  const updated = await peer(ingest, data);
  assert.deepEqual(updated, { ...view, ready: true, portrait: { days: 7 } });
  assert.deepEqual(whale.snapshot(), original);
  assert.equal((await sender(profile)).ready, false);
  assert.deepEqual(await peer(positionUrl, fix()), { ok: true });
  assert.deepEqual(await peer(receiving), { enabled: false });
  assert.deepEqual(await peer(positionUrl, { position: null }), { ok: true });
  const demo = await startLocal({ seed: 'offline-test' });
  t.after(() => demo.close());
  const local = await fetch(demo.peer);
  assert.match(local.headers.get('permissions-policy'), /geolocation=\(\), microphone=\(\)/);
  for (const name of [profile, ingest, positionUrl])
    assert.equal(
      (await fetch(demo.peer + name, { headers, method: 'POST', body: '{}' })).status,
      403,
    );
});

test('v0.2.4 4-02/03 双方提供位置仍须接收；前台刷新保留轮次，撤回、迟到上传和关闭网关撤销附近许可', async (t) => {
  const { whale, peerWhale, app, peer, sender } = await setup(t);
  for (const p of [whale, peerWhale]) {
    p.ingest(batch());
    p.update({ preference: 'any', threshold: 60 });
  }
  await sender(positionUrl, fix());
  await peer(positionUrl, fix());
  assert.deepEqual(await sender(nearby, {}), { state: 'empty' });
  await peer(receiving, { enabled: true });
  const hit = await sender(nearby, {});
  assert.ok(hit.route === 'nearby' && hit.canContact && !hit.boxes && !hit.position);
  await delay(3);
  await peer(positionUrl, fix());
  await sender(positionUrl, fix());
  const again = await sender(nearby, {});
  assert.equal(again.matchId, hit.matchId);
  assert.equal(again.expiresAt, hit.expiresAt);

  const slow = httpRequest(app.peer + positionUrl, { method: 'POST', headers });
  const outcome = once(slow, 'response');
  slow.write('{"position":');
  await delay(40);
  await peer(positionUrl, { position: null });
  slow.end(JSON.stringify(fix().position) + '}');
  const [rejected] = await outcome;
  rejected.resume();
  assert.equal(rejected.statusCode, 409);
  assert.deepEqual(await sender(nearby, {}), { state: 'empty' });
  assert.deepEqual(await sender('/api/moment'), { current: null });
  await sender('/api/encounter', { action: 'invite', kind: 'voice', matchId: hit.matchId }, 410);
  await peer(positionUrl, fix());
  const next = await sender(nearby, {});
  assert.ok(next.matchId && next.matchId !== hit.matchId);
  await app.close();
  assert.deepEqual(await sender(nearby, {}), { state: 'empty' });
});

test('v0.2.4 4-02 无效或没传完的新请求不能覆盖撤回，旧请求也不能让位置复现', async (t) => {
  const { origin, peerToken, whale, peerWhale, peer, sender } = await setup(t);
  const gateway = peerGateway(origin, peerToken);
  await gateway.verify();
  t.after(() => gateway.close());
  for (const person of [whale, peerWhale]) {
    person.ingest(batch());
    person.update({ preference: 'any', threshold: 60 });
  }
  await peer(receiving, { enabled: true });
  await sender(positionUrl, fix());
  const admit = () => gateway.admit('POST ' + positionUrl);
  const payload = (data) => Buffer.from(JSON.stringify(data));
  await admit()(positionUrl, payload(fix()));
  assert.equal((await sender(nearby, {})).route, 'nearby');
  const old = admit(),
    revoke = admit(),
    invalid = admit();
  admit(); // This request is interrupted after admission, before its body.
  await assert.rejects(invalid(positionUrl, payload({})), { status: 400 });
  assert.deepEqual(await revoke(positionUrl, payload({ position: null })), { ok: true });
  await assert.rejects(old(positionUrl, payload(fix())), { status: 409 });
  assert.deepEqual(await sender(nearby, {}), { state: 'empty' });
});

test('v0.2.4 4-03 拒绝模拟档或错误模式，不接受上游重定向及回显的体征和位置', async (t) => {
  const peerToken = random();
  let mode = 'local',
    source = 'personal',
    leaked = false,
    redirect = false,
    extra = false;
  const service = createServer((req, res) => {
    if (req.url === '/unexpected') leaked = true;
    if (redirect) return res.writeHead(307, { location: '/unexpected' }).end();
    assert.ok(req.headers.authorization === 'Bearer ' + peerToken);
    const value =
      req.url === receiving
        ? { enabled: false }
        : req.url === '/api/encounter'
          ? { mode }
          : req.url === profile
            ? {
                source,
                ready: false,
                settings: { gender: null, preference: null, threshold: 90, userId: '用户别名' },
                live: { heartRateBpm: 78 },
              }
            : { ok: true, ...(extra ? fix() : {}) };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
  });
  const origin = await localOrigin(service);
  let app;
  t.after(async () => {
    await app?.close();
    service.close();
    service.closeAllConnections();
  });
  const open = () => startAgoraPeer({ origin, peerToken });
  await assert.rejects(open(), /agora_required/);
  mode = 'agora';
  source = 'simulated';
  await assert.rejects(open(), /personal_required/);
  source = 'personal';
  redirect = true;
  await assert.rejects(open());
  assert.equal(leaked, false);
  redirect = false;
  app = await open();
  const view = await (await fetch(app.peer + profile, { headers })).json();
  assert.deepEqual(Object.keys(view).sort(), ['portrait', 'ready', 'settings', 'source']);
  assert.ok(!view.settings.userId);
  extra = true;
  const result = await fetch(app.peer + positionUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(fix()),
  });
  assert.deepEqual(await result.json(), { ok: true });
  source = 'simulated';
  assert.equal((await fetch(app.peer + profile, { headers })).status, 502);
  source = 'public-replay';
  assert.equal((await fetch(app.peer + profile, { headers })).status, 502);
  assert.equal(
    (await fetch(app.peer + ingest, { headers, method: 'POST', body: JSON.stringify(batch()) }))
      .status,
    502,
  );
  await app.close();
  mode = 'local';
  await assert.rejects(open(), /agora_required/);
  mode = 'agora';
  app = await open();
  const sample = await (await fetch(app.peer + profile, { headers })).json();
  assert.deepEqual(sample, { ...view, source: 'public-replay' });
  assert.equal(
    (await fetch(app.peer + ingest, { headers, method: 'POST', body: 'not-json' })).status,
    403,
  );
  source = 'personal';
  assert.equal((await fetch(app.peer + profile, { headers })).status, 502);
  for (const [path, value] of [
    [positionUrl, fix()],
    [receiving, { enabled: true }],
  ]) {
    const result = await fetch(app.peer + path, {
      headers,
      method: 'POST',
      body: JSON.stringify(value),
    });
    assert.equal(result.status, 502);
  }
  assert.equal(
    (await fetch(app.peer + profile, { headers, method: 'POST', body: '{"threshold":50}' })).status,
    502,
  );
});

function manager({ root, token, peerToken, origin }) {
  return async (args, expected = 0, grant = token, url = origin) => {
    const result = await exec(process.execPath, ['scripts/jingyu-personal.mjs', ...args], {
      cwd: new URL('../', import.meta.url),
      timeout: 6000,
      env: { HOME: root, TMPDIR: root, JINGYU_API_ORIGIN: url, JINGYU_SENDER_TOKEN: grant },
    }).then(
      (value) => ({ ...value, code: 0 }),
      (error) => error,
    );
    const output = result.stdout + result.stderr;
    assert.equal(result.code, expected, 'CLI ' + args[0]);
    assert.ok(
      ![root, token, peerToken, 'snapshot-opaque', 'test-only-jingyu', '用户别名'].some((s) =>
        output.includes(s),
      ),
    );
    assert.doesNotMatch(output, /Bearer|restingBpm|6123|latitude|longitude|score|[a-f0-9-]{30,}/i);
    return output;
  };
}

test(
  'v0.2.4 4-02/03 发起端本机管理只认本人，原图只写 0600 新文件，按原清单确认删除',
  { timeout: 30000 },
  async (t) => {
    const { root, token, peerToken, origin, whale, peerWhale, sender, peer } = await setup(t);
    const input = join(root, 'input.json'),
      catalog = join(root, 'catalog.json'),
      shot = join(root, 'photo.jpg');
    const extra = join(root, 'extra');
    await mkdir(extra, { mode: 0o700 });
    await writeFile(input, JSON.stringify(batch()), { mode: 0o600 });
    const config = 'JINGYU_SENDER_TOKEN=' + token + '\nJINGYU_PORT=' + new URL(origin).port + '\n';
    await writeFile(join(root, 'jingyu.env'), config, { mode: 0o600 });
    const run = manager({ root, token, peerToken, origin });
    assert.match(await run(['status']), /7 个有效日/);
    await run(['ingest', '--file', input], 1, peerToken);
    await run(['status'], 1, token, 'http://127.0.0.1:8792');
    await run(['status'], 1, token, 'http://127.0.0.1:8793');
    await run(['status'], 1, token, origin + '/extra');
    assert.equal(peerWhale.snapshot().ready, false);
    const link = join(root, 'alias');
    await symlink(input, link);
    await run(['ingest', '--file', link], 1);
    await chmod(input, 0o644);
    await run(['ingest', '--file', input], 1);
    assert.equal(whale.snapshot().ready, false);
    await chmod(input, 0o600);
    assert.match(await run(['ingest', '--file', input, '--root', root], 0, peerToken), /已就绪/);
    assert.ok(whale.snapshot().ready && !peerWhale.snapshot().ready);
    await writeFile(input, JSON.stringify({ ...batch(), source: 'demo' }));
    await run(['ingest', '--file', input], 1);
    await writeFile(input, ' '.repeat(1024 * 1024 + 1));
    assert.match(await run(['ingest', '--file', input], 1), /大小/);
    whale.update({ userId: '用户别名', preference: 'any', threshold: 50 });
    await sender(positionUrl, { ...fix(), place: 'snapshot-opaque' });
    const empty = join(root, 'empty.json');
    await run(['list', '--out', empty]);
    assert.deepEqual(JSON.parse(await readFile(empty, 'utf8')), { source: 'personal', items: [] });
    const current = await sender('/api/match', jpeg);
    assert.ok(current.route === 'personal' && current.canContact === false);
    await sender('/api/moment', { matchId: current.matchId, action: 'save' });
    await run(['list', '--out', catalog]);
    const before = JSON.parse(await readFile(catalog, 'utf8'));
    assert.equal(before.source, 'personal');
    assert.equal((await stat(catalog)).mode & 0o777, 0o600);
    assert.ok(
      before.items[0].id === current.matchId &&
        before.items[0].hasSnapshot &&
        before.items[0].place === 'snapshot-opaque',
    );
    const pick = ['--list', catalog, '--item', '1'];
    const legacy = join(root, 'legacy.json'),
      foreign = join(root, 'foreign.json');
    await writeFile(legacy, JSON.stringify({ items: before.items }), { mode: 0o600 });
    await writeFile(foreign, JSON.stringify({ ...before, source: 'public-replay' }), {
      mode: 0o600,
    });
    assert.match(
      await run(['delete', '--list', foreign, '--item', '1', '--confirm'], 1),
      /来源不同/,
    );
    await run(['snapshot', '--list', legacy, '--item', '1', '--out', join(root, 'legacy.jpg')]);
    await run(['snapshot', ...pick, '--out', shot], 1, peerToken);
    await run(['snapshot', ...pick, '--out', shot]);
    assert.ok((await readFile(shot)).equals(jpeg));
    assert.equal((await stat(shot)).mode & 0o777, 0o600);
    await run(['snapshot', ...pick, '--out', shot], 1);
    await run(['delete', ...pick], 1);
    await run(['delete', ...pick, '--confirm'], 1, peerToken);
    assert.equal((await sender('/api/memories')).items.length, 1);
    await sender('/api/moment', { matchId: current.matchId, action: 'discard' });
    // A new nearby record moves index 1. Deleting from the old catalog must
    // still select the earlier ID, without putting the ID on the command line.
    peerWhale.ingest(batch());
    peerWhale.update({ preference: 'any', threshold: 50 });
    await peer(receiving, { enabled: true });
    await peer(positionUrl, fix());
    const second = await sender(nearby, {});
    assert.equal(second.route, 'nearby');
    await sender('/api/moment', { matchId: second.matchId, action: 'save' });
    await run(['list', '--out', catalog], 1);
    assert.deepEqual(JSON.parse(await readFile(catalog, 'utf8')), before);
    const updated = join(extra, 'updated.json');
    await run(['list', '--out', updated]);
    const rows = JSON.parse(await readFile(updated, 'utf8')).items;
    assert.equal(rows.length, 2);
    assert.ok(rows[0].route === 'nearby' && rows[0].hasSnapshot === false);
    await run(['snapshot', '--list', updated, '--item', '1', '--out', join(root, 'absent')], 1);
    assert.ok(!existsSync(join(root, 'absent')));
    await run(['delete', ...pick, '--confirm']);
    const remaining = (await sender('/api/memories')).items;
    assert.ok(remaining.length === 1 && remaining[0].id === second.matchId);
    await run(['delete', ...pick, '--confirm'], 1);
    await run(['delete', '--list', updated, '--item', '1', '--confirm']);
    assert.equal((await sender('/api/memories')).items.length, 0);
  },
);

for (const replay of [false, true])
  test(
    'v0.2.4 4-01/02/03 从成品 AIX 加载镜片，用合成位置和相机跑个人保存与无图附近配对 · ' +
      (replay ? 'R2.0 公开样本' : '本人档'),
    { timeout: 30000 },
    async (t) => {
      const { root, origin, token, whale, peerWhale, peer, sender } = await setup(t, replay);
      await writeFile(
        join(root, 'jingyu.env'),
        'JINGYU_SENDER_TOKEN=' + token + '\nJINGYU_PORT=' + new URL(origin).port + '\n',
        { mode: 0o600 },
      );
      const pkg = await packSender({ root, origin });
      const directory = join(root, 'sender');
      await exec('/usr/bin/unzip', ['-q', pkg.path, '-d', directory]);
      const load = (name) => import(pathToFileURL(join(directory, name)));
      const { default: config } = await load('configuration.js');
      const { createLensApi } = await load('pages/meet/api.js');
      const { createLens } = await load('pages/meet/lens.js');
      const longName = replay ? '甲'.repeat(11) + '👍🏽乙' : '甲'.repeat(13);
      const expectedName = '甲'.repeat(replay ? 11 : 12);
      const submitted = [];
      let shots = 0,
        lookups = 0,
        locations = 0,
        rejected = 0;
      const api = createLensApi(config, (url, options) => {
        if (url === origin + '/voice/model' && options.method === 'GET')
          return Response.json({ selected: null, available: [] });
        const target = new URL(url);
        if (
          target.origin !== origin ||
          !url.startsWith(origin + '/api/') ||
          target.search ||
          target.hash
        ) {
          rejected++;
          throw Error('outside_fixture');
        }
        if (target.pathname === '/api/whale/account') submitted.push(JSON.parse(options.body));
        return fetch(url, options);
      });
      assert.equal(api.real, true);
      const readName = api.accountName;
      api.accountName = (signal) =>
        readName(signal, async () => {
          lookups++;
          return {
            createOpenAPI: () => ({
              account: {
                getProfile: async () => ({
                  userName: lookups === 1 ? '合成海星' : longName,
                  extra: 'never_forward',
                }),
              },
            }),
          };
        });
      api.locate = async () => {
        locations++;
        return fix();
      };
      api.openFollow = async () => null;
      api.capture = async () => {
        ++shots;
        return Uint8Array.from(jpeg).buffer;
      };
      const lens = createLens({ api });
      const rows = () => lens.view().rows.map(({ id }) => id);
      async function phase(name) {
        for (let i = 0; i < 470 && lens.view().phase !== name; i++) await delay(10);
        assert.equal(lens.view().phase, name);
      }
      async function select(id) {
        assert.ok(rows().includes(id));
        for (let i = 0; i < rows().length && rows()[lens.view().cursor] !== id; i++)
          lens.press('ArrowDown');
        assert.equal(rows()[lens.view().cursor], id);
        await delay(235);
        lens.press('Enter');
      }
      async function find() {
        lens.open();
        await phase('ready');
        assert.equal(!!lens.view().replay, replay);
        lens.press('Enter');
      }
      async function completeMatch(route) {
        await phase('found');
        assert.equal(lens.view().match.route, route);
        for (let stroke = 0; stroke < 6; stroke++) {
          lens.press(stroke % 2 ? 'ArrowDown' : 'ArrowUp');
          await delay(125);
        }
        await phase('pair');
        await phase(route === 'personal' ? 'personal' : 'interact');
        await delay(210);
      }
      async function leave() {
        lens.hide();
        for (let i = 0; i < 100; i++) {
          if (!(await sender('/api/moment')).current) return;
          await delay(10);
        }
        assert.fail('镜片退出后仍保留当前轮次');
      }
      try {
        // A fresh real profile is locked even with seven public days. Enter
        // twice before confirmation, then use the packaged lens to save.
        const fresh = await sender(profile);
        assert.equal(fresh.settings.onboarded, false);
        assert.equal(fresh.settings.gender, null);
        assert.equal(fresh.nameSource, 'generated');
        for (let i = 0; i < 2; i++) {
          lens.open();
          if (!i) {
            await phase('intro');
            lens.press('Enter');
          }
          await phase('preference');
          assert.equal(lens.view().first, true);
          assert.equal(lookups + locations + shots, 0);
          if (!i) lens.hide();
        }
        assert.equal((await sender(nearby, {}, 403)).error, 'onboarding_required');
        assert.equal((await sender(positionUrl, fix(), 403)).error, 'onboarding_required');
        await assert.rejects(api.syncAccount('合成海星'), /onboarding_required/);
        assert.equal(whale.snapshot().nameSource, 'generated');
        assert.equal(lens.view().cursor, 1);
        lens.press('ArrowUp');
        assert.equal(lens.view().cursor, 0);
        lens.press('Enter');
        await phase('welcome');
        await phase('ready');
        for (let i = 0; i < 200 && whale.snapshot().nameSource !== 'rokid'; i++) await delay(10);
        const synced = await sender(profile);
        assert.equal(synced.nameSource, 'rokid');
        assert.equal(synced.settings.userId, '合成海星');
        assert.equal(synced.settings.preference, 'masculine');
        assert.equal(synced.settings.gender, 'feminine');
        assert.equal(lookups, 1);
        assert.equal(locations + shots, 0);
        assert.equal(peerWhale.snapshot().settings.onboarded, false);
        lens.hide();
        // The device forwards the full alias. Only the server can decide
        // which graphemes fit, and settings must display its actual reply.
        lens.open();
        await phase('ready');
        lens.press('ArrowDown');
        await phase('settings');
        await select('profile');
        await phase('profile');
        const displayed = () => lens.view().rows.find(({ id }) => id === 'id')?.detail;
        for (let i = 0; i < 200 && displayed() !== expectedName; i++) await delay(10);
        assert.equal(displayed(), expectedName);
        assert.equal(lookups, 2);
        assert.deepEqual(submitted.at(-1), { userName: longName });
        assert.equal(whale.snapshot().settings.userId, expectedName);
        lens.hide();
        const invalid = await api.syncAccount('乙'.repeat(13) + '\u0000');
        assert.equal(invalid.settings.userId, expectedName);
        const accepted = await sender(profile, {
          preference: 'any',
          threshold: 50,
          userId: '用户别名',
        });
        assert.equal(accepted.settings.onboarded, true);
        assert.equal(accepted.settings.gender, null);
        assert.equal(accepted.nameSource, 'custom');
        assert.equal(accepted.ready, replay);
        if (!replay) {
          await find();
          await phase('options');
          assert.equal(shots, 0);
          assert.ok(rows().includes('ask') && !rows().includes('invite'));
          await leave();
          whale.ingest(batch());
        }
        await find();
        await completeMatch('personal');
        assert.equal(!!lens.view().replay, replay);
        assert.equal(shots, 1);
        assert.deepEqual(rows().sort(), ['ask', 'save']);
        await select('save');
        await phase('personal');
        const { items } = await sender('/api/memories');
        assert.ok(items.length === 1 && items[0].route === 'personal' && items[0].hasSnapshot);
        await leave();
        if (!replay) peerWhale.ingest(batch());
        peerWhale.update({ preference: 'any', threshold: 50 });
        await peer(receiving, { enabled: true });
        await peer(positionUrl, fix());
        await find();
        await completeMatch('nearby');
        assert.equal(!!lens.view().replay, replay);
        assert.deepEqual(rows().sort(), ['ask', 'invite', 'letter']);
        assert.equal(shots, 1);
        assert.equal((await sender('/api/moment')).current.route, 'nearby');
        await leave();
        assert.deepEqual(await sender(nearby, {}), { state: 'empty' });
        assert.equal((await sender('/api/memories')).items.length, 1);
        assert.equal(lookups, 2);
        assert.equal(whale.snapshot().settings.userId, '用户别名');
        assert.equal(rejected, 0);
      } finally {
        lens.hide();
      }
    },
  );

const chrome =
  process.env.PUPPETEER_EXECUTABLE_PATH ||
  [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].find(existsSync);

for (const replay of [false, true])
  test(
    replay
      ? 'v0.2.4 R2.0 Mac 公开样本标识、禁导入、偏好保存、主动接收与位置撤回'
      : 'v0.2.4 4-02/03 独立 Mac 页空档、本人设置与导入、拒绝模拟、主动定位、失败恢复和退出',
    {
      skip: !chrome && '需要已安装的 Chrome',
      timeout: 40000,
    },
    async (t) => {
      const { root, app, whale, peerWhale, peer, sender, setBrowser, paths } = await setup(
        t,
        replay,
      );
      const browser = await puppeteer.launch({
        executablePath: chrome,
        headless: true,
        pipe: true,
        userDataDir: join(root, 'isolated-chrome'),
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
      setBrowser(browser);
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      let external = 0,
        failures = 0,
        imports = 0,
        sent = 0,
        withdrawn = 0,
        blockProfile = false,
        blockPosition = false,
        sdk = 0;
      await page.setRequestInterception(true);
      page.on('request', (r) => {
        const u = new URL(r.url());
        if (u.origin !== app.peer || u.search || u.hash || r.headers().authorization) {
          external++;
          return void r.abort('blockedbyclient');
        }
        if (u.pathname === '/agora-sdk.js') sdk++;
        if (u.pathname === ingest) imports++;
        if (u.pathname === profile && blockProfile) return void r.abort('failed');
        if (u.pathname === positionUrl) {
          if (blockPosition) return void r.abort('failed');
          if (JSON.parse(r.postData()).position === null) withdrawn++;
          else sent++;
        }
        void r.continue();
      });
      page.on('pageerror', () => failures++);
      await page.evaluateOnNewDocument(() => {
        window.positionCase = 'denied';
        window.geoRequests = 0;
        window.deviceCalls = 0;
        const forbid = () => {
          window.deviceCalls++;
          throw Error('offline_only');
        };
        Object.defineProperty(navigator, 'geolocation', {
          value: {
            getCurrentPosition(ok, fail) {
              window.geoRequests++;
              if (window.positionCase === 'denied') return fail({ code: 1 });
              if (window.positionCase === 'hold') {
                window.late = ok;
                return;
              }
              ok({
                coords: {
                  latitude: 0,
                  longitude: 0,
                  accuracy: window.positionCase === 'vague' ? 80 : 6,
                },
                timestamp: Date.now() - (window.positionCase === 'old' ? 35000 : 0),
              });
            },
          },
        });
        Object.defineProperty(navigator, 'permissions', {
          value: { query: async () => Object.assign(new EventTarget(), { state: 'granted' }) },
        });
        Object.defineProperty(navigator, 'mediaDevices', {
          value: { getUserMedia: forbid, enumerateDevices: forbid },
        });
        window.WebSocket = class {
          constructor() {
            forbid();
          }
        };
      });
      const state = (name) => page.waitForSelector('#location-status[data-state="' + name + '"]');
      const setFix = (kind) =>
        page.evaluate((value) => {
          window.positionCase = value;
        }, kind);
      const text = (id) => page.$eval(id, (el) => el.textContent);
      const notice = (word) =>
        page.waitForFunction(
          (value) => document.querySelector('#profile-notice')?.textContent.includes(value),
          {},
          word,
        );
      const choose = (payload) =>
        page.evaluate((value) => {
          const input = document.querySelector('#data-file');
          const dt = new DataTransfer();
          dt.items.add(
            new File([JSON.stringify(value)], 'private-fixture.json', { type: 'application/json' }),
          );
          input.files = dt.files;
          input.dispatchEvent(new Event('change'));
        }, payload);
      await page.goto(app.peer);
      await page.waitForSelector('#receiving[aria-checked="false"]:enabled');
      await page.waitForSelector('#profile-summary[data-ready="' + replay + '"]');
      if (replay) {
        assert.match(await text('header'), /公开样本/);
        assert.match(await page.title(), /公开样本/);
        assert.match(await text('#profile-summary'), /公开样本.*7 个有效日.*无实时心率/);
        assert.match(await text('.personal .metadata'), /本机真实位置/);
        assert.equal(await page.$('input[type="file"],#select-data,#import-data'), null);
        assert.equal(await page.$eval('#preference', (v) => v.value), '');
        assert.equal(await page.$eval('#gender', (v) => v.value), '');
      } else {
        assert.match(await text('#profile-summary'), /未就绪.*28.*7 个有效日/);
        assert.ok(!(await page.$('.replay-label')));
      }
      assert.doesNotMatch(await text('body'), /模拟|演示|收件页|用户别名|导航|音乐/);
      assert.equal(await page.evaluate(() => window.geoRequests), 0);
      for (const width of [320, 390, 800]) {
        await page.setViewport({ width, height: 820 });
        assert.ok(
          await page.evaluate(
            () =>
              document.documentElement.scrollWidth <= innerWidth &&
              [...document.querySelectorAll('.profile-fields > *,#locate')].every((el) => {
                const r = el.getBoundingClientRect();
                return r.left >= 0 && r.right <= innerWidth && r.width > 0;
              }),
          ),
        );
      }
      await page.click('#save-profile');
      await notice('请选择');
      const savePreference = async (value, expectedGender) => {
        await page.select('#preference', value);
        await page.click('#save-profile');
        await notice('设置已保存');
        const saved = peerWhale.snapshot().settings;
        assert.equal(saved.preference, value);
        assert.equal(saved.gender, expectedGender);
        assert.equal(await page.$eval('#gender', (v) => v.value), expectedGender ?? '');
      };
      // Saving an untouched field as null, or echoing an inferred value,
      // would pin it and defeat the server's next automatic update.
      await savePreference('feminine', 'masculine');
      await savePreference('masculine', 'feminine');
      await savePreference('any', null);
      await page.select('#gender', 'other');
      blockProfile = true;
      await page.click('#save-profile');
      await notice('保存未确认');
      assert.equal(peerWhale.snapshot().settings.gender, null);
      blockProfile = false;
      await savePreference('feminine', 'other');
      await savePreference('masculine', 'other');
      await page.select('#gender', '');
      await savePreference('feminine', null);
      await savePreference('masculine', null);
      assert.equal(whale.snapshot().settings.onboarded, false);
      assert.ok(!paths.has('/api/whale/account'));
      await page.select('#gender', 'feminine');
      await page.select('#preference', 'any');
      await page.$eval('#threshold', (input) => {
        input.value = '73';
      });
      await page.click('#save-profile');
      await notice('设置已保存');
      assert.equal(peerWhale.snapshot().settings.threshold, 73);
      assert.equal(peerWhale.snapshot().settings.gender, 'feminine');
      assert.equal(whale.snapshot().settings.gender, null);
      if (replay) {
        await peer(ingest, batch(), 403);
        assert.ok(!paths.has(ingest));
        await peer('/api/memories', undefined, 403);
        await page.click('#receiving');
        await page.waitForSelector('#receiving[aria-checked="true"]');
        assert.equal(await page.evaluate(() => window.geoRequests), 0);
        whale.update({ preference: 'any', threshold: 50 });
        await sender(positionUrl, fix());
        assert.deepEqual(await sender(nearby, {}), { state: 'empty' });
        await setFix('ok');
        await page.click('#locate');
        await state('sharing');
        const hit = await sender(nearby, {});
        assert.ok(hit.route === 'nearby' && hit.canContact && !hit.position);
        await page.click('#withdraw');
        await state('withdrawn');
        assert.deepEqual(await sender(nearby, {}), { state: 'empty' });
        await page.click('#receiving');
        await page.waitForSelector('#receiving[aria-checked="false"]');
        assert.equal(whale.snapshot().live, null);
        assert.equal(peerWhale.snapshot().live, null);
        assert.equal(sent, 1);
        assert.equal(withdrawn, 1);
        assert.equal(await page.evaluate(() => window.deviceCalls), 0);
        assert.ok(!imports && !external && !failures && !sdk);
        return;
      }
      await choose(batch());
      await page.click('#cancel-data');
      assert.equal(imports, 0);
      await choose({ ...batch(), source: 'simulated' });
      await page.click('#import-data');
      await notice('模拟数据');
      assert.equal(imports, 0);
      await choose({
        ...batch(),
        windows: [{ at: Date.now(), active: false, heartRateBpm: 80, notes: '用户别名' }],
      });
      await page.click('#import-data');
      await notice('文件或来源无效');
      assert.equal(imports, 0);
      await choose(batch(6));
      await page.click('#import-data');
      await notice('已导入');
      assert.match(await text('#profile-summary'), /未就绪/);
      await choose(batch());
      await page.click('#import-data');
      await page.waitForSelector('#profile-summary[data-ready="true"]');
      assert.equal(imports, 2);
      assert.equal(whale.snapshot().ready, false);
      assert.ok(peerWhale.snapshot().ready);
      blockProfile = true;
      await page.click('#reload-profile');
      await page.waitForFunction(() =>
        document.querySelector('#profile-summary').textContent.includes('无法读取'),
      );
      assert.ok(await page.$('fieldset[disabled]'));
      blockProfile = false;
      await page.click('#reload-profile');
      await page.waitForSelector('#profile-summary[data-ready="true"]');
      await page.click('#receiving');
      await page.waitForSelector('#receiving[aria-checked="true"]');
      assert.equal(await page.evaluate(() => window.geoRequests), 0);
      for (const [kind, expected] of [
        ['denied', 'denied'],
        ['old', 'stale'],
        ['vague', 'imprecise'],
      ]) {
        await setFix(kind);
        await page.click('#locate');
        await state(expected);
      }
      assert.equal(sent, 0);
      await setFix('hold');
      await page.click('#locate');
      await state('locating');
      await page.click('#withdraw');
      await page.evaluate(() =>
        window.late({ timestamp: Date.now(), coords: { latitude: 0, longitude: 0, accuracy: 8 } }),
      );
      await state('withdrawn');
      assert.equal(sent, 0);
      await setFix('ok');
      whale.ingest(batch());
      whale.update({ preference: 'any', threshold: 50 });
      await sender(positionUrl, fix());
      await page.click('#locate');
      await state('sharing');
      assert.equal(sent, 1);
      const initial = await sender(nearby, {});
      assert.equal(initial.route, 'nearby');
      const started = performance.now();
      const refresh = await page.waitForResponse((r) => r.url() === app.peer + positionUrl, {
        timeout: 18000,
      });
      assert.ok(refresh.ok() && performance.now() - started >= 11000);
      assert.equal(sent, 2);
      const again = await sender(nearby, {});
      assert.ok(again.matchId === initial.matchId && again.expiresAt === initial.expiresAt);
      blockPosition = true;
      await page.click('#withdraw');
      await state('uncertain');
      blockPosition = false;
      await page.click('#withdraw');
      await state('withdrawn');
      assert.equal(withdrawn, 1);
      assert.deepEqual(await sender(nearby, {}), { state: 'empty' });
      assert.deepEqual(await peer(receiving), { enabled: true });
      await page.click('#locate');
      await state('sharing');
      await page.click('#receiving');
      await state('withdrawn');
      await page.waitForSelector('#receiving[aria-checked="false"]');
      assert.equal(withdrawn, 2);
      await page.click('#locate');
      await state('sharing');
      await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      await page.waitForSelector('#reconnect');
      await page.waitForSelector('.personal', { hidden: true });
      await page.click('#reconnect');
      await page.waitForSelector('#profile-summary[data-ready="true"]');
      assert.equal(withdrawn, 3);
      assert.equal(sent, 4);
      await page.click('#locate');
      await state('sharing');
      await page.click('#power');
      await page.waitForSelector('#reopen');
      await page.click('#reopen');
      await page.waitForSelector('#profile-summary[data-ready="true"]');
      assert.equal(sent, 5);
      assert.equal(withdrawn, 4);
      assert.equal(await page.evaluate(() => window.deviceCalls), 0);
      assert.ok(!external && !failures && !sdk);
    },
  );

test(
  'v0.2.4 R2.0 公开样本 CLI 标注来源、打开文件之前拒绝导入，只能回看和删除当前来源的记录',
  { timeout: 30000 },
  async (t) => {
    const fixture = await setup(t, true);
    const { root, peerToken, whale, sender, peer, paths } = fixture;
    const run = manager(fixture);
    const sample = await peer(profile);
    assert.ok(sample.ready && sample.source === 'public-replay' && sample.portrait.days === 7);
    assert.deepEqual(Object.keys(sample.portrait), ['days']);
    assert.equal((await sender('/api/ready')).source, 'public-replay');
    assert.match(await run(['status']), /公开样本.*已就绪.*无实时心率/);
    await run(['status'], 1, peerToken);
    const missing = join(root, 'does-not-exist.json');
    assert.match(await run(['ingest', '--file', missing], 1), /公开样本.*禁止导入/);
    await writeFile(missing, JSON.stringify(batch()), { mode: 0o600 });
    assert.match(await run(['ingest', '--file', missing], 1), /公开样本.*禁止导入/);
    assert.ok(!paths.has(ingest));
    whale.update({ preference: 'any', threshold: 50 });
    const hit = await sender('/api/match', jpeg);
    assert.ok(hit.route === 'personal' && !hit.canContact);
    await sender('/api/moment', { matchId: hit.matchId, action: 'save' });
    const list = join(root, 'replay.json'),
      shot = join(root, 'sample.jpg');
    assert.match(await run(['list', '--out', list]), /公开样本/);
    const data = JSON.parse(await readFile(list, 'utf8'));
    assert.ok(
      data.source === 'public-replay' &&
        data.items.length === 1 &&
        data.items[0].id === hit.matchId,
    );
    for (const source of ['personal', 'simulated', null, undefined]) {
      const file = join(root, 'catalog-' + String(source) + '.json');
      await writeFile(file, JSON.stringify({ ...data, source }), { mode: 0o600 });
      const selection = ['--list', file, '--item', '1'];
      assert.match(await run(['snapshot', ...selection, '--out', shot], 1), /来源不同/);
      assert.match(await run(['delete', ...selection, '--confirm'], 1), /来源不同/);
      assert.ok(!existsSync(shot));
    }
    assert.equal((await sender('/api/memories')).items.length, 1);
    const selection = ['--list', list, '--item', '1'];
    assert.match(await run(['snapshot', ...selection, '--out', shot]), /公开样本/);
    assert.ok((await readFile(shot)).equals(jpeg));
    assert.match(await run(['delete', ...selection, '--confirm']), /公开样本.*已删除/);
    assert.equal((await sender('/api/memories')).items.length, 0);
    assert.ok(!paths.has(ingest));
  },
);

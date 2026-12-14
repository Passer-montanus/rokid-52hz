import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { register } from 'node:module';
import { join } from 'node:path';
import { createJingyuHttp } from '../server/jingyu-http.mjs';
import { createWhaleProfile } from '../server/whale-profile.mjs';
import * as profiles from '../server/whale-personal.mjs';
import {
  at,
  chat,
  current,
  find,
  fixture,
  history,
  ingest,
  jpeg,
  location,
  memories,
  photo,
  png,
  profile,
  receiving,
  sandbox,
  token,
} from './jingyu-service-personal-fixture.mjs';

// Invented, disjoint test inputs with gaps. No external data or supplied identity.
const days = (bpm) =>
  Object.freeze(
    [1, 2, 4, 5, 7, 8, 12].map((day, index) =>
      Object.freeze({
        date: '2024-02-' + String(day).padStart(2, '0'),
        restingBpm: bpm,
        sleepHours: 7,
        steps: 8000 + index,
      }),
    ),
  );
const publicReplay = Object.freeze({ sender: days(63), peer: days(68) });
const replay = { real: true, publicReplay };
const profileFactory = ({ now }, role) =>
  profiles.createPublicReplayProfile({ now, days: publicReplay[role] });
const status = (status) => ({ status });
const empty = { state: 'empty' };
const readPhoto = (id) => ({ id, action: 'snapshot' });
const save = (matchId) => ({ matchId, action: 'save' });
const invite = (matchId) => ({ matchId, action: 'invite', kind: 'voice' });

test('R2.0 构造 HTTP 时双向拒绝混合来源、缺少接收档、同档复用及未知来源', () => {
  const settings = { token: token() },
    peerToken = token();
  const now = () => at;
  const modes = [
    createWhaleProfile({ now }),
    profiles.createPersonalProfile({ now }),
    profileFactory({ now }, 'sender'),
  ];
  const build = (whale, peerWhale) =>
    createJingyuHttp({ settings, peerToken, whale, peerWhale, now });
  for (const whale of modes) {
    for (const peerWhale of modes) {
      if (whale !== peerWhale)
        assert.throws(
          () => build(whale, peerWhale),
          /personal_profile_required|profile_source_mismatch/,
        );
    }
  }
  const sample = modes[2];
  assert.throws(() => build(sample), /profile_source_mismatch/);
  assert.throws(() => build(sample, sample), /distinct_profiles_required/);
  const unknown = { snapshot: () => ({ source: 'unknown', settings: {} }) };
  assert.throws(() => build(unknown, unknown), /invalid_profile_source/);
});

test('R2.0 显式双端回放沿用真实入口，拒绝两端导入和未授权写入，保留缺失与独立设置', async (t) => {
  const { call, peer, root, file } = await fixture(t, replay);
  const ready = await call('/api/ready');
  assert.equal(ready.source, 'public-replay');
  assert.equal(ready.ready, true);
  assert.equal((await peer(chat)).mode, 'agora');
  assert.deepEqual(await peer(receiving), { enabled: false });
  assert.deepEqual(await call(current), { current: null });
  assert.deepEqual(await call(find, {}, status(403)), { error: 'onboarding_required' });
  assert.deepEqual(await call(memories), { items: [] });
  await peer('/api/ready', undefined, status(401));
  await peer(memories, undefined, status(403));
  await call(ingest, history, { role: 'other', status: 401 });
  for (const [request, bpm, threshold] of [
    [call, 63, 60],
    [peer, 68, 70],
  ]) {
    const person = await request(profile);
    assert.equal(person.source, 'public-replay');
    assert.equal(person.ready, true);
    assert.equal(person.sampledAt, Date.UTC(2026, 11, 11));
    assert.equal(person.portrait.days, 7);
    assert.equal(person.portrait.restingBpm, bpm);
    assert.equal(person.live, null);
    assert.equal(person.settings.preference, null);
    assert.equal(person.settings.gender, null);
    assert.equal(person.settings.onboarded, false);
    assert.doesNotMatch(
      JSON.stringify(person),
      /2024-02|heartRateBpm|latitude|longitude|moments|features/,
    );
    const changed = await request(profile, { threshold, preference: 'any' });
    assert.equal(changed.source, 'public-replay');
    assert.equal(changed.settings.threshold, threshold);
    for (const body of [
      history,
      { source: 'manual', windows: [{ at, heartRateBpm: 115, active: false }] },
    ]) {
      assert.deepEqual(await request(ingest, body, status(403)), { error: 'ingest_not_allowed' });
    }
    await request(profile, { source: 'personal' }, status(400));
    assert.deepEqual(await request(profile), changed);
  }
  assert.equal((await call(profile)).settings.threshold, 60);
  assert.equal((await peer(profile)).settings.threshold, 70);
  assert.deepEqual(await call(find, {}), empty);
  assert.deepEqual(readdirSync(root), ['isolated.json.public-replay']);
  assert.equal(statSync(file + '.public-replay').mode & 0o077, 0);
});

test('R2.0 同一 file 交替启动，个人档和回放的反馈、设置、原图与删除相互隔离', async (t) => {
  const root = sandbox(t);
  const personal = { real: true, root };
  const first = await fixture(t, personal);
  const sender = await first.setup('sender', {
    threshold: 58,
    gender: 'other',
    userId: '本人档甲',
  });
  const receiver = await first.setup('peer', { threshold: 59, userId: '本人档乙' });
  const old = await first.call(photo, jpeg);
  assert.equal(old.route, 'personal');
  await first.call(current, save(old.matchId));
  await first.close();
  const original = first.file + '.personal';
  const replayRoot = first.file + '.public-replay';
  const files = ['sender.json', 'peer.json', 'memories/' + old.matchId + '.jym'];
  const before = files.map((name) => readFileSync(join(original, name)));
  assert.equal(existsSync(replayRoot), false);

  const second = await fixture(t, { ...replay, root });
  assert.deepEqual(await second.call(memories), { items: [] });
  await second.call(memories, readPhoto(old.matchId), status(404));
  await second.call(memories, { id: old.matchId, action: 'delete' });
  assert.equal((await second.call(profile)).settings.gender, null);
  const changed = await second.call(profile, {
    threshold: 61,
    preference: 'any',
    userId: '回放甲',
  });
  const peerChanged = await second.peer(profile, {
    threshold: 62,
    preference: 'any',
    userId: '回放乙',
  });
  const found = await second.call(photo, png);
  assert.equal(found.route, 'personal');
  assert.equal(found.canContact, false);
  assert.equal(found.appliedThreshold, 61);
  assert.equal((await second.call(current)).current.place, null);
  await second.peer(receiving, { enabled: true });
  for (let i = 0; i < 2; i++) {
    await second.call(current, { matchId: found.matchId, action: 'like' });
    assert.deepEqual(await second.call(current, save(found.matchId)), { ok: true, saved: true });
  }
  await second.close();
  for (const [i, name] of files.entries())
    assert.deepEqual(readFileSync(join(original, name)), before[i]);
  assert.deepEqual(readdirSync(replayRoot).sort(), ['memories', 'peer.json', 'sender.json']);
  for (const [role, count] of [
    ['sender', 1],
    ['peer', 0],
  ]) {
    const path = join(replayRoot, role + '.json');
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    assert.deepEqual(Object.keys(saved).sort(), ['moments', 'settings', 'version']);
    assert.equal(saved.moments.length, count);
    assert.equal(statSync(path).mode & 0o077, 0);
  }

  const third = await fixture(t, personal);
  assert.deepEqual(await third.call(profile), sender);
  assert.deepEqual(await third.peer(profile), receiver);
  assert.equal((await third.call('/api/ready')).source, 'personal');
  assert.deepEqual(await third.call(memories, readPhoto(old.matchId)), {
    type: 'image/jpeg',
    bytes: jpeg,
  });
  await third.call(memories, readPhoto(found.matchId), status(404));
  assert.equal((await third.call(ingest, history)).source, 'personal');
  await third.close();

  const fourth = await fixture(t, { ...replay, root });
  assert.deepEqual(await fourth.call(profile), changed);
  assert.deepEqual(await fourth.peer(profile), peerChanged);
  assert.deepEqual(await fourth.peer(receiving), { enabled: false });
  assert.deepEqual(await fourth.call(current), { current: null });
  assert.deepEqual(
    (await fourth.call(memories)).items.map((m) => m.id),
    [found.matchId],
  );
  assert.deepEqual(await fourth.call(memories, readPhoto(found.matchId)), {
    type: 'image/png',
    bytes: png,
  });
  await fourth.call(memories, { id: found.matchId, action: 'delete' });
  assert.deepEqual(await fourth.call(memories), { items: [] });
  assert.deepEqual(readFileSync(join(original, files[2])), before[2]);
});

test('R2.0 回放只提供基线，个人命中无收件人，附近仍需双方定位、偏好、接收和同意', async (t) => {
  const packets = [];
  let notices = 0;
  const f = await fixture(t, {
    profileFactory,
    transport: {
      mode: 'agora',
      connected: () => true,
      async exchange({ frame }) {
        packets.push(frame);
        return true;
      },
    },
    notifications: {
      submitVoice() {
        notices++;
      },
    },
  });
  const { call, peer, locate, tick, logs } = f;
  await call(profile, { threshold: 60, preference: 'any' });
  const personal = await call(photo, jpeg);
  assert.equal(personal.route, 'personal');
  await peer(receiving, { enabled: true });
  await call(chat, invite(personal.matchId), status(403));
  assert.deepEqual(packets, []);
  await locate();
  assert.deepEqual(await call(find, {}), empty);
  assert.equal((await call(current)).current.matchId, personal.matchId);
  await peer(profile, { threshold: 71, preference: 'any' });
  await peer(receiving, { enabled: false });
  assert.deepEqual(await call(find, {}), empty);
  await peer(location, { position: null });
  await peer(receiving, { enabled: true });
  assert.deepEqual(await call(find, {}), empty);
  await locate();
  const nearby = await call(find, {});
  assert.equal(nearby.route, 'nearby');
  assert.equal(nearby.canContact, true);
  assert.equal(nearby.appliedThreshold, 71);
  assert.ok(nearby.score > 71 && nearby.score < 100);
  await call(current, save(personal.matchId), status(410));
  await peer(profile, { threshold: nearby.score });
  assert.deepEqual(await call(find, {}), empty);
  await call(chat, invite(nearby.matchId), status(410));
  await peer(profile, { threshold: 71 });
  const fresh = await call(find, {});
  tick(12_000);
  await locate();
  assert.deepEqual(await call(find, {}), fresh);
  await call(current, save(fresh.matchId));
  await call(memories, readPhoto(fresh.matchId), status(404));
  const pending = await call(chat, invite(fresh.matchId));
  assert.equal(pending.status, 'pending');
  const accept = { id: pending.id, action: 'accept' };
  await call(chat, accept, status(403));
  await call(chat + '/media', { id: pending.id }, status(403));
  assert.equal((await peer(chat, accept)).status, 'accepted');
  assert.deepEqual(
    packets.map((p) => p.action),
    ['invite', 'accept'],
  );
  assert.equal(notices, 0);
  assert.doesNotMatch(
    JSON.stringify([fresh, logs, packets, await peer(chat)]),
    /2024-02|location|latitude|longitude|对端私有|南门|restingBpm|steps|frequencyHz|features|private-first|heartRateBpm/,
  );
});

test('R2.0 语音仅从服务核验的来源取得回放标记，独立问答无场景，原环境跨模式复用不变', async (t) => {
  const config = {
    AGORA_APP_ID: token(),
    AGORA_APP_CERTIFICATE: token(),
    AGORA_WHIP_BASE_URL: 'https://offline.invalid/',
  };
  for (const [replaying, previous] of [
    [true, undefined],
    [true, '0'],
    [false, '1'],
  ]) {
    const env = Object.freeze({
      ...config,
      ...(previous === undefined ? {} : { JINGYU_PUBLIC_REPLAY: previous }),
    });
    let assistantEnv, context;
    const f = await fixture(t, {
      bound: false,
      persistent: false,
      detector: null,
      profileFactory: replaying ? profileFactory : profiles.createPersonalProfile,
      voiceEnv: env,
      voiceAdapters: {
        captions: {
          subscribe(_connection, callbacks) {
            callbacks.onState('connected');
            return { ready: Promise.resolve(), async close() {} };
          },
          async close() {},
        },
        agentFactory({ modelEnv, dictation, moment }) {
          if (!dictation) assistantEnv = modelEnv;
          return ({ grant }) => ({
            async start() {
              context = moment.context(grant);
            },
            async stop() {},
          });
        },
      },
    });
    const ready = await f.call('/api/ready');
    assert.equal(ready.source, replaying ? 'public-replay' : 'personal');
    assert.equal(ready.voice, true);
    assert.equal(ready.vision, false);
    assert.equal(env.JINGYU_PUBLIC_REPLAY, previous);
    assert.equal(assistantEnv === env, false);
    assert.equal(assistantEnv.JINGYU_PUBLIC_REPLAY, replaying ? '1' : undefined);
    assert.equal(assistantEnv.AGORA_APP_ID === config.AGORA_APP_ID, true);
    assert.doesNotMatch(
      JSON.stringify(assistantEnv),
      /2024-02|restingBpm|sleepHours|steps|moments/,
    );
    await f.call(profile, { preference: 'any' });
    const { id } = await f.call(
      '/voice/sessions',
      { captionMode: 'relay' },
      { status: 201, headers: { 'X-Jingyu-Moment': 'none' } },
    );
    const command = (action) =>
      f.call('/voice/sessions/' + id + '/' + action, undefined, { method: 'POST' });
    await command('start');
    assert.equal(context, null);
    await command('stop');
    assert.equal(env.JINGYU_PUBLIC_REPLAY, previous);
    await f.close();
  }
});

test('R2.0 未绑定对端只加载发起档，无 file 不落盘，未授权导入不进入工厂', async (t) => {
  const f = await fixture(t, {
    real: true,
    publicReplay: { sender: publicReplay.sender },
    bound: false,
    persistent: false,
  });
  assert.equal((await f.call('/api/ready')).source, 'public-replay');
  await f.call(profile, { threshold: 60, preference: 'any' });
  const found = await f.call(photo, jpeg);
  assert.equal(found.route, 'personal');
  assert.deepEqual(await f.call(current, save(found.matchId), status(503)), {
    error: 'memory_unavailable',
  });
  assert.deepEqual(await f.call(find, {}), empty);
  await f.peer(profile, undefined, status(401));
  assert.deepEqual(readdirSync(f.root), []);
  const mock = await fixture(t, { profileFactory });
  let attempts = 0;
  mock.whale.ingest = mock.peerWhale.ingest = () => {
    attempts++;
  };
  for (const request of [mock.call, mock.peer]) {
    assert.deepEqual(
      await request(ingest, history, { status: 403, headers: { 'Content-Type': 'text/plain' } }),
      { error: 'ingest_not_allowed' },
    );
    await request(ingest, history, status(403));
  }
  assert.equal(attempts, 0);
});

test('R2.0 缺样本、异常日期、错误来源或跨目录链接均拒绝启动，修复后两种模式可各自重开', async (t) => {
  const root = sandbox(t);
  const normal = await fixture(t, { root, real: true });
  const preserved = await normal.setup('sender', { threshold: 64, userId: '保留本人档' });
  await normal.close();
  const person = normal.file + '.personal';
  const directory = normal.file + '.public-replay';
  const baseline = readFileSync(join(person, 'sender.json'));
  const start = (input) => fixture(t, { root, real: true, publicReplay: input });
  for (const input of [
    null,
    false,
    {},
    [],
    { sender: publicReplay.sender },
    { peer: publicReplay.peer },
    { ...publicReplay, peer: null },
    { ...publicReplay, settings: {} },
    { ...publicReplay, sender: publicReplay.sender.slice(1) },
    { ...publicReplay, peer: publicReplay.peer.toReversed() },
    {
      ...publicReplay,
      sender: publicReplay.sender.with(1, { ...publicReplay.sender[1], liked: true }),
    },
  ])
    await assert.rejects(start(input), /invalid_public_replay/);
  if (existsSync(directory)) rmSync(directory, { recursive: true });
  symlinkSync(person, directory);
  await assert.rejects(start(publicReplay), /private_directory_required/);
  unlinkSync(directory);
  const restored = await start(publicReplay);
  assert.equal((await restored.call(profile)).source, 'public-replay');
  await restored.close();
  const target = join(directory, 'peer.json');
  rmSync(target);
  symlinkSync(join(person, 'sender.json'), target);
  await assert.rejects(start(publicReplay), /settings_unavailable/);
  unlinkSync(target);
  // A copy is a regular file but the wrong on-disk format must still fail.
  writeFileSync(target, baseline, { mode: 0o600 });
  await assert.rejects(start(publicReplay), /settings_unavailable/);
  assert.deepEqual(readFileSync(target), baseline);
  unlinkSync(target);
  const repaired = await start(publicReplay);
  assert.equal((await repaired.peer(profile)).source, 'public-replay');
  await repaired.close();
  assert.deepEqual(readFileSync(join(person, 'sender.json')), baseline);
  const resumed = await fixture(t, { root, real: true });
  assert.deepEqual(await resumed.call(profile), preserved);
});

test('R2.0 工厂尚未导出时普通入口正常加载和导入，显式回放拒绝启动', async (t) => {
  // Load one isolated copy of the entry against the previous module surface.
  // This loader does not replace files or affect any other importer.
  const entry = new URL('../server/jingyu-main.mjs?personal-only', import.meta.url);
  const dataModule = (source) => 'data:text/javascript,' + encodeURIComponent(source);
  const original = new URL('./whale-personal.mjs', entry);
  const stub = dataModule(
    'export { createPersonalProfile, nearbyMatch } from ' + JSON.stringify(original.href),
  );
  register(
    dataModule(`
    export function resolve(name, context, next) {
      if (context.parentURL === ${JSON.stringify(entry.href)} && name === './whale-personal.mjs')
        return { url: ${JSON.stringify(stub)}, shortCircuit: true };
      return next(name, context);
    }
  `),
  );
  const { startJingyuAgora } = await import(entry.href);
  const env = Object.freeze({ JINGYU_SENDER_TOKEN: token(), JINGYU_PUBLIC_REPLAY: '1' });
  const options = { env, detector: null, now: () => at };
  const app = await startJingyuAgora(options);
  t.after(() => app.close());
  const headers = {
    Authorization: 'Bearer ' + env.JINGYU_SENDER_TOKEN,
    'Content-Type': 'application/json',
  };
  const ready = await fetch(app.origin + '/api/ready', { headers });
  assert.equal((await ready.json()).source, 'personal');
  const imported = await fetch(app.origin + ingest, {
    method: 'POST',
    headers,
    body: JSON.stringify(history),
  });
  assert.equal(imported.status, 200);
  const result = await imported.json();
  assert.equal(result.source, 'personal');
  assert.equal(result.ready, true);
  await assert.rejects(startJingyuAgora({ ...options, publicReplay }), /public_replay_unavailable/);
});

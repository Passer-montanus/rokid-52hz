import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { startJingyuAgora } from '../server/jingyu-main.mjs';
import { createWhaleProfile } from '../server/whale-profile.mjs';
import { createJingyuHttp } from '../server/jingyu-http.mjs';
import { createPersonalProfile } from '../server/whale-personal.mjs';
import {
  fixture,
  sandbox,
  token,
  jpeg,
  png,
  webp,
  at,
  frame,
  history,
  position,
  profile,
  ingest,
  location,
  find,
  photo,
  current,
  memories,
  chat,
  receiving,
} from './jingyu-service-personal-fixture.mjs';

const empty = { state: 'empty' };
const notReady = { ...empty, reason: 'profile_not_ready' };
const ok = { ok: true };
const saved = { ...ok, saved: true };
const unsaved = { ...ok, saved: false };
const error = (status) => ({ status });
const labels = { posture: 'level', outline: 'medium' };
const save = (matchId) => ({ matchId, action: 'save' });
const discard = (matchId) => ({ matchId, action: 'discard' });
const snapshot = (id) => ({ id, action: 'snapshot' });
const remove = (id) => ({ id, action: 'delete' });
const follow = { headers: { 'X-Jingyu-Follow': '1' } };
const track = (id, seq = 1) => ({ headers: { 'X-Jingyu-Match': id, 'X-Jingyu-Seq': String(seq) } });

test('3-01 / 3-04 无接收端、定位、手环、视觉与配置文件仍可主动问，冷启动不伪造匹配', async (t) => {
  const f = await fixture(t, { real: true, bound: false, detector: null, persistent: false });
  const { call, peer } = f;
  assert.deepEqual(await call('/api/ready'), {
    stage: '52hz',
    rule: 'whale-personal-1',
    source: 'personal',
    ready: false,
    vision: false,
    voice: false,
  });
  const first = await call(profile);
  assert.equal(first.ready, false);
  assert.equal(first.source, 'personal');
  assert.equal(first.settings.gender, null);
  assert.deepEqual([first.portrait, first.live, first.sampledAt], [null, null, null]);
  assert.equal((await call(profile, { preference: 'any' })).settings.onboarded, true);
  assert.deepEqual(await call(photo, jpeg), notReady);
  assert.deepEqual(await call(find, {}), empty);
  assert.deepEqual(await call(current), { current: null });
  await peer(profile, undefined, error(401));
  // Auth succeeds before the absent speech adapter reports unavailability.
  assert.deepEqual(
    await call(
      '/voice/sessions',
      {},
      {
        status: 503,
        headers: { 'X-Jingyu-Moment': 'none' },
      },
    ),
    { error: 'voice_unavailable' },
  );
  const intent = { source: 'manual', moments: [{ at, liked: true, features: labels }] };
  assert.equal((await call(ingest, intent)).ready, false);
  assert.deepEqual(await call(photo, jpeg), notReady);
  assert.equal((await call(ingest, history)).ready, true);
  assert.deepEqual(await call(photo, jpeg, error(503)), { error: 'model_unavailable' });
  assert.deepEqual(await call(current), { current: null });
  assert.deepEqual(readdirSync(f.root), []);
});

test('3-01 / 3-05 真入口隔离原档、两个身份与回忆，重开恢复各自状态，peer 探测保留', async (t) => {
  const root = sandbox(t);
  const original = join(root, 'isolated.json');
  writeFileSync(original, 'never load or replace this file');
  const opts = { root, real: true };
  let f = await fixture(t, opts);
  assert.deepEqual(await f.peer(receiving), { enabled: false });
  assert.deepEqual(await f.peer(chat), {
    status: 'idle',
    mode: 'agora',
    revision: 0,
    messages: [],
  });
  const sender = await f.setup('sender', { gender: 'other', userId: '本机甲' });
  assert.equal((await f.peer(profile)).ready, false);
  const receiver = await f.peer(profile, {
    gender: 'feminine',
    preference: 'any',
    userId: '本机乙',
  });
  assert.deepEqual(await f.call(profile), sender);
  await f.peer(location, { position: position(at) });
  assert.deepEqual(await f.call(find, {}), empty);
  const found = await f.call(photo, jpeg);
  assert.equal(found.route, 'personal');
  assert.deepEqual(await f.call(current, save(found.matchId)), saved);
  await f.close();
  const directory = original + '.personal';
  assert.deepEqual(readdirSync(directory).sort(), ['memories', 'peer.json', 'sender.json']);
  assert.equal(statSync(directory).mode & 0o077, 0);
  assert.equal(readFileSync(original, 'utf8'), 'never load or replace this file');
  f = await fixture(t, opts);
  assert.deepEqual(await f.call(profile), sender);
  assert.deepEqual(await f.peer(profile), receiver);
  assert.deepEqual(await f.call(current), { current: null });
  assert.deepEqual(await f.call(memories, snapshot(found.matchId)), {
    type: 'image/jpeg',
    bytes: jpeg,
  });
  assert.deepEqual(await f.peer(receiving), { enabled: false });
  assert.deepEqual(await f.call(find, {}), empty);
});

test('3-01 视觉预热失败不影响个人档和附近匹配，半径只由服务端决定', async (t) => {
  const detector = {
    warmup: () => {
      throw Error('no detector');
    },
    analyze: () => assert.fail('vision'),
  };
  const f = await fixture(t, { real: true, detector, radiusMeters: 15 });
  assert.equal((await f.call('/api/ready')).vision, false);
  assert.deepEqual(await f.pair(), empty);
  await f.peer(location, { position: position(at) });
  assert.equal((await f.call(find, {})).route, 'nearby');
  await f.call(find, { radiusMeters: 1_000 }, error(400));
  await f.call(photo, jpeg, error(503));
  for (const radiusMeters of [-1, 0, NaN, Infinity]) {
    await assert.rejects(
      startJingyuAgora({
        env: { JINGYU_SENDER_TOKEN: token() },
        detector: null,
        radiusMeters,
      }),
      /invalid_development_settings/,
    );
  }
});

test('3-01 / 3-05 模拟档不新增真实接口，拒绝复用同档或混合档', () => {
  const settings = { token: token() },
    peerToken = token();
  const whale = createWhaleProfile({ now: () => at });
  const simulated = createJingyuHttp({ settings, peerToken, whale });
  for (const route of [ingest, location, find, current, memories])
    assert.equal(simulated.routes.has(route), false);
  assert.equal(simulated.encounter.moment, undefined);
  const real = createPersonalProfile({ now: () => at });
  assert.throws(
    () => createJingyuHttp({ settings, peerToken, whale: real, peerWhale: real }),
    /distinct_profiles/,
  );
  assert.throws(
    () => createJingyuHttp({ settings, peerToken, whale: real, peerWhale: whale }),
    /personal_profile_required/,
  );
});

test('3-05 真实 HTTP 限身份、角色、来源、JSON 类型和大小，拒绝私有标识入 URL，预检仅问询带本轮头', async (t) => {
  const { call, peer, url } = await fixture(t);
  for (const path of [profile, ingest, location, find, current, memories])
    await call(path, {}, { role: 'other', status: 401 });
  for (const path of [find, current, memories, '/api/whale/status']) {
    await peer(path, undefined, error(403));
    await peer(path, {}, error(403));
  }
  await peer(photo, jpeg, error(401));
  await call(receiving, {}, error(403));
  await call(current, undefined, { status: 403, headers: { Origin: 'https://invalid.invalid' } });
  await call(memories + '?id=' + randomUUID(), {}, error(404));
  await call(ingest, {}, { status: 415, headers: { 'Content-Type': 'text/plain' } });
  await call(ingest, { source: 'x'.repeat(1024 * 1024) }, error(413));
  const initial = await call(profile);
  for (const bad of [
    null,
    [],
    {},
    { ...history, role: 'peer' },
    { ...history, source: 'simulated' },
    { source: 'manual', moments: [{ at, liked: 1, features: labels }] },
  ]) {
    assert.deepEqual(await call(ingest, bad, error(400)), { error: 'invalid_ingest' });
  }
  assert.deepEqual(await call(profile), initial);
  await call(profile, { gender: 'invalid', threshold: 0 }, error(400));
  await call(profile, { role: 'peer', preference: 'any' }, error(400));
  await call(profile, { preference: 'any' });
  await call(current, { ...save(randomUUID()), path: 'forbidden' }, error(400));
  await call(memories, snapshot('../invalid'), error(400));
  await call(memories, { ...remove(randomUUID()), path: 'forbidden' }, error(400));
  for (const path of ['/voice/sessions', '/dictate/id/voice/sessions', photo, current]) {
    const res = await fetch(url + path, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173' },
    });
    assert.equal(res.status, 204);
    assert.equal(
      res.headers.get('access-control-allow-headers').includes('X-Jingyu-Moment'),
      path === '/voice/sessions',
    );
  }
});

test('3-02 / 3-03 个人命中无收件人，绑定且接收中仍拒绝发信和语聊，附近空结果不影响个人轮', async (t) => {
  const { call, peer, setup, buffers, logs, feedback, memoriesDir } = await fixture(t);
  await call(profile, { preference: 'any' });
  assert.deepEqual(await call(photo, jpeg), notReady);
  assert.equal(buffers.length, 0);
  await setup();
  await peer(receiving, { enabled: true });
  const found = await call(photo, jpeg);
  assert.equal(found.route, 'personal');
  assert.equal(found.canContact, false);
  assert.equal(found.boxes.length, 1);
  assert.ok(found.score > found.appliedThreshold);
  assert.equal(found.expiresAt, at + 90_000);
  const { matchId } = found;
  for (const kind of ['text', 'voice'])
    assert.deepEqual(await call(chat, { action: 'invite', kind, matchId }, error(403)), {
      error: 'contact_not_allowed',
    });
  await call(chat + '/compose', { action: 'suggest', matchId }, error(403));
  await call('/dictate/text/voice/sessions', {}, error(403));
  assert.deepEqual(await call(find, {}), empty);
  assert.equal((await call(current)).current.matchId, matchId);
  assert.equal((await peer(chat)).status, 'idle');
  assert.equal(feedback.length, 0);
  assert.deepEqual(await call(memories), { items: [] });
  assert.equal(existsSync(memoriesDir), false);
  assert.ok(buffers.every((bytes) => bytes.every((byte) => byte === 0)));
  assert.doesNotMatch(
    JSON.stringify([found, await peer(chat)]),
    /features|level|outline|posture|pixels|private-first/,
  );
  assert.doesNotMatch(
    JSON.stringify(logs),
    /features|outline|posture|score|matchId|token|private-first|threshold/i,
  );
});

test('3-02 上传中更改档案与位置只影响下轮，跟随不换首帧，手动保存与反馈分别幂等', async (t) => {
  const { call, setup, begin, now, tick, buffers, logs, feedback, memoriesDir } = await fixture(t);
  await setup();
  await call(location, { position: position(at), place: '旧地名' });
  const finish = await begin(photo, jpeg);
  tick(700);
  await call(location, { position: position(now()), place: '新地名' });
  await call(profile, { threshold: 99 });
  const first = await finish(200);
  assert.equal(first.appliedThreshold, 60);
  assert.deepEqual(await call(current), {
    current: {
      matchId: first.matchId,
      route: 'personal',
      at,
      place: '旧地名',
      score: first.score,
      appliedThreshold: 60,
      hasSnapshot: true,
      saved: false,
    },
  });
  assert.deepEqual(await call(photo, jpeg), empty);
  await call(current, save(first.matchId), error(410));
  assert.equal(existsSync(memoriesDir), false);
  await call(profile, { threshold: 60 });
  const { matchId } = await call(photo, jpeg, follow);
  assert.deepEqual(await call(current), { current: null });
  await call(current, save(matchId), error(410));
  const later = await call('/api/track', webp, track(matchId));
  assert.equal(later.state, 'tracking');
  tick(500);
  await call('/api/track/end', { matchId, keep: true });
  assert.equal((await call(current)).current.place, '新地名');
  assert.ok(buffers.every((bytes) => bytes.every((byte) => byte === 0)));
  assert.equal(feedback.length, 0);
  for (const action of ['like', 'like', 'dislike', 'dislike'])
    assert.deepEqual(await call(current, { matchId, action }), unsaved);
  assert.deepEqual(
    feedback,
    [true, false].map((liked) => ({ at: at + 700, features: labels, liked })),
  );
  assert.equal(existsSync(memoriesDir), false);
  assert.deepEqual(
    await Promise.all([call(current, save(matchId)), call(current, save(matchId))]),
    [saved, saved],
  );
  assert.equal((await call(memories)).items.length, 1);
  assert.equal((await call(current)).current.saved, true);
  assert.deepEqual(await call(memories, snapshot(matchId)), { type: 'image/jpeg', bytes: jpeg });
  assert.deepEqual(await call(current, discard(matchId)), saved);
  assert.deepEqual(await call(current, discard(matchId)), saved);
  assert.deepEqual(await call(current), { current: null });
  await call(current, save(matchId), error(410));
  assert.deepEqual(await call(memories, snapshot(matchId)), { type: 'image/jpeg', bytes: jpeg });
  assert.equal(feedback.length, 2);
  assert.doesNotMatch(
    JSON.stringify(logs),
    /地名|medium|level|outline|posture|private-first|25\.052|121\.031/,
  );
});

test('3-02 / 3-05 失跟、超时、放弃、坏帧和旧请求不能保存或学习，重拍可恢复', async (t) => {
  const { call, setup, model, tick, begin, feedback } = await fixture(t);
  await setup();
  const lost = await call(photo, jpeg, follow);
  model.frame = () => ({ ...frame(), boxes: [] });
  assert.equal((await call('/api/track', png, track(lost.matchId))).state, 'lost');
  await call('/api/track/end', { matchId: lost.matchId, keep: true }, error(410));
  await call(current, save(lost.matchId), error(410));
  model.frame = frame;
  const idle = await call(photo, jpeg, follow);
  tick(2000);
  await call('/api/track/end', { matchId: idle.matchId, keep: true }, error(410));
  const stopped = await call(photo, jpeg, follow);
  await call('/api/track/end', { matchId: stopped.matchId, keep: false });
  await call(current, save(stopped.matchId), error(410));
  const bad = await call(photo, jpeg);
  await call(photo, Buffer.alloc(20), error(422));
  await call(current, save(bad.matchId), error(410));
  const old = await call(photo, jpeg);
  const finish = await begin(current, save(old.matchId));
  const fresh = await call(photo, png);
  assert.deepEqual(await finish(410), { error: 'match_expired' });
  await call(current, { matchId: old.matchId, action: 'like' }, error(410));
  assert.equal((await call(current)).current.matchId, fresh.matchId);
  tick(90_000);
  await call(current, save(fresh.matchId), error(410));
  assert.deepEqual(await call(current), { current: null });
  assert.equal(feedback.length, 0);
  assert.deepEqual(await call(memories), { items: [] });
  assert.deepEqual(await call(current, save((await call(photo, webp)).matchId)), saved);
});

test('3-02 / 3-05 保留原格式、顺序与私有权限，模拟断电遗留临时文件后重启恢复及删除', async (t) => {
  const root = sandbox(t);
  let f = await fixture(t, { root });
  await f.setup();
  const expected = [];
  for (const [type, bytes] of [
    ['image/jpeg', jpeg],
    ['image/png', png],
    ['image/webp', webp],
  ]) {
    const { matchId: id, score, appliedThreshold } = await f.call(photo, bytes);
    await f.call(current, save(id));
    const record = join(f.memoriesDir, id + '.jym');
    assert.equal(statSync(record).mode & 0o077, 0);
    assert.doesNotMatch(
      readFileSync(record).subarray(0, 1024).toString(),
      /posture|outline|latitude|longitude|features/,
    );
    expected.unshift({
      item: {
        id,
        route: 'personal',
        at: f.now(),
        place: null,
        score,
        appliedThreshold,
        hasSnapshot: true,
      },
      type,
      bytes,
    });
    f.tick(1_000);
  }
  const lastId = expected[0].item.id;
  assert.equal(statSync(f.memoriesDir).mode & 0o077, 0);
  assert.deepEqual(await f.call(memories), { items: expected.map((e) => e.item) });
  await f.peer(memories, snapshot(lastId), error(403));
  await f.peer(memories, remove(lastId), error(403));
  await f.close();
  const partial = join(f.memoriesDir, randomUUID() + '.pending');
  writeFileSync(partial, jpeg, { mode: 0o600 });
  f = await fixture(t, { root });
  assert.deepEqual(await f.call(current), { current: null });
  assert.deepEqual(await f.call(memories), { items: expected.map((e) => e.item) });
  assert.equal(existsSync(partial), false);
  for (const { item, type, bytes } of expected) {
    assert.deepEqual(await f.call(memories, snapshot(item.id)), { type, bytes });
    assert.deepEqual(await f.call(memories, remove(item.id)), ok);
    assert.deepEqual(await f.call(memories, remove(item.id)), ok);
    assert.deepEqual(await f.call(memories, snapshot(item.id), error(404)), {
      error: 'snapshot_unavailable',
    });
  }
  await f.close();
  f = await fixture(t, { root });
  assert.deepEqual(await f.call(memories), { items: [] });
});

test('3-02 / 3-05 写入失败、改名失败与反馈失败可在本轮重试，删除防止旧指令复活', async (t) => {
  const { call, setup, memoriesDir, whale, feedback } = await fixture(t);
  await setup();
  const { matchId } = await call(photo, jpeg);
  writeFileSync(memoriesDir, 'blocked');
  assert.deepEqual(await call(current, save(matchId), error(503)), { error: 'memory_unavailable' });
  assert.equal((await call(current)).current.saved, false);
  rmSync(memoriesDir);
  const destination = join(memoriesDir, matchId + '.jym');
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  await call(current, save(matchId), error(503));
  assert.deepEqual(readdirSync(memoriesDir), [matchId + '.jym']);
  rmSync(destination, { recursive: true });
  const mark = whale.feedback;
  whale.feedback = () => {
    throw Error('sensitive filesystem detail');
  };
  const like = { matchId, action: 'like' };
  assert.deepEqual(await call(current, like, error(503)), { error: 'settings_unavailable' });
  whale.feedback = mark;
  assert.deepEqual(await call(current, like), unsaved);
  assert.equal(feedback.length, 1);
  assert.deepEqual(await call(current, save(matchId)), saved);
  assert.deepEqual(await call(memories, snapshot(matchId)), { type: 'image/jpeg', bytes: jpeg });
  await call(memories, remove(matchId));
  await call(current, save(matchId), error(410));
  assert.deepEqual(await call(current), { current: null });
  assert.deepEqual(await call(memories), { items: [] });
});

test('3-02 存储目录缺失不冒充已保存，损坏的快照不回传，可精确删除后继续保存', async (t) => {
  const ephemeral = await fixture(t, { persistent: false });
  await ephemeral.setup();
  const first = await ephemeral.call(photo, jpeg);
  await ephemeral.call(current, save(first.matchId), error(503));
  assert.equal((await ephemeral.call(current)).current.saved, false);
  const f = await fixture(t);
  await f.setup();
  const { matchId } = await f.call(photo, jpeg);
  await f.call(current, save(matchId));
  const path = join(f.memoriesDir, matchId + '.jym');
  const bytes = readFileSync(path);
  bytes[bytes.length - 1] ^= 1;
  writeFileSync(path, bytes);
  await f.call(memories, snapshot(matchId), error(503));
  await f.call(memories, remove(matchId));
  const fresh = await f.call(photo, png);
  await f.call(current, save(fresh.matchId));
  assert.deepEqual(await f.call(memories, snapshot(fresh.matchId)), {
    type: 'image/png',
    bytes: png,
  });
});

test(
  '3-01 R1.4 视觉预热不阻塞独立问答，首次超时后串行重试一次，动态恢复拍摄',
  { timeout: 5000 },
  async (t) => {
    const first = Promise.withResolvers(),
      second = Promise.withResolvers();
    let attempts = 0;
    const detector = {
      warmup: () => (++attempts === 1 ? first : second).promise,
      analyze: frame,
    };
    const f = await fixture(t, { real: true, bound: false, detector, persistent: false });
    assert.equal(attempts, 1);
    assert.equal((await f.call('/api/ready')).vision, false);
    await f.call(profile, { preference: 'any' });
    assert.deepEqual(
      await f.call(
        '/voice/sessions',
        {},
        {
          status: 503,
          headers: { 'X-Jingyu-Moment': 'none' },
        },
      ),
      { error: 'voice_unavailable' },
    );
    await f.setup();
    await f.call(photo, jpeg, error(503));
    first.reject(Error('model_timeout'));
    assert.equal((await f.call('/api/ready')).vision, false);
    assert.equal(attempts, 2);
    second.resolve();
    assert.equal((await f.call('/api/ready')).vision, true);
    assert.equal((await f.call(photo, jpeg)).route, 'personal');
    assert.equal(attempts, 2);
  },
);

test('3-01 R1.4 连续两次视觉失败后停止尝试，停服期间不启动下一位工作进程', async (t) => {
  let attempts = 0;
  const failed = await fixture(t, {
    real: true,
    bound: false,
    detector: {
      warmup: async () => {
        attempts++;
        throw Error('model_unavailable');
      },
      analyze: frame,
    },
  });
  for (let i = 0; i < 3; i++) assert.equal((await failed.call('/api/ready')).vision, false);
  assert.equal(attempts, 2);
  const stopped = Promise.withResolvers();
  let starts = 0;
  const active = await fixture(t, {
    real: true,
    bound: false,
    detector: {
      warmup: () => {
        starts++;
        return stopped.promise;
      },
      analyze: frame,
      close: () => stopped.reject(Error('model_closed')),
    },
  });
  await active.close();
  assert.equal(starts, 1);
});

test('3-05 R1.4 个人档独立记录设备非静音回执，5 秒过期，禁止正文、越权与推断本人听闻', async (t) => {
  const { call, peer, url, auth, tick, logs } = await fixture(t);
  const status = '/api/whale/status',
    incoming = '/api/audio/incoming';
  const fields = async () => (await call(status)).fields;
  const report = async (code) => {
    const r = await fetch(url + '/api/audio/' + code, { method: 'POST', headers: auth('sender') });
    assert.equal(r.status, 204);
    assert.equal(await r.text(), '');
  };
  const before = await fields();
  assert.equal(before.incoming.reason, 'unobserved');
  await peer(incoming, undefined, { method: 'POST', status: 401 });
  await peer(status, undefined, error(403));
  await call(incoming, { audio: 'private-audio-input' }, error(413));
  assert.deepEqual((await fields()).incoming, before.incoming);
  await report('incoming');
  const device = await fields();
  assert.deepEqual(device.incoming, {
    source: 'device',
    value: 'non_silent',
    observedAt: at,
    validUntil: at + 5_000,
  });
  for (const key of ['userTranscript', 'playback', 'heardByWearer'])
    assert.deepEqual(device[key], before[key]);
  tick(4_999);
  await report('progress');
  await report('heard');
  const independent = await fields();
  assert.deepEqual(independent.incoming, device.incoming);
  assert.equal(independent.playback.value, 'progress');
  assert.equal(independent.userTranscript.value, 'final');
  assert.equal(independent.heardByWearer.reason, 'unobservable');
  tick(1);
  const expired = await fields();
  assert.equal(expired.incoming.reason, 'stale');
  assert.equal(expired.incoming.value, 'unknown');
  assert.equal(expired.playback.value, 'progress');
  assert.equal(expired.heardByWearer.value, 'unknown');
  await report('incoming');
  assert.equal((await fields()).incoming.observedAt, at + 5_000);
  await call(profile, { preference: 'any' });
  await call(photo, jpeg);
  assert.equal((await fields()).incoming.reason, 'unobserved');
  assert.doesNotMatch(
    JSON.stringify([logs, device, expired]),
    /private-audio-input|token|level|samples|sessionId/i,
  );
  const simulated = createJingyuHttp({
    settings: { token: token() },
    whale: createWhaleProfile({ now: () => at }),
  }).encounter;
  simulated.audio('incoming');
  assert.equal(Object.hasOwn(simulated.status().fields, 'incoming'), false);
  await simulated.close();
});

test('3-01 R1.4 /check 个人档只回鲸遇开发版引导，不要求授权或披露个人资料', async (t) => {
  const f = await fixture(t, { real: true, bound: false, detector: null });
  await f.setup('sender', { userId: '隐私样例', gender: 'other' });
  const res = await fetch(f.url + '/check');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(
    await res.text(),
    '这台设备已连到鲸遇。请在眼镜上说『打开鲸遇开发版』，轻点进入菜单，选择『问问鲸遇』。',
  );
});

test('3-04 HTTP 独立问答可建会，旧轮头、迟到建会和旧字幕不能借用新轮授权', async (t) => {
  const feeds = [],
    agents = [];
  const voiceEnv = {
    AGORA_APP_ID: token(),
    AGORA_APP_CERTIFICATE: token(),
    AGORA_WHIP_BASE_URL: 'https://offline.invalid/',
  };
  const voiceAdapters = {
    agentFactory:
      ({ moment }) =>
      ({ grant }) => ({
        async start() {
          agents.push({ moment, grant });
        },
        async stop() {},
      }),
    captions: {
      subscribe(_connection, callbacks) {
        const feed = { ...callbacks, shown: [] };
        feeds.push(feed);
        callbacks.onState('connected');
        return {
          ready: Promise.resolve(),
          async close() {},
          async showSnapshot({ bytes }) {
            feed.shown.push({ owned: bytes, copy: Buffer.from(bytes) });
          },
        };
      },
      async close() {},
    },
  };
  const { call, begin, setup, logs } = await fixture(t, { voiceEnv, voiceAdapters, bound: false });
  const path = '/voice/sessions';
  const options = { captionMode: 'relay' };
  const headers = (id) => ({ 'X-Jingyu-Moment': id });
  const reserve = (id, status = 201) => call(path, options, { headers: headers(id), status });
  const start = (id) => call(path + '/' + id + '/start', undefined, { method: 'POST' });
  const caption = (id, text, role = 'user') => ({ role, id, text, status: 'final' });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  assert.equal((await call('/api/ready')).voice, true);
  await call(profile, { preference: 'any' });
  const solo = await reserve('none');
  assert.deepEqual(await start(solo.id), { agent: 'running' });
  assert.equal(agents[0].moment.context(agents[0].grant), null);
  feeds[0].onUpdate([caption('idle', '记下这一刻')]);
  await flush();
  assert.deepEqual(await call(memories), { items: [] });
  await setup();
  const first = await call(photo, jpeg);
  await reserve('none', 410);
  await reserve(randomUUID(), 410);
  await call(path, options, error(410));
  const finish = await begin(path, options, 'sender', headers(first.matchId));
  const second = await call(photo, png);
  await finish(410);
  await reserve(first.matchId, 410);
  const ask = await reserve(second.matchId);
  await start(ask.id);
  const { moment, grant } = agents[1];
  assert.equal(moment.context(grant).matchId, second.matchId);
  assert.equal(moment.snapshot(agents[0].grant), null);
  const assistant = feeds.at(-1);
  feeds[0].onUpdate([caption('old', '保存这次相遇')]);
  assistant.onUpdate([
    caption('model', '保存这次相遇', 'assistant'),
    { ...caption('partial', '保存这次相遇'), status: 'in-progress' },
  ]);
  await flush();
  assert.deepEqual(await call(memories), { items: [] });
  assert.equal(assistant.shown.length, 0);
  assistant.onUpdate([caption('explicit', '看看这张快照')]);
  await flush();
  assert.equal(assistant.shown.length, 1);
  assert.deepEqual(assistant.shown[0].copy, png);
  assert.ok(assistant.shown[0].owned.every((n) => n === 0));
  assert.equal(moment.context(grant).saved, false);
  assistant.onUpdate([caption('save', '请帮我保存这次相遇')]);
  await flush();
  assert.deepEqual(await call(memories, snapshot(second.matchId)), {
    type: 'image/png',
    bytes: png,
  });
  await call(photo, webp);
  assistant.onUpdate([caption('late', '记下这一刻')]);
  await flush();
  assert.equal(moment.context(grant), null);
  assert.equal((await call(memories)).items.length, 1);
  assert.equal((await call(current)).current.saved, false);
  assert.doesNotMatch(
    JSON.stringify(logs),
    /private-first|second-frame|agent-|aiui-|这次相遇|快照|matchId|token/i,
  );
});

test('3-01 / 3-05 启动拒绝跨身份链接，快照不跟随文件跳转，恢复原文件后重试', async (t) => {
  const root = sandbox(t);
  const init = { root, real: true };
  const first = await fixture(t, init);
  await first.setup('sender', { userId: '独立角色甲' });
  await first.setup('peer', { userId: '独立角色乙' });
  const { matchId } = await first.call(photo, png);
  await first.call(current, save(matchId));
  await first.close();
  const directory = first.file + '.personal';
  const sender = join(directory, 'sender.json'),
    peer = join(directory, 'peer.json');
  const safe = readFileSync(peer);
  for (const link of [symlinkSync, linkSync]) {
    rmSync(peer);
    link(sender, peer);
    await assert.rejects(fixture(t, init), /settings_unavailable/);
    rmSync(peer);
    writeFileSync(peer, safe, { mode: 0o600 });
  }
  const resumed = await fixture(t, init);
  assert.equal((await resumed.peer(profile)).settings.userId, '独立角色乙');
  const original = join(directory, 'memories', matchId + '.jym');
  const backup = readFileSync(original);
  rmSync(original);
  symlinkSync(sender, original);
  await resumed.call(memories, snapshot(matchId), error(503));
  rmSync(original);
  writeFileSync(original, backup, { mode: 0o600 });
  assert.deepEqual(await resumed.call(memories, snapshot(matchId)), {
    type: 'image/png',
    bytes: png,
  });
});

test('3-01 / 3-04 无 peer、无视觉、空档与未填性别时，独立助手可主动建会、启动并停止', async (t) => {
  const events = [];
  const f = await fixture(t, {
    bound: false,
    detector: null,
    persistent: false,
    voiceEnv: {
      AGORA_APP_ID: token(),
      AGORA_APP_CERTIFICATE: token(),
      AGORA_WHIP_BASE_URL: 'https://offline.invalid/',
    },
    voiceAdapters: {
      captions: {
        subscribe(_connection, callbacks) {
          callbacks.onState('connected');
          return { ready: Promise.resolve(), async close() {} };
        },
        async close() {},
      },
      agentFactory:
        ({ moment }) =>
        ({ grant }) => ({
          async start() {
            assert.equal(moment.context(grant), null);
            assert.equal(moment.snapshot(grant), null);
            events.push('started');
          },
          async stop() {
            events.push('stopped');
          },
        }),
    },
  });
  const { vision, voice, ready } = await f.call('/api/ready');
  assert.deepEqual([vision, voice, ready], [false, true, false]);
  assert.equal((await f.call(profile, { preference: 'any' })).settings.gender, null);
  const { id } = await f.call(
    '/voice/sessions',
    { captionMode: 'relay' },
    { status: 201, headers: { 'X-Jingyu-Moment': 'none' } },
  );
  assert.deepEqual(events, []);
  const command = (action) =>
    f.call('/voice/sessions/' + id + '/' + action, undefined, { method: 'POST' });
  assert.deepEqual(await command('start'), { agent: 'running' });
  assert.deepEqual(await command('stop'), { stopped: true });
  assert.deepEqual(events, ['started', 'stopped']);
  assert.deepEqual(await f.call(current), { current: null });
  assert.deepEqual(await f.call(memories), { items: [] });
});

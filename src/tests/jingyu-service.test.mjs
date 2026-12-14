import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createHttpVoiceBackend } from '../agent/lib/agora-aiui/http-backend.js';
import { createAgoraRtmTranscripts } from '../agent/lib/agora-aiui/rtm-transcripts.js';
import { createVoicePorts } from '../agent/pages/meet/speech.js';
import { exampleClip } from '../lens-preview/sample.mjs';
import { validBody as validClientBody } from '../agent/pages/meet/model.js';
import { makeService } from '../server/service.mjs';
import { createWhaleProfile } from '../server/whale-profile.mjs';
import { formProfile } from '../server/profile.mjs';
import { demoInput } from '../server/demo-input.mjs';

const base = formProfile(demoInput());
const jpeg = Buffer.from([255, 216, ...Buffer.from('synthetic-in-memory-frame')]);
const token = () => randomBytes(24).toString('hex');
const sender = 'sender',
  peer = 'peer';
const api = '/api/encounter';
const statusPath = '/api/whale/status';
const account = { userId: '测试小鲸', preference: 'any', threshold: 60 };

async function setup(
  t,
  { unbound = false, transport, voiceEnv, voiceAdapters, file, legacy = false } = {},
) {
  const tokens = { sender: token(), peer: token(), other: token() };
  const clock = { at: Date.UTC(2026, 11, 12, 12) };
  const now = () => clock.at;
  const whale = legacy ? undefined : createWhaleProfile({ seed: 'sample-only', now, file });
  const frame = () => {
    const { target } = legacy ? base : whale.matchingProfile(base);
    return {
      w: 960,
      h: 640,
      ms: 4,
      mask: Array.from({ length: 108 }, () => [48, 132]),
      faces: [
        {
          rect: [0.4, 0.16, 0.08, 0.115],
          confidence: 0.98,
          pixels: 90,
          yaw: 0,
          length: target.faceLength,
          jaw: target.jaw,
        },
      ],
      boxes: [[0.3, 0.11, 0.28, 0.84, 0.8]],
      poses: [
        [
          [1, 0.34, 0.33, 0.97],
          [2, 0.54, 0.33, 0.97],
        ],
      ],
    };
  };
  const buffers = [],
    logs = [];
  const detector = {
    detect: frame,
    analyze(b) {
      buffers.push(b);
      return this.detect();
    },
    close() {},
  };
  const app = makeService({
    settings: { token: tokens.sender },
    peerToken: unbound || legacy ? undefined : tokens.peer,
    whale,
    // Keep the legacy path entirely offline too, without loading a voice file.
    speechFactory() {
      assert.ok(legacy);
      return { sweep() {}, close() {} };
    },
    transport,
    now,
    voiceEnv,
    voiceAdapters,
    detector,
    profile: () => base,
    stylist: { analyze: () => [[0.1, 0]], close() {} },
    log: (...v) => logs.push(v),
  });
  let stopping;
  const close = () => (stopping ??= app.close());
  t.after(close);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const url = 'http://127.0.0.1:' + app.server.address().port;
  async function request(role, path, body, expected = 200, headers = {}) {
    const isFrame = Buffer.isBuffer(body);
    const res = await fetch(url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + tokens[role],
        'Content-Type': isFrame ? 'image/jpeg' : 'application/json',
        ...headers,
      },
      body: isFrame ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(6000),
    });
    assert.equal(res.status, expected, path + ' expected ' + expected + ' got ' + res.status);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    if (expected === 204) return;
    const result = await res.json();
    if (expected >= 400) assert.deepEqual(Object.keys(result), ['error']);
    return result;
  }
  // Hold a real request open after the service captured its grant and rules.
  // No extra data listener: that would drain the body before the JSON reader.
  async function beginUpload(path, body) {
    const image = Buffer.isBuffer(body);
    const data = image ? body : Buffer.from(JSON.stringify(body));
    const signal = AbortSignal.timeout(6000);
    const incoming = once(app.server, 'request', { signal });
    const upload = httpRequest(url + path, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + tokens.sender,
        'Content-Type': image ? 'image/jpeg' : 'application/json',
        'Content-Length': data.length,
      },
      signal,
    });
    t.after(() => upload.destroy());
    const response = once(upload, 'response');
    upload.write(data.subarray(0, 2));
    const [req] = await incoming;
    assert.equal(req.complete, false);
    return async (expected = 200) => {
      upload.end(data.subarray(2));
      const [res] = await response;
      assert.equal(res.statusCode, expected);
      assert.equal(res.headers['cache-control'], 'no-store');
      res.setEncoding('utf8');
      let json = '';
      for await (const part of res) json += part;
      return JSON.parse(json);
    };
  }
  if (!unbound && !legacy) await request(peer, api + '/receiving', { enabled: true });
  const cmd = (role, body, code) => request(role, api, body, code);
  const photo = (code) => request(sender, '/api/match', jpeg, code);
  const invite = (matchId, kind = 'text', code) =>
    cmd(sender, { action: 'invite', kind, matchId }, code);
  async function open(kind = 'text') {
    await request(sender, '/api/whale', account);
    const { matchId } = await photo();
    const pending = await invite(matchId, kind);
    return cmd(peer, { action: 'accept', id: pending.id });
  }
  return {
    request,
    cmd,
    photo,
    invite,
    open,
    now,
    tick: (ms) => {
      clock.at += ms;
    },
    whale,
    detector,
    frame,
    logs,
    buffers,
    tokens,
    url,
    close,
    beginUpload,
  };
}

test('3-01 新档、鉴权、设置失败、单人分值及 90 秒边界', async (t) => {
  const { request, cmd, photo, invite, now, tick, buffers, whale } = await setup(t);
  const first = await request(sender, '/api/whale');
  assert.equal(first.settings.onboarded, false);
  assert.equal(first.source, 'simulated');
  assert.equal(first.sampledAt, now());
  assert.deepEqual(first, whale.snapshot());
  await request('other', '/api/match', jpeg, 401);
  await request(peer, '/api/match', jpeg, 401);
  await request(peer, '/api/whale', undefined, 403);
  await request(sender, '/api/whale', account, 403, { origin: 'https://untrusted.invalid' });
  await request(sender, '/api/whale/account', { userName: '模拟示例' }, 404);
  await photo(409);
  assert.equal(buffers.length, 0);
  const saved = await request(sender, '/api/whale', account);
  await request(sender, '/api/whale/account', { userName: '模拟示例' }, 404);
  assert.deepEqual(saved.settings, {
    ...account,
    impactStyle: 'shy',
    chargeLevel: 'wave',
    onboarded: true,
  });
  await request(sender, '/api/whale', { threshold: 100, userId: '改名' }, 400);
  await request(sender, '/api/whale', { onboarded: true }, 400);
  await request(sender, '/api/whale', { userId: 'x'.repeat(5000) }, 413);
  assert.deepEqual(await request(sender, '/api/whale'), saved);
  tick(6000);
  assert.equal((await request(sender, '/api/whale')).sampledAt, now());
  const found = await photo();
  assert.equal(found.state, 'found');
  assert.equal(found.boxes.length, 1);
  assert.ok(Number.isInteger(found.score) && found.score > 60);
  assert.equal(found.expiresAt, now() + 90000);
  assert.deepEqual(buffers[0], Buffer.alloc(jpeg.length));
  tick(89999);
  const pending = await invite(found.matchId);
  assert.equal(pending.expiresAt, found.expiresAt);
  tick(1);
  await cmd(peer, { action: 'accept', id: pending.id }, 410);
  assert.equal((await cmd(sender)).status, 'expired');
  await invite(found.matchId, 'text', 410);
  const next = await photo();
  assert.notEqual(next.matchId, found.matchId);
  assert.equal((await invite(next.matchId)).status, 'pending');
});

test('3-01 重拍、坏帧、空结果、模型超时均废止旧轮，异常后缓冲清零', async (t) => {
  const { request, photo, invite, frame, detector, buffers, cmd } = await setup(t);
  await request(sender, '/api/whale', account);
  const first = await photo();
  const second = await photo();
  await invite(first.matchId, 'text', 410);
  await request(sender, '/api/match', Buffer.alloc(14), 422);
  await invite(second.matchId, 'text', 410);
  const third = await photo();
  await invite(third.matchId);
  detector.detect = () => ({ ...frame(), faces: [] });
  assert.deepEqual(await photo(), { state: 'empty' });
  assert.equal((await cmd(peer)).status, 'ended');
  await invite(third.matchId, 'text', 410);
  detector.detect = frame;
  const fourth = await photo();
  detector.detect = () => {
    throw Error('model_timeout');
  };
  await photo(504);
  await invite(fourth.matchId, 'text', 410);
  assert.ok(buffers.every((b) => b.equals(Buffer.alloc(jpeg.length))));
  detector.detect = frame;
  assert.equal((await photo()).state, 'found');
});

test('3-02 未绑定、重复 Bearer、角色伪造与越权均拒绝', async (t) => {
  const duplicate = token();
  assert.throws(
    () => makeService({ settings: { token: duplicate }, peerToken: duplicate, whale: {} }),
    /distinct_tokens/,
  );
  const missing = await setup(t, { unbound: true });
  await missing.request(sender, '/api/whale', account);
  await missing.invite((await missing.photo()).matchId, 'text', 503);
  const { request, cmd, photo, invite } = await setup(t);
  await request('other', api, undefined, 401);
  await request(sender, '/api/whale', account);
  const { matchId } = await photo();
  await cmd(peer, { action: 'invite', matchId, kind: 'text' }, 403);
  await cmd(sender, { action: 'invite', matchId, kind: 'text', text: '提前正文' }, 400);
  const pending = await invite(matchId);
  const { id } = pending;
  assert.deepEqual(await cmd(peer), pending);
  assert.equal(pending.mode, 'local');
  assert.match(pending.from, /^小鲸[A-F0-9]{4}$/);
  assert.deepEqual(Object.keys(pending).sort(), [
    'expiresAt',
    'from',
    'id',
    'kind',
    'messages',
    'mode',
    'revision',
    'status',
  ]);
  assert.deepEqual(pending.messages, []);
  await cmd(sender, { action: 'accept', id, role: 'peer' }, 400);
  await cmd(sender, { action: 'accept', id }, 403);
  await cmd(peer, { action: 'cancel', id }, 403);
  await cmd(sender, { action: 'send', id, text: '提前正文', clientId: 'a' }, 403);
  await request(peer, api + '/media', { id }, 403);
  assert.equal((await cmd(peer, { action: 'decline', id })).status, 'declined');
  await cmd(peer, { action: 'accept', id }, 410);
  const next = await invite(matchId, 'voice');
  assert.notEqual(next.id, id);
  await cmd(peer, { action: 'accept', id }, 409);
  assert.equal((await cmd(sender, { action: 'cancel', id: next.id })).status, 'cancelled');
  await cmd(peer, { action: 'accept', id: next.id }, 410);
});

test('3-02 邀请过期、新轮与重复同意隔离；双方均能结束', async (t) => {
  const { request, cmd, photo, invite, tick, now } = await setup(t);
  await request(sender, '/api/whale', account);
  const first = await invite((await photo()).matchId);
  tick(first.expiresAt - now());
  assert.equal((await cmd(peer)).status, 'expired');
  await cmd(peer, { action: 'accept', id: first.id }, 410);
  const { id } = await invite((await photo()).matchId);
  await cmd(peer, { action: 'accept', id: first.id }, 409);
  const accepted = await cmd(peer, { action: 'accept', id });
  await cmd(peer, { action: 'accept', id }, 409);
  assert.deepEqual(await cmd(sender), accepted);
  assert.equal((await cmd(peer, { action: 'end', id })).status, 'ended');
  tick(30000);
  assert.equal((await cmd(sender)).status, 'idle');
});

test('3-03 双向文字按角色与 clientId 去重，正文限长，跨轮不可投送', async (t) => {
  const { open, cmd, request, logs } = await setup(t);
  const { id } = await open();
  const msg = { action: 'send', id, text: '只在本轮出现', clientId: 'one' };
  const a = await cmd(sender, msg);
  assert.deepEqual(await cmd(sender, msg), a);
  await cmd(sender, { ...msg, text: '更换正文' }, 409);
  await cmd(sender, { ...msg, clientId: 'many', text: '鲸'.repeat(201) }, 400);
  await cmd(sender, { ...msg, clientId: 'other', text: '\r\n' }, 400);
  await request(peer, api + '/media', { id }, 403);
  const b = await cmd(peer, { ...msg, text: '对端回复' });
  assert.ok(b.revision > a.revision);
  assert.deepEqual(
    b.messages.map((m) => m.from),
    ['sender', 'peer'],
  );
  assert.deepEqual(await cmd(sender), b);
  const ended = await cmd(sender, { action: 'end', id });
  assert.deepEqual(ended.messages, []);
  await cmd(peer, msg, 410);
  await open();
  await cmd(sender, msg, 409);
  assert.deepEqual((await cmd(peer)).messages, []);
  assert.doesNotMatch(
    JSON.stringify(logs),
    /只在本轮|对端回复|测试小鲸|score|token|authorization|synthetic/,
  );
});

test('3-03 正文按 Unicode 码点计数，非法内容可原键改正，组合表情不放宽 ID 规则', async (t) => {
  const { open, cmd, request, logs } = await setup(t);
  const { id } = await open();
  const message = (text, clientId = 'draft') => ({ action: 'send', id, text, clientId });
  await cmd(peer, message('你好🐳', 'hello'));
  const before = await cmd(peer, message('我也喜欢👩‍🚀', 'emoji'));
  assert.deepEqual(await cmd(sender), before);
  const range = (lo, hi) =>
    Array.from({ length: hi - lo + 1 }, (_, i) => String.fromCodePoint(lo + i));
  const illegal = [
    ...range(0, 31),
    ...range(0x7f, 0x9f),
    '\ud800',
    '\udfff',
    '\u200b',
    '\u200c',
    '\u200e',
    '\u200f',
    ...range(0x2028, 0x202e),
    ...range(0x2060, 0x206f),
    '\ufeff',
  ];
  const full = '鲸'.repeat(197) + '👩‍🚀';
  for (const invalid of [
    ...illegal.map((c) => '甲' + c + '乙'),
    null,
    42,
    '',
    ' \u3000 ',
    '\u200d',
    '\u0301\ufe0f',
    '\u200d \u00ad',
    '\u3164\u2800',
    full + '鲸',
    '🐳'.repeat(201),
  ]) {
    assert.equal(validClientBody(invalid), false);
    assert.deepEqual(await cmd(peer, message(invalid), 400), { error: 'invalid_message' });
  }
  assert.deepEqual(await cmd(sender), before);
  assert.deepEqual(await cmd(peer, message('更正后继续')), await cmd(sender));
  await cmd(sender, message(full, 'limit'));
  const after = await cmd(sender, message('🐳'.repeat(200), 'astral'));
  assert.equal(after.status, 'accepted');
  assert.ok(after.messages.every((m) => validClientBody(m.text)));
  assert.deepEqual(
    after.messages.map((m) => m.text),
    ['你好🐳', '我也喜欢👩‍🚀', '更正后继续', full, '🐳'.repeat(200)],
  );
  assert.deepEqual(await request(sender, '/api/whale', { userId: '👩‍🚀' }, 400), {
    error: 'invalid_settings',
  });
  assert.equal((await request(sender, '/api/whale')).settings.userId, account.userId);
  assert.doesNotMatch(JSON.stringify(logs), /你好|喜欢|更正后|鲸|👩|🐳/);
});

test('3-04 模拟媒体只在同意语聊后可申请，静默、结束或类型不符立即拒绝', async (t) => {
  const { open, cmd, request, tick } = await setup(t);
  const { id } = await open('voice');
  for (const role of [sender, peer])
    assert.deepEqual(await request(role, api + '/media', { id }), { mode: 'local' });
  await request('other', api + '/media', { id }, 401);
  await request(sender, api + '/media', { id, role: peer }, 400);
  await cmd(peer, { action: 'send', id, text: '拒绝', clientId: 'one' }, 403);
  tick(14000);
  await cmd(sender);
  tick(1000);
  await request(sender, api + '/media', { id }, 403);
  assert.equal((await cmd(sender)).status, 'expired');
  const next = await open('voice');
  await cmd(peer, { action: 'end', id: next.id });
  await request(sender, api + '/media', { id: next.id }, 403);
});

test('3-06 只读状态区分证据与未知，旧播放事件不覆盖进度，超时清理且无敏感信息', async (t) => {
  const { request, open, logs, tick, tokens, now } = await setup(t);
  await request(peer, statusPath, undefined, 403);
  await request('other', statusPath, undefined, 401);
  await request(sender, statusPath, {}, 405);
  const initial = await request(sender, statusPath);
  assert.ok(
    Object.values(initial.fields).every((f) => f.value === 'unknown' && f.observedAt === null),
  );
  const { id } = await open('voice');
  await request(peer, api + '/media', { id });
  for (const code of ['heard', 'progress', 'player', 'submitted'])
    await request(sender, '/api/audio/' + code, Buffer.alloc(0), 204, {
      'content-type': 'application/octet-stream',
    });
  const current = await request(sender, statusPath);
  const f = current.fields;
  assert.equal(f.match.value, 'found');
  assert.equal(f.invitation.value, 'voice');
  assert.equal(f.response.value, 'accepted');
  assert.equal(f.transport.source, 'simulation');
  assert.equal(f.peerMedia.value, 'simulated');
  assert.equal(f.senderMedia.value, 'unknown');
  assert.equal(f.userTranscript.value, 'final');
  assert.equal(f.playback.value, 'progress');
  assert.equal(f.playback.source, 'device');
  assert.equal(f.playback.observedAt, now());
  assert.equal(f.heardByWearer.value, 'unknown');
  assert.equal(f.heardByWearer.reason, 'unobservable');
  tick(5000);
  const expired = (await request(sender, statusPath)).fields;
  assert.equal(expired.playback.reason, 'stale');
  assert.equal(expired.playback.value, 'unknown');
  tick(90000);
  assert.equal((await request(sender, statusPath)).fields.playback.observedAt, null);
  const serialized = JSON.stringify([current, logs]);
  for (const secret of [
    ...Object.values(tokens),
    id,
    account.userId,
    'heartRate',
    'score',
    'synthetic-in-memory-frame',
    'channel',
    'token',
    'messages',
  ])
    assert.ok(!serialized.includes(secret));
});

test('3-01 并发 429 不抢占在途轮次，下一次主动重拍才作废前一轮', async (t) => {
  const { request, photo, invite, frame, detector, buffers, cmd } = await setup(t);
  await request(sender, '/api/whale', account);
  const began = Promise.withResolvers(),
    finish = Promise.withResolvers();
  detector.detect = () => {
    began.resolve();
    return finish.promise;
  };
  const initial = photo();
  await began.promise;
  try {
    await photo(429);
    assert.equal(buffers.length, 1);
    assert.equal((await request(sender, statusPath)).fields.match.value, 'processing');
  } finally {
    finish.resolve(frame());
  }
  const found = await initial;
  assert.equal(found.state, 'found');
  const pending = await invite(found.matchId);
  assert.equal(pending.status, 'pending');
  detector.detect = frame;
  const next = await photo();
  assert.notEqual(found.matchId, next.matchId);
  await invite(found.matchId, 'text', 410);
  await cmd(peer, { action: 'accept', id: pending.id }, 410);
  assert.equal((await invite(next.matchId)).status, 'pending');
});

test('3-02 已接受会话有单独的 90 秒期限，连续双端心跳允许跨过命中截止点', async (t) => {
  const { request, photo, invite, cmd, tick, now } = await setup(t);
  await request(sender, '/api/whale', account);
  const found = await photo();
  tick(80000);
  const { id } = await invite(found.matchId);
  const accepted = await cmd(peer, { action: 'accept', id });
  assert.equal(accepted.expiresAt, now() + 90000);
  for (let i = 0; i < 17; i++) {
    tick(5000);
    for (const role of [sender, peer]) assert.equal((await cmd(role)).status, 'accepted');
  }
  assert.ok(now() > found.expiresAt);
  assert.equal((await request(sender, statusPath)).fields.match.value, 'unknown');
  const result = await cmd(sender, { action: 'send', id, clientId: 'late', text: '合成样本' });
  assert.equal(result.messages.length, 1);
  tick(5000);
  assert.equal((await cmd(sender)).status, 'expired');
  assert.deepEqual((await cmd(peer)).messages, []);
});

test('3-07 读取与保存原样透传 7 至 28 日范围，禁止接收端读取、写入或从诊断推知', async (t) => {
  const { request, whale, tick, logs, cmd, photo, invite } = await setup(t);
  for (const [advance, days] of [
    [0, 7],
    [7, 14],
    [14, 28],
    [3, 28],
  ]) {
    tick(advance * 86400000);
    const read = await request(sender, '/api/whale');
    assert.deepEqual(read.portrait.band, whale.snapshot().portrait.band);
    const { lowHz, highHz, days: count, maxDays } = read.portrait.band;
    assert.ok(lowHz < highHz);
    assert.equal(count, days);
    assert.equal(maxDays, 28);
    const saved = await request(sender, '/api/whale', account);
    assert.deepEqual(saved.portrait.band, read.portrait.band);
    assert.deepEqual(saved.portrait.band, whale.snapshot().portrait.band);
  }
  await request(peer, '/api/whale', undefined, 403);
  await request(peer, '/api/whale', { userId: '越权' }, 403);
  await request(sender, '/api/whale', { portrait: { band: null } }, 400);
  assert.equal(whale.snapshot().settings.userId, account.userId);
  const found = await photo();
  await invite(found.matchId);
  const other = await cmd(peer);
  const statuses = await request(sender, statusPath);
  assert.doesNotMatch(
    JSON.stringify([found, other, statuses, logs]),
    /lowHz|highHz|maxDays|band|frequencyHz|portrait/,
  );
  // An insufficient sample is passed through. No fabricated centre or brand value.
  const original = whale.snapshot;
  const none = () => {
    const s = original();
    s.portrait.band = null;
    return s;
  };
  whale.snapshot = none;
  whale.update = none;
  assert.equal((await request(sender, '/api/whale')).portrait.band, null);
  assert.equal((await request(sender, '/api/whale', { userId: '样本' })).portrait.band, null);
});

const idPath = '/dictate/id/voice/sessions',
  textPath = '/dictate/text/voice/sessions',
  askPath = '/voice/sessions';
const relay = { captionMode: 'relay' };
const voiceEnv = () => ({
  AGORA_APP_ID: randomBytes(16).toString('hex'),
  AGORA_APP_CERTIFICATE: randomBytes(16).toString('hex'),
  AGORA_WHIP_BASE_URL: 'https://whip.invalid/',
  MINIMAX_LLM_API_KEY: token(),
  MINIMAX_TTS_API_KEY: token(),
});

function speechFixture() {
  const feeds = [],
    agents = [];
  const captions = {
    subscribe(connection, callbacks) {
      const feed = { ...callbacks, closed: false };
      feeds.push(feed);
      callbacks.onState('connected');
      return {
        ready: Promise.resolve(),
        close: async () => {
          feed.closed = true;
        },
      };
    },
    async close() {},
  };
  const agentFactory =
    ({ dictation }) =>
    (args) => {
      const agent = {
        ...args,
        dictation,
        started: false,
        stopped: false,
        async start() {
          this.started = true;
        },
        async stop() {
          this.stopped = true;
        },
        async getTranscripts() {
          return [{ role: 'assistant', id: 'assistant', text: '仅供问答' }];
        },
      };
      agents.push(agent);
      return agent;
    };
  return { feeds, agents, voiceAdapters: { captions, agentFactory }, voiceEnv: voiceEnv() };
}

test('3-05 离线无凭据或残缺配置均安全失败；问答和文字仍有独立门槛', async (t) => {
  for (const env of [undefined, {}, { AGORA_APP_ID: 'invalid' }]) {
    const { request, open } = await setup(t, { voiceEnv: env });
    assert.equal((await request(sender, '/api/ready')).voice, false);
    await request(peer, idPath, relay, 401);
    await request(sender, idPath, relay, 503);
    await request(sender, textPath, relay, 403);
    await request(sender, askPath, relay, 403);
    await open('text');
    await request(sender, textPath, relay, 503);
    await request(sender, askPath, relay, 503);
    await request(sender, '/dictate/other/voice/sessions', relay, 404);
  }
});

test('3-05 实际客户端经 ID 前缀完成建会、开始、字幕、续约、停止，不泄露助手或中间稿', async (t) => {
  const fixture = speechFixture();
  const { request, tokens, url, logs, whale } = await setup(t, fixture);
  const original = whale.snapshot();
  const backend = createHttpVoiceBackend({
    baseURL: url + '/dictate/id',
    authorization: 'Bearer ' + tokens.sender,
    allowPrivateHttp: true,
  });
  const reservation = await backend.createSession(relay);
  const sessionId = reservation.id;
  assert.equal(reservation.captionMode, 'relay');
  assert.equal(reservation.rtm, undefined);
  assert.ok(reservation.whip.tokenExpiresAt <= original.sampledAt + 30000);
  assert.equal((await backend.startAgent({ sessionId })).agent, 'running');
  const { feeds, agents } = fixture;
  assert.equal(agents[0].dictation, true);
  assert.equal(agents[0].maxDurationSeconds, 30);
  feeds[0].onUpdate([
    { id: 'u1', role: 'user', text: '半句', status: 'in-progress' },
    { id: 'u2', role: 'user', text: '被打断', status: 'final', interrupted: true },
    { id: 'a1', role: 'assistant', text: '助手回复', status: 'final' },
  ]);
  const empty = await backend.getCaptions({ sessionId, after: 0 });
  assert.deepEqual(empty.messages, []);
  feeds[0].onUpdate([
    { id: 'u3', role: 'user', text: '仅待预览的昵称', status: 'final' },
    { id: 'a2', role: 'assistant', text: '另一句回复', status: 'final' },
  ]);
  const draft = await backend.getCaptions({ sessionId, after: empty.revision });
  assert.deepEqual(
    draft.messages.map((m) => m.text),
    ['仅待预览的昵称'],
  );
  assert.deepEqual(await backend.getTranscripts({ sessionId }), draft.messages);
  assert.equal((await backend.renewSession({ sessionId })).lease.renewAfterMs, 5000);
  await request(sender, idPath + '/' + sessionId + '/rtm-token', Buffer.alloc(0), 403);
  await request(sender, textPath + '/' + sessionId + '/token', Buffer.alloc(0), 404);
  await request(sender, idPath + '/' + sessionId + '/photo', relay, 404);
  await request(peer, idPath + '/' + sessionId + '/start', Buffer.alloc(0), 401);
  assert.deepEqual(whale.snapshot(), original);
  assert.equal((await backend.stopSession({ sessionId })).stopped, true);
  assert.equal(feeds[0].closed, true);
  assert.equal(agents[0].stopped, true);
  await request(sender, idPath + '/' + sessionId + '/renew', Buffer.alloc(0), 410);
  assert.doesNotMatch(
    JSON.stringify(logs),
    /仅待预览|助手回复|半句|另一句回复|agent-|aiui-|token|sessionId/,
  );
});

test('3-05 持续心跳允许文字听写越过匹配截止点，问答到期独立关闭；结束后旧听写不能复活', async (t) => {
  const fixture = speechFixture();
  const { request, cmd, invite, photo, tick, now } = await setup(t, fixture);
  await request(sender, '/api/whale', account);
  const match = await photo();
  tick(82000);
  const post = (path, status) => request(sender, path, Buffer.alloc(0), status);
  const ask = await request(sender, askPath, relay, 201);
  await post(askPath + '/' + ask.id + '/start');
  const { id } = await invite(match.matchId);
  await request(sender, textPath, relay, 403);
  await cmd(peer, { action: 'accept', id });
  const text = await request(sender, textPath, relay, 201);
  const path = textPath + '/' + text.id;
  await post(path + '/start');
  assert.deepEqual(
    fixture.agents.map((a) => a.dictation),
    [false, true],
  );
  assert.notEqual(ask.whip.channel, text.whip.channel);
  tick(8000);
  assert.equal(now(), match.expiresAt);
  await cmd(peer);
  await cmd(sender);
  await post(askPath + '/' + ask.id + '/renew', 410);
  await request(sender, askPath, relay, 403);
  await post(path + '/renew');
  assert.ok((await post(path + '/token')).tokenExpiresAt <= now() + 22000);
  assert.equal(fixture.agents[0].stopped, true);
  assert.equal(fixture.agents[1].stopped, false);
  fixture.feeds[1].onUpdate([{ id: 'draft', role: 'user', text: '待确认', status: 'final' }]);
  const frame = await post(path + '/captions?after=0');
  assert.equal(frame.messages[0].text, '待确认');
  assert.deepEqual((await cmd(peer)).messages, []);
  await cmd(peer, { action: 'end', id });
  await nextTurn();
  assert.ok(fixture.agents[1].stopped && fixture.feeds[1].closed);
  await post(path + '/token', 410);
  await post(path + '/transcripts', 410);
  const next = await invite((await photo()).matchId);
  await cmd(peer, { action: 'accept', id: next.id });
  await post(path + '/renew', 410);
  await post(path + '/captions?after=0', 410);
  const newText = await request(sender, textPath, relay, 201);
  assert.notEqual(newText.id, text.id);
  assert.deepEqual((await cmd(peer)).messages, []);
});

test('3-05 前一轮开始上传的听写请求不能借用下一轮刚取得的文字同意', async (t) => {
  const fixture = speechFixture();
  const { open, cmd, beginUpload, request } = await setup(t, fixture);
  const first = await open();
  const finish = await beginUpload(textPath, relay);
  await cmd(peer, { action: 'end', id: first.id });
  const second = await open();
  assert.notEqual(second.id, first.id);
  assert.deepEqual(await finish(403), { error: 'GRANT_REQUIRED' });
  assert.equal(fixture.feeds.length, 0);
  assert.equal(fixture.agents.length, 0);
  await request(sender, textPath, relay, 201);
  assert.equal(fixture.feeds.length, 1);
  assert.deepEqual(await cmd(sender), second);
});

test('3-05 同意语聊不授予文字听写，ID 续租不越过 30 秒上限，过期后可重试', async (t) => {
  const fixture = speechFixture();
  const { request, tick, open, now } = await setup(t, fixture);
  await open('voice');
  await request(sender, textPath, relay, 403);
  const first = await request(sender, idPath, relay, 201);
  const path = idPath + '/' + first.id;
  const started = now();
  for (const delta of [12000, 12000, 5999]) {
    tick(delta);
    const lease = (await request(sender, path + '/renew', Buffer.alloc(0))).lease;
    assert.ok(lease.expiresAt <= started + 30000);
  }
  tick(1);
  await request(sender, path + '/start', Buffer.alloc(0), 410);
  assert.equal(fixture.agents.length, 0);
  const next = await request(sender, idPath, relay, 201);
  assert.notEqual(first.id, next.id);
});

test('3-05 官方 agents SDK 离线生成入会与离会请求；听写不带欢迎语，独立问答保留原逻辑', async (t) => {
  const original = process.env.AGORA_AGENTS_API_BASE_URL;
  process.env.AGORA_AGENTS_API_BASE_URL = 'https://offline.invalid';
  t.after(() => {
    if (original === undefined) delete process.env.AGORA_AGENTS_API_BASE_URL;
    else process.env.AGORA_AGENTS_API_BASE_URL = original;
  });
  const loopbackFetch = globalThis.fetch;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input.url ?? String(input));
    if (url.hostname === '127.0.0.1') return loopbackFetch(input, init);
    // No external fetch, DNS lookup or real credentials. Inspect SDK output in memory only.
    if (url.hostname !== 'offline.invalid') throw Error('unexpected_host');
    const auth = new Headers(init.headers).get('authorization');
    const action = url.pathname.split('/').at(-1);
    calls.push({
      action,
      authorized: auth?.startsWith('agora token=007'),
      body: init.body ? JSON.parse(init.body) : {},
    });
    return Response.json(
      action === 'join' ? { agent_id: 'fake-' + calls.length, status: 'STARTING' } : {},
    );
  });
  const fixture = speechFixture();
  delete fixture.voiceAdapters.agentFactory;
  const { request, open, logs } = await setup(t, fixture);
  const create = async (path) => {
    const session = await request(sender, path, relay, 201);
    const base = path + '/' + session.id;
    await request(sender, base + '/start', Buffer.alloc(0));
    await request(sender, base + '/stop', Buffer.alloc(0));
    return session;
  };
  await create(idPath);
  await open();
  await create(textPath);
  await create(askPath);
  assert.deepEqual(
    calls.map((c) => c.action),
    ['join', 'leave', 'join', 'leave', 'join', 'leave'],
  );
  assert.ok(calls.every((c) => c.authorized));
  const joins = calls.filter((c) => c.action === 'join').map((c) => c.body);
  assert.equal(new Set(joins.map((b) => b.name)).size, 3);
  for (const [i, { properties: p }] of joins.entries()) {
    assert.equal(typeof p.agent_rtc_uid, 'string');
    assert.equal(p.remote_rtc_uids.length, 1);
    assert.equal(typeof p.remote_rtc_uids[0], 'string');
    assert.notEqual(p.remote_rtc_uids[0], p.agent_rtc_uid);
    assert.equal(p.advanced_features.enable_rtm, true);
    assert.equal(p.parameters.data_channel, 'rtm');
    assert.equal(Boolean(p.llm.greeting_message), i === 2);
    assert.equal(p.llm.tools, undefined);
    assert.equal(p.llm.api_key, fixture.voiceEnv.MINIMAX_LLM_API_KEY);
  }
  const diagnostic = JSON.stringify(logs);
  for (const key of Object.values(fixture.voiceEnv)) assert.ok(!diagnostic.includes(key));
  assert.doesNotMatch(diagnostic, /channel|fake-|aiui-|token|sessionId|听写|agent_id/);
});

test('3-06 读状态本身不制造在线证据，抵达、进度和本人听见独立过期', async (t) => {
  const { request, tick } = await setup(t);
  const initial = await request(sender, statusPath);
  await request('other', '/api/ready', undefined, 401);
  assert.deepEqual(await request(sender, statusPath), initial);
  await request(sender, '/api/ready');
  const fresh = await request(sender, statusPath);
  assert.equal(fresh.fields.request.value, 'probe');
  assert.equal(fresh.fields.playback.value, 'unknown');
  assert.equal(fresh.fields.heardByWearer.value, 'unknown');
  tick(4000);
  await request(sender, '/api/audio/progress', Buffer.alloc(0), 204);
  const report = await request(sender, statusPath);
  assert.equal(report.fields.request.value, 'audio');
  assert.equal(report.fields.playback.source, 'device');
  assert.equal(report.fields.playback.value, 'progress');
  tick(1000);
  await request(sender, '/api/ready');
  tick(4000);
  const stale = await request(sender, statusPath);
  assert.equal(stale.fields.request.value, 'probe');
  assert.equal(stale.fields.playback.reason, 'stale');
  assert.equal(stale.fields.heardByWearer.reason, 'unobservable');
  tick(1000);
  const expired = await request(sender, statusPath);
  assert.ok(expired.revision > stale.revision);
  assert.equal(expired.fields.request.reason, 'stale');
});

test('3-03 200 个 Unicode 字符、40 条正文上限、结束后上限和幂等键按轮清空', async (t) => {
  const { open, cmd } = await setup(t);
  const { id } = await open();
  const line = { action: 'send', id, text: '鲸'.repeat(200), clientId: 'first' };
  for (let i = 0; i < 40; i++) await cmd(sender, { ...line, clientId: i ? 'key-' + i : 'first' });
  const full = await cmd(sender, line);
  assert.equal(full.messages.length, 40);
  await cmd(peer, { ...line, clientId: 'overflow' }, 409);
  await cmd(sender, { action: 'end', id });
  const next = await open();
  assert.equal((await cmd(sender, { ...line, id: next.id })).messages.length, 1);
});

test('3-05 结束优先于延迟启动和字幕长轮询，迟到云资源会停止且正文不再返回', async (t) => {
  const fixture = speechFixture();
  const began = Promise.withResolvers(),
    finish = Promise.withResolvers(),
    stopped = Promise.withResolvers();
  fixture.voiceAdapters.agentFactory = () => () => ({
    start() {
      began.resolve();
      return finish.promise;
    },
    async stop() {
      stopped.resolve();
    },
  });
  const { open, request, cmd, logs } = await setup(t, fixture);
  const { id } = await open();
  const session = await request(sender, textPath, relay, 201);
  const path = textPath + '/' + session.id;
  const post = (suffix, code) => request(sender, path + suffix, Buffer.alloc(0), code);
  const start = post('/start', 410);
  await began.promise;
  const first = await post('/captions?after=0');
  const poll = post('/captions?after=' + first.revision, 410);
  try {
    await cmd(peer, { action: 'end', id });
    fixture.feeds[0].onUpdate([{ id: 'x', role: 'user', text: '离开后不能返回', status: 'final' }]);
    await poll;
    assert.equal(fixture.feeds[0].closed, true);
  } finally {
    finish.resolve();
  }
  await start;
  await stopped.promise;
  assert.deepEqual((await cmd(peer)).messages, []);
  assert.doesNotMatch(JSON.stringify(logs), /离开后不能返回/);
});

test('3-05 停止失败明确未确认，不续租也不回传正文，再次停止仅清理同一资源', async (t) => {
  const fixture = speechFixture();
  let tries = 0;
  fixture.voiceAdapters.agentFactory = () => () => ({
    async start() {},
    async stop() {
      if (++tries === 1) throw Error('synthetic-private-failure');
    },
  });
  const { request, logs } = await setup(t, fixture);
  const session = await request(sender, idPath, relay, 201);
  const path = idPath + '/' + session.id;
  const post = (suffix, code) => request(sender, path + suffix, Buffer.alloc(0), code);
  await post('/start');
  const failed = await post('/stop', 502);
  assert.equal(failed.error, 'AGENT_STOP_UNCONFIRMED');
  await post('/renew', 410);
  await post('/transcripts', 410);
  assert.equal((await post('/stop')).stopped, true);
  assert.equal(tries, 2);
  assert.doesNotMatch(JSON.stringify(logs), /synthetic-private-failure/);
});

test('3-08 单改动效不完成首开，非法值整批拒绝，旧档与新档经服务重开保留设置', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jingyu-impact-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = '/api/whale';
  for (const migrated of [false, true]) {
    const file = join(dir, migrated ? 'existing.json' : 'first.json');
    const previous = { userId: '已有昵称', preference: 'any', threshold: 85 };
    if (migrated) {
      writeFileSync(
        file,
        JSON.stringify({
          seed: 'synthetic-profile',
          startDay: Math.floor(Date.UTC(2026, 11, 12, 12) / 86400000) - 14,
          ...previous,
        }),
        { mode: 0o600 },
      );
    }
    const app = await setup(t, { file });
    const profile = (patch, code) => app.request(sender, path, patch, code);
    const first = await profile();
    assert.equal(first.settings.impactStyle, 'shy');
    assert.equal(first.settings.onboarded, migrated);
    assert.equal(first.portrait.band.days, migrated ? 14 : 7);
    if (migrated)
      assert.deepEqual(first.settings, {
        ...previous,
        impactStyle: 'shy',
        chargeLevel: 'wave',
        onboarded: true,
      });
    const changed = await profile({ impactStyle: 'excited' });
    assert.deepEqual(changed, {
      ...first,
      settings: { ...first.settings, impactStyle: 'excited' },
    });
    assert.deepEqual(await profile(), changed);
    if (!migrated) await app.photo(409);
    for (const impactStyle of [null, false, 1, '', 'SHY', 'excited ', '害羞贴贴', ['shy'], {}]) {
      assert.deepEqual(await profile({ threshold: 11, impactStyle }, 400), {
        error: 'invalid_settings',
      });
    }
    await profile({ impactStyle: 'shy', appliedThreshold: 42 }, 400);
    await app.request(peer, path, undefined, 403);
    await app.request(peer, path, { impactStyle: 'shy' }, 403);
    await app.request('other', path, { impactStyle: 'shy' }, 401);
    assert.deepEqual(await profile(), changed);
    await app.close();

    const restart = await setup(t, { file });
    assert.deepEqual(await restart.request(sender, path), changed);
    const reverted = await restart.request(sender, path, { impactStyle: 'shy' });
    assert.deepEqual(reverted, first);
    await restart.close();
  }
});

test('3-08 / 3-09 / 3-10 未启用鲸遇时沿用旧版自检、单框、空结果与路由，不返回新增设置和阈值', async (t) => {
  const { request, photo, detector, frame, logs } = await setup(t, { legacy: true });
  assert.deepEqual(await request(sender, '/api/ready'), {
    stage: '52hz',
    rule: base.version,
    source: base.source,
    vision: true,
    voice: true,
  });
  await request(sender, '/api/whale', undefined, 405);
  await request(sender, '/api/whale', { impactStyle: 'excited' }, 404);
  await request(sender, '/api/whale', { chargeLevel: 'surge' }, 404);
  const hit = await photo();
  assert.equal(hit.state, 'found');
  assert.equal(hit.boxes.length, 1);
  assert.deepEqual(Object.keys(hit).sort(), ['boxes', 'h', 'lock', 'mask', 'state', 'w']);
  assert.deepEqual(await request(sender, '/api/match', jpeg, 200, { 'X-Jingyu-Follow': '1' }), hit);
  await request(sender, '/api/track', jpeg, 404);
  await request(sender, '/api/track/end', { matchId: 'old', keep: false }, 404);
  detector.detect = () => ({ ...frame(), faces: [] });
  assert.deepEqual(await photo(), { state: 'empty' });
  assert.doesNotMatch(JSON.stringify(logs), /impactStyle|chargeLevel|threshold|score|excited|shy/i);
});

test('3-08 上传中改阈值不追溯当前拍，等分清除旧许可，动效和数值只回发起者的对应接口', async (t) => {
  const fixture = speechFixture();
  const { request, cmd, photo, invite, beginUpload, buffers, logs } = await setup(t, fixture);
  const settings = (patch) => request(sender, '/api/whale', patch);
  const saved = await settings({ ...account, threshold: 0, impactStyle: 'excited' });
  assert.equal(saved.settings.impactStyle, 'excited');
  assert.equal(saved.settings.onboarded, true);
  const { settings: ownSettings, ...restOfProfile } = saved;
  assert.equal('appliedThreshold' in ownSettings, false);
  assert.doesNotMatch(
    JSON.stringify(restOfProfile),
    /impactStyle|threshold|excited|shy|intensity|delta/i,
  );
  const reference = await photo();
  assert.equal(reference.appliedThreshold, 0);
  assert.ok(reference.score > 1 && reference.score <= 99);
  const oldThreshold = reference.score - 1;
  await settings({ threshold: oldThreshold });

  // Pause the JPEG itself. Freezing the rules only when the detector starts
  // would pick up the concurrent save and lose a valid hit on this request.
  const finish = await beginUpload('/api/match', jpeg);
  const changed = await settings({ threshold: reference.score });
  assert.equal(changed.settings.threshold, reference.score);
  assert.equal(changed.settings.impactStyle, 'excited');
  assert.equal(buffers.length, 1);
  const hit = await finish();
  assert.equal(hit.state, 'found');
  assert.equal(hit.appliedThreshold, oldThreshold);
  assert.equal(hit.score, reference.score);
  assert.equal(hit.score - hit.appliedThreshold, 1);
  assert.equal(hit.boxes.length, 1);
  assert.deepEqual(Object.keys(hit).sort(), [
    'appliedThreshold',
    'boxes',
    'expiresAt',
    'h',
    'lock',
    'mask',
    'matchId',
    'score',
    'state',
    'w',
  ]);

  const hidden = [
    await request(sender, '/api/ready'),
    await request(peer, '/api/match', jpeg, 401),
    await request(peer, statusPath, undefined, 403),
    await request(sender, statusPath),
  ];
  const pending = await invite(hit.matchId);
  hidden.push(pending, await cmd(peer));
  const { id } = pending;
  hidden.push(await cmd(peer, { action: 'accept', id, impactStyle: 'shy' }, 400));
  assert.equal((await cmd(peer)).status, 'pending');
  const accepted = await cmd(peer, { action: 'accept', id });
  const session = await request(sender, textPath, relay, 201);
  const dictate = (op, code) =>
    request(sender, textPath + '/' + session.id + '/' + op, Buffer.alloc(0), code);
  await dictate('start');
  // Settings writes alone neither change the peer's view nor transfer consent.
  await settings({ impactStyle: 'shy' });
  await dictate('renew');
  assert.deepEqual(await cmd(peer), accepted);
  assert.deepEqual(await settings({ impactStyle: 'excited' }), changed);
  hidden.push(accepted, await cmd(sender), await request(sender, statusPath));
  assert.deepEqual(await photo(), { state: 'empty' });
  await dictate('renew', 410);
  assert.equal(fixture.agents[0].stopped, true);
  await invite(hit.matchId, 'text', 410);
  const ended = await cmd(peer);
  assert.equal(ended.status, 'ended');
  assert.deepEqual(ended.messages, []);
  hidden.push(ended, await request(sender, statusPath), logs);
  assert.doesNotMatch(
    JSON.stringify(hidden),
    /impactStyle|threshold|score|excited|shy|intensity|delta|settings/i,
  );
  assert.deepEqual(await settings(), changed);
  await settings({ threshold: 99 });
  assert.deepEqual(await photo(), { state: 'empty' });
  await settings({ threshold: 0 });
  const recovered = await photo();
  assert.equal(recovered.appliedThreshold, 0);
  assert.equal(recovered.score, hit.score);
  assert.notEqual(recovered.matchId, hit.matchId);
  assert.ok(buffers.every((b) => b.equals(Buffer.alloc(jpeg.length))));
});

test('3-09 跟随不自动开麦，进入菜单后问答与文字听写仍须各自许可，放弃当轮即清除', async (t) => {
  const fixture = speechFixture();
  const { request, cmd, invite, now } = await setup(t, fixture);
  await request(sender, '/api/whale', account);
  const { matchId, expiresAt } = await request(sender, '/api/match', jpeg, 200, {
    'X-Jingyu-Follow': '1',
  });
  const update = await request(sender, '/api/track', jpeg, 200, {
    'X-Jingyu-Match': matchId,
    'X-Jingyu-Seq': '1',
  });
  assert.equal(update.state, 'tracking');
  assert.equal(fixture.agents.length, 0);
  await request(sender, askPath, relay, 403);
  await request(sender, textPath, relay, 403);
  const end = (keep) => request(sender, '/api/track/end', { matchId, keep });
  await end(true);
  assert.equal(expiresAt, now() + 90000);
  const post = (path, status) => request(sender, path, Buffer.alloc(0), status);
  const ask = await request(sender, askPath, relay, 201);
  await post(askPath + '/' + ask.id + '/start');
  const { id } = await invite(matchId);
  await request(sender, textPath, relay, 403);
  await cmd(peer, { action: 'accept', id });
  const dictation = await request(sender, textPath, relay, 201);
  const path = textPath + '/' + dictation.id;
  await post(path + '/start');
  assert.deepEqual(
    fixture.agents.map((a) => a.dictation),
    [false, true],
  );
  await end(true);
  await post(path + '/renew');
  assert.deepEqual((await cmd(peer)).messages, []);
  await end(false);
  await nextTurn();
  assert.equal((await cmd(peer)).status, 'ended');
  assert.ok(fixture.agents.every((a) => a.stopped));
  await post(path + '/renew', 410);
  await post(askPath + '/' + ask.id + '/renew', 410);
  await request(sender, textPath, relay, 403);
  await invite(matchId, 'voice', 410);
});

test('3-10 心动节奏新档与两代旧档均默认 wave，单改、非法混写与服务重启不影响其他字段', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jingyu-charge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = '/api/whale';
  for (const generation of ['new', 'old', 'impact']) {
    const file = join(dir, generation + '.json');
    if (generation !== 'new') {
      const profile = {
        seed: 'charge-test',
        startDay: Math.floor(Date.UTC(2026, 11, 12, 12) / 86400000) - 14,
        ...account,
        ...(generation === 'impact' ? { impactStyle: 'excited' } : {}),
      };
      writeFileSync(file, JSON.stringify(profile), { mode: 0o600 });
    }
    let app = await setup(t, { file });
    const read = (patch, code) => app.request(sender, path, patch, code);
    const initial = await read();
    assert.equal(initial.settings.chargeLevel, 'wave');
    assert.equal(initial.settings.impactStyle, generation === 'impact' ? 'excited' : 'shy');
    assert.equal(initial.settings.onboarded, generation !== 'new');
    for (const chargeLevel of ['ripple', 'surge', 'wave']) {
      const expected = { ...initial, settings: { ...initial.settings, chargeLevel } };
      assert.deepEqual(await read({ chargeLevel }), expected);
      assert.deepEqual(await read(), expected);
      if (generation === 'new') await app.photo(409);
      for (const invalid of [null, false, 1, '', 'Wave', 'wave ', '逐浪', ['wave'], {}]) {
        const changed = await read(
          { userId: '禁止部分保存', threshold: 11, impactStyle: 'excited', chargeLevel: invalid },
          400,
        );
        assert.deepEqual(changed, { error: 'invalid_settings' });
      }
      await app.request(peer, path, undefined, 403);
      await app.request(peer, path, { chargeLevel: 'wave' }, 403);
      await app.request('other', path, { chargeLevel: 'ripple' }, 401);
      assert.deepEqual(await read(), expected);
      assert.doesNotMatch(
        JSON.stringify([app.logs, await app.request(sender, statusPath)]),
        /chargeLevel|ripple|wave|surge/i,
      );
      await app.close();
      app = await setup(t, { file });
      assert.deepEqual(await read(), expected);
    }
    await app.close();
  }
});

test('3-05 / 3-11 主动起草听写与回复不同授权，最终字幕不自动投送也不自动附声，切轮立即撤销', async (t) => {
  const fixture = speechFixture();
  const inspected = [];
  fixture.voiceAdapters.textModel = async ({ text }) => {
    inspected.push(text);
    return { safe: true, rating: 'friendly' };
  };
  const { request, cmd, photo, tokens, url, logs, beginUpload } = await setup(t, fixture);
  const backend = createHttpVoiceBackend({
    baseURL: url + '/dictate/text',
    authorization: 'Bearer ' + tokens.sender,
    allowPrivateHttp: true,
  });
  const line = '你好，最近有什么开心的事吗？';
  await request(peer, textPath, relay, 401);
  await request(sender, textPath, relay, 403);
  await request(sender, '/api/whale', account);
  const { matchId } = await photo();
  assert.equal(fixture.agents.length, 0);
  const { id: sessionId } = await backend.createSession(relay);
  await backend.startAgent({ sessionId });
  const feed = fixture.feeds[0];
  feed.onUpdate([
    { role: 'user', id: 'p', status: 'in-progress', text: '迟到的中间稿' },
    { role: 'assistant', id: 'a', status: 'final', text: '别人的话' },
    { role: 'user', id: 'x', status: 'final', text: '中断', interrupted: true },
    { role: 'user', id: 'u', status: 'final', text: line },
  ]);
  assert.deepEqual(
    (await backend.getTranscripts({ sessionId })).map((m) => m.text),
    [line],
  );
  assert.equal((await cmd(peer)).status, 'idle');
  assert.deepEqual(inspected, []);
  const draft = await request(sender, api + '/compose', { action: 'prepare', matchId, text: line });
  assert.deepEqual(inspected, [line]);
  const body = {
    action: 'deliver',
    matchId,
    draftId: draft.draftId,
    gesture: 'none',
    clientId: 'first',
  };
  await cmd(sender, { ...body, hasVoice: true }, 409);
  const late = await beginUpload(textPath, relay);
  const { id, preview } = await cmd(sender, body);
  assert.deepEqual(preview, { rating: 'friendly' });
  await nextTurn();
  assert.ok(feed.closed && fixture.agents[0].stopped);
  await request(sender, textPath, relay, 403);
  const accepted = await cmd(peer, { action: 'accept', id });
  assert.equal(accepted.messages.length, 1);
  assert.equal(accepted.messages[0].text, line);
  await late(403);
  const renew = (session, code) =>
    request(sender, textPath + '/' + session + '/renew', Buffer.alloc(0), code);
  await renew(sessionId, 410);
  const reply = await backend.createSession(relay);
  await backend.startAgent({ sessionId: reply.id });
  await renew(reply.id, 200);
  assert.equal((await cmd(peer)).messages.length, 1);
  await photo();
  await nextTurn();
  await renew(reply.id, 410);
  assert.ok(fixture.agents.every((a) => a.stopped && a.dictation));
  assert.doesNotMatch(
    JSON.stringify([logs, await request(sender, statusPath)]),
    /开心|中间稿|别人的话|中断|friendly|first/,
  );
});

const userLine = (id, text, overrides) => ({
  id,
  text,
  role: 'user',
  status: 'final',
  ...overrides,
});

// Pass the same server-bound voice client shape as the lens. No microphone,
// recording, audio upload, cloud request or caption from outside this fixture.
async function dictationDesk(t) {
  const f = speechFixture();
  const checked = [];
  f.voiceAdapters.textModel = async ({ text }) => {
    checked.push(text);
    return { safe: true, rating: 'friendly' };
  };
  const desk = await setup(t, f);
  const { request, photo } = desk;
  await request(sender, '/api/whale', account);
  const { matchId } = await photo();
  async function reserve(path = textPath) {
    const reservation = await request(sender, path, relay, 201);
    const root = path + '/' + reservation.id;
    const post = (op, code) => request(sender, root + '/' + op, Buffer.alloc(0), code);
    const feed = f.feeds.at(-1);
    return {
      reservation,
      feed,
      post,
      poll: (after = 0, code) => post('captions?after=' + after, code),
      lines: async () => (await post('transcripts')).transcripts.map((m) => m.text),
    };
  }
  return { ...desk, ...f, reserve, matchId, checked };
}

test('3-16 新信仅收首条完整终稿，同批、跨批、更正、重复轮询与助手消息不能替换，全文不裁切', async (t) => {
  const { reserve, request, tick, cmd, logs, checked, now } = await dictationDesk(t);
  const take = await reserve();
  const start = now();
  assert.equal(take.reservation.lease.expiresAt, start + 15000);
  assert.equal(take.reservation.rtm, undefined);
  // Even a long setup does not impose a server-side ten-second recording clock.
  tick(11000);
  await take.post('start');
  await take.post('renew');
  const noise = [
    userLine('bot', '不要助手回复', { role: 'assistant' }),
    userLine('cut', '被打断', { interrupted: true }),
    userLine('a', '尚未说完', { status: 'in-progress' }),
    userLine('b', ' \t '),
    userLine('c', '已中止', { status: 'interrupted' }),
  ];
  take.feed.onUpdate(noise);
  const empty = await take.poll();
  assert.deepEqual(empty.messages, []);
  const first = userLine('a', '鲸'.repeat(197) + '👩‍🚀');
  const frozen = { ...first, interrupted: false };
  const second = userLine('d', '稍后的另一句话');
  tick(10000);
  const waiting = take.poll(empty.revision);
  take.feed.onUpdate([...noise, first, second]);
  first.text = '回调对象已被改写';
  take.feed.onUpdate([first, second, userLine('e', '后续助手', { role: 'assistant' })]);
  take.feed.onUpdate([userLine('f', '首句已滑出字幕窗口')]);
  const received = await waiting;
  assert.equal(received.revision, empty.revision + 1);
  assert.deepEqual(received.messages, [frozen]);
  assert.deepEqual(await take.poll(), received);
  assert.deepEqual(await take.lines(), [frozen.text]);
  assert.deepEqual(await take.lines(), [frozen.text]);
  await request(peer, textPath + '/' + take.reservation.id + '/transcripts', Buffer.alloc(0), 401);
  assert.deepEqual(checked, []);
  assert.equal((await cmd(peer)).status, 'idle');
  assert.doesNotMatch(
    JSON.stringify([logs, await request(sender, statusPath)]),
    /鲸鲸|稍后|助手|已中止|字幕窗口/,
  );
});

test('3-16 本轮重说有独立首句，旧订阅、慢建会、取消、过期或重拍均不能把迟到字幕交给新稿', async (t) => {
  const { reserve, beginUpload, tick, photo, agents, feeds, cmd, checked } = await dictationDesk(t);
  const previous = await reserve();
  await previous.post('start');
  const initial = await previous.poll();
  const late = await beginUpload(textPath, relay);
  const waiting = previous.poll(initial.revision, 410);
  const fresh = await reserve();
  await waiting;
  assert.notEqual(fresh.reservation.id, previous.reservation.id);
  assert.deepEqual(await late(403), { error: 'GRANT_REQUIRED' });
  assert.equal(feeds.length, 2);
  assert.ok(previous.feed.closed && agents[0].stopped);
  previous.feed.onUpdate([userLine('same', '迟到旧稿')]);
  await previous.post('transcripts', 410);
  await fresh.post('start');
  assert.deepEqual(await fresh.lines(), []);
  fresh.feed.onUpdate([userLine('same', '新的首句'), userLine('next', '不可替换')]);
  assert.deepEqual(await fresh.lines(), ['新的首句']);
  await fresh.post('stop');
  fresh.feed.onUpdate([userLine('same', '取消后的晚到更新')]);
  await fresh.poll(0, 410);
  const expiring = await reserve();
  await expiring.post('start');
  expiring.feed.onUpdate([userLine('same', '过期不可见')]);
  tick(15000);
  await expiring.post('transcripts', 410);
  expiring.feed.onUpdate([userLine('same', '过期更新')]);
  await nextTurn();
  assert.ok(expiring.feed.closed);
  const active = await reserve();
  await active.post('start');
  await photo();
  active.feed.onUpdate([userLine('same', '旧命中更新')]);
  await active.poll(0, 410);
  const again = await reserve();
  await again.post('start');
  assert.deepEqual(await again.lines(), []);
  again.feed.onUpdate([userLine('same', '另一轮首句')]);
  assert.deepEqual(await again.lines(), ['另一轮首句']);
  assert.deepEqual(checked, []);
  assert.equal((await cmd(peer)).status, 'idle');
});

test('3-16 过长或非法首句不裁短，不借下一句替换，需本人重新发起，接口不能指定听写类型', async (t) => {
  const { reserve, request, checked, cmd, agents } = await dictationDesk(t);
  for (const key of ['firstOnly', 'greeting', 'purpose', 'hasVoice']) {
    await request(sender, textPath, { ...relay, [key]: true }, 400);
  }
  assert.equal(agents.length, 0);
  for (const text of ['鲸'.repeat(201), '多行\n内容', '鲸'.repeat(2001)]) {
    const take = await reserve();
    await take.post('start');
    const before = await take.poll();
    take.feed.onUpdate([userLine('first', text), userLine('second', '不可顶替')]);
    take.feed.onUpdate([userLine('third', '迟到的短句')]);
    assert.deepEqual(await take.poll(), before);
    assert.deepEqual(await take.lines(), []);
    await take.post('stop');
  }
  assert.equal(agents.length, 3);
  assert.ok(agents.every((a) => a.stopped));
  assert.deepEqual(checked, []);
  assert.equal((await cmd(peer)).status, 'idle');
});

test('3-05 / 3-16 首句只适用于新信，已同意后的回复和昵称仍取最新用户终稿，问答保留双方', async (t) => {
  const { reserve, cmd, request, matchId, checked, tick } = await dictationDesk(t);
  const greeting = await reserve();
  const nickname = await reserve(idPath);
  const assistant = await reserve(askPath);
  for (const take of [greeting, nickname, assistant]) await take.post('start');
  const lines = [
    userLine('1', '你好🐳'),
    userLine('2', '我也喜欢👩‍🚀'),
    userLine('3', '助手说话', { role: 'assistant' }),
  ];
  for (const take of [greeting, nickname, assistant]) take.feed.onUpdate(lines);
  assert.deepEqual(await greeting.lines(), [lines[0].text]);
  assert.deepEqual(await nickname.lines(), [lines[1].text]);
  assert.deepEqual(
    (await assistant.poll()).messages.map((m) => m.text),
    lines.map((m) => m.text),
  );
  assert.deepEqual(checked, []);
  const { draftId } = await request(sender, api + '/compose', {
    action: 'prepare',
    matchId,
    text: lines[0].text,
  });
  assert.deepEqual(checked, [lines[0].text]);
  const { id } = await cmd(sender, {
    action: 'deliver',
    matchId,
    draftId,
    clientId: 'hello',
    gesture: 'none',
  });
  await greeting.post('transcripts', 410);
  await request(sender, textPath, relay, 403);
  await cmd(peer, { action: 'accept', id });
  const reply = await reserve();
  await reply.post('start');
  tick(11000);
  reply.feed.onUpdate(lines);
  assert.deepEqual(await reply.lines(), [lines[1].text]);
  for (const take of [nickname, reply]) {
    take.feed.onUpdate([userLine('4', '更新的一句')]);
    assert.deepEqual(await take.lines(), ['更新的一句']);
  }
  assert.deepEqual((await cmd(peer)).messages, [
    { clientId: 'hello', from: sender, text: lines[0].text, gesture: 'none' },
  ]);
  await cmd(peer, { action: 'end', id });
  await reply.post('transcripts', 410);
  assert.deepEqual(await nickname.lines(), ['更新的一句']);
});

test('3-16 实际 RTM 字幕解析只接收本频道与本人定稿，迟到序号、错误发布者和上一轮均不能改写', async (t) => {
  const fixture = speechFixture();
  const sessions = [];
  fixture.voiceAdapters.captions = {
    subscribe(connection, callbacks) {
      const events = new Map();
      class LocalRtm {
        addEventListener(name, callback) {
          events.set(name, callback);
        }
        removeEventListener(name, callback) {
          if (events.get(name) === callback) events.delete(name);
        }
        async login({ token }) {
          assert.ok(token);
        }
        async subscribe(channel) {
          assert.equal(channel, connection.channel);
        }
        async logout() {}
      }
      const stream = createAgoraRtmTranscripts({ RTM: LocalRtm }).connect({
        connection,
        ...callbacks,
      });
      sessions.push({
        get closed() {
          return !events.has('message');
        },
        emit(text, changes = {}, route = {}) {
          events.get('message')?.({
            publisher: connection.agentUserId,
            channelName: connection.channel,
            channelType: 'MESSAGE',
            ...route,
            message: JSON.stringify({
              object: 'user.transcription',
              user_id: connection.userId,
              turn_id: 1,
              turn_seq_id: 1,
              final: true,
              text,
              ...changes,
            }),
          });
        },
      });
      return stream;
    },
    async close() {},
  };
  const { request, photo, cmd, logs } = await setup(t, fixture);
  await request(sender, '/api/whale', account);
  await photo();
  const start = async () => {
    const { id } = await request(sender, textPath, relay, 201);
    const post = (action) => request(sender, textPath + '/' + id + '/' + action, Buffer.alloc(0));
    await post('start');
    return { post, ...sessions.at(-1) };
  };
  const first = await start();
  first.emit('别人发布的内容', {}, { publisher: 'not-the-agent' });
  first.emit('不在本频道', {}, { channelName: 'other-channel' });
  first.emit('他人的话', { user_id: 'other-user' });
  first.emit('助手在说话', { object: 'assistant.transcription', turn_status: 1 });
  first.emit('还没说完', { final: false, turn_seq_id: 3 });
  first.emit('序号倒退', { turn_seq_id: 2 });
  assert.deepEqual((await first.post('transcripts')).transcripts, []);
  first.emit('这才是第一句👩‍🚀', { turn_seq_id: 4 });
  first.emit('改写这一句', { turn_seq_id: 5 });
  first.emit('不要拿第二句', { turn_id: 2 });
  const snapshot = await first.post('captions?after=0');
  assert.deepEqual(
    snapshot.messages.map((m) => m.text),
    ['这才是第一句👩‍🚀'],
  );
  assert.deepEqual((await first.post('transcripts')).transcripts, snapshot.messages);
  await first.post('stop');
  assert.ok(sessions[0].closed);
  const next = await start();
  first.emit('旧订阅晚到');
  assert.deepEqual((await next.post('transcripts')).transcripts, []);
  next.emit('重说一遍');
  assert.deepEqual(
    (await next.post('transcripts')).transcripts.map((m) => m.text),
    ['重说一遍'],
  );
  assert.equal((await cmd(peer)).status, 'idle');
  assert.doesNotMatch(
    JSON.stringify([logs, await request(sender, statusPath)]),
    /第一句|第二句|重说|别人发布|旧订阅/,
  );
});

test(
  '3-16 镜片实际听写端口和 HTTP 中继，纯文字与合成附声在停输入后只得到本轮首句，不自动起草',
  { timeout: 6000 },
  async (t) => {
    const { url, tokens, feeds, cmd, checked } = await dictationDesk(t);
    for (const attachVoice of [false, true]) {
      const final = Promise.withResolvers(),
        steps = [];
      let muted = false;
      class Recorder {
        start() {
          steps.push('record');
          this.state = 'recording';
        }
        stop() {
          steps.push('seal');
          this.state = 'inactive';
          this.ondataavailable({ data: new Blob([exampleClip(80000)], { type: 'audio/wav' }) });
          this.onstop();
        }
      }
      // Keep the real lens HTTP adapter and relay, replace only the device
      // session and recorder. No actual media device is requested.
      const ports = createVoicePorts(
        { url, authorization: 'Bearer ' + tokens.sender },
        {
          runtime: { MediaRecorder: Recorder },
          session({ backend, onLocalStream }) {
            let sessionId;
            return {
              addEventListener() {},
              removeEventListener() {},
              setSpeakerMuted() {},
              setMicrophoneMuted(value) {
                muted = value;
              },
              getState: () => ({ lifecycle: 'running' }),
              async start() {
                assert.ok(muted);
                sessionId = (await backend.createSession({})).id;
                await backend.startAgent({ sessionId });
                assert.ok(muted);
                onLocalStream({ getAudioTracks: () => [{}], getVideoTracks: () => [] });
              },
              finishMicrophoneInput: () => steps.push('stop'),
              stop: () => backend.stopSession({ sessionId }),
            };
          },
        },
      );
      const port = ports.speech(
        'text',
        {
          state() {},
          inputReady: () => steps.push('ready'),
          final: (text, clip) => final.resolve({ text, clip }),
          fail: final.reject,
        },
        { firstLetter: true, attachVoice },
      );
      try {
        await port.start();
        assert.equal(muted, false);
        port.stopInput();
        const feed = feeds.at(-1);
        feed.onUpdate([userLine('1', '你好🐳'), userLine('2', '下一句')]);
        feed.onUpdate([userLine('3', '后续另一批')]);
        const result = await final.promise;
        assert.equal(result.text, '你好🐳');
        assert.deepEqual(
          steps,
          attachVoice ? ['record', 'ready', 'seal', 'stop'] : ['ready', 'stop'],
        );
        if (attachVoice) {
          assert.deepEqual(result.clip, exampleClip(80000));
          new Uint8Array(result.clip).fill(0);
        } else assert.ok(!result.clip);
        assert.equal((await cmd(peer)).status, 'idle');
        assert.deepEqual(checked, []);
      } finally {
        await port.stop();
      }
      assert.ok(feeds.at(-1).closed);
    }
  },
);

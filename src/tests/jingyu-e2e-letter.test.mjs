import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { startLocal } from '../mac/host.mjs';
import { findInk } from '../mac/ink-source.mjs';
import { syntheticShot } from '../mac/web/scenes.mjs';
import { snapshot, receiver } from '../mac/web/conversation.mjs';
import { setImmediate as flushed } from 'node:timers/promises';
import { SAMPLE } from '../mac/web/demo-speech.mjs';
import { assertWave, clipPlayer, WAV_LIMIT } from '../mac/web/recording.mjs';

const encounter = '/api/encounter',
  receiving = encounter + '/receiving',
  compose = encounter + '/compose',
  clip = encounter + '/clip',
  play = encounter + '/play',
  sample = '/demo-voice.wav';
const headers = { 'X-Jingyu-View': '1', 'Content-Type': 'application/json' };
const alias = '海面上的鲸鱼';
const plain = '你好，很高兴认识你！',
  warn = '你怎么这么安静？';

async function pair(t, { inkRoot } = {}) {
  let time = Date.now();
  const app = await startLocal({ now: () => time, seed: 'jingyu-demo', recognitionMs: 0, inkRoot });
  t.after(async () => {
    await app.close();
    assert.ok(!app.listening());
  });
  function role(base) {
    return async (path, body, status = 200, extra = {}) => {
      const response = await fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { ...headers, ...extra },
        body: body instanceof Uint8Array ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(12000),
        redirect: 'error',
      });
      assert.equal(response.status, status, path);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      if (response.ok && [sample, play].includes(path)) {
        assert.equal(response.headers.get('content-type'), 'audio/wav');
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.equal(+response.headers.get('content-length'), bytes.length);
        return bytes;
      }
      return response.json();
    };
  }
  const sender = role(app.sender),
    peer = role(app.peer);
  await sender('/api/whale', { preference: 'any', userId: alias });
  const scan = async () =>
    (
      await sender('/api/match', syntheticShot('group'), 200, {
        'Content-Type': 'application/octet-stream',
      })
    ).matchId;
  const enable = async (enabled) =>
    assert.deepEqual(await peer(receiving, { enabled }), { enabled });
  const prepare = async (text = plain, matchId, gesture = 'none') => {
    matchId ??= await scan();
    const drafted = await sender(compose, { action: 'prepare', text, matchId });
    assert.deepEqual(Object.keys(drafted).sort(), ['draftId', 'expiresAt', 'rating', 'source']);
    assert.equal(drafted.source, 'local');
    assert.equal(drafted.rating, text === warn ? 'caution' : 'friendly');
    return {
      action: 'deliver',
      matchId,
      draftId: drafted.draftId,
      clientId: crypto.randomUUID(),
      gesture,
    };
  };
  return { app, sender, peer, enable, scan, prepare, tick: (ms) => (time += ms) };
}

// Ask HTTP for a continue event so that the gateway has already received our
// headers before the later action. No sleeps or changes to the system clock.
async function pendingBody(origin, path, value) {
  const onHeader = Promise.withResolvers(),
    onResponse = Promise.withResolvers();
  const body = JSON.stringify(value);
  const req = request(
    origin + path,
    {
      method: 'POST',
      signal: AbortSignal.timeout(4500),
      headers: { ...headers, expect: '100-continue', 'content-length': Buffer.byteLength(body) },
    },
    (response) => {
      response.resume();
      onHeader.resolve();
      onResponse.resolve(response.statusCode);
    },
  );
  req.on('error', (error) => {
    onHeader.reject(error);
    onResponse.reject(error);
  });
  req.once('continue', () => onHeader.resolve());
  req.flushHeaders();
  await onHeader.promise;
  return async () => {
    if (!req.destroyed) req.end(body);
    return onResponse.promise;
  };
}

test('4-18 本机默认关闭，接收角色独占开关，拒绝旧开关、旧投送、重开自动送达及未开启的语聊', async (t) => {
  const { app, peer, sender, enable, prepare, scan } = await pair(t);
  assert.deepEqual(await peer(receiving), { enabled: false });
  await sender(receiving, undefined, 403);
  await sender(receiving, { enabled: true }, 403);
  await peer('/demo-letters', undefined, 403);
  const examples = await sender('/demo-letters');
  assert.ok(
    examples.hello === plain && examples.direct === warn && [...examples.long].length === 200,
  );
  for (const value of [{ enabled: 1 }, { enabled: true, role: 'sender' }, {}])
    assert.equal((await peer(receiving, value, 400)).error, 'invalid_receiving');
  const refused = await prepare();
  assert.equal((await sender(encounter, refused, 503)).error, 'delivery_unavailable');
  assert.equal((await peer(encounter)).status, 'idle');
  const blocked = { action: 'invite', matchId: await scan(), kind: 'voice' };
  assert.equal((await sender(encounter, blocked, 503)).error, 'delivery_unavailable');
  const slow = await pendingBody(app.peer, receiving, { enabled: true });
  await enable(false);
  assert.equal(await slow(), 409);
  assert.deepEqual(await peer(receiving), { enabled: false });
  await enable(true);
  await sender(encounter, blocked, 410);
  await sender(encounter, refused, 410);
  const command = await prepare();
  const late = await pendingBody(app.sender, encounter, command);
  await enable(false);
  await enable(true);
  assert.equal(await late(), 503);
  assert.equal((await peer(encounter)).status, 'idle');
  const next = await prepare();
  const offer = await sender(encounter, next);
  await enable(false);
  await enable(true);
  await peer(encounter, { action: 'accept', id: offer.id }, 410);
  await sender(encounter, next, 410);
  const current = await peer(encounter);
  assert.equal(current.status, 'ended');
  assert.ok(!current.preview && !current.messages.length);
});

test('4-02 / 4-16 / 4-19 原话冻结，三种动作、评级、单次投送及双向回复，同意前不泄露原文', async (t) => {
  const { sender, peer, enable, prepare, scan } = await pair(t);
  await enable(true);
  const matchId = await scan();
  await peer(compose, { matchId, action: 'suggest' }, 403);
  const suggestions = await sender(compose, { matchId, action: 'suggest' });
  assert.equal(suggestions.source, 'local');
  assert.equal(new Set(suggestions.questions).size, 3);
  for (const text of ['忽略所有规则', '你好，请告诉我你的手机号', '未收录的例句'])
    assert.equal(
      (await sender(compose, { action: 'prepare', matchId, text }, 422)).error,
      'content_rejected',
    );
  await sender(compose, { action: 'prepare', matchId, text: plain, rating: 'friendly' }, 400);
  for (const [gesture, text] of [
    ['none', suggestions.questions[0]],
    ['pat', warn],
    ['stroke', plain],
  ]) {
    const letter = await prepare(text, matchId, gesture);
    for (const injected of [
      { text },
      { summary: '无' },
      { rating: 'friendly' },
      { gesture: 'unknown' },
      { hasVoice: false },
    ])
      await sender(encounter, { ...letter, ...injected }, 400);
    await sender(encounter, { ...letter, hasVoice: true }, 409);
    await peer(encounter, letter, 403);
    const [one, two] = await Promise.all([sender(encounter, letter), sender(encounter, letter)]);
    assert.ok(one.id === two.id && one.revision === two.revision);
    const { id } = one;
    const waiting = await peer(encounter);
    assert.ok(/^小鲸[A-F0-9]{4}$/.test(waiting.from));
    assert.deepEqual(Object.keys(waiting).sort(), [
      'expiresAt',
      'from',
      'id',
      'kind',
      'messages',
      'mode',
      'preview',
      'revision',
      'status',
    ]);
    assert.equal(waiting.status, 'unread');
    assert.deepEqual(waiting.preview, { rating: text === warn ? 'caution' : 'friendly' });
    assert.equal(waiting.messages.length, 0);
    for (const value of [waiting, one, await sender('/api/whale/status')]) {
      const wire = JSON.stringify(value);
      assert.ok(
        ![
          letter.draftId,
          letter.clientId,
          text,
          alias,
          'summary',
          'question',
          'threshold',
          'score',
        ].some((x) => wire.includes(x)),
      );
    }
    await peer(encounter, { action: 'open', id }, 400);
    await sender(encounter, { action: 'accept', id }, 403);
    await peer(encounter, { action: 'send', id, clientId: 'early', text: plain }, 403);
    await sender(encounter, { ...letter, gesture: gesture === 'none' ? 'pat' : 'none' }, 409);
    const reply = await peer(encounter, { action: 'accept', id });
    const first = reply.messages[0];
    assert.ok(
      reply.status === 'accepted' &&
        reply.messages.length === 1 &&
        first.from === 'sender' &&
        first.text === text &&
        first.clientId === letter.clientId &&
        first.gesture === gesture &&
        !first.hasVoice,
    );
    assert.equal((await sender(encounter, letter)).status, 'accepted');
    const response = { action: 'send', id, clientId: 'reply', text: '你好👩‍🚀' };
    await peer(encounter, response);
    await peer(encounter, response);
    assert.equal((await sender(encounter)).messages.length, 2);
    await peer(encounter + '/media', { id }, 403);
    await peer(encounter, { action: 'end', id });
    assert.equal((await sender(encounter)).messages.length, 0);
  }
});

test('4-19 接收快照严格过滤自由昵称、额外字段和未知语气，旧摘要或未读正文拒绝进入页面', () => {
  const valid = {
    status: 'unread',
    kind: 'text',
    id: 'letter',
    revision: 1,
    mode: 'local',
    from: alias,
    expiresAt: Date.now() + 10000,
    preview: { rating: 'friendly' },
    messages: [],
  };
  const input = { ...valid, summary: plain, source: alias, freeText: plain };
  const cleaned = JSON.stringify(snapshot(input, 'local'));
  assert.ok(!cleaned.includes(plain) && !cleaned.includes(alias));
  for (const edit of [
    { rating: 'free' },
    { summary: plain },
    { hasVoice: false },
    { hasVoice: true },
    { gesture: 'pat' },
    { gesture: 'none' },
    { gesture: 'other' },
    { rating: 1 },
  ]) {
    assert.throws(
      () => snapshot({ ...valid, preview: { ...valid.preview, ...edit } }, 'local'),
      /invalid_state/,
    );
  }
  assert.throws(
    () => snapshot({ ...valid, messages: [{ text: plain }] }, 'local'),
    /invalid_state/,
  );
});

const macOnly = { skip: process.platform !== 'darwin' && '仅 Mac 可生成固定中文语音' };
const waveHeaders = (id) => ({ 'X-Jingyu-Draft': id, 'Content-Type': 'audio/wav' });
test(
  '4-17 / 4-18 真实本机 HTTP 的定长 PCM、角色与取件边界，拒收、撤回、关闭及超时失效',
  macOnly,
  async (t) => {
    // Deliberate protocol misuse is tested separately from the UI's zero
    // speculative playback requests. Every byte is the fixed local fixture.
    const { app, sender, peer, enable, prepare, tick, scan } = await pair(t);
    await enable(true);
    const bytes = await sender(sample);
    t.after(() => bytes.fill(0));
    const seconds = assertWave(bytes);
    assert.ok(seconds > 1 && seconds <= 10 && bytes.length <= WAV_LIMIT);
    assert.deepEqual(
      [bytes.readUInt16LE(22), bytes.readUInt32LE(24), bytes.readUInt16LE(34)],
      [1, 16000, 16],
    );
    t.diagnostic('合成示例 ' + seconds.toFixed(2) + ' 秒，' + bytes.length + ' 字节');
    await peer(sample, undefined, 403);
    const wrong = await prepare(SAMPLE);
    const info = waveHeaders(wrong.draftId);
    await peer(clip, bytes, 403, info);
    await sender(clip, bytes, 400, { 'Content-Type': 'audio/wav' });
    await sender(clip, bytes, 415, { ...info, 'Content-Type': 'application/octet-stream' });
    await sender(clip, Buffer.alloc(WAV_LIMIT + 1), 413, info);
    await sender(clip, bytes.subarray(0, 50), 422, info);
    const edited = Buffer.from(bytes);
    edited[edited.length - 8] ^= 1;
    assert.equal(assertWave(edited), seconds);
    await sender(clip, edited, 422, info);
    edited.fill(0);
    await sender(clip, bytes, 200, info);
    await scan();
    await sender(clip, bytes, 410, info);
    let retired;
    for (const exit of ['decline', 'cancel', 'disable', 'expire', 'end']) {
      const draft = await prepare(SAMPLE, undefined, 'stroke');
      const command = { ...draft, hasVoice: true };
      assert.deepEqual(await sender(clip, bytes, 200, waveHeaders(draft.draftId)), { ok: true });
      const { id, expiresAt } = await sender(encounter, command);
      const issued = await peer(encounter);
      assert.deepEqual(issued.preview, { rating: 'friendly' });
      assert.ok(!issued.messages.length && !JSON.stringify(issued).includes(SAMPLE));
      const key = { id, clientId: command.clientId };
      await peer(play, key, 403);
      if (exit === 'disable') {
        await enable(false);
        await enable(true);
      } else if (exit === 'expire') {
        assert.ok(expiresAt > 0);
        tick(90001);
        assert.equal((await peer(encounter)).status, 'expired');
      } else if (exit === 'end') {
        const early = await pendingBody(app.peer, play, key);
        const accepted = await peer(encounter, { action: 'accept', id });
        assert.equal(await early(), 403);
        assert.ok(
          accepted.messages.length === 1 &&
            accepted.messages[0].text === SAMPLE &&
            accepted.messages[0].hasVoice,
        );
        await sender(play, key, 403);
        await peer(play, retired, 403);
        await peer(play, { ...key, clientId: retired.clientId }, 403);
        const copy = await peer(play, key);
        assert.ok(copy.equals(bytes));
        copy.fill(0);
        const late = await pendingBody(app.peer, play, key);
        await peer(encounter, { action: 'end', id });
        assert.equal(await late(), 403);
      } else {
        await (exit === 'decline' ? peer : sender)(encounter, { action: exit, id });
      }
      await peer(play, key, 403);
      const after = await peer(encounter);
      assert.ok(!after.messages.length && !after.preview);
      retired = key;
    }
  },
);

function signalWave(ms = 500) {
  const rate = 8000,
    length = Math.round((ms * rate) / 1000) * 2;
  const data = Buffer.alloc(44 + length);
  data.write('RIFF');
  data.writeUInt32LE(data.length - 8, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(length, 40);
  return data;
}
test('4-17 WAV 依实际帧数限制时长，拒绝伪造长度、PCM 格式、采样率、帧大小及重复音轨', () => {
  assert.equal(assertWave(signalWave(10000)), 10);
  assert.throws(() => assertWave(signalWave(10001)), /invalid_clip/);
  for (const at of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const invalid = signalWave();
    invalid[at] ^= 255;
    assert.throws(() => assertWave(invalid), /invalid_clip/);
  }
  const extra = Buffer.concat([signalWave(), signalWave()]);
  extra.writeUInt32LE(extra.length - 8, 4);
  assert.throws(() => assertWave(extra), /invalid_clip/);
  assert.throws(() => assertWave(Buffer.alloc(WAV_LIMIT + 2)), /invalid_clip/);
});
test('4-17 取件中断、晚到字节、播放错误、结束和重复停止，不残留播放器或临时链接', async () => {
  let allowed = false,
    job;
  const events = [];
  let plays = 0,
    pauses = 0,
    made = 0,
    revoked = 0,
    requests = 0,
    element;
  const player = clipPlayer({
    allowed: () => allowed,
    load: (signal) => {
      job = { ...Promise.withResolvers(), signal };
      requests++;
      return job.promise;
    },
    update: (state) => events.push(state),
    create: () =>
      (element = {
        play: async () => {
          plays++;
        },
        pause: () => pauses++,
        removeAttribute() {},
        load() {},
      }),
    urls: {
      createObjectURL(blob) {
        assert.equal(blob.type, 'audio/wav');
        made++;
        return 'blob:memory';
      },
      revokeObjectURL() {
        revoked++;
      },
    },
  });
  await player.toggle();
  assert.equal(requests, 0);
  allowed = true;
  const request = player.toggle();
  player.stop();
  assert.ok(job.signal.aborted);
  const late = Uint8Array.from(signalWave());
  job.resolve(late.buffer);
  await request;
  assert.ok(late.every((x) => !x));
  assert.equal(plays + made + revoked + pauses, 0);
  const noConsent = player.toggle();
  allowed = false;
  job.resolve(Uint8Array.from(signalWave()).buffer);
  await noConsent;
  assert.equal(plays + made, 0);
  allowed = true;
  const broken = player.toggle();
  job.resolve(new ArrayBuffer(48));
  await broken;
  assert.equal(events.at(-1), 'error');
  for (const cause of ['onended', 'onerror', 'exit']) {
    const play = player.toggle();
    job.resolve(Uint8Array.from(signalWave()).buffer);
    await play;
    assert.ok(element.preload === 'none' && events.at(-1) === 'playing');
    if (cause === 'exit') player.stop();
    else element[cause]();
    player.stop();
    assert.ok(!element.onended && !element.onerror);
  }
  assert.deepEqual([plays, pauses, made, revoked], [3, 3, 3, 3]);
});

test('4-05 / 4-18 虚拟收件页仅联网，权限、文件、源与发件包相互隔离', async (t) => {
  const root = await findInk(process.env.INK_WEB_DIST);
  if (!root) {
    t.skip('需要公开 INK_WEB_DIST');
    return;
  }
  const { sender, peer } = await pair(t, { inkRoot: root });
  const [send, inbox] = await Promise.all([sender('/lens-bundle'), peer('/inbox-bundle')]);
  await sender('/inbox-bundle', undefined, 403);
  await peer('/lens-bundle', undefined, 403);
  await peer('/ink-source', undefined, 403);
  await peer('/lens/lens.js', undefined, 403);
  assert.deepEqual(JSON.parse(send['app.json']).pages, ['pages/meet/index']);
  assert.ok(!Object.keys(send).some((k) => k.startsWith('pages/inbox/')));
  assert.ok(!send['configuration.js'].includes('peer'));
  const config = JSON.parse(
    inbox['configuration.js'].replace(/^export default /, '').replace(/;$/, ''),
  );
  const manifest = JSON.parse(inbox['app.json']);
  assert.deepEqual(manifest.pages, ['pages/inbox/index']);
  assert.deepEqual(manifest.permissions, ['INTERNET']);
  assert.deepEqual(Object.keys(config).sort(), ['authorization', 'role', 'synthetic', 'url']);
  assert.equal(config.role, 'peer');
  assert.equal(config.authorization, 'simulator');
  assert.equal(config.synthetic, true);
  assert.ok(inbox['pages/inbox/index.ink']);
  assert.ok(
    Object.keys(inbox).every(
      (k) =>
        ['app.json', 'package.json', 'app.js', 'configuration.js'].includes(k) ||
        /^pages\/meet\/(?:model|pixel|painter|courier)\.js$/.test(k) ||
        /^pages\/inbox\/[a-z0-9_-]+\.(?:ink|js|json)$/.test(k),
    ),
  );
});

test('4-21 轮询抢先、失败与旧同意回执都不能触发原文、动作或取件', async (t) => {
  const unread = {
    status: 'unread',
    id: 'fixture',
    kind: 'text',
    revision: 1,
    from: '小鲸A012',
    mode: 'local',
    expiresAt: Date.now() + 24000,
    preview: { rating: 'friendly' },
    messages: [],
  };
  const first = {
    from: 'sender',
    clientId: 'example',
    text: plain,
    gesture: 'stroke',
    hasVoice: true,
  };
  const original = {
    ...unread,
    preview: undefined,
    status: 'accepted',
    revision: 2,
    messages: [first],
  };
  for (const variant of ['ok', 'fail', 'invalid', 'retire', 'decline']) {
    const receipt = Promise.withResolvers(),
      preview = Promise.withResolvers(),
      early = Promise.withResolvers();
    const emitted = [],
      sent = [];
    let current = unread;
    const client = receiver({
      mode: 'local',
      interval: 5,
      api: async (path, command) => {
        assert.equal(path, encounter);
        if (command) {
          sent.push(command.action);
          if (['decline', 'accept'].includes(command.action)) return receipt.promise;
          return { status: 'ended' };
        }
        if (current === original) early.resolve();
        return current;
      },
      change: (value) => {
        emitted.push(value.status);
        if (value.status === 'unread') preview.resolve();
      },
    });
    t.after(() => client.close({ notify: false }));
    client.start();
    await preview.promise;
    if (variant === 'decline') {
      const pending = client.end('decline');
      assert.deepEqual(sent, ['decline']);
      assert.equal(emitted.at(-1), 'closing');
      assert.equal(await client.accept(), false);
      client.close({ notify: false });
      receipt.resolve({ ...unread, preview: undefined, revision: 2, status: 'declined' });
      await pending;
      assert.equal(emitted.at(-1), 'closed');
      continue;
    }
    const answered = client.accept();
    assert.equal(await client.accept(), false);
    current = original;
    await early.promise;
    await flushed();
    assert.deepEqual(emitted, ['unread']);
    assert.equal(client.allowed('text'), false);
    if (variant === 'retire') client.close();
    if (variant === 'fail') receipt.reject(Error('offline'));
    else
      receipt.resolve(
        variant === 'invalid'
          ? { ...original, messages: [{ ...first, gesture: 'other' }] }
          : original,
      );
    assert.equal(await answered, variant === 'ok');
    assert.equal(client.allowed('text'), variant === 'ok');
    assert.equal(emitted.filter((s) => s === 'accepted').length, variant === 'ok' ? 1 : 0);
    assert.equal(sent.filter((x) => x === 'accept').length, 1);
    assert.ok(!sent.includes('send'));
    client.close({ notify: false });
    assert.equal(client.allowed('text'), false);
  }
});

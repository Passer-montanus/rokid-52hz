import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createLensApi } from '../agent/pages/meet/api.js';
import { createInvitation } from '../agent/pages/meet/encounter.js';
import { impactIntensity, readMatch, readProfile } from '../agent/pages/meet/model.js';
import { makeService } from '../server/service.mjs';
import { createAgoraTransport } from '../server/encounter-agora.mjs';
import { createPersonalProfile } from '../server/whale-personal.mjs';
import { history, position } from './jingyu-service-personal-fixture.mjs';
import { startAgoraPeer } from '../mac/host.mjs';
import { snapshot } from '../mac/web/conversation.mjs';
import { createSimulation } from '../mac/simulation.mjs';
import { syntheticShot } from '../mac/web/scenes.mjs';

const random = () => randomBytes(16).toString('hex');

// Advance one actual lens heartbeat at a time, without a wall-clock race with
// the silence deadline. The service and the sender see the same clock.
function lensClock() {
  let at = Date.now();
  const tasks = new Set();
  return {
    now: () => at,
    setTimeout(fn, delay) {
      const task = { fn, at: at + delay };
      tasks.add(task);
      return task;
    },
    clearTimeout: (task) => tasks.delete(task),
    async next() {
      const [task] = [...tasks].sort((a, b) => a.at - b.at);
      assert.ok(task, 'lens stopped polling');
      tasks.delete(task);
      at = task.at;
      await task.fn();
    },
  };
}

test('3-03 / 3-04 / 3-07 / 3-08 / 3-10 / 3-15 镜片 HTTP 与 Mac 接收代理共用隔离服务，模拟 RTM 回调，真实本地签名', (t) =>
  interop(t, true));
test('3-01 模拟档继续通过原拍照入口联调双端 HTTP，接收者不能读发起人档案', (t) =>
  interop(t, false));

async function interop(t, real) {
  const clock = lensClock();
  const token = random(),
    peerToken = random();
  const env = {
    AGORA_APP_ID: random(),
    AGORA_APP_CERTIFICATE: random(),
    AGORA_WHIP_BASE_URL: 'https://whip.invalid/',
  };
  const frames = [];
  let closed = 0;
  const transport = createAgoraTransport({
    env,
    now: clock.now,
    openPair: async ({ receive }) => ({
      async publish(role, wire) {
        frames.push(JSON.parse(wire));
        receive(role === 'sender' ? 'peer' : 'sender', wire);
      },
      async close() {
        closed++;
      },
    }),
  });
  function person() {
    const profile = createPersonalProfile({ now: clock.now });
    profile.ingest({
      ...history,
      days: history.days.map((row, i) => ({ ...row, at: clock.now() - (i + 1) * 86_400_000 })),
    });
    return profile;
  }
  const app = makeService({
    ...(real
      ? { whale: person(), peerWhale: person() }
      : createSimulation({ seed: 'offline-interoperability', now: clock.now })),
    now: clock.now,
    settings: { token },
    peerToken,
    transport,
    voiceAdapters: { textModel: async () => ({ safe: true, rating: 'caution' }) },
  });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  const lens = createLensApi({
    url: origin,
    authorization: 'Bearer ' + token,
    role: 'sender',
    synthetic: !real,
  });
  // The real Mac receiver requires its own personal profile. The legacy
  // simulator keeps its sender-only profile and uses the direct peer bearer.
  let receiver;
  t.after(async () => {
    try {
      await receiver?.close();
    } finally {
      await app.close();
    }
  });
  if (real) receiver = await startAgoraPeer({ origin, peerToken });
  const peerHeaders = real ? { 'x-jingyu-view': '1' } : { authorization: 'Bearer ' + peerToken };
  const peer = async (command, path = '/api/encounter', status = 200) => {
    const result = await fetch((receiver?.peer ?? origin) + path, {
      method: command ? 'POST' : 'GET',
      headers: { ...peerHeaders, 'Content-Type': 'application/json' },
      body: command ? JSON.stringify(command) : undefined,
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(result.status, status);
    const data = await result.json();
    // Inspect the raw proxy response before the receiver filters its snapshot.
    if (real && path === '/api/whale' && result.ok) {
      assert.deepEqual(data, {
        source: 'personal',
        ready: true,
        portrait: { days: 7 },
        settings: { gender: null, preference: 'any', threshold: 60 },
      });
      return data;
    }
    assert.doesNotMatch(
      JSON.stringify(data),
      /"(impactStyle|chargeLevel|ripple|wave|surge|threshold|appliedThreshold|score|shy|excited|intensity|delta|settings)"/i,
    );
    for (const secret of [env.AGORA_APP_CERTIFICATE, token, peerToken])
      assert.ok(!JSON.stringify(data).includes(secret));
    if (data.status === 'unread') {
      assert.deepEqual(data.preview, { rating: 'caution' });
      assert.doesNotMatch(
        JSON.stringify(data),
        /gesture|hasVoice|summary|draftId|clientId|安静|stroke/,
      );
    }
    return path === '/api/encounter' && result.ok ? snapshot(data, 'agora') : data;
  };
  assert.deepEqual(await peer(undefined, '/api/encounter/receiving'), { enabled: false });
  assert.deepEqual(await peer({ enabled: true }, '/api/encounter/receiving'), { enabled: true });
  const initial = await lens.profile();
  assert.equal(initial.settings.onboarded, false);
  assert.equal(initial.portrait.band.days, 7);
  const saved = await lens.save({
    userId: '合成参与者',
    preference: 'any',
    impactStyle: 'excited',
    chargeLevel: 'surge',
  });
  assert.equal(saved.settings.impactStyle, 'excited');
  assert.equal(saved.settings.chargeLevel, 'surge');
  assert.deepEqual(saved.portrait.band, initial.portrait.band);
  if (real) {
    await peer({ preference: 'any', threshold: 60 }, '/api/whale');
    await peer(undefined, '/api/whale');
    await lens.position({ position: position(clock.now()) });
    await peer({ position: position(clock.now()) }, '/api/nearby/position');
  } else await peer(undefined, '/api/whale', 403);
  await peer({ userId: '越权' }, '/api/whale', real ? 400 : 403);
  await peer({ impactStyle: 'shy' }, '/api/whale', real ? 400 : 403);
  await peer({ chargeLevel: 'wave' }, '/api/whale', real ? 400 : 403);
  await peer(undefined, '/api/whale/status', 403);
  const scan = () => (real ? lens.nearby() : lens.match(syntheticShot('group')));
  const match = await scan();
  if (real) {
    assert.equal(match.route, 'nearby');
    assert.equal(match.canContact, true);
    assert.equal(match.boxes, undefined);
  } else assert.equal(match.boxes.length, 1);
  assert.ok(match.score > 90);
  assert.equal(match.appliedThreshold, saved.settings.threshold);
  assert.equal(Object.hasOwn(match, 'impactStyle'), false);
  assert.equal(Object.hasOwn(match, 'chargeLevel'), false);
  const views = [],
    ended = [];
  const text = '你怎么这么安静？';
  const draft = await lens.compose({ action: 'prepare', matchId: match.matchId, text });
  const delivery = {
    rating: draft.rating,
    expectedText: text,
    draftId: draft.draftId,
    clientId: 'initial',
    gesture: 'stroke',
    hasVoice: false,
  };
  const invitation = createInvitation({
    api: lens,
    clock,
    matchId: match.matchId,
    kind: 'text',
    delivery,
    onFrame: (view) => views.push(view),
    onEnd: (reason) => ended.push(reason),
  });
  await invitation.start();
  const offer = await lens.encounter();
  const { id } = offer;
  assert.equal(offer.status, 'unread');
  assert.deepEqual(offer.preview, { rating: 'caution' });
  assert.equal(invitation.allowed('text'), false);
  assert.deepEqual(views.at(-1).preview, offer.preview);
  assert.doesNotMatch(
    JSON.stringify([frames, views]),
    /gesture|hasVoice|summary|draftId|clientId|安静|stroke/,
  );
  assert.deepEqual(await peer(), offer);
  assert.equal(offer.from, initial.settings.userId);
  const offered = frames.length;
  await lens.save({ impactStyle: 'shy', chargeLevel: 'ripple' });
  assert.deepEqual(await peer(), offer);
  assert.equal(frames.length, offered);
  const opened = await peer({ action: 'accept', id });
  assert.deepEqual(opened.messages, [
    { clientId: 'initial', from: 'sender', text, gesture: 'stroke' },
  ]);
  assert.deepEqual(
    frames.map(({ frame }) => frame.action),
    ['deliver', 'accept', 'send'],
  );
  await clock.next();
  assert.deepEqual(ended, []);
  assert.equal(invitation.allowed('text'), true);
  const lines = ['你好🐳', '我也喜欢👩‍🚀', '下一条中文'];
  for (const [i, text] of lines.entries()) {
    const clientId = 'mac-' + i;
    if (i === 2) {
      const count = frames.length;
      assert.deepEqual(
        await peer({ action: 'send', id, text: '坏\u200b草稿', clientId }, '/api/encounter', 400),
        { error: 'invalid_message' },
      );
      assert.equal(frames.length, count);
      await clock.next();
      assert.equal(invitation.allowed('text'), true);
    }
    const mac = await peer({ action: 'send', id, text, clientId });
    await clock.next();
    assert.deepEqual(ended, []);
    const expected = [opened.messages[0].text, ...lines.slice(0, i + 1)];
    assert.deepEqual(
      mac.messages.map((m) => m.text),
      expected,
    );
    assert.deepEqual(
      views.at(-1).messages.map((m) => m.text),
      expected,
    );
  }
  assert.equal(await invitation.send('收到👩‍🚀'), true);
  assert.deepEqual(
    (await peer()).messages.map((m) => m.text),
    [text, ...lines, '收到👩‍🚀'],
  );
  await peer({ action: 'end', id });
  await clock.next();
  assert.deepEqual(ended, ['ended']);
  assert.deepEqual((await lens.encounter()).messages, []);
  const found = await scan();
  const voice = await lens.encounter({ action: 'invite', matchId: found.matchId, kind: 'voice' });
  await peer({ id: voice.id }, '/api/encounter/media', 403);
  await peer({ action: 'accept', id: voice.id });
  const a = await lens.media(voice.id),
    b = await peer({ id: voice.id }, '/api/encounter/media');
  assert.equal(a.connection.channel, b.channel);
  assert.notEqual(a.connection.uid, b.uid);
  assert.equal(a.appId, undefined);
  assert.equal(b.connection, undefined);
  assert.notEqual(a.connection.token, b.token);
  const active = await peer();
  const sent = frames.length;
  await lens.save({ threshold: 99, impactStyle: 'excited', chargeLevel: 'wave' });
  assert.deepEqual(await peer(), active);
  assert.equal(frames.length, sent);
  assert.equal((await lens.media(voice.id)).connection.channel, b.channel);
  await lens.encounter({ action: 'end', id: voice.id });
  await peer({ id: voice.id }, '/api/encounter/media', 403);
  assert.equal(closed, 2);
  assert.doesNotMatch(
    JSON.stringify(frames),
    /matchId|mask|score|boxes|band|frequency|heartRate|token|credential|channel|impactStyle|chargeLevel|ripple|wave|surge|threshold|shy|excited|intensity|delta|settings/i,
  );
}

async function localPair(t) {
  const token = random(),
    peerToken = random();
  const now = () => Date.UTC(2026, 11, 12, 12);
  const logs = [];
  const app = makeService({
    ...createSimulation({ seed: 'synthetic-impact', now }),
    now,
    settings: { token },
    peerToken,
    log: (...args) => logs.push(args),
  });
  t.after(() => app.close());
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const url = 'http://127.0.0.1:' + app.server.address().port;
  const lens = createLensApi({ url, authorization: 'Bearer ' + token });
  async function read(path, bearer) {
    const res = await fetch(url + path, {
      headers: { Authorization: 'Bearer ' + bearer },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(res.status, 200);
    return res.json();
  }
  return {
    lens,
    now,
    logs,
    peer: () => read('/api/encounter', peerToken),
    status: () => read('/api/whale/status', token),
  };
}

test('3-08 两种动效共用本拍分差，96 对 95 与 81 对 80 等强，96 对 85 更强', async (t) => {
  const { lens, now } = await localPair(t);
  await lens.save({ preference: 'any' });
  for (const impactStyle of ['shy', 'excited']) {
    await lens.save({ impactStyle });
    const strengths = [];
    for (const [scene, score, threshold] of [
      ['group', 96, 95],
      ['group', 96, 85],
      ['margin', 81, 80],
    ]) {
      const saved = await lens.save({ threshold });
      const { settings } = readProfile(saved, now());
      assert.equal(settings.impactStyle, impactStyle);
      const hit = await lens.match(syntheticShot(scene));
      assert.equal(hit.score, score);
      assert.equal(hit.appliedThreshold, threshold);
      assert.equal(hit.boxes.length, 1);
      assert.equal(Object.hasOwn(hit, 'impactStyle'), false);
      // A later setting must not replace the authoritative threshold on the wire.
      const result = readMatch(hit, now(), { ...settings, threshold: 99 });
      assert.equal(result.appliedThreshold, threshold);
      assert.equal(result.impactStyle, impactStyle);
      strengths.push(impactIntensity(result.score, result.appliedThreshold));
    }
    assert.equal(strengths[0], strengths[2]);
    assert.ok(strengths[0] > 0 && strengths[0] < strengths[1]);
    await lens.save({ threshold: 81 });
    assert.deepEqual(await lens.match(syntheticShot('margin')), { state: 'empty' });
  }
});

test('3-08 六组人群单帧 × 两种动效 × 100 档阈值，逐拍判定且不触发邀请或泄露设置', async (t) => {
  const { lens, now, peer, status, logs } = await localPair(t);
  const initial = await peer();
  assert.equal(initial.status, 'idle');
  const ids = new Set(),
    levels = new Map();
  const privateFields = /impactStyle|threshold|shy|excited|score|delta|intensity|settings/i;
  // Each sample is an independent still. The candidate remaining after
  // occlusion, departure or a head turn can be a different person.
  const scenes = { near: 96, crossing: 96, swapped: 96, covered: 81, departed: 81, turned: 81 };
  let empty = 0;
  for (const impactStyle of ['shy', 'excited']) {
    for (let threshold = 0; threshold <= 99; threshold++) {
      const { settings } = await lens.save({ preference: 'any', impactStyle, threshold });
      assert.equal(settings.impactStyle, impactStyle);
      assert.equal(settings.threshold, threshold);
      for (const [scene, score] of Object.entries(scenes)) {
        const hit = await lens.match(syntheticShot(scene));
        if (score <= threshold) {
          assert.deepEqual(hit, { state: 'empty' }, scene);
          empty++;
          continue;
        }
        assert.equal(hit.score, score, scene);
        assert.equal(hit.appliedThreshold, threshold, scene);
        assert.equal(hit.boxes.length, 1);
        assert.equal(Object.hasOwn(hit, 'impactStyle'), false);
        ids.add(hit.matchId);
        const parsed = readMatch(hit, now(), settings);
        const strength = impactIntensity(parsed.score, parsed.appliedThreshold);
        const delta = score - threshold;
        if (levels.has(delta)) assert.equal(levels.get(delta), strength);
        levels.set(delta, strength);
      }
      assert.deepEqual(await peer(), initial);
      assert.doesNotMatch(JSON.stringify(await status()), privateFields);
    }
  }
  assert.equal(empty, 138);
  assert.equal(ids.size, 1062);
  for (let delta = 2; delta <= 96; delta++) assert.ok(levels.get(delta) > levels.get(delta - 1));
  assert.doesNotMatch(JSON.stringify(logs), privateFields);
});

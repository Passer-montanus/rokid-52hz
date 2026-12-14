import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import childProcess, { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { request as httpRequest } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createLensApi } from '../agent/pages/meet/api.js';
import { readMatch, readTracking } from '../agent/pages/meet/model.js';
import { createSimulation } from '../mac/simulation.mjs';
import { syntheticShot, syntheticSource } from '../mac/web/scenes.mjs';
import { createEncounter } from '../server/encounter-state.mjs';
import { makeService } from '../server/service.mjs';
import { createDetector } from '../server/vision.mjs';
import { createStylist } from '../server/style.mjs';

const jpeg = Buffer.from(syntheticShot('group'));
const api = '/api/encounter';
const status = '/api/whale/status';
const stop = '/api/track/end';
const follow = { 'X-Jingyu-Follow': '1' };
const headers = (matchId, seq) => ({ 'X-Jingyu-Match': matchId, 'X-Jingyu-Seq': String(seq) });
const token = () => randomBytes(24).toString('hex');
const zero = (b) => b.equals(Buffer.alloc(b.length));
const rows = (...runs) => Array.from({ length: 108 }, () => runs.slice());
const account = { userId: '测试鲸遇', preference: 'any', threshold: 95, impactStyle: 'excited' };

async function fixture(t, transport, snapshotOnMatch) {
  let at = Date.UTC(2026, 11, 12, 12);
  const now = () => at;
  const simulation = createSimulation({ now, seed: 'follow-offline' });
  const { whale } = simulation;
  whale.update(account);
  const tokens = { sender: token(), peer: token(), unknown: token() };
  const logs = [],
    analyses = [],
    styles = [],
    cancelled = [];
  const group = await simulation.detector.analyze(jpeg);
  // Only the rectangles and segmentation available from native Vision mode 2.
  const move = (dx = 0) => ({
    w: group.w,
    h: group.h,
    boxes: [[group.boxes[1][0] + dx / 192, ...group.boxes[1].slice(1)]],
    mask: group.mask.map((row) =>
      row.flatMap((x, i) => (i % 2 === 0 && x > 65 && x < 124 ? [x + dx, row[i + 1] + dx] : [])),
    ),
  });
  const model = {
    first: (data) => simulation.detector.analyze(data),
    next: () => move(),
    style: (data, crops) => simulation.stylist.analyze(data, crops),
  };
  const app = makeService({
    ...simulation,
    settings: { token: tokens.sender },
    peerToken: tokens.peer,
    transport,
    snapshotOnMatch,
    now,
    log: (...args) => logs.push(args),
    detector: {
      analyze(data, mode) {
        analyses.push({ data, mode });
        return mode === 2 ? model.next(data) : model.first(data);
      },
      cancel: (data) => cancelled.push(data),
      close: simulation.detector.close,
    },
    stylist: {
      analyze(data, crops) {
        styles.push(data);
        return model.style(data, crops);
      },
      close() {},
    },
  });
  let closing;
  const close = () => (closing ??= app.close());
  t.after(close);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const url = 'http://127.0.0.1:' + app.server.address().port;
  const authorization = 'Bearer ' + tokens.sender;
  const lens = createLensApi({ url, authorization });
  async function request(path, body, code = 200, extra = {}, role = 'sender', signal) {
    const binary = Buffer.isBuffer(body);
    const res = await fetch(url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: 'Bearer ' + tokens[role],
        'Content-Type': binary ? 'image/jpeg' : 'application/json',
        ...extra,
      },
      body: binary ? body : JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(6000),
    });
    const answer = await res.json();
    assert.equal(res.status, code, path + ' gave ' + res.status + ' ' + (answer?.error ?? ''));
    assert.equal(res.headers.get('cache-control'), 'no-store');
    if (code >= 400) assert.deepEqual(Object.keys(answer), ['error']);
    return answer;
  }
  await request(api + '/receiving', { enabled: true }, 200, {}, 'peer');
  const match = () => lens.match(jpeg, undefined, true);
  const track = (id, seq, code, data = jpeg, extra = {}) =>
    request('/api/track', data, code, { ...headers(id, seq), ...extra });
  const end = (matchId, keep, code) => request(stop, { matchId, keep }, code);
  const invite = (matchId, kind = 'text', code) =>
    request(api, { action: 'invite', matchId, kind }, code);
  const peer = (command, code) => request(api, command, code, {}, 'peer');
  return {
    request,
    match,
    track,
    end,
    invite,
    peer,
    lens,
    model,
    now,
    move,
    simulation,
    tick: (ms) => (at += ms),
    logs,
    analyses,
    styles,
    cancelled,
    tokens,
    url,
    server: app.server,
    authorization,
    close,
  };
}

test('R2.3 即使显式开启命中定格，模拟档仍按原跟随协议和空闲期限处理', async (t) => {
  const f = await fixture(t, undefined, true);
  const first = await f.request('/api/match', jpeg, 200, follow);
  assert.equal(first.follow, true);
  assert.equal((await f.track(first.matchId, 1, 200)).state, 'tracking');
  f.tick(2_000);
  await f.end(first.matchId, true, 410);
});

test('3-09 镜片真实 HTTP 协议逐帧移动，换阈值不重评、不漂移、不续期、不发邀', async (t) => {
  const f = await fixture(t);
  const initial = await f.peer();
  const start = performance.now();
  const first = await f.match();
  const elapsed = performance.now() - start;
  assert.equal(first.follow, true);
  assert.equal(first.score, 96);
  assert.equal(first.appliedThreshold, 95);
  assert.equal(first.expiresAt, f.now() + 90000);
  let hit = readMatch(first, f.now(), account);
  await f.lens.save({ threshold: 99, impactStyle: 'shy' });
  const durations = [];
  let drift = 0;
  for (let seq = 1; seq <= 80; seq++) {
    f.tick(200);
    const dx = seq <= 40 ? seq : 80 - seq;
    f.model.next = () => f.move(dx);
    const t0 = performance.now();
    const frame = await f.lens.track(jpeg, first.matchId, seq);
    durations.push(performance.now() - t0);
    assert.deepEqual(Object.keys(frame).sort(), [
      'boxes',
      'h',
      'lock',
      'mask',
      'matchId',
      'seq',
      'state',
      'w',
    ]);
    assert.equal(frame.state, 'tracking');
    assert.equal(frame.lock, 0);
    assert.equal(frame.boxes.length, 1);
    assert.equal(frame.boxes[0].length, 4);
    const error = Math.abs((frame.boxes[0][0] - f.move(dx).boxes[0][0]) * 192);
    drift = Math.max(drift, error);
    hit = readTracking(frame, hit, seq);
    assert.equal(hit.expiresAt, first.expiresAt);
    assert.equal(hit.appliedThreshold, 95);
    assert.equal(hit.score, 96);
    assert.equal(hit.impactStyle, 'excited');
  }
  assert.equal(drift, 0);
  assert.deepEqual(
    f.analyses.map(({ mode }) => mode),
    [undefined, ...Array(80).fill(2)],
  );
  assert.equal(f.styles.length, 1);
  assert.ok(f.analyses.every(({ data }) => zero(data)) && f.styles.every(zero));
  assert.deepEqual(await f.peer(), initial);
  const diag = await f.request(status);
  assert.equal(diag.fields.match.validUntil, first.expiresAt);
  const text = JSON.stringify([diag, f.logs, initial]);
  for (const value of [first.matchId, ...Object.values(f.tokens), account.userId])
    assert.ok(!text.includes(value));
  assert.doesNotMatch(
    text,
    /boxes|mask|lock|matchId|credential|track|follow|settings|impactStyle|threshold|score|seq|JINGYU-/i,
  );
  durations.sort((a, b) => a - b);
  t.diagnostic(
    '合成首帧 ' +
      elapsed.toFixed(2) +
      ' ms，80 次环回更新中位 ' +
      durations[39].toFixed(2) +
      ' ms，P95 ' +
      durations[75].toFixed(2) +
      ' ms，最大 ' +
      durations[79].toFixed(2) +
      ' ms。横移 40 列再返回，框相对输入最大偏差 ' +
      drift +
      ' 列',
  );
  assert.deepEqual(await f.lens.stopFollow(first.matchId, true), { ok: true });
  const pending = await f.invite(first.matchId);
  assert.equal(pending.status, 'pending');
  assert.doesNotMatch(
    JSON.stringify(await f.peer()),
    /boxes|mask|score|threshold|matchId|follow|seq|impactStyle/i,
  );
});

test('3-09 只接受发起端及严格的帧头、序号、停止命令，拒绝不会消耗下一帧', async (t) => {
  const f = await fixture(t);
  const { matchId } = await f.match();
  for (const role of ['peer', 'unknown']) {
    await f.request('/api/track', jpeg, 401, headers(matchId, 1), role);
    await f.request(stop, { matchId, keep: false }, 401, {}, role);
    await f.request('/api/match', jpeg, 401, follow, role);
  }
  const origin = 'http://localhost:5176';
  for (const [path, names] of [
    ['/api/match', Object.keys(follow)],
    ['/api/track', Object.keys(headers(matchId, 1))],
  ]) {
    const res = await fetch(f.url + path, { method: 'OPTIONS', headers: { origin } });
    assert.equal(res.status, 204);
    for (const name of names)
      assert.ok(res.headers.get('access-control-allow-headers').includes(name));
  }
  await f.request('/api/track', undefined, 405);
  await f.request(stop, undefined, 405);
  await f.request('/api/match', jpeg, 400, { 'X-Jingyu-Follow': '1, 1' });
  await f.track(matchId, 1, 403, jpeg, { origin: 'https://untrusted.invalid' });
  await f.request('/api/track', jpeg, 400);
  for (const id of ['', 'id', matchId + ', ' + matchId]) await f.track(id, 1, 400);
  for (const seq of ['', '0', '01', '-1', '1.0', '+1', '1, 1', '1e0', '9007199254740992'])
    await f.track(matchId, seq, 400);
  await f.track(randomUUID(), 1, 410);
  await f.track(matchId, 2, 409);
  for (const decision of [
    {},
    null,
    { matchId },
    { matchId, keep: 1 },
    { matchId, keep: 'true' },
    { matchId, keep: false, id: 'extra' },
    { matchId: [matchId], keep: true },
  ])
    await f.request(stop, decision, 400);
  await f.end(randomUUID(), false, 410);
  assert.equal(f.analyses.length, 1);
  for (let seq = 1; seq <= 5; seq++) assert.equal((await f.track(matchId, seq)).seq, seq);
  await f.track(matchId, 5, 409);
  await f.track(matchId, 7, 409);
  await f.track(matchId, 6, 429);
  f.tick(199);
  await f.track(matchId, 6, 429);
  f.tick(1);
  assert.equal((await f.track(matchId, 6)).state, 'tracking');
  assert.equal(f.analyses.length, 7);
  await f.end(matchId, false);
  await f.track(matchId, 7, 410);
  await f.end(matchId, true, 410);
  await f.invite(matchId, 'text', 410);
  assert.equal((await f.peer()).status, 'idle');
});

test('3-09 首帧无法分离或只剩旁人，单拍和跟随均不给分、后备人选或邀请许可', async (t) => {
  const f = await fixture(t);
  const crossing = await f.simulation.detector.analyze(syntheticShot('crossing'));
  const clean = f.model.first;
  const ambiguous = { state: 'empty', reason: 'ambiguous' };
  for (const scene of [
    { ...crossing, mask: rows(64, 128), instances: undefined },
    { ...crossing, mask: rows(96, 128), instances: rows(96, 128, 2) },
  ]) {
    for (const enabled of [true, false]) {
      f.model.first = clean;
      const old = await f.match();
      await f.end(old.matchId, true);
      const pending = await f.invite(old.matchId);
      f.model.first = () => scene;
      assert.deepEqual(await f.lens.match(jpeg, undefined, enabled), ambiguous);
      const received = await f.peer();
      assert.equal(received.status, 'ended');
      await f.peer({ action: 'accept', id: pending.id }, 410);
      await f.invite(old.matchId, 'voice', 410);
      await f.end(old.matchId, true, 410);
      await f.track(old.matchId, 1, 410);
      await f.request('/voice/sessions', {}, 403);
      const diag = await f.request(status);
      assert.equal(diag.fields.match.value, 'empty');
      assert.doesNotMatch(
        JSON.stringify([diag, received, f.logs]),
        /ambiguous|reason.*crowd|mask|boxes|matchId|threshold|score/i,
      );
      assert.deepEqual(f.logs.at(-1), ['scan.empty', { elapsedMs: 0 }]);
    }
  }
  assert.ok(f.analyses.every(({ mode, data }) => mode === undefined && zero(data)));
  f.model.first = clean;
  assert.deepEqual(await f.lens.match(syntheticShot('empty'), undefined, true), { state: 'empty' });
  assert.equal((await f.match()).follow, true);
});

test('3-09 finishScan 只允许 ambiguous 这一个空结果原因，故障细节与旧许可都不出服务', async (t) => {
  const enc = createEncounter({ bound: true });
  t.after(() => enc.close());
  for (const reason of ['ambiguous', 'private', undefined]) {
    const key = enc.beginScan();
    const result = enc.finishScan(
      key,
      {
        state: 'empty',
        reason,
        boxes: [[1]],
        score: 99,
        follow: true,
        matchId: key,
        token: token(),
      },
      true,
    );
    assert.deepEqual(
      result,
      reason === 'ambiguous' ? { state: 'empty', reason } : { state: 'empty' },
    );
    assert.equal(enc.scope('assistant'), undefined);
    assert.throws(() => enc.beginTrack(key, '1'), { code: 'match_expired' });
    assert.throws(() => enc.endFollow({ matchId: key, keep: true }), { code: 'match_expired' });
    await assert.rejects(
      enc.command('sender', { action: 'invite', matchId: key, kind: 'text' }, () => account.userId),
      { code: 'match_expired' },
    );
    assert.doesNotMatch(JSON.stringify(enc.status()), /private|ambiguous|matchId|score|box|token/i);
  }
});

test('3-09 交叉、离开、跳位、遮挡、低置信、方向变化立即失跟，不会换成邻人', async (t) => {
  const f = await fixture(t);
  const next = f.move(1);
  const [x, y, w, h] = next.boxes[0];
  for (const altered of [
    { boxes: [...next.boxes, [x + 0.03, y, w, h, 0.98]] },
    { boxes: [] },
    f.move(60),
    { mask: rows() },
    { boxes: [[x, y, w, h, 0.25]] },
    { w: next.h, h: next.w },
    { mask: rows(100, 75) },
  ]) {
    const first = await f.match();
    const { matchId } = first;
    f.model.next = () => next;
    const frame = await f.track(matchId, 1);
    assert.equal(frame.state, 'tracking');
    f.model.next = () => ({ ...next, ...altered });
    const lost = await f.track(matchId, 2);
    assert.deepEqual(lost, { state: 'lost', matchId, seq: 2 });
    assert.equal(readTracking(lost, readMatch(first, f.now(), account), 2), null);
    await f.track(matchId, 3, 410);
    await f.end(matchId, true, 410);
    await f.invite(matchId, 'text', 410);
    await f.request('/voice/sessions', {}, 403);
    assert.equal((await f.peer()).status, 'idle');
    assert.equal((await f.request(status)).fields.match.value, 'empty');
  }
  assert.equal(f.styles.length, 7);
  assert.ok(f.analyses.every(({ data }) => zero(data)));
});

test('3-09 未请求跟随的单拍继续可用，停止命令不能越权撤销单拍', async (t) => {
  const f = await fixture(t);
  const still = await f.lens.match(jpeg);
  assert.equal(still.state, 'found');
  assert.ok(!Object.hasOwn(still, 'follow'));
  await f.track(still.matchId, 1, 410);
  await f.end(still.matchId, false, 410);
  assert.equal((await f.invite(still.matchId)).status, 'pending');
  const { matchId } = await f.match();
  assert.equal((await f.peer()).status, 'ended');
  await f.track(still.matchId, 1, 410);
  await f.end(still.matchId, true, 410);
  await f.invite(still.matchId, 'text', 410);
  assert.equal((await f.track(matchId, 1)).state, 'tracking');
  assert.deepEqual(await f.lens.match(syntheticShot('empty'), undefined, true), { state: 'empty' });
  await f.track(matchId, 2, 410);
  await f.end(matchId, true, 410);
  await f.invite(matchId, 'voice', 410);
});

test('3-09 后续帧沿用大小和格式限制，错误后清缓冲、撤销许可并可重拍', async (t) => {
  const f = await fixture(t);
  for (const [data, type, code] of [
    [jpeg, 'text/html', 415],
    [Buffer.alloc(0), 'image/jpeg', 422],
    [Buffer.alloc(12), 'application/octet-stream', 422],
    [jpeg, 'image/webp', 422],
    [Buffer.alloc(8 * 1024 * 1024 + 1), 'image/png', 413],
  ]) {
    const { matchId } = await f.match();
    const count = f.analyses.length;
    await f.track(matchId, 1, code, data, { 'Content-Type': type });
    assert.equal(f.analyses.length, count);
    await f.end(matchId, true, 410);
    await f.invite(matchId, 'text', 410);
  }
  const { matchId } = await f.match();
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  const webp = Buffer.from('RIFF0000WEBP');
  for (const [seq, data, type] of [
    [1, png, 'image/png'],
    [2, webp, 'image/webp'],
    [3, jpeg, 'application/octet-stream'],
  ]) {
    const result = await f.track(matchId, seq, 200, data, { 'Content-Type': type });
    assert.equal(result.state, 'tracking');
  }
  f.model.next = () => {
    throw Error('private-model-details');
  };
  assert.deepEqual(await f.track(matchId, 4, 500), { error: 'unavailable' });
  await f.end(matchId, true, 410);
  await f.invite(matchId, 'voice', 410);
  assert.ok(f.analyses.every(({ data }) => zero(data)));
  assert.doesNotMatch(
    JSON.stringify([await f.request(status), f.logs]),
    /private-model-details|boxes|mask|credential|token/i,
  );
  assert.equal((await f.match()).state, 'found');
});

function holdModel(f, step = 'next') {
  const began = Promise.withResolvers(),
    result = Promise.withResolvers();
  const original = f.model[step];
  f.model[step] = (data) => {
    f.model[step] = original;
    began.resolve(data);
    return result.promise;
  };
  return { began: began.promise, finish: result.resolve };
}

test('3-09 串行拒绝并发更新和重拍，不能把正常在途帧误判成旧轮', { timeout: 6000 }, async (t) => {
  const f = await fixture(t);
  const { matchId } = await f.match();
  const gate = holdModel(f);
  const first = f.track(matchId, 1);
  const bytes = await gate.began;
  assert.deepEqual(bytes, jpeg);
  await f.track(matchId, 1, 429);
  await f.track(matchId, 2, 429);
  await f.request('/api/match', jpeg, 429, follow);
  await f.invite(matchId, 'text', 410);
  assert.equal(f.analyses.length, 2);
  assert.equal(f.styles.length, 1);
  gate.finish(f.move());
  assert.equal((await first).state, 'tracking');
  assert.ok(zero(bytes));
  assert.equal((await f.track(matchId, 2)).seq, 2);
  assert.deepEqual(await f.end(matchId, true), { ok: true });
  assert.equal((await f.invite(matchId)).status, 'pending');
});

test(
  '3-09 正常进菜单先停在途更新，迟到空结果不能撤销文字或同意后的语聊',
  { timeout: 6000 },
  async (t) => {
    const f = await fixture(t);
    for (const kind of ['text', 'voice']) {
      const { matchId } = await f.match();
      const gate = holdModel(f);
      const late = f.track(matchId, 1, 409);
      const bytes = await gate.began;
      assert.deepEqual(await f.end(matchId, true), { ok: true });
      assert.deepEqual(await late, { error: 'stale_frame' });
      assert.ok(zero(bytes));
      assert.equal(f.cancelled.at(-1), bytes);
      await f.track(matchId, 1, 410);
      const { id } = await f.invite(matchId, kind);
      await f.request(api + '/media', { id }, 403);
      await f.peer({ action: 'accept', id });
      await f.end(matchId, true);
      gate.finish({ ...f.move(), boxes: [] });
      await nextTurn();
      assert.equal((await f.peer()).status, 'accepted');
      if (kind === 'text') {
        const command = { action: 'send', id, clientId: 'emoji', text: '我也喜欢👩‍🚀' };
        await f.peer({ ...command, text: '\u200b' }, 400);
        await f.peer(command);
        assert.equal((await f.lens.encounter()).messages[0].text, command.text);
        await f.request(api + '/media', { id }, 403);
      } else {
        for (const role of ['sender', 'peer'])
          assert.deepEqual(await f.request(api + '/media', { id }, 200, {}, role), {
            mode: 'local',
          });
      }
      await f.peer({ action: 'end', id });
      await f.request(api + '/media', { id }, 403);
      assert.deepEqual((await f.peer()).messages, []);
    }
  },
);

test(
  '3-09 镜片先中止上传再确认进菜单，断线不恢复摄像，失去停止消息不能邀请',
  { timeout: 6000 },
  async (t) => {
    const f = await fixture(t);
    for (const keep of [true, false, undefined]) {
      const { matchId } = await f.match();
      const gate = holdModel(f);
      const control = new AbortController();
      const closed = once(f.server, 'request').then(([, res]) => once(res, 'close'));
      const aborted = assert.rejects(f.lens.track(jpeg, matchId, 1, control.signal), /cancelled/);
      const bytes = await gate.began;
      control.abort();
      await Promise.all([aborted, closed]);
      assert.ok(zero(bytes));
      await f.track(matchId, 1, 410);
      await f.invite(matchId, 'text', 410);
      if (keep !== undefined) await f.end(matchId, keep);
      else f.tick(2000);
      gate.finish(f.move(2));
      if (keep) {
        assert.equal((await f.invite(matchId)).status, 'pending');
      } else {
        await f.end(matchId, true, 410);
        await f.invite(matchId, 'voice', 410);
        assert.ok(['idle', 'ended'].includes((await f.peer()).status));
      }
    }
  },
);

test(
  '3-09 退后台或切轮抢占旧帧，旧停止、旧帧和旧邀请都不影响新轮',
  { timeout: 6000 },
  async (t) => {
    const f = await fixture(t);
    const old = await f.match();
    const gate = holdModel(f);
    const previous = f.track(old.matchId, 1, 409);
    const bytes = await gate.began;
    await f.end(old.matchId, false);
    assert.deepEqual(await previous, { error: 'stale_frame' });
    assert.ok(zero(bytes));
    const current = await f.match();
    const nextGate = holdModel(f);
    const pending = f.track(current.matchId, 1);
    const nextBytes = await nextGate.began;
    gate.finish({ ...f.move(), boxes: [] });
    await f.end(old.matchId, true, 410);
    await f.end(old.matchId, false, 410);
    await f.invite(old.matchId, 'text', 410);
    assert.deepEqual(nextBytes, jpeg);
    assert.equal(f.cancelled.length, 1);
    nextGate.finish(f.move(3));
    assert.equal((await pending).matchId, current.matchId);
    await f.track(old.matchId, 2, 410);
    assert.deepEqual(await f.end(current.matchId, true), { ok: true });
    const { id } = await f.invite(current.matchId, 'voice');
    await f.end(old.matchId, false, 410);
    assert.equal((await f.peer({ action: 'accept', id })).status, 'accepted');
    assert.deepEqual(await f.lens.media(id), { mode: 'local' });
  },
);

test(
  '3-09 迟到的 RTM 邀请回执不会使已经撤销或被新拍取代的许可复活',
  { timeout: 6000 },
  async (t) => {
    const observed = [];
    let hold;
    const f = await fixture(t, {
      mode: 'agora',
      connected: () => true,
      exchange({ frame, signal }) {
        observed.push(frame);
        if (!hold) return true;
        hold.began.resolve(signal);
        return hold.result.promise;
      },
    });
    for (const retake of [false, true]) {
      const { matchId } = await f.match();
      const prior = observed.length;
      await f.invite(matchId, 'voice', 410);
      assert.equal(observed.length, prior);
      await f.end(matchId, true);
      hold = { began: Promise.withResolvers(), result: Promise.withResolvers() };
      const issuing = f.invite(matchId, 'text', 409);
      const signal = await hold.began.promise;
      const late = observed.at(-1);
      assert.deepEqual(Object.keys(late).sort(), ['action', 'expiresAt', 'from', 'id', 'kind']);
      assert.ok(!JSON.stringify(late).includes(matchId));
      if (!retake) await f.end(matchId, false);
      const current = await f.match();
      assert.ok(signal.aborted);
      assert.deepEqual(await issuing, { error: 'stale_operation' });
      await f.end(current.matchId, true);
      hold.result.resolve(true);
      hold = undefined;
      const next = await f.invite(current.matchId, 'voice');
      await f.peer({ action: 'accept', id: late.id }, 409);
      await f.end(matchId, false, 410);
      const accepted = await f.peer({ action: 'accept', id: next.id });
      assert.equal(accepted.kind, 'voice');
      assert.equal(accepted.id, next.id);
      assert.equal(accepted.status, 'accepted');
      assert.doesNotMatch(
        JSON.stringify(observed),
        /follow|matchId|credential|track|appliedThreshold|score|mask|boxes|seq/i,
      );
    }
  },
);

test(
  '3-09 90 秒连续帧不续期，过期时在途请求和菜单均不可恢复旧资格',
  { timeout: 10000 },
  async (t) => {
    const f = await fixture(t);
    const { matchId, expiresAt } = await f.match();
    for (let seq = 1; seq <= 449; seq++) {
      f.tick(200);
      assert.equal((await f.track(matchId, seq)).seq, seq);
    }
    assert.equal(f.styles.length, 1);
    assert.equal((await f.request(status)).fields.match.validUntil, expiresAt);
    const gate = holdModel(f);
    const request = f.track(matchId, 450, 409);
    const bytes = await gate.began;
    f.tick(200);
    assert.equal(f.now(), expiresAt);
    await f.end(matchId, true, 410);
    assert.equal((await request).error, 'stale_frame');
    assert.ok(zero(bytes));
    gate.finish(f.move());
    await f.track(matchId, 450, 410);
    await f.invite(matchId, 'text', 410);
    assert.equal((await f.request(status)).fields.match.reason, 'stale');
    assert.equal((await f.peer()).status, 'idle');
    const fresh = await f.match();
    f.tick(2000);
    await f.track(fresh.matchId, 1, 410);
    await f.end(fresh.matchId, true, 410);
    await f.invite(fresh.matchId, 'voice', 410);
  },
);

async function partialUpload(f, t, matchId) {
  const partial = Promise.withResolvers();
  f.server.once('request', (req) => req.once('data', partial.resolve));
  const upload = httpRequest(f.url + '/api/track', {
    method: 'POST',
    headers: {
      Authorization: f.authorization,
      'Content-Type': 'image/jpeg',
      'Content-Length': jpeg.length,
      ...headers(matchId, 1),
    },
    signal: AbortSignal.timeout(5000),
  });
  t.after(() => upload.destroy());
  const response = once(upload, 'response').then(async ([res]) => {
    let body = '';
    res.setEncoding('utf8');
    for await (const part of res) body += part;
    return { status: res.statusCode, body: JSON.parse(body) };
  });
  upload.write(jpeg.subarray(0, 2));
  const chunk = await partial.promise;
  assert.deepEqual(chunk, jpeg.subarray(0, 2));
  return { chunk, response, complete: () => upload.end(jpeg.subarray(2)) };
}

test('3-09 读帧期间超过许可窗口，检测器不接收失效帧，旧停止消息不影响下一轮', async (t) => {
  const f = await fixture(t);
  const first = await f.match();
  const { chunk, response, complete } = await partialUpload(f, t, first.matchId);
  f.tick(90000);
  complete();
  assert.deepEqual(await response, { status: 409, body: { error: 'stale_frame' } });
  assert.ok(zero(chunk));
  assert.equal(f.analyses.length, 1);
  assert.equal(f.styles.length, 1);
  const fresh = await f.match();
  await f.end(first.matchId, true, 410);
  await f.end(first.matchId, false, 410);
  assert.equal((await f.track(fresh.matchId, 1)).state, 'tracking');
});

test(
  '3-09 部分上传停滞或中途结束，清零已读块、释放占用、不分析半帧',
  { timeout: 6000 },
  async (t) => {
    const f = await fixture(t);
    for (const menu of [false, true]) {
      const { matchId } = await f.match();
      const reads = f.analyses.length;
      const { chunk, response } = await partialUpload(f, t, matchId);
      await f.track(matchId, 1, 429);
      if (menu) await f.end(matchId, true);
      const result = await response;
      assert.deepEqual(
        result,
        menu
          ? { status: 409, body: { error: 'stale_frame' } }
          : { status: 504, body: { error: 'model_timeout' } },
      );
      assert.ok(zero(chunk));
      assert.equal(f.analyses.length, reads);
      if (menu) assert.equal((await f.invite(matchId)).status, 'pending');
      else await f.end(matchId, true, 410);
    }
  },
);

test('3-09 分块上传超过 8 MiB 不交检测，清空已接收数据，错误不占用新一轮', async (t) => {
  const f = await fixture(t);
  const { matchId } = await f.match();
  const chunks = [];
  f.server.once('request', (req) => req.on('data', (chunk) => chunks.push(chunk)));
  const upload = httpRequest(f.url + '/api/track', {
    method: 'POST',
    headers: {
      Authorization: f.authorization,
      'Content-Type': 'image/jpeg',
      ...headers(matchId, 1),
    },
    signal: AbortSignal.timeout(5000),
  });
  t.after(() => upload.destroy());
  const response = once(upload, 'response');
  upload.write(jpeg);
  upload.end(Buffer.alloc(8 * 1024 * 1024, 111));
  const [res] = await response;
  assert.equal(res.statusCode, 413);
  res.resume();
  await once(res, 'end');
  assert.ok(chunks.length > 1 && chunks.every(zero));
  assert.equal(f.analyses.length, 1);
  await f.end(matchId, true, 410);
  assert.equal((await f.match()).state, 'found');
});

test(
  '3-09 检测不返回也在截止时清缓冲、撤销授权、释放下一轮，迟到结果无效',
  { timeout: 6000 },
  async (t) => {
    const f = await fixture(t);
    const { matchId } = await f.match();
    const gate = holdModel(f);
    const start = performance.now();
    const late = f.track(matchId, 1, 504);
    const bytes = await gate.began;
    assert.deepEqual(await late, { error: 'model_timeout' });
    t.diagnostic('检测挂起至服务返回 504 共 ' + (performance.now() - start).toFixed(1) + ' ms');
    assert.ok(zero(bytes));
    assert.equal(f.cancelled.at(-1), bytes);
    await f.track(matchId, 1, 410);
    await f.end(matchId, true, 410);
    await f.invite(matchId, 'text', 410);
    const fresh = await f.match();
    gate.finish(f.move());
    assert.equal((await f.track(fresh.matchId, 1)).state, 'tracking');
    await f.end(fresh.matchId, true);
    assert.equal((await f.invite(fresh.matchId)).status, 'pending');
  },
);

test('3-09 中断首帧后迟到检测不再打分，关闭服务时释放截留帧', { timeout: 6000 }, async (t) => {
  const f = await fixture(t);
  const gate = holdModel(f, 'first');
  const control = new AbortController();
  const closed = once(f.server, 'request').then(([, res]) => once(res, 'close'));
  const first = assert.rejects(f.lens.match(jpeg, control.signal, true), /cancelled/);
  const bytes = await gate.began;
  control.abort();
  await Promise.all([first, closed]);
  assert.ok(zero(bytes));
  const { matchId } = await f.match();
  gate.finish(await f.simulation.detector.analyze(jpeg));
  await nextTurn();
  assert.equal(f.styles.length, 1);
  const second = holdModel(f);
  const aborted = assert.rejects(f.lens.track(jpeg, matchId, 1));
  const last = await second.began;
  await f.close();
  await aborted;
  assert.ok(zero(last));
  assert.equal(f.server.listening, false);
  second.finish(f.move());
});

test(
  '3-10 跟随中单改节奏不重算心动分差、不改原风格、期限、同意或路由，只有本人可读',
  { timeout: 6000 },
  async (t) => {
    const f = await fixture(t);
    const original = await f.lens.save({ chargeLevel: 'ripple' });
    const hit = await f.match();
    const shot = readMatch(hit, f.now(), original.settings);
    assert.equal(shot.chargeLevel, 'ripple');
    const { matchId } = hit;
    assert.equal(hit.score - hit.appliedThreshold, 1);
    const gate = holdModel(f);
    const pending = f.track(matchId, 1);
    await gate.began;
    const changed = await f.lens.save({ chargeLevel: 'surge' });
    assert.deepEqual(changed, {
      ...original,
      settings: { ...original.settings, chargeLevel: 'surge' },
    });
    await f.request('/api/whale', { threshold: 99, chargeLevel: 'SURGE' }, 400);
    assert.deepEqual(await f.lens.profile(), changed);
    await f.request('/api/whale', { chargeLevel: 'wave' }, 403, {}, 'peer');
    gate.finish(f.move(2));
    const frame = await pending;
    const updated = readTracking(frame, shot, 1);
    for (const key of ['matchId', 'expiresAt', 'score', 'appliedThreshold', 'impactStyle'])
      assert.equal(updated[key], shot[key]);
    assert.equal(updated.impactStyle, 'excited');
    assert.equal(updated.chargeLevel, 'ripple');
    assert.equal(updated.score - updated.appliedThreshold, 1);
    assert.deepEqual(
      f.analyses.map(({ mode }) => mode),
      [undefined, 2],
    );
    assert.equal(f.styles.length, 1);
    await f.invite(matchId, 'voice', 410);
    assert.equal((await f.peer()).status, 'idle');
    await f.end(matchId, true);
    const offer = await f.invite(matchId);
    await f.lens.save({ chargeLevel: 'wave' });
    assert.deepEqual(await f.peer(), offer);
    await f.request(api + '/media', { id: offer.id }, 403);
    const accepted = await f.peer({ action: 'accept', id: offer.id });
    await f.lens.save({ chargeLevel: 'surge' });
    assert.deepEqual(await f.peer(), accepted);
    await f.request(api, { action: 'send', id: offer.id, text: '你好🐳', clientId: 'r1' });
    const sent = await f.peer();
    assert.equal(sent.messages[0].text, '你好🐳');
    const diag = await f.request(status);
    assert.equal(diag.fields.match.validUntil, hit.expiresAt);
    assert.doesNotMatch(
      JSON.stringify([hit, frame, offer, accepted, sent, diag, f.logs]),
      /chargeLevel|ripple|wave|surge/i,
    );
    const nextSettings = (await f.lens.profile()).settings;
    const next = await f.match();
    assert.equal(readMatch(next, f.now(), nextSettings).chargeLevel, 'surge');
    assert.notEqual(next.matchId, matchId);
    assert.equal(next.score, hit.score);
    assert.equal(next.appliedThreshold, hit.appliedThreshold);
  },
);

test('3-09 模型管道替身只取消所属帧，旧进程的迟到行不能串到下一次，预热中止不写照片', async (t) => {
  // Exercise the real pipe parsers without executing a binary or loading a model.
  const workers = [];
  const stub = t.mock.method(childProcess, 'spawn', () => {
    const worker = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      killed: false,
      kill() {
        this.killed = true;
      },
      send(value) {
        this.stdout.write(JSON.stringify(value) + '\n');
      },
    });
    workers.push(worker);
    return worker;
  });
  syncBuiltinESMExports();
  t.after(() => {
    stub.mock.restore();
    syncBuiltinESMExports();
    for (const worker of workers) {
      worker.stdout.end();
      worker.stdin.destroy();
    }
  });
  assert.equal(spawn, stub);
  const detector = createDetector('synthetic-only'),
    stylist = createStylist();
  const first = Buffer.from(jpeg),
    second = Buffer.from(jpeg);
  try {
    const pending = detector.analyze(first, 2);
    const a = workers.at(-1);
    assert.equal(a.stdin.read(5)[4], 2);
    detector.cancel(second);
    assert.equal(a.killed, false);
    detector.cancel(first);
    await assert.rejects(pending, /model_cancelled/);
    assert.ok(a.killed);
    const next = detector.analyze(second, 2);
    const b = workers.at(-1);
    assert.notEqual(a, b);
    detector.cancel(first);
    a.send({ w: 9, h: 9, boxes: [] });
    b.send({ w: 960, h: 540, boxes: [] });
    assert.equal((await next).w, 960);
    assert.equal(b.killed, false);

    const gate = new AbortController();
    const warming = stylist.analyze(first, [[0, 0, 1, 1]], gate.signal);
    const c = workers.at(-1);
    gate.abort();
    c.send({ ready: true });
    await assert.rejects(warming, { name: 'AbortError' });
    assert.equal(c.stdin.readableLength, 0);
    const scoring = stylist.analyze(first, [[0, 0, 1, 1]]);
    await nextTurn();
    stylist.cancel(second);
    assert.equal(c.killed, false);
    stylist.cancel(first);
    await assert.rejects(scoring, /model_cancelled/);
    assert.ok(c.killed);
    const fresh = stylist.analyze(second, [[0, 0, 1, 1]]);
    const d = workers.at(-1);
    assert.notEqual(c, d);
    d.send({ ready: true });
    await nextTurn();
    c.send({ values: [[1, 1]] });
    d.send({ values: [[0.25, 0.5]] });
    assert.deepEqual(await fresh, [[0.25, 0.5]]);
  } finally {
    detector.close();
    stylist.close();
  }
});

test('3-09 Mac 合成源经过镜片 HTTP 和服务，八个场景均不自动发邀，失跟不能沿用授权', async (t) => {
  const f = await fixture(t);
  f.model.next = (bytes) => f.simulation.detector.analyze(bytes, 2);
  const outcomes = [];
  for (const [scene, expected] of Object.entries({
    moving: 'tracking',
    approaching: 'lost',
    obscured: 'lost',
    leaving: 'lost',
    turning: 'lost',
    ambiguous: 'ambiguous',
    stalled: 'timeout',
    denied: 'permission',
  })) {
    const control = new AbortController();
    const { signal } = control;
    let source,
      first,
      answer,
      shots = 0,
      releases = 0;
    const scores = f.styles.length;
    try {
      source = syntheticSource(scene, signal, {
        onFrame() {
          shots++;
        },
        onStop() {
          releases++;
        },
      });
      first = await f.lens.match(await source.next(signal), signal, true);
      let hit = readMatch(first, f.now(), account);
      answer = first.reason;
      for (let seq = 1; hit && seq <= 40; seq++) {
        f.tick(200);
        const frame = await f.lens.track(await source.next(signal), hit.matchId, seq, signal);
        hit = readTracking(frame, hit, seq);
        answer = frame.state;
      }
    } catch (error) {
      answer = error.message;
    } finally {
      source?.stop();
      control.abort();
    }
    assert.equal(answer, expected, scene);
    assert.equal(releases, scene === 'denied' ? 0 : 1);
    assert.equal(f.styles.length - scores, scene === 'denied' ? 0 : 1);
    if (answer === 'tracking') {
      assert.equal(shots, 41);
      await f.lens.stopFollow(first.matchId, false);
    }
    if (first?.matchId) {
      await f.invite(first.matchId, 'text', 410);
      await f.end(first.matchId, true, 410);
    } else assert.equal(shots, scene === 'denied' ? 0 : 1);
    assert.equal((await f.peer()).status, 'idle');
    outcomes.push(scene + ' ' + answer + ' ' + Math.max(0, shots - 1));
  }
  assert.ok(f.analyses.every(({ data }) => zero(data)));
  t.diagnostic('合成场景、结果和更新请求数（不计首帧） ' + outcomes.join('，'));
});

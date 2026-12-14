import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  statSync,
  chmodSync,
  symlinkSync,
  linkSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fixture, token } from './jingyu-service-personal-fixture.mjs';
import { modelChoice } from '../server/voice/model-choice.js';

const path = '/voice/model';
const live = 'gemini-live',
  mini = 'minimax';
const models = [live, mini];
function providers(entries = models) {
  return new Map(entries.map((name) => [name, { name }]));
}
function box(t) {
  const dir = mkdtempSync(join(tmpdir(), 'jingyu-selection-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'voice-model.json');
  const init = (entries) => modelChoice({ file, initial: live, providers: providers(entries) });
  return { dir, file, init };
}
function send(choice, selected) {
  const body = JSON.stringify({ selected });
  const req = Object.assign(Readable.from([Buffer.from(body)]), {
    method: 'POST',
    complete: true,
    headers: { 'content-type': 'application/json' },
  });
  let response;
  return choice
    .handle(req, {}, (status, data) => {
      response = { status, data };
    })
    .then(() => response);
}
function harness(t, options = {}) {
  const calls = [];
  const voiceEnv = {
    AGORA_APP_ID: token(),
    AGORA_APP_CERTIFICATE: token(),
    AGORA_WHIP_BASE_URL: 'https://offline.invalid/',
    GEMINI_API_KEY: token(),
    JINGYU_ASSISTANT: live,
    ...options,
  };
  const voiceAdapters = {
    agentFactory:
      ({ dictation }) =>
      () => ({
        async start() {
          calls.push(dictation ? 'dictation' : mini);
        },
        async stop() {},
      }),
    captions: {
      subscribe(_, callbacks) {
        calls.push('relay');
        callbacks.onState('connected');
        return { ready: Promise.resolve(), async close() {} };
      },
      async close() {},
    },
    live: {
      async connectRoom() {
        calls.push('room');
        return { async play() {}, async close() {} };
      },
      async connectModel({ callbacks }) {
        calls.push(live);
        queueMicrotask(() => callbacks.onmessage({ setupComplete: {} }));
        return { sendRealtimeInput() {}, sendClientContent() {}, close() {} };
      },
    },
  };
  return fixture(t, { voiceAdapters, voiceEnv }).then(async (f) => {
    await f.call('/api/whale', { preference: 'any' });
    return { ...f, calls };
  });
}
test('语音模型仅签发端可读写，拒绝伪模型、越权附带字段与过大请求', async (t) => {
  const { call, peer, calls } = await harness(t);
  const expected = { selected: live, available: models };
  assert.deepEqual(await call(path), expected);
  await peer(path, undefined, { status: 401 });
  await peer(path, { selected: mini }, { status: 401 });
  await call(path, undefined, { role: 'other', status: 401 });
  for (const value of [{ selected: 'other' }, { selected: live, model: 'x' }, [], {}, null])
    await call(path, value, { status: 400 });
  await call(path, { selected: 'a'.repeat(300) }, { status: 413 });
  assert.deepEqual(await call(path), expected);
  assert.deepEqual(calls, []);
});
test('切换不改已预约的问答、订阅或进行中的音频，下一次用新模型', async (t) => {
  const { call, calls } = await harness(t);
  const reserve = () =>
    call(
      '/voice/sessions',
      { captionMode: 'relay' },
      { status: 201, headers: { 'X-Jingyu-Moment': 'none' } },
    );
  const run = (id, op) => call('/voice/sessions/' + id + '/' + op, undefined, { method: 'POST' });
  for (const [first, second] of [
    [live, mini],
    [mini, live],
  ]) {
    calls.length = 0;
    assert.equal((await call(path)).selected, first);
    const a = await reserve();
    assert.equal((await call(path, { selected: second })).selected, second);
    await run(a.id, 'start');
    assert.ok(calls.includes(first));
    assert.ok(calls.includes(first === live ? 'room' : 'relay'));
    assert.equal(calls.includes(second), false);
    await run(a.id, 'stop');
  }
});
test('失效的默认模型不会转发到另一个模型，用户可显式改选', async (t) => {
  const { call, calls } = await harness(t, { GEMINI_API_KEY: '' });
  assert.deepEqual(await call(path), { available: [mini], selected: null });
  assert.equal((await call('/api/ready')).voice, false);
  await call(
    '/voice/sessions',
    { captionMode: 'relay' },
    { status: 503, headers: { 'X-Jingyu-Moment': 'none' } },
  );
  await call(path, { selected: live }, { status: 409 });
  await call(path, { selected: mini });
  assert.equal((await call('/api/ready')).voice, true);
  assert.deepEqual(calls, []);
});
test('较早的请求延迟到达时不能覆盖最近保存的选择', async (t) => {
  const { call, begin } = await harness(t);
  const finish = await begin(path, { selected: live });
  await call(path, { selected: mini });
  assert.equal((await finish(409)).error, 'stale_operation');
  assert.equal((await call(path)).selected, mini);
});
test('偏好只存标识，重启保留，凭据撤销后不默认改投', async (t) => {
  const { file, init } = box(t);
  const first = init();
  assert.equal(first.current().name, live);
  assert.equal((await send(first, mini)).status, 200);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { selected: mini });
  assert.equal(init().current().name, mini);
  const unavailable = init([live]);
  assert.equal(unavailable.current(), undefined);
  await assert.rejects(send(unavailable, mini), { status: 409 });
  assert.equal(init().current().name, mini);
  assert.equal((await send(unavailable, live)).data.selected, live);
  assert.equal(init().current().name, live);
});
test('损坏的选择应当重新确认，写入失败保持原选择，不跟随链接', async (t) => {
  const { file, dir, init } = box(t);
  writeFileSync(file, '{bad', { mode: 0o600 });
  const choice = init();
  assert.equal(choice.current(), undefined);
  await send(choice, mini);
  chmodSync(dir, 0o755);
  await assert.rejects(send(choice, live), { status: 503 });
  chmodSync(dir, 0o700);
  assert.equal(choice.current().name, mini);
  const target = join(dir, 'prior');
  writeFileSync(target, JSON.stringify({ selected: live }), { mode: 0o600 });
  for (const link of [symlinkSync, linkSync]) {
    unlinkSync(file);
    link(target, file);
    assert.equal(init().current(), undefined);
    await assert.rejects(send(choice, live), { status: 503 });
    assert.equal(choice.current().name, mini);
    assert.deepEqual(JSON.parse(readFileSync(target)), { selected: live });
  }
});

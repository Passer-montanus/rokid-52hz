import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { register } from 'node:module';
import { join } from 'node:path';
import { createWhaleProfile } from '../server/whale-profile.mjs';
import * as profiles from '../server/whale-personal.mjs';
import { at, sandbox, token } from './jingyu-service-personal-fixture.mjs';

// Inspect the two assembly boundaries even if the voice implementation is
// still being built. Intercept only the separately tagged module graph.
const moduleUrl = (source) => 'data:text/javascript,' + encodeURIComponent(source);
const entry = new URL('../server/jingyu-main.mjs?model-assembly', import.meta.url);
const service = new URL('./service.mjs?model-assembly', entry);
const http = new URL('./jingyu-http.mjs?model-assembly', entry);
const probe = moduleUrl(`
  export const calls = [];
  export function createJingyuSpeech({voiceModelFile, env, profile}) {
    const state = {voiceModelFile, env, profile, reads:0};
    calls.push(state);
    return {
      ...(profile && {selectedModel() { state.reads++; return state.selected; }}),
      close() {}, sweep() {}, revoke() {},
      handle(_req, res) { res.writeHead(204).end(); },
    };
  }
`);
const textProbe = moduleUrl(`
  export let latest;
  export function createTextModel(env, fetch, selectedModel) {
    latest = {fetch, selectedModel};
    return () => { throw Error('unexpected_model_call'); };
  }
`);
const transport = moduleUrl('export const createAgoraTransport = () => null;');
register(
  moduleUrl(`
  export function resolve(name, context, next) {
    if (context.parentURL === ${JSON.stringify(entry.href)}) {
      if (name === './service.mjs') return {url:${JSON.stringify(service.href)},shortCircuit:true};
      if (name === './encounter-agora.mjs') return {url:${JSON.stringify(transport)},shortCircuit:true};
    }
    if (context.parentURL === ${JSON.stringify(service.href)} && name === './jingyu-speech.mjs')
      return {url:${JSON.stringify(probe)},shortCircuit:true};
    if (context.parentURL === ${JSON.stringify(service.href)} && name === './jingyu-http.mjs')
      return {url:${JSON.stringify(http.href)},shortCircuit:true};
    if (context.parentURL === ${JSON.stringify(http.href)} && name === './jingyu-text-model.mjs')
      return {url:${JSON.stringify(textProbe)},shortCircuit:true};
    return next(name, context);
  }
`),
);
const { startJingyuAgora } = await import(entry.href);
const { makeService } = await import(service.href);
const { calls } = await import(probe);
const text = await import(textProbe);
const now = () => at;
const days = (restingBpm) =>
  Array.from({ length: 7 }, (_, i) => ({
    date: '2024-03-0' + (i + 1),
    restingBpm,
    sleepHours: 7,
    steps: 8000,
  }));
const publicReplay = { sender: days(63), peer: days(68) };
const env = Object.freeze({
  JINGYU_SENDER_TOKEN: token(),
  JINGYU_PEER_TOKEN: token(),
  JINGYU_PUBLIC_REPLAY: '1',
  JINGYU_DEMO_PEER: 'ai',
  TEST_SETTING: 'preserved',
});

test('R2.5 正式入口按档案来源传模型路径，无目录时没有路径，复用环境不能串入 AI 标记', async (t) => {
  const file = join(sandbox(t), 'generated.json');
  for (const [options, source, ai] of [
    [{ file }, 'personal', false],
    [{ file, publicReplay, demoPeer: true }, 'public-replay', true],
    [{ file, publicReplay }, 'public-replay', false],
    [{}, 'personal', false],
    [{ publicReplay, demoPeer: true }, 'public-replay', true],
  ]) {
    const app = await startJingyuAgora({ env, detector: null, now, ...options });
    try {
      const speech = calls.shift();
      assert.equal(
        speech.voiceModelFile,
        options.file && join(file + '.' + source, 'voice-model.json'),
      );
      assert.notEqual(speech.env, env);
      assert.equal(speech.env.TEST_SETTING, 'preserved');
      assert.equal(speech.env.JINGYU_PUBLIC_REPLAY, source === 'public-replay' ? '1' : undefined);
      assert.equal(speech.env.JINGYU_DEMO_PEER, ai ? 'ai' : undefined);
      assert.equal(Object.hasOwn(speech.env, 'JINGYU_DEMO_PEER'), ai);
      assert.equal(env.JINGYU_DEMO_PEER, 'ai');
      assert.equal(env.JINGYU_PUBLIC_REPLAY, '1');
    } finally {
      await app.close();
    }
  }
});

test('R2.5 显式路径只传给本人或回放语音，专用环境从服务参数派生，模拟档无模型文件', async (t) => {
  const voiceModelFile = join(sandbox(t), 'generated-model.json');
  const build = async (options) => {
    const app = makeService({ settings: { token: token() }, now, voiceModelFile, ...options });
    await app.close();
    return calls.shift();
  };
  const replay = {
    peerToken: token(),
    whale: profiles.createPublicReplayProfile({ now, days: publicReplay.sender }),
    peerWhale: profiles.createPublicReplayProfile({ now, days: publicReplay.peer }),
  };
  for (const voiceEnv of [undefined, Object.freeze({ JINGYU_DEMO_PEER: 'wrong' })]) {
    const result = await build({ ...replay, voiceEnv, demoPeer: true });
    assert.equal(result.voiceModelFile, voiceModelFile);
    assert.deepEqual(result.env, { JINGYU_PUBLIC_REPLAY: '1', JINGYU_DEMO_PEER: 'ai' });
    assert.equal(voiceEnv?.JINGYU_DEMO_PEER, voiceEnv ? 'wrong' : undefined);
  }
  const plain = await build({ whale: profiles.createPersonalProfile({ now }), voiceEnv: env });
  assert.equal(plain.voiceModelFile, voiceModelFile);
  const simulated = await build({ whale: createWhaleProfile({ now }), voiceEnv: env });
  assert.equal(simulated.voiceModelFile, undefined);
  for (const result of [plain, simulated]) {
    assert.equal(Object.hasOwn(result.env, 'JINGYU_DEMO_PEER'), false);
    assert.equal(Object.hasOwn(result.env, 'JINGYU_PUBLIC_REPLAY'), false);
  }
});

test('R2.5 /voice/model 仍由原 sender 鉴权后转交语音模块，接收端与未知身份不能读写', async () => {
  const app = await startJingyuAgora({ env, now, detector: null, publicReplay, demoPeer: true });
  try {
    assert.equal(calls.shift().voiceModelFile, undefined);
    for (const method of ['GET', 'POST']) {
      for (const [identity, status] of [
        [env.JINGYU_SENDER_TOKEN, 204],
        [env.JINGYU_PEER_TOKEN, 401],
        [token(), 401],
      ]) {
        const res = await fetch(app.origin + '/voice/model', {
          method,
          headers: { Authorization: 'Bearer ' + identity },
        });
        await res.arrayBuffer();
        assert.equal(res.status, status);
      }
    }
  } finally {
    await app.close();
  }
});

test('R2.6 进程内使用同一个模型选择函数，真实档仅按需读取当前发起者资料，诊断不带账号', async () => {
  for (const extra of [{}, { publicReplay }, { publicReplay, demoPeer: true }]) {
    const logs = [];
    const app = await startJingyuAgora({
      env,
      now,
      detector: null,
      ...extra,
      log: (...args) => logs.push(args),
    });
    try {
      const speech = calls.shift();
      const selector = text.latest.selectedModel;
      assert.equal(typeof selector, 'function');
      assert.equal(app.selectedModel, selector);
      assert.equal(speech.reads, 0);
      assert.equal(app.selectedModel(), null);
      speech.selected = 'gemini-live';
      assert.equal(selector(), 'gemini-live');
      speech.selected = 'minimax';
      assert.equal(app.selectedModel(), 'minimax');
      assert.equal(speech.reads, 3);
      const send = async (path, body, status = 200, token = env.JINGYU_SENDER_TOKEN) => {
        const res = await fetch(app.origin + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(5_000),
        });
        assert.equal(res.status, status, path);
        return res.status === 204 ? null : res.json();
      };
      assert.equal(speech.profile().settings.onboarded, false);
      const id = randomUUID();
      for (const base of [
        '/voice/sessions',
        '/dictate/id/voice/sessions',
        '/dictate/text/voice/sessions',
      ]) {
        assert.deepEqual(await send(base, {}, 403), { error: 'onboarding_required' });
        for (const action of ['start', 'renew', 'token', 'rtm-token'])
          assert.deepEqual(await send(base + '/' + id + '/' + action, undefined, 403), {
            error: 'onboarding_required',
          });
        for (const action of ['stop', 'transcripts', 'captions?after=0'])
          await send(base + '/' + id + '/' + action, undefined, 204);
      }
      await send('/api/whale', { preference: 'feminine' });
      const result = await send('/api/whale/account', { userName: '仅本人可读' });
      await send('/api/whale', { userId: '合成接收者' }, 200, env.JINGYU_PEER_TOKEN);
      const latest = speech.profile();
      assert.equal(latest.nameSource, 'rokid');
      assert.deepEqual(latest.settings, result.settings);
      assert.equal(latest.settings.userId, '仅本人可读');
      assert.equal(latest.settings.gender, 'masculine');
      latest.settings.userId = '修改副本';
      assert.equal(speech.profile().settings.userId, '仅本人可读');
      await send('/voice/sessions', {}, 204);
      await send('/voice/model', {}, 401, env.JINGYU_PEER_TOKEN);
      await send('/api/audio/incoming', undefined, 204);
      assert.ok(logs.some(([event]) => event === 'audio.incoming'));
      assert.doesNotMatch(
        JSON.stringify(logs),
        /仅本人可读|合成接收者|userName|userId|preference|gender|token/i,
      );
      for (const value of [env.JINGYU_SENDER_TOKEN, env.JINGYU_PEER_TOKEN])
        assert.equal(JSON.stringify(logs).includes(value), false);
    } finally {
      await app.close();
    }
  }
});

test('R2.6 模拟档沿用原文字适配器，缺模型读口时进程返回 null', async () => {
  const textFetch = () => assert.fail('unexpected fetch');
  const app = makeService({
    settings: { token: token() },
    now,
    whale: createWhaleProfile({ now }),
    transport: null,
    voiceAdapters: { textFetch },
  });
  try {
    assert.equal(calls.shift().profile, undefined);
    assert.equal(app.selectedModel(), null);
    assert.equal(text.latest.fetch, textFetch);
    assert.equal(text.latest.selectedModel, undefined);
  } finally {
    await app.close();
  }
});

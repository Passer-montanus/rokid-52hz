import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { releaseHostPipesOnExit } from '../server/voice/caption-browser.js';
import { setImmediate as turn } from 'node:timers/promises';
import { publicSamples, replayEnvironment } from '../scripts/live-public.mjs';
import { peerEnvironment } from '../scripts/live-peer.mjs';
import { matchesTime, readMono24k } from '../scripts/live-sample.mjs';
import { calibrationImage } from '../scripts/live-vision.mjs';
import { scanHint, measuredDetector } from '../scripts/live-lan.mjs';
import { createPublicReplayProfile } from '../server/whale-personal.mjs';
import {
  bindMomentCaptions,
  voiceAction,
  encounterPrompt,
} from '../server/voice/encounter-live.js';
import { transcriptSnapshot } from '../agent/lib/agora-aiui/transcripts.js';
import {
  fixture,
  token,
  at,
  location,
  position,
  find,
  current,
  receiving,
  profile,
  photo,
  jpeg,
  ingest,
  memories,
  frame,
} from './jingyu-service-personal-fixture.mjs';

test('语音实测按相遇分钟和上下午比对，错时、错分、局部数字均不通过', () => {
  const moment = new Date(2026, 11, 12, 16, 7, 52);
  for (const said of ['当地时间16:07', '下午四点零七分', '十六點七分', '１６：０７：５２'])
    assert.equal(matchesTime(said, moment), true, said);
  for (const said of [
    '四点七分',
    '上午四点七分',
    '下午十四点七分',
    '16:17',
    '16:70',
    '116:07',
    '没记录到',
  ])
    assert.equal(matchesTime(said, moment), false, said);
  assert.equal(matchesTime('早上八点半', new Date(2026, 11, 12, 8, 30)), true);
  assert.equal(matchesTime('下午两点整', new Date(2026, 11, 12, 14)), true);
});

test('PMData 的两条实测序列保留缺日，回放对齐上一完整日，无默认偏好与即时值', async () => {
  const { sender, peer } = await publicSamples();
  const dates = (series) => series.map((d) => d.date);
  assert.deepEqual(dates(sender), dates(peer));
  assert.notDeepEqual(sender, peer);
  assert.equal(sender[0].date, '2020-02-07');
  assert.equal(sender.at(-1).date, '2020-03-05');
  assert.equal(new Set(dates(sender)).size, 27);
  const now = () => at;
  for (const [days, hz] of [
    [sender, 52.65],
    [peer, 56.7],
  ]) {
    const data = createPublicReplayProfile({ now, days }).snapshot();
    assert.equal(data.source, 'public-replay');
    assert.equal(data.ready, true);
    assert.equal(data.live, null);
    assert.equal(data.sampledAt, Date.UTC(2026, 11, 11));
    assert.equal(data.portrait.days, 27);
    assert.equal(data.portrait.frequencyHz, hz);
    assert.equal(data.settings.preference, null);
    assert.equal(data.settings.gender, null);
    assert.equal(data.settings.threshold, 75);
  }
  sender.length = 0;
  assert.equal((await publicSamples()).sender.length, 27);
});

test('PMData 实际基线和隔离 HTTP 配对严格要求两端偏好、有效位置、主动接收与高于 75', async (t) => {
  const f = await fixture(t, { real: true, publicReplay: await publicSamples() });
  const empty = { state: 'empty' };
  assert.equal(
    (await f.call(location, { position: position(at) }, { status: 403 })).error,
    'onboarding_required',
  );
  assert.equal((await f.call(find, {}, { status: 403 })).error, 'onboarding_required');
  await f.call(profile, { preference: 'any' });
  await f.locate();
  await f.peer(receiving, { enabled: true });
  assert.deepEqual(await f.call(find, {}), empty);
  await f.peer(profile, { preference: 'any' });
  await f.peer(receiving, { enabled: false });
  assert.deepEqual(await f.call(find, {}), empty);
  await f.peer(receiving, { enabled: true });
  await f.call(location, { position: position(at, { accuracy: 31 }) });
  assert.deepEqual(await f.call(find, {}), empty);
  await f.locate();
  await f.peer(profile, { threshold: 76 });
  assert.deepEqual(await f.call(find, {}), empty);
  await f.peer(profile, { threshold: 75 });
  const found = await f.call(find, {});
  assert.equal(found.route, 'nearby');
  assert.equal(found.score, 76);
  assert.equal(found.appliedThreshold, 75);
  assert.equal(found.canContact, true);
  const m = (await f.call(current)).current;
  assert.equal(m.hasSnapshot, false);
  assert.equal(m.place, '南门');
  assert.doesNotMatch(JSON.stringify(m), /对端私有|latitude|longitude|frequencyHz/);
  await f.peer(location, { position: null });
  assert.deepEqual(await f.call(current), { current: null });
  assert.deepEqual((await f.call(memories)).items, []);
  for (const call of [f.call, f.peer])
    assert.equal((await call(ingest, {}, { status: 403 })).error, 'ingest_not_allowed');
});

test('无位置和对端时，同一公开档仍可按真实个人算法生成不可联络的单人结果', async (t) => {
  const f = await fixture(t, { real: true, bound: false, publicReplay: await publicSamples() });
  await f.call('/api/whale', { preference: 'any' });
  const found = await f.call(photo, jpeg, {
    headers: { 'X-Jingyu-Place': encodeURIComponent('示例区') },
  });
  assert.equal(found.route, 'personal');
  assert.equal(found.score, 86);
  assert.equal(found.appliedThreshold, 75);
  assert.equal(found.canContact, false);
  const { current: m } = await f.call(current);
  assert.equal(m.place, '约·示例区');
  assert.equal(m.hasSnapshot, true);
  assert.equal(m.saved, false);
  assert.equal(m.score, 86);
  const prompt = encounterPrompt(m, { publicReplay: true, live: true });
  assert.match(prompt, /公开样本/);
  assert.equal(JSON.parse(prompt).当轮.心动分, 86);
  assert.match(prompt, /约·示例区/);
  assert.match(prompt, /粗略定位/);
  assert.doesNotMatch(prompt, /matchId|longitude|heartRate|sleepHours|p01|仅限内部/);
  await f.call(current, { matchId: m.matchId, action: 'discard' });
  assert.deepEqual(await f.call(memories), { items: [] });
});

test('公开样本端口和授权不交叉，接收进程不继承服务密钥或其他身份', () => {
  const args = (port) => ({
    JINGYU_PORT: port,
    JINGYU_BIND_LAN: '1',
    JINGYU_SENDER_TOKEN: token(),
    JINGYU_PEER_TOKEN: token(),
  });
  const base = {
    ...args('51000'),
    GEMINI_API_KEY: 'fake',
    JINGYU_API_ORIGIN: 'http://127.0.0.1:51000',
  };
  const replay = args('51001');
  const env = replayEnvironment(Object.freeze(base), Object.freeze(replay));
  assert.equal(env.GEMINI_API_KEY, 'fake');
  assert.equal(env.JINGYU_API_ORIGIN, undefined);
  const proc = peerEnvironment(env, { ...base, PATH: 'p', HOME: 'h', TMPDIR: 'd', EXTRA: 'other' });
  assert.deepEqual(proc, {
    PATH: 'p',
    HOME: 'h',
    TMPDIR: 'd',
    JINGYU_PEER_TOKEN: replay.JINGYU_PEER_TOKEN,
    JINGYU_PORT: '51001',
  });
  for (const patch of [
    { JINGYU_PORT: '8792' },
    { JINGYU_PORT: base.JINGYU_PORT },
    { JINGYU_BIND_LAN: '0' },
    { JINGYU_PEER_TOKEN: base.JINGYU_SENDER_TOKEN },
    { JINGYU_SENDER_TOKEN: base.JINGYU_PEER_TOKEN },
    { JINGYU_PEER_TOKEN: replay.JINGYU_SENDER_TOKEN },
    { JINGYU_PEER_TOKEN: 'x' },
    { GEMINI_API_KEY: 'other' },
  ])
    assert.throws(() => replayEnvironment(base, { ...replay, ...patch }), /isolation_required/);
  for (const patch of [
    { JINGYU_PORT: '8793' },
    { JINGYU_PORT: '111111' },
    { JINGYU_PEER_TOKEN: env.JINGYU_SENDER_TOKEN },
  ])
    assert.throws(() => peerEnvironment({ ...env, ...patch }), /invalid_peer/);
});

test('只有固定标准图能进入校准程序，帧诊断不存图像、坐标或个人特征', async () => {
  await assert.rejects(
    calibrationImage(new URL('../package.json', import.meta.url)),
    /not_calibration_png/,
  );
  const good = frame();
  assert.equal(scanHint(null), 'unavailable');
  assert.equal(scanHint({ ...good, faces: [] }), 'check_framing');
  assert.equal(scanHint({ ...good, faces: [], captureHint: 'private' }), 'check_framing');
  for (const hint of [
    'too_dark',
    'too_bright',
    'low_contrast',
    'low_resolution',
    'check_rotation',
    'move_closer',
    'check_detail',
    'check_face_angle',
  ]) {
    const events = [];
    const diagnostic = measuredDetector(
      {
        async analyze(bytes, mode) {
          assert.equal(mode, 31);
          return { ...good, faces: [], captureHint: hint };
        },
      },
      (event) => events.push(event),
    );
    const response = await diagnostic.analyze(jpeg);
    assert.equal(events.length, 1);
    assert.equal(events[0].hint, hint);
    assert.deepEqual(response, { ...good, faces: [] });
  }
  assert.equal(scanHint({ ...good, mask: [[]] }), 'check_foreground');
  assert.equal(scanHint({ ...good, faces: [{ confidence: 1, pixels: 29 }] }), 'move_closer');
  const calls = [];
  const d = measuredDetector(
    {
      async analyze(bytes) {
        if (!bytes.length) throw Error('private-error');
        return good;
      },
    },
    (event) => calls.push(event),
  );
  assert.equal(await d.analyze(jpeg), good);
  assert.equal(await d.analyze(jpeg, 2), good);
  await assert.rejects(d.analyze(Buffer.alloc(0)), /private-error/);
  assert.deepEqual(
    calls.map((c) => c.hint),
    ['frame_analyzed', 'analysis_interrupted'],
  );
  for (const event of calls)
    assert.deepEqual(Object.keys(event).sort(), ['at', 'elapsedMs', 'event', 'hint']);
  assert.doesNotMatch(JSON.stringify(calls), /private|jpeg|boxes|outline|faces|location|token/);
});

test('繁简终稿指令一致，繁体问句、否定、引述、含糊指代不发图或保存', () => {
  for (const [a, b] of [
    ['請幫我記下這次相遇。', 'save'],
    ['這次我真的心動了', 'like'],
    ['這次是誤觸', 'dislike'],
    ['看看這張快照', 'snapshot'],
    ['放棄這次記錄', 'discard'],
  ])
    assert.equal(voiceAction(a), b);
  for (const line of [
    '幫我記下這次相遇嗎',
    '請不要記下這次相遇',
    '可以看看這張快照嗎？',
    '看照片',
    '他說「看看這張快照」',
    '看看這張快照然後保存',
  ])
    assert.equal(voiceAction(line), undefined);
});

test('本机回执在字幕合并及 20 条、12000 字预算下仍可见，语音租约失效即停止消费', async () => {
  const grant = {};
  let feed,
    latest,
    active = true;
  const actions = [];
  const commands = bindMomentCaptions(
    {
      subscribe(_, callbacks) {
        feed = callbacks;
        return { ready: Promise.resolve() };
      },
    },
    {
      grant,
      current: () => grant,
      moment: {
        context: () => ({ hasSnapshot: true }),
        command(_, action) {
          actions.push(action);
          return { ok: true, saved: true };
        },
      },
    },
  );
  const sub = commands.subscribe(
    {},
    {
      isActive: () => active,
      onUpdate: (entries) => {
        latest = transcriptSnapshot(entries);
      },
    },
  );
  const command = (id) => ({ id, role: 'user', text: '請幫我記下這次相遇。', status: 'final' });
  feed.onUpdate([command('a')]);
  await turn();
  assert.equal(latest.at(-1).id, 'receipt:1');
  for (const n of [1, 1000, 2000]) {
    const batch = Array.from({ length: 20 }, (_, i) => ({
      id: 'bot' + i,
      role: 'assistant',
      status: 'final',
      text: '答'.repeat(n),
    }));
    feed.onUpdate(batch);
    assert.equal(latest[0].text, '已记下这次相遇。');
    assert.equal(latest.at(-1).id, 'bot19');
  }
  feed.onUpdate([command('expired')]);
  active = false;
  await turn();
  feed.onUpdate([command('later')]);
  await turn();
  assert.deepEqual(actions, ['save']);
  await sub.close();
});

test('测试用 24 kHz WAV 只接受完整的单声道有声输入，校验长度、字节率与奇数块填充', () => {
  const wave = Buffer.alloc(24044);
  wave.write('RIFF');
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write('WAVEfmt ', 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(24000, 24);
  wave.writeUInt32LE(48000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write('data', 36);
  wave.writeUInt32LE(24000, 40);
  wave[100] = 50;
  assert.equal(readMono24k(wave).length, 24000);
  const empty = Buffer.from(wave);
  empty[100] = 0;
  assert.throws(() => readMono24k(empty), /invalid_test_wave/);
  for (const k of [0, 4, 8, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const invalid = Buffer.from(wave);
    invalid[k] ^= 1;
    assert.throws(() => readMono24k(invalid), /invalid_test_wave/);
  }
  const odd = Buffer.concat([wave, Buffer.from('JUNK'), Buffer.from([1, 0, 0, 0, 10])]);
  odd.writeUInt32LE(odd.length - 8, 4);
  assert.throws(() => readMono24k(odd), /invalid_test_wave/);
  const padded = Buffer.concat([odd, Buffer.alloc(1)]);
  padded.writeUInt32LE(padded.length - 8, 4);
  assert.equal(readMono24k(padded).length, 24000);
});

test('只在本次浏览器进程退出时回收遗留管道，已退出与异常退出也安全', () => {
  function launch(exitCode = null, signalCode = null) {
    const stdio = Array.from({ length: 5 }, () => new PassThrough());
    return Object.assign(new EventEmitter(), { stdio, exitCode, signalCode });
  }
  const first = launch(),
    other = launch();
  releaseHostPipesOnExit(first);
  releaseHostPipesOnExit(other);
  assert.ok(first.stdio.every((p) => !p.destroyed));
  first.stdio[0].destroy();
  first.emit('exit', 0);
  assert.ok(first.stdio.every((p) => p.destroyed));
  assert.equal(first.listenerCount('exit'), 0);
  assert.ok(other.stdio.every((p) => !p.destroyed));
  other.emit('exit', null, 'SIGTERM');
  assert.ok(other.stdio.every((p) => p.destroyed));
  for (const ended of [launch(0), launch(null, 'SIGKILL')]) {
    releaseHostPipesOnExit(ended);
    assert.ok(ended.stdio.every((p) => p.destroyed));
  }
  assert.doesNotThrow(() => releaseHostPipesOnExit(null));
});

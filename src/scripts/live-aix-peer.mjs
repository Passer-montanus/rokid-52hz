// Run the reviewed bundle's key handlers against temporary service accounts.
// Button presses and a 24 kHz test clip replace hardware, not RTM/RTC or AI.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { loadLens } from './live-aix.mjs';
import { startJingyuAgora } from '../server/jingyu-main.mjs';
import { startXiaoyu } from './live-xiaoyu.mjs';
import { createPeerVoice } from '../server/voice/xiaoyu.js';
import { startAiPeerPanel } from '../mac/ai-peer-panel.mjs';
import { senderEnvironment } from '../mac/development.mjs';
import { publicSamples, personalRoot } from './live-public.mjs';
import { openRtmHost } from '../server/voice/caption-browser.js';
import { connectTestAudio } from './live-media.mjs';

const [flag, path, digest] = process.argv.slice(2);
if (flag !== '--cloud' || process.argv.length !== 5) throw Error('use_--cloud_reviewed_aix_sha256');
const selected = process.env.JINGYU_TEST_MODEL ?? 'gemini-live';
assert.ok(['gemini-live', 'minimax'].includes(selected));
const dir = await mkdtemp(join(tmpdir(), 'jingyu-auto-peer-'));
const report = {
  utc: new Date().toISOString(),
  build: digest.slice(0, 8),
  device: false,
  mic: false,
  cloud: true,
  selected,
  input: 'fixed-ask',
  phases: [],
  events: [],
  captures: 0,
  positions: 0,
  joins: 0,
};
let step = 'start',
  app,
  service,
  agent,
  panel,
  page,
  host,
  closeWhip,
  joinError,
  joined,
  removed,
  view;
const state = () => app.view();
async function until(test, ms = 13500) {
  const stop = performance.now() + ms;
  while (performance.now() < stop) {
    if (await test()) return;
    if (joinError || agent.read().phase === 'error') throw Error('peer_error');
    await wait(75);
  }
  throw Error('timeout');
}
async function key(code) {
  await wait(280);
  app.press(code);
}
async function go(next, code = 'Enter') {
  step = 'wait-' + next;
  await key(code);
  await until(() => state().phase === next);
}
async function pair() {
  app.open();
  await until(() => state().phase === 'ready');
  await go('choose');
  await key('ArrowUp');
  assert.equal(state().rows[state().cursor].id, 'demo');
  await go('interact');
  assert.equal(state().demoPeer, 'ai');
  assert.equal(state().score, 76);
  assert.equal(state().rows[0].id, 'letter');
  assert.equal(state().rows[1].id, 'invite');
  report.score = state().score;
}
async function panelState() {
  const res = await fetch(panel.url + '/api/state', { headers: { 'X-Jingyu-Panel': view } });
  assert.equal(res.status, 200);
  return res.json();
}
async function finish() {
  await key('Backspace');
  await until(async () => (await panelState()).phase === 'ended', 4500);
  assert.equal((await panelState()).messages.length, 0);
  assert.equal((await panelState()).captions.length, 0);
  app.hide();
}
try {
  const { createLens, createLensApi } = await loadLens(dir, path, digest);
  const env = {
    ...(await senderEnvironment(personalRoot)),
    JINGYU_ASSISTANT: 'gemini-live',
    JINGYU_SENDER_TOKEN: randomBytes(32).toString('hex'),
    JINGYU_PEER_TOKEN: randomBytes(32).toString('hex'),
    JINGYU_BIND_LAN: '0',
    JINGYU_PORT: '0',
  };
  service = await startJingyuAgora({
    env,
    file: join(dir, 'sender.json'),
    demoPeer: true,
    snapshotOnMatch: true,
    publicReplay: await publicSamples(),
    detector: null,
  });
  agent = await startXiaoyu({
    selectedModel: service.selectedModel,
    voice: createPeerVoice(env, {
      log(event, stage, code) {
        if (
          [
            'minimax.stage',
            'minimax.transport',
            'minimax.turn_failed',
            'live.setup_failed',
            'live.failed',
          ].includes(event)
        ) {
          (report.voiceStages ??= []).push({
            event,
            stage,
            code,
            elapsedMs: Date.now() - Date.parse(report.utc),
          });
        }
      },
    }),
    env,
    origin: service.origin,
    report: (value) => report.events.push(value),
  });
  panel = await startAiPeerPanel(agent);
  view = (await (await fetch(panel.url + '/')).text()).match(
    /name="jingyu-panel" content="([^"]+)"/u,
  )[1];
  assert.equal((await panelState()).enabled, true);
  const api = createLensApi(
    {
      url: service.origin,
      authorization: 'Bearer ' + env.JINGYU_SENDER_TOKEN,
      role: 'sender',
      synthetic: false,
    },
    (url, options) => {
      const { origin, pathname } = new URL(url);
      assert.equal(origin, service.origin);
      if (pathname === '/api/nearby/position' && JSON.parse(options.body).position)
        report.positions++;
      if (pathname === '/api/nearby/match')
        assert.deepEqual(JSON.parse(options.body), { demoPeer: 'ai' });
      if (pathname === '/api/encounter/compose') {
        const at = performance.now();
        return fetch(url, options).then(async (res) => {
          const info = await res.clone().json();
          (report.compose ??= []).push({
            status: res.status,
            ms: Math.round(performance.now() - at),
            source: info.source,
            error: info.error,
          });
          return res;
        });
      }
      return fetch(url, options);
    },
  );
  await api.save({ preference: 'feminine', threshold: 30 });
  api.locate = () => {
    report.positions++;
    throw Error('forbidden');
  };
  api.openFollow = api.camera = () => {
    report.captures++;
    throw Error('forbidden');
  };
  const voice = {
    chat(reserve, events) {
      report.joins++;
      const control = new AbortController();
      const start = () =>
        (joined ??= (async () => {
          const whip = await reserve({ signal: control.signal });
          host = await openRtmHost(env.CAPTION_CHROME_PATH || undefined);
          page = await host.browser.newPage();
          closeWhip = await connectTestAudio({
            host,
            page,
            transport: 'whip',
            reservation: { whip },
            result: report,
          });
          events.state({ lifecycle: 'running', media: 'connected', audio: 'running' });
        })().catch(() => {
          joinError = true;
        }));
      return {
        start,
        stop() {
          control.abort();
          removed = true;
        },
      };
    },
    speech() {
      throw Error('no_mic');
    },
  };
  const open = () => {
    app = createLens({
      api,
      voice,
      render(s) {
        if (s.phase !== report.phases.at(-1)) report.phases.push(s.phase);
      },
    });
  };
  open();
  app.open();
  await until(() => state().phase === 'ready');
  await go('settings', 'ArrowDown');
  await key('ArrowUp');
  assert.equal(state().rows[state().cursor].id, 'voiceModel');
  report.models = [];
  for (const [now, next] of [
    ['gemini-live', 'minimax'],
    ['minimax', 'gemini-live'],
  ]) {
    await go('voiceModel');
    assert.equal(state().models.selected, now);
    await key('ArrowDown');
    assert.equal(state().rows[state().cursor].id, next);
    await go('settings');
    assert.equal(state().tip, '下次对话生效');
    assert.equal((await api.voiceModels()).selected, next);
    report.models.push(next);
    if (next === selected) break;
  }
  assert.equal(service.selectedModel(), selected);
  await go('ready', 'Backspace');
  assert.equal(report.joins, 0);
  app.hide();
  open();
  await pair();
  for (const phase of ['compose', 'questions', 'review', 'tone', 'confirmLetter']) {
    await go(phase, phase === 'confirmLetter' ? 'ArrowDown' : 'Enter');
    assert.equal(agent.read().messages.length, 0);
  }
  step = 'send';
  await key('Enter');
  await until(
    () => state().phase === 'text' && state().messages?.some((m) => m.from === 'peer'),
    28500,
  );
  const messages = (await panelState()).messages;
  assert.equal(messages.length, 2);
  assert.deepEqual(
    messages.map((m) => m.role),
    ['sender', 'peer'],
  );
  assert.ok(
    messages.every((m) => state().messages.some((s) => s.from === m.role && s.text === m.text)),
  );
  report.rtmVisibleOnBoth = true;
  assert.equal(report.compose?.length, 2);
  assert.ok(report.compose.every((r) => r.status === 200 && r.source === 'model'));
  assert.ok(report.events.includes('text-' + selected));
  await finish();
  open();
  await pair();
  await key('ArrowDown');
  await go('approved');
  assert.equal(report.joins, 0);
  report.noEarlyJoin = true;
  step = 'join';
  await key('Enter');
  await until(() => state().phase === 'room', 22500);
  const stats = () => page.evaluate(() => globalThis.getStats());
  step = 'ai-hello';
  await until(async () => agent.read().outgoing && (await stats()).audibleFrames > 6, 31000);
  let previous = await stats(),
    gap = 0;
  const quiet = (turn) =>
    until(async () => {
      const s = await stats();
      gap = previous.audibleFrames === s.audibleFrames ? gap + s.frames - previous.frames : 0;
      previous = s;
      return (
        gap >= 34 &&
        (selected !== 'minimax' ||
          report.voiceStages?.filter((e) => e.stage === 'audio_queued').length >= turn)
      );
    }, 26000);
  await quiet(1);
  report.greetingFrames = previous.audibleFrames;
  const beforeQuestion = (await panelState()).captions.filter((c) => c.role === 'peer').length;
  gap = 0;
  step = 'dialogue';
  const question = await readFile(new URL('../.private/test-ask.pcm', import.meta.url));
  try {
    await page.evaluate((v) => globalThis.speakQuestion(v), question.toString('base64'));
  } finally {
    question.fill(0);
  }
  await until(async () => {
    const { incoming, outgoing, captions } = await panelState();
    const peerLines = captions.filter((c) => c.role === 'peer');
    report.audioAfterQuestion = (await stats()).audibleFrames - report.greetingFrames;
    report.receivedQuestion = captions.some((c) => c.role === 'sender');
    report.receivedReply = peerLines.length > beforeQuestion;
    report.questionTopic = captions.some(
      (c) => c.role === 'sender' && /书|書|打招呼/u.test(c.text),
    );
    report.replyTopic = peerLines
      .slice(beforeQuestion)
      .some((c) => /书|書|读|看|开口|搭话|招手|招呼|问问/u.test(c.text));
    report.sequence = captions.map((c) => c.role);

    return (
      incoming &&
      outgoing &&
      report.receivedQuestion &&
      report.receivedReply &&
      report.audioAfterQuestion > 10
    );
  }, 37000);
  await quiet(2);
  report.answerFrames = previous.audibleFrames - report.greetingFrames;
  const captions = (await panelState()).captions;
  report.replyTopic = captions
    .filter((c) => c.role === 'peer')
    .slice(beforeQuestion)
    .some((c) => /书|書|读|看|开口|搭话|招手|招呼|问问/u.test(c.text));
  report.lost = previous.lost;
  assert.ok(report.questionTopic && report.replyTopic);
  assert.ok(report.events.includes('voice-' + selected));
  assert.ok(!report.voiceStages?.some((e) => e.event === 'minimax.turn_failed'));
  report.panelTwoWay = true;
  step = 'hangup';
  // Real glasses can release the media first and signal user intent just after.
  await page.evaluate(async () => {
    await globalThis.endMedia();
    delete globalThis.endMedia;
  });
  await closeWhip?.();
  closeWhip = undefined;
  await wait(110);
  await finish();
  await until(() => report.events.filter((s) => s === 'ended').length === 2, 3000);
  await wait(1250);
  assert.equal((await panelState()).phase, 'ended');
  assert.ok(!report.events.includes('failed'));
  report.mediaFirstCleanExit = true;
  assert.equal(removed, true);
  assert.equal(report.joins, 1);
  assert.equal(report.positions + report.captures, 0);
  report.ok = true;
} catch (e) {
  report.ok = false;
  report.step = step;
  report.reason = ['timeout', 'peer_error'].includes(e.message)
    ? e.message
    : e.code === 'ERR_ASSERTION'
      ? 'check'
      : 'unconfirmed';
} finally {
  app?.hide();
  const stop = async (fn) => {
    try {
      await fn();
    } catch {
      report.ok = false;
    }
  };
  await stop(() => joined);
  await stop(() => page?.evaluate(() => globalThis.endMedia?.()));
  await stop(() => closeWhip?.());
  await stop(() => host?.browser.close());
  await stop(() => panel?.close());
  await stop(() => agent?.close());
  await stop(() => service?.close());
  await rm(dir, { recursive: true, force: true });
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = 1;
}

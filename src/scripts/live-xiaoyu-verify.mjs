// Explicit cloud proof, two isolated roles, only a fixed test sound.
// No stage service, physical microphone, contact, real location or saved file.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { senderEnvironment } from '../mac/development.mjs';
import { personalRoot, publicSamples } from './live-public.mjs';
import { startJingyuAgora } from '../server/jingyu-main.mjs';
import { startXiaoyu } from './live-xiaoyu.mjs';
import { createPeerVoice } from '../server/voice/xiaoyu.js';
import { connectTestAudio } from './live-media.mjs';
import { openRtmHost } from '../server/voice/caption-browser.js';
import { createLensApi } from '../agent/pages/meet/api.js';

const kind = process.argv[3];
const talkFirst = process.argv[4] === '--talk-first';
if (
  process.argv.length !== (talkFirst ? 5 : 4) ||
  process.argv[2] !== '--cloud' ||
  !['letter', 'voice', 'both'].includes(kind)
)
  throw Error('use_--cloud_and_letter_voice_or_both');
const env = {
  ...(await senderEnvironment(personalRoot)),
  JINGYU_SENDER_TOKEN: randomBytes(32).toString('hex'),
  JINGYU_PEER_TOKEN: randomBytes(32).toString('hex'),
  JINGYU_BIND_LAN: '0',
  JINGYU_PORT: '0',
};
const result = {
  utc: new Date().toISOString(),
  kind,
  events: [],
  mic: false,
  hardware: false,
  profile: 'public-replay',
  geo: 'simulated',
  ai: '小屿',
};
let app,
  bot,
  lens,
  host,
  page,
  closeWhip,
  heartbeat,
  id,
  activeStage = 'startup',
  closed = true;
const sleepUntil = async (test, ms = 38000) => {
  const stop = performance.now() + ms;
  while (performance.now() < stop) {
    if (await test()) return;
    if (bot.read().phase === 'error') throw Error('peer_failure');
    await delay(160);
  }
  throw Error('timeout');
};
async function match(body = { demoPeer: 'ai' }) {
  const res = await fetch(app.origin + '/api/nearby/match', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + env.JINGYU_SENDER_TOKEN,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  assert.equal(res.status, 200);
  return res.json();
}
async function take() {
  activeStage = 'match';
  const grant = await match();
  assert.equal(grant.route, 'nearby');
  assert.equal(grant.canContact, true);
  assert.equal(grant.demoPeer, 'ai');
  assert.equal(grant.score, 76);
  assert.equal(grant.appliedThreshold, 75);
  assert.equal((await lens.nearby()).state, 'empty');
  const { current } = await lens.moment();
  assert.equal(current.hasSnapshot, false);
  assert.equal(current.place, null);
  result.score = grant.score;
  result.appliedThreshold = grant.appliedThreshold;
  return grant.matchId;
}
async function leave() {
  clearInterval(heartbeat);
  assert.equal((await lens.encounter({ action: 'end', id })).status, 'ended');
  activeStage = 'end-confirmation';
  await sleepUntil(() => bot.read().phase === 'ended', 4000);
  const s = bot.read();
  assert.equal(s.messages.length + s.captions.length, 0);
  assert.ok(!s.incoming && !s.outgoing);
  activeStage = 'check-closed-grant';
  await assert.rejects(lens.media(id));
  id = undefined;
}
const keepAlive = () => {
  heartbeat = setInterval(() => lens.encounter().catch(() => {}), 1800);
};
async function mail() {
  const matchId = await take();
  activeStage = 'prepare';
  const text = '你好！我也喜欢逛书店，你最近想读哪一本书？';
  const draft = await lens.compose({ action: 'prepare', matchId, text });
  assert.equal(draft.source, 'model');
  activeStage = 'deliver';
  const start = Date.now();
  const receipt = await lens.encounter({
    action: 'deliver',
    matchId,
    draftId: draft.draftId,
    clientId: randomUUID(),
    gesture: 'none',
  });
  id = receipt.id;
  keepAlive();
  activeStage = 'reply';
  let reply;
  await sleepUntil(async () => {
    const e = await lens.encounter();
    if (e.status === 'accepted') reply = e.messages.find((m) => m.from === 'peer');
    return !!reply;
  }, 26500);
  assert.ok(reply.text.length > 0);
  result.replyMs = Date.now() - start;
  result.bookReference = /书|读|小说|科幻|《|文学|故事/u.test(reply.text);
  const follow = { action: 'send', text: '那你更喜欢看书，还是听海？', clientId: randomUUID(), id };
  activeStage = 'followup';
  await lens.encounter(follow);
  await lens.encounter(follow);
  await sleepUntil(async () => (await lens.encounter()).messages?.length === 4);
  const confirmed = await lens.encounter();
  assert.deepEqual(
    confirmed.messages.map((x) => x.from),
    ['sender', 'peer', 'sender', 'peer'],
  );
  assert.ok(confirmed.messages[3]?.text);
  await sleepUntil(() => bot.read().messages.length === 4);
  result.verifiedRtmReplies = 2;
  assert.equal(result.bookReference, true);
  result.duplicateSuppressed = true;
  activeStage = 'end-letter';
  await leave();
}
async function voice() {
  const matchId = await take();
  activeStage = 'invite';
  const started = Date.now();
  const call = await lens.encounter({ action: 'invite', kind: 'voice', matchId });
  id = call.id;
  keepAlive();
  activeStage = 'answer';
  await sleepUntil(async () => (await lens.encounter()).status === 'accepted');
  result.acceptMs = Date.now() - started;
  activeStage = 'whip';
  const sender = (await lens.media(id)).connection;
  host = await openRtmHost(env.CAPTION_CHROME_PATH || undefined);
  page = await host.browser.newPage();
  closeWhip = await connectTestAudio({
    page,
    host,
    reservation: { whip: sender },
    transport: 'whip',
    result,
  });
  const stats = () => page.evaluate(() => globalThis.getStats());
  activeStage = 'opening';
  await sleepUntil(() => bot.read().phase === 'voice');
  let before = await stats();
  const completedSpeech = () =>
    result.voiceStages?.filter((s) => s.stage === 'audio_queued').length ?? 0;
  const hasQueued = (n) => result.selected !== 'minimax' || completedSpeech() >= n;
  if (!talkFirst) {
    await sleepUntil(async () => bot.read().outgoing && (await stats()).audibleFrames >= 7, 28000);
    result.greeting = true;
    result.greetMs = Date.now() - started;
    // Wait for a quiet gap at the receiving end. Audio going back down the
    // room cannot count as a reply to a question that has yet to be sent.
    let quiet = 0;
    before = await stats();
    await sleepUntil(async () => {
      const s = await stats();
      quiet = s.audibleFrames === before.audibleFrames ? quiet + s.frames - before.frames : 0;
      before = s;
      return quiet > 22 && hasQueued(1);
    }, 21500);
  }
  const clip = await readFile(
    new URL(
      process.env.JINGYU_TEST_CONCISE === '1'
        ? '../.private/test-ask.pcm'
        : '../.private/test-bookstore.pcm',
      import.meta.url,
    ),
  );
  result.input = process.env.JINGYU_TEST_CONCISE === '1' ? 'fixed-ask' : 'fixed-bookstore';
  activeStage = 'question';
  try {
    await page.evaluate((v) => globalThis.speakQuestion(v), clip.toString('base64'));
  } finally {
    clip.fill(0);
  }
  await sleepUntil(
    () => bot.read().incoming && bot.read().captions.some((c) => c.role === 'sender'),
  );
  activeStage = 'reply-audio';
  await sleepUntil(async () => {
    const caps = bot.read().captions;
    const q = caps.findIndex((c) => c.role === 'sender');
    return (
      q >= 0 &&
      caps.slice(q + 1).some((c) => c.role === 'peer') &&
      (await stats()).audibleFrames - before.audibleFrames > 10
    );
  });
  let last = await stats(),
    quietAfterAnswer = 0;
  await sleepUntil(async () => {
    const row = await stats();
    quietAfterAnswer =
      row.audibleFrames === last.audibleFrames ? quietAfterAnswer + row.frames - last.frames : 0;
    last = row;
    return quietAfterAnswer >= 23 && hasQueued(talkFirst ? 1 : 2);
  }, 34000);
  const heard = bot.read().captions;
  result.recognizedTopic = heard.some((c) => c.role === 'sender' && /书|書|打招呼/u.test(c.text));
  result.peerAnsweredTopic = heard
    .slice(heard.findIndex((c) => c.role === 'sender') + 1)
    .some((c) => c.role === 'peer' && /书|書|读|看|打招呼|开口|搭话|招手|招呼|问问/u.test(c.text));
  const end = await stats();
  result.receivedFrames = end.audibleFrames - before.audibleFrames;
  result.lost = end.lost;
  result.voiceActivity = bot.read().incoming && bot.read().outgoing;
  result.questionAndAnswer = true;
  assert.equal(end.connected, true);
  if (result.selected === 'minimax') {
    result.queuedTurns = completedSpeech();
    assert.equal(result.queuedTurns, talkFirst ? 1 : 2);
    assert.ok(!result.voiceStages.some((s) => s.event === 'minimax.turn_failed'));
  }
  assert.ok(result.voiceActivity);
  assert.ok(result.recognizedTopic && result.peerAnsweredTopic);
  activeStage = 'end-voice';
  await leave();
}
try {
  app = await startJingyuAgora({
    env,
    publicReplay: await publicSamples(),
    snapshotOnMatch: true,
    demoPeer: true,
    detector: null,
  });
  lens = createLensApi({
    url: app.origin,
    authorization: 'Bearer ' + env.JINGYU_SENDER_TOKEN,
    role: 'sender',
    synthetic: false,
  });
  assert.equal((await lens.profile()).demoPeer, 'ai');
  await lens.save({ preference: 'feminine', threshold: 30 });
  assert.equal((await match()).state, 'empty');
  const selected = process.env.JINGYU_TEST_MODEL ?? 'gemini-live';
  assert.ok(['minimax', 'gemini-live'].includes(selected));
  assert.equal((await lens.setVoiceModel(selected)).selected, selected);
  result.selected = selected;
  assert.equal(app.selectedModel(), selected);
  activeStage = 'enable';
  const peerVoice = createPeerVoice(env, {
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
        (result.voiceStages ??= []).push({
          event,
          stage,
          code,
          elapsedMs: Date.now() - Date.parse(result.utc),
        });
      }
    },
  });
  bot = await startXiaoyu({
    voice: peerVoice,
    selectedModel: app.selectedModel,
    origin: app.origin,
    env,
    report: (step) => result.events.push(step),
  });
  await bot.setEnabled(false);
  assert.equal((await match()).state, 'empty');
  await bot.setEnabled(true);
  result.offBlocksMatch = true;
  if (kind !== 'voice') await mail();
  if (kind !== 'letter') await voice();
  await bot.setEnabled(false);
  assert.equal((await match()).state, 'empty');
  if (kind !== 'voice') assert.ok(result.events.includes('text-' + selected));
  if (kind !== 'letter') assert.ok(result.events.includes('voice-' + selected));
  result.cleared = true;
  result.ok = true;
} catch (e) {
  result.stage = activeStage;
  result.ok = false;
  if (page) {
    try {
      const { connected, subscribed, frames, audibleFrames, packets, lost } = await page.evaluate(
        () => globalThis.getStats(),
      );
      result.diag = { connected, subscribed, frames, audibleFrames, packets, lost };
    } catch {}
  }
  result.reason =
    [
      'peer_failure',
      'timeout',
      'demo_peer_unavailable',
      'peer_request_failed',
      'unavailable',
      'service',
      'delivery_unavailable',
      'not_ready',
      'offline',
      'expired',
      'cancelled',
      'rtm_unavailable',
      'rtm_unconfirmed',
      'busy',
      'compose_unavailable',
      'compose_timeout',
      'media_unavailable',
      'invariant',
      'ERR_ASSERTION',
    ].find((code) => code === e.message || code === e.code) ?? 'not_confirmed';
  const line = e.stack?.match(/live-xiaoyu-verify\.mjs:(\d+):\d+/u)?.[1];
  if (line) result.failedAt = Number(line);
} finally {
  clearInterval(heartbeat);
  const settle = async (f) => {
    try {
      await f();
    } catch {
      closed = false;
    }
  };
  if (id)
    await settle(async () => {
      const active = await lens.encounter();
      if (active.id === id && ['pending', 'accepted', 'unread'].includes(active.status))
        await lens.encounter({ action: 'end', id });
    });
  await settle(() => page?.evaluate(() => globalThis.endMedia?.()));
  await settle(() => closeWhip?.());
  await settle(() => host?.browser.close());
  await settle(() => bot?.close());
  await settle(() => app?.close());
  result.closed = closed;
  result.ok = result.ok && closed;
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

// Only short-lived lab identities. Same server, sender API and peer gateway as
// the Wi-Fi release. The media source is a local fixed sentence, never a mic.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createLensApi } from '../src/agent/pages/meet/api.js';
import { stageGateway } from '../src/mac/stage-gateway.mjs';
import { readPrivateFile } from '../src/mac/development.mjs';
import { publicSamples } from '../src/scripts/live-public.mjs';
import { connectTestAudio } from '../src/scripts/live-media.mjs';
import { token } from '../src/scripts/stage/device.mjs';
import { startJingyuAgora } from '../src/server/jingyu-main.mjs';
import { openRtmHost } from '../src/server/voice/caption-browser.js';

if (process.argv.length !== 3 || process.argv[2] !== '--cloud')
  throw Error('explicit --cloud required');
process.umask(0o077);
const local = (name) => fileURLToPath(new URL('../src/.private/' + name, import.meta.url));
const env = {
  ...parseEnv(await readPrivateFile(local('v03/services.env'), 65536)),
  JINGYU_SENDER_TOKEN: token(),
  JINGYU_PEER_TOKEN: token(),
  JINGYU_BIND_LAN: '0',
  JINGYU_PORT: '0',
};
const sample = await readFile(local('test-letter.pcm'));
assert.ok(!(sample.length % 2) && sample.length >= 24000 && sample.length <= 480000);
const page = { ended: 0 };
const presence = '/api/nearby/presence',
  current = '/api/nearby/current',
  chat = '/api/encounter',
  media = chat + '/media';
const available = { online: true, visible: true, frequencyHz: 51.6 };
const report = {
  utc: new Date().toISOString(),
  mic: false,
  hardware: false,
  stageWearable: true,
  stageLocal: false,
  profile: 'ephemeral',
};
let app,
  gateway,
  refresh,
  readBoth,
  host,
  other,
  sender,
  peer,
  release,
  step = 'startup';
const second = (path, body) =>
  gateway.request(
    page,
    1,
    path,
    body,
    body === undefined ? undefined : gateway.admission(page, 1, path),
  );
try {
  app = await startJingyuAgora({
    env,
    publicReplay: await publicSamples(),
    stageWearable: true,
    detector: null,
    log: () => {},
  });
  const api = createLensApi({
    url: app.origin,
    role: 'sender',
    synthetic: false,
    authorization: 'Bearer ' + env.JINGYU_SENDER_TOKEN,
  });
  gateway = stageGateway({ origin: app.origin, peerToken: env.JINGYU_PEER_TOKEN, mode: 'agora' });
  step = 'profiles';
  await api.save({ preference: 'any' });
  await second(presence, available);
  refresh = setInterval(
    () =>
      second(presence, available).catch(() => {
        report.heartbeatFailure = true;
      }),
    3000,
  );
  await second('/api/whale', { preference: 'any' });
  await second(chat + '/receiving', { enabled: true });
  async function pair() {
    const first = await api.nearby();
    assert.equal(first.state, 'found');
    assert.equal(first.canContact, false);
    assert.equal((await second(current)).state, 'empty');
    const match = await api.confirmNearby(first.matchId);
    assert.equal(match.canContact, true);
    assert.equal((await second(current)).matchId, match.matchId);
    return match.matchId;
  }
  if (process.env.JINGYU_PAIR_ONLY !== 'voice') {
    step = 'text-match';
    const matchId = await pair();
    step = 'text-review';
    const text = '展位 A2026，方便加个微信聊聊这本书吗？',
      reply = '我在看一本关于海洋的书。';
    const draft = await api.compose({ matchId, action: 'prepare', text });
    assert.equal(draft.rating, 'unrated');
    report.verbatim = true;
    step = 'text-delivery';
    const sent = await api.encounter({
      action: 'deliver',
      matchId,
      draftId: draft.draftId,
      clientId: randomUUID(),
      gesture: 'none',
    });
    const received = await second(chat);
    assert.equal(received.id, sent.id);
    assert.equal(received.mode, 'agora');
    assert.equal(received.status, 'unread');
    assert.ok(!JSON.stringify(received).includes(text));
    report.unreadHidden = true;
    step = 'text-accept';
    const receivedLetter = await second(chat, { action: 'accept', id: sent.id });
    assert.equal(receivedLetter.messages[0].text, text);
    report.received = true;
    step = 'text-return';
    await second(chat, { action: 'send', id: sent.id, text: reply, clientId: randomUUID() });
    assert.equal((await api.encounter()).messages.at(-1).text, reply);
    report.reply = true;
    await second(chat, { action: 'end', id: sent.id });
    assert.equal((await second(current)).state, 'empty');
  }
  step = 'voice-match';
  const matchId = await pair();
  step = 'voice-invite';
  const { id } = await api.encounter({ action: 'invite', kind: 'voice', matchId });
  const invitation = await second(chat);
  assert.equal(invitation.status, 'pending');
  assert.equal(invitation.mode, 'agora');
  await assert.rejects(api.media(id));
  report.beforeConsentBlocked = true;
  step = 'voice-accept';
  assert.equal((await second(chat, { action: 'accept', id })).status, 'accepted');
  // Active lenses keep the encounter and the peer's window lease alive separately.
  report.readBoth = 0;
  const long = process.env.JINGYU_TEST_LONG === '1';
  const acceptedAt = Date.now();
  let outstanding = Promise.resolve();
  readBoth = setInterval(() => {
    outstanding = outstanding
      .then(async () => {
        if (long) {
          assert.equal((await api.currentNearby(undefined, matchId)).matchId, matchId);
          assert.equal((await second(current)).matchId, matchId);
        }
        const pair = await Promise.all([api.encounter(), second(chat)]);
        assert.ok(pair.every((f) => f.id === id && f.status === 'accepted'));
        report.readBoth++;
      })
      .catch(() => {
        report.heartbeatFailure = true;
      });
  }, 1800);
  step = 'voice-grant';
  const b = await second(media, { id }),
    a = (await api.media(id)).connection;
  if (!a || !b || a.channel !== b.channel || a.uid === b.uid) throw Error('room');
  report.separateGrants = true;
  host = await openRtmHost(env.CAPTION_CHROME_PATH || undefined);
  sender = await host.browser.newPage();
  other = await openRtmHost(env.CAPTION_CHROME_PATH || undefined);
  peer = await other.browser.newPage();
  if (long) await peer.exposeFunction('refreshPeerMedia', async () => {
    const next = await second(media, { id });
    assert.equal(next.channel, b.channel);
    assert.equal(next.uid, b.uid);
    assert.notEqual(next.token, b.token);
    return next.token;
  });
  step = 'rtc-peer';
  await connectTestAudio({
    host: other,
    page: peer,
    reservation: { rtm: { ...b, userId: b.uid, agentUserId: a.uid } },
    transport: 'rtc',
    result: report,
  });
  step = 'whip-sender';
  release = await connectTestAudio({
    host,
    page: sender,
    reservation: { whip: a },
    transport: 'whip',
    result: report,
  });
  async function speak(from, to) {
    const before = await to.evaluate(() => globalThis.getStats());
    await from.evaluate((data) => globalThis.speakQuestion(data), sample.toString('base64'));
    await delay(sample.length / 48 + 1450);
    const after = await to.evaluate(() => globalThis.getStats());
    return after.audibleFrames - before.audibleFrames;
  }
  step = 'audio-forward';
  report.heardAtPeer = await speak(sender, peer);
  step = 'audio-return';
  report.heardAtSender = await speak(peer, sender);
  if (long) {
    step = 'long-call';
    await delay(Math.max(0, acceptedAt + 97000 - Date.now()));
    report.renewed = (await peer.evaluate(() => globalThis.getStats())).renewed;
    report.elapsed = Date.now() - acceptedAt;
    report.latePeer = await speak(sender, peer);
    report.lateSender = await speak(peer, sender);
    assert.ok(report.renewed && report.latePeer >= 7 && report.lateSender >= 7);
  }
  step = 'end';
  clearInterval(readBoth);
  await outstanding;
  await api.encounter({ id, action: 'end' });
  await assert.rejects(api.media(id));
  assert.equal((await second(current)).state, 'empty');
  report.retired = true;
  report.ok = report.heardAtPeer >= 7 && report.heardAtSender >= 7 && !report.heartbeatFailure;
} catch (error) {
  report.ok = false;
  report.failure = step;
  if (/^[a-z_]{3,36}$/.test(error.message)) report.cause = error.message;
  if (Number.isInteger(error.status)) report.status = error.status;
} finally {
  clearInterval(refresh);
  clearInterval(readBoth);
  await Promise.allSettled(
    [sender, peer].filter(Boolean).map((p) => p.evaluate(() => globalThis.endMedia?.())),
  );
  for (const stop of [
    () => release?.(),
    () => other?.browser.close(),
    () => host?.browser.close(),
    () => gateway?.close(),
    () => app?.close(),
  ]) {
    try {
      await stop();
    } catch {
      report.ok = false;
      report.shutdownError = true;
    }
  }
  sample.fill(0);
  report.closed = !app?.server.listening;
  console.log(JSON.stringify(report));
  if (!report.ok || !report.closed) process.exitCode = 1;
}

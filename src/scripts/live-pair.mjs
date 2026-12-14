// Explicit real-network acceptance check with two *temporary* endpoints.
// All positions and choices belong to this process, never either device.
// No notification service, microphone, wearer photos or real recipients.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createLensApi } from '../agent/pages/meet/api.js';
import { senderEnvironment } from '../mac/development.mjs';
import { startAgoraPeer } from '../mac/host.mjs';
import { startJingyuAgora } from '../server/jingyu-main.mjs';
import { openRtmHost } from '../server/voice/caption-browser.js';
import { connectTestAudio } from './live-media.mjs';
import { publicSamples, personalRoot } from './live-public.mjs';

const [flag, kind, path] = process.argv.slice(2);
if (
  flag !== '--cloud' ||
  !['letter', 'voice'].includes(kind) ||
  process.argv.length !== (kind === 'letter' ? 4 : 5)
)
  throw Error('expected_--cloud_letter_or_voice_with_test_pcm');
const sample = kind === 'voice' ? await readFile(path) : null;
if (sample && (sample.length % 2 || sample.length < 24000 || sample.length > 480000))
  throw Error('invalid_pcm');
const env = {
  ...(await senderEnvironment(personalRoot)),
  JINGYU_SENDER_TOKEN: randomBytes(32).toString('hex'),
  JINGYU_PEER_TOKEN: randomBytes(32).toString('hex'),
  JINGYU_PORT: '0',
  JINGYU_BIND_LAN: '0',
};
delete env.JINGYU_API_ORIGIN;
const result = {
  utc: new Date().toISOString(),
  kind,
  source: 'public-replay',
  position: 'test-fixture',
  devices: false,
  mic: false,
  temporaryUsers: 2,
};
let service,
  receiver,
  lens,
  step = 'startup',
  timer,
  heartbeat,
  mediaClose,
  active,
  phaseError,
  refreshing;
const hosts = [],
  pages = [];
const requireOK = (v) => {
  if (!v) throw Error('invariant');
};
async function peer(body, route = '/api/encounter', status = 200) {
  const res = await fetch(receiver.peer + route, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-jingyu-view': '1', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(12500),
    redirect: 'error',
  });
  const reply = await res.json();
  if (res.status !== status) {
    result.status = res.status;
    throw Error(
      typeof reply.error === 'string' && /^[a-z_]{1,50}$/.test(reply.error)
        ? reply.error
        : 'peer_http',
    );
  }
  return reply;
}
async function fix() {
  const observation = (longitude) => ({
    position: { latitude: 0, longitude, accuracy: 4, timestamp: Date.now() },
  });
  await Promise.all([
    lens.position(observation(0)),
    peer(observation(0.0001), '/api/nearby/position'),
  ]);
}
async function showConsent() {
  step = 'profiles';
  const profiles = await Promise.all([lens.profile(), peer(undefined, '/api/whale')]);
  requireOK(
    profiles.every(
      (p) =>
        p.ready &&
        p.source === 'public-replay' &&
        p.settings.preference === null &&
        p.settings.threshold === 75,
    ),
  );
  await lens.save({ preference: 'any' });
  await peer({ preference: 'any' }, '/api/whale');
  step = 'position';
  await fix();
  requireOK((await lens.nearby()).state === 'empty');
  await peer({ enabled: true }, '/api/encounter/receiving');
  const hit = await lens.nearby();
  requireOK(
    hit.route === 'nearby' && hit.canContact && hit.score === 76 && hit.appliedThreshold === 75,
  );
  result.verifiedOptIn = true;
  result.score = hit.score;
  result.appliedThreshold = hit.appliedThreshold;
  timer = setInterval(() => {
    if (!refreshing)
      refreshing = fix()
        .catch(() => {
          phaseError = true;
        })
        .finally(() => {
          refreshing = null;
        });
  }, 12000);
  return hit;
}

async function letter({ matchId }) {
  step = 'suggest';
  const suggestions = await lens.compose({ action: 'suggest', matchId });
  requireOK(suggestions.source === 'model' && suggestions.questions?.length === 3);
  result.openers = 3;
  step = 'prepare';
  const text = '你好，最近有读到什么有意思的书吗？';
  const draft = await lens.compose({ action: 'prepare', matchId, text });
  requireOK(draft.source === 'model' && ['friendly', 'caution'].includes(draft.rating));
  result.modelRated = true;
  step = 'deliver';
  const clientId = randomUUID();
  const sent = await lens.encounter({
    action: 'deliver',
    matchId,
    draftId: draft.draftId,
    clientId,
    gesture: 'none',
  });
  active = sent.id;
  const before = await peer();
  requireOK(
    before.status === 'unread' &&
      before.id === active &&
      before.messages.length === 0 &&
      before.preview?.rating === draft.rating &&
      !JSON.stringify(before).includes(text),
  );
  result.hiddenUntilAccepted = true;
  step = 'accept';
  const receipt = await peer({ action: 'accept', id: active });
  requireOK(
    receipt.status === 'accepted' &&
      receipt.messages?.length === 1 &&
      receipt.messages[0].text === text,
  );
  result.readOriginal = true;
  step = 'reply';
  const reply = '你好，我最近在看科幻小说。';
  await peer({ action: 'send', text: reply, id: active, clientId: randomUUID() });
  requireOK((await lens.encounter()).messages?.[1]?.text === reply);
  const more = '我也喜欢科幻小说。';
  const body = { action: 'send', id: active, text: more, clientId: randomUUID() };
  await lens.encounter(body);
  await lens.encounter(body);
  const after = await peer();
  requireOK(after.messages?.length === 3 && after.messages.at(-1).text === more);
  result.twoWay = true;
  result.duplicateSuppressed = true;
}

async function voice({ matchId }) {
  step = 'invite';
  const offer = await lens.encounter({ action: 'invite', matchId, kind: 'voice' });
  active = offer.id;
  const inbound = await peer();
  requireOK(inbound.id === active && inbound.status === 'pending');
  const route = '/api/encounter/media';
  step = 'blocked-before-accept';
  await peer({ id: active }, route, 403);
  result.noEarlyMedia = true;
  step = 'voice-accept';
  requireOK((await peer({ action: 'accept', id: active })).status === 'accepted');
  heartbeat = setInterval(() => {
    void Promise.all([lens.encounter(), peer()])
      .then((all) => {
        if (!all.every((e) => e.status === 'accepted' && e.id === active)) phaseError = true;
      })
      .catch(() => {
        phaseError = true;
      });
  }, 3200);
  step = 'media';
  const a = (await lens.media(active)).connection;
  const b = await peer({ id: active }, route);
  requireOK(
    a.channel === b.channel && a.uid.startsWith('aiui-') && b.uid === 'agent-' + a.uid.slice(5),
  );
  result.sameRoom = true;
  const room = async (transport, reservation) => {
    step = transport;
    const host = await openRtmHost(env.CAPTION_CHROME_PATH || undefined);
    hosts.push(host);
    const page = await host.browser.newPage();
    pages.push(page);
    const cleanup = await connectTestAudio({ page, host, transport, reservation, result });
    if (cleanup) mediaClose = cleanup;
    return page;
  };
  const mac = await room('rtc', { rtm: { ...b, userId: b.uid, agentUserId: a.uid } });
  const sender = await room('whip', { whip: a });
  async function probe(from, to) {
    const stats = () => to.evaluate(() => globalThis.getStats());
    const before = await stats();
    await from.evaluate((s) => globalThis.speakQuestion(s), sample.toString('base64'));
    await delay(sample.length / 48 + 1550);
    const end = await stats();
    requireOK(end.connected && end.subscribed && end.audibleFrames - before.audibleFrames >= 7);
    return end.audibleFrames - before.audibleFrames;
  }
  step = 'forward';
  result.macFrames = await probe(sender, mac);
  step = 'return';
  result.senderFrames = await probe(mac, sender);
  step = 'renew';
  const next = (await lens.media(active)).connection;
  const other = await peer({ id: active }, route);
  requireOK(
    next.channel === a.channel &&
      next.uid === a.uid &&
      other.uid === b.uid &&
      other.channel === b.channel,
  );
  result.renewalVerified = true;
  clearInterval(heartbeat);
}

try {
  service = await startJingyuAgora({ env, publicReplay: await publicSamples(), detector: null });
  receiver = await startAgoraPeer({ origin: service.origin, peerToken: env.JINGYU_PEER_TOKEN });
  lens = createLensApi({
    url: service.origin,
    authorization: 'Bearer ' + env.JINGYU_SENDER_TOKEN,
    role: 'sender',
    synthetic: false,
  });
  const hit = await showConsent();
  if (kind === 'letter') await letter(hit);
  else await voice(hit);
  step = 'end';
  const id = active;
  requireOK((await lens.encounter({ action: 'end', id })).status === 'ended');
  active = null;
  requireOK((await peer()).status === 'ended');
  if (kind === 'voice') await peer({ id }, '/api/encounter/media', 403);
  result.ok = !phaseError;
} catch (e) {
  result.ok = false;
  result.stage = step;
  result.reason = /^[a-z_]{1,50}$/.test(e.message) ? e.message : 'check_failed';
} finally {
  clearInterval(timer);
  clearInterval(heartbeat);
  await refreshing;
  const settle = async (fn) => {
    try {
      await fn();
    } catch {
      result.cleanupFailed = true;
    }
  };
  if (active) await settle(() => lens.encounter({ action: 'end', id: active }));
  for (const page of pages) await settle(() => page.evaluate(() => globalThis.endMedia?.()));
  if (mediaClose) await settle(mediaClose);
  for (const h of hosts) await settle(() => h.browser.close());
  if (receiver) {
    await settle(() => peer({ enabled: false }, '/api/encounter/receiving'));
    await settle(() => peer({ position: null }, '/api/nearby/position'));
  }
  if (lens) await settle(() => lens.position({ position: null }));
  await settle(() => receiver?.close());
  await settle(() => service?.close());
  sample?.fill(0);
  result.closed = !result.cleanupFailed;
  result.ok = result.ok && result.closed && !phaseError;
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

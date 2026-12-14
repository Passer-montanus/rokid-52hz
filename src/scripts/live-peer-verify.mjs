// Two temporary accounts owned by this process. No address book, persisted
// profile, real-world recipient or permission to send a message to a person.
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createAgoraTransport } from '../server/encounter-agora.mjs';
import { openRtmHost } from '../server/voice/caption-browser.js';
import { connectTestAudio } from './live-media.mjs';

if (process.argv.length !== 4 || process.argv[2] !== '--cloud') {
  console.error(
    '用法 node scripts/live-peer-verify.mjs --cloud <非私人 24 kHz 单声道 PCM16LE 音频>',
  );
  process.exit(2);
}
const config = new URL('../.private/jingyu.env', import.meta.url);
const info = lstatSync(config);
if (!info.isFile() || info.mode & 0o077) throw Error('private_config_required');
const env = parseEnv(readFileSync(config, 'utf8'));
const sample = readFileSync(process.argv[3]);
if (sample.length % 2 || sample.length < 24000 || sample.length > 480000)
  throw Error('invalid_sample');
const bridge = createAgoraTransport({ env });
const result = {
  utc: new Date().toISOString(),
  client: '2 temporary local clients',
  mic: false,
  rtm: [],
};
let step, id, host, other, sender, peer, cleanup;
async function send(from, frame) {
  step = from + '-' + frame.action;
  const yes = await bridge.exchange({
    from,
    frame: { ...frame, id },
    signal: AbortSignal.timeout(18000),
  });
  if (!yes) throw Error('rtm_not_received');
  result.rtm.push(step);
}
async function open(kind) {
  id = randomUUID();
  await send('sender', { action: 'invite', kind, from: '小鲸0000', expiresAt: Date.now() + 45000 });
  await send('peer', { action: 'accept' });
}
async function end() {
  await send('peer', { action: 'end' });
  bridge.retire(id);
}
try {
  await open('text');
  await send('sender', {
    action: 'send',
    from: 'sender',
    clientId: randomUUID(),
    text: '鲸遇连接检查',
  });
  await send('peer', { action: 'send', from: 'peer', clientId: randomUUID(), text: '收到' });
  await end();
  await open('voice');
  step = 'media-authorization';
  const expiresAt = Date.now() + 80000;
  const a = bridge.media({ id, role: 'sender', expiresAt }).connection;
  const b = bridge.media({ id, role: 'peer', expiresAt });
  if (!a || a.channel !== b.channel || a.uid === b.uid) throw Error('wrong_room');
  host = await openRtmHost(env.CAPTION_CHROME_PATH || undefined);
  sender = await host.browser.newPage();
  other = await openRtmHost(env.CAPTION_CHROME_PATH || undefined);
  peer = await other.browser.newPage();
  async function enterRtc() {
    step = 'peer-rtc';
    await connectTestAudio({
      page: peer,
      host: other,
      reservation: { rtm: { ...b, userId: b.uid, agentUserId: a.uid } },
      transport: 'rtc',
      result,
    });
  }
  async function enterWhip() {
    step = 'sender-whip';
    cleanup = await connectTestAudio({
      page: sender,
      host,
      reservation: { whip: a },
      transport: 'whip',
      result,
    });
  }
  result.first = process.env.JINGYU_SENDER_FIRST === '1' ? 'sender' : 'peer';
  if (result.first === 'sender') {
    await enterWhip();
    await enterRtc();
  } else {
    await enterRtc();
    await enterWhip();
  }
  async function speak(from, to) {
    const before = await to.evaluate(() => globalThis.getStats());
    await from.evaluate((value) => globalThis.speakQuestion(value), sample.toString('base64'));
    await delay(sample.length / 48 + 1400);
    const after = await to.evaluate(() => globalThis.getStats());
    return { ...after, nonSilent: after.audibleFrames - before.audibleFrames };
  }
  step = 'audio-forward';
  result.atPeer = await speak(sender, peer);
  step = 'audio-return';
  result.atSender = await speak(peer, sender);
  result.peerPublishedBytes = (await peer.evaluate(() => globalThis.getStats())).sendBytes;
  await end();
  result.ok = result.atPeer.nonSilent >= 7 && result.atSender.nonSilent >= 7;
} catch {
  result.stage = step;
  result.ok = false;
} finally {
  await Promise.allSettled(
    [sender, peer].filter(Boolean).map((p) => p.evaluate(() => globalThis.endMedia?.())),
  );
  await cleanup?.();
  await other?.browser.close().catch(() => {
    result.ok = false;
  });
  await host?.browser.close().catch(() => {
    result.ok = false;
  });
  await bridge.close().catch(() => {
    result.ok = false;
  });
  sample.fill(0);
  result.closed = !bridge.connected();
  console.log(JSON.stringify(result));
  if (!result.ok || !result.closed) process.exitCode = 1;
}

// Explicit optical-input acceptance test for the voice stack. The only
// possible visual payload is a small, generated two-color decoder test card.
// There is no access to a personal profile, photo path, microphone or camera.
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { senderEnvironment } from '../mac/development.mjs';
import { createJingyuSpeech } from '../server/jingyu-speech.mjs';
import { createMoment } from '../server/jingyu-moment.mjs';
import { openRtmHost } from '../server/voice/caption-browser.js';
import { voiceAction } from '../server/voice/encounter-live.js';
import { connectTestAudio } from './live-media.mjs';
import { personalRoot } from './live-public.mjs';

if (
  process.argv[2] !== '--cloud' ||
  !(process.argv.length === 3 || (process.argv.length === 4 && process.argv[3] === '--alternate'))
)
  throw Error('explicit_cloud_required');
const alternate = process.argv[3] === '--alternate';
// The palette and the expected answer stay in this evaluator, outside the
// speech session. Neither names of colors nor directions enter its prompt.
const palette = alternate
  ? [
      [0, 255, 0],
      [255, 255, 0],
    ]
  : [
      [255, 0, 0],
      [0, 0, 255],
    ];
const expected = alternate ? [/[绿綠]|green/i, /[黄黃]|yellow/i] : [/[红紅]|red/i, /[蓝藍]|blue/i];

function correctSides(text) {
  const left = text.match(/(?:左|left)[^右]{0,15}/i)?.[0] ?? '';
  const right = text.match(/(?:右|right)[^左]{0,15}/i)?.[0] ?? '';
  return expected[0].test(left) && expected[1].test(right);
}

function card() {
  function chunk(tag, data) {
    const block = Buffer.alloc(data.length + 12);
    block.writeUInt32BE(data.length);
    block.write(tag, 4);
    data.copy(block, 8);
    block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
    return block;
  }
  const w = 512,
    h = 320;
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w);
  head.writeUInt32BE(h, 4);
  head[8] = 8;
  head[9] = 2;
  const data = Buffer.alloc((3 * w + 1) * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) data.set(palette[x < w / 2 ? 0 : 1], (w * 3 + 1) * y + 1 + x * 3);
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(data)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
const sample = await readFile(new URL('../.private/test-snapshot.pcm', import.meta.url));
if (sample.length < 24000 || sample.length > 240000 || sample.length % 2)
  throw Error('invalid_clip');
const env = {
  ...(await senderEnvironment(personalRoot)),
  JINGYU_ASSISTANT: 'gemini-live',
  JINGYU_PUBLIC_REPLAY: '1',
};
const token = randomBytes(32).toString('hex');
const matchId = randomUUID();
const moment = createMoment({
  matchId,
  route: 'personal',
  at: Date.now(),
  place: null,
  score: 86,
  appliedThreshold: 75,
  snapshot: card(),
});
const result = {
  utc: new Date().toISOString(),
  mic: false,
  image: 'generated-color-bars',
  palette: alternate ? 'green-yellow' : 'red-blue',
  photos: false,
  provider: 'gemini-live',
  sent: 0,
};
let lease = moment.grant,
  snapshotCopy,
  sessionId,
  browser,
  page,
  cleanup,
  renew,
  stage = 'connect',
  sentAt,
  afterFrames = 0;
const speech = createJingyuSpeech({
  settings: { token },
  origins: [],
  scope: (purpose) => (purpose === 'assistant' ? lease : undefined),
  env,
  moment: {
    context: (g) => (g === lease ? moment.context() : null),
    snapshot(g) {
      if (g !== lease) return null;
      const shot = moment.snapshot();
      snapshotCopy = shot.bytes;
      return shot;
    },
    command() {
      throw Error('no_actions_in_test');
    },
  },
  log(event) {
    if (event === 'assistant.snapshot_sent') {
      result.sent++;
      sentAt = Date.now();
    }
    if (event === 'assistant.command_failed') result.failedAction = true;
    if (event === 'live.failed') result.disconnected = true;
  },
});
const server = createServer((req, res) => {
  const reply = (status, body) =>
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  speech.handle(req, res, reply).catch((e) => reply(e.status || 500, { error: 'voice' }));
});
async function post(verb) {
  const origin = 'http://127.0.0.1:' + server.address().port;
  const path = verb ? '/' + sessionId + '/' + verb : '';
  const r = await fetch(origin + '/voice/sessions' + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'X-Jingyu-Moment': matchId },
    redirect: 'error',
    signal: AbortSignal.timeout(23000),
  });
  if (!r.ok) {
    result.http = r.status;
    throw Error('voice_http');
  }
  return r.json();
}
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const reservation = await post();
  sessionId = reservation.id;
  renew = setInterval(
    () =>
      void post('renew').catch(() => {
        result.renewFailed = true;
      }),
    10000,
  );
  const host = await openRtmHost(env.CAPTION_CHROME_PATH || undefined);
  browser = host.browser;
  page = await browser.newPage();
  stage = 'whip';
  cleanup = await connectTestAudio({ page, host, reservation, transport: 'whip', result });
  stage = 'start';
  result.running = (await post('start')).agent === 'running';
  await delay(800);
  if (result.sent || snapshotCopy) throw Error('unexpected_prior_image');
  const measure = () => page.evaluate(() => globalThis.getStats());
  const t0 = Date.now();
  await page.evaluate((value) => globalThis.speakQuestion(value), sample.toString('base64'));
  stage = 'command';
  let after = 0,
    startFrames;
  while (Date.now() - t0 < 35500) {
    const frame = await post('captions?after=' + after);
    after = frame.revision;
    const metrics = await measure();
    const questions = frame.messages.filter(
      (m) => m.role === 'user' && m.status === 'final' && !m.interrupted,
    );
    if (questions.some((m) => voiceAction(m.text) === 'snapshot')) result.authorized = true;
    const lines = frame.messages.filter(
      (m) =>
        m.role === 'assistant' &&
        m.status === 'final' &&
        !m.interrupted &&
        !m.id.startsWith('receipt:'),
    );
    result.turns = lines.length;
    if (sentAt) {
      stage = 'response';
      startFrames ??= metrics.audibleFrames;
      afterFrames = metrics.audibleFrames - startFrames;
      result.colors = lines.some((m) => expected.every((p) => p.test(m.text)));
      result.sides = lines.some((m) => correctSides(m.text));
      if (result.sides && afterFrames >= 7) break;
    }
    if (process.env.JINGYU_CHECK_PROGRESS === '1')
      console.error(
        Date.now() - t0,
        frame.status,
        frame.messages.map((x) => [x.role, x.status, x.text.length]),
        result.sent,
        afterFrames,
      );
    if (result.failedAction || frame.status === 'failed') break;
  }
  result.copyCleared = !!snapshotCopy && snapshotCopy.every((b) => b === 0);
  result.framesAfterImage = afterFrames;
  result.ok = !!(
    result.authorized &&
    result.running &&
    result.copyCleared &&
    result.sent === 1 &&
    result.colors &&
    result.sides &&
    afterFrames >= 7 &&
    !result.disconnected &&
    !result.renewFailed
  );
} catch {
  result.stage = stage;
  result.ok = false;
} finally {
  clearInterval(renew);
  if (sessionId)
    try {
      result.stopped = (await post('stop')).stopped;
    } catch {
      result.stopped = false;
    }
  lease = undefined;
  moment.clear();
  sample.fill(0);
  await page?.evaluate(() => globalThis.endMedia?.()).catch(() => {});
  await cleanup?.();
  await browser?.close().catch(() => {
    result.ok = false;
  });
  await speech.close().catch(() => {
    result.stopped = false;
  });
  server.close();
  server.closeAllConnections();
  result.ok = !!(result.ok && result.stopped);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

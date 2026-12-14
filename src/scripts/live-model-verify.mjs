// Two real, isolated Agora calls on one server. Change the next model while
// the previous reservation is live. Send a fixed spoken question, never a mic.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { parseEnv } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { readPrivateFile, senderEnvironment } from '../mac/development.mjs';
import { personalRoot, publicSamples } from './live-public.mjs';
import { openRtmHost } from '../server/voice/caption-browser.js';
import { startJingyuAgora } from '../server/jingyu-main.mjs';
import { connectTestAudio } from './live-media.mjs';
import { createLensApi } from '../agent/pages/meet/api.js';
import { createDetector } from '../server/vision.mjs';
import { frame as fixtureFrame } from '../tests/jingyu-service-personal-fixture.mjs';

const purpose = process.argv[3] ?? 'assistant';
const stage = process.argv[2] === '--cloud-v03';
const ocr = stage && purpose === 'assistant' && process.env.JINGYU_TEST_OCR === '1';
const evidence = join(personalRoot, '../../handoff/R3.22');
let momentId = 'none';
if (
  !['id', 'text', 'assistant'].includes(purpose) ||
  process.argv.length > 4 ||
  (!stage && process.argv[2] !== '--cloud')
)
  throw Error('use_--cloud');
const env = {
  ...(stage
    ? parseEnv(await readPrivateFile(join(personalRoot, 'v03', 'services.env'), 65536))
    : await senderEnvironment(personalRoot)),
  JINGYU_SENDER_TOKEN: randomBytes(32).toString('hex'),
  JINGYU_PEER_TOKEN: randomBytes(32).toString('hex'),
  JINGYU_PORT: '0',
  JINGYU_BIND_LAN: '0',
  JINGYU_ASSISTANT: 'gemini-live',
};
const sessions =
  purpose === 'assistant' ? '/voice/sessions' : '/dictate/' + purpose + '/voice/sessions';
const mode = process.env.JINGYU_TEST_CONCISE;
const short = mode === '1';
const clipName =
  purpose === 'id'
    ? 'nickname'
    : purpose === 'text'
      ? 'letter'
      : ocr
        ? 'ocr'
        : short
          ? 'ask'
          : 'bookstore';
const sample = await readFile(new URL('../.private/test-' + clipName + '.pcm', import.meta.url));
function recognized(text) {
  const value = text.normalize('NFKC').replace(/[\p{P}\s]/gu, '');
  if (ocr) return /[画畫]面|牌子|[数數]字|[读讀]一下/u.test(value);
  if (purpose === 'id') return /^[蓝藍]色海洋$/u.test(value);
  if (purpose === 'text')
    return /喜[欢歡][读讀][书書]/u.test(value) && /最近.*[读讀].*[书書]/u.test(value);
  return /书店|書店/u.test(value);
}
const dir = await mkdtemp(join(tmpdir(), 'whale-voice-model-'));
const report = {
  utc: new Date().toISOString(),
  mic: false,
  hardware: false,
  stageWearable: stage,
  input: 'fixed-' + clipName,
  purpose,
  calls: [],
};
let app,
  host,
  step = 'startup';
async function start() {
  // Only the target geometry is a fixture. Protect the test from accidentally
  // using a camera, a user snapshot or a live device grant.
  const worker = ocr ? createDetector(join(evidence, 'people-qa')) : null;
  if (worker && !report.persistCheck) {
    assert.equal(await worker.warmupText(), true);
    await worker.warmup();
  }
  app = await startJingyuAgora({
    env,
    publicReplay: await publicSamples(),
    demoPeer: !stage,
    stageWearable: stage,
    file: join(dir, 'profile'),
    detector: worker && {
      analyze: async () => fixtureFrame(),
      async readText(bytes, signal) {
        const started = Date.now();
        const probe = { size: bytes.length };
        (report.vision ??= []).push(probe);
        try {
          const text = await worker.readText(bytes, signal);
          probe.fixture = /春日书展/.test(text) && /A2026/.test(text);
          return text;
        } catch (error) {
          probe.fault = /^(bad_frame|model_[a-z]+|text_unavailable)$/.test(error.message)
            ? error.message
            : 'unavailable';
          throw error;
        } finally {
          probe.ms = Date.now() - started;
        }
      },
      close: worker.close,
    },
    log: (event, purpose, provider, code) => {
      if (event === 'live.setup_failed') report.setup = purpose;
      if (event === 'assistant.tool') (report.tools ??= []).push({ purpose, ok: provider, code });
      if (event === 'minimax.stage' || event === 'minimax.transport')
        (report.miniStages ??= []).push({
          purpose,
          provider,
          elapsed: Date.now() - Date.parse(report.utc),
        });
      if (event === 'minimax.turn_failed') report.failure = purpose;
      if (event === 'voice.reserved') report.reserved = (report.reserved ?? []).concat(provider);
    },
  });
}
async function request(path, body, peer = false, status = path === sessions ? 201 : 200) {
  const result = await fetch(app.origin + path, {
    method: path === '/voice/model' && body === undefined ? 'GET' : 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(35000),
    headers: {
      authorization: 'Bearer ' + env[peer ? 'JINGYU_PEER_TOKEN' : 'JINGYU_SENDER_TOKEN'],
      ...(path === '/voice/sessions' ? { 'X-Jingyu-Moment': momentId } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const frame = await result.json();
  if (result.status !== status) {
    report.http = result.status;
    report.code = frame?.error;
    throw Error('unexpected_http');
  }
  return frame;
}
async function run(selected, next) {
  const check = { selected, next };
  report.calls.push(check);
  const route = '/voice/model';
  let writing;
  assert.equal((await request(route)).selected, selected);
  step = 'reserve';
  if (ocr) {
    step = 'confirmed-frame';
    const api = createLensApi({
      url: app.origin,
      role: 'sender',
      synthetic: false,
      authorization: 'Bearer ' + env.JINGYU_SENDER_TOKEN,
    });
    if (momentId !== 'none') {
      await api.command(momentId, 'discard');
      momentId = 'none';
    }
    const match = await api.match(
      await readFile(join(evidence, '读字测试.png')),
      undefined,
      false,
      undefined,
      true,
    );
    assert.equal(match.route, 'personal');
    assert.equal(match.follow, false);
    await api.stopFollow(match.matchId, true);
    momentId = match.matchId;
    step = 'reserve';
  }
  if (purpose === 'text') {
    if (stage) await presence();
    const candidate = await request('/api/nearby/match', stage ? {} : { demoPeer: 'ai' });
    const match = stage
      ? await request('/api/nearby/confirm', { matchId: candidate.matchId })
      : candidate;
    if (!stage) assert.equal(match.demoPeer, 'ai');
    assert.equal(match.canContact, true);
    if (stage) writing = match.matchId;
  }
  const session = await request(sessions);
  const act = (name) => request(sessions + '/' + session.id + '/' + name);
  const heartbeat = setInterval(
    () =>
      act('renew').catch(() => {
        report.renewFailed = true;
      }),
    session.lease.renewAfterMs,
  );
  let page, release;
  try {
    step = 'change';
    assert.equal((await request(route, { selected: next })).selected, next);
    page = await host.browser.newPage();
    step = 'whip';
    release = await connectTestAudio({
      host,
      page,
      reservation: session,
      transport: 'whip',
      result: check,
    });
    step = 'start';
    assert.equal((await act('start')).agent, 'running');
    const stats = () => page.evaluate(() => globalThis.getStats());
    await delay(1500);
    check.openingFrames = (await stats()).audibleFrames;
    step = 'input';
    await page.evaluate((value) => globalThis.speakQuestion(value), sample.toString('base64'));
    const at = Date.now();
    step = 'answer';
    let revision = 0,
      baseline = check.openingFrames;
    while (Date.now() - at < 55000) {
      const frame = await act('captions?after=' + revision);
      revision = frame.revision;
      const data = await stats();
      check.observed = frame.messages.map((m) => [m.role, m.status, m.text.length]);
      const lines = frame.messages.filter((m) => m.status === 'final' && !m.interrupted);
      check.question = lines.some((m) => m.role === 'user' && recognized(m.text));
      check.response = lines.some(
        (m) =>
          m.role === 'assistant' &&
          !m.id.startsWith('receipt:') &&
          (ocr
            ? /春日[书書]展/u.test(m.text.replace(/\s/gu, ''))
            : /书|書|读|打招呼|开口|你好|聊天/u.test(m.text)),
      );
      if (ocr)
        check.number = lines.some(
          (m) => m.role === 'assistant' && /2026|二[零〇]二六/u.test(m.text.replace(/\s/gu, '')),
        );
      if (Date.now() - at < sample.length / 48) baseline = data.audibleFrames;
      check.receivedFrames = data.audibleFrames - baseline;
      if (check.receivedFrames > 0 && !check.firstAudioMs) check.firstAudioMs = Date.now() - at;
      check.lost = data.lost;
      if (
        ocr &&
        check.question &&
        lines.some((m) => m.role === 'assistant') &&
        check.receivedFrames >= 7
      )
        break;
      if (purpose !== 'assistant') {
        assert.ok(frame.messages.every((m) => m.role === 'user' && m.status === 'final'));
        // A dictation take ends at its first final line. A mismatch should
        // be visible immediately, not obscured by a later lease timeout.
        if (lines.length) {
          if (writing) {
            step = 'draft';
            const draft = await request('/api/encounter/compose', {
              matchId: writing,
              action: 'prepare',
              text: lines[0].text,
            });
            assert.equal(draft.rating, 'unrated');
            assert.equal(draft.source, 'local');
            assert.ok(draft.draftId);
            check.directDraft = true;
          }
          break;
        }
      } else if (check.question && check.response && check.receivedFrames >= 7) break;
    }
    if (ocr) {
      assert.ok(check.number);
      assert.ok(report.tools?.some((t) => t.purpose === 'read_visible_text' && t.ok));
    }
    if (purpose === 'assistant')
      assert.ok(check.question && check.response && check.receivedFrames >= 7);
    else {
      await delay(600);
      assert.equal((await stats()).audibleFrames, 0);
      assert.ok(check.question && !check.response && check.receivedFrames === 0);
      check.noSpokenReply = true;
    }
    assert.equal((await request(route)).selected, next);
  } finally {
    clearInterval(heartbeat);
    try {
      await act('stop');
      check.stopped = true;
    } finally {
      await page?.evaluate(() => globalThis.endMedia?.()).catch(() => {});
      await release?.();
      await page?.close();
    }
  }
}
const presence = () =>
  request('/api/nearby/presence', { online: true, visible: true, frequencyHz: 51.6 }, true);
let refresh;
try {
  await start();
  assert.equal((await request('/api/whale', { preference: 'any' })).settings.onboarded, true);
  if (purpose === 'text') {
    if (stage) {
      await presence();
      refresh = setInterval(() => presence().catch(() => (report.renewFailed = true)), 3000);
    }
    await request('/api/whale', { preference: 'any' }, true);
    await request('/api/encounter/receiving', { enabled: true }, true);
  }
  const listing = await request('/voice/model');
  assert.deepEqual(listing, { selected: 'gemini-live', available: ['gemini-live', 'minimax'] });
  report.available = listing.available;
  await request('/voice/model', { selected: 'minimax' }, true, 401);
  await request('/voice/model', { selected: 'unregistered' }, false, 400);
  report.rejectedUnknownAndPeer = true;
  host = await openRtmHost(env.CAPTION_CHROME_PATH || undefined);
  await run('gemini-live', 'minimax');
  await run('minimax', 'gemini-live');
  assert.deepEqual(report.reserved, ['gemini-live', 'minimax']);
  if (purpose === 'text') await request('/api/encounter/receiving', { enabled: false }, true);
  clearInterval(refresh);
  step = 'persist';
  if (ocr) report.persistCheck = true;
  await request('/voice/model', { selected: 'minimax' });
  await app.close();
  app = undefined;
  await start();
  assert.equal((await request('/voice/model')).selected, 'minimax');
  report.persisted = true;
  report.ok = !report.renewFailed;
} catch {
  report.ok = false;
  report.stage = step;
} finally {
  clearInterval(refresh);
  sample.fill(0);
  for (const f of [
    () => host?.browser.close(),
    () => app?.close(),
    () => rm(dir, { recursive: true, force: true }),
  ]) {
    try {
      await f();
    } catch {
      report.ok = false;
    }
  }
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = 1;
}

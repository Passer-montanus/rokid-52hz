// Opt-in media test. A supplied non-personal 24 kHz mono PCM question is published
// to a real, newly allocated room. No MediaDevices or stored personal profile.
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { senderEnvironment } from '../mac/development.mjs';
import { publicSamples, personalRoot } from './live-public.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { startJingyuAgora } from '../server/jingyu-main.mjs';
import { openRtmHost } from '../server/voice/caption-browser.js';
import { connectTestAudio } from './live-media.mjs';
import { calibrationImage } from './live-vision.mjs';
import { matchesTime } from './live-sample.mjs';
import { voiceAction, spokenPermission } from '../server/voice/encounter-live.js';
const [provider, transport, path, check] = process.argv.slice(2);
const samplePair = check === '--public-save' || check === '--public-score';
const followUp = check === '--photo-place-save';
const useNatural = followUp && process.env.JINGYU_TEST_FOLLOWUP === 'natural';
const place = check === '--photo-place' || followUp;
const photo = check === '--photo-save' || check === '--photo-score' || place;
const district = '明月区';
const replay = samplePair || photo;
const saving = replay && check.endsWith('-save');
if (
  !['minimax', 'gemini-live'].includes(provider) ||
  !['rtc', 'whip'].includes(transport) ||
  !path ||
  process.argv.length !== (replay ? 6 : 5)
) {
  console.error(
    '用法 node scripts/live-verify.mjs gemini-live|minimax whip|rtc <非私人中文问题 24kHz 单声道 PCM16LE 文件> [--public-save|--public-score|--photo-save|--photo-score|--photo-place|--photo-place-save]（使用真实云端）',
  );
  process.exit(2);
}
// New unrelated credentials prevent any cross-requests with a live device.
const env = {
  ...(await senderEnvironment(personalRoot)),
  JINGYU_SENDER_TOKEN: randomBytes(32).toString('hex'),
  JINGYU_PEER_TOKEN: randomBytes(32).toString('hex'),
  JINGYU_PORT: '0',
  JINGYU_BIND_LAN: '0',
  JINGYU_ASSISTANT: provider,
};
const sample = readFileSync(path);
if (sample.length % 2 || sample.length < 24000 || sample.length > 480000)
  throw Error('invalid_question');

const result = {
  utc: new Date().toISOString(),
  provider,
  transport,
  input: 'test-clip',
  mic: false,
};
let app,
  browser,
  page,
  reservation,
  renew,
  positionTimer,
  root,
  step = 'startup',
  cleanup;
const start = Date.now();
async function api(path, method = 'POST', headers = {}, payload, peer = false) {
  const response = await fetch(app.origin + path, {
    method,
    headers: {
      authorization: 'Bearer ' + (peer ? env.JINGYU_PEER_TOKEN : env.JINGYU_SENDER_TOKEN),
      ...(payload && { 'Content-Type': 'application/json' }),
      ...headers,
    },
    body: payload ? JSON.stringify(payload) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(25000),
  });
  const body = await response.json();
  if (!response.ok) {
    result.http = response.status;
    result.error = String(body.error ?? '')
      .replace(/[^A-Za-z_]/g, '')
      .slice(0, 48);
    throw Error('request_failed');
  }
  return body;
}
try {
  if (replay) root = mkdtempSync(join(tmpdir(), 'jingyu-public-proof-'));
  app = await startJingyuAgora({
    env,
    snapshotOnMatch: true,
    log: (event, name, ok, reason) => {
      if (event === 'live.setup_failed') result.setup = name;
      if (event === 'minimax.stage')
        (result.miniStages ??= []).push({ name, ms: Date.now() - start });
      if (event === 'minimax.transport') (result.transportEvents ??= []).push([name, ok]);
      if (event === 'minimax.turn_failed') result.failure = name;
      if (event === 'assistant.tool')
        (result.tools ??= []).push({ name, ok, reason, ms: Date.now() - start });
    },
    ...(replay && {
      file: join(root, 'isolated'),
      publicReplay: await publicSamples(),
    }),
  });
  await api('/api/whale', 'POST', {}, { preference: 'any' });
  const ready = await api('/api/ready', 'GET');
  result.personal = ready.source === 'personal';
  result.voice = ready.voice;
  result.vision = ready.vision;
  if (ready.source !== (replay ? 'public-replay' : 'personal') || !result.voice)
    throw Error('not_ready');
  let momentId = 'none',
    encounterTime;
  if (photo) {
    step = 'isolated-personal-vision';
    const bytes = await calibrationImage(
      new URL('../../.private/calibration-astronaut.png', import.meta.url),
    );
    const until = Date.now() + 19000;
    while (!result.vision && Date.now() < until) {
      await delay(140);
      result.vision = (await api('/api/ready', 'GET')).vision;
    }
    if (!result.vision) throw Error('not_ready');
    const response = await fetch(app.origin + '/api/match', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + env.JINGYU_SENDER_TOKEN,
        'Content-Type': 'image/png',
        'X-Jingyu-Follow': '1',
        ...(place && { 'X-Jingyu-Place': encodeURIComponent(district) }),
      },
      body: bytes,
      redirect: 'error',
      signal: AbortSignal.timeout(12000),
    });
    const match = await response.json();
    if (
      match.route !== 'personal' ||
      match.follow === true ||
      match.canContact !== false ||
      ![84, 85, 86].includes(match.score) ||
      match.appliedThreshold !== 75
    )
      throw Error('not_ready');
    momentId = match.matchId;
    // Allow time to turn away from the target before asking. No follow
    // requests or track/end acknowledgments are sent in this mode.
    await delay(3000);
    const { current } = await api('/api/moment', 'GET');
    if (
      !current?.hasSnapshot ||
      current.saved ||
      current.place !== (place ? '约·' + district : null) ||
      current.matchId !== momentId
    )
      throw Error('not_ready');
    encounterTime = new Date(current.at);
    Object.assign(result, {
      profiles: 'PMData',
      snapshotOnMatch: true,

      cameraUpdates: 0,
      route: match.route,
      picture: 'public-calibration-local',
      purpose: check.slice(8),
      ...(place && { position: 'coarse-district-fixture' }),
      score: match.score,
      appliedThreshold: match.appliedThreshold,
    });
  }
  if (samplePair) {
    step = 'isolated-pair';
    // Only a unit geometry fixture on this process' ephemeral localhost service.
    // Both endpoints belong to this test. No device or wearer settings change.
    result.profiles = 'PMData';
    result.position = 'test-fixture';
    result.picture = false;
    result.purpose = check.slice(9);
    const post = (path, body, peer = false) => api(path, 'POST', {}, body, peer);
    const locate = () =>
      Promise.all(
        [false, true].map((peer) =>
          post(
            '/api/nearby/position',
            {
              position: {
                latitude: 0,
                longitude: peer ? 0.0001 : 0,
                accuracy: 3,
                timestamp: Date.now(),
              },
            },
            peer,
          ),
        ),
      );
    for (const peer of [false, true]) {
      const p = await post('/api/whale', { preference: 'any' }, peer);
      if (p.settings.threshold !== 75 || p.source !== 'public-replay' || !p.ready)
        throw Error('not_ready');
    }
    await locate();
    if ((await post('/api/nearby/match', {})).state !== 'empty') throw Error('unexpected_grant');
    await post('/api/encounter/receiving', { enabled: true }, true);
    const match = await post('/api/nearby/match', {});
    if (match.route !== 'nearby' || match.score !== 76 || match.appliedThreshold !== 75)
      throw Error('not_ready');
    result.score = match.score;
    result.appliedThreshold = match.appliedThreshold;
    result.permissionVerified = true;
    momentId = match.matchId;
    positionTimer = setInterval(
      () =>
        locate().catch(() => {
          result.positionFailed = true;
        }),
      12000,
    );
  }
  step = 'reserve';
  if (process.env.JINGYU_CHECK_PROGRESS === '1') console.error(step, Date.now() - start);
  reservation = await api('/voice/sessions', 'POST', { 'X-Jingyu-Moment': momentId });
  const action = (verb) => api('/voice/sessions/' + reservation.id + '/' + verb);
  renew = setInterval(
    () =>
      action('renew').catch(() => {
        result.renewFailed = true;
      }),
    11000,
  );
  const host = await openRtmHost(env.CAPTION_CHROME_PATH || undefined);
  browser = host.browser;
  page = await browser.newPage();
  step = 'transport';
  cleanup = await connectTestAudio({ page, host, reservation, transport, result });
  result.connectedMs = Date.now() - start;
  step = 'start';
  if (process.env.JINGYU_CHECK_PROGRESS === '1') console.error(step, Date.now() - start);
  result.agent = (await action('start')).agent;
  result.agentMs = Date.now() - start;
  step = 'question';
  if (process.env.JINGYU_CHECK_PROGRESS === '1') console.error(step, Date.now() - start);
  const measure = () => page.evaluate(() => globalThis.getStats());
  await delay(1400);
  result.beforeQuestion = (await measure()).audibleFrames;
  await page.evaluate((value) => globalThis.speakQuestion(value), sample.toString('base64'));
  step = 'response';
  if (process.env.JINGYU_CHECK_PROGRESS === '1') console.error(step, Date.now() - start);
  const t0 = Date.now();
  let after = 0,
    firstReply,
    baseline;
  while (Date.now() - t0 < 58000) {
    const msg = await action('captions?after=' + after);
    after = msg.revision;
    result.captions = msg.status;
    result.audio = await measure();
    if (result.audio.audibleFrames > result.beforeQuestion && !result.firstAudioMs)
      result.firstAudioMs = Date.now() - t0;
    if (process.env.JINGYU_CHECK_PROGRESS === '1')
      console.error(
        after,
        msg.status,
        msg.messages.map((m) => [m.role, m.status, m.text.length]),
        result.audio,
      );
    if (!result.userMs && msg.messages.some((m) => m.role === 'user'))
      result.userMs = Date.now() - t0;
    const user = msg.messages.find(
      (m) => m.role === 'user' && !m.interrupted && m.status === 'final',
    );
    if (
      replay &&
      msg.messages.some((m) => m.id.startsWith('receipt:') && m.text === '已记下这次相遇。')
    )
      result.saveReceipt = true;
    if (user) {
      result.finalQuestion = true;
      result.finalUserMs ??= Date.now() - t0;
      result.questionLength = user.text.length;
      if (saving && !followUp)
        result.userIntent = voiceAction(user.text) ?? spokenPermission(user.text) ?? 'unrecognized';
      result.bookstore = /书店|書店/.test(user.text);
      const answer = msg.messages.find(
        (m) =>
          m.role === 'assistant' &&
          m.status === 'final' &&
          !m.interrupted &&
          !/^我在听[。！？！.\s]*$/.test(m.text) &&
          !m.id.startsWith('receipt:'),
      );
      if (answer) {
        result.finalReply = true;
        if (place) {
          const said = answer.text.normalize('NFKC').replace(/\s/gu, '');
          result.returnedDistrict = /明月[区區]/u.test(said);
          result.reportedUncertainty = /附近|[约約]|大概|左右|一[带帶]|粗略|大致/u.test(said);
          result.returnedTime = matchesTime(said, encounterTime);
        } else if (replay) {
          const digits = {
            76: '七十六|七六',
            84: '八十四|八四',
            85: '八十五|八五',
            86: '八十六|八六',
          };
          const expected = new RegExp(
            '(?:^|[^0-9])' + result.score + '(?![0-9])|' + digits[result.score],
          );
          result.returnedScore = expected.test(answer.text.normalize('NFKC').replace(/\s/gu, ''));
          result.returnedSource = /样本|樣本|回放|模拟|模擬|公開資料|公开数据/.test(answer.text);
        }
        result.replyLength = answer.text.length;
        result.replyAboutBookstore = /书|書|读|讀|阅读|打招呼|你好|开口/.test(answer.text);
        firstReply ??= Date.now() - t0;
      }
    }
    if (Date.now() - t0 < sample.length / 48) baseline = result.audio.audibleFrames;
    result.receivedFrames = result.audio.audibleFrames - (baseline ?? result.beforeQuestion);
    if (firstReply && result.receivedFrames >= 7 && (!saving || followUp || result.saveReceipt))
      break;
    if (msg.status === 'failed') break;
  }
  result.replyMs = firstReply;
  if (followUp) {
    step = 'second-turn';
    const beforeSave = (await api('/api/moment', 'GET')).current;
    const catalog = await api('/api/memories', 'GET');
    result.noImplicitSave =
      beforeSave?.matchId === momentId && !beforeSave.saved && catalog.items.length === 0;
    if (!result.noImplicitSave || !firstReply || result.saveReceipt)
      throw Error('unexpected_record');
    // Wait for the previous audio to finish before starting a second input
    // on the existing RTC connection. Never read a recording from the wearer.
    result.followUpClip = useNatural ? 'fixed-natural' : 'fixed-save';
    const sample2 = readFileSync(
      new URL(
        useNatural ? '../.private/test-natural.pcm' : '../.private/test-save.pcm',
        import.meta.url,
      ),
    );
    try {
      if (sample2.length % 2 || sample2.length < 24000 || sample2.length > 240000)
        throw Error('invalid_test_clip');
      // A final RTM caption can precede speech playback by seconds. Use the
      // remote stream's own rendered frame count to wait for one quiet second
      // before the second utterance, without assuming a fixed TTS duration.
      let quietSince = await measure();
      // Let a spoken answer finish within the actual encounter lease.
      // Preserve at least 24 s for a separate follow-up and both receipts.
      const until = Math.min(Date.now() + 35000, encounterTime.getTime() + 65000);
      while (Date.now() < until) {
        await delay(180);
        const latest = await measure();
        if (latest.audibleFrames !== quietSince.audibleFrames) quietSince = latest;
        const audioSent =
          provider !== 'minimax' || result.miniStages?.some((s) => s.name === 'audio_queued');
        if (audioSent && latest.frames - quietSince.frames >= 26) {
          result.quietBeforeNext = true;
          break;
        }
      }
      if (!result.quietBeforeNext) throw Error('audio_still_active');
      const baseline = quietSince.audibleFrames;
      await page.evaluate((value) => globalThis.speakQuestion(value), sample2.toString('base64'));
      const start2 = Date.now();
      const nextDeadline = Math.min(start2 + 36000, encounterTime.getTime() + 88000);
      while (Date.now() < nextDeadline) {
        const msg = await action('captions?after=' + after);
        after = msg.revision;
        if (process.env.JINGYU_CHECK_PROGRESS === '1')
          console.error(
            'followup',
            after,
            msg.messages.map((m) => [
              m.id.startsWith('receipt:') ? 'receipt' : m.role,
              m.status,
              m.text.length,
            ]),
          );
        const final = msg.messages.filter((m) => m.status === 'final' && !m.interrupted);
        const commands = final.filter((m) => m.role === 'user');
        if (commands[1]) {
          result.followUpLength = commands[1].text.length;
          result.followUpIntent =
            (useNatural ? spokenPermission : voiceAction)(commands[1].text) ?? 'unrecognized';
        }
        result.twoQuestions = commands.length === 2 && result.followUpIntent === 'save';
        result.saveReceipt = final.some(
          (m) => m.id.startsWith('receipt:') && m.text === '已记下这次相遇。',
        );
        const replies = final.filter(
          (m) =>
            m.role === 'assistant' &&
            !m.id.startsWith('receipt:') &&
            !/^我在听[。！？！.\s]*$/.test(m.text),
        );
        result.twoReplies = new Set(replies.map((m) => m.id)).size >= 2;
        result.audio = await measure();
        if (result.audio.audibleFrames > result.beforeQuestion && !result.firstAudioMs)
          result.firstAudioMs = Date.now() - t0;
        result.nextFrames = result.audio.audibleFrames - baseline;
        if (
          result.twoReplies &&
          result.twoQuestions &&
          result.saveReceipt &&
          result.nextFrames >= 7
        )
          break;
        if (msg.status === 'failed') break;
      }
    } finally {
      sample2.fill(0);
    }
  }
  if (replay) {
    const { items } = await api('/api/memories', 'GET');
    const { current } = await api('/api/moment', 'GET');
    result.saved = !!(
      current?.saved &&
      items.length === 1 &&
      items[0].id === momentId &&
      items[0].route === (photo ? 'personal' : 'nearby') &&
      items[0].score === result.score &&
      items[0].hasSnapshot === photo &&
      items[0].at === current.at
    );
    if (photo && result.saved) {
      const original = await calibrationImage(
        new URL('../../.private/calibration-astronaut.png', import.meta.url),
      );
      const res = await fetch(app.origin + '/api/memories', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + env.JINGYU_SENDER_TOKEN,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ id: momentId, action: 'snapshot' }),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      result.byteIdentical = res.ok && Buffer.from(await res.arrayBuffer()).equals(original);
    }
    result.contextOK = place
      ? result.returnedDistrict &&
        result.reportedUncertainty &&
        result.returnedTime &&
        (followUp
          ? result.noImplicitSave &&
            result.twoQuestions &&
            result.twoReplies &&
            result.nextFrames >= 7 &&
            result.saved &&
            result.saveReceipt &&
            result.byteIdentical &&
            (!useNatural || result.tools?.some((t) => t.name === 'record_encounter' && t.ok)) &&
            items[0]?.place === current?.place
          : !current?.saved && !items.length) &&
        current?.place === '约·' + district &&
        current?.at === encounterTime.getTime()
      : saving
        ? result.saved && result.saveReceipt && (!photo || result.byteIdentical)
        : result.returnedScore && result.returnedSource && !current?.saved && !items.length;
  }
  result.ok = !!(
    !result.positionFailed &&
    !result.renewFailed &&
    (!replay || result.contextOK) &&
    result.agent === 'running' &&
    result.audio?.connected &&
    result.audio.subscribed &&
    result.finalQuestion &&
    result.finalReply &&
    result.receivedFrames >= 7
  );
} catch (e) {
  result.stage = step;
  result.ok = false;
  result.reason =
    [
      'ice_not_connected',
      'not_ready',
      'request_failed',
      'whip_rejected',
      'unexpected_record',
      'audio_still_active',
    ].find((x) => String(e.message).includes(x)) ?? e.name;
  const code = e.cause?.code;
  if (/^[A-Z_]{2,38}$/.test(code)) result.code = code;
} finally {
  clearInterval(renew);
  clearInterval(positionTimer);
  if (reservation)
    try {
      result.stopped = (await api('/voice/sessions/' + reservation.id + '/stop')).stopped;
    } catch {
      result.stopped = false;
    }
  await page?.evaluate(() => globalThis.endMedia?.()).catch(() => {});
  await cleanup?.();
  await browser?.close().catch(() => {});
  await app?.close().catch(() => {
    result.stopped = false;
  });
  if (root) rmSync(root, { recursive: true, force: true });
  sample.fill(0);
  result.ok = !!(result.ok && result.stopped);
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

// Isolated transport acceptance. The publisher can only send a blank slate
// and the checksum-pinned public calibration image. It cannot read memories,
// access a camera/microphone, or select a real wearer or room.
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import agoraToken from 'agora-token';
import { openRtmHost } from '../server/voice/caption-browser.js';
import { openRtmPair } from '../server/encounter-rtm-browser.mjs';
import { participantUids } from '../server/voice/sessions.js';
import { createDetector } from '../server/vision.mjs';
import { matchPhoto } from '../server/matcher.mjs';
import { createPublicReplayProfile } from '../server/whale-personal.mjs';
import { senderEnvironment } from '../mac/development.mjs';
import { personalRoot, publicSamples } from './live-public.mjs';
import { calibrationImage } from './live-vision.mjs';

const require = createRequire(import.meta.url);
const check = (value) => {
  if (!value) throw Error('check_failed');
};
export function visualReceipt(view) {
  if (view?.state === 'empty') return { state: 'empty' };
  check(
    view?.state === 'found' &&
      Number.isInteger(view.score) &&
      Number.isInteger(view.appliedThreshold) &&
      view.score <= 100 &&
      view.appliedThreshold >= 0 &&
      view.score > view.appliedThreshold,
  );
  return { state: 'found', score: view.score, appliedThreshold: view.appliedThreshold };
}

// Runs in a separate Web SDK context at each end. The subscriber receives
// no calibration image, local sample data, or signing keys.
async function joinVideo({ appId, channel, uid, token, expected, send }) {
  const rtc = globalThis.AgoraRTC;
  rtc.setLogLevel(4);
  rtc.disableLogUpload?.();
  const client = rtc.createClient({ mode: 'rtc', codec: 'vp8' });
  let active = true,
    track,
    interval,
    failed = false;
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;
  document.body.append(video);
  globalThis.endProbe = async () => {
    active = false;
    clearInterval(interval);
    video.pause();
    video.srcObject = null;
    video.remove();
    track?.close();
    await client.leave();
    return client.connectionState === 'DISCONNECTED';
  };
  if (!send)
    client.on('user-published', async (user, type) => {
      if (!active || user.uid !== expected || type !== 'video') return;
      try {
        await client.subscribe(user, 'video');
        if (!active) return;
        video.srcObject = new MediaStream([user.videoTrack.getMediaStreamTrack()]);
        await video.play();
      } catch {
        failed = true;
      }
    });
  await client.join(appId, channel, token, uid);
  if (!send) {
    globalThis.readProbe = () => {
      if (failed) throw Error('subscriber_failed');
      if (!active || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
      const stats = client.getRemoteVideoStats()[expected];
      const frames = video.getVideoPlaybackQuality().totalVideoFrames;
      if (frames < 3 || !(stats?.receiveBytes > 0)) return null;
      ctx.drawImage(video, 0, 0, 512, 512);
      const p = ctx.getImageData(0, 0, 512, 512).data;
      let min = 255,
        max = 0;
      for (let i = 0; i < p.length; i += 256) {
        min = Math.min(min, p[i]);
        max = Math.max(max, p[i]);
      }
      return {
        bytes: stats.receiveBytes,
        frames,
        range: max - min,
        jpeg: canvas.toDataURL('image/jpeg', 0.94).split(',')[1],
      };
    };
    return;
  }
  let picture;
  const draw = () => {
    if (picture) ctx.drawImage(picture, 0, 0, 512, 512);
    else {
      ctx.fillStyle = '#333';
      ctx.fillRect(0, 0, 512, 512);
    }
  };
  globalThis.publishProbe = async (raw) => {
    const img = new Image();
    img.src = 'data:image/png;base64,' + raw;
    await img.decode();
    picture = img;
    draw();
  };
  draw();
  const stream = canvas.captureStream(10);
  track = rtc.createCustomVideoTrack({
    mediaStreamTrack: stream.getVideoTracks()[0],
    encoderConfig: { width: 512, height: 512, frameRate: 10, bitrateMin: 220, bitrateMax: 850 },
  });
  interval = setInterval(draw, 100);
  await client.publish(track);
}

async function run() {
  const report = {
    utc: new Date().toISOString(),
    origin: 'public-calibration',
    cloud: true,
    camera: false,
    microphone: false,
    glasses: false,
    worker: 'Mac',
    ok: false,
  };
  const control = new AbortController();
  const { signal } = control;
  const detector = createDetector();
  let host,
    pair,
    tx,
    rx,
    step = 'setup',
    disconnected = false;
  const limit = setTimeout(() => control.abort(), 64000);
  const bounded = async (promise, ms = 18900) => {
    let timeout;
    try {
      return await Promise.race([
        promise,
        new Promise((_, reject) => {
          timeout = setTimeout(() => reject(Error('timeout')), ms);
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  };
  try {
    const image = await calibrationImage(
      new URL('../../.private/calibration-astronaut.png', import.meta.url),
    );
    const profile = createPublicReplayProfile({ days: (await publicSamples()).sender });
    const env = await senderEnvironment(personalRoot);
    const appId = env.AGORA_APP_ID,
      certificate = env.AGORA_APP_CERTIFICATE;
    const { uid, botUid } = participantUids();
    const channel = 'jy-v-' + randomUUID();
    const ids = { sender: 'vtx-' + randomUUID(), peer: 'vrx-' + randomUUID() };
    const executablePath = env.CAPTION_CHROME_PATH || undefined;
    const received = [];
    step = 'rtm';
    pair = await bounded(
      openRtmPair({
        appId,
        ids,
        signal,
        executablePath,
        tokenFor(role) {
          check(['sender', 'peer'].includes(role));
          return agoraToken.RtmTokenBuilder.buildToken(appId, certificate, ids[role], 120);
        },
        disconnected() {
          disconnected = true;
        },
        receive(role, wire) {
          if (role === 'sender' && typeof wire === 'string' && wire.length < 160)
            received.push(wire);
        },
      }),
    );
    step = 'contexts';
    host = await openRtmHost(executablePath);
    const endpoint = async () => {
      const isolated = await host.browser.createBrowserContext();
      const page = await isolated.newPage();
      await page.goto(host.url);
      await page.addScriptTag({ path: require.resolve('agora-rtc-sdk-ng') });
      return page;
    };
    [rx, tx] = await Promise.all([endpoint(), endpoint()]);
    const login = (page, actor, expected, send) => {
      const token = agoraToken.RtcTokenBuilder.buildTokenWithUserAccount(
        appId,
        certificate,
        channel,
        actor,
        send ? agoraToken.RtcRole.PUBLISHER : agoraToken.RtcRole.SUBSCRIBER,
        120,
        120,
      );
      return bounded(
        page.evaluate(joinVideo, { appId, channel, uid: actor, token, expected, send }),
      );
    };
    step = 'subscribe';
    await login(rx, botUid, uid, false);
    step = 'publish';
    await login(tx, uid, botUid, true);
    for (const [index, expected] of ['empty', 'found'].entries()) {
      signal.throwIfAborted();
      if (index === 1)
        await tx.evaluate((data) => globalThis.publishProbe(data), image.toString('base64'));
      const start = performance.now();
      let data;
      step = 'decode-' + expected;
      do {
        signal.throwIfAborted();
        data = await rx.evaluate(() => globalThis.readProbe());
        if (data && (index === 1 ? data.range > 82 : data.range < 20)) break;
        await wait(120);
      } while (performance.now() - start < 16000);
      check(data && (index === 1 ? data.range > 82 : data.range < 20));
      check(data.jpeg?.length > 50 && data.jpeg.length < 1024 * 1024);
      const bytes = Buffer.from(data.jpeg, 'base64');
      data.jpeg = undefined;
      const arrived = performance.now();
      step = 'match-' + expected;
      let result;
      try {
        result = visualReceipt(
          (await matchPhoto({ detector, bytes, profile: profile.matchingProfile() })).view,
        );
      } finally {
        bytes.fill(0);
      }
      const matched = performance.now();
      check(result.state === expected);
      step = 'receipt-' + expected;
      const wire = JSON.stringify({ seq: index + 1, ...result });
      await bounded(pair.publish('peer', wire), 4000);
      const sent = performance.now();
      while (received[index] === undefined && performance.now() - sent < 5000) await wait(30);
      check(received[index] === wire && !disconnected);
      report[expected] = {
        ...result,
        remoteFrames: data.frames,
        rtcBytes: data.bytes,
        firstUsableMs: Math.round(arrived - start),
        visionMs: Math.round(matched - arrived),
        rtmReturnMs: Math.round(performance.now() - matched),
      };
    }
    check(received.length === 2);
    report.reply = 'rtm';
    step = 'leave';
    const left = await Promise.all(
      [tx, rx].map((page) =>
        bounded(
          page.evaluate(() => globalThis.endProbe()),
          4000,
        ),
      ),
    );
    report.rtcClosed = left.every(Boolean);
    check(report.rtcClosed);
    report.ok = true;
  } catch (error) {
    report.step = step;
    report.failure = ['check_failed', 'timeout', 'model_timeout', 'model_unavailable'].includes(
      error.message,
    )
      ? error.message
      : 'transport_or_input';
  } finally {
    clearTimeout(limit);
    control.abort();
    detector.close();
    const done = await Promise.allSettled([pair?.close(), host?.browser.close()]);
    report.closed = done.every((x) => x.status === 'fulfilled');
    if (!report.closed) report.ok = false;
    console.log(JSON.stringify(report));
    if (!report.ok) process.exitCode = 1;
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv.length !== 3 || process.argv[2] !== '--cloud')
    throw Error('explicit_--cloud_required');
  await run();
}

// Private, wearer-triggered Wi-Fi acceptance run. Never print query strings,
// body, address, credentials, IDs, text, location, health or audio.
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { createDetector } from '../server/vision.mjs';
import { startJingyuAgora } from '../server/jingyu-main.mjs';
import { senderEnvironment, developmentOrigin } from '../mac/development.mjs';

import { personalRoot, replayRoot, publicSamples, replayEnvironment } from './live-public.mjs';

const endpoints = new Set([
  '/check',
  '/api/ready',
  '/api/whale',
  '/api/whale/account',
  '/api/match',
  '/api/track/end',
  '/api/nearby/match',
  '/api/nearby/position',
  '/api/moment',
  '/api/encounter/media',
  '/api/encounter/compose',
  '/voice/model',
  '/voice/sessions',
  ...['rtc', 'incoming', 'answer', 'heard'].map((x) => '/api/audio/' + x),
]);
export function deviceEvent(request, code, locals) {
  if (
    !Number.isInteger(code) ||
    code < 100 ||
    code > 599 ||
    !['GET', 'POST'].includes(request.method)
  )
    return;
  const addr = request.socket.remoteAddress;
  if (!addr || locals.has(addr) || addr === request.socket.localAddress) return;
  const event =
    (request.method === 'POST' && request.url === '/api/encounter') || endpoints.has(request.url)
      ? request.url
      : /^\/voice\/sessions\/[0-9a-f-]{36}\/(start|stop)$/.test(request.url)
        ? '/voice/' + request.url.split('/').at(-1)
        : undefined;
  if (!event) return;
  return { at: new Date().toISOString(), event, method: request.method, status: code };
}

// Coarse troubleshooting hints only. Never retain frames, geometry, body
// measurements, location or sample values. The actual matcher is unchanged.
export function scanHint(frame) {
  if (!Array.isArray(frame?.faces) || !Array.isArray(frame?.mask)) return 'unavailable';
  if (!frame.faces.length) {
    const hint = frame.captureHint;
    return [
      'too_dark',
      'too_bright',
      'low_contrast',
      'low_resolution',
      'check_rotation',
      'move_closer',
      'check_detail',
      'check_face_angle',
    ].includes(hint)
      ? hint
      : 'check_framing';
  }
  if (!frame.faces.some((f) => f.pixels >= 30 && f.confidence >= 0.48)) return 'move_closer';
  if (!frame.mask.some((r) => r.length)) return 'check_foreground';
  return 'frame_analyzed';
}

export function measuredDetector(detector, report) {
  return {
    ...detector,
    async analyze(bytes, mode) {
      if (mode === 2) return detector.analyze(bytes, mode);
      const start = performance.now();
      let hint = 'analysis_interrupted';
      try {
        const frame = await detector.analyze(bytes, (mode ?? 15) | 16);
        hint = scanHint(frame);
        if (frame && Object.hasOwn(frame, 'captureHint')) {
          const { captureHint, ...scene } = frame;
          return scene;
        }
        return frame;
      } finally {
        report({
          at: new Date().toISOString(),
          event: 'scan',
          hint,
          elapsedMs: Math.round(performance.now() - start),
        });
      }
    },
  };
}

// Fixed enums only. Never copy provider payloads, user words or tool results.
export function liveEvent(event, kind, outcome) {
  if (
    event === 'voice.reserved' &&
    ['id', 'text', 'assistant'].includes(kind) &&
    ['gemini-live', 'minimax'].includes(outcome)
  )
    return { event, kind, model: outcome };
  if (
    event === 'assistant.tool' &&
    ['read_encounter', 'read_frequency', 'read_session', 'record_encounter'].includes(kind) &&
    typeof outcome === 'boolean'
  )
    return { event, kind, ok: outcome };
  if (
    event === 'minimax.turn_failed' &&
    ['speech_recognition', 'reasoning', 'speech_output'].includes(kind)
  )
    return { event, kind };
  if (
    [
      'assistant.command_ok',
      'assistant.command_failed',
      'assistant.snapshot_sent',
      'live.failed',
    ].includes(event)
  )
    return { event };
}

async function run() {
  const replay = process.argv[3] === '--public-replay';
  const demoPeer = replay && process.argv[4] === '--ai-peer';
  const directory = replay ? replayRoot : personalRoot;
  const base = await senderEnvironment(personalRoot);
  const env = replay ? replayEnvironment(base, await senderEnvironment(replayRoot)) : base;
  if (demoPeer) {
    // No regular peer process has the disposable receiver's credential.
    env.JINGYU_PEER_TOKEN = randomBytes(32).toString('hex');
  }
  const origin = process.argv[2];
  const { usb, port } = developmentOrigin(origin, { allowLan: true });
  const initiallyEnabled = process.env.JINGYU_AI_PEER_ENABLED ?? '1';
  if (demoPeer && !['0', '1'].includes(initiallyEnabled)) throw Error('invalid_peer_setting');
  const panelPort = demoPeer ? Number(process.env.JINGYU_PANEL_PORT ?? '0') : 0;
  if (
    !Number.isInteger(panelPort) ||
    (panelPort !== 0 &&
      (panelPort < 1024 || panelPort > 65535 || [8792, 8793, port].includes(panelPort)))
  )
    throw Error('invalid_panel_port');
  const locals = new Set(
    Object.values(networkInterfaces())
      .flat()
      .map((i) => i.address),
  );
  if (
    usb ||
    process.argv.length !== (demoPeer ? 5 : replay ? 4 : 3) ||
    !locals.has(new URL(origin).hostname) ||
    env.JINGYU_BIND_LAN !== '1' ||
    port !== Number(env.JINGYU_PORT)
  )
    throw Error('wrong_network');
  const app = await startJingyuAgora({
    env,
    log(...args) {
      const entry = liveEvent(...args);
      if (entry) console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));
    },
    // Booth demo: end the foreground camera on a successful personal shot.
    // The menu uses that first frame even when the wearer turns to speak.
    snapshotOnMatch: true,
    demoPeer,
    file: join(directory, 'jingyu-profile.json'),
    ...(replay && {
      publicReplay: await publicSamples(),
      detector: measuredDetector(createDetector(), (event) => console.log(JSON.stringify(event))),
    }),
  });
  let actor, panel;
  const cleanup = async () => {
    try {
      await panel?.close();
    } finally {
      try {
        await actor?.close();
      } finally {
        await app.close();
      }
    }
  };
  if (demoPeer) {
    try {
      const { startXiaoyu } = await import('./live-xiaoyu.mjs');
      const { startAiPeerPanel } = await import('../mac/ai-peer-panel.mjs');
      actor = await startXiaoyu({
        selectedModel: app.selectedModel,
        initiallyEnabled: initiallyEnabled === '1',
        origin: app.origin,
        env,
        report: (stage) => {
          console.log(JSON.stringify({ at: new Date().toISOString(), event: 'ai-peer', stage }));
        },
      });
      panel = await startAiPeerPanel({
        read: actor.read,
        setEnabled: actor.setEnabled,
        port: panelPort,
      });
      console.log('鲸遇 · Mac 端 AI 小屿 · 仅本机', panel.url);
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
  app.server.on('request', (request, response) => {
    const started = performance.now();
    const event = deviceEvent(request, 200, locals);
    if (!event) return;
    response.once('close', () => {
      event.at = new Date().toISOString();
      event.status = response.writableFinished ? response.statusCode : 499;
      if (event.event === '/api/match' || event.status === 499)
        event.elapsedMs = Math.round(performance.now() - started);
      console.log(JSON.stringify(event));
    });
  });
  console.log(
    replay ? '鲸遇真机调试已启动 · 公开样本' : '鲸遇真机调试已启动 · 本人档',
    origin + '/check',
  );
  let stop;
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => {
      stop ??= cleanup().catch(() => {
        process.exitCode = 1;
        console.error('云端停止尚未确认。');
      });
    });
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  run().catch(() => {
    console.error('未启动。请检查本机 Wi-Fi 地址、端口和独立授权。');
    process.exitCode = 1;
  });

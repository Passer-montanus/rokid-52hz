import { createServer } from 'node:http';
import { bearerAuthorizer, readBody } from './voice/http.js';
import { analyzeImage } from './jingyu-frames.mjs';
import { loadProfile } from './profile.mjs';
import { createSpeech } from './speech.mjs';
import { ServiceError } from './voice/errors.js';
import { createJingyuHttp } from './jingyu-http.mjs';
import { createJingyuSpeech } from './jingyu-speech.mjs';

// Leave stops, transcript reads and model selection on their original routes.
const voiceAccess =
  /^(?:\/dictate\/(?:id|text))?\/voice\/sessions(?:\/[\da-f-]{36}\/(?:start|renew|token|rtm-token))?$/;

function speechEnvironment(env, source, demoPeer, stageWearable) {
  if (!env && demoPeer !== true && !stageWearable) return env;
  // Derive mode flags from the verified profiles, never a reused environment.
  const { JINGYU_PUBLIC_REPLAY, JINGYU_DEMO_PEER, JINGYU_STAGE_WEARABLE, ...settings } = env ?? {};
  if (source === 'public-replay') {
    settings.JINGYU_PUBLIC_REPLAY = '1';
    if (demoPeer === true) settings.JINGYU_DEMO_PEER = 'ai';
    if (stageWearable) settings.JINGYU_STAGE_WEARABLE = '1';
  }
  return settings;
}

// Optional, single-scan district label. Reject ambiguous or malformed headers
// without failing the image upload. Never turn a label into a location fix.
function approximatePlace(req) {
  const values = req.headersDistinct['x-jingyu-place'];
  if (values?.length !== 1) return null;
  const raw = values[0];
  if (raw.length > 552 || !/^[A-Za-z0-9%-]+$/.test(raw)) return null;
  try {
    const name = decodeURIComponent(raw);
    if ([...name].length > 46 || !/\p{L}/u.test(name) || /[^\p{L}\p{M} ·-]/u.test(name))
      return null;
    return '约·' + name.trim();
  } catch {
    return null;
  }
}

export function makeService({
  settings,
  detector,
  stylist,
  profile = loadProfile,
  speechFactory = createSpeech,
  log = () => {},
  now = Date.now,
  whale,
  peerWhale,
  demoPeer = false,
  stageWearable = false,
  stageLocal = false,
  snapshotOnMatch = false,
  radiusMeters,
  memoriesDir,
  visionReady = () => typeof detector?.analyze === 'function',
  peerToken,
  notifications,
  transport,
  voiceEnv,
  voiceModelFile,
  voiceAdapters,
}) {
  if (!whale && demoPeer !== false) throw new TypeError('invalid_demo_peer');
  if (!whale && stageWearable !== false) throw new TypeError('invalid_stage_wearable');
  if (!whale && stageLocal !== false) throw new TypeError('invalid_stage_local');
  const authorize = bearerAuthorizer(settings.token);
  const origins = [
    'http://localhost:5173',
    'http://localhost:5176',
    'http://localhost:5177',
    'http://127.0.0.1:5176',
  ];
  let activeFrame;
  let permitUntil = 0;
  // HTTP is wired before speech. Resolve the active selection lazily.
  const selectedModel = () => speech.selectedModel?.() ?? null;
  const jingyu =
    whale &&
    createJingyuHttp({
      settings,
      peerToken,
      notifications,
      whale,
      peerWhale,
      demoPeer,
      stageWearable,
      stageLocal,
      radiusMeters,
      memoriesDir,
      transport,
      voiceEnv,
      voiceAdapters,
      selectedModel,
      now,
      onRevoke: () => speech.revoke(),
    });
  const encounter = jingyu?.encounter;
  const speech = jingyu
    ? createJingyuSpeech({
        settings,
        origins,
        now,
        log,
        scope: encounter.scope,
        moment: encounter.moment,
        readText: stageWearable ? detector?.readText : undefined,
        profile: jingyu.personal ? () => whale.snapshot() : undefined,
        env: stageLocal
          ? undefined
          : speechEnvironment(voiceEnv, jingyu.source, demoPeer, stageWearable),
        voiceModelFile: jingyu.personal ? voiceModelFile : undefined,
        adapters: voiceAdapters,
      })
    : speechFactory(settings, origins, log, () => now() < permitUntil);
  const sweep = () => {
    encounter?.sweep();
    return speech.sweep();
  };
  const server = createServer(async (req, res) => {
    const fromNetwork = req.socket.remoteAddress !== req.socket.localAddress;
    if (fromNetwork && ['/api/match', '/api/ready', '/check'].includes(req.url)) {
      const route = req.url.slice(1);
      const origin = req.headers.origin;
      const source =
        origin === undefined
          ? 'native'
          : origin === 'null'
            ? 'opaque'
            : origins.includes(origin)
              ? 'ink'
              : 'other';
      log('device.request', { route, source });
      res.once('close', () =>
        log('device.response', { route, status: res.writableFinished ? res.statusCode : 499 }),
      );
    }
    const reply = (status, data) => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(JSON.stringify(data));
    };
    let scan, track;
    try {
      if (
        stageLocal &&
        (req.socket.remoteAddress !== '127.0.0.1' || req.socket.localAddress !== '127.0.0.1')
      )
        return reply(403, { error: 'loopback_required' });
      if (!jingyu && req.url.startsWith('/voice/')) return await speech.handle(req, res);
      // The phone can check reachability. This tells it nothing about a profile or a session.
      if (req.method === 'GET' && req.url === '/check') {
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        return res.end(
          stageWearable
            ? '这台设备已连到鲸遇。请在眼镜上说「打开鲸遇」，轻点一次镜腿开始寻找。'
            : jingyu?.personal
              ? '这台设备已连到鲸遇。请在眼镜上说『打开鲸遇开发版』，轻点进入菜单，选择『问问鲸遇』。'
              : '这台设备已连到 52Hz。请在眼镜上打开心动的 Ta，轻点一次镜腿。',
        );
      }
      const origin = req.headers.origin;
      if (origin && !origins.includes(origin)) return reply(403, { error: 'origin' });
      if (origin) res.setHeader('Access-Control-Allow-Origin', origin);
      if (req.method === 'OPTIONS') {
        const allow = ['Content-Type', 'Authorization'];
        if (jingyu && req.url === '/api/match') {
          allow.push('X-Jingyu-Follow');
          if (jingyu.personal && !stageWearable) allow.push('X-Jingyu-Place');
        }
        if (jingyu && req.url === '/api/track') allow.push('X-Jingyu-Match', 'X-Jingyu-Seq');
        if (stageWearable && req.url === '/api/nearby/current') allow.push('X-Jingyu-Match');
        if (jingyu && req.url === '/api/encounter/clip') allow.push('X-Jingyu-Draft');
        if (jingyu?.personal && req.url === '/voice/sessions') allow.push('X-Jingyu-Moment');
        res.setHeader('Access-Control-Allow-Headers', allow.join(', '));
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS, GET');
        return res.writeHead(204).end();
      }
      if (jingyu && jingyu.routes.has(req.url)) return await jingyu.handle(req, res, reply);
      if (!authorize(req)) return reply(401, { error: 'private_build' });
      if (jingyu && (req.url.startsWith('/voice/') || req.url.startsWith('/dictate/'))) {
        if (req.method === 'POST' && voiceAccess.test(req.url) && jingyu.needsOnboarding())
          throw new ServiceError(403, 'onboarding_required');
        return await speech.handle(req, res, reply);
      }
      if (jingyu && req.method === 'GET' && req.url === '/api/ready') {
        encounter.arrived('probe');
        if (jingyu.personal)
          return reply(200, {
            stage: '52hz',
            rule: 'whale-personal-1',
            source: jingyu.source,
            ready: whale.snapshot().ready,
            vision: visionReady(),
            voice: speech.available,
          });
        return reply(200, {
          stage: '52hz',
          rule: profile().version,
          source: 'simulated',
          vision: true,
          voice: speech.available,
        });
      }
      if (req.method === 'GET' && req.url === '/api/ready')
        return reply(200, {
          stage: '52hz',
          rule: profile().version,
          source: profile().source,
          vision: true,
          voice: true,
        });
      if (req.method !== 'POST') return reply(405, { error: 'method' });
      // Only fixed playback milestones, no message content, recordings, IDs or levels.
      const audio =
        /^\/api\/audio\/(native|rtc|incoming|answer|heard|player|progress|submitted)$/.exec(
          req.url,
        );
      if (audio) {
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] || 0) > 0)
          return reply(413, { error: 'body_not_allowed' });
        encounter?.arrived('audio');
        encounter?.audio(audio[1]);
        log('audio.' + audio[1]);
        res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
        return;
      }
      if (jingyu && req.url === '/api/track/end') {
        const locked = jingyu.needsOnboarding();
        const decision = await readBody(req, 4096);
        if (locked && decision?.keep !== false) throw new ServiceError(403, 'onboarding_required');
        return reply(200, encounter.endFollow(decision));
      }
      const tracking = !!jingyu && req.url === '/api/track';
      if (!tracking && req.url !== '/api/match') return reply(404, { error: 'missing' });
      if (jingyu?.needsOnboarding()) throw new ServiceError(403, 'onboarding_required');
      // No queuing or starting another round when an upload is rejected.
      if (activeFrame) throw new ServiceError(429, 'busy');
      const follow = req.headers['x-jingyu-follow'];
      const still = follow === 'still';
      if (tracking) {
        track = encounter.beginTrack(req.headers['x-jingyu-match'], req.headers['x-jingyu-seq']);
      } else if (still && !stageWearable) {
        throw new ServiceError(400, 'invalid_follow');
      } else if (jingyu) {
        if (follow !== undefined && follow !== '1' && !still)
          throw new ServiceError(400, 'invalid_follow');
        encounter.arrived('scan');
        scan = encounter.beginScan(
          jingyu.personal && !stageWearable ? approximatePlace(req) : null,
        );
        if (!jingyu.personal && !whale.snapshot().settings.onboarded)
          throw new ServiceError(409, 'onboarding_required');
      }
      activeFrame = track?.controller ?? new AbortController();
      let snapshot;
      try {
        const start = now();
        const matchProfile = tracking
          ? undefined
          : jingyu?.personal
            ? whale.matchingProfile()
            : jingyu
              ? whale.matchingProfile(profile())
              : profile();
        if (jingyu?.personal && !visionReady() && (tracking || matchProfile.ready))
          throw new ServiceError(503, 'model_unavailable');
        const result = await analyzeImage(req, res, {
          detector,
          stylist,
          profile: matchProfile,
          capture: jingyu?.personal,
          controller: activeFrame,
          tracking,
          checkTrackLease: encounter?.sweep,
        });
        snapshot = !tracking && jingyu?.personal ? result.snapshot : undefined;
        if (res.destroyed) throw new ServiceError(400, 'body_aborted');
        if (tracking) return reply(200, encounter.finishTrack(track, result));
        const { view, diagnostic } = result;
        if (jingyu?.personal && !matchProfile.ready) view.reason = 'profile_not_ready';
        // A wearable scan never allocates a tracker, even with the old
        // continuous header. The first hit alone owns the swipe decision.
        const useFollow =
          !stageWearable && follow === '1' && !(jingyu?.personal && snapshotOnMatch === true);
        const response = jingyu
          ? encounter.finishScan(scan, view, useFollow, {
              snapshot,
              features: result.features,
            })
          : view;
        // Ownership moved to the validated round. Failed or late commits keep
        // their copy here for immediate erasure in finally.
        snapshot = undefined;
        if (jingyu)
          res.once('close', () => {
            if (!res.writableFinished) encounter.failScan(scan);
          });
        else permitUntil = view.state === 'found' ? now() + 90000 : 0;
        const counts = jingyu?.personal || (jingyu && view.state === 'empty') ? {} : diagnostic;
        log('scan.' + view.state, { ...counts, elapsedMs: now() - start });
        return reply(200, response);
      } finally {
        snapshot?.fill(0);
        activeFrame = undefined;
      }
    } catch (e) {
      if (scan) encounter.failScan(scan);
      if (track) encounter.failTrack(track, res.destroyed || req.aborted);
      if (e instanceof ServiceError) {
        if (!req.complete && !res.headersSent && !res.destroyed) {
          // Do not turn a bounded rejection into a socket reset while a large
          // upload is in flight. Discard the remaining chunks without storing.
          if (
            e.code === 'onboarding_required' ||
            (e.code === 'invalid_clip' && [413, 415].includes(e.status)) ||
            (['/api/whale/ingest', '/api/whale/account'].includes(req.url) &&
              e.code === 'BODY_TOO_LARGE') ||
            (req.url === '/api/match' && ['model_unavailable', 'encounter_busy'].includes(e.code))
          )
            req.on('data', (chunk) => chunk.fill(0)).resume();
          else res.setHeader('Connection', 'close');
        }
        return reply(e.status, { error: e.code });
      }
      const errors = {
        too_large: 413,
        bad_content_type: 415,
        bad_frame: 422,
        model_busy: 429,
        model_unavailable: 503,
        model_timeout: 504,
      };
      const status = Object.hasOwn(errors, e?.message) ? errors[e.message] : 500;
      log('scan.error', status);
      return reply(status, { error: status === 500 ? 'unavailable' : e.message });
    }
  });
  server.requestTimeout = 12000;
  server.headersTimeout = 8500;
  server.keepAliveTimeout = 5000;
  const timer = setInterval(() => void sweep(), 3000);
  timer.unref();
  return {
    server,
    selectedModel,
    async close() {
      clearInterval(timer);
      activeFrame?.abort(new ServiceError(503, 'closed'));
      detector?.close?.();
      stylist?.close?.();
      if (server.listening) {
        server.close();
        server.closeAllConnections();
      }
      await Promise.all([encounter?.close(), speech.close()]);
    },
  };
}

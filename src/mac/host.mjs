import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { makeService } from '../server/service.mjs';
import { longLetterSample } from '../server/jingyu-compose.mjs';
import { createSimulation } from './simulation.mjs';
import { findInk, inkAsset, lensBundle, inboxBundle } from './ink-source.mjs';
import { decodeShot, dynamic } from './web/scenes.mjs';
import { sentenceChoices } from './web/demo-speech.mjs';
import { snapshot } from './web/conversation.mjs';
import { demoVoice } from './demo-voice.mjs';
import { WAV_LIMIT, assertWave } from './web/recording.mjs';
import { peerGateway } from './personal-gateway.mjs';
import { ingestLimit } from './web/personal-data.mjs';
import { validPeerUid } from './web/rtc.mjs';

const require = createRequire(import.meta.url);
const assets = new Set([
  'desk.css',
  'desk.mjs',
  'whale.svg',
  'panel.css',
  'panel.mjs',
  'conversation.mjs',
  'rtc.mjs',
  'sender.mjs',
  'rail.mjs',
  'scenes.mjs',
  'ink.mjs',
  'controls.mjs',
  'peer.mjs',
  'personal-data.mjs',
  'personal.mjs',
  'location.mjs',
  'invitation.mjs',
  'reader.mjs',
  'recording.mjs',
  'demo-speech.mjs',
  'foreground.mjs',
  'inbox.mjs',
]);
const shared = new Set(['GET /api/encounter', 'POST /api/encounter', 'POST /api/encounter/media']);
const sender = new Set([
  'GET /api/ready',
  'GET /api/whale',
  'POST /api/whale',
  'GET /api/whale/status',
  'POST /api/match',
  'POST /api/track',
  'POST /api/track/end',
  'POST /api/encounter/compose',
  'POST /api/encounter/clip',
  'POST /voice/sessions',
  'POST /dictate/id/voice/sessions',
  'POST /dictate/text/voice/sessions',
]);
const here = (name) => new URL('web/' + name, import.meta.url);
const fail = (status = 400) => {
  throw Object.assign(Error('request_rejected'), { status });
};
const mime = (name) =>
  name.endsWith('.css')
    ? 'text/css'
    : name.endsWith('.svg')
      ? 'image/svg+xml'
      : name.endsWith('.wasm')
        ? 'application/wasm'
        : name.endsWith('.html')
          ? 'text/html'
          : 'text/javascript';

function send(res, status, body, type = 'application/json') {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': type + (type === 'application/wasm' ? '' : '; charset=utf-8'),
  });
  res.end(Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body));
}
async function listen(server) {
  server.requestTimeout = 12000;
  server.headersTimeout = 8000;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}
async function closeServer(server) {
  if (!server.listening) return;
  const done = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await done;
}
async function bounded(stream, limit) {
  const parts = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      parts.push(chunk);
      if (size > limit) fail(413);
    }
    return Buffer.concat(parts);
  } finally {
    for (const chunk of parts) chunk.fill(0);
  }
}
function sendWave(res, bytes) {
  try {
    assertWave(bytes);
  } catch {
    bytes.fill(0);
    fail(502);
  }
  if (res.destroyed || res.writableEnded) {
    bytes.fill(0);
    return;
  }
  res.once('close', () => bytes.fill(0));
  res.writeHead(200, {
    'Content-Type': 'audio/wav',
    'Content-Length': bytes.length,
    'Cache-Control': 'no-store',
  });
  res.end(bytes);
}
async function bodyOf(req, fixture) {
  if (req.method !== 'POST') return;
  const clip = req.url === '/api/encounter/clip';
  const limit = clip ? WAV_LIMIT : req.url === '/api/whale/ingest' ? ingestLimit : 4096;
  if (Number(req.headers['content-length']) > limit) fail(413);
  if (clip && req.headers['content-type'] !== 'audio/wav') fail(415);
  const body = await bounded(req, limit);
  if (clip) {
    if (!fixture?.generated(body)) {
      body.fill(0);
      fail(422);
    }
    return body;
  }
  if (req.url === '/api/match' || req.url === '/api/track') {
    try {
      const { scene, seq } = decodeShot(body);
      if (
        req.url === '/api/track'
          ? !dynamic(scene) || !seq || String(seq) !== req.headers['x-jingyu-seq']
          : seq !== 0
      )
        fail(422);
    } catch {
      fail(422);
    }
  } else if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) fail(415);
  return body;
}

// Each listener owns exactly one role. Neither a query, header, request body,
// nor a choice in the sending window can turn it into an approving client.
function proxy({ role, api, token, mode, expires, gate }) {
  const sample = role === 'sender' && mode === 'local' ? demoVoice() : null;
  // The upstream checks permission at the start AND end of a request. This
  // gateway buffers bounded uploads, so it must preserve the same boundary
  // even for a slowly arriving body straddling consent or an off/on cycle.
  let approvedClip;
  let update = 0;
  async function revoke(path, command) {
    // The Ink runtime can destroy a view without flushing its async onUnload.
    // Revoke only an interaction issued by that exact instance. Never obtain
    // the current id by polling, since a replacement may already be active.
    const result = await fetch(api + path, {
      method: 'POST',
      redirect: 'error',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(2000),
    });
    await result.body?.cancel();
  }
  const end = (id) => revoke('/api/encounter', { action: 'end', id });
  const stopTrack = (matchId) => revoke('/api/track/end', { matchId, keep: false });
  return async (req, res, view) => {
    const route = req.method + ' ' + req.url;
    if (Date.now() >= expires) fail(401);
    const personal = gate.personal?.admit(route);
    if (personal) {
      const body = await bodyOf(req);
      try {
        return send(res, 200, await personal(req.url, body));
      } finally {
        body?.fill(0);
      }
    }
    if (sample && route === 'GET /demo-letters') {
      return send(res, 200, {
        hello: '你好，很高兴认识你！',
        direct: '你怎么这么安静？',
        long: longLetterSample,
      });
    }
    if (sample && route === 'GET /demo-voice.wav') {
      const controller = new AbortController();
      res.once('close', () => controller.abort());
      try {
        return sendWave(res, await sample.sample(controller.signal));
      } catch {
        fail(503);
      }
    }
    const play = role === 'peer' && route === 'POST /api/encounter/play';
    const receiving =
      role === 'peer' &&
      req.url === '/api/encounter/receiving' &&
      ['GET', 'POST'].includes(req.method);
    if (!shared.has(route) && !(role === 'sender' && sender.has(route)) && !play && !receiving)
      fail(403);
    const clip = route === 'POST /api/encounter/clip';
    const permission = play ? approvedClip : null;
    if (play && (!permission || permission.owner !== view || view?.closed)) fail(403);
    const sequence = receiving && req.method === 'POST' ? ++update : 0;
    const generation = gate.generation;
    const draft = req.headers['x-jingyu-draft'];
    if (clip && (!draft || !/^[a-z0-9_.:-]{1,128}$/i.test(draft))) fail(400);
    const body = await bodyOf(req, sample);
    let command;
    if (play || sequence || route === 'POST /api/encounter') {
      try {
        command = JSON.parse(body);
      } catch {
        fail(400);
      }
    }
    if (
      play &&
      (permission !== approvedClip ||
        permission.owner?.closed ||
        command?.id !== permission.id ||
        command?.clientId !== permission.clientId)
    )
      fail(403);
    if (sequence) {
      if (gate.personal && command?.enabled === true) await gate.personal.confirmSource();
      if (sequence !== update) fail(409);
      if (command?.enabled === false && Object.keys(command).length === 1) gate.generation++;
    }
    if (
      generation !== gate.generation &&
      role === 'sender' &&
      ['invite', 'deliver'].includes(command?.action)
    )
      return send(res, 503, { error: 'delivery_unavailable' });
    const opening = view && ['invite', 'deliver', 'accept'].includes(command?.action);
    const headers = { authorization: 'Bearer ' + token };
    const follow = route === 'POST /api/match' && req.headers['x-jingyu-follow'] !== undefined;
    if (follow) {
      if (req.headers['x-jingyu-follow'] !== '1') fail(400);
      headers['x-jingyu-follow'] = '1';
    }
    if (route === 'POST /api/track') {
      const id = req.headers['x-jingyu-match'];
      if (!id || !/^[a-z0-9_.:-]{1,128}$/i.test(id)) fail(400);
      headers['x-jingyu-match'] = id;
      headers['x-jingyu-seq'] = req.headers['x-jingyu-seq'];
    }
    if (body)
      headers['content-type'] =
        req.url === '/api/match' || req.url === '/api/track'
          ? 'application/octet-stream'
          : 'application/json';
    if (clip) {
      headers['content-type'] = 'audio/wav';
      headers['x-jingyu-draft'] = draft;
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (!opening && !(view && follow)) res.once('close', cancel);
    try {
      const upstream = await fetch(api + req.url, {
        method: req.method,
        body,
        headers,
        redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(11000)]),
      });
      if (play && upstream.ok) {
        if (
          !/^audio\/wav(?:;|$)/i.test(upstream.headers.get('content-type') || '') ||
          !upstream.headers.get('cache-control')?.includes('no-store') ||
          Number(upstream.headers.get('content-length')) > WAV_LIMIT
        ) {
          await upstream.body?.cancel();
          fail(502);
        }
        const bytes = await bounded(upstream.body, WAV_LIMIT);
        if (permission !== approvedClip || permission.owner?.closed) {
          bytes.fill(0);
          fail(403);
        }
        return sendWave(res, bytes);
      }
      const data = await upstream.json();
      if (upstream.ok && shared.has(route) && data.mode !== mode) fail(502);
      if (view && upstream.ok && req.url === '/api/whale')
        view.chargeLevel = data.settings?.chargeLevel;
      if (view && upstream.ok && follow && data.follow && data.matchId) {
        const id = data.matchId;
        if (view.closed) await stopTrack(id);
        else {
          view.match = id;
          view.stop = () => stopTrack(id);
        }
      }
      if (
        view &&
        upstream.ok &&
        route === 'POST /api/track/end' &&
        view.match === JSON.parse(body).matchId
      )
        view.stop = undefined;
      if (upstream.ok && receiving) {
        if (typeof data.enabled !== 'boolean') fail(502);
        return send(res, 200, { enabled: data.enabled });
      }
      if (upstream.ok && opening && data.id) {
        const id = data.id;
        if (view.closed) await end(id);
        else {
          view.id = id;
          view.release = () => end(id);
        }
      }
      if (
        view &&
        view.id === data.id &&
        upstream.ok &&
        route.endsWith(' /api/encounter') &&
        !['pending', 'unread', 'accepted'].includes(data.status)
      )
        view.release = undefined;
      if (upstream.ok && route === 'POST /api/encounter/media') {
        if (mode === 'local') return send(res, 200, { mode });
        const { appId, channel, uid, token: rtcToken } = data;
        if (!appId || !channel || !validPeerUid(uid) || !rtcToken || data.connection) fail(502);
        // Only the temporary Web SDK join material travels to the receiver.
        return send(res, 200, { mode, appId, channel, uid, token: rtcToken });
      }
      if (!upstream.ok) {
        const code = /^[A-Za-z_]{1,45}$/.test(data?.error) ? data.error : 'unavailable';
        return send(res, upstream.status, { error: code });
      }
      // Reconstruct the receiver's public snapshot. Even an extra field in
      // an upstream reply cannot pass an original, draft or profile through.
      if ((role === 'peer' || data?.status === 'unread') && req.url === '/api/encounter') {
        const safe = snapshot(data, mode);
        const first = safe.messages[0];
        if (
          command?.action === 'accept' &&
          safe.status === 'accepted' &&
          safe.id === command.id &&
          first?.hasVoice &&
          !view?.closed
        ) {
          approvedClip = {
            id: safe.id,
            clientId: first.clientId,
            owner: view,
            revision: safe.revision,
          };
          if (view)
            view.forgetClip = () => {
              if (approvedClip?.owner === view) approvedClip = undefined;
            };
        } else if (
          approvedClip &&
          safe.revision >= approvedClip.revision &&
          (approvedClip.id !== safe.id || safe.status !== 'accepted' || !first?.hasVoice)
        ) {
          approvedClip = undefined;
        }
        return send(res, upstream.status, safe);
      }
      send(res, upstream.status, data);
    } finally {
      res.off('close', cancel);
      body?.fill(0);
    }
  };
}

function listener({ role, mode, ink, dashboard, proxyRequest, source }) {
  const views = new Map();
  const app = createServer(async (req, res) => {
    const origin = 'http://127.0.0.1:' + app.address().port;
    const cloud = mode === 'agora';
    const shell = role === 'desk';
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Permissions-Policy',
      cloud
        ? 'camera=(), geolocation=(self), microphone=(self)'
        : 'camera=(), geolocation=(), microphone=()',
    );
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'none'",
        "base-uri 'none'",
        "object-src 'none'",
        "form-action 'none'",
        "script-src 'self'" + (ink ? " 'wasm-unsafe-eval'" : ''),
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data:",
        "media-src 'self' blob:",
        "worker-src 'self' blob:",
        "connect-src 'self'" + (cloud ? ' https: wss:' : ''),
        'frame-src ' + (shell ? dashboard.sender + ' ' + dashboard.peer : "'none'"),
        'frame-ancestors ' + (shell || cloud ? "'none'" : dashboard.url),
      ].join('; '),
    );
    try {
      if (
        'http://' + req.headers.host !== origin ||
        (req.headers.origin && req.headers.origin !== origin)
      )
        fail(403);
      if (req.method === 'GET') {
        if (req.url === '/') {
          const page = await readFile(here(shell ? 'desk.html' : 'panel.html'), 'utf8');
          const content = shell
            ? page.replaceAll('@@SENDER@@', dashboard.sender).replaceAll('@@PEER@@', dashboard.peer)
            : page
                .replace('鲸遇 · 眼镜模拟器', cloud ? '鲸遇 · Mac 接收端' : '鲸遇 · 眼镜模拟器')
                .replace('@@ROLE@@', role)
                .replace('@@MODE@@', mode)
                .replace('@@SOURCE@@', source)
                .replace('@@INK@@', ink ? 'yes' : 'no');
          return send(res, 200, content, mime('page.html'));
        }
        if (req.url === '/favicon.ico') return res.writeHead(204).end();
        const name = req.url.slice(1);
        if (!cloud && ['personal-data.mjs', 'personal.mjs', 'location.mjs'].includes(name))
          fail(404);
        if (
          cloud &&
          [
            'desk.mjs',
            'desk.css',
            'rail.mjs',
            'foreground.mjs',
            'sender.mjs',
            'scenes.mjs',
            'ink.mjs',
            'inbox.mjs',
            'demo-speech.mjs',
          ].includes(name)
        )
          fail(404);
        if (assets.has(name)) return send(res, 200, await readFile(here(name)), mime(name));
        if (cloud && name === 'agora-sdk.js') {
          return send(res, 200, await readFile(require.resolve('agora-rtc-sdk-ng')), mime(name));
        }
        // Shared body validation and original pixel art only, never the
        // sender's configuration, service helpers, or private profile.
        if (
          !shell &&
          [
            'agent/pages/meet/model.js',
            'agent/pages/meet/pixel.js',
            'agent/pages/meet/courier.js',
          ].includes(name)
        )
          return send(res, 200, await readFile(new URL('../' + name, import.meta.url)), mime(name));
        if (
          role === 'sender' &&
          /^lens\/(api|model|lens|encounter|geometry|sound|hud|pixel|painter|paint|courier|location|visibility|menus|realhud)\.js$/.test(
            name,
          )
        )
          return send(
            res,
            200,
            await readFile(new URL('../agent/pages/meet/' + name.slice(5), import.meta.url)),
            mime(name),
          );
        if (ink && name.startsWith('ink/')) {
          const content = await inkAsset(ink, name.slice(4));
          if (content) return send(res, 200, content, mime(name));
          fail(404);
        }
      }
      if (shell) fail(404);
      // Browser navigations, foreign frames and cross-port fetches cannot use
      // a different role. Scripted tests use the same explicit local header.
      const site = req.headers['sec-fetch-site'];
      if (site ? site !== 'same-origin' : req.headers['x-jingyu-view'] !== '1') fail(403);
      const instance = req.headers['x-jingyu-ink'];
      const view = views.get(instance);
      if (
        ink &&
        req.method === 'GET' &&
        req.url === (role === 'peer' ? '/inbox-bundle' : '/lens-bundle')
      ) {
        const files =
          role === 'peer' ? await inboxBundle(origin) : await lensBundle(origin, { preview: true });
        if (instance) {
          if (view || !/^[0-9a-f-]{36}$/.test(instance) || views.size >= 32) fail(409);
          views.set(instance, { closed: false });
        }
        return send(res, 200, files);
      }
      if (instance && !view) fail(410);
      if (
        role === 'sender' &&
        view &&
        req.url === '/ink-source' &&
        ['GET', 'POST'].includes(req.method)
      ) {
        const scene = req.headers['x-jingyu-scene'];
        const sentence = req.headers['x-jingyu-sentence'];
        return send(res, 200, {
          scene: dynamic(scene) ? scene : null,
          sentence: sentenceChoices.includes(sentence) ? sentence : 'manual',
          chargeLevel: view.chargeLevel,
        });
      }
      if (view && req.method === 'POST' && req.url === '/ink/exit') {
        view.closed = true;
        views.delete(instance);
        view.forgetClip?.();
        await Promise.all([view.release?.(), view.stop?.()]);
        return send(res, 200, { closed: true });
      }
      await proxyRequest(req, res, view);
    } catch (error) {
      const status = Number.isInteger(error.status) ? error.status : 502;
      send(res, status, { error: status === 502 ? 'service_unavailable' : 'request_rejected' });
    }
  });
  return app;
}

async function start({ service, senderToken, peerToken, origin, ink, mode, personal }) {
  const expires = Date.now() + 2 * 60 * 60 * 1000;
  const hosts = [];
  const dashboard = {};
  const gate = { generation: 0, personal };
  let closing;
  function close() {
    return (closing ??= (async () => {
      await Promise.all([...hosts.map(closeServer), personal?.close()]);
      if (service) await service.close();
    })());
  }
  try {
    const api = service ? await listen(service.server) : origin;
    for (const role of mode === 'local' ? ['sender', 'peer', 'desk'] : ['peer']) {
      const token = role === 'peer' ? peerToken : senderToken;
      const server = listener({
        role,
        mode,
        source: personal?.source ?? 'simulated',
        ink: role === 'desk' ? null : ink,
        dashboard,
        proxyRequest: role === 'desk' ? null : proxy({ role, api, token, mode, expires, gate }),
      });
      hosts.push(server);
      dashboard[role] = await listen(server);
    }
    dashboard.url = dashboard.desk || dashboard.peer;
    return {
      url: dashboard.url,
      peer: dashboard.peer,
      sender: dashboard.sender,
      close,
      listening: () => hosts.some((host) => host.listening) || !!service?.server.listening,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function startLocal({
  now = Date.now,
  seed,
  inkRoot,
  file,
  initialBandDays,
  recognitionMs = 900,
} = {}) {
  const ink = await findInk(inkRoot);
  const senderToken = randomBytes(32).toString('hex');
  const peerToken = randomBytes(32).toString('hex');
  const service = makeService({
    ...createSimulation({ now, seed, file, initialBandDays, recognitionMs }),
    settings: { token: senderToken },
    peerToken,
    now,
  });
  return start({ service, senderToken, peerToken, ink, mode: 'local' });
}

// Attach only to the chosen loopback service. A sender also sees encounter
// state, so check the peer-only receiving route and real profile separately.
export function startAgoraPeer({ origin, peerToken }) {
  const personal = peerGateway(origin, peerToken);
  return personal.verify().then(() => start({ origin, peerToken, mode: 'agora', personal }));
}

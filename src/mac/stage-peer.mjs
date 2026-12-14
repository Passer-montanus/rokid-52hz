import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { PeerError, reject, stageGateway, stageRoutes } from './stage-gateway.mjs';

const loopback = '127.0.0.1';
const require = createRequire(import.meta.url);
function responseHeaders(mode) {
  const rtc = mode === 'agora';
  return {
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy':
      'camera=(), geolocation=(), display-capture=(), microphone=' + (rtc ? '(self)' : '()'),
    'Content-Security-Policy': [
      "default-src 'none'",
      "script-src 'self'",
      "style-src 'self'",
      "connect-src 'self'" + (rtc ? ' https: wss:' : ''),
      "media-src 'self' blob:",
      "worker-src 'self' blob:",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "form-action 'none'",
    ].join('; '),
  };
}
async function bodyOf(req) {
  if (
    req.headersDistinct['content-type']?.length !== 1 ||
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type']) ||
    req.headers['content-encoding']
  )
    reject(415);
  if (Number(req.headers['content-length']) > 1024) reject(413);
  const parts = [];
  let length = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if ((length += chunk.length) > 1024) reject(413);
    parts.push(chunk);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
    const body = JSON.parse(text);
    // Every allowed payload is flat. Count separators outside string tokens
    // before trusting the parse, which otherwise drops duplicate keys.
    const separators = text.match(/"(?:\\.|[^"\\])*"|:/g)?.filter((t) => t === ':') || [];
    if (
      !body ||
      Array.isArray(body) ||
      typeof body !== 'object' ||
      separators.length !== Object.keys(body).length
    )
      reject(400);
    return body;
  } catch {
    reject(400);
  }
}

// Only the UI's static module graph is exposed, never agent configuration,
// device adapters, application files or a directory supplied by the browser.
async function modules() {
  const assets = new Map();
  async function load(path) {
    if (assets.has(path)) return;
    const code = await readFile(new URL('..' + path, import.meta.url), 'utf8');
    assets.set(path, code);
    const root = new URL(path, 'http://local');
    for (const [, dependency] of code.matchAll(/\bfrom\s*['"](\.[^'"]+\.m?js)['"]/g)) {
      const next = new URL(dependency, root).pathname;
      if (
        !/^\/(?:mac\/web\/(?:stage-[a-z-]+|rtc|conversation|recording)\.mjs|agent\/pages\/meet\/[a-z0-9-]+\.js)$/.test(
          next,
        ) ||
        /\/(api|speech|capture|location)\.js$/.test(next)
      )
        throw Error('unexpected_peer_dependency');
      await load(next);
    }
  }
  await load('/mac/web/stage-peer.mjs');
  await load('/mac/web/stage-peer.css');
  return assets;
}

// Starting the listener does not log in a user, fetch a profile, alter the
// receiving switch, or register a nearby peer. Open its URL as a top-level window.
export async function startStagePeer({ origin, peerToken, port = 0, mode = 'agora' }) {
  if (
    !Number.isInteger(port) ||
    (port !== 0 && (port < 1024 || port > 65535 || [8792, 8793].includes(port)))
  )
    throw Error('invalid_stage_port');
  const gateway = stageGateway({ origin, peerToken, mode });
  const headers = responseHeaders(mode);
  const html = await readFile(new URL('./web/stage-peer.html', import.meta.url), 'utf8');
  const assets = await modules();
  const pages = new Map();
  let url, host, closing;
  function document() {
    const key = randomBytes(24).toString('hex');
    if (pages.size >= 32) {
      for (const [id, page] of pages) {
        if (!gateway.owns(page)) {
          pages.delete(id);
          break;
        }
      }
    }
    pages.set(key, { ended: 0 });
    const { visible, frequencyHz } = gateway.controls();
    return html
      .replace('@@WINDOW@@', key)
      .replace('@@MODE@@', mode)
      .replace('@@VISIBLE@@', String(visible))
      .replace('@@FREQUENCY@@', String(frequencyHz ?? ''));
  }
  const server = createServer(
    {
      maxHeaderSize: 8192,
      headersTimeout: 5000,
      requestTimeout: 5000,
      connectionsCheckingInterval: 1000,
    },
    async (req, res) => {
      function send(status, data, type = 'application/json') {
        if (Buffer.isBuffer(data)) {
          if (res.destroyed || res.writableEnded) return data.fill(0);
          res.writeHead(200, {
            ...headers,
            'Content-Length': data.length,
            'Content-Type': 'audio/wav',
          });
          res.once('close', () => data.fill(0));
          res.end(data);
          return;
        }
        if (res.destroyed || res.writableEnded) return;
        if (status >= 400) res.setHeader('Connection', 'close');
        res.writeHead(status, { ...headers, 'Content-Type': type + '; charset=utf-8' });
        res.end(typeof data === 'string' ? data : JSON.stringify(data));
      }
      try {
        const h = req.headers;
        const site = h['sec-fetch-site'];
        // A user may open the peer from another loopback port with noreferrer.
        // This exception serves the document only, never a frame or any API.
        const navigation =
          req.method === 'GET' &&
          req.url === '/' &&
          h['sec-fetch-mode'] === 'navigate' &&
          h['sec-fetch-dest'] === 'document' &&
          (site === 'none' || (site === 'same-site' && h['sec-fetch-user'] === '?1'));
        if (
          closing ||
          req.socket.remoteAddress !== loopback ||
          req.headersDistinct.host?.length !== 1 ||
          h.host !== host ||
          (h.origin !== undefined && h.origin !== url) ||
          (site !== undefined && site !== 'same-origin' && !navigation) ||
          ['iframe', 'frame', 'embed', 'object'].includes(h['sec-fetch-dest']) ||
          (req.url !== '/' &&
            (h['sec-fetch-mode'] === 'navigate' || h['sec-fetch-dest'] === 'document')) ||
          Object.keys(h).some(
            (n) => n === 'forwarded' || n.startsWith('x-forwarded-') || n === 'authorization',
          )
        )
          reject(403);
        if (req.method === 'GET') {
          if (h['transfer-encoding'] || Number(h['content-length']) > 0) reject(400);
          if (req.url === '/') return send(200, document(), 'text/html');
          if (req.url === '/favicon.ico') return send(204, '');
          if (req.url === '/agora-sdk.js' && mode === 'agora')
            return send(
              200,
              await readFile(require.resolve('agora-rtc-sdk-ng'), 'utf8'),
              'text/javascript',
            );
          if (assets.has(req.url))
            return send(
              200,
              assets.get(req.url),
              req.url.endsWith('.css') ? 'text/css' : 'text/javascript',
            );
        }
        if (!stageRoutes.has(req.method + ' ' + req.url)) reject(404);
        const page = pages.get(h['x-jingyu-window']);
        const visit = Number(h['x-jingyu-visit']);
        if (
          !page ||
          !Number.isSafeInteger(visit) ||
          visit < 1 ||
          (req.method === 'POST' && h.origin !== url)
        )
          reject(403);
        const entry = req.method === 'POST' ? gateway.admission(page, visit, req.url) : undefined;
        const body = req.method === 'POST' ? await bodyOf(req) : undefined;
        if (
          closing ||
          (req.method === 'POST' && !req.complete) ||
          pages.get(h['x-jingyu-window']) !== page
        )
          reject(410);
        send(200, await gateway.request(page, visit, req.url, body, entry));
      } catch (error) {
        const status = error instanceof PeerError ? error.status : 503;
        send(status, { error: status === 503 ? 'unavailable' : 'rejected' });
      }
    },
  );
  server.listen(port, loopback);
  await once(server, 'listening');
  host = loopback + ':' + server.address().port;
  url = 'http://' + host;
  return {
    url,
    peer: url,
    close() {
      if (!closing) {
        const stopped = once(server, 'close');
        server.close();
        server.closeAllConnections();
        pages.clear();
        assets.clear();
        closing = Promise.all([gateway.close(), stopped]).then(() => {});
      }
      return closing;
    },
  };
}

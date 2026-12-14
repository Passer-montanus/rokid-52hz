// A local-only wearer view. It wraps the very same controller as the AIX.
// The service credential is never sent to the page. No camera or audio input.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { developmentOrigin, validGrant } from '../../mac/development.mjs';
import { decodeShot } from '../../mac/web/scenes.mjs';

const routes = new Set([
  'GET /api/ready',
  'GET /api/whale',
  'POST /api/whale',
  'POST /api/match',
  'POST /api/track',
  'POST /api/track/end',
  'GET /api/moment',
  'POST /api/moment',
  'GET /api/nearby/current',
  'POST /api/nearby/match',
  'POST /api/nearby/confirm',
  'GET /api/encounter',
  'POST /api/encounter',
  'POST /api/encounter/compose',
  'POST /api/encounter/media',
  'GET /voice/model',
  'POST /voice/model',
]);
const safeHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), display-capture=()',
  'Content-Security-Policy':
    "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const webRoot = new URL('../../', import.meta.url);
export async function wearerAssets() {
  const assets = new Map();
  async function load(path) {
    if (assets.has(path)) return;
    if (
      !/^\/(?:agent\/pages\/meet\/[a-z0-9-]+\.js|mac\/web\/scenes\.mjs|scripts\/stage\/(?:ports|view)\.mjs)$/.test(
        path,
      ) ||
      /\/(?:capture|speech)\.js$/.test(path)
    )
      throw Error('bad_view_module');
    const value = await readFile(new URL(path.slice(1), webRoot), 'utf8');
    assets.set(path, value);
    for (const [, spec] of value.matchAll(/\b(?:from|import)\s*['"](\.[^'"]+\.m?js)['"]/g))
      await load(new URL(spec, 'http://wearer' + path).pathname);
  }
  await load('/scripts/stage/view.mjs');
  assets.set(
    '/mac/web/stage-peer.css',
    await readFile(new URL('mac/web/stage-peer.css', webRoot), 'utf8'),
  );
  assets.set('/view.css', await readFile(new URL('view.css', import.meta.url), 'utf8'));
  return assets;
}

async function body(req, geometry) {
  const type = geometry ? 'application/octet-stream' : 'application/json';
  const max = geometry ? 128 : 4096;
  if (
    req.headersDistinct['content-type']?.length !== 1 ||
    req.headers['content-type'] !== type ||
    req.headers['content-encoding'] ||
    Number(req.headers['content-length']) > max
  )
    throw Error('content');
  let size = 0;
  const chunks = [];
  for await (const piece of req.iterator({ destroyOnReturn: false })) {
    if ((size += piece.length) > max) throw Error('size');
    chunks.push(piece);
  }
  const result = Buffer.concat(chunks);
  if (geometry) decodeShot(result);
  else {
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(result));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('content');
    if (req.url === '/api/nearby/match' && Object.keys(data).length) throw Error('unexpected_peer');
  }
  return result;
}
function allowedOrigin(req, url) {
  const h = req.headers,
    site = h['sec-fetch-site'],
    destination = h['sec-fetch-dest'];
  const direct =
    req.url === '/' &&
    req.method === 'GET' &&
    site === 'none' &&
    h['sec-fetch-mode'] === 'navigate' &&
    destination === 'document';
  return (
    req.socket.remoteAddress === '127.0.0.1' &&
    req.headersDistinct.host?.length === 1 &&
    h.host === url.slice(7) &&
    (h.origin === undefined || h.origin === url) &&
    (site === undefined || site === 'same-origin' || direct) &&
    !['iframe', 'frame', 'object', 'embed'].includes(destination) &&
    (req.url === '/' || (h['sec-fetch-mode'] !== 'navigate' && destination !== 'document')) &&
    !Object.keys(h).some(
      (name) => name === 'forwarded' || name.startsWith('x-forwarded-') || name === 'authorization',
    )
  );
}
export async function startWearer({ origin, senderToken, peerURL }) {
  developmentOrigin(origin);
  developmentOrigin(new URL(peerURL).origin);
  if (!validGrant(senderToken) || new URL(peerURL).href !== new URL(peerURL).origin + '/')
    throw Error('invalid_wearer_configuration');
  const assets = await wearerAssets();
  const id = randomBytes(24).toString('hex');
  const page = (await readFile(new URL('view.html', import.meta.url), 'utf8'))
    .replace('@@SESSION@@', id)
    .replace('@@PEER@@', peerURL);
  let url, closing;
  const server = createServer(
    {
      maxHeaderSize: 8192,
      headersTimeout: 5000,
      requestTimeout: 5000,
      connectionsCheckingInterval: 1000,
    },
    async (req, res) => {
      function reply(status, data = {}, type = 'application/json') {
        if (res.destroyed || res.writableEnded) return;
        if (status >= 400) res.setHeader('Connection', 'close');
        res.writeHead(status, { ...safeHeaders, 'Content-Type': type + '; charset=utf-8' });
        res.end(typeof data === 'string' ? data : JSON.stringify(data));
      }
      if (closing || !url || !allowedOrigin(req, url)) return reply(403);
      if (req.method === 'GET') {
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0)
          return reply(400);
        if (req.url === '/') return reply(200, page, 'text/html');
        if (req.url === '/favicon.ico') return reply(204, '');
        if (assets.has(req.url))
          return reply(
            200,
            assets.get(req.url),
            req.url.endsWith('.css') ? 'text/css' : 'text/javascript',
          );
      }
      if (!routes.has(req.method + ' ' + req.url)) return reply(404);
      if (req.headers['x-view'] !== id || (req.method === 'POST' && req.headers.origin !== url))
        return reply(403);
      let data;
      const mask = req.url === '/api/match' || req.url === '/api/track';
      try {
        if (req.method === 'POST') data = await body(req, mask);
      } catch {
        return reply(400);
      }
      if (closing || (req.method === 'POST' && !req.complete)) return reply(410);
      const headers = { authorization: 'Bearer ' + senderToken };
      if (req.url === '/api/nearby/current' && req.headers['x-jingyu-match'])
        headers['x-jingyu-match'] = req.headers['x-jingyu-match'];
      if (data) headers['content-type'] = mask ? 'application/octet-stream' : 'application/json';
      if (mask)
        for (const key of ['x-jingyu-follow', 'x-jingyu-match', 'x-jingyu-seq'])
          if (req.headers[key]) headers[key] = req.headers[key];
      try {
        const upstream = await fetch(origin + req.url, {
          method: req.method,
          headers,
          body: data,
          redirect: 'error',
          signal: AbortSignal.timeout(mask ? 9500 : 12000),
        });
        const value = await upstream.json();
        // A local window can never use or receive a remote room credential.
        if (req.url === '/api/encounter/media' && upstream.ok)
          return value?.mode === 'local' ? reply(200, { mode: 'local' }) : reply(403);
        return reply(upstream.status, value);
      } catch {
        return reply(503, { error: 'unavailable' });
      }
    },
  );
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  url = 'http://127.0.0.1:' + server.address().port;
  return {
    url,
    close() {
      return (closing ??= new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }));
    },
  };
}

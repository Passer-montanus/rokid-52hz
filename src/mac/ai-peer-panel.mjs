// Local projection of the dedicated AI peer. The owner supplies two callbacks;
// this process needs no device, media client, service credentials or log files.
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';

const phases = new Set([
  'idle',
  'unread',
  'writing',
  'text',
  'invited',
  'joining',
  'voice',
  'ended',
  'error',
]);
const loopback = '127.0.0.1';
const bodyLimit = 64;
const policy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
].join('; ');
const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': policy,
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), display-capture=(), autoplay=()',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function lines(rows) {
  return Array.from(rows, ({ role, text }) => {
    if ((role !== 'sender' && role !== 'peer') || typeof text !== 'string') throw Error('invalid_line');
    return { role, text };
  });
}

// Rebuild the public shape, including each line. Inactive content must never
// reach the browser, even if a late upstream cleanup still has it in memory.
function project(state) {
  const { enabled, phase, messages, captions, incoming, outgoing, expiresAt } = state;
  if (
    ![enabled, incoming, outgoing].every((v) => typeof v === 'boolean') ||
    !phases.has(phase) ||
    !Array.isArray(messages) ||
    !Array.isArray(captions) ||
    !(expiresAt === null || Number.isSafeInteger(expiresAt))
  )
    throw Error('invalid_snapshot');
  const expired = expiresAt !== null && expiresAt <= Date.now();
  const visible = phase === 'error' ? 'error' : !enabled ? 'idle' : expired ? 'ended' : phase;
  const voice = visible === 'voice';
  return {
    enabled,
    phase: visible,
    messages: visible === 'writing' || visible === 'text' ? lines(messages) : [],
    captions: voice ? lines(captions) : [],
    incoming: voice && incoming,
    outgoing: voice && outgoing,
    expiresAt: ['idle', 'ended', 'error'].includes(visible) ? null : expiresAt,
  };
}

class RequestError extends Error {}
const reject = (status) => {
  throw Object.assign(new RequestError(), { status });
};
async function choice(req) {
  if (
    req.headersDistinct['content-type']?.length !== 1 ||
    !/^application\/json(?:[ \t]*;[ \t]*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '') ||
    req.headers['content-encoding'] !== undefined
  )
    reject(415);
  if (Number(req.headers['content-length']) > bodyLimit) reject(413);
  const body = Buffer.alloc(bodyLimit);
  let size = 0;
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (size + chunk.length > bodyLimit) reject(413);
      chunk.copy(body, size);
      size += chunk.length;
    }
    // Accept only JSON whitespace and one literal key. JSON.parse alone
    // would silently accept a second, contradictory "enabled" member.
    const value =
      /^[ \t\r\n]*\{[ \t\r\n]*"enabled"[ \t\r\n]*:[ \t\r\n]*(true|false)[ \t\r\n]*\}[ \t\r\n]*$/.exec(
        body.toString('utf8', 0, size),
      );
    if (!value) reject(400);
    return value[1] === 'true';
  } finally {
    body.fill(0);
  }
}

export async function startAiPeerPanel({ read, setEnabled, port = 0 }) {
  if (
    typeof read !== 'function' ||
    typeof setEnabled !== 'function' ||
    !Number.isInteger(port) ||
    (port !== 0 && (port < 1024 || port > 65535 || [8792, 8793].includes(port)))
  )
    throw Error('invalid_panel_settings');

  const asset = (ext) => readFile(new URL('./web/ai-peer.' + ext, import.meta.url), 'utf8');
  const [html, css, script] = await Promise.all(['html', 'css', 'mjs'].map(asset));
  // Same-origin requests also need proof that this instance's document was
  // loaded. The value is local to this listener and never appears in a URL.
  const view = randomBytes(24).toString('hex');
  const assets = new Map([
    ['/', ['text/html', html.replace('@@VIEW@@', view)]],
    ['/ai-peer.css', ['text/css', css]],
    ['/ai-peer.mjs', ['text/javascript', script]],
  ]);
  let url, host, closing;
  let changing = false,
    issued = 0,
    latest = 0;
  const server = createServer(
    {
      maxHeaderSize: 8192,
      headersTimeout: 5000,
      requestTimeout: 5000,
      connectionsCheckingInterval: 1000,
    },
    async (req, res) => {
      function send(status, data, mime = 'application/json') {
        if (res.destroyed || res.writableEnded) return;
        if (status >= 400) res.setHeader('Connection', 'close');
        res.writeHead(status, { ...headers, 'Content-Type': mime + '; charset=utf-8' });
        res.end(typeof data === 'string' ? data : JSON.stringify(data));
      }
      try {
        const h = req.headers;
        const site = h['sec-fetch-site'];
        if (
          closing ||
          req.socket.remoteAddress !== loopback ||
          req.headersDistinct.host?.length !== 1 ||
          h.host !== host ||
          (h.origin !== undefined && h.origin !== url) ||
          (site !== undefined && site !== 'same-origin' && !(req.url === '/' && site === 'none')) ||
          h.forwarded !== undefined ||
          h['x-forwarded-host'] !== undefined ||
          h['x-forwarded-for'] !== undefined ||
          h['x-forwarded-proto'] !== undefined ||
          h.authorization !== undefined
        )
          reject(403);
        if (req.method === 'GET' && (h['transfer-encoding'] || Number(h['content-length']) > 0)) reject(400);
        const file = assets.get(req.url);
        if (file && req.method === 'GET') return send(200, file[1], file[0]);
        if (req.url !== '/api/state' && req.url !== '/api/enabled') reject(404);
        if (h['x-jingyu-panel'] !== view) reject(403);
        if (req.url === '/api/state') {
          if (req.method !== 'GET') reject(405);
          return send(200, project(read()));
        }
        if (req.method !== 'POST') reject(405);
        if (h.origin !== url) reject(403);
        const ticket = ++issued;
        const desired = await choice(req);
        if (closing || res.destroyed || !req.complete) return;
        if (changing || ticket < latest) reject(409);
        latest = ticket;
        changing = true;
        try {
          await setEnabled(desired);
          if (closing || res.destroyed) return;
          const result = project(read());
          if (result.enabled !== desired) reject(409);
          return send(200, result);
        } finally {
          changing = false;
        }
      } catch (error) {
        const code = error instanceof RequestError ? error.status : 503;
        send(code, { error: code === 503 ? 'unavailable' : 'rejected' });
      }
    },
  );
  server.listen(port, loopback);
  await once(server, 'listening');
  host = loopback + ':' + server.address().port;
  url = 'http://' + host;
  return {
    url,
    async close() {
      if (!closing) {
        closing = once(server, 'close');
        server.close();
        server.closeAllConnections();
        assets.clear();
      }
      await closing;
    },
  };
}

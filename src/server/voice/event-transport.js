import { lookup } from 'node:dns/promises';
import { Agent, request } from 'node:https';
import { connect } from 'node:tls';
import { Readable } from 'node:stream';
import { eventChatURL, eventSpeechURL } from './guide-models.js';

// A TCP handshake on one address may succeed while TLS never completes.
// Resolve the official hostname on each new connection. Race *only* the
// handshakes and give HTTPS exactly one authenticated socket. No HTTP body
// or credential is sent to any contender before the winner is picked.
const gateway = new URL(eventChatURL).hostname;
export const liveHost = 'generativelanguage.googleapis.com';
export async function eventSocket(host, resolve = lookup, dial = connect) {
  if (host !== gateway && host !== liveHost) throw Error('unsupported_origin');
  const addresses = await resolve(host, { all: true });
  const sockets = new Set();
  let winner;
  try {
    winner = await Promise.any(
      addresses.slice(0, 8).map(
        ({ address }) =>
          new Promise((ok, fail) => {
            const socket = dial({
              host: address,
              port: 443,
              servername: host,
              rejectUnauthorized: true,
              ALPNProtocols: ['http/1.1'],
            });
            sockets.add(socket);
            function rejected() {
              fail(Error('tls_unavailable'));
            }
            socket.once('error', rejected);
            socket.once('close', rejected);
            const expire = () => socket.destroy(Error('tls_timeout'));
            socket.setTimeout(4800, expire);
            socket.once('secureConnect', () => {
              if (!socket.authorized) return rejected();
              socket.setTimeout(0);
              socket.removeListener('timeout', expire);
              socket.removeListener('error', rejected);
              socket.removeListener('close', rejected);
              ok(socket);
            });
          }),
      ),
    );
    return winner;
  } finally {
    for (const socket of sockets) if (socket !== winner) socket.destroy();
  }
}

class EventPool extends Agent {
  createConnection(_options, callback) {
    if (![gateway, liveHost].includes(_options.host) || Number(_options.port) !== 443)
      return callback(Error('unsupported_origin'));
    eventSocket(_options.host).then(
      (socket) => callback(null, socket),
      () => callback(new Error('tls_unavailable')),
    );
  }
}
const agent = new EventPool({ keepAlive: true, maxSockets: 6, maxFreeSockets: 3, timeout: 15000 });
export const liveAgent = new EventPool({ keepAlive: false, maxSockets: 8 });

// Fixed JSON POST interface. Never redirect, never forward gateway credentials
// to another origin. The caller bounds the streamed response and cancellation.
export function eventFetch(url, { method, signal, headers, body }) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    if (
      ![eventChatURL, eventSpeechURL].includes(url) ||
      method !== 'POST' ||
      typeof body !== 'string'
    )
      return reject(Error('invalid_gateway'));
    const req = request(
      url,
      { agent, method, signal, headers: { ...headers, 'Content-Length': Buffer.byteLength(body) } },
      (res) => {
        // The caller's AbortSignal still bounds the whole turn. Do not keep
        // the wait-for-headers timer running during a buffered PCM stream.
        req.setTimeout(0);
        const status = res.statusCode;
        if (status < 200 || status === 204 || status === 205 || status === 304) {
          res.resume();
          return reject(Error('empty_response'));
        }
        resolve(new Response(Readable.toWeb(res), { status, headers: res.headers }));
      },
    );
    // A connected TLS socket can still go idle before the first byte.
    // Once headers arrive, the provider may pause between audio chunks.
    req.setTimeout(url === eventSpeechURL ? 8000 : 14000, () => req.destroy());
    req.on('error', () => reject(new TypeError('gateway_unavailable')));
    req.end(body);
  });
}

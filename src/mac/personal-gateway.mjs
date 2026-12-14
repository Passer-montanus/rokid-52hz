import { developmentOrigin, validGrant } from './development.mjs';
import { parseBatch, personalView, positionError, validSettings } from './web/personal-data.mjs';

const position = '/api/nearby/position';
const profile = '/api/whale';
const ingest = '/api/whale/ingest';
const routes = new Set(['GET ' + profile, 'POST ' + profile, 'POST ' + ingest, 'POST ' + position]);
const reject = (status) => {
  throw Object.assign(Error('personal_request_failed'), { status });
};

// Only the Mac process has the peer bearer. Keep these routes separate from
// the synthetic three-origin demo, including on connection loss.
export function peerGateway(origin, token) {
  developmentOrigin(origin);
  if (!validGrant(token)) throw Error('isolated_peer_required');
  let closed = false,
    sequence = 0,
    latest = 0,
    mayHaveFix = false;
  let pending = Promise.resolve(),
    source;

  async function request(path, body) {
    const response = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(3500),
    });
    if (!response.ok || !/^application\/json\b/i.test(response.headers.get('content-type') || '')) {
      await response.body?.cancel();
      reject([400, 401, 403, 409, 413, 503].includes(response.status) ? response.status : 502);
    }
    return response.json();
  }

  async function verify() {
    const access = await request('/api/encounter/receiving');
    if (typeof access?.enabled !== 'boolean') throw Error('peer_required');
    const state = await request('/api/encounter');
    if (state?.mode !== 'agora') throw Error('agora_required');
    source = personalView(await request(profile), source).source;
  }

  async function confirmSource() {
    if (closed || !source) reject(410);
    personalView(await request(profile), source);
    if (closed) reject(410);
  }

  // Take the ticket before buffering the browser body. Send writes in order:
  // an old, slow fix must never become visible after a withdrawal was confirmed.
  function admit(route) {
    if (closed || !routes.has(route)) return;
    if (!source || (route === 'POST ' + ingest && source !== 'personal')) reject(403);
    const ticket = route === 'POST ' + position ? ++sequence : 0;
    return async (path, bytes) => {
      if (closed) reject(410);
      let body;
      if (bytes) {
        try {
          const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
          body = path === ingest ? parseBatch(text) : JSON.parse(text);
        } catch {
          reject(400);
        }
      }
      if (path === profile && bytes && !validSettings(body)) reject(400);
      if (!ticket) {
        // A restarted service may have selected a different profile. Do not
        // forward settings or samples from a page bound to the old source.
        if (bytes) await confirmSource();
        return personalView(await request(path, body), source);
      }
      if (
        !body ||
        Object.keys(body).length !== 1 ||
        !Object.hasOwn(body, 'position') ||
        (body.position !== null && positionError(body.position, Date.now()))
      )
        reject(400);
      // Only a complete, validated update can supersede a withdrawal. An
      // interrupted request (or malformed JSON) must not cancel the last one.
      if (body.position !== null) await confirmSource();
      if (ticket < latest) reject(409);
      latest = ticket;
      return write(body, ticket);
    };
  }
  function write(body, ticket) {
    const job = pending.then(async () => {
      if (ticket !== latest) reject(409);
      if (body.position !== null) {
        if (positionError(body.position, Date.now())) reject(400);
        mayHaveFix = true;
      }
      const result = await request(position, body);
      if (result?.ok !== true) reject(502);
      if (body.position === null) mayHaveFix = false;
      return { ok: true };
    });
    pending = job.catch(() => {});
    return job;
  }
  async function close() {
    closed = true;
    latest = ++sequence;
    await pending;
    if (mayHaveFix) await write({ position: null }, latest);
  }
  return {
    verify,
    confirmSource,
    admit,
    close,
    get source() {
      return source;
    },
  };
}

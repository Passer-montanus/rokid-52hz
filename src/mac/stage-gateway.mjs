// The stage window never gets an upstream token or a pass-through HTTP client.
import { developmentOrigin, validGrant } from './development.mjs';
import { validateWhaleSettings } from '../server/whale-profile.mjs';
import { impactIntensity, readProfile, validMomentId } from '../agent/pages/meet/model.js';
import { snapshot, validBody } from './web/conversation.mjs';
import { validPeerUid } from './web/rtc.mjs';
import { assertWave, WAV_LIMIT } from './web/recording.mjs';
import { validClientId } from '../server/encounter-wire.mjs';

const whale = '/api/whale';
const receiving = '/api/encounter/receiving';
const presence = '/api/nearby/presence';
const current = '/api/nearby/current';
const chat = '/api/encounter';
const play = chat + '/play';
const media = chat + '/media';
export const stageRoutes = new Set([
  'GET ' + whale,
  'POST ' + whale,
  'GET ' + receiving,
  'POST ' + receiving,
  'POST ' + presence,
  'GET ' + current,
  'GET ' + chat,
  'POST ' + chat,
  'POST ' + play,
  'POST ' + media,
]);
const LEASE_MS = 12000;

export class PeerError extends Error {
  constructor(status) {
    super('peer_request_failed');
    this.status = status;
  }
}
export function reject(status) {
  throw new PeerError(status);
}
function exact(value, fields) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    fields.length === Object.keys(value).length &&
    fields.every((key) => Object.hasOwn(value, key))
  );
}
function pick(value, fields) {
  if (value == null) return null;
  const result = {};
  for (const field of fields) {
    const v = value[field];
    if (v === null || ['boolean', 'number', 'string'].includes(typeof v)) result[field] = v;
  }
  return result;
}
// Project every nested record. Never shuttle raw windows, identity metadata,
// a sender snapshot or future server fields into the operator's browser.
function profile(raw) {
  if (
    raw?.source !== 'public-replay' ||
    raw.wearable !== true ||
    raw.demoPeer != null ||
    (raw.role !== undefined && raw.role !== 'peer')
  )
    reject(403);
  const p = raw.portrait;
  const result = {
    ...pick(raw, ['source', 'wearable', 'ready', 'sampledAt', 'nameSource']),
    settings: pick(raw.settings, [
      'userId',
      'gender',
      'preference',
      'threshold',
      'impactStyle',
      'chargeLevel',
      'onboarded',
    ]),
    live: pick(raw.live, ['heartRateBpm', 'steps']),
    portrait:
      p == null
        ? null
        : {
            ...pick(p, ['days', 'sleepHours', 'restingBpm', 'frequencyHz']),
            band: pick(p.band, ['lowHz', 'highHz', 'days', 'maxDays']),
            trendHz:
              Array.isArray(p.trendHz) && p.trendHz.every(Number.isFinite)
                ? p.trendHz.slice(-7)
                : [],
            historyHz: Array.isArray(p.historyHz)
              ? p.historyHz
                  .slice(-30)
                  .map((row) => pick(row, ['at', 'lowHz', 'frequencyHz', 'highHz']))
              : [],
          },
  };
  readProfile(result, Date.now(), 'public-replay');
  return result;
}
function round(raw) {
  if (raw?.state === 'empty') return { state: 'empty' };
  if (
    raw?.state !== 'found' ||
    raw.route !== 'nearby' ||
    !validMomentId(raw.matchId) ||
    !Number.isSafeInteger(raw.expiresAt) ||
    typeof raw.canContact !== 'boolean' ||
    raw.demoPeer != null
  )
    reject(502);
  impactIntensity(raw.score, raw.appliedThreshold);
  if (raw.expiresAt <= Date.now()) return { state: 'empty' };
  return pick(raw, [
    'state',
    'route',
    'matchId',
    'expiresAt',
    'score',
    'appliedThreshold',
    'canContact',
  ]);
}
function validate(path, body) {
  if (path === presence) {
    if (
      !exact(body, ['online', 'visible', 'frequencyHz']) ||
      typeof body.online !== 'boolean' ||
      typeof body.visible !== 'boolean'
    )
      reject(400);
    const hz = body.frequencyHz;
    if (hz !== null && (!Number.isInteger(hz * 10) || typeof hz !== 'number' || hz < 47 || hz > 57))
      reject(400);
  } else if (path === receiving) {
    if (!exact(body, ['enabled']) || typeof body.enabled !== 'boolean') reject(400);
  } else if (path === chat || path === play || path === media) {
    if (!validMomentId(body?.id)) reject(400);
    if (path === media) {
      if (!exact(body, ['id'])) reject(400);
    } else if (path === play) {
      if (!exact(body, ['id', 'clientId']) || !validClientId(body.clientId)) reject(400);
    } else if (body.action === 'send') {
      if (
        !exact(body, ['id', 'action', 'text', 'clientId']) ||
        !validBody(body.text) ||
        !validClientId(body.clientId)
      )
        reject(400);
    } else if (
      !exact(body, ['id', 'action']) ||
      !['accept', 'decline', 'end'].includes(body.action)
    ) {
      reject(403);
    }
  } else if (path === whale) {
    try {
      return validateWhaleSettings(body, { personal: true });
    } catch {
      reject(400);
    }
  } else reject(403);
  return body;
}

async function wave(response) {
  const size = Number(response.headers.get('content-length'));
  if (
    !/^audio\/wav(?:;|$)/i.test(response.headers.get('content-type')) ||
    !response.headers.get('cache-control')?.includes('no-store') ||
    !Number.isSafeInteger(size) ||
    size <= 44 ||
    size > WAV_LIMIT
  ) {
    await response.body?.cancel();
    reject(502);
  }
  const bytes = Buffer.alloc(size);
  let length = 0;
  try {
    for await (const chunk of response.body) {
      if (length + chunk.length > size) reject(502);
      bytes.set(chunk, length);
      length += chunk.length;
    }
    if (length !== size) reject(502);
    assertWave(bytes);
    return bytes;
  } catch {
    bytes.fill(0);
    reject(502);
  }
}

export function stageGateway({ origin, peerToken, mode = 'agora' }) {
  developmentOrigin(origin);
  if (!validGrant(peerToken) || !['agora', 'local'].includes(mode))
    throw Error('isolated_peer_required');
  let owner,
    closed = false,
    writes = Promise.resolve();
  // Keep only acknowledged operator choices for the life of this launcher.
  // Reloading a document must not silently make an invisible peer visible.
  let controls = { visible: true, frequencyHz: null };
  // Only browser-driven requests renew a lease. There is deliberately no
  // interval here. Serial writes ensure withdrawal follows an in-flight update.
  function write(fn) {
    const result = writes.then(fn);
    writes = result.catch(() => {});
    return result;
  }
  async function upstream(path, body, signal) {
    const timeout = AbortSignal.timeout(path === chat && body ? 9500 : path === play ? 5300 : 2400);
    const response = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + peerToken, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      reject([400, 401, 403, 409, 410, 429].includes(response.status) ? response.status : 503);
    }
    if (path === play) return wave(response);
    const result = await response.json();
    if (path === chat) return snapshot(result, mode);
    if (path === media) {
      if (mode === 'local' && exact(result, ['mode']) && result.mode === 'local') return { mode };
      if (
        mode !== 'agora' ||
        result?.mode !== mode ||
        result.connection ||
        !validPeerUid(result.uid) ||
        ![result.appId, result.channel, result.token].every(
          (v) => typeof v === 'string' && v.trim(),
        )
      )
        reject(502);
      return pick(result, ['mode', 'appId', 'channel', 'uid', 'token']);
    }
    if (path === whale) return profile(result);
    if (path === current) return round(result);
    if (path === receiving) {
      if (typeof result?.enabled !== 'boolean' || (body && body.enabled !== result.enabled))
        reject(502);
      return { enabled: result.enabled };
    }
    if (result?.ok !== true) reject(502);
    return { ok: true };
  }
  function assertLive(scope) {
    if (closed || !scope || scope !== owner || Date.now() >= scope.expires) reject(410);
  }
  function forget(scope, notify = false) {
    const contact = scope.contact;
    scope.contact = undefined;
    if (!contact) return;
    contact.controller.abort();
    const id = contact.pending?.id;
    if (id && notify && !contact.ending) void upstream(chat, { action: 'end', id }).catch(() => {});
  }
  // A confirmed nearby match allows polling only. An exact accept receipt
  // from this window unlocks one conversation, even when a poll races the POST.
  async function communication(scope, path, body, recheck = true) {
    const contact = scope.contact;
    if (!contact || !scope.enabled) reject(403);
    if (Date.now() >= contact.expiresAt) reject(410);
    const { pending, consent } = contact;
    const action = body?.action;
    if (body) {
      if (!pending || pending.id !== body.id || pending.expiresAt <= Date.now() || contact.ending)
        reject(403);
      if (path === play && (!consent?.clip || consent.clip !== body.clientId)) reject(403);
      if (path === media) {
        if (consent?.kind !== 'voice') reject(403);
        if (mode === 'local' && contact.joinRequested) reject(409);
        contact.joinRequested = true;
      }
      if (action === 'send' && consent?.kind !== 'text') reject(403);
      if (['accept', 'decline'].includes(action) && (consent || contact.accepting)) reject(409);
      if (action === 'accept') contact.accepting = true;
      if (action === 'decline' || action === 'end') {
        contact.ending = true;
        contact.consent = undefined;
      }
    }
    try {
      const reply = await upstream(path, body, contact.controller.signal);
      if (
        scope !== owner ||
        scope.contact !== contact ||
        Date.now() >= scope.expires ||
        Date.now() >= contact.expiresAt ||
        (contact.ending && action !== 'decline' && action !== 'end')
      ) {
        if (Buffer.isBuffer(reply)) reply.fill(0);
        reject(410);
      }
      if (path !== chat) {
        if (!consent || contact.consent !== consent || contact.pending?.expiresAt <= Date.now()) {
          if (Buffer.isBuffer(reply)) reply.fill(0);
          reject(410);
        }
        return reply;
      }
      // A GET begun before an acceptance or reply can arrive after its receipt.
      // Re-read once instead of publishing the older state or closing the room.
      if (reply.revision < contact.revision) {
        if (!body && recheck) return communication(scope, path, undefined, false);
        reject(409);
      }
      if (body && (reply.id !== body.id || reply.kind !== pending.kind)) reject(502);
      if (reply.status === 'accepted') {
        if (action === 'accept') {
          if (
            reply.revision <= pending.revision ||
            pending.expiresAt <= Date.now() ||
            reply.expiresAt <= Date.now() ||
            contact.pending?.id !== pending.id
          )
            reject(410);
          const first = reply.messages[0];
          if (reply.kind === 'text' && (first?.from !== 'sender' || !first.gesture)) reject(502);
          contact.consent = {
            kind: reply.kind,
            id: reply.id,
            clip: first?.hasVoice ? first.clientId : null,
          };
        } else if (contact.accepting && !contact.consent && !body && pending?.id === reply.id) {
          return pending;
        }
        if (
          contact.consent?.id !== reply.id ||
          contact.consent?.kind !== reply.kind ||
          reply.expiresAt <= Date.now()
        )
          reject(410);
        contact.pending = pick(reply, ['id', 'kind', 'revision', 'expiresAt']);
      } else if (reply.status === 'unread' || reply.status === 'pending') {
        if (
          body ||
          contact.consent ||
          reply.expiresAt <= Date.now() ||
          (reply.status === 'pending' && reply.kind !== 'voice') ||
          (contact.pending && contact.pending.id !== reply.id)
        )
          reject(410);
        contact.pending = reply;
      } else {
        contact.consent = contact.pending = undefined;
        contact.ending = false;
      }
      contact.revision = reply.revision;
      return reply;
    } finally {
      if (action === 'accept') contact.accepting = false;
    }
  }
  function retire(scope) {
    owner = undefined;
    forget(scope, true);
    scope.page.ended = Math.max(scope.page.ended, scope.visit);
    // Even a lost reply may have registered the window upstream.
    return write(async () => {
      if (!scope.sent) return { ok: true };
      return upstream(presence, { online: false, visible: false, frequencyHz: scope.frequencyHz });
    });
  }
  function update(page, visit, body) {
    if (!body.online) {
      page.ended = Math.max(page.ended, visit);
      if (owner?.page === page && owner.visit <= visit) return retire(owner);
      return { ok: true };
    }
    if (visit <= page.ended) reject(410);
    if (owner && (Date.now() >= owner.expires || (owner.page === page && owner.visit < visit))) {
      retire(owner);
    }
    if (visit <= page.ended) reject(410);
    if (owner && (owner.page !== page || owner.visit !== visit)) reject(409);
    if (!owner) owner = { page, visit, expires: Date.now() + LEASE_MS, registered: false };
    const scope = owner;
    return write(async () => {
      assertLive(scope);
      if (!scope.registered) {
        // Check the peer-only permission before reading any profile. Supplying
        // a sender token by mistake must not make the sender's data visible.
        scope.enabled = (await upstream(receiving)).enabled;
        assertLive(scope);
        await upstream(whale);
        assertLive(scope);
      }
      scope.sent = true;
      if (scope.visible !== body.visible || scope.frequencyHz !== body.frequencyHz) {
        scope.change = (scope.change || 0) + 1;
        forget(scope, true);
      }
      scope.visible = body.visible;
      scope.frequencyHz = body.frequencyHz;
      const until = Date.now() + LEASE_MS;
      const reply = await upstream(presence, body);
      assertLive(scope);
      scope.registered = true;
      scope.expires = until;
      controls = { visible: body.visible, frequencyHz: body.frequencyHz };
      return reply;
    });
  }
  // Snapshot the authorization before consuming a POST body. A partial upload
  // cannot wait for the wearer to accept and borrow the later permission.
  function admission(page, visit, path) {
    if (![chat, play, media].includes(path)) return;
    const scope = owner;
    assertLive(scope);
    const contact = scope.contact;
    if (
      scope.page !== page ||
      scope.visit !== visit ||
      !scope.enabled ||
      !contact?.pending ||
      contact.ending ||
      Date.now() >= contact.pending.expiresAt ||
      (path === media && contact.consent?.kind !== 'voice') ||
      (path === play && !contact.consent?.clip)
    )
      reject(403);
    return { contact, id: contact.pending.id, consent: contact.consent };
  }
  async function request(page, visit, path, body, entry) {
    if (closed || !stageRoutes.has((body === undefined ? 'GET ' : 'POST ') + path)) reject(403);
    if (body !== undefined) body = validate(path, body);
    if (path === presence) return update(page, visit, body);
    const scope = owner;
    assertLive(scope);
    if (scope.page !== page || scope.visit !== visit || !scope.registered) reject(403);
    if (path === chat || path === media || path === play) {
      if (
        body &&
        (!entry ||
          entry.contact !== scope.contact ||
          entry.id !== scope.contact?.pending?.id ||
          entry.consent !== scope.contact?.consent)
      )
        reject(403);
      return communication(scope, path, body);
    }
    if (body === undefined) {
      const revision = scope.change;
      const result = await upstream(path);
      assertLive(scope);
      if (path === current) {
        if (revision !== scope.change || !scope.visible) return { state: 'empty' };
        // The HTTP response for a decline/end can lag behind current becoming
        // empty. Its own receipt must still be allowed to reach the initiator.
        if (scope.contact?.ending) return { state: 'empty' };
        if (result.canContact && scope.enabled && result.matchId === scope.contact?.matchId) {
          scope.contact.expiresAt = Math.max(scope.contact.expiresAt, result.expiresAt);
        } else {
          forget(scope);
          if (result.canContact && scope.enabled)
            scope.contact = {
              matchId: result.matchId,
              expiresAt: result.expiresAt,
              revision: -1,
              controller: new AbortController(),
            };
        }
      }
      if (path === receiving && revision === scope.change) {
        scope.enabled = result.enabled;
        if (!scope.enabled) forget(scope);
      }
      return result;
    }
    if (path === receiving && !body.enabled) {
      scope.enabled = false;
      forget(scope);
    }
    scope.change = (scope.change || 0) + 1;
    return write(async () => {
      assertLive(scope);
      // A service restart must not make a stage edit modify a personal file.
      await upstream(whale);
      assertLive(scope);
      const result = await upstream(path, body);
      assertLive(scope);
      scope.change++;
      if (path === receiving) scope.enabled = result.enabled;
      return result;
    });
  }
  return {
    request,
    admission,
    controls: () => ({ ...controls }),
    owns: (page) => page === owner?.page,
    async close() {
      closed = true;
      if (owner) await retire(owner);
      await writes;
    },
  };
}

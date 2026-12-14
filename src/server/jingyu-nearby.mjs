import { ServiceError } from './voice/errors.js';
import { nearbyMatch } from './whale-personal.mjs';
import { stageMatch } from './whale-signal.mjs';

// v0.2.1 accepts an observation up to and including age 30,000 ms.
// Only the wearer's optional label may enter their moment. Coordinates stay here.
const FRESH_MS = 30_000;
const WINDOW_MS = 12_000;
const MAX_ACCURACY = 30;
const fields = ['latitude', 'longitude', 'accuracy', 'timestamp'];
const record = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

export function validPlace(value) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    [...value].length <= 48 &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)
  );
}

function parsePosition(body, at) {
  if (record(body) && body.position === null && Object.keys(body).length === 1) return null;
  const p = body?.position;
  if (
    !record(body) ||
    !Object.keys(body).every((key) => key === 'position' || key === 'place') ||
    (Object.hasOwn(body, 'place') && !validPlace(body.place)) ||
    !record(p) ||
    Object.keys(p).length !== fields.length ||
    !fields.every((key) => Object.hasOwn(p, key) && Number.isFinite(p[key])) ||
    Math.abs(p.latitude) > 90 ||
    Math.abs(p.longitude) > 180 ||
    p.accuracy <= 0 ||
    !Number.isSafeInteger(p.timestamp) ||
    p.timestamp <= 0 ||
    p.timestamp > at
  )
    throw new ServiceError(400, 'invalid_position');
  // A denied, stale or imprecise replacement must also clear an earlier good fix.
  if (at - p.timestamp > FRESH_MS || p.accuracy > MAX_ACCURACY) return null;
  return { position: { ...p }, place: body.place?.trim() ?? null };
}

// Only the peer lens can issue this lease. Keep registration, proximity and
// message consent separate. Read-side expiry is authoritative even if the
// periodic sweep was delayed while the computer was asleep.
function createStageNearby({ now, whale, peerWhale }) {
  let lease;
  let frequencyHz = null; // The device starts with its own automatic estimate.
  let sequence = 0,
    committed = 0,
    version = 0,
    windowEpoch = 0;
  function clear() {
    lease = undefined;
    committed = ++sequence;
    windowEpoch++;
    version++;
  }
  function sweep(at = now()) {
    if (lease && (at < lease.at || at >= lease.until)) clear();
  }
  function startPresence() {
    const at = now();
    sweep(at);
    return { at, order: ++sequence };
  }
  function presence(body, ticket) {
    const at = now();
    sweep(at);
    if (ticket.order <= committed || at < ticket.at || at - ticket.at >= WINDOW_MS)
      throw new ServiceError(409, 'stale_operation');
    const { online, visible, frequencyHz: value } = body ?? {};
    if (
      !record(body) ||
      Object.keys(body).length !== 3 ||
      typeof online !== 'boolean' ||
      typeof visible !== 'boolean' ||
      (value !== null &&
        (!Number.isFinite(value) || value < 47 || value > 57 || !Number.isInteger(value * 10)))
    )
      throw new ServiceError(400, 'invalid_presence');
    if (value !== frequencyHz) {
      peerWhale.setFrequencyHz(value);
      frequencyHz = value;
      version++;
    }
    committed = ticket.order;
    if (!online) return clear();
    if (!lease || lease.visible !== visible) version++;
    lease = { visible, at: ticket.at, until: ticket.at + WINDOW_MS };
  }
  function match() {
    const at = now();
    sweep(at);
    if (!lease?.visible) return null;
    const result = stageMatch(whale.stageReading(at), peerWhale.stageReading(at), at);
    return result && { ...result, validUntil: lease.until };
  }
  return {
    stageWearable: true,
    sweep,
    clear,
    startPresence,
    presence,
    match,
    version: () => version,
    windowEpoch: () => windowEpoch,
    changed() {
      version++;
    },
    place: () => null,
  };
}

export function createNearby({
  now,
  whale,
  peerWhale,
  radiusMeters = 100,
  demoPeer = false,
  stageWearable = false,
}) {
  if (typeof demoPeer !== 'boolean') throw new TypeError('invalid_demo_peer');
  if (!Number.isFinite(radiusMeters) || radiusMeters <= 0) throw Error('invalid_radius');
  if (whale === peerWhale) throw Error('distinct_profiles_required');
  if (stageWearable) return createStageNearby({ now, whale, peerWhale });
  const fixes = { sender: null, peer: null };
  const committed = { sender: 0, peer: 0 };
  let sequence = 0;
  let version = 0;

  function sweep() {
    const at = now();
    for (const role of ['sender', 'peer']) {
      const fix = fixes[role];
      if (fix && (at < fix.position.timestamp || at > fix.position.timestamp + FRESH_MS)) {
        fixes[role] = null;
        if (!demoPeer) version++;
      }
    }
  }
  function update(role, body, ticket) {
    if (ticket < committed[role]) throw new ServiceError(409, 'stale_operation');
    const next = parsePosition(body, now());
    const prior = fixes[role];
    committed[role] = ticket;
    if (
      next &&
      prior &&
      prior.place === next.place &&
      fields.every((key) => prior.position[key] === next.position[key])
    )
      return;
    fixes[role] = next;
    if (!demoPeer) version++;
  }
  function match() {
    sweep();
    if (!peerWhale || (!demoPeer && (!fixes.sender || !fixes.peer))) return null;
    // Co-location is a per-comparison demo input only. Neither endpoint's
    // real fix participates and the synthetic positions are never retained.
    const simulated = demoPeer
      ? { latitude: 0, longitude: 0, accuracy: 1, timestamp: now() }
      : null;
    const side = (person, role) => ({
      settings: person.snapshot().settings,
      signal: person.signal(),
      position: { ...(simulated ?? fixes[role].position) },
    });
    const result = nearbyMatch({
      sender: side(whale, 'sender'),
      peer: side(peerWhale, 'peer'),
      now: now(),
      radiusMeters,
    });
    if (!result) return null;
    const { score, appliedThreshold } = result;
    if (
      !Number.isInteger(score) ||
      !Number.isInteger(appliedThreshold) ||
      appliedThreshold < 0 ||
      score <= appliedThreshold ||
      score > 100
    )
      return null;
    if (demoPeer) return { score, appliedThreshold };
    return {
      score,
      appliedThreshold,
      validUntil:
        Math.min(fixes.sender.position.timestamp, fixes.peer.position.timestamp) + FRESH_MS + 1,
    };
  }
  return {
    demoPeer,
    sweep,
    update,
    match,
    startUpdate: () => ++sequence,
    version: () => version,
    changed: () => {
      version++;
    },
    place() {
      sweep();
      return fixes.sender?.place ?? null;
    },
    clear() {
      fixes.sender = fixes.peer = null;
      // A disconnect is also a barrier for both in-flight position uploads.
      committed.sender = committed.peer = ++sequence;
      version++;
    },
  };
}

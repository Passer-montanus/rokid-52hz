import { randomUUID } from 'node:crypto';
import { ServiceError } from './voice/errors.js';
import { createStatus } from './jingyu-status.mjs';
import { createComposer } from './jingyu-compose.mjs';
import { validBody, validClientId, validGesture, validId, validAlias } from './encounter-wire.mjs';
import { notificationChannel } from './jingyu-notifications.mjs';
import { createClips } from './jingyu-clips.mjs';
import { trackWhale } from './whale-tracking.mjs';
import { createMoment } from './jingyu-moment.mjs';

const MATCH_MS = 90_000;
const FOLLOW_IDLE_MS = 2_000;
const STILL_CONFIRM_MS = 10_000;
const FRAME_INTERVAL_MS = 200;
const INVITE_MS = 30_000;
const UNREAD_MS = 90_000;
const CONVERSATION_MS = 90_000;
const INACTIVE_MS = 15_000;
const TERMINAL_MS = 30_000;
const RECEIPT_MS = 8_000;
const MAX_MESSAGES = 40;
const reject = (status, code) => {
  throw new ServiceError(status, code);
};
const exact = (value, keys) =>
  value &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((k) => Object.hasOwn(value, k));
const live = (state) => ['pending', 'unread', 'accepted'].includes(state.status);
// Project exactly the R1 wire shape even if a future signer returns additional fields.
function mediaGrant(role, result, room) {
  const { channel, uid, token } = (role === 'sender' ? result?.connection : result) ?? {};
  const prefix = role === 'sender' ? 'aiui-' : 'agent-';
  const account =
    typeof uid === 'string' && uid.startsWith(prefix) ? uid.slice(prefix.length) : undefined;
  const numeric = Number.isInteger(uid) && uid >= 1 && uid <= 4_294_967_294;
  const other = role === 'sender' ? 'peer' : 'sender';
  if (
    result?.mode !== 'agora' ||
    (!numeric && !validId(account)) ||
    (room.channel !== undefined && (room.channel !== channel || room.account !== account)) ||
    (room[role] !== undefined && room[role] !== uid) ||
    room[other] === uid ||
    typeof channel !== 'string' ||
    !channel ||
    typeof token !== 'string' ||
    !token
  )
    throw new Error('invalid_grant');
  let grant;
  if (role === 'sender') {
    const { baseURL } = result.connection;
    if (typeof baseURL !== 'string' || !baseURL.startsWith('https://'))
      throw new Error('invalid_grant');
    grant = { mode: 'agora', connection: { baseURL, channel, uid, token } };
  } else {
    const { appId } = result;
    if (typeof appId !== 'string' || !appId) throw new Error('invalid_grant');
    grant = { mode: 'agora', appId, channel, uid, token };
  }
  // Pin only the accepted room and identities, never retain either signed token.
  Object.assign(room, { channel, account, [role]: uid });
  return grant;
}

// One server instance represents exactly one pre-bound pair. Only the two
// bearer authorizers in service.mjs can select roles. No photo is an address.
export function createEncounter({
  now = Date.now,
  bound,
  transport,
  onRevoke = () => {},
  composer,
  notifications,
  personal,
}) {
  const nearby = personal?.nearby;
  const demoPeer = nearby?.demoPeer === true;
  const stage = nearby?.stageWearable === true;
  const local = transport === undefined;
  const mode = local ? 'local' : 'agora';
  const evidence = createStatus(now, mode, !!personal);
  const write = composer ?? createComposer({ requireModel: !local });
  const clips = createClips();
  const notices = notificationChannel(notifications, evidence, now);
  // Never use a free-form nickname on a first packet or outer invitation.
  // A service instance represents a single pre-bound pair.
  let alias;
  function publicAlias(userName) {
    if (!alias) {
      const value = userName?.();
      alias = validAlias(value) ? value : '小鲸' + randomUUID().slice(0, 4).toUpperCase();
    }
    return alias;
  }
  // Private content never shares an object with an unread snapshot.
  let draft, composing, delivery, letter, accepting;
  let writingEpoch = 0;
  function discardDraft() {
    writingEpoch++;
    composing?.abort();
    composing = undefined;
    if (draft) clips.clear(draft.draftId);
    draft = undefined;
  }
  function stopWriting() {
    discardDraft();
    if (round?.writer) {
      round.writer = undefined;
      onRevoke();
    }
  }
  let round;
  let standalone = Object.freeze({});
  let discarded;
  let state = { status: 'idle', messages: [] };
  let revision = 0;
  let lastSeen;
  let retireAt;
  let operation;
  let tail = Promise.resolve();
  const sending = new Map();
  let closed = false;
  let mediaRoom = {};

  function resetMedia() {
    mediaRoom = {};
    evidence.clear('senderMedia', 'peerMedia');
  }
  function terminate(status, notify = false, keepMatch = false) {
    // A completed or disconnected conversation must not leave an old nearby
    // permission available for sending another invitation.
    const nearbyRound = !keepMatch && round?.route === 'nearby';
    if (nearbyRound) {
      dropRound();
      evidence.clear('match');
    }
    operation?.abort();
    if (!live(state)) {
      if (nearbyRound) onRevoke();
      return;
    }
    const old = state;
    const { preview, ...terminal } = old;
    state = { ...terminal, status, messages: [], expiresAt: now() };
    clips.clear(old.id);
    notices.clear();
    letter = accepting = undefined;
    evidence.clear('delivery');
    old.messages.length = 0;
    sending.clear();
    tail = Promise.resolve();
    if (!notify) transport?.retire?.(old.id);
    lastSeen = undefined;
    retireAt = now() + TERMINAL_MS;
    revision++;
    resetMedia();
    evidence.record('response', status, retireAt);
    onRevoke();
  }
  function lost() {
    if (closed) return;
    nearby?.clear();
    terminate('ended');
    evidence.record('transport', 'disconnected', now() + 5_000, 'rtm');
  }
  const unsubscribe = transport?.onDisconnect?.(lost);

  // Only a live follow owns geometry. Detach it before waking a pending upload:
  // its eventual rejection must not clear a kept grant or affect a newer scan.
  function stopTracking() {
    const current = round?.follow?.current;
    clearTimeout(round?.follow?.timer);
    if (round) round.follow = undefined;
    current?.abort(new ServiceError(409, 'stale_frame'));
  }

  function dropRound() {
    discardDraft();
    stopTracking();
    clearTimeout(round?.timer);
    round?.moment?.clear();
    round = undefined;
    discarded = undefined;
    standalone = Object.freeze({});
  }
  function exitRound() {
    dropRound();
    if (stage || !personal || state.status !== 'accepted') terminate('ended');
    evidence.clear('match');
    onRevoke();
  }
  function setDeadline(until = round.expiresAt) {
    if (!personal) return;
    const at = Math.min(round.expiresAt, until);
    if (round.alarmAt === at) return;
    clearTimeout(round.timer);
    round.alarmAt = at;
    round.timer = setTimeout(sweep, Math.max(1, at - now()));
    round.timer.unref();
  }
  function clearTerminal() {
    state = { status: 'idle', messages: [] };
    retireAt = undefined;
    revision++;
  }

  function setFollowDeadline(duration) {
    const follow = round.follow;
    // Neither candidate can extend the original match deadline. Reads and
    // track/end also check expiry in case the timer has not run yet.
    clearTimeout(follow.timer);
    const at = now();
    follow.until = Math.min(round.expiresAt, at + duration);
    follow.timer = setTimeout(sweep, follow.until - at);
    follow.timer.unref();
    return follow.until;
  }

  function rememberFrame(view) {
    round.follow.previous = view;
    setFollowDeadline(FOLLOW_IDLE_MS);
  }

  function sweep() {
    nearby?.sweep();
    if (discarded && now() >= discarded.expiresAt) discarded = undefined;
    if (round?.route === 'nearby' && (stage || round.granted)) {
      const eligible = (stage || inbox.enabled) && nearby.match();
      if (
        !eligible ||
        now() >= round.expiresAt ||
        // Preserve the score at discovery through natural changes in pulse.
        // Each read must still pass both preferences, the band and threshold.
        (stage ? round.nearbyVersion !== nearby.version() : eligible.score !== round.score) ||
        eligible.appliedThreshold !== round.appliedThreshold
      ) {
        // Once both sides have agreed, only the match and assistant context
        // expire here. The separate conversation still uses its own heartbeat.
        if (!stage && state.status === 'accepted') exitRound();
        else terminate('expired');
      } else setDeadline(eligible.validUntil);
    }
    if (live(state)) {
      if (now() >= state.expiresAt) terminate('expired');
      else if (lastSeen && Object.values(lastSeen).some((at) => now() - at >= INACTIVE_MS)) {
        terminate('expired');
        evidence.unknown('transport', 'silent');
      } else if (!local && !transport?.connected?.()) lost();
    }
    if (retireAt && now() >= retireAt) clearTerminal();
    if (
      round &&
      (now() >= round.expiresAt ||
        now() >= round.stillUntil ||
        (round.follow && now() >= round.follow.until))
    ) {
      if (now() < round.expiresAt) evidence.clear('match');
      dropRound();
      onRevoke();
    }
    evidence.sweep();
  }

  // A new authorized scan invalidates the old grant even if decoding, matching,
  // or response delivery fails. Late work cannot assign a grant to the new scan.
  function startRound(route, approximatePlace = null) {
    dropRound();
    terminate('ended');
    if (stage && retireAt) clearTerminal();
    const at = now();
    round = {
      key: randomUUID(),
      route,
      at,
      place:
        route === 'nearby' && demoPeer
          ? null
          : (nearby?.place() ?? (route === 'personal' ? approximatePlace : null)),
      expiresAt: at + MATCH_MS,
    };
    onRevoke();
    evidence.clear(
      'invitation',
      'response',
      'delivery',
      'transport',
      'userTranscript',
      'playback',
      'incoming',
    );
    resetMedia();
    evidence.record('match', 'processing', now() + 15_000);
    return round.key;
  }
  function beginScan(approximatePlace) {
    if (stage) {
      sweep();
      if (round) reject(409, 'encounter_busy');
    }
    return startRound(personal ? 'personal' : undefined, approximatePlace);
  }
  function finishScan(key, view, follow = false, captured = {}) {
    sweep();
    if (!round || round.key !== key || round.route === 'nearby') reject(409, 'stale_scan');
    if (
      view?.state !== 'found' ||
      !Number.isInteger(view.score) ||
      view.score < 1 ||
      view.score > 100 ||
      view.boxes?.length !== 1
    ) {
      dropRound();
      const empty = view?.state === 'empty';
      evidence.record('match', empty ? 'empty' : 'failed');
      if (personal && empty && view.reason === 'profile_not_ready')
        return { state: 'empty', reason: 'profile_not_ready' };
      if (empty)
        return view.reason === 'ambiguous'
          ? { state: 'empty', reason: 'ambiguous' }
          : { state: 'empty' };
      reject(503, 'match_unavailable');
    }
    round.expiresAt = now() + MATCH_MS;
    if (personal) {
      const { state, w, h, mask, boxes, lock, score, appliedThreshold } = view;
      const { at, place, route } = round;
      round.moment = createMoment({
        ...personal,
        matchId: key,
        route,
        at,
        place,
        score,
        appliedThreshold,
        snapshot: captured.snapshot,
        features: captured.features,
      });
      view = { state, w, h, mask, boxes, lock, score, appliedThreshold, route, canContact: false };
      setDeadline();
    }
    const found = { ...view, matchId: key, expiresAt: round.expiresAt };
    // A follow can be used for interaction only after a deliberate menu stop.
    round.granted = !follow && !stage;
    if (stage) {
      // A held frame has no tracking geometry, timer or frame upload slot.
      found.follow = false;
      found.stillUntil = round.stillUntil = now() + STILL_CONFIRM_MS;
      setDeadline(round.stillUntil);
    } else if (follow) {
      found.follow = true;
      round.follow = { nextAt: now() };
      rememberFrame(found);
    }
    evidence.record('match', 'found', round.expiresAt);
    return found;
  }
  function failScan(key) {
    if (round?.key !== key) return;
    dropRound();
    evidence.record('match', 'failed');
    onRevoke();
  }
  function beginTrack(matchId, sequence) {
    if (
      !validId(matchId) ||
      !/^[1-9]\d{0,15}$/.test(sequence) ||
      !Number.isSafeInteger(Number(sequence))
    )
      reject(400, 'invalid_frame');
    sweep();
    const follow = round?.follow;
    if (round?.key !== matchId || !follow?.previous) reject(410, 'match_expired');
    if (follow.current) reject(429, 'busy');
    const seq = Number(sequence);
    if (seq !== (follow.previous.seq ?? 0) + 1) reject(409, 'frame_order');
    // Five frames/second with room for scheduler jitter. Never queue a frame.
    const at = now();
    if (follow.nextAt > at + 4 * FRAME_INTERVAL_MS) reject(429, 'busy');
    follow.nextAt = Math.max(follow.nextAt, at) + FRAME_INTERVAL_MS;
    const controller = new AbortController();
    follow.current = controller;
    return { matchId, seq, controller };
  }
  function finishTrack({ matchId, seq, controller }, frame) {
    sweep();
    const follow = round?.follow;
    if (follow?.current !== controller || controller.signal.aborted) reject(409, 'stale_frame');
    const geometry = trackWhale(follow.previous, frame);
    follow.current = undefined;
    if (!geometry) {
      dropRound();
      evidence.record('match', 'empty');
      onRevoke();
      return { state: 'lost', matchId, seq };
    }
    const { w, h, mask, boxes } = geometry;
    const result = { state: 'tracking', matchId, seq, w, h, mask, boxes, lock: 0 };
    rememberFrame(result);
    return result;
  }
  function failTrack({ matchId, controller }, disconnected) {
    const follow = round?.follow;
    if (follow?.current !== controller) return;
    if (!disconnected) return failScan(matchId);
    // The lens aborts its upload before posting the menu decision. Discard
    // geometry now, allow only that decision until the existing idle deadline.
    follow.current = undefined;
    follow.previous = undefined;
  }
  function endFollow(body) {
    if (
      !exact(body, ['matchId', 'keep']) ||
      !validId(body.matchId) ||
      typeof body.keep !== 'boolean'
    )
      reject(400, 'invalid_stop');
    sweep();
    if (round?.key !== body.matchId || (!round.follow && !round.stillUntil && !round.kept))
      reject(410, 'match_expired');
    if (round.follow) stopTracking();
    if (body.keep) {
      if (round.stillUntil) {
        delete round.stillUntil;
        setDeadline();
      }
      round.granted = true;
      round.kept = true;
    } else exitRound();
    return { ok: true };
  }
  function contactable() {
    return round?.granted && (!personal || round.route === 'nearby') && (!stage || inbox.enabled);
  }
  function contactDeadline(duration) {
    return personal ? Math.min(now() + duration, round.expiresAt) : now() + duration;
  }
  function scope(purpose) {
    sweep();
    if (closed) return;
    if (purpose === 'id') {
      if (!stage) return 'id';
      return round ? undefined : standalone;
    }
    if (purpose === 'text') {
      if (state.status === 'accepted' && state.kind === 'text') return state.id;
      if (!bound || !contactable() || live(state) || operation) return;
      // A private object's identity binds dictation to this writer. Accepted
      // replies instead use their encounter id, even after the match expires.
      return (round.writer ??= Object.freeze({ kind: 'letter' }));
    }
    if (purpose === 'play')
      return state.status === 'accepted' && clips.has(state.id) ? state.id : undefined;
    if (personal && purpose === 'assistant')
      return round ? (round.granted ? round.moment?.grant : undefined) : standalone;
    return round?.granted ? round.key : undefined;
  }

  function check(role) {
    if (closed) reject(503, 'closed');
    if (!bound) reject(503, 'delivery_unavailable');
    if (role !== 'peer' && role !== 'sender') reject(403, 'role');
    sweep();
  }
  // Capture the gate before reading the HTTP body. Turning reception off
  // invalidates outstanding requests even if it is turned back on immediately.
  let inbox = { enabled: false };
  let updateNumber = 0,
    lastUpdate = 0;
  function admission() {
    sweep();
    return {
      inbox,
      roundKey: round?.key,
      roundEpoch: standalone,
      windowEpoch: nearby?.windowEpoch?.(),
      interactionId: live(state) ? state.id : undefined,
      nearbyVersion: nearby?.version(),
      momentGrant: round?.granted ? round.moment?.grant : undefined,
      writingEpoch,
      draftId: draft?.draftId,
      clipVersion: clips.version(draft?.draftId),
      matchId: contactable() ? round.key : undefined,
      acceptedId: state.status === 'accepted' ? state.id : undefined,
    };
  }
  function matchNearby(body, entry = admission()) {
    const empty = { state: 'empty' };
    // Legacy probes must never obtain or rediscover an AI match, even while
    // an explicit demo round is active and both real locations are fresh.
    if (exact(body, [])) {
      if (demoPeer) return empty;
    } else if (!demoPeer || !exact(body, ['demoPeer']) || body.demoPeer !== 'ai')
      reject(400, 'invalid_nearby');
    sweep();
    // A delayed probe cannot consume a later position, consent or scan.
    if (
      closed ||
      !bound ||
      !nearby ||
      (!stage && (!inbox.enabled || entry.inbox !== inbox)) ||
      (stage && (entry.roundEpoch !== standalone || round?.route === 'personal')) ||
      (entry.nearbyVersion !== nearby.version() && (stage || round?.route !== 'nearby')) ||
      entry.roundKey !== round?.key
    )
      return empty;
    const match = nearby.match();
    if (!match || (match.validUntil !== undefined && match.validUntil <= now())) return empty;
    if (round?.route !== 'nearby') {
      if (live(state)) return empty;
      const matchId = startRound('nearby');
      Object.assign(round, {
        score: match.score,
        appliedThreshold: match.appliedThreshold,
        granted: !stage,
        nearbyVersion: nearby.version(),
      });
      const { route, at, place, score, appliedThreshold } = round;
      round.moment = createMoment({
        ...personal,
        matchId,
        route,
        at,
        place,
        score,
        appliedThreshold,
      });
      setDeadline(match.validUntil);
      evidence.record('match', 'found', round.expiresAt);
    }
    return nearbyView();
  }
  function nearbyView() {
    const { key, route, score, appliedThreshold, expiresAt } = round;
    return {
      state: 'found',
      route,
      ...(demoPeer ? { demoPeer: 'ai' } : {}),
      canContact: contactable(),
      score,
      appliedThreshold,
      matchId: key,
      expiresAt,
    };
  }

  function confirmNearby(body, entry = admission()) {
    if (!exact(body, ['matchId']) || !validId(body.matchId)) reject(400, 'invalid_nearby');
    sweep();
    if (
      !stage ||
      closed ||
      round?.route !== 'nearby' ||
      entry.roundKey !== body.matchId ||
      round.key !== body.matchId ||
      entry.roundEpoch !== standalone
    )
      reject(410, 'match_expired');
    // Confirmation is idempotent. It creates no message, consent or media grant,
    // and a retry cannot extend the original round or window deadline.
    round.granted = true;
    return nearbyView();
  }
  // Wearable deadlines detect an abandoned client. A live pair has no
  // wall-clock limit. Only a request from the wearer can renew the round,
  // and only after sweep has checked the peer's independent window lease.
  function keepNearby() {
    if (!stage || round?.route !== 'nearby') return;
    const at = now();
    if (round.expiresAt - at <= (MATCH_MS * 2) / 3) {
      round.expiresAt = at + MATCH_MS;
      if (draft?.matchId === round.key) draft.expiresAt = round.expiresAt;
      evidence.record('match', 'found', round.expiresAt);
    }
    if (live(state)) {
      const idle =
        state.status === 'pending'
          ? INVITE_MS
          : state.status === 'unread'
            ? UNREAD_MS
            : CONVERSATION_MS;
      if (state.expiresAt - at <= (idle * 2) / 3)
        state.expiresAt = Math.min(round.expiresAt, at + idle);
    }
  }
  function currentNearby(role, matchId) {
    sweep();
    const empty = { state: 'empty' };
    if (!stage || closed || round?.route !== 'nearby') return empty;
    // The owner may keep its own candidate while deciding to swipe. Before
    // confirmation the peer (and a generic read) can see nothing at all.
    if (matchId !== undefined && (role !== 'sender' || matchId !== round.key)) return empty;
    if (!round.granted && matchId === undefined) return empty;
    if (role === 'sender') keepNearby();
    return nearbyView();
  }

  const moment = personal && {
    context(grant) {
      if (!grant || grant !== scope('assistant')) return null;
      return round?.moment?.context() ?? null;
    },
    snapshot(grant) {
      if (!grant || grant !== scope('assistant')) return null;
      return round?.moment?.snapshot() ?? null;
    },
    async command(grant, action) {
      const active = scope('assistant');
      if (grant && action === 'discard' && grant === discarded?.grant)
        return { ok: true, saved: discarded.saved };
      if (!grant || grant !== active || !round?.moment) reject(410, 'match_expired');
      const result = round.moment.apply(action);
      if (action === 'discard') {
        const { key, expiresAt } = round;
        exitRound();
        // Keep only a receipt for a lost response, never the photo or features.
        discarded = { grant, key, expiresAt, saved: result.saved };
      }
      return result;
    },
  };
  function momentRequest(body, entry = admission()) {
    if (
      !exact(body, ['matchId', 'action']) ||
      !validId(body.matchId) ||
      !['save', 'discard', 'like', 'dislike'].includes(body.action)
    )
      reject(400, 'invalid_moment');
    sweep();
    if (body.action === 'discard' && body.matchId === discarded?.key)
      return moment.command(discarded.grant, body.action);
    if (entry.roundKey !== body.matchId) reject(410, 'match_expired');
    // A withdrawal begun on the candidate still wins if confirmation finished
    // during upload. It cannot save, or apply to any subsequent round.
    if (
      stage &&
      body.action === 'discard' &&
      round?.key === body.matchId &&
      entry.roundEpoch === standalone &&
      round.moment
    ) {
      const {
        key,
        expiresAt,
        moment: { grant },
      } = round;
      if (round.granted) return moment.command(grant, body.action);
      exitRound();
      discarded = { key, expiresAt, grant, saved: false };
      return { ok: true, saved: false };
    }
    return moment.command(entry.momentGrant, body.action);
  }
  function deleteMemory(id) {
    personal.memories.remove(id);
    // A late save, including a voice retry, must not restore a deleted memory.
    if (round?.key === id && round.moment?.context().saved) exitRound();
    if (discarded?.key === id) discarded.saved = false;
    return { ok: true };
  }
  function receiving(role, body, sequence = ++updateNumber, entry = admission()) {
    check(role);
    if (role !== 'peer') reject(403, 'role');
    if (body === undefined) return { enabled: inbox.enabled };
    if (!exact(body, ['enabled']) || typeof body.enabled !== 'boolean')
      reject(400, 'invalid_receiving');
    if (sequence < lastUpdate || (stage && entry.windowEpoch !== nearby.windowEpoch()))
      reject(409, 'stale_operation');
    lastUpdate = sequence;
    if (!body.enabled) {
      inbox = { enabled: false };
      if (stage) {
        // Even a quick off/on cycle invalidates drafts and all outstanding
        // receipts. The two lenses retain their match, never the invitation.
        stopWriting();
        terminate('ended', false, true);
        return { enabled: false };
      }
      if (round?.route === 'nearby') exitRound();
      if (state.status !== 'accepted') {
        if (round && (state.status === 'pending' || operation?.inviting))
          round.inviteCancelled = true;
        stopWriting();
        terminate('ended');
      }
    } else if (!inbox.enabled) inbox = { enabled: true };
    return { enabled: inbox.enabled };
  }
  function requireReceiving(entry, kind, draftId) {
    if (entry.matchId !== round.key) reject(410, 'match_expired');
    if (!inbox.enabled || entry.inbox !== inbox) {
      // Stage revokes on the off transition itself. A late request from
      // before it may never cancel a new draft after reception resumes.
      if (!stage) {
        if (kind === 'invite') round.inviteCancelled = true;
        else if (draftId === draft?.draftId) stopWriting();
      }
      reject(503, 'delivery_unavailable');
    }
    if (kind === 'invite' && round.inviteCancelled) reject(410, 'match_expired');
  }

  function read(role) {
    check(role);
    if (role === 'sender' && live(state)) keepNearby();
    if (lastSeen) lastSeen[role] = now();
    return {
      ...state,
      ...(state.preview ? { preview: { ...state.preview } } : {}),
      mode,
      revision,
      messages: state.messages.map((m) => ({ ...m })),
    };
  }

  // An RTM publish acknowledgement alone never commits an invite, consent or
  // message. Wait for the intended second RTM client to observe the exact frame.
  async function exchange(role, frame, signal, validUntil) {
    if (local) return;
    if (transport?.mode !== 'agora' || !transport.exchange) reject(503, 'rtm_unavailable');
    const deadline = AbortSignal.timeout(RECEIPT_MS);
    const combined = AbortSignal.any([signal, deadline]);
    let abort;
    try {
      combined.throwIfAborted();
      const stopped = new Promise((_, fail) => {
        abort = () => fail(new Error('stopped'));
        combined.addEventListener('abort', abort, { once: true });
      });
      const receipt = await Promise.race([
        transport.exchange({ from: role, frame, signal: combined, validUntil }),
        stopped,
      ]);
      if (receipt !== true || !transport.connected()) throw new Error('unconfirmed');
    } catch {
      if (signal.aborted) reject(409, 'stale_operation');
      terminate('ended');
      evidence.unknown('transport', 'unconfirmed');
      reject(503, 'rtm_unconfirmed');
    } finally {
      if (abort) combined.removeEventListener('abort', abort);
    }
  }

  async function commit(role, frame, apply, signal, { validUntil, release } = {}) {
    if (operation && !operation.signal.aborted) reject(409, 'operation_pending');
    const ticket = new AbortController();
    const initial = frame.action === 'invite' || frame.action === 'deliver';
    const allowed = inbox;
    ticket.inviting = frame.action === 'invite';
    operation = ticket;
    const gate = signal ? AbortSignal.any([ticket.signal, signal]) : ticket.signal;
    try {
      await exchange(role, frame, gate, validUntil);
      sweep();
      if (gate.aborted || operation !== ticket || closed) reject(409, 'stale_operation');
      // A preview receipt is never a release. Send the frozen original only
      // after the recipient's separate acceptance reached the sender.
      if (release) {
        await exchange('sender', release(), gate, validUntil);
        sweep();
        if (gate.aborted || operation !== ticket || closed) reject(409, 'stale_operation');
      }
      apply();
      revision++;
      evidence.record(
        'transport',
        local ? 'local' : 'bridge_received',
        Math.min(now() + 5_000, state.expiresAt),
        local ? 'simulation' : 'rtm',
      );
      return read(role);
    } catch (error) {
      if (initial) {
        transport?.retire?.(frame.id);
        if (inbox !== allowed) reject(503, 'delivery_unavailable');
      } else if (
        release &&
        operation === ticket &&
        state.id === frame.id &&
        state.status === 'unread'
      ) {
        // An interrupted release must not leave a second opportunity to fetch it.
        terminate('ended');
      }
      throw error;
    } finally {
      if (operation === ticket) operation = undefined;
    }
  }

  function checkWriter(role, matchId) {
    check(role);
    if (role !== 'sender') reject(403, 'role');
    requireContact(matchId);
    if (live(state)) reject(409, 'encounter_busy');
    if (operation && !operation.signal.aborted) reject(409, 'operation_pending');
  }
  function requireContact(matchId) {
    if (!round?.granted || round.key !== matchId) reject(410, 'match_expired');
    if (!contactable()) reject(403, 'contact_not_allowed');
  }

  async function compose(role, body, signal, entry = admission()) {
    const { action, matchId, text } = body ?? {};
    if (
      !['suggest', 'prepare'].includes(action) ||
      !exact(body, action === 'suggest' ? ['action', 'matchId'] : ['action', 'matchId', 'text'])
    )
      reject(400, 'invalid_draft');
    checkWriter(role, matchId);
    if (entry.matchId !== matchId) reject(410, 'match_expired');
    // A slow upload from a previous edit cannot replace a newer draft, even
    // if both belong to the same scan and the old body arrived last.
    if (entry.writingEpoch !== writingEpoch) reject(409, 'stale_operation');
    discardDraft();
    const job = (composing = new AbortController());
    const gate = signal ? AbortSignal.any([signal, job.signal]) : job.signal;
    try {
      const result = await write({ action, text }, gate);
      checkWriter(role, matchId);
      if (gate.aborted || job !== composing) reject(409, 'stale_operation');
      if (action === 'suggest') return result;
      const draftId = randomUUID(),
        expiresAt = round.expiresAt;
      draft = { matchId, draftId, expiresAt, text, rating: result.rating };
      return { ...result, draftId, expiresAt };
    } finally {
      if (composing === job) composing = undefined;
    }
  }

  function checkDraft(role, draftId) {
    check(role);
    if (role !== 'sender') reject(403, 'role');
    if (!draft || draft.draftId !== draftId || now() >= draft.expiresAt)
      reject(410, 'draft_expired');
    checkWriter(role, draft.matchId);
    return draft;
  }
  function attach(role, draftId, read, signal) {
    checkDraft(role, draftId);
    return clips.attach(draftId, read, signal, () => checkDraft(role, draftId));
  }
  function play(role, body, grant, send) {
    check(role);
    if (role !== 'peer') reject(403, 'role');
    if (!exact(body, ['id', 'clientId'])) reject(400, 'invalid_clip');
    if (
      !grant ||
      grant !== scope('play') ||
      grant !== body.id ||
      letter?.clientId !== body.clientId
    )
      reject(403, 'clip_unavailable');
    return clips.play(grant, send);
  }

  function deliver(role, body, userName, signal, entry) {
    if (role !== 'sender') reject(403, 'role');
    const { matchId, draftId, clientId, gesture, hasVoice } = body;
    const keys = ['action', 'matchId', 'draftId', 'clientId', 'gesture'];
    if (hasVoice === true) keys.push('hasVoice');
    if (!exact(body, keys) || !validClientId(clientId) || !validGesture(gesture))
      reject(400, 'invalid_draft');
    // Duplicate confirmation after a lost HTTP response must not repeat the
    // notification, move it back to unread or attach a different sound.
    const prior = letter ?? delivery;
    if (stage && (entry.inbox !== inbox || entry.matchId !== matchId || !contactable()))
      reject(403, 'contact_not_allowed');
    if (prior && prior.matchId === matchId && prior.clientId === clientId) {
      if (prior.draftId !== draftId || prior.gesture !== gesture || prior.hasVoice !== hasVoice)
        reject(409, 'client_id_conflict');
      return letter ? read(role) : prior.job;
    }
    checkWriter(role, matchId);
    requireReceiving(entry, 'deliver', draftId);
    const prepared = checkDraft(role, draftId);
    if (entry.draftId !== draftId) reject(410, 'draft_expired');
    if (clips.busy()) reject(429, 'busy');
    // An upload completed or replaced after the sender started confirming
    // cannot be attached retroactively to that confirmation.
    if (hasVoice && (!clips.has(draftId) || entry.clipVersion !== clips.version(draftId)))
      reject(409, 'clip_unavailable');
    if (!hasVoice) clips.clear(draftId);
    const id = randomUUID();
    // Both snapshots and the RTM prelude contain the same single enum.
    // Gesture and attachment presence stay in the private identity until consent.
    const preview = Object.freeze({ rating: prepared.rating });
    const payload = {
      id,
      kind: 'text',
      from: publicAlias(userName),
      expiresAt: contactDeadline(UNREAD_MS),
      preview,
    };
    const identity = { matchId, draftId, clientId, gesture, hasVoice, id };
    const ticket = { ...identity };
    delivery = ticket;
    ticket.job = commit(
      role,
      { action: 'deliver', ...payload },
      () => {
        if (
          draft !== prepared ||
          round?.key !== matchId ||
          !round.granted ||
          now() >= prepared.expiresAt
        )
          reject(410, 'draft_expired');
        if (hasVoice) clips.transfer(draftId, id);
        letter = { ...identity, text: prepared.text };
        state = { ...payload, status: 'unread', messages: [] };
        retireAt = undefined;
        stopWriting();
        evidence.clear('response', 'invitation');
        resetMedia();
        evidence.record('delivery', 'unread', payload.expiresAt);
        notices.post(prepared.rating, payload.expiresAt);
      },
      signal,
      { validUntil: prepared.expiresAt },
    ).finally(() => {
      if (delivery === ticket) delivery = undefined;
    });
    return ticket.job;
  }

  function acceptLetter(role, id, signal) {
    if (state.status === 'accepted') return read(role);
    if (state.status !== 'unread') reject(410, 'encounter_closed');
    if (accepting?.id === id) return accepting.job;
    const ticket = (accepting = { id });
    const current = letter;
    let message;
    ticket.job = commit(
      role,
      { action: 'accept', id },
      () => {
        if (current !== letter || state.status !== 'unread') reject(409, 'stale_operation');
        const { preview, ...accepted } = state;
        state = {
          ...accepted,
          status: 'accepted',
          messages: [message],
          expiresAt: stage ? contactDeadline(CONVERSATION_MS) : now() + CONVERSATION_MS,
        };
        current.text = undefined;
        notices.clear();
        lastSeen = { sender: now(), peer: now() };
        evidence.record('response', 'accepted', state.expiresAt);
        evidence.record('delivery', 'released', state.expiresAt);
      },
      signal,
      {
        validUntil: state.expiresAt,
        release() {
          if (current !== letter || state.status !== 'unread' || now() >= state.expiresAt)
            reject(409, 'stale_operation');
          const { clientId, text, gesture, hasVoice } = current;
          message = {
            clientId,
            from: 'sender',
            text,
            gesture,
            ...(hasVoice ? { hasVoice: true } : {}),
          };
          return { action: 'send', id, ...message };
        },
      },
    ).finally(() => {
      if (accepting === ticket) accepting = undefined;
    });
    return ticket.job;
  }

  async function command(role, body, userName, signal, entry = admission()) {
    check(role);
    const { action, id } = body ?? {};
    if (action === 'deliver') return deliver(role, body, userName, signal, entry);
    if (action === 'invite') {
      if (role !== 'sender') reject(403, 'role');
      if (!exact(body, ['action', 'matchId', 'kind']) || !['text', 'voice'].includes(body.kind))
        reject(400, 'invalid_invitation');
      requireContact(body.matchId);
      // Stage letters always use prepare + deliver. A legacy text invitation
      // cannot establish an unreviewed thread in place of the unread letter.
      if (stage && body.kind !== 'voice') reject(400, 'invalid_invitation');
      if (live(state)) reject(409, 'encounter_busy');
      if (operation && !operation.signal.aborted) reject(409, 'operation_pending');
      requireReceiving(entry, 'invite');
      stopWriting();
      const pending = {
        id: randomUUID(),
        kind: body.kind,
        from: publicAlias(userName),
        expiresAt: Math.min(now() + INVITE_MS, round.expiresAt),
      };
      return commit(
        role,
        { action, ...pending },
        () => {
          if (now() >= pending.expiresAt || round?.key !== body.matchId)
            reject(410, 'match_expired');
          state = { ...pending, status: 'pending', messages: [] };
          retireAt = undefined;
          evidence.clear('response');
          resetMedia();
          evidence.record('invitation', pending.kind, pending.expiresAt);
          // Only the directed RTM receipt above can trigger this optional
          // hint. A local simulation or a legacy text invite cannot.
          if (!local && pending.kind === 'voice') notices.voice(pending.expiresAt);
        },
        signal,
        { validUntil: pending.expiresAt },
      );
    }
    if (
      !['accept', 'decline', 'cancel', 'end', 'send'].includes(action) ||
      !exact(body, action === 'send' ? ['action', 'id', 'text', 'clientId'] : ['action', 'id'])
    )
      reject(400, 'invalid_command');
    if (!id || state.id !== id) reject(409, 'stale_encounter');
    if (!live(state)) reject(410, 'encounter_closed');
    if (
      (['accept', 'decline'].includes(action) && role !== 'peer') ||
      (action === 'cancel' && role !== 'sender')
    )
      reject(403, 'role');
    if (['decline', 'cancel', 'end'].includes(action)) {
      if (action !== 'end' && !['pending', 'unread'].includes(state.status))
        reject(409, 'already_accepted');
      // Revoke locally first. A lost cloud reply must not leave permission active.
      terminate({ decline: 'declined', cancel: 'cancelled', end: 'ended' }[action], true);
      const ticket = new AbortController();
      operation = ticket;
      try {
        await exchange(role, { action, id }, ticket.signal);
        if (ticket.signal.aborted || operation !== ticket) reject(409, 'stale_encounter');
        return read(role);
      } finally {
        transport?.retire?.(id);
        if (operation === ticket) operation = undefined;
      }
    }
    if (action === 'accept') {
      if (stage && (entry.interactionId !== id || entry.inbox !== inbox || !contactable()))
        reject(409, 'stale_operation');
      if (letter && letter.id === id) return acceptLetter(role, id, signal);
      if (state.status !== 'pending') reject(409, 'already_accepted');
      // Stop an in-flight hint as soon as the recipient makes a decision.
      // Media still requires both a confirmed decision and an explicit request.
      if (state.kind === 'voice') notices.clear();
      return commit(
        role,
        { action, id },
        () => {
          state.status = 'accepted';
          state.expiresAt = stage ? contactDeadline(CONVERSATION_MS) : now() + CONVERSATION_MS;
          lastSeen = { sender: now(), peer: now() };
          evidence.record('response', 'accepted', state.expiresAt);
        },
        signal,
      );
    }
    if (entry.acceptedId !== id || state.status !== 'accepted' || state.kind !== 'text')
      reject(403, 'text_not_allowed');
    const { text, clientId } = body;
    if (!validBody(text) || !validClientId(clientId)) reject(400, 'invalid_message');
    const existing = state.messages.find((m) => m.from === role && m.clientId === clientId);
    if (existing) {
      if (existing.text !== text) reject(409, 'client_id_conflict');
      return read(role);
    }
    // Coalesce retries while the receiving bridge is still acknowledging. Queue
    // at most one outgoing message per side, so simultaneous replies don't race
    // and a local stop can preempt both without waiting for network recovery.
    const prior = sending.get(role);
    if (prior) {
      if (prior.clientId !== clientId) reject(409, 'operation_pending');
      if (prior.text !== text) reject(409, 'client_id_conflict');
      return prior.job;
    }
    const thread = state;
    const message = { clientId, from: role, text };
    const job = tail
      .then(() => {
        check(role);
        if (thread !== state || signal?.aborted) reject(409, 'stale_encounter');
        if (state.messages.length >= MAX_MESSAGES) reject(409, 'message_limit');
        return commit(
          role,
          { action, id, ...message },
          () => thread.messages.push(message),
          signal,
        );
      })
      .finally(() => {
        if (sending.get(role)?.job === job) sending.delete(role);
      });
    sending.set(role, { job, clientId, text });
    tail = job.catch(() => {});
    return job;
  }

  function media(role, body, entry = admission()) {
    check(role);
    if (!exact(body, ['id'])) reject(400, 'invalid_media');
    if (
      entry.acceptedId !== body.id ||
      state.status !== 'accepted' ||
      state.kind !== 'voice' ||
      state.id !== body.id
    )
      reject(403, 'voice_not_allowed');
    // The Mac RTC SDK renews its own short-lived token during an active
    // call. Do not allow another initial join, a new room or a new uid.
    const renew = !local && role === 'peer' && now() >= mediaRoom.renewAt;
    if (stage && Object.hasOwn(mediaRoom, role) && !renew) reject(409, 'media_already_issued');
    let result;
    try {
      result = local
        ? { mode }
        : mediaGrant(
            role,
            transport.media({
              id: state.id,
              role,
              expiresAt: stage ? now() + CONVERSATION_MS : state.expiresAt,
            }),
            mediaRoom,
          );
    } catch {
      reject(503, 'media_unavailable');
    }
    if (stage && local) mediaRoom[role] = true;
    if (stage && !local && role === 'peer') mediaRoom.renewAt = now() + CONVERSATION_MS / 2;
    lastSeen[role] = now();
    evidence.record(
      role + 'Media',
      local ? 'simulated' : 'issued',
      state.expiresAt,
      local ? 'simulation' : 'server',
    );
    return result;
  }
  return {
    read,
    compose,
    attach,
    play,
    receiving,
    admission,
    matchNearby,
    confirmNearby,
    currentNearby,
    moment,
    momentRequest,
    deleteMemory,
    startUpdate: () => ++updateNumber,
    stopWriting,
    command,
    media,
    beginScan,
    finishScan,
    failScan,
    beginTrack,
    finishTrack,
    failTrack,
    endFollow,
    scope,
    sweep,
    status() {
      sweep();
      return evidence.snapshot();
    },
    arrived(route) {
      evidence.record('request', route, now() + 5_000);
    },
    audio: evidence.audio,
    async close() {
      closed = true;
      inbox = { enabled: false };
      notices.clear();
      clips.clear();
      dropRound();
      nearby?.clear();
      terminate('ended');
      unsubscribe?.();
      await transport?.close?.();
    },
  };
}

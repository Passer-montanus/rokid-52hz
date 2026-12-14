import { bearerAuthorizer, readBody } from './voice/http.js';
import { ServiceError } from './voice/errors.js';
import { createEncounter } from './encounter-state.mjs';
import { createTextModel } from './jingyu-text-model.mjs';
import { createComposer } from './jingyu-compose.mjs';
import { readClip, writeClip } from './jingyu-clips.mjs';
import { validId } from './encounter-wire.mjs';
import { createMemories } from './jingyu-moment-store.mjs';
import { createNearby } from './jingyu-nearby.mjs';

const baseRoutes = [
  '/api/whale',
  '/api/whale/status',
  '/api/encounter',
  '/api/encounter/media',
  '/api/encounter/receiving',
  '/api/encounter/compose',
  '/api/encounter/clip',
  '/api/encounter/play',
];
const personalRoutes = [
  '/api/whale/account',
  '/api/whale/ingest',
  '/api/nearby/position',
  '/api/nearby/match',
  '/api/moment',
  '/api/memories',
];
const stageRoutes = ['/api/nearby/presence', '/api/nearby/confirm', '/api/nearby/current'];
const INGEST_LIMIT = 1024 * 1024;
const ACCOUNT_LIMIT = 512;

// Only these restricted POST routes also have a withdrawal operation. Their
// normal handlers still validate the whole body and the original permission.
const withdrawals = new Map([
  ['/api/nearby/position', (body) => body?.position === null && Object.keys(body).length === 1],
  ['/api/encounter', (body) => ['cancel', 'end'].includes(body?.action)],
  ['/api/encounter/receiving', (body) => body?.enabled === false],
  ['/api/moment', (body) => body?.action === 'discard'],
]);

function accountName(body) {
  if (
    !body ||
    typeof body !== 'object' ||
    Array.isArray(body) ||
    Object.keys(body).length !== 1 ||
    !Object.hasOwn(body, 'userName') ||
    typeof body.userName !== 'string'
  )
    throw new ServiceError(400, 'invalid_account');
  // The profile owns normalization, truncation and manual-name priority.
  return body.userName;
}

function memoryRequest(body, res, reply, memories, encounter) {
  const feedback = memories.mark && ['like', 'dislike'].includes(body?.action);
  if (
    !validId(body?.id) ||
    (!feedback && !['snapshot', 'delete'].includes(body.action)) ||
    Object.keys(body).length !== 2
  )
    throw new ServiceError(400, 'invalid_memory');
  if (feedback) return reply(200, memories.mark(body.id, body.action));
  if (body.action === 'delete') return reply(200, encounter.deleteMemory(body.id));
  const { type, bytes } = memories.snapshot(body.id);
  const clear = () => bytes.fill(0);
  res.once('close', clear).once('finish', clear);
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': bytes.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(bytes);
}

export function createJingyuHttp({
  settings,
  peerToken,
  whale,
  peerWhale,
  demoPeer = false,
  stageWearable = false,
  stageLocal = false,
  radiusMeters,
  memoriesDir,
  transport,
  now = Date.now,
  onRevoke,
  voiceEnv,
  voiceAdapters,
  selectedModel,
  notifications,
}) {
  if (peerToken === settings.token) throw new TypeError('distinct_tokens_required');
  const peer = peerToken == null ? null : bearerAuthorizer(peerToken);
  const sender = bearerAuthorizer(settings.token);
  const {
    source,
    wearable,
    settings: { userId: initial },
  } = whale.snapshot();
  const replay = source === 'public-replay';
  const personal = source === 'personal' || replay;
  if (
    typeof stageLocal !== 'boolean' ||
    (stageLocal &&
      (!stageWearable ||
        transport !== undefined ||
        voiceEnv !== undefined ||
        voiceAdapters !== undefined))
  )
    throw new TypeError('invalid_stage_local');
  if (
    typeof stageWearable !== 'boolean' ||
    (stageWearable &&
      (!replay ||
        demoPeer ||
        !peer ||
        whale.stageRole !== 'sender' ||
        peerWhale?.stageRole !== 'peer' ||
        wearable !== true ||
        peerWhale.snapshot().wearable !== true)) ||
    (!stageWearable && (wearable || peerWhale?.stageRole))
  )
    throw new TypeError('invalid_stage_wearable');
  if (demoPeer !== false && (demoPeer !== true || !replay || !peer || !peerWhale))
    throw new TypeError('invalid_demo_peer');
  // Even when two kinds of profile use the same internal scoring algorithm,
  // they cannot share a pair. Verify the outer source before building routes.
  if (!personal && source !== 'simulated') throw new TypeError('invalid_profile_source');
  if ((personal && peer && !peerWhale) || (peerWhale && peerWhale.snapshot().source !== source))
    throw new TypeError(
      source === 'personal' ? 'personal_profile_required' : 'profile_source_mismatch',
    );
  const routes = new Set(personal ? [...baseRoutes, ...personalRoutes] : baseRoutes);
  if (stageWearable) for (const path of stageRoutes) routes.add(path);
  const memories = personal && createMemories(memoriesDir, { stageWearable });
  const nearby =
    personal && createNearby({ now, whale, peerWhale, radiusMeters, demoPeer, stageWearable });
  const profileView = (data) => (demoPeer ? { ...data, demoPeer: 'ai' } : data);
  const needsOnboarding = (person = whale) =>
    personal && person.snapshot().settings?.onboarded !== true;
  const committedSettings = { sender: 0, peer: 0 };
  let settingsOrder = 0;
  // Use a fresh anonymous alias for the demo instead of the saved sender alias.
  const invitationName = demoPeer ? undefined : () => initial;
  const requireModel =
    !stageLocal && (stageWearable || transport !== undefined || !!voiceEnv?.MINIMAX_LLM_API_KEY);
  const composer = createComposer({
    verbatim: stageWearable,
    model:
      voiceAdapters?.textModel ??
      (requireModel
        ? createTextModel(voiceEnv, voiceAdapters?.textFetch, personal ? selectedModel : undefined)
        : undefined),
    requireModel,
    // Leave time for delivery before the glasses close the 12s request.
    timeoutMs: personal ? 10500 : 7000,
  });
  const encounter = createEncounter({
    bound: !!peer,
    transport: stageWearable && !stageLocal ? (transport ?? null) : transport,
    now,
    onRevoke,
    composer,
    notifications: personal ? undefined : notifications,
    personal: personal ? { whale, memories, nearby } : undefined,
  });

  async function handle(req, res, reply) {
    const path = req.url;
    const account = path === '/api/whale/account';
    const ingest = path === '/api/whale/ingest';
    const position = path === '/api/nearby/position';
    const presence = path === '/api/nearby/presence';
    const current = path === '/api/nearby/current';
    const profile = path === '/api/whale';
    const shared =
      path === '/api/encounter' ||
      path === '/api/encounter/media' ||
      (personal && (profile || position || ingest || current));
    const play = path === '/api/encounter/play';
    const receiving = path === '/api/encounter/receiving';
    const role = sender(req) ? 'sender' : peer?.(req) ? 'peer' : null;
    if (!role) return reply(401, { error: 'private_build' });
    if (!shared && role !== (play || receiving || presence ? 'peer' : 'sender'))
      return reply(403, { error: 'role' });
    const person = role === 'sender' ? whale : peerWhale;
    if ((profile || ingest) && !person) throw new ServiceError(503, 'settings_unavailable');
    if (profile && role === 'sender') encounter.arrived('profile');
    if (req.method === 'GET') {
      if (current) return reply(200, encounter.currentNearby(role, req.headers['x-jingyu-match']));
      if (receiving) return reply(200, encounter.receiving(role));
      if (profile) {
        try {
          return reply(200, profileView(person.snapshot()));
        } catch {
          throw new ServiceError(503, 'settings_unavailable');
        }
      }
      if (path === '/api/moment')
        return reply(200, { current: encounter.moment.context(encounter.scope('assistant')) });
      if (path === '/api/memories') return reply(200, { items: memories.items() });
      if (path === '/api/whale/status') return reply(200, encounter.status());
      if (path === '/api/encounter') return reply(200, encounter.read(role));
    }
    if (req.method !== 'POST' || current || path === '/api/whale/status')
      return reply(405, { error: 'method' });
    if (replay && ingest) {
      // Replay baselines are supplied only at startup. Do not decode a batch
      // or call an optional ingest method, even for a valid bearer.
      req.on('data', (chunk) => chunk.fill(0)).resume();
      return reply(403, { error: 'ingest_not_allowed' });
    }
    // Check after role authorization, before reading any uploads. A request
    // that arrived before preference confirmation cannot borrow it later.
    const locked =
      (role === 'sender' || stageWearable) &&
      !profile &&
      !ingest &&
      !presence &&
      path !== '/api/memories' &&
      needsOnboarding(person);
    const canWithdraw = locked && withdrawals.get(path);
    if (locked && !canWithdraw) throw new ServiceError(403, 'onboarding_required');
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once('close', cancel);
    const { signal } = controller;
    try {
      if (path === '/api/encounter/clip') {
        const result = await encounter.attach(
          role,
          req.headers['x-jingyu-draft'],
          (gate) => readClip(req, gate),
          signal,
        );
        return reply(200, result);
      }
      // Capture permission before reading an upload, then re-check the same
      // conversation after the body. A speculative read cannot await consent.
      const grant = play ? encounter.scope('play') : undefined;
      if (play && !grant) throw new ServiceError(403, 'clip_unavailable');
      let sequence;
      if (receiving) sequence = encounter.startUpdate();
      if (presence) sequence = nearby.startPresence();
      if (position && !stageWearable) sequence = nearby.startUpdate();
      if (profile && stageWearable) sequence = ++settingsOrder;
      const entry = encounter.admission();
      const body = await readBody(req, ingest ? INGEST_LIMIT : account ? ACCOUNT_LIMIT : 4096);
      if (res.destroyed) return;
      if (canWithdraw && !canWithdraw(body)) throw new ServiceError(403, 'onboarding_required');
      if (receiving) return reply(200, encounter.receiving(role, body, sequence, entry));
      if (presence) {
        encounter.sweep();
        nearby.presence(body, sequence);
        encounter.sweep();
        return reply(200, { ok: true });
      }
      if (play)
        return await encounter.play(role, body, grant, (data, gate) => writeClip(res, data, gate));
      if (position) {
        if (stageWearable) {
          if (!withdrawals.get(path)(body)) throw new ServiceError(403, 'position_not_allowed');
          return reply(200, { ok: true });
        }
        // Recheck the old fix before replacement. A late refresh cannot bridge
        // an interval in which the previous location permission had expired.
        encounter.sweep();
        nearby.update(role, body, sequence);
        encounter.sweep();
        return reply(200, { ok: true });
      }
      if (path === '/api/nearby/match') return reply(200, encounter.matchNearby(body, entry));
      if (path === '/api/nearby/confirm') return reply(200, encounter.confirmNearby(body, entry));
      if (path === '/api/moment') return reply(200, await encounter.momentRequest(body, entry));
      if (path === '/api/memories') return memoryRequest(body, res, reply, memories, encounter);
      if (profile || ingest || account) {
        if (profile && stageWearable && sequence < committedSettings[role])
          throw new ServiceError(409, 'stale_operation');
        const userName = account ? accountName(body) : undefined;
        try {
          const previous = person.snapshot().settings;
          if (account && previous.onboarded !== true)
            return reply(403, { error: 'onboarding_required' });
          const result = account
            ? person.syncAccount({ userName })
            : ingest
              ? person.ingest(body)
              : person.update(body);
          if (profile && stageWearable) committedSettings[role] = sequence;
          if (role === 'sender' && result.settings.userId !== previous.userId)
            encounter.stopWriting();
          if (
            personal &&
            (ingest ||
              ['preference', 'gender', 'threshold'].some(
                (key) => previous[key] !== result.settings[key],
              ))
          ) {
            nearby.changed();
            encounter.sweep();
          }
          return reply(200, profileView(result));
        } catch (error) {
          if (error?.message === 'invalid_settings' || error?.message === 'invalid_ingest')
            throw new ServiceError(400, error.message);
          throw new ServiceError(503, 'settings_unavailable');
        }
      }
      if (path === '/api/encounter/compose') {
        encounter.arrived('compose');
        return reply(200, await encounter.compose(role, body, signal, entry));
      }
      if (path === '/api/encounter/media') {
        encounter.arrived('media');
        return reply(200, encounter.media(role, body, entry));
      }
      encounter.arrived('command');
      return reply(200, await encounter.command(role, body, invitationName, signal, entry));
    } finally {
      res.off('close', cancel);
    }
  }
  return { handle, encounter, routes, personal, source, needsOnboarding };
}

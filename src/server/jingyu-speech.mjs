import { createAgoraAgentFactory } from './voice/agora.js';
import { createCaptionBrowser } from './voice/caption-browser.js';
import { createSessionService } from './voice/sessions.js';
import { bearerAuthorizer, createVoiceHandler } from './voice/http.js';
import { ServiceError } from './voice/errors.js';
import { bindMomentCaptions } from './voice/encounter-live.js';
import { createGeminiLive } from './voice/gemini-live.js';
import { createMiniMaxLive } from './voice/minimax-live.js';
import { assistants, modelChoice } from './voice/model-choice.js';
import { validBody } from './encounter-wire.mjs';

const routes =
  /^(?:\/dictate\/(id|text))?(\/voice\/sessions(?:\/[\da-f-]{36}\/(?:start|stop|renew|token|rtm-token|transcripts|captions\?after=\d+))?)$/;
const events = new Set([
  'session.created',
  'session.starting',
  'session.stopped',
  'agent.started',
  'session.stop_failed',
  'agent.start_failed',
  'captions.state',
]);

// Filter before buffering in the HTTP relay. A dictation draft is never routed
// to the profile, the peer, the assistant history endpoint or diagnostic logs.
function completeUserLine(m) {
  return (
    m?.role === 'user' &&
    m.status === 'final' &&
    !m.interrupted &&
    typeof m.text === 'string' &&
    m.text.trim() &&
    typeof m.id === 'string' &&
    m.id.length > 0 &&
    m.id.length <= 256
  );
}
function finalCaptions(captions, firstOnly = false) {
  return {
    subscribe(connection, callbacks) {
      // Each subscription belongs to one take. A cumulative RTM snapshot
      // may contain several turns, corrections or no longer include the first.
      let sealed = false;
      return captions.subscribe(connection, {
        ...callbacks,
        onUpdate(entries) {
          if (sealed || !Array.isArray(entries)) return;
          const final = firstOnly
            ? entries.find(completeUserLine)
            : entries.findLast(completeUserLine);
          if (!final) return;
          if (firstOnly) {
            sealed = true;
            // An invalid first line must not be shortened or silently replaced
            // by a later utterance. The wearer can start a new take.
            if (!validBody(final.text)) return;
          }
          callbacks.onUpdate([final]);
        },
      });
    },
  };
}

// No implicit file lookup or process.env fallback in whale mode. Caller-supplied
// adapters are for offline tests at the SDK boundary, never selected by HTTP.
export function createJingyuSpeech({
  settings,
  origins,
  now,
  log = () => {},
  scope,
  moment,
  readText,
  profile,
  env,
  voiceModelFile,
  adapters = {},
}) {
  const authorize = bearerAuthorizer(settings.token);
  const services = new Map();
  const captions =
    adapters.captions ??
    createCaptionBrowser({ executablePath: env?.CAPTION_CHROME_PATH || undefined });
  const bridges = new Set();
  const takes = new WeakMap();
  let nextTake = 0;
  const providers = new Map();

  if (env) {
    const appId = env.AGORA_APP_ID,
      certificate = env.AGORA_APP_CERTIFICATE;
    const quiet = (event, info = {}) => {
      if (events.has(event)) log(event, event === 'captions.state' ? info.status : '');
    };
    function adapter(provider, dictation) {
      if (
        provider === 'gemini-live' ||
        (moment && env.OPENER_TTS === 'event' && !adapters.agentFactory)
      ) {
        const gemini = provider === 'gemini-live';
        const bridge = (gemini ? createGeminiLive : createMiniMaxLive)({
          appId,
          certificate,
          env,
          moment,
          log,
          dictation,
          ...(gemini ? adapters.live : adapters.mini),
        });
        bridges.add(bridge);
        return { createAgent: bridge.createAgent, captions: bridge };
      }
      const createAgent = (adapters.agentFactory ?? createAgoraAgentFactory)({
        appId,
        certificate,
        area: env.AGORA_AREA || 'CN',
        opener: true,
        dictation,
        moment,
        modelEnv: env,
        enableRtm: true,
        enableInterruption: true,
        log: quiet,
      });
      if (typeof createAgent !== 'function') throw Error('unavailable');
      return { createAgent, captions };
    }
    for (const id of moment ? assistants : ['minimax']) {
      try {
        const spoken = adapter(id, false);
        const transcription = adapter(id, true);
        providers.set(id, { id, ...spoken, transcription });
      } catch {
        log('voice.configuration_unavailable', id);
      }
    }
    for (const purpose of ['assistant', 'id', 'text']) {
      const dictation = purpose !== 'assistant';
      try {
        const fallback = providers.values().next().value;
        const binding = dictation ? fallback?.transcription : fallback;
        if (!binding) throw Error('unavailable');
        services.set(
          purpose,
          createSessionService({
            appId,
            certificate,
            baseURL: env.AGORA_WHIP_BASE_URL,
            createAgent: binding.createAgent,
            now,
            log: quiet,
            currentGrant: () => scope(purpose),
            captionBrowser: binding.captions,
            maxSessions: 2,
            leaseMs: dictation ? 15_000 : 45_000,
            maxDurationMs: dictation ? 30_000 : 90_000,
            tokenLifetime: dictation ? 30 : 90,
          }),
        );
      } catch {
        if (!dictation) providers.clear();
        log('voice.configuration_unavailable', purpose);
      }
    }
  }
  const choice = modelChoice({
    file: moment ? voiceModelFile : undefined,
    initial: moment ? env?.JINGYU_ASSISTANT || 'minimax' : 'minimax',
    providers,
  });

  async function handle(req, res, reply) {
    if (req.url === '/voice/model' && moment) {
      if (!authorize(req)) return reply(401, { error: 'private_build' });
      return choice.handle(req, res, reply);
    }
    const parsed = routes.exec(req.url);
    if (!parsed) return reply(404, { error: 'missing' });
    if (req.method !== 'POST') return reply(405, { error: 'method' });
    const purpose = parsed[1] || 'assistant',
      path = parsed[2];
    const grant = scope(purpose);
    if (path === '/voice/sessions' && !grant) return reply(403, { error: 'grant_required' });
    const withMoment = purpose === 'assistant' && moment && path === '/voice/sessions';
    const stale = () =>
      withMoment &&
      (scope(purpose) !== grant ||
        req.headers['x-jingyu-moment'] !== (moment.context(grant)?.matchId ?? 'none'));
    if (stale()) return reply(410, { error: 'match_expired' });
    const greeting = purpose === 'text' && grant?.kind === 'letter';
    const attempt = greeting && path === '/voice/sessions' ? ++nextTake : 0;
    const base = services.get(purpose);
    // Sample only at reservation. Control/renewal requests always resolve the
    // existing session even after a settings change or a missing provider.
    const provider = path === '/voice/sessions' ? choice.current() : undefined;
    const selected = purpose === 'assistant' ? provider : provider?.transcription;
    if (!base || (path === '/voice/sessions' && !selected))
      return reply(503, { error: 'voice_unavailable' });
    const service = {
      ...base,
      createSession(owner, options) {
        if (stale()) throw new ServiceError(410, 'match_expired');
        if (options.tools?.length) throw new ServiceError(400, 'INVALID_SESSION_OPTIONS');
        // Capture the grant before even reading the request body. A delayed POST
        // cannot bind itself to a different, subsequently accepted conversation.
        const previous = greeting && takes.get(grant);
        if (previous && previous.attempt > attempt) throw new ServiceError(403, 'GRANT_REQUIRED');
        const result = base.createSession(
          owner,
          { ...options, captionMode: 'relay' },
          grant,
          purpose !== 'assistant'
            ? finalCaptions(selected.captions, greeting)
            : withMoment
              ? bindMomentCaptions(selected.captions, {
                  moment,
                  readText,
                  profile,
                  model: provider.id,
                  flags: {
                    live: provider.id === 'gemini-live',
                    publicReplay: env.JINGYU_PUBLIC_REPLAY === '1',
                    stageWearable: env.JINGYU_STAGE_WEARABLE === '1',
                    demoPeer: env.JINGYU_DEMO_PEER === 'ai',
                  },
                  grant,
                  current: () => scope('assistant'),
                  log,
                })
              : undefined,
          selected?.createAgent,
        );
        if (greeting) {
          // Retire the prior take only once a fresh reservation succeeds.
          // stopSession closes access immediately; sweep retries failed cleanup.
          takes.set(grant, { attempt, id: result.id });
          if (previous) void base.stopSession(previous.id, owner).catch(() => {});
        }
        log('voice.reserved', purpose, provider.id);
        if (purpose === 'assistant') return result;
        const { rtm, ...reservation } = result;
        return reservation;
      },
    };
    if (purpose !== 'assistant') {
      // The browser owns the sole RTM login. Do not hand out a second login
      // that could evict that subscriber or bypass final-only filtering.
      service.refreshRtmToken = () => {
        throw new ServiceError(403, 'RELAY_ONLY');
      };
      service.getTranscripts = async (id, owner) => {
        const frame = await base.getLiveCaptions(id, owner, Number.MAX_SAFE_INTEGER);
        return { transcripts: frame.messages };
      };
    }
    const handler = createVoiceHandler({ service, authorize, allowedOrigins: origins });
    const original = req.url;
    try {
      req.url = path;
      await handler(req, res);
    } finally {
      req.url = original;
    }
  }

  const sweep = () => Promise.all([...services.values()].map((service) => service.sweep()));
  return {
    selectedModel: () => choice.current()?.id ?? null,
    get available() {
      return !!choice.current() && services.has('assistant');
    },
    handle,
    sweep,
    revoke() {
      void sweep();
    },
    async close() {
      try {
        const results = await Promise.allSettled(
          [...services.values()].map((service) => service.close()),
        );
        if (results.some((r) => r.status === 'rejected'))
          throw new ServiceError(502, 'AGENT_STOP_UNCONFIRMED');
      } finally {
        await Promise.all([captions.close(), ...Array.from(bridges, (b) => b.close())]);
      }
    },
  };
}

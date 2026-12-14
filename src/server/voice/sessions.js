import { randomUUID } from 'node:crypto';
import agoraToken from 'agora-token';
import { agoraEndpoint, isAgoraUid } from '../../agent/lib/agora-aiui/agora.js';
import { createWhipToken } from './token.js';
import { toolDefinitions } from '../../agent/lib/agora-aiui/tool-schema.js';
import { createToolRelay, publicToolsURL } from './tools.js';
import { createLiveCaptions } from './live-captions.js';
import { ServiceError } from './errors.js';
import { errorInfo } from './logging.js';
export { ServiceError } from './errors.js';

function photoMimeType(bytes) {
  if (bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'image/jpeg';
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
    return 'image/png';
  if (
    bytes.length >= 20 &&
    bytes.toString('latin1', 0, 4) === 'RIFF' &&
    bytes.readUInt32LE(4) === bytes.length - 8 &&
    bytes.toString('latin1', 8, 12) === 'WEBP' &&
    ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('latin1', 12, 16))
  ) {
    const chunkSize = bytes.readUInt32LE(16);
    if (chunkSize > 0 && chunkSize + (chunkSize % 2) <= bytes.length - 20) return 'image/webp';
  }
  return null;
}

/** Allocate distinct string accounts for the client and the cloud agent. */
export function participantUids(id = randomUUID()) {
  const uid = `aiui-${id}`;
  const botUid = `agent-${id}`;
  if (typeof id !== 'string' || !id || !isAgoraUid(uid) || !isAgoraUid(botUid)) {
    throw new RangeError('Participant IDs must produce valid string accounts.');
  }
  return { uid, botUid };
}

/** Single-process reference store. Replace with durable storage and a scheduled reconciler when deploying. */
export function createSessionService({
  appId,
  certificate,
  baseURL,
  createAgent,
  captionBrowser,
  toolsPublicURL,
  leaseMs = 90_000,
  maxDurationMs = 30 * 60_000,
  maxSessions = 20,
  tokenLifetime = 600,
  currentGrant,
  now = Date.now,
  log = () => {},
}) {
  if (typeof createAgent !== 'function') throw new TypeError('createAgent is required.');
  if (
    !Number.isFinite(leaseMs) ||
    leaseMs < 100 ||
    !Number.isFinite(maxDurationMs) ||
    maxDurationMs < leaseMs ||
    !Number.isInteger(maxSessions) ||
    maxSessions < 1
  )
    throw new TypeError('Invalid session limits.');
  // Validate at startup before accepting requests, using placeholder session identities.
  agoraEndpoint({ baseURL, channel: 'validation', uid: 'aiui-validation' });
  createWhipToken({
    appId,
    certificate,
    channel: 'validation',
    uid: 'aiui-validation',
    lifetime: tokenLifetime,
  });
  const records = new Map();
  const toolsRoot = publicToolsURL(toolsPublicURL);
  let closing = false;

  // A revocable grant belongs to a specific scan or accepted conversation.
  // Legacy sessions have no grant callback and retain their original lease rules.
  function expired(record) {
    return (
      record.closing ||
      record.expiresAt <= now() ||
      record.deadline <= now() ||
      (currentGrant && record.grant !== currentGrant())
    );
  }

  function lookup(id, owner, open = true) {
    const record = records.get(id);
    if (!record || record.owner !== owner) throw new ServiceError(404, 'SESSION_NOT_FOUND');
    if (open && expired(record)) {
      void stopRecord(record).catch(() => {});
      throw new ServiceError(410, 'SESSION_ENDED');
    }
    return record;
  }

  function lease(record) {
    return {
      expiresAt: record.expiresAt,
      renewAfterMs: Math.max(1, Math.floor((record.expiresAt - now()) / 3)),
    };
  }

  function token(record) {
    const lifetime = currentGrant
      ? Math.min(tokenLifetime, Math.floor((record.deadline - now()) / 1000))
      : tokenLifetime;
    if (lifetime < 1) throw new ServiceError(410, 'SESSION_ENDED');
    return createWhipToken({
      appId,
      certificate,
      channel: record.channel,
      uid: record.uid,
      lifetime,
      now: now(),
    });
  }

  function relayToken(record) {
    if (!currentGrant) return rtmToken(record).token;
    // A short dictation lease must not put the Web SDK inside its token renewal
    // warning window from the moment it logs in. This token stays in the relay,
    // grants only RTM login, and is discarded when the subscription closes.
    const value = agoraToken.RtmTokenBuilder.buildToken(appId, certificate, record.uid, 300);
    if (!value) throw new ServiceError(500, 'TOKEN_FAILED');
    return value;
  }

  function rtmToken(record) {
    const token = agoraToken.RtcTokenBuilder.buildTokenWithRtm(
      appId,
      certificate,
      record.channel,
      record.uid,
      agoraToken.RtcRole.PUBLISHER,
      tokenLifetime,
      tokenLifetime,
    );
    if (!token) throw new ServiceError(500, 'TOKEN_FAILED');
    return { token, tokenExpiresAt: now() + tokenLifetime * 1000 };
  }

  function stopRecord(record) {
    record.closing = true;
    record.tools?.close();
    if (record.stopped) return Promise.resolve();
    if (record.stopPromise) return record.stopPromise;
    const captionsClosed = record.captions?.close().catch(() => {
      log('captions.close_failed', { sessionId: record.id });
    });
    record.stopPromise = Promise.resolve()
      .then(async () => {
        // A delayed start must finish before stopping its returned cloud resource.
        if (record.startPromise) {
          try {
            await record.startPromise;
          } catch {
            /* No confirmed start. */
          }
        }
        if (record.agent) await record.agent.stop();
        record.stopped = true;
        record.closedAt = now();
        log('session.stopped', { sessionId: record.id, channel: record.channel });
      })
      .catch((error) => {
        log('session.stop_failed', { sessionId: record.id, ...errorInfo(error) });
        throw error;
      })
      .finally(async () => {
        await captionsClosed;
        record.stopPromise = null;
      });
    return record.stopPromise;
  }

  return {
    createSession(
      owner,
      { tools = [], captionMode } = {},
      grant = currentGrant?.(),
      relayBrowser = captionBrowser,
      // An internal adapter, never an HTTP option. Reserve the caption source
      // and its matching agent together, even if the next call changes models.
      sessionFactory = createAgent,
    ) {
      if (currentGrant && (!grant || grant !== currentGrant()))
        throw new ServiceError(403, 'GRANT_REQUIRED');
      if (closing) throw new ServiceError(503, 'SERVER_STOPPING');
      if (captionMode !== undefined && captionMode !== 'relay')
        throw new ServiceError(400, 'INVALID_SESSION_OPTIONS');
      let definitions;
      try {
        definitions = toolDefinitions(tools);
      } catch {
        throw new ServiceError(400, 'INVALID_TOOLS');
      }
      if (definitions.length && !toolsRoot) throw new ServiceError(503, 'LOCAL_TOOLS_UNAVAILABLE');
      if (
        records.size >= maxSessions * 4 ||
        [...records.values()].filter((r) => !r.stopped).length >= maxSessions
      ) {
        throw new ServiceError(429, 'SESSION_LIMIT');
      }
      const id = randomUUID();
      const { uid, botUid } = participantUids(id);
      const record = {
        id,
        owner,
        sessionFactory,
        grant,
        channel: `aiui-${id}`,
        uid,
        botUid,
        expiresAt: now() + leaseMs,
        deadline: now() + maxDurationMs,
        closing: false,
        stopped: false,
      };
      if (definitions.length)
        record.tools = createToolRelay({
          definitions,
          url: `${toolsRoot}/voice/sessions/${id}/tools/invoke`,
        });
      const rtm = {
        appId,
        channel: record.channel,
        userId: record.uid,
        agentUserId: record.botUid,
        ...rtmToken(record),
      };
      const whip = { baseURL, channel: record.channel, uid, ...token(record) };
      records.set(id, record);
      if (captionMode === 'relay' && relayBrowser) {
        record.captions = createLiveCaptions(
          relayBrowser,
          { ...rtm, token: () => relayToken(lookup(id, owner)) },
          (status) => log('captions.state', { sessionId: id, status }),
          (trial, source, sent) =>
            log('photo.luminance', { sessionId: id, ...trial, source, sent }),
          () => record.started && !expired(record),
        );
      }
      log('session.created', {
        sessionId: id,
        channel: record.channel,
        uid,
        botUid,
        expiresAt: record.expiresAt,
      });
      return {
        id,
        ...(record.tools ? { tools: true } : {}),
        ...(captionMode ? { captionMode: record.captions ? 'relay' : 'unavailable' } : {}),
        whip,
        rtm,
        lease: lease(record),
      };
    },

    async startAgent(id, owner) {
      const record = lookup(id, owner);
      if (!record.startPromise) {
        // Assign before invoking external code to make concurrent starts idempotent.
        record.startPromise = Promise.resolve().then(async () => {
          // Give the subscriber a chance to receive the opening words without blocking voice.
          if (record.captions) await record.captions.waitForGreeting();
          if (expired(record)) throw new ServiceError(410, 'SESSION_ENDED');
          log('session.starting', { sessionId: id, channel: record.channel });
          record.agent = record.sessionFactory({
            sessionId: id,
            channel: record.channel,
            uid: record.uid,
            botUid: record.botUid,
            maxDurationSeconds: Math.ceil(maxDurationMs / 1000),
            tools: record.tools?.cloudTools,
            ...(currentGrant && {
              grant: record.grant,
              active: () => !expired(record),
              onFailure: () => {
                void stopRecord(record).catch(() => {});
              },
            }),
          });
          await record.agent.start();
          record.started = true;
          log('session.started', { sessionId: id, channel: record.channel });
        });
      }
      try {
        await record.startPromise;
      } catch (error) {
        log('session.start_failed', { sessionId: id, ...errorInfo(error) });
        void stopRecord(record).catch(() => {});
        throw new ServiceError(502, 'AGENT_START_FAILED');
      }
      lookup(id, owner);
      return { agent: 'running' };
    },

    async stopSession(id, owner) {
      const record = lookup(id, owner, false);
      try {
        await stopRecord(record);
      } catch {
        throw new ServiceError(502, 'AGENT_STOP_UNCONFIRMED');
      }
      return { stopped: true };
    },

    authorizeToolCall(id, authorization) {
      const record = records.get(id);
      if (!record?.tools) throw new ServiceError(404, 'SESSION_NOT_FOUND');
      record.tools.authorize(authorization);
      lookup(id, record.owner);
      if (!record.startPromise) throw new ServiceError(409, 'AGENT_NOT_STARTED');
      return record.tools;
    },

    nextToolCall(id, owner, signal) {
      const relay = lookup(id, owner).tools;
      if (!relay) throw new ServiceError(404, 'TOOLS_UNAVAILABLE');
      return relay.next(signal);
    },

    submitToolResult(id, owner, result) {
      const relay = lookup(id, owner).tools;
      if (!relay) throw new ServiceError(404, 'TOOLS_UNAVAILABLE');
      return relay.submit(result);
    },

    async getTranscripts(id, owner) {
      const record = lookup(id, owner);
      if (typeof record.agent?.getTranscripts !== 'function') {
        throw new ServiceError(501, 'TRANSCRIPTS_UNAVAILABLE');
      }
      try {
        if (!record.transcriptPromise) {
          record.transcriptPromise = Promise.resolve()
            .then(() => record.agent.getTranscripts())
            .finally(() => {
              record.transcriptPromise = null;
            });
        }
        const transcripts = await record.transcriptPromise;
        lookup(id, owner);
        return { transcripts };
      } catch (error) {
        if (error instanceof ServiceError) throw error;
        throw new ServiceError(502, 'TRANSCRIPTS_UNAVAILABLE');
      }
    },

    async sendPhoto(id, owner, image, photoTrial) {
      const record = lookup(id, owner);
      if (
        photoTrial !== undefined &&
        !['1.0.9/before-call', '1.0.9/during-call', '1.0.10/ink-camera'].includes(photoTrial)
      )
        throw new ServiceError(400, 'INVALID_PHOTO_TRIAL');
      if (!record.captions) throw new ServiceError(404, 'PHOTOS_UNAVAILABLE');
      if (!record.started) throw new ServiceError(409, 'AGENT_NOT_STARTED');
      if (record.photoPending) throw new ServiceError(409, 'PHOTO_BUSY');
      if (
        typeof image !== 'string' ||
        !image ||
        image.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(image)
      )
        throw new ServiceError(400, 'INVALID_PHOTO');
      const buf = Buffer.from(image, 'base64');
      if (buf.length > 8 * 1024 * 1024) throw new ServiceError(413, 'BODY_TOO_LARGE');
      const type = photoMimeType(buf);
      if (!type) throw new ServiceError(400, 'INVALID_PHOTO');
      const trial = photoTrial === undefined ? null : { photoTrial, photoId: randomUUID() };
      record.photoPending = true;
      try {
        await record.captions.sendPhoto(image, type, trial);
        lookup(id, owner);
        log('photo.received', { sessionId: id, bytes: buf.length, ...trial });
        return { received: true };
      } finally {
        record.photoPending = false;
      }
    },

    async getLiveCaptions(id, owner, after, signal) {
      const record = lookup(id, owner);
      if (!record.captions) throw new ServiceError(404, 'CAPTIONS_UNAVAILABLE');
      if (!Number.isSafeInteger(after) || after < 0)
        throw new ServiceError(400, 'INVALID_CAPTION_REVISION');
      // Return silent polls before the glasses' roughly five-second request timeout.
      const timeout = Math.min(3000, record.expiresAt - now(), record.deadline - now());
      const result = await record.captions.read(after, signal, timeout);
      lookup(id, owner);
      return result;
    },

    renewSession(id, owner) {
      const record = lookup(id, owner);
      record.expiresAt = Math.min(now() + leaseMs, record.deadline);
      return { lease: lease(record) };
    },

    refreshToken(id, owner) {
      return token(lookup(id, owner));
    },

    refreshRtmToken(id, owner) {
      return rtmToken(lookup(id, owner));
    },

    async sweep() {
      const jobs = [];
      for (const [id, record] of records) {
        if (record.stopped && now() - record.closedAt >= leaseMs) records.delete(id);
        else if (!record.stopped && expired(record)) {
          jobs.push(stopRecord(record));
        }
      }
      return Promise.allSettled(jobs);
    },

    async close() {
      closing = true;
      const results = await Promise.allSettled([...records.values()].map(stopRecord));
      if (results.some((result) => result.status === 'rejected'))
        throw new ServiceError(502, 'AGENT_STOP_UNCONFIRMED');
    },
  };
}

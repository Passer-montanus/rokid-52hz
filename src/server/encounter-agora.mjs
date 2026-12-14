import { randomUUID } from 'node:crypto';
import agoraToken from 'agora-token';
import { agoraEndpoint } from '../agent/lib/agora-aiui/agora.js';
import { acquire } from '../agent/lib/agora-aiui/errors.js';
import { createWhipToken } from './voice/token.js';
import { participantUids } from './voice/sessions.js';
import { openRtmPair } from './encounter-rtm-browser.mjs';
import { firstPacket, subsequentPacket } from './encounter-wire.mjs';

function project(env, service) {
  const prefix = 'AGORA_' + service + '_';
  // A partial override is a configuration error. Never mix two projects.
  const specific =
    env[prefix + 'APP_ID'] !== undefined || env[prefix + 'APP_CERTIFICATE'] !== undefined;
  const key = specific ? prefix : 'AGORA_';
  const appId = env[key + 'APP_ID'],
    certificate = env[key + 'APP_CERTIFICATE'];
  if (![appId, certificate].every((v) => typeof v === 'string' && /^[a-f0-9]{32}$/i.test(v)))
    throw new TypeError('agora_' + service.toLowerCase() + '_unavailable');
  return { appId, certificate };
}

function createRoom() {
  // Both human participants use the same string-account convention as the
  // duplex gateway. The room and these accounts are independent of RTM IDs.
  const { uid, botUid } = participantUids();
  return { sender: uid, peer: botUid, channel: 'jy-' + randomUUID() };
}

// Intentionally requires explicit server configuration. No stage files, ambient
// environment variables or local fallback are used here.
export function createAgoraTransport({ env = {}, now = Date.now, openPair = openRtmPair } = {}) {
  const rtm = project(env, 'RTM');
  const rtc = project(env, 'RTC');
  const baseURL = env.AGORA_WHIP_BASE_URL;
  try {
    agoraEndpoint({ baseURL, channel: 'validate', uid: 'aiui-validation' });
  } catch {
    throw new TypeError('agora_whip_unavailable');
  }
  const executablePath = env.CAPTION_CHROME_PATH || undefined;
  const retiring = new Set();
  let current,
    onLoss,
    closed = false;

  function retire(id) {
    const record = current;
    if (!record || record.id !== id) return;
    current = undefined;
    record.controller.abort();
    record.room = undefined;
    record.pending.clear();
    const job = record.ready.then((pair) => pair.close()).catch(() => {});
    retiring.add(job);
    void job.finally(() => retiring.delete(job));
  }
  function start({ id, kind, action }) {
    if (current) retire(current.id);
    const ids = { sender: 's-' + randomUUID(), peer: 'p-' + randomUUID() };
    const record = {
      id,
      kind,
      needsOriginal: action === 'deliver',
      controller: new AbortController(),
      pending: new Map(),
      online: false,
    };
    current = record;
    const signal = record.controller.signal;
    const params = {
      appId: rtm.appId,
      executablePath,
      ids,
      signal,
      tokenFor(role) {
        signal.throwIfAborted();
        if (!['sender', 'peer'].includes(role)) throw new Error('invalid_role');
        const token = agoraToken.RtmTokenBuilder.buildToken(
          rtm.appId,
          rtm.certificate,
          ids[role],
          300,
        );
        if (!token) throw new Error('rtm_token_unavailable');
        return token;
      },
      disconnected() {
        if (current !== record) return;
        retire(id);
        onLoss?.();
      },
      receive(role, wire) {
        if (current !== record || typeof wire !== 'string') return;
        const pending = record.pending.get(wire);
        if (pending && pending.to === role) pending.resolve();
      },
    };
    record.ready = Promise.resolve()
      .then(() => openPair(params))
      .then((pair) => {
        if (current === record) record.online = true;
        return pair;
      });
    return record;
  }

  async function exchange({ from, frame, signal, validUntil }) {
    if (closed || !['sender', 'peer'].includes(from)) throw new Error('rtm_unavailable');
    signal.throwIfAborted();
    const initial = frame.action === 'invite' || frame.action === 'deliver';
    if (initial && from !== 'sender') throw new Error('rtm_invalid');
    if (initial) frame = firstPacket(frame);
    const record = initial ? start(frame) : current;
    if (!record || record.id !== frame.id) throw new Error('rtm_stale');
    if (!initial) frame = subsequentPacket(record, from, frame);
    const releasing = frame.action === 'send' && record.needsOriginal;
    if (releasing) {
      if (record.releasing) throw new Error('rtm_invalid');
      record.releasing = true;
    }
    const gate = AbortSignal.any([signal, record.controller.signal]);
    // Never reuse an acknowledgement, including retries of the same clientId.
    const wire = JSON.stringify({ nonce: randomUUID(), frame });
    try {
      const pair = await acquire(record.ready, gate);
      gate.throwIfAborted();
      if (
        (initial && now() >= frame.expiresAt) ||
        (validUntil !== undefined && now() >= validUntil)
      )
        throw new Error('expired');
      const receipt = Promise.withResolvers();
      record.pending.set(wire, {
        to: from === 'sender' ? 'peer' : 'sender',
        resolve: receipt.resolve,
      });
      await acquire(Promise.all([pair.publish(from, wire), receipt.promise]), gate);
      gate.throwIfAborted();
      if (frame.action === 'accept' && from === 'peer') record.accepted = true;
      if (releasing) record.needsOriginal = false;
      return record === current && record.online;
    } catch {
      // A decline can preempt an in-flight original. The encounter owns
      // retirement then, after the decline itself has reached the other bridge.
      if (initial && current === record) retire(record.id);
      throw new Error('rtm_unconfirmed');
    } finally {
      record.pending.delete(wire);
    }
  }

  function media({ id, role, expiresAt }) {
    const at = now();
    const lifetime = Math.floor((expiresAt - at) / 1000);
    if (
      !current?.online ||
      current.kind !== 'voice' ||
      !current.accepted ||
      current.id !== id ||
      !['sender', 'peer'].includes(role) ||
      !Number.isSafeInteger(expiresAt) ||
      lifetime < 1 ||
      lifetime > 90
    )
      throw new Error('media_unavailable');
    const room = (current.room ??= createRoom());
    const uid = room[role],
      channel = room.channel;
    if (role === 'sender') {
      const { token } = createWhipToken({ ...rtc, channel, uid, lifetime, now: at });
      return { mode: 'agora', connection: { baseURL, channel, uid, token } };
    }
    const token = agoraToken.RtcTokenBuilder.buildTokenWithUserAccount(
      rtc.appId,
      rtc.certificate,
      channel,
      uid,
      agoraToken.RtcRole.PUBLISHER,
      lifetime,
      lifetime,
    );
    if (!token) throw new Error('rtc_token_unavailable');
    return { mode: 'agora', appId: rtc.appId, channel, uid, token };
  }

  return {
    mode: 'agora',
    exchange,
    media,
    retire,
    connected: () => current?.online === true,
    onDisconnect(handler) {
      onLoss = handler;
      return () => {
        if (onLoss === handler) onLoss = undefined;
      };
    },
    async close() {
      closed = true;
      if (current) retire(current.id);
      await Promise.all([...retiring]);
    },
  };
}

// Sender only. The server derives the role from the existing device authorization.
import { locatePosition } from './location.js';
import { isRealSource, isVoiceModel, validMomentId } from './model.js';
import { validAreaName } from './visibility.js';

// Resolve the native module lazily. Older Ink hosts and a Mac preview can
// display every page even if they have no account provider at all.
export async function readRokidName(signal, loadOpen = () => import('open')) {
  try {
    if (signal?.aborted) return null;
    const sdk = await loadOpen();
    if (signal?.aborted || typeof sdk?.createOpenAPI !== 'function') return null;
    const api = await sdk.createOpenAPI();
    if (signal?.aborted || typeof api?.account?.getProfile !== 'function') return null;
    const name = (await api.account.getProfile())?.userName;
    if (signal?.aborted || typeof name !== 'string' || !name.trim()) return null;
    return name;
  } catch {
    return null;
  }
}

export function createLensApi(
  config,
  fetcher = typeof fetch === 'function' ? fetch : globalThis.fetch,
) {
  const base = config.url.replace(/\/$/, '');
  const real = config.role === 'sender' && config.synthetic === false;
  async function request(path, data, signal, timeout = 3500, fields = {}) {
    const clip = path === '/api/encounter/clip';
    const binary = clip || path === '/api/match' || path === '/api/track';
    const headers = { Authorization: config.authorization, ...fields };
    const options = {
      method: data === undefined ? 'GET' : 'POST',
      headers,
      signal,
      timeout,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
    };
    if (data !== undefined) {
      headers['Content-Type'] = clip
        ? 'audio/wav'
        : binary
          ? 'application/octet-stream'
          : 'application/json';
      options.body = binary ? data : JSON.stringify(data);
    }
    let response;
    try {
      response = await fetcher(base + path, options);
    } catch {
      if (signal?.aborted) throw Error('cancelled');
      const nav = typeof navigator === 'undefined' ? globalThis.navigator : navigator;
      if (nav?.connection?.transport === 'proxy' || nav?.connection?.type === 'bluetooth')
        throw Error('bluetooth');
      if (nav?.onLine === false) throw Error('network');
      throw Error(binary ? 'upload' : 'offline');
    }
    const frame = await response.json().catch(() => null);
    if (signal?.aborted) {
      // The host can finish parsing an already accepted still after Back.
      // Return only its revocation key to the obsolete search, never geometry.
      if (
        fields['X-Jingyu-Follow'] === 'still' &&
        response.ok &&
        frame?.route === 'personal' &&
        validMomentId(frame.matchId)
      )
        return { route: 'personal', matchId: frame.matchId };
      throw Error('cancelled');
    }
    if (!response.ok) {
      const status = {
        401: 'private',
        403: 'origin',
        410: 'expired',
        413: 'large',
        415: 'image',
        422: 'image',
        429: 'busy',
        503: binary ? 'model' : 'service',
        504: 'timeout',
      };
      const allowed = [
        'invalid_settings',
        'settings_unavailable',
        'onboarding_required',
        'memory_unavailable',
        'feedback_unavailable',
        'invalid_feedback',
        'encounter_busy',
        'peer_unbound',
        'rtm_unavailable',
        'rtm_unconfirmed',
        'message_limit',
        'invalid_message',
        'invalid_clip',
        'clip_unavailable',
        'invalid_draft',
        'draft_expired',
        'content_rejected',
        'unsafe_content',
        'compose_unavailable',
        'compose_timeout',
        'model_unavailable',
        'invalid_rating',
        'delivery_unavailable',
        'peer_unavailable',
        'receiving_disabled',
        'contact_not_allowed',
        'voice_not_allowed',
        'draft_unavailable',
        'text_rejected',
        'rating_rejected',
        'media_unavailable',
        'voice_unavailable',
        'already_accepted',
      ];
      throw Error(
        allowed.includes(frame?.error) ? frame.error : status[response.status] || 'service',
      );
    }
    if (!frame || typeof frame !== 'object') throw Error('service');
    return frame;
  }
  return {
    ...(real
      ? {
          real,
          accountName: readRokidName,
          syncAccount: (userName, signal) =>
            request('/api/whale/account', { userName }, signal, 2500),
          voiceModels: (signal) => request('/voice/model', undefined, signal, 2600),
          async setVoiceModel(selected, signal) {
            if (!isVoiceModel(selected)) throw Error('model_unavailable');
            return request('/voice/model', { selected }, signal, 3500);
          },
          locate: locatePosition,
          position: (body, signal) => request('/api/nearby/position', body, signal, 2700),
          nearby: (signal) => request('/api/nearby/match', {}, signal, 3200),
          async confirmNearby(matchId, signal) {
            if (!validMomentId(matchId)) throw Error('result');
            return request('/api/nearby/confirm', { matchId }, signal, 3200);
          },
          currentNearby: (signal, matchId) =>
            request('/api/nearby/current', undefined, signal, 2600,
              matchId ? { 'X-Jingyu-Match': matchId } : {}),
          // A late grant must still be read and discarded by its own id after
          // Back. Bound this request independently, as for a pending invite.
          demoNearby: () => request('/api/nearby/match', { demoPeer: 'ai' }, undefined, 3200),
          moment: (signal) => request('/api/moment', undefined, signal, 2800),
          command: (matchId, action, signal) =>
            request('/api/moment', { matchId, action }, signal, 4500),
        }
      : {}),
    profile: (signal) => request('/api/whale', undefined, signal),
    save: (patch, signal) => request('/api/whale', patch, signal, 5000),
    async ready(signal, probe = false, source) {
      const result = await request('/api/ready', undefined, signal);
      if (real) {
        if (result.stage !== '52hz' || !isRealSource(result.source)) throw Error('service');
        if (source && result.source !== source) throw Error('profile_changed');
        if (probe) return { vision: result.vision === true, voice: result.voice === true };
        if (result.ready === false) throw Error('profile_not_ready');
        if (result.ready !== true) throw Error('service');
        if (result.vision !== true) throw Error('model');
        return true;
      }
      if (result.stage !== '52hz' || result.vision !== true) throw Error('service');
      return true;
    },
    match: (bytes, signal, follow = false, place, still = false) =>
      request('/api/match', bytes, signal, 9500, {
        ...(follow === true
          ? { 'X-Jingyu-Follow': '1' }
          : real && follow === false && still === true
            ? { 'X-Jingyu-Follow': 'still' }
            : {}),
        ...(real && !still && validAreaName(place)
          ? { 'X-Jingyu-Place': encodeURIComponent(place) }
          : {}),
      }),
    track: (bytes, matchId, seq, signal) =>
      request('/api/track', bytes, signal, 1100, {
        'X-Jingyu-Match': matchId,
        'X-Jingyu-Seq': String(seq),
      }),
    stopFollow: (matchId, keep) =>
      request('/api/track/end', { matchId, keep: keep === true }, undefined, 1500),
    attachVoice: (draftId, bytes, signal) =>
      request('/api/encounter/clip', bytes, signal, 6500, { 'X-Jingyu-Draft': draftId }),
    compose: (body, signal) => request('/api/encounter/compose', body, signal, 12000),
    encounter: (command, signal) =>
      request('/api/encounter', command, signal, command ? 10000 : 2800),
    media: (id, signal) => request('/api/encounter/media', { id }, signal, 4500),
  };
}

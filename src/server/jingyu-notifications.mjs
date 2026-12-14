import { postJson } from './jingyu-json.mjs';
import { validRating } from './encounter-wire.mjs';
import { randomUUID } from 'node:crypto';

// https://open.rokid.com/aiui/cloud/notifications?lang=zh-CN&version=latest
// One explicitly provisioned recipient per service. Never take the target,
// route, message text, parameters or credentials from an HTTP caller.
export function createRokidNotifications({ token, accountId, agentId, fetcher } = {}) {
  if (
    ![token, accountId, agentId].every(
      (value) => typeof value === 'string' && /^[\x21-\x7e]{1,2048}$/.test(value),
    ) ||
    (fetcher !== undefined && typeof fetcher !== 'function')
  )
    throw new TypeError('notification_unavailable');
  const post = fetcher ?? globalThis.fetch;
  // The documented HTTP API exposes text and a route, not a custom icon.
  // Keep this helper private. Both public methods select server-owned text.
  async function send(content, signal) {
    signal.throwIfAborted();
    const result = await postJson(
      post,
      'https://rcs.rokid.com/metis/callback/message',
      token,
      {
        message_id: randomUUID(),
        account_id: accountId,
        message: {
          agent_id: agentId,
          content,
          tool: { name: 'pages/inbox/index', parameters: { type: 'object', properties: {} } },
        },
      },
      signal,
      8192,
    );
    return result?.code === 1 && result?.data?.success === true;
  }
  return Object.freeze({
    source: fetcher ? 'simulation' : 'notification_api',
    async submit(rating, signal) {
      if (!validRating(rating)) throw Error('invalid_rating');
      return send(rating === 'friendly' ? '鲸遇 · 新来信' : '△ 可能冒犯', signal);
    },
    submitVoice(signal) {
      return send('鲸遇 · 语聊邀请', signal);
    },
  });
}

// A push is a best-effort hint after RTM receipt. Its success, failure or
// timeout never changes the encounter or serves as evidence of a display.
export function notificationChannel(adapter, evidence, now) {
  let active;
  function clear() {
    const previous = active;
    active = undefined;
    previous?.abort();
    evidence.clear('notification');
  }
  function dispatch(expiresAt, submit) {
    clear();
    if (!adapter || now() >= expiresAt) return;
    const source = adapter.source === 'notification_api' ? 'notification_api' : 'simulation';
    const handle = (active = new AbortController());
    const { signal } = handle;
    const until = Math.min(expiresAt, now() + 4000);
    const timer = setTimeout(() => handle.abort(), Math.max(0, until - now()));
    timer.unref();
    evidence.record('notification', 'submitting', until, source);
    function complete(result) {
      clearTimeout(timer);
      if (active !== handle) return;
      active = undefined;
      if (now() >= expiresAt) return;
      if (signal.aborted || now() >= until) {
        evidence.unknown('notification', 'timeout', source);
        return;
      }
      evidence.record(
        'notification',
        result === true ? 'api_accepted' : 'failed',
        Math.min(expiresAt, now() + 5000),
        source,
      );
    }
    signal.addEventListener('abort', () => complete(false), { once: true });
    Promise.resolve()
      .then(() => {
        if (signal.aborted || now() >= until) return false;
        return submit(signal);
      })
      .then(complete, () => complete(false));
  }
  return {
    post(rating, expiresAt) {
      dispatch(expiresAt, (signal) => adapter.submit(rating, signal));
    },
    voice(expiresAt) {
      // Older adapters only implement letter notifications. Never pass a
      // voice invitation to their rating-based interface.
      if (typeof adapter?.submitVoice === 'function')
        dispatch(expiresAt, (signal) => adapter.submitVoice(signal));
    },
    clear,
  };
}

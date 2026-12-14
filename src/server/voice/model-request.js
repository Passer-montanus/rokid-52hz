import { eventFetch } from './event-transport.js';
import { eventChatURL, eventSpeechURL } from './guide-models.js';
import { setTimeout as delay } from 'node:timers/promises';

// Retry only a model/codec request which produced no usable response.
// No tool execution, letter delivery, credential refresh or role switching here.
export function modelRequest(fetcher, log = () => {}) {
  return async (url, options) => {
    const { signal } = options;
    const send =
      fetcher === globalThis.fetch && [eventChatURL, eventSpeechURL].includes(url)
        ? eventFetch
        : fetcher;
    const kind = url.endsWith('/audio/speech') ? 'speech' : 'chat';
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      let wait = 300 + attempt * 600;
      let response;
      try {
        response = await send(url, options);
      } catch (error) {
        signal.throwIfAborted();
        const retry = error instanceof TypeError && attempt < 2;
        log('minimax.transport', kind, retry ? 'retry_network' : 'failed_network');
        if (!retry) throw error;
      }
      if (response) {
        if (response.ok) return response;
        const status = response.status;
        log('minimax.transport', kind, status);
        if (attempt >= 2 || ![408, 429, 500, 502, 503, 504].includes(status)) return response;
        const after = response.headers.get('retry-after');
        if (after !== null) {
          const ms = /^\d+$/u.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now();
          if (ms > 4500) return response;
          if (Number.isFinite(ms)) wait = Math.max(wait, ms);
        }
        await response.body?.cancel();
      }
      await delay(wait, undefined, { signal });
    }
  };
}

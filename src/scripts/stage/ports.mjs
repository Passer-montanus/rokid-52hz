// Private Mac practice ports. The controller, service and permissions remain
// authoritative. No media session, AI call or consent is synthesized here.
import { createLensApi } from '../../agent/pages/meet/api.js';
import { syntheticShot, syntheticSource } from '../../mac/web/scenes.mjs';

export function wearerAPI(origin, session, request = fetch) {
  const api = createLensApi({ url: origin, role: 'sender', synthetic: false }, (url, init) => {
    const headers = new Headers(init.headers);
    headers.delete('authorization');
    headers.set('X-View', session);
    const deadline = AbortSignal.timeout(init.timeout || 5000);
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    const keepalive =
      ['/api/moment', '/api/track/end', '/api/encounter'].includes(new URL(url).pathname) &&
      init.method === 'POST';
    return request(url, { ...init, headers, signal, keepalive });
  });
  api.accountName = async () => null;
  api.locate = async () => {
    throw Error('permission');
  };
  api.capture = async () => syntheticShot('moving').buffer;
  api.openFollow = (signal) => syntheticSource('moving', signal);
  return api;
}

// The wearer edits lines outside the lens. Captions only go to this view, and
// dictated text still goes through the ordinary review and send flow.
export function practiceLines(read, clock = globalThis) {
  return {
    chat() {
      throw Error('voice_unavailable');
    },
    speech(purpose, events, { firstLetter = false, attachVoice = false } = {}) {
      const tasks = new Set();
      let stopped = false,
        started = false;
      function schedule(ms, fn) {
        const task = clock.setTimeout(() => {
          tasks.delete(task);
          if (!stopped) fn();
        }, ms);
        tasks.add(task);
      }
      function stop() {
        stopped = true;
        for (const task of tasks) clock.clearTimeout(task);
        tasks.clear();
      }
      return {
        stop,
        stopInput: stop,
        async start() {
          if (started || stopped) return;
          started = true;
          if (attachVoice) throw Error('voice_unavailable');
          const lines = read();
          if (purpose === 'assistant') {
            if (!lines.question?.trim() || !lines.answer?.trim()) throw Error('no_sentence');
            schedule(320, () => events.caption({ role: 'user', text: lines.question }));
            schedule(1740, () => events.caption({ role: 'assistant', text: lines.answer }));
            return;
          }
          const text = purpose === 'id' ? lines.name : lines.text;
          if (!text?.trim()) throw Error('no_sentence');
          if (firstLetter) events.inputReady();
          if (!stopped) schedule(650, () => events.final(text.trim()));
        },
      };
    },
  };
}

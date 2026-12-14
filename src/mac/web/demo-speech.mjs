// Only a fixed, local fixture may contain sound. Never send arbitrary input
// to a synthesizer. This adapter cannot open a camera, microphone or room.
export const SAMPLE = '嗨，你也在看晚霞吗？要不要一起等星星出来？';
const localClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (key) => {
    if (key != null) clearTimeout(key);
  },
};
export const sentenceChoices = ['manual', 'early', 'limit', 'empty'];
export const TRANSCRIPT_DELAY_MS = 420;

export function demoSpeech(
  url,
  manual,
  { select = () => 'manual', clock = localClock, request = (...args) => fetch(...args) } = {},
) {
  return {
    synthetic: true,
    speech(purpose, events, { firstLetter = false, attachVoice = false } = {}) {
      const controller = new AbortController();
      const { signal } = controller;
      const bounded = purpose === 'text' && firstLetter === true;
      let timer,
        closeInput,
        clip,
        choice,
        started = false,
        open = false,
        closed = false,
        finished = false;
      function finish(text) {
        if (signal.aborted || finished) return;
        finished = true;
        const bytes = clip;
        clip = undefined;
        events.final(text, bytes);
      }
      function stopInput() {
        if (!bounded || !open || closed || signal.aborted) return;
        closed = true;
        clock.clearTimeout(timer);
        closeInput?.();
        closeInput = undefined;
        // Only a final transcript of the already frozen sample may arrive
        // after the lens closes the input. Empty sessions have no transcript.
        if (!finished && choice === 'limit') {
          timer = clock.setTimeout(() => finish(SAMPLE), TRANSCRIPT_DELAY_MS);
        }
      }
      function ready() {
        if (signal.aborted || open || closed) return false;
        open = true;
        if (attachVoice) events.recording?.('recording');
        events.inputReady?.();
        return !signal.aborted && !closed;
      }
      async function start() {
        if (started || signal.aborted) return;
        started = true;
        if (purpose === 'assistant') {
          await request(url + '/voice/sessions', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ captionMode: 'relay' }),
            timeout: 4000,
            signal,
          });
          throw Error('voice_unavailable');
        }
        if (attachVoice && !bounded) throw Error('invalid_clip');
        if (bounded) choice = await select(signal);
        if (signal.aborted) return;
        if (bounded && !sentenceChoices.includes(choice)) throw Error('invalid_sample');
        events.state?.({ lifecycle: 'running', media: 'connected' });
        if (signal.aborted) return;
        if (attachVoice && choice !== 'empty') {
          try {
            const response = await request(url + '/demo-voice.wav', {
              signal,
              timeout: 10500,
              cache: 'no-store',
              redirect: 'error',
            });
            if (response.ok) clip = await response.arrayBuffer();
          } catch {}
          if (signal.aborted) {
            if (clip) new Uint8Array(clip).fill(0);
            clip = undefined;
            return;
          }
        }
        if (manual && !attachVoice && (!bounded || choice === 'manual')) {
          // Typing is preparation. Submit one complete synthetic input only
          // when its author presses Preview. Typing speed is not speech time.
          closeInput = manual((text) => {
            if (signal.aborted || closed || finished) return;
            if (!bounded || ready()) finish(text);
          });
          return;
        }
        if (bounded && !ready()) return;
        if (choice === 'limit' || choice === 'empty') return;
        // The quick path injects a completed fixture. In the timed example
        // give the user a visible input phase before the first sentence ends.
        const delay = choice === 'early' ? (attachVoice ? 5000 : 1600) : attachVoice ? 0 : 800;
        timer = clock.setTimeout(() => {
          if (!closed) finish(purpose === 'id' ? '海上晚风' : SAMPLE);
        }, delay);
      }
      function stop() {
        if (signal.aborted) return;
        controller.abort();
        closed = true;
        clock.clearTimeout(timer);
        closeInput?.();
        closeInput = undefined;
        if (clip) new Uint8Array(clip).fill(0);
        clip = undefined;
      }
      return { start, stopInput, stop };
    },
    chat() {
      throw Error('media_unavailable');
    },
  };
}

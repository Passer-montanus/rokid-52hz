import { Modality } from '@google/genai';
import { geminiClient } from './gemini-live.js';
import { acquire } from '../../agent/lib/agora-aiui/errors.js';

// Native Live function arguments supply structured text without a second
// language model. No RTC permission, mic, assistant history or tools here.
export async function liveText(env, { tool, turns, signal, connect }) {
  const client = geminiClient(env);
  const ready = Promise.withResolvers(),
    done = Promise.withResolvers();
  let room,
    closed = false;
  const controller = new AbortController();
  const gate = AbortSignal.any([signal, controller.signal, AbortSignal.timeout(11000)]);
  const fail = () => {
    if (!closed) controller.abort(Error('live_text_unavailable'));
  };
  try {
    gate.throwIfAborted();
    await acquire(
      (connect ?? client.connect)(
        {
          model: client.model,
          config: {
            responseModalities: [Modality.AUDIO],
            tools: [{ functionDeclarations: [tool] }],
          },
          callbacks: {
            onopen() {},
            onerror: fail,
            onclose: fail,
            onmessage(message) {
              if (closed || gate.aborted) return;
              if (message.setupComplete) ready.resolve();
              const calls = message.toolCall?.functionCalls;
              if (calls) {
                if (calls.length !== 1 || calls[0]?.name !== tool.name || !calls[0]?.args)
                  return fail();
                done.resolve(calls[0].args);
              } else if (message.serverContent?.turnComplete) fail();
            },
          },
        },
        gate,
      ),
      gate,
      (v) => {
        room = v;
      },
      (v) => v.close(),
    );
    await acquire(ready.promise, gate);
    gate.throwIfAborted();
    room.sendClientContent({ turns, turnComplete: true });
    const result = await acquire(done.promise, gate);
    gate.throwIfAborted();
    return result;
  } finally {
    closed = true;
    controller.abort();
    try {
      room?.close();
    } catch {}
  }
}

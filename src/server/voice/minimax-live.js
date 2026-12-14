// Local tool execution for the competition's OpenAI-compatible MiniMax API.
// Agora carries the full duplex audio. Only the selected MiniMax model performs
// reasoning. The two speech codecs never see tools, a profile, or turn history.
import { randomUUID } from 'node:crypto';
import { guideModels, eventChatURL } from './guide-models.js';
import { createRtcDialog } from './gemini-live.js';
import { modelRequest } from './model-request.js';
import { localRecognizer } from './local-asr.js';
import { postJson } from '../jingyu-json.mjs';

const bad = () => Error('minimax_unavailable');
// Decode the gateway's raw PCM or 44-byte streaming WAV header even when
// a network chunk splits the header or a 16-bit sample. Never enqueue a header.
export async function* pcmBlocks(response, signal) {
  const max = 2 * 1024 * 1024;
  const type = response.headers.get('content-type')?.split(';')[0];
  if (
    !response.ok ||
    !response.body ||
    Number(response.headers.get('content-length')) > max ||
    (type && !type.startsWith('audio/') && type !== 'application/octet-stream')
  ) {
    await response.body?.cancel();
    throw bad();
  }
  let stash = Buffer.alloc(0),
    total = 0,
    audioBytes = 0,
    started = false;
  try {
    for await (const chunk of response.body) {
      signal.throwIfAborted();
      total += chunk.byteLength;
      if (total > max) throw bad();
      stash = Buffer.concat([stash, chunk]);
      if (!started) {
        if (stash.length < 128) continue;
        if (stash.toString('ascii', 0, 4) === 'RIFF') {
          if (
            stash.toString('ascii', 8, 16) !== 'WAVEfmt ' ||
            stash.readUInt32LE(16) !== 16 ||
            stash.readUInt16LE(20) !== 1 ||
            stash.readUInt16LE(22) !== 1 ||
            stash.readUInt32LE(24) !== 24000 ||
            stash.readUInt16LE(34) !== 16 ||
            stash.toString('ascii', 36, 40) !== 'data'
          )
            throw bad();
          stash = stash.subarray(44);
        } else if (
          stash.toString('ascii', 0, 3) === 'ID3' ||
          (stash[0] === 0xff && (stash[1] & 0xe0) === 0xe0) ||
          stash.toString('ascii', 0, 4) === 'OggS' ||
          type === 'audio/mpeg'
        )
          throw bad();
        started = true;
      }
      while (stash.length >= 4800) {
        const part = stash.subarray(0, Math.min(12000, stash.length & ~1));
        stash = stash.subarray(part.length);
        audioBytes += part.length;
        try {
          yield part;
        } finally {
          part.fill(0);
        }
      }
    }
    signal.throwIfAborted();
    if (!started || stash.length % 2 || audioBytes + stash.length < 128) throw bad();
    if (stash.length) yield stash;
  } finally {
    stash.fill(0);
  }
}

export function eventAudio(env, fetcher = globalThis.fetch, hear = localRecognizer()) {
  const { llm, tts } = guideModels(env);
  if (
    env.OPENER_TTS?.trim() !== 'event' ||
    llm.url !== eventChatURL ||
    !/^minimax[-.]/iu.test(llm.params.model)
  )
    throw bad();
  return {
    llm,
    hear,
    async *speak(text, signal) {
      if (!text?.trim()) throw bad();
      const response = await fetcher(tts.url, {
        signal,
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
        headers: { Authorization: tts.headers.Authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...tts.params, input: text }),
      });
      yield* pcmBlocks(response, signal);
    },
  };
}
// Tool messages have provider-scoped ids. Keep them inside the current
// MiniMax round trip, never forward reasoning traces or arguments to RTC.
export async function miniTurn({ llm, fetcher, history, tools, execute, signal, opening = false }) {
  const messages = [...history];
  for (let round = 0; round < 5; round++) {
    const result = await postJson(
      fetcher,
      llm.url,
      llm.api_key,
      {
        // A connection greeting has no user question to analyse. All user turns keep default reasoning.
        ...(opening ? llm.params : { model: llm.params.model }),
        stream: false,
        messages,
        ...(tools.length ? { tools: tools.map((fn) => ({ type: 'function', function: fn })) } : {}),
      },
      signal,
      128 * 1024,
    );
    const choice = result.choices?.[0],
      message = choice?.message;
    if (!message) throw bad();
    const calls = message.tool_calls;
    if (!calls?.length) {
      const answer = message.content?.replace(/<think>[\s\S]*?<\/think>/giu, '').trim();
      if (!answer || /<\/?think>/iu.test(answer) || choice.finish_reason !== 'stop') throw bad();
      return answer;
    }
    if (!Array.isArray(calls) || calls.length > 8 || !tools.length) throw bad();
    const requests = calls.map((call) => {
      const fn = call.function;
      if (
        typeof call.id !== 'string' ||
        !call.id ||
        call.id.length > 160 ||
        call.type !== 'function' ||
        !tools.some((t) => t.name === fn?.name) ||
        typeof fn.arguments !== 'string' ||
        fn.arguments.length > 1024
      )
        throw bad();
      return { id: call.id, name: fn.name, args: JSON.parse(fn.arguments || '{}') };
    });
    if (new Set(requests.map((c) => c.id)).size !== requests.length) throw bad();
    const values = await execute(requests);
    signal.throwIfAborted();
    messages.push({
      role: 'assistant',
      content: message.content ?? '',
      tool_calls: calls,
      ...(typeof message.reasoning_content === 'string'
        ? { reasoning_content: message.reasoning_content }
        : {}),
    });
    for (const call of requests) {
      const value = values.find((r) => r.id === call.id && r.name === call.name);
      if (!value) throw bad();
      messages.push({
        role: 'tool',
        tool_call_id: call.id,
        content: JSON.stringify(value.response),
      });
    }
  }
  throw bad();
}

// Ring buffer keeps consonants before voice onset. Bound both PCM memory and
// the time a silent or disconnected publisher can hold an unfinished turn.
export function segmentSpeech({ onSpeech, onUtterance }) {
  let chunks = [],
    length = 0,
    loud = 0,
    quiet = 0,
    speaking = false,
    timer;
  const clear = () => {
    clearTimeout(timer);
    for (const c of chunks) c.fill(0);
    chunks = [];
    length = loud = quiet = 0;
    speaking = false;
  };
  function finish() {
    const audio = speaking && loud >= 0.16 * 32000 ? Buffer.concat(chunks) : null;
    clear();
    if (audio) onUtterance(audio);
  }
  return {
    feed(value) {
      const b = Buffer.from(value, 'base64');
      if (!b.length || b.length % 2 || b.length > 64000) return;
      let sum = 0;
      for (let i = 0; i < b.length; i += 2) sum += b.readInt16LE(i) ** 2;
      const voice = sum / (b.length / 2) > 135 ** 2;
      chunks.push(b);
      length += b.length;
      if (voice) {
        quiet = 0;
        loud += b.length;
      } else quiet += b.length;
      if (!speaking) {
        if (quiet > 3200) loud = 0;
        while (chunks.length > 1 && length - chunks[0].length >= 9600) {
          const c = chunks.shift();
          length -= c.length;
          c.fill(0);
        }
        if (loud < 2560) return;
        speaking = true;
        onSpeech();
      }
      clearTimeout(timer);
      if (quiet >= 19200 || length >= 32000 * 26) finish();
      else timer = setTimeout(finish, 760);
    },
    close: clear,
  };
}

// Splits are for the audio codec only. Keep short answers together, and never
// send the gateway a standalone closing quote, Markdown marker or emoji.
export function speechSlices(text) {
  const parts = [];
  let section = '';
  const flush = () => {
    if (/[\p{L}\p{N}]/u.test(section)) parts.push(section);
    else if (parts.length && parts.at(-1).length + section.length <= 96)
      parts[parts.length - 1] += section;
    section = '';
  };
  for (const char of text) {
    if (
      section.length >= 80 ||
      (text.length > 80 &&
        section.length >= 26 &&
        /[。！？.!?\n，、,]$/u.test(section) &&
        !/[。！？.!?\n”’」』》】）"')\s]/u.test(char))
    )
      flush();
    section += char;
  }
  flush();
  if (!parts.length) throw bad();
  return parts;
}

export function connectMiniMax({ audio, fetcher, dictation, log = () => {} }) {
  return async ({ config, callbacks }) => {
    const conversation = [];
    const tools = config.tools?.[0].functionDeclarations ?? [];
    let current,
      closed = false,
      playUntil = 0;
    const tell = (serverContent) => callbacks.onmessage({ serverContent });
    function interrupt() {
      const job = current;
      if (!job) return;
      current = undefined;
      job.control.abort();
      job.pending?.reject(bad());
      playUntil = 0;
      if (!closed) tell({ interrupted: true });
    }
    async function turn(pcm, opening) {
      if (closed) {
        pcm?.fill(0);
        return;
      }
      interrupt();
      const job = (current = { control: new AbortController() });
      const signal = AbortSignal.any([job.control.signal, AbortSignal.timeout(90000)]);
      const allowed = () => !closed && job === current && !signal.aborted;
      async function execute(calls) {
        if (!allowed()) throw bad();
        const pending = (job.pending = Promise.withResolvers());
        const prefix = randomUUID() + ':';
        const stop = () => pending.reject(bad());
        signal.addEventListener('abort', stop, { once: true });
        try {
          callbacks.onmessage({
            toolCall: { functionCalls: calls.map((c) => ({ ...c, id: prefix + c.id })) },
          });
          const result = await pending.promise;
          return result.map((r) => ({ ...r, id: r.id.slice(prefix.length) }));
        } finally {
          job.pending = null;
          signal.removeEventListener('abort', stop);
        }
      }
      let stage = 'speech_recognition',
        playing = false;
      try {
        const text = opening ?? (await audio.hear(pcm, signal));
        pcm?.fill(0);
        if (!allowed() || !text) return;
        if (!opening)
          tell({ inputTranscription: { text, finished: true }, turnComplete: dictation });
        if (dictation) return;
        if (!allowed()) return;
        const input = { role: 'user', content: text };
        log('minimax.stage', 'understood');
        stage = 'reasoning';
        const answer = await miniTurn({
          llm: audio.llm,
          fetcher,
          history: [
            { role: 'system', content: config.systemInstruction },
            ...conversation.slice(-16),
            input,
          ],
          tools,
          execute,
          signal,
          opening: !!opening,
        });
        if (!allowed()) return;
        conversation.push(input, { role: 'assistant', content: answer });
        if (conversation.length > 16) conversation.splice(0, 2);
        log('minimax.stage', 'composed');
        stage = 'speech_output';
        const sections = speechSlices(answer);
        for (const section of sections) {
          if (!allowed()) return;
          let announced = false;
          for await (const segment of audio.speak(section, signal)) {
            // Backpressure applies to the gateway stream as well as RTC.
            while (allowed() && playUntil - performance.now() > 7000)
              await new Promise((r) => setTimeout(r, 100));
            if (!allowed()) return;
            // The text API gives one final answer. Publish it once when
            // real audio starts. Audio delivery and turn completion remain
            // separate events so neither captions nor local receipts count as sound.
            if (!playing) {
              playing = true;
              log('minimax.stage', 'first_audio');
              tell({ outputTranscription: { text: answer, finished: true } });
            }
            announced = true;
            tell({
              modelTurn: {
                parts: [
                  {
                    inlineData: {
                      data: segment.toString('base64'),
                      mimeType: 'audio/pcm;rate=24000',
                    },
                  },
                ],
              },
            });
            playUntil = Math.max(performance.now(), playUntil) + segment.length / 48;
          }
          if (!announced) throw bad();
        }
        if (allowed()) {
          log('minimax.stage', 'audio_queued');
          tell({ turnComplete: true });
        }
      } catch {
        if (!closed && current === job && !job.control.signal.aborted) {
          log('minimax.turn_failed', stage);
          // Never replay delivered sound or repeat a model/tool call. A
          // truncated stream ends this utterance only. The peer can still
          // interrupt and continue talking on the same RTC connection.
          if (stage === 'speech_output' && playing) interrupt();
          else callbacks.onerror();
        }
      } finally {
        pcm?.fill(0);
      }
    }
    const speech = segmentSpeech({ onSpeech: interrupt, onUtterance: (data) => void turn(data) });
    queueMicrotask(() => {
      if (!closed) callbacks.onmessage({ setupComplete: {} });
    });
    return {
      sendRealtimeInput({ audio }) {
        if (!closed) speech.feed(audio.data);
      },
      sendClientContent({ turns }) {
        const text = turns[0].parts[0]?.text;
        if (text && !current) void turn(null, text);
      },
      sendToolResponse({ functionResponses }) {
        current?.pending?.resolve(functionResponses);
      },
      close() {
        closed = true;
        speech.close();
        interrupt();
        conversation.length = 0;
      },
    };
  };
}

export function createMiniMaxLive(options) {
  const { env, dictation, log } = options;
  const fetcher = modelRequest(options.fetcher ?? globalThis.fetch, log);
  const audio = eventAudio(env, fetcher, options.hear);
  return createRtcDialog({
    ...options,
    vision: false,
    model: audio.llm.params.model,
    connectModel: connectMiniMax({ audio, fetcher, dictation, log }),
  });
}

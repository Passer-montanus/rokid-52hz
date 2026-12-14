import { WebSocket } from 'ws';
import { liveAgent, liveHost } from './event-transport.js';
import { GoogleGenAI, Live, Modality } from '@google/genai';
import { acquire } from '../../agent/lib/agora-aiui/errors.js';
import { transcriptSnapshot } from '../../agent/lib/agora-aiui/transcripts.js';
import { assistantTools, stageAssistantTools, visibleTextTool } from './live-api.js';
import { encounterPrompt } from './encounter-live.js';
import { connectLiveRoom } from './live-rtc.js';

// Google sends two independent streams of deltas. Keep the user and model
// distinct even when the final user transcript lands after the first reply.
export function createLiveHistory(onUpdate) {
  let turn = 1;
  const entries = [];
  const pending = new Map();
  function update(role, delta, end, interrupted) {
    let line = pending.get(role);
    if (typeof delta?.text === 'string' && delta.text) {
      if (!line) {
        line = { id: role + ':' + turn, role, text: '', status: 'in-progress' };
        entries.push(line);
        if (entries.length > 20) entries.shift();
        pending.set(role, line);
      }
      if (line.status === 'in-progress') line.text = (line.text + delta.text).slice(0, 2000);
    }
    if (!line || line.status !== 'in-progress') return;
    if (interrupted) {
      line.status = 'interrupted';
      line.interrupted = true;
    } else if (end || delta?.finished === true) line.status = 'final';
  }
  return {
    receive(content) {
      const end = content.turnComplete === true || content.interrupted === true;
      if (!content.inputTranscription && !content.outputTranscription && !end) return;
      update('user', content.inputTranscription, end, content.interrupted);
      update('assistant', content.outputTranscription, end, content.interrupted);
      if (end) {
        turn++;
        pending.clear();
      }
      onUpdate(transcriptSnapshot(entries));
    },
    snapshot: () => transcriptSnapshot(entries),
    clear() {
      entries.length = 0;
      pending.clear();
    },
  };
}

const unavailable = () => new Error('live_unavailable');

// The standard Gemini Live service runs on the Mac. The only RTC account this
// adapter consumes is the sender allocated for this particular reservation.
// Keys, positions, feature history and grants never enter the Web SDK page.
export function geminiClient(env) {
  const apiKey = env?.GEMINI_API_KEY?.trim();
  const model = env?.GEMINI_LIVE_MODEL?.trim() || 'gemini-3.8-live';
  if (!apiKey || !/^gemini-[a-z0-9.-]*live[a-z0-9.-]*$/i.test(model)) throw unavailable();
  const client = new GoogleGenAI({ apiKey, apiVersion: 'v1beta' });
  // Keep the pinned SDK's setup, frame parsing and tool serialization. Pass
  // a bounded Node socket factory to Live without modifying global agents.
  const transport = new Live(client.live.apiClient, client.live.auth, {
    create(url, headers, callbacks) {
      const target = new URL(url);
      if (target.origin !== 'wss://' + liveHost || target.username || target.password)
        throw unavailable();
      let socket;
      return {
        connect() {
          socket = new WebSocket(url, {
            headers,
            agent: liveAgent,
            handshakeTimeout: 6500,
            followRedirects: false,
          });
          socket.onopen = callbacks.onopen;
          socket.onmessage = callbacks.onmessage;
          socket.onerror = callbacks.onerror;
          socket.onclose = callbacks.onclose;
        },
        send(value) {
          socket.send(value);
        },
        close() {
          socket.close();
        },
      };
    },
  });
  async function connectSession(options, signal) {
    // One reconnect before setup is safe. A connected session is never
    // replayed, including when the provider closes during a function call.
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      const original = options.callbacks;
      let ready = false,
        retired = false;
      try {
        const session = await transport.connect({
          ...options,
          callbacks: {
            onopen() {
              if (!retired) original.onopen?.();
            },
            onmessage(message) {
              if (retired || signal?.aborted) return;
              if (message.setupComplete) ready = true;
              original.onmessage(message);
            },
            onerror(event) {
              if (!retired && ready) original.onerror?.(event);
            },
            onclose(event) {
              if (!retired && ready) original.onclose?.(event);
            },
          },
        });
        if (signal?.aborted) {
          session.close();
          throw unavailable();
        }
        return session;
      } catch (error) {
        retired = true;
        if (
          ready ||
          attempt !== 0 ||
          signal?.aborted ||
          /401|403|429|invalid api key|permission denied/iu.test(error?.message)
        )
          throw unavailable();
      }
    }
  }
  return { model, connect: connectSession };
}

export function createGeminiLive(options) {
  const { model, connect } = geminiClient(options.env);
  return createRtcDialog({
    ...options,
    model,
    connectModel: options.connectModel ?? connect,
    vision: true,
  });
}

// Both providers publish the same mono RTC audio stream. A model selection
// belongs to one reservation. No mutable provider is read inside its callbacks.
export function createRtcDialog({
  appId,
  certificate,
  env,
  moment,
  companion,
  model,
  connectModel,
  vision = false,
  dictation = false,
  log = () => {},
  connectRoom = connectLiveRoom,
  startupMs = 18000,
}) {
  const rooms = new Map();
  let closed = false;
  function subscribe({ channel, userId, agentUserId }, callbacks) {
    if (closed || rooms.has(channel)) throw unavailable();
    const abort = new AbortController();
    const { signal } = abort;
    const history = createLiveHistory(callbacks.onUpdate);
    const tools = !companion && !dictation && typeof callbacks.api === 'function';
    const pending = new Map();
    let sequence = 0;
    function cancelCalls(ids = [...pending.keys()]) {
      for (const id of ids) {
        pending.get(id)?.abort();
        pending.delete(id);
      }
    }
    async function processTools(calls) {
      if (!tools || !Array.isArray(calls) || !calls.length || calls.length > 8) throw unavailable();
      // Register the entire batch before awaiting the first call so that
      // interruption also cancels work not yet reached in a serial batch.
      const batch = [];
      for (const { id, name, args } of calls) {
        if (!allowed()) return;
        const key = id ?? 'local-' + ++sequence;
        if (pending.has(key)) continue;
        if (pending.size >= 16) throw unavailable();
        const owner = new AbortController();
        pending.set(key, owner);
        batch.push({ key, owner, id, name, args });
      }
      for (const item of batch) {
        const { key, owner, name, args } = item;
        if (!allowed()) return;
        if (!owner.signal.aborted)
          item.response = await callbacks.api({ id: key, name, args, signal: owner.signal });
      }
      const functionResponses = [];
      for (const { key, owner, id, name, response } of batch)
        if (pending.get(key) === owner) {
          pending.delete(key);
          functionResponses.push({ ...(id != null ? { id } : {}), name, response });
        }
      if (allowed() && functionResponses.length) session.sendToolResponse({ functionResponses });
    }
    let room,
      session,
      closing,
      active,
      onFailure,
      starting = false,
      ready = false;
    let introduction,
      joined = false;
    let playback = Promise.resolve(),
      queue = 0,
      epoch = 0;
    let input = [],
      bytes = 0,
      lastFrame = -Infinity;
    function allowed() {
      return !signal.aborted && active?.();
    }
    function close() {
      if (closing) return closing;
      rooms.delete(channel);
      closing = Promise.resolve().then(async () => {
        clearTimeout(introduction);
        cancelCalls();
        history.clear();
        input = [];
        try {
          session?.close();
        } catch {}
        await room?.close();
        room = session = undefined;
      });
      abort.abort();
      return closing;
    }
    function fail() {
      if (signal.aborted) return;
      callbacks.onState('failed');
      log('live.failed');
      void close().catch(() => {});
      onFailure?.();
    }
    // Wait for the expected wearer to actually enter RTC. A quiet microphone
    // may transmit no samples. Cancel the greeting if the wearer speaks first.
    function participantJoined() {
      joined = true;
      if (companion && ready && allowed() && introduction === undefined) {
        introduction = setTimeout(() => {
          if (!allowed() || !ready || history.snapshot().length || companion.hasSpeech()) return;
          try {
            session.sendClientContent({
              turns: [{ role: 'user', parts: [{ text: companion.welcome }] }],
              turnComplete: true,
            });
          } catch {
            fail();
          }
        }, 750);
      }
    }
    function deliver(value) {
      if (!allowed()) return;
      if (!ready) {
        if (bytes + value.length <= 88000) {
          input.push(value);
          bytes += value.length;
        }
        return;
      }
      if (companion) participantJoined();
      try {
        session.sendRealtimeInput({ audio: { data: value, mimeType: 'audio/pcm;rate=16000' } });
      } catch {
        fail();
      }
    }
    function play(data) {
      if (data === null) epoch++;
      if (++queue > 150) return fail();
      const current = epoch;
      playback = playback
        .then(async () => {
          if (allowed() && current === epoch) await room.play(data);
        })
        .catch(fail)
        .finally(() => {
          queue--;
        });
    }
    async function start(options) {
      if (starting || signal.aborted || options.uid !== userId || options.botUid !== agentUserId)
        throw unavailable();
      starting = true;
      ({ active, onFailure } = options);
      if (!allowed()) throw unavailable();
      const timer = setTimeout(fail, startupMs);
      try {
        const setup = Promise.withResolvers();
        const connection = connectModel(
          {
            model,
            config: {
              responseModalities: [Modality.AUDIO],
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              ...(tools
                ? {
                    tools: [
                      {
                        functionDeclarations:
                          env.JINGYU_STAGE_WEARABLE === '1'
                            ? callbacks.canReadText
                              ? [...stageAssistantTools, visibleTextTool]
                              : stageAssistantTools
                            : assistantTools,
                      },
                    ],
                  }
                : {}),
              systemInstruction: dictation
                ? '听写'
                : (companion?.instruction ??
                  encounterPrompt(moment.context(options.grant), {
                    live: vision,
                    visibleText: callbacks.canReadText,
                    tools,
                    publicReplay: env.JINGYU_PUBLIC_REPLAY === '1',
                    stageWearable: env.JINGYU_STAGE_WEARABLE === '1',
                    demoPeer: env.JINGYU_DEMO_PEER === 'ai',
                  })),
            },
            callbacks: {
              onopen() {},
              onerror: fail,
              onclose: fail,
              onmessage(message) {
                if (!allowed()) return;
                if (message.setupComplete) setup.resolve();
                if (message.toolCallCancellation) cancelCalls(message.toolCallCancellation.ids);
                if (message.toolCall) void processTools(message.toolCall.functionCalls).catch(fail);
                const s = message.serverContent;
                if (!s) return;
                try {
                  history.receive(s);
                  if (s.interrupted) cancelCalls();
                  if (s.turnComplete || s.interrupted)
                    callbacks.onTurnEnd?.(s.interrupted === true);
                  if (dictation) return;
                  if (s.interrupted) return play(null);
                  for (const part of s.modelTurn?.parts ?? []) {
                    const { data, mimeType } = part.inlineData ?? {};
                    if (typeof data !== 'string' || !data) continue;
                    if (
                      !/^audio\/pcm;\s*rate=24000$/i.test(mimeType) ||
                      data.length > 1048576 ||
                      !room
                    )
                      return fail();
                    play(data);
                  }
                } catch {
                  fail();
                }
              },
            },
          },
          signal,
        );
        await Promise.all([
          acquire(
            connection,
            signal,
            (v) => {
              session = v;
            },
            (v) => v.close(),
          ),
          acquire(setup.promise, signal),
          acquire(
            connectRoom({
              appId,
              certificate,
              channel,
              uid: userId,
              botUid: agentUserId,
              maxDurationSeconds: options.maxDurationSeconds,
              executablePath: env.CAPTION_CHROME_PATH || undefined,
              signal,
              onInput: deliver,
              onJoined: companion ? participantJoined : undefined,
              onFailure: fail,
            }),
            signal,
            (v) => {
              room = v;
            },
            (v) => v.close(),
          ),
        ]);
        if (!allowed()) throw unavailable();
        ready = true;
        if (joined) participantJoined();
        for (const value of input) deliver(value);
        input = [];
        if (!allowed()) throw unavailable();
        callbacks.onState('connected');
        log('live.connected');
      } catch {
        log('live.setup_failed', session ? 'room' : 'connection');
        await close();
        throw unavailable();
      } finally {
        clearTimeout(timer);
      }
    }
    async function showSnapshot({ bytes, mimeType }) {
      if (
        !vision ||
        dictation ||
        companion ||
        !ready ||
        !allowed() ||
        performance.now() - lastFrame < 1000 ||
        !Buffer.isBuffer(bytes) ||
        !bytes.length ||
        bytes.length > 8 * 1024 * 1024 ||
        !['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)
      )
        throw unavailable();
      lastFrame = performance.now();
      const data = await room.jpeg(bytes.toString('base64'), mimeType);
      if (!allowed() || !data || data.length > 1400000) throw unavailable();
      // A snapshot is a single ordered turn. Separate realtime video and text
      // can race with one another or be assigned to different speech turns.
      session.sendClientContent({
        turns: [
          {
            role: 'user',
            parts: [
              { inlineData: { data, mimeType: 'image/jpeg' } },
              {
                text: '这是我刚刚请求查看的当轮快照。',
              },
            ],
          },
        ],
        turnComplete: true,
      });
    }
    rooms.set(channel, { start, stop: close, getTranscripts: history.snapshot });
    return {
      ready: Promise.resolve(),
      close,
      ...(vision && !dictation && !companion ? { showSnapshot } : {}),
    };
  }
  return {
    subscribe,
    createAgent(options) {
      const resource = rooms.get(options.channel);
      if (!resource) throw unavailable();
      return { ...resource, start: () => resource.start(options) };
    },
    async close() {
      closed = true;
      await Promise.all([...rooms.values()].map((r) => r.stop()));
    },
  };
}

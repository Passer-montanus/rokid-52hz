import { createAgoraVoiceSession, createHttpVoiceBackend } from '../../lib/agora-aiui/voice.js';
import { createPlayback, createReader } from './output.js';

import { validClip, CLIP_MAX_BYTES } from './model.js';

const isReceipt = (m) => typeof m?.id === 'string' && m.id.startsWith('receipt:');

// A caption is not sound. Observe only the incoming analyser on a connected,
// audible path. Send a milestone, never the level, transcript or stream.
export function remoteMeter({ voice, report, status, clock }) {
  let closed = false,
    lastAudio = -Infinity,
    alarm,
    lastStatus,
    answerId;
  function mark(value) {
    if (!closed && value !== lastStatus) {
      lastStatus = value;
      status(value);
    }
  }
  function cancel() {
    if (alarm != null) clock.clearTimeout(alarm);
    alarm = null;
  }
  function expect(delay) {
    cancel();
    alarm = clock.setTimeout(() => {
      alarm = null;
      mark('silent');
    }, delay);
  }
  function sample(state) {
    if (
      closed ||
      state.media !== 'connected' ||
      state.audio !== 'running' ||
      state.speakerMuted ||
      state.volume === 0
    )
      return;
    try {
      const level = voice.getAudioLevels().remote;
      if (!Number.isFinite(level) || level <= -48) return;
      if (lastAudio === -Infinity) report('incoming');
      lastAudio = clock.now();
      cancel();
      mark('incoming');
    } catch {
      // Missing analysis is never counted as positive evidence.
    }
  }
  return {
    sample,
    started() {
      if (lastAudio === -Infinity && !closed) expect(9000);
    },
    answer(message) {
      if (
        closed ||
        !message?.id ||
        isReceipt(message) ||
        message.id === answerId ||
        message.role !== 'assistant' ||
        message.interrupted ||
        message.status !== 'final'
      )
        return;
      answerId = message.id;
      report('answer');
      if (clock.now() - lastAudio > 3500) expect(3500);
    },
    close() {
      closed = true;
      cancel();
    },
  };
}

// Record only an explicitly requested letter attachment. This borrows one
// existing dictation stream, never requests another track and never plays it.
function letterRecorder(runtime, events) {
  const Recorder =
    runtime.MediaRecorder ?? (typeof MediaRecorder === 'function' ? MediaRecorder : null);
  let recorder,
    wait,
    settle,
    closed = false,
    sealing = false;
  let parts = [],
    total = 0;
  function finishWith(bytes, status) {
    if (closed) {
      if (bytes?.byteLength) new Uint8Array(bytes).fill(0);
      return;
    }
    closed = true;
    if (wait != null) clearTimeout(wait);
    if (recorder) {
      recorder.ondataavailable = recorder.onerror = recorder.onstop = null;
      try {
        if (recorder.state !== 'inactive') recorder.stop();
      } catch {}
    }
    parts = [];
    recorder = null;
    if (status) events.recording?.(status);
    settle?.(bytes);
  }
  const unavailable = () => finishWith(null, 'unavailable');
  function start(stream) {
    if (closed || recorder) return;
    try {
      if (
        !Recorder ||
        Recorder.isTypeSupported?.('audio/wav') === false ||
        stream?.getAudioTracks?.().length !== 1 ||
        stream.getVideoTracks?.().length
      )
        return unavailable();
      recorder = new Recorder(stream, { mimeType: 'audio/wav' });
      recorder.ondataavailable = ({ data }) => {
        if (closed || !data?.size) return;
        total += data.size;
        if (total > CLIP_MAX_BYTES) {
          unavailable();
          return;
        }
        parts.push(data);
      };
      recorder.onerror = unavailable;
      recorder.onstop = async () => {
        if (closed) return;
        if (!sealing || !parts.length) {
          unavailable();
          return;
        }
        try {
          const file = parts.length === 1 ? parts[0] : new Blob(parts, { type: 'audio/wav' });
          const bytes = await file.arrayBuffer();
          if (!validClip(bytes)) {
            if (bytes?.byteLength) new Uint8Array(bytes).fill(0);
            unavailable();
            return;
          }
          finishWith(bytes, 'ready');
        } catch {
          unavailable();
        }
      };
      recorder.start();
      if (closed) return;
      events.recording?.('recording');
      // The first-letter clock owns the single cutoff for both tracks.
    } catch {
      unavailable();
    }
  }
  function finish() {
    if (closed || !recorder || sealing) return Promise.resolve(null);
    sealing = true;
    return new Promise((resolve) => {
      settle = resolve;
      wait = setTimeout(unavailable, 1300);
      try {
        recorder.stop();
      } catch {
        unavailable();
      }
    });
  }
  return { start, finish, discard: () => finishWith(null) };
}

// The three managed sessions share the proven WHIP + caption relay. Only the
// assistant may play a reply. A peer call never creates an AI reservation.
export function createVoicePorts(
  config,
  {
    session = createAgoraVoiceSession,
    backend = createHttpVoiceBackend,
    runtime = globalThis,
  } = {},
) {
  function chat(connection, events) {
    const voice = session({ connection, microphoneMode: 'full-duplex', timeout: 15000 });
    let stopped = false;
    const changed = () => {
      if (!stopped) events.state(voice.getState());
    };
    voice.addEventListener('statechange', changed);
    return {
      start: () => voice.start(),
      resume: () => voice.resumeAudio(),
      stop() {
        if (stopped) return;
        stopped = true;
        voice.removeEventListener('statechange', changed);
        // Silence both directions synchronously, before async room teardown.
        try {
          voice.setMicrophoneMuted?.(true);
        } catch {}
        try {
          voice.setSpeakerMuted?.(true);
        } catch {}
        return voice.stop();
      },
    };
  }

  function speech(
    purpose,
    events,
    { firstLetter = false, attachVoice = false, moment = 'none' } = {},
  ) {
    const assistant = purpose === 'assistant';
    const cloud = assistant && config.synthetic === false;
    if (!assistant && !['id', 'text'].includes(purpose)) throw Error('purpose');
    const bounded = firstLetter === true && purpose === 'text';
    const attachment = bounded && attachVoice === true ? letterRecorder(runtime, events) : null;
    let inputOpen = false,
      inputStopped = false,
      sealed,
      clip;
    function stopInput() {
      if (!bounded || !inputOpen || inputStopped) return;
      inputStopped = true;
      // Tell the recorder to seal the borrowed track before releasing it.
      // Keep no playable bytes after cancellation, even during a late encode.
      if (attachment)
        sealed = attachment.finish().then((bytes) => {
          if (closed) {
            if (bytes?.byteLength) new Uint8Array(bytes).fill(0);
          } else clip = bytes;
        });
      voice.finishMicrophoneInput();
    }
    function ready(stream) {
      if (closed || inputOpen || inputStopped) return;
      inputOpen = true;
      attachment?.start(stream);
      if (closed || inputStopped) return;
      voice.setMicrophoneMuted(false);
      events.inputReady?.();
    }
    const baseURL = config.url.replace(/\/$/, '') + (assistant ? '' : '/dictate/' + purpose);
    const api = backend({ baseURL, allowPrivateHttp: true, authorization: config.authorization });
    const abort = new AbortController(),
      sent = new Set();
    let room,
      closed = false,
      timer,
      retry,
      receivedAudio = false,
      latest = '',
      latestQuestion = '',
      receiptId,
      reading = false;
    const voice = session({
      ...(bounded ? { onLocalStream: ready } : {}),
      backend: {
        ...api,
        async createSession(opts) {
          const reservation = await api.createSession({
            ...opts,
            captionMode: 'relay',
            ...(cloud ? { moment } : {}),
          });
          if (!closed && reservation.captionMode === 'relay') room = reservation.id;
          return reservation;
        },
      },
      microphoneMode: 'full-duplex',
      timeout: assistant ? 30000 : 15000,
    });
    function report(code) {
      if (closed || !assistant || sent.has(code)) return;
      const send = runtime === globalThis && typeof fetch === 'function' ? fetch : runtime.fetch;
      if (typeof send !== 'function') return;
      sent.add(code);
      try {
        Promise.resolve(
          send.call(runtime, config.url.replace(/\/$/, '') + '/api/audio/' + code, {
            method: 'POST',
            timeout: 2000,
            redirect: 'error',
            credentials: 'omit',
            cache: 'no-store',
            signal: abort.signal,
            headers: { Authorization: config.authorization },
          }),
        ).catch(() => {});
      } catch {}
    }
    const meter = cloud
      ? remoteMeter({
          voice,
          report,
          status: (value) => events.audioStatus?.(value),
          clock: {
            now: () => Date.now(),
            setTimeout: (fn, ms) => setTimeout(fn, ms),
            clearTimeout: (id) => clearTimeout(id),
          },
        })
      : null;
    function update() {
      if (closed) return;
      const state = voice.getState();
      events.state({ ...state, reading });
      if (meter) return meter.sample(state);
      if (!closed && assistant && state.lifecycle === 'running' && !receivedAudio) {
        try {
          if (voice.getAudioLevels().remote > -48) {
            receivedAudio = true;
            report('incoming');
          }
        } catch {}
      }
    }
    // System 'speak' and wx.playTTS have no cancel handle. Use the independent
    // player or the original RTC track so Back/hide can always silence output.
    // On a real sender, captions are display-only. Do not even construct
    // the legacy player: its constructor mutes the incoming WHIP track.
    const engine = assistant && !cloud ? runtime.speechSynthesis : null;
    const output =
      assistant && !cloud
        ? createPlayback({
            engine: engine?.synthesize
              ? { synthesize: (...args) => engine.synthesize(...args) }
              : null,
            Utterance: runtime.SpeechSynthesisUtterance,
            Player: runtime.SpeechAudioPlayer,
            voice,
            report,
            state: (playing) => {
              reading = playing;
              update();
            },
          })
        : null;
    if (!assistant) voice.setSpeakerMuted(true);
    if (cloud) voice.setSpeakerMuted(false);
    // Disable the actual audio track before WHIP receives its transceiver.
    if (bounded) voice.setMicrophoneMuted(true);
    const reader = output
      ? createReader((text) => {
          report('answer');
          void output.play(text);
        })
      : null;
    voice.addEventListener('statechange', update);

    async function captions(after = 0, failures = 0) {
      if (closed || !room) return;
      let delay = 60;
      try {
        const frame = await api.getCaptions({ sessionId: room, after, signal: abort.signal });
        if (closed) return;
        if (!assistant) {
          // A relay may batch the user's final and a later assistant turn.
          const list = bounded ? frame.messages : frame.messages.slice().reverse();
          const final = list.find(
            (m) =>
              m.role === 'user' &&
              m.status === 'final' &&
              !m.interrupted &&
              typeof m.text === 'string' &&
              m.text.trim(),
          );
          if (final) {
            stopInput();
            if (sealed) await sealed;
            if (closed) return;
            const take = clip;
            clip = null;
            events.final(final.text, take);
            return;
          }
        } else {
          let message = frame.messages[frame.messages.length - 1];
          reader?.accept(message);
          if (cloud) {
            let answer, receipt, question;
            message = null;
            for (const item of frame.messages) {
              if (item.interrupted || item.status === 'interrupted') continue;
              if (isReceipt(item)) {
                if (item.status === 'final') receipt = item;
                continue;
              }
              if (!item.text || !['assistant', 'user'].includes(item.role)) continue;
              message = item;
              if (item.role === 'user') question = item;
              if (item.status !== 'final') continue;
              if (item.role === 'user') report('heard');
              if (item.role === 'assistant') answer = item;
            }
            meter.answer(answer);
            // Relay polls can batch the final question and a partial or
            // complete answer. Preserve that question across answer revisions.
            if (question && question.id + question.text !== latestQuestion) {
              latestQuestion = question.id + question.text;
              events.caption({ text: question.text, role: 'user' });
              latest = '';
            }
            if (message === question) message = null;
            // The relay may retain the last local receipt *before* the new
            // transcript when the wearer and model speak between two polls.
            if (receipt?.text && receipt.id !== receiptId) {
              receiptId = receipt.id;
              events.caption({ text: receipt.text, role: 'receipt' });
            }
          } else if (message?.role === 'user' && message.status === 'final') report('heard');
          if (
            message?.text &&
            message.id + message.text !== latest &&
            (!cloud ||
              (!isReceipt(message) && !message.interrupted && message.status !== 'interrupted'))
          ) {
            latest = message.id + message.text;
            events.caption({ text: message.text, role: message.role });
          }
        }
        after = frame.revision;
        if (frame.status !== 'connected') delay = 450;
        failures = ['failed', 'disconnected'].includes(frame.status) ? failures + 1 : 0;
      } catch {
        failures++;
        delay = 600;
      }
      if (closed) return;
      if (failures >= 3) {
        events.fail(Error('offline'));
        return;
      }
      retry = setTimeout(() => {
        void captions(after, failures);
      }, delay);
    }
    async function start() {
      if (closed) return;
      if (cloud && timer == null) timer = setInterval(update, 200);
      try {
        await voice.start();
      } catch (error) {
        // A denied microphone can reject before any statechange is sent.
        // Release the analyser interval even without a controller callback.
        if (cloud) {
          try {
            await stop();
          } catch {}
        }
        throw error;
      }
      if (closed) return;
      if (!room && !assistant) throw Error('voice_unavailable');
      if (assistant) {
        if (!room) voice.setSpeakerMuted(false);
        if (cloud && !room) events.noCaptions?.();
        meter?.started();
        report(room && output?.enabled ? 'native' : 'rtc');
      }
      update();
      if (closed) return;
      if (assistant && !cloud) timer = setInterval(update, 300);
      void captions();
    }
    function stop() {
      if (closed) return;
      closed = true;
      room = null;
      latest = '';
      latestQuestion = '';
      attachment?.discard();
      if (clip?.byteLength) new Uint8Array(clip).fill(0);
      clip = null;
      reader?.close();
      output?.close();
      meter?.close();
      voice.removeEventListener('statechange', update);
      if (cloud) {
        try {
          voice.setSpeakerMuted(true);
        } catch {}
        try {
          voice.setMicrophoneMuted(true);
        } catch {}
      }
      abort.abort();
      if (retry != null) clearTimeout(retry);
      if (timer != null) clearInterval(timer);
      return voice.stop();
    }
    return { start, stop, stopInput, resume: () => voice.resumeAudio() };
  }
  return { speech, chat };
}

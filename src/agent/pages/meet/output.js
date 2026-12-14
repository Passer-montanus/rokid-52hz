// RTM sends cumulative snapshots. Only the newest completed assistant turn
// belongs on the speaker. No transcription from the wearer is ever spoken.
export function createReader(speak, delay = 900) {
  const read = new Set();
  let last = '',
    pending,
    closed = false;
  function accept(message) {
    if (closed || !message?.id) return;
    const { id, role, status } = message;
    const text = (message.text || '').trim();
    const key = JSON.stringify([id, role, text, status, message.interrupted]);
    if (key === last) return;
    last = key;
    if (pending != null) {
      clearTimeout(pending);
      pending = null;
    }
    if (
      role !== 'assistant' ||
      !text ||
      read.has(id) ||
      message.interrupted ||
      status === 'interrupted'
    )
      return;
    const finish = () => {
      if (closed || last !== key || read.has(id)) return;
      read.add(id);
      speak(
        text
          .slice(0, 100)
          .replace(/\s*\bTa\b\s*/gi, '她')
          .replace(/\s+/g, ' '),
      );
    };
    if (status === 'final') finish();
    else if (/[。！？!?…]$/.test(text)) pending = setTimeout(finish, delay);
  }
  return {
    accept,
    close() {
      closed = true;
      if (pending != null) {
        clearTimeout(pending);
        pending = null;
      }
      read.clear();
    },
  };
}

// A separate AIUI player lets the scene stop speech on hide/exit. WHIP
// still transports microphone audio to ConvoAI and receives the agent track.
export function createPlayback({ engine, Utterance, Player, direct, voice, report, state }) {
  let active,
    closed = false;
  const native = !!(engine?.synthesize && Utterance && Player);
  const enabled = native || !!direct || !!(engine?.speak && Utterance);
  voice.setSpeakerMuted(enabled);
  const live = (job) => !closed && active === job;
  function clear(job) {
    if (job.timer != null) {
      clearTimeout(job.timer);
      job.timer = null;
    }
    if (job.poll != null) {
      clearInterval(job.poll);
      job.poll = null;
    }
    try {
      job.player?.stop();
    } catch {}
    try {
      job.player?.destroy();
    } catch {}
    try {
      job.controller?.abort();
    } catch {}
    try {
      if (job.task?.state === 'running') job.task.abort();
    } catch {}
  }
  function end(job) {
    if (!live(job)) return;
    active = null;
    clear(job);
    voice.setMicrophoneMuted(false);
    state(false);
  }
  function simple(job) {
    if (!live(job) || job.simple) return;
    if (job.playing) {
      end(job);
      return;
    }
    job.simple = true;
    clear(job);
    try {
      if (direct) {
        const id = direct(job.text);
        if (!id) throw Error('native_unavailable');
      } else if (engine?.speak && Utterance) {
        engine.speak(new Utterance(job.text), 'immediate');
      } else throw Error('native_unavailable');
      report('submitted');
      state(true);
      job.timer = setTimeout(() => end(job), Math.min(9000, 1100 + job.text.length * 250));
    } catch {
      report('rtc');
      voice.setSpeakerMuted(false);
      end(job);
    }
  }
  async function play(text) {
    if (closed || !enabled) return;
    if (active) end(active);
    const job = { text };
    active = job;
    voice.setSpeakerMuted(true);
    voice.setMicrophoneMuted(true);
    if (!native) {
      simple(job);
      return;
    }
    job.controller = new AbortController();
    job.timer = setTimeout(() => simple(job), 3800);
    try {
      const line = new Utterance(text);
      const task = await engine.synthesize(line, {
        subtitles: 'none',
        signal: job.controller.signal,
        audio: { preferredFormat: 'pcm', sampleRate: 24000, channels: 1 },
      });
      if (task.finished) void task.finished.catch(() => simple(job));
      if (!live(job) || job.simple) {
        if (task.state === 'running') task.abort();
        return;
      }
      job.task = task;
      const player = new Player(task);
      job.player = player;
      task.onerror = () => simple(job);
      player.audioPlayer?.addEventListener?.('error', () => simple(job));
      player.audioPlayer?.addEventListener?.('ended', () => {
        if (live(job) && !job.simple && job.playing) end(job);
      });
      // Buffer the short line before playing. Calling play() before the
      // first audio chunk can make Ink replace an empty source mid-play.
      if (task.finished) await task.finished;
      if (!live(job) || job.simple) return;
      player.play();
      if (!live(job) || job.simple) return;
      report('player');
      job.poll = setInterval(() => {
        if (!live(job) || job.simple) return;
        const t = player.currentTime;
        if (t > 0 && !job.playing) {
          job.playing = true;
          if (job.timer != null) clearTimeout(job.timer);
          job.timer = setTimeout(() => end(job), Math.min(15000, 1600 + text.length * 350));
          report('progress');
          state(true);
        }
        if (
          job.playing &&
          task.state === 'completed' &&
          (player.paused || (player.duration > 0 && t >= player.duration))
        )
          end(job);
      }, 120);
    } catch {
      simple(job);
    }
  }
  return {
    play,
    enabled,
    close() {
      closed = true;
      if (active) {
        clear(active);
        active = null;
      }
    },
  };
}

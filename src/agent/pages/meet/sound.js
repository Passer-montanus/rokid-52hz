import { LEAP } from './model.js';
// Original two-bar motif. Seconds, frequency, duration, gain and optional glide.
// The two quiet pulses coincide with the splash. No samples or microphone.
const intro = [
  [0, 293.66, 1.14, 0.043],
  [0.17, 440, 0.79, 0.036],
  [0.46, 587.33, 0.91, 0.052],
  [0.76, 126, 0.24, 0.077, 74],
  [0.97, 112, 0.2, 0.052, 73],
  [1.02, 880, 1.22, 0.043],
  [1.25, 1174.66, 0.72, 0.018],
  [1.52, 739.99, 0.89, 0.031],
  [1.95, 246.94, 1.4, 0.035],
  [2.02, 493.88, 1.4, 0.045],
  [2.52, 587.33, 1.12, 0.032],
  [2.95, 440, 1.32, 0.039],
  [3.38, 293.66, 1.34, 0.037],
  [3.56, 587.33, 1.2, 0.032],
  [3.77, 880, 1, 0.014],
];
const find = [
  [0, 246.94, 0.61, 0.062, 369.99],
  [0.13, 493.88, 0.65, 0.034, 659.26],
  [0.32, 739.99, 0.5, 0.024, 587.33],
];
// Two quiet heartbeats lead into a D-major overtone arc. The falling
// glissandi land on the water, with no loop and no sound for receding water.
const rise = LEAP.launch / 1000,
  landing = LEAP.splash / 1000;
const leap = [
  [0, 114, 0.17, 0.051, 70],
  [0.19, 123, 0.15, 0.043, 78],
  [rise, 270, 0.18, 0.017, 522],
  [rise, 493.88, 0.36, 0.035],
  [rise + 0.19, 739.99, 0.45, 0.028],
  [LEAP.crest / 1000, 987.77, 0.56, 0.017],
  [landing, 405, 0.23, 0.033, 128],
  [landing + 0.09, 618, 0.27, 0.019, 261],
  [landing + 0.15, 493.88, 0.49, 0.019],
  [landing + 0.27, 739.99, 0.39, 0.01],
];
// In Ink Web the timer functions are lexical bindings. Neither window nor
// globalThis necessarily exposes them, even on hosts that have Web Audio.
const timerClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (id) => {
    if (id != null) clearTimeout(id);
  },
};
const impactNotes = {
  shy: [
    [0, 109, 0.24, 0.054, 68],
    [0.12, 493.88, 0.46, 0.026],
    [0.28, 739.99, 0.49, 0.019],
    [0.5, 987.77, 0.48, 0.012],
  ],
  excited: [
    [0, 127, 0.21, 0.069, 71],
    [0.28, 112, 0.2, 0.059, 65],
    [0.06, 659.26, 0.57, 0.026],
    [0.35, 987.77, 0.64, 0.019],
  ],
};
export function createSound({
  Context = typeof AudioContext === 'function' ? AudioContext : globalThis.AudioContext,
  clock = timerClock,
  muted = false,
  audition = false,
  ink = false,
} = {}) {
  let current,
    disposed = false;
  const contexts = new Set();
  const now = () => (clock.now ? clock.now() : Date.now());
  function close(job) {
    if (job.closed) return;
    job.closed = true;
    contexts.delete(job);
    if (job.cleanup != null) clock.clearTimeout(job.cleanup);
    job.cleanup = null;
    try {
      Promise.resolve(job.context.close()).catch(() => {});
    } catch {}
  }
  function retire(job) {
    if (job.closed) return;
    // Ink can acknowledge resume before the browser has finished attaching
    // the output worklet. Only its already-silent context needs this grace
    // period. Bound cleanup even if a host never settles resume.
    if (job.cleanup != null) clock.clearTimeout(job.cleanup);
    job.cleanup = null;
    const delay = job.pending ? 5000 : Math.ceil(job.safeAfter - now());
    if (delay > 0) job.cleanup = clock.setTimeout(() => close(job), delay);
    else close(job);
  }
  function stop() {
    const job = current;
    current = null;
    if (!job) return;
    if (job.timer != null) clock.clearTimeout(job.timer);
    for (const node of job.nodes) {
      try {
        node.stop?.();
      } catch {}
      try {
        node.disconnect();
      } catch {}
    }
    job.nodes.length = 0;
    if (disposed) close(job);
    else retire(job);
  }
  // Ink destroys the page's timers together with the view. Unload is the
  // last chance to close both the active sound and earlier, silenced jobs.
  function dispose() {
    if (disposed) return;
    disposed = true;
    stop();
    for (const job of contexts) close(job);
  }
  function play(name, strength = 1) {
    if (disposed) return;
    const accent = name === 'shy' || name === 'excited';
    if (accent && !audition) return;
    const notes = accent
      ? impactNotes[name]
      : name === 'intro'
        ? intro
        : name === 'leap'
          ? leap
          : find;
    const volume = accent ? 0.55 + 0.45 * Math.max(0, Math.min(1, strength)) : 1;
    stop();
    if (muted || typeof Context !== 'function') return;
    try {
      const context = new Context();
      const job = { context, nodes: [], safeAfter: ink ? now() + 900 : 0 };
      contexts.add(job);
      current = job;
      const start = context.currentTime + (name === 'leap' ? 0 : 0.025);
      const resume = context.resume();
      job.pending = ink || context.state === 'suspended';
      function settled(failed) {
        job.pending = false;
        if (job !== current) {
          if (job.cleanup != null) retire(job);
        } else if (failed) stop();
      }
      Promise.resolve(resume).then(
        () => settled(false),
        () => settled(true),
      );
      for (const [offset, hz, length, peak, end] of notes) {
        const source = context.createOscillator(),
          gain = context.createGain();
        job.nodes.push(source, gain);
        const at = start + offset;
        source.type = 'sine';
        source.frequency.setValueAtTime(hz, at);
        if (end) source.frequency.exponentialRampToValueAtTime(end, at + length);
        gain.gain.setValueAtTime(0, at);
        gain.gain.linearRampToValueAtTime(peak * volume, at + 0.025);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + length);
        source.connect(gain);
        gain.connect(context.destination);
        source.start(at);
        source.stop(at + length + 0.01);
      }
      job.timer = clock.setTimeout(
        () => {
          if (job === current) stop();
        },
        accent ? 1080 : name === 'intro' ? 4900 : name === 'leap' ? LEAP.end - 65 : 890,
      );
    } catch {
      stop();
    }
  }
  return {
    play,
    // Only the explicitly enabled offline audition offers impact sounds.
    impact: audition ? (style, strength) => play(style, strength) : undefined,
    stop,
    dispose,
    mute(value) {
      muted = !!value;
      if (muted) stop();
    },
  };
}

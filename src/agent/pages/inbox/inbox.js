import { glyphs, safeLine, validPreview, validBody, validClip } from '../meet/model.js';

import { DECLINE_MS, GESTURE_MS, CALL_FLASH_MS, callBadgeHit } from '../meet/courier.js';

const clockPort = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, Math.ceil(ms)),
  clearTimeout: (id) => {
    if (id != null) clearTimeout(id);
  },
};
export const COLLAPSE_MS = 4000;
const POLL = 900,
  MAX_SILENCE = 4400;
const pending = (frame) => frame?.status === 'pending' || frame?.status === 'unread';
const endings = ['idle', 'cancelled', 'ended', 'expired', 'declined'];
const wipe = (bytes) => {
  try {
    if (bytes?.byteLength) new Uint8Array(bytes).fill(0);
  } catch {}
};

// Only retain the fields that can be used in this consent state. In particular,
// never render an arbitrary nickname, model output, or a notification payload.
function readFrame(raw, now) {
  if (!Number.isSafeInteger(raw?.revision) || raw.revision < 0) throw Error('invalid');
  const { status, id, revision, expiresAt, kind, mode } = raw;
  if (endings.includes(status)) return { status, revision };
  if (
    !safeLine(id, 128) ||
    !['text', 'voice'].includes(kind) ||
    !['local', 'agora'].includes(mode) ||
    !Number.isSafeInteger(expiresAt) ||
    !Array.isArray(raw.messages) ||
    raw.messages.length > 40
  )
    throw Error('invalid');
  if (expiresAt <= now) return { status: 'expired', revision };
  const trustedId =
    typeof raw.from === 'string' && /^小鲸[0-9A-F]{4}$/.test(raw.from) ? raw.from : '已绑定的 Ta';
  const frame = { status, id, revision, kind, expiresAt, mode, trustedId };
  if (pending(frame)) {
    if (raw.messages.length || status !== (kind === 'text' ? 'unread' : 'pending'))
      throw Error('invalid');
    if (kind === 'text') {
      if (!validPreview(raw.preview)) throw Error('invalid');
      frame.preview = { rating: raw.preview.rating };
    }
    return frame;
  }
  if (status !== 'accepted' || raw.preview != null) throw Error('invalid');
  if (kind === 'voice') return frame;
  const first = raw.messages[0];
  if (
    first?.from !== 'sender' ||
    !safeLine(first.clientId, 64) ||
    !validBody(first.text) ||
    (first.hasVoice !== undefined && first.hasVoice !== true) ||
    !['pat', 'stroke', 'none'].includes(first.gesture)
  )
    throw Error('invalid');
  // Keep this reference only in the private accepted snapshot. A poll can
  // append replies, never replace the letter the wearer agreed to open.
  frame.original = first.text;
  frame.clientId = first.clientId;
  frame.hasVoice = first.hasVoice === true;
  frame.gesture = first.gesture;
  frame.pages = [];
  for (const message of raw.messages) {
    if (!validBody(message?.text) || !['sender', 'peer'].includes(message.from)) continue;
    const chunks = glyphs(message.text);
    for (let n = 0; n < chunks.length; n += 36)
      frame.pages.push({
        from: message.from,
        text: chunks.slice(n, n + 36).join(''),
        first: message === first,
      });
  }
  return frame;
}

export function createInbox({
  api,
  playClip,
  clock = clockPort,
  render = () => {},
  exit = () => {},
  dismiss = () => {},
  synthetic = false,
}) {
  const now = clock.now;
  let s = { phase: 'hidden' },
    visible = false,
    current,
    enabled = false,
    stamp = -1,
    lastTap,
    seen;
  let work,
    deadline,
    poll,
    collapse,
    audio,
    animation,
    ticket = 0;
  let declining = null;

  const clear = (id) => {
    if (id != null) clock.clearTimeout(id);
  };
  function show(phase, fields = {}) {
    if (!visible) return;
    s = { phase, enabled, synthetic, cursor: 0, at: now(), ...fields };
    render(s);
  }
  function patch(fields) {
    if (!visible) return;
    s = { ...s, ...fields };
    render(s);
  }
  function silence() {
    const old = audio;
    audio = null;
    if (!old) return;
    clear(old.timeout);
    old.control.abort();
    try {
      old.handle?.stop();
    } catch {}
    wipe(old.bytes);
  }
  function stopAnimation() {
    clear(animation);
    animation = null;
    declining = null;
  }
  function reset() {
    stopAnimation();
    ticket++;
    work?.abort();
    work = null;
    clear(poll);
    clear(deadline);
    clear(collapse);
    poll = deadline = collapse = null;
    current = null;
    silence();
  }
  function leave(id) {
    if (!id) return;
    try {
      Promise.resolve(api.command('end', id)).catch(() => {});
    } catch {}
  }
  function hide() {
    const active = current?.status === 'accepted' ? current.id : null;
    visible = false;
    reset();
    lastTap = null;
    s = { phase: 'hidden' };
    leave(active);
  }
  function close() {
    hide();
    exit();
  }
  function issue(expired = false) {
    if (!visible) return;
    const active = current?.status === 'accepted' ? current.id : null;
    reset();
    leave(active);
    show(expired ? 'expired' : 'offline');
  }
  function request() {
    clear(poll);
    poll = null;
    work?.abort();
    work = new AbortController();
    const key = ++ticket;
    return { signal: work.signal, live: () => visible && ticket === key };
  }
  function schedule() {
    clear(poll);
    poll = clock.setTimeout(() => {
      poll = null;
      void refresh();
    }, POLL);
  }
  function watchdog(ms) {
    clear(deadline);
    deadline = clock.setTimeout(
      () => {
        deadline = null;
        issue(current && now() >= current.expiresAt);
      },
      Math.max(0, ms),
    );
  }
  function valid() {
    if (!current || current.expiresAt <= now()) {
      issue(true);
      return false;
    }
    return true;
  }
  function idle(note, quiet = false) {
    stopAnimation();
    clear(collapse);
    collapse = null;
    current = null;
    silence();
    show(enabled ? 'idle' : 'off', { note, quiet });
  }
  function incoming(phase) {
    const { kind, trustedId, preview, mode } = current;
    // Closed states deliberately omit identity, attachment flags and gestures.
    show(
      phase,
      phase === 'decision'
        ? { kind, trustedId, preview, mode }
        : { kind, ...(preview ? { rating: preview.rating } : {}) },
    );
  }
  function badge() {
    clear(collapse);
    collapse = null;
    incoming('badge');
  }
  function onOriginal(page) {
    return !!(current?.hasVoice && current.pages?.[page]?.first);
  }
  function openLetter(approvedHere) {
    // Only the response to this explicit acceptance can start the cue. A
    // restored or refreshed accepted snapshot may be read but never reenacted.
    const gesture = approvedHere && current.gesture !== 'none' ? current.gesture : null;
    show('letter', {
      mode: current.mode,
      pages: current.pages,
      page: 0,
      hasVoice: onOriginal(0),
      ...(gesture ? { gesture, gestureAt: now() } : {}),
    });
    if (gesture)
      animation = clock.setTimeout(() => {
        animation = null;
        if (visible && s.phase === 'letter') patch({ gesture: null, gestureAt: null });
      }, GESTURE_MS);
  }
  function goToPage(page) {
    const hasVoice = onOriginal(page);
    if (!hasVoice) silence();
    const turn = page !== s.page;
    if (turn) stopAnimation();
    patch({
      pages: current.pages,
      page,
      hasVoice,
      ...(turn ? { gesture: null, gestureAt: null } : {}),
      ...(!hasVoice ? { playing: false, failed: false } : {}),
    });
  }
  function apply(raw, approvedHere = false) {
    const frame = readFrame(raw, now());
    if (frame.revision < stamp) throw Error('stale');
    stamp = frame.revision;
    const prev = current,
      same = prev && prev.id === frame.id;
    if (declining?.confirmed && enabled && ['idle', 'declined'].includes(frame.status)) {
      watchdog(MAX_SILENCE);
      return;
    }
    if (endings.includes(frame.status) || (!enabled && pending(frame))) {
      if (prev || !['idle', 'off'].includes(s.phase) || s.enabled !== enabled)
        idle(
          frame.status === 'cancelled' ? '对方已撤回' : frame.status === 'expired' ? '已过期' : '',
        );
      watchdog(MAX_SILENCE);
      return;
    }
    if (
      same &&
      (prev.kind !== frame.kind ||
        prev.mode !== frame.mode ||
        (prev.status === 'accepted' && pending(frame)) ||
        (prev.revision === frame.revision && prev.status !== frame.status))
    )
      throw Error('invalid');
    current = frame;
    watchdog(Math.min(MAX_SILENCE, frame.expiresAt - now()));
    if (same && prev.status === frame.status) {
      if (pending(frame)) {
        if (
          prev.preview?.rating !== frame.preview?.rating ||
          prev.trustedId !== frame.trustedId ||
          prev.expiresAt !== frame.expiresAt
        )
          throw Error('invalid');
      } else if (s.phase === 'letter') {
        if (
          prev.clientId !== frame.clientId ||
          prev.original !== frame.original ||
          prev.hasVoice !== frame.hasVoice ||
          prev.gesture !== frame.gesture
        )
          throw Error('expired');
        if (frame.revision !== prev.revision) goToPage(Math.min(s.page, frame.pages.length - 1));
      }
      // Re-reading a snapshot never expands an envelope or replays the pat.
      return;
    }
    clear(collapse);
    collapse = null;
    stopAnimation();
    silence();
    if (pending(frame)) {
      if (seen === frame.id) {
        badge();
        return;
      }
      seen = frame.id;
      incoming('preview');
      collapse = clock.setTimeout(
        () => {
          collapse = null;
          if (visible && current?.id === frame.id && s.phase === 'preview') badge();
        },
        frame.kind === 'voice' ? CALL_FLASH_MS : COLLAPSE_MS,
      );
      return;
    }
    if (frame.kind === 'voice') show('approved', { mode: frame.mode });
    else openLetter(approvedHere);
  }
  async function refresh() {
    if (!visible || !api) return;
    const { live, signal } = request();
    try {
      const [toggle, frame] = await Promise.all([
        api.receiving(undefined, signal),
        api.read(signal),
      ]);
      if (!live()) return;
      if (typeof toggle?.enabled !== 'boolean') throw Error('invalid');
      enabled = toggle.enabled;
      apply(frame);
      schedule();
    } catch (error) {
      if (live()) issue(error?.message === 'expired');
    }
  }
  function boot() {
    reset();
    stamp = -1;
    if (!api) {
      show('locked');
      return;
    }
    show('opening');
    watchdog(MAX_SILENCE);
    void refresh();
  }
  function open() {
    if (visible) return;
    visible = true;
    boot();
  }
  async function toggle() {
    const desired = !enabled;
    reset();
    show('saving');
    watchdog(9800);
    const { live, signal } = request();
    try {
      const result = await api.receiving(desired, signal);
      if (!live()) return;
      if (result?.enabled !== desired) throw Error('offline');
      enabled = desired;
      idle();
      watchdog(MAX_SILENCE);
      void refresh();
    } catch {
      if (live()) issue();
    }
  }
  function leaveWater() {
    // The disappearance is visual only. Never report successful rejection
    // until the matching terminal acknowledgment has arrived.
    if (!declining || !visible || !declining.confirmed || !declining.finished) return;
    idle('', true);
    dismiss();
  }
  function beginDive(id) {
    const origin = Math.max(0, now() - s.at);
    const job = (declining = { id, confirmed: false, finished: false });
    show('diving', { origin });
    animation = clock.setTimeout(() => {
      animation = null;
      if (!visible || declining !== job) return;
      job.finished = true;
      if (job.confirmed) leaveWater();
      else show('answering', { declining: true });
    }, DECLINE_MS);
  }
  async function answer(accept) {
    if (!valid() || !pending(current) || !enabled) return;
    const id = current.id;
    clear(collapse);
    collapse = null;
    const diving = !accept && current.kind === 'text';
    if (diving) beginDive(id);
    else show('answering');
    watchdog(Math.min(9800, current.expiresAt - now()));
    const { live, signal } = request();
    try {
      const response = await api.command(accept ? 'accept' : 'decline', id, signal);
      if (!live()) {
        if (accept && response?.status === 'accepted' && response.id === id) leave(id);
        return;
      }
      if (response.id !== id || response.status !== (accept ? 'accepted' : 'declined'))
        throw Error('expired');
      if (diving) {
        const terminal = readFrame(response, now());
        if (!declining || declining.id !== id || terminal.revision <= stamp) throw Error('expired');
        stamp = terminal.revision;
        declining.confirmed = true;
        current = null;
        watchdog(MAX_SILENCE);
        leaveWater();
      } else apply(response, accept);
      if (visible) schedule();
    } catch (error) {
      if (live()) issue(error?.message === 'expired');
    }
  }
  function finishAudio(job, failed = false) {
    if (audio !== job) return;
    silence();
    if (s.phase === 'letter') patch({ playing: false, failed });
  }
  async function listen() {
    if (
      !valid() ||
      current.status !== 'accepted' ||
      current.kind !== 'text' ||
      s.phase !== 'letter' ||
      !onOriginal(s.page)
    )
      return;
    if (audio) {
      finishAudio(audio);
      return;
    }
    const job = (audio = { control: new AbortController() });
    const { id, clientId } = current;
    patch({ playing: true, failed: false });
    job.timeout = clock.setTimeout(() => finishAudio(job, true), 6000);
    try {
      const bytes = await api.play(id, clientId, job.control.signal);
      if (job !== audio || current?.id !== id || !onOriginal(s.page) || !valid()) {
        wipe(bytes);
        return;
      }
      job.bytes = bytes;
      if (!validClip(bytes)) throw Error('invalid');
      clear(job.timeout);
      job.timeout = clock.setTimeout(() => finishAudio(job), 11000);
      const handle = playClip(bytes, {
        ended: () => finishAudio(job),
        fail: () => finishAudio(job, true),
      });
      if (audio === job) job.handle = handle;
      else handle?.stop();
    } catch {
      finishAudio(job, true);
    }
  }
  function press(code, source = 'key') {
    if (!visible || !['Backspace', 'Enter', 'ArrowUp', 'ArrowDown'].includes(code)) return;
    const phase = s.phase;
    if ((phase === 'diving' || phase === 'answering') && code !== 'Backspace') return;
    if (code === 'Backspace') {
      lastTap = now();
      if (phase === 'decision' || phase === 'switch') {
        if (valid()) badge();
        return;
      }
      close();
      return;
    }
    if (code !== 'Enter') {
      const direction = code === 'ArrowUp' ? -1 : 1;
      if (phase === 'decision') patch({ cursor: 1 - s.cursor });
      if (phase === 'preview' || phase === 'badge') {
        clear(collapse);
        collapse = null;
        show('switch');
      }
      if (phase === 'switch') badge();
      if (phase === 'letter')
        goToPage(Math.max(0, Math.min(s.pages.length - 1, s.page + direction)));
      return;
    }
    if (lastTap != null && now() - lastTap < 220) return;
    // A delayed accept cannot turn its own tap echo into play or join.
    if ((phase === 'approved' || phase === 'letter') && now() - s.at < 220) return;
    lastTap = now();
    switch (phase) {
      case 'off':
      case 'idle':
      case 'switch':
        void toggle();
        break;
      case 'expired':
      case 'offline':
        boot();
        break;
      case 'preview':
      case 'badge':
        if (valid()) {
          clear(collapse);
          collapse = null;
          incoming('decision');
        }
        break;
      case 'decision':
        void answer(s.cursor === 1);
        break;
      case 'letter':
        if (s.hasVoice) void listen();
        break;
      case 'approved':
        // This isolated renderer has no microphone permission or RTC identity.
        if (s.mode === 'local' && valid()) show('room', { mode: 'local' });
        break;
    }
  }
  function tapAt(w, x, y) {
    if (
      (s.phase === 'preview' || s.phase === 'badge') &&
      s.kind === 'voice' &&
      !callBadgeHit(w, x, y)
    )
      return;
    press('Enter', 'tap');
  }
  return { view: () => s, open, hide, press, tapAt, offline: () => issue() };
}

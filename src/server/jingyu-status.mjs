// No inputs from an HTTP body, SDK error, nickname, token or session ID enter this store.
// Times are server observation times. A missing observation is never a negative finding.
const FIELDS = {
  request: 'server',
  match: 'server',
  invitation: 'server',
  delivery: 'server',
  notification: 'server',
  response: 'server',
  transport: 'server',
  senderMedia: 'server',
  peerMedia: 'server',
  userTranscript: 'device',
  playback: 'device',
  heardByWearer: 'unobservable',
};
const HISTORY_MS = 90_000;

export function createStatus(now, mode, personal = false) {
  const sources = personal ? { ...FIELDS, incoming: 'device' } : FIELDS;
  const entries = new Map();
  let revision = 0;

  function clear(...names) {
    for (const name of names) if (entries.delete(name)) revision++;
  }
  function record(name, value, validUntil = now() + 30_000, source = sources[name]) {
    entries.set(name, { value, source, observedAt: now(), validUntil });
    revision++;
  }
  function unknown(name, reason, source) {
    record(name, 'unknown', now() + 5_000, source);
    entries.get(name).reason = reason;
  }
  function audio(code) {
    // These v0.1 reports have no turn/session ID. Keep independent evidence rather
    // than reconstructing a conversation or moving progress back to "requested".
    if (code === 'heard') record('userTranscript', 'final', now() + 5_000);
    // A remote signal reported at the lens does not establish playback or
    // audibility. Never store levels, samples, transcripts or session IDs.
    if (personal && code === 'incoming') record('incoming', 'non_silent', now() + 5_000);
    if (code === 'progress' || code === 'player' || code === 'submitted') {
      const old = entries.get('playback');
      if (old?.value === 'progress' && old.validUntil > now() && code !== 'progress') return;
      record('playback', code, now() + 5_000);
    }
  }
  function sweep() {
    for (const [name, item] of entries) {
      if (now() >= item.validUntil + HISTORY_MS) clear(name);
      else if (now() >= item.validUntil && item.reason !== 'stale') {
        entries.set(name, { ...item, value: 'unknown', reason: 'stale' });
        revision++;
      }
    }
  }
  function snapshot() {
    sweep();
    const at = now();
    const fields = {};
    for (const [name, source] of Object.entries(sources)) {
      const item = entries.get(name);
      fields[name] = !item
        ? {
            value: 'unknown',
            source,
            observedAt: null,
            validUntil: null,
            reason: source === 'unobservable' ? 'unobservable' : 'unobserved',
          }
        : { ...item };
    }
    return { mode, revision, at, fields };
  }
  return { record, unknown, clear, audio, snapshot, sweep };
}

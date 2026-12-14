import { validBody, validPreview } from '../../agent/pages/meet/model.js';
export { validBody };

const active = (s) => ['pending', 'unread', 'accepted'].includes(s?.status);
const terminal = new Set(['declined', 'cancelled', 'ended', 'expired']);
const gestures = ['none', 'pat', 'stroke'];
// A free-form display name could itself contain the body of a letter.
// Only a trusted short demo alias is visible outside a conversation.
const publicName = (v, mode) =>
  /^小鲸[A-F0-9]{4}$/.test(v) ? v : mode === 'local' ? '演示眼镜 A' : '已绑定眼镜';
const string = (s, n) =>
  typeof s === 'string' &&
  !!s.trim() &&
  [...s].length <= n &&
  !/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(s);
const invalid = () => {
  throw Error('invalid_state');
};

export function snapshot(raw, mode) {
  if (
    raw?.mode !== mode ||
    !Number.isSafeInteger(raw.revision) ||
    raw.revision < 0 ||
    !Array.isArray(raw.messages) ||
    raw.messages.length > 40 ||
    (raw.messages.length && (raw.kind !== 'text' || raw.status !== 'accepted'))
  )
    invalid();
  const { revision, status, id, kind, from, expiresAt } = raw;
  if (status === 'idle') return { status, revision, mode, messages: [] };
  if (
    !string(id, 128) ||
    !['text', 'voice'].includes(kind) ||
    !string(from, 100) ||
    !Number.isSafeInteger(expiresAt) ||
    (!active(raw) && !terminal.has(status))
  )
    invalid();
  const hasPreview = raw.preview != null;
  if (status === 'unread' && !hasPreview) invalid();
  let preview;
  if (hasPreview) {
    if (status !== 'unread' || kind !== 'text' || !validPreview(raw.preview)) invalid();
    preview = { rating: raw.preview.rating };
  }
  const keys = new Set();
  // A bad body never becomes visible or invalidates an otherwise fresh room.
  const messages = raw.messages
    .map((m, index) => {
      if (!validBody(m?.text)) return null;
      if (!['peer', 'sender'].includes(m?.from) || !string(m.clientId, 64)) invalid();
      const key = m.from + ':' + m.clientId;
      if (keys.has(key)) invalid();
      keys.add(key);
      const item = { from: m.from, clientId: m.clientId, text: m.text };
      if (index === 0 && m.from === 'sender' && gestures.includes(m.gesture)) {
        if (m.hasVoice !== undefined && m.hasVoice !== true) invalid();
        item.gesture = m.gesture;
        if (m.hasVoice === true) item.hasVoice = true;
      }
      return item;
    })
    .filter(Boolean);
  return {
    status,
    revision,
    mode,
    id,
    kind,
    from: publicName(from, mode),
    expiresAt,
    messages,
    ...(preview ? { preview } : {}),
  };
}

// No heartbeat, previous consent, or late callback is an approval.
export function receiver({
  mode,
  api,
  change,
  now = Date.now,
  interval = 850,
  renewable = false,
  listening = () => true,
}) {
  let current,
    generation = 0,
    sequence = -1,
    scope,
    timer,
    cutoff,
    consent,
    lastSeen,
    retired;
  let sending = false;
  const fresh = () => active(current) && now() < current.expiresAt && now() - lastSeen < 4500;
  const allowed = (kind) =>
    fresh() && current.status === 'accepted' && current.kind === kind && consent === current.id;

  function reset() {
    if (active(current)) retired = current.id;
    generation++;
    clearTimeout(timer);
    clearTimeout(cutoff);
    scope?.abort();
    scope = undefined;
    current = undefined;
    consent = undefined;
    sending = false;
  }
  function notifyEnd(id) {
    void api('/api/encounter', { action: 'end', id }, { keepalive: true }).catch(() => {});
  }
  function close({ status = 'closed', notify = true, listen = false } = {}) {
    const old = current;
    reset();
    change({ status });
    if (notify && active(old)) void notifyEnd(old.id);
    if (listen) start(true);
  }
  function fail(error) {
    close({ status: error?.message === 'expired' ? 'expired' : 'offline' });
  }
  function arm() {
    clearTimeout(cutoff);
    if (!active(current)) return;
    const epoch = generation;
    cutoff = setTimeout(
      () => {
        if (epoch !== generation) return;
        if (!fresh()) fail(Error(now() >= current.expiresAt ? 'expired' : 'offline'));
        else arm();
      },
      Math.max(1, Math.min(current.expiresAt, lastSeen + 4500) - now()),
    );
  }
  function observe(raw) {
    const next = snapshot(raw, mode);
    if (next.revision < sequence) return;
    if (!active(next)) {
      if (active(current)) {
        const status = next.id === current.id && terminal.has(next.status) ? next.status : 'ended';
        sequence = next.revision;
        close({ status, notify: false, listen: status !== 'expired' });
      } else {
        sequence = next.revision;
        if (!current) change({ status: 'idle' });
        current = { status: 'idle' };
      }
      return;
    }
    if (next.id === retired) {
      if (!current) change({ status: 'idle' });
      if (!active(current)) current = { status: 'idle' };
      return;
    }
    if (next.expiresAt <= now()) throw Error('expired');
    const same = current?.id === next.id;
    const renewed =
      renewable && same && next.status === current.status && next.expiresAt > current.expiresAt;
    if (
      same &&
      (next.kind !== current.kind ||
        next.from !== current.from ||
        (next.status !== 'accepted' && !renewed && current.expiresAt !== next.expiresAt) ||
        (next.status !== current.status && next.status !== 'accepted') ||
        (current.status === 'unread' &&
          next.status === 'unread' &&
          JSON.stringify(current.preview) !== JSON.stringify(next.preview)) ||
        (next.revision === sequence &&
          ((!renewed && next.expiresAt !== current.expiresAt) || next.status !== current.status)))
    )
      invalid();
    if (!same && active(current)) {
      close({ status: 'ended', notify: false, listen: true });
      return;
    }
    // A concurrent poll can see the accepted snapshot before our POST has
    // returned. Only the receipt of that exact action can unlock this view.
    if (same && sending && next.status === 'accepted' && !consent) return;
    if (next.status === 'accepted' && consent !== next.id) {
      // A reopened page cannot resume an accepted conversation or expose its text.
      if (next.revision > sequence) notifyEnd(next.id);
      sequence = next.revision;
      retired = next.id;
      clearTimeout(cutoff);
      if (!current || current.id) change({ status: 'ended' });
      current = { status: 'idle' };
      return;
    }
    if (same && next.status === 'accepted' && current.status === 'unread') {
      const original = next.messages[0];
      if (original?.from !== 'sender' || !gestures.includes(original.gesture)) invalid();
    }
    if (
      same &&
      current.status === 'accepted' &&
      current.messages?.[0]?.gesture &&
      JSON.stringify(next.messages[0]) !== JSON.stringify(current.messages[0])
    )
      invalid();
    const changed = next.revision !== sequence || !same;
    if (
      !changed &&
      (JSON.stringify(next.messages) !== JSON.stringify(current.messages) ||
        JSON.stringify(next.preview) !== JSON.stringify(current.preview))
    )
      invalid();
    lastSeen = now();
    current = next;
    sequence = next.revision;
    arm();
    if (changed) change(next);
  }
  async function poll(epoch) {
    if (epoch !== generation) return;
    try {
      const result = await api('/api/encounter', undefined, {
        signal: scope.signal,
        timeout: 3000,
      });
      if (epoch !== generation) return;
      if (active(current) && !fresh())
        throw Error(now() >= current.expiresAt ? 'expired' : 'offline');
      observe(result);
      if (epoch === generation) timer = setTimeout(() => void poll(epoch), interval);
    } catch (error) {
      if (epoch === generation) fail(error);
    }
  }
  function start(keepNotice = false) {
    if (scope || !listening()) return;
    scope = new AbortController();
    if (keepNotice) current = { status: 'idle' };
    void poll(generation);
  }
  async function accept() {
    if (!fresh() || !['unread', 'pending'].includes(current.status) || sending) return false;
    const epoch = generation,
      id = current.id;
    sending = true;
    try {
      const raw = await api('/api/encounter', { action: 'accept', id }, { signal: scope.signal });
      if (epoch !== generation) return false;
      if (!fresh() || raw.id !== id || raw.status !== 'accepted' || raw.revision <= sequence)
        invalid();
      consent = id;
      observe(raw);
      return allowed(current?.kind);
    } catch (error) {
      if (epoch === generation) fail(error);
      return false;
    } finally {
      if (epoch === generation) sending = false;
    }
  }
  async function end(action = 'end') {
    if (!active(current) || !['decline', 'end'].includes(action)) return;
    if (action === 'decline' && (sending || current.status === 'accepted')) return;
    const { id, kind, status } = current;
    reset();
    const epoch = generation;
    change({ status: 'closing', diving: status === 'unread' && action === 'decline' });
    try {
      const raw = await api('/api/encounter', { action, id }, { keepalive: true });
      if (epoch !== generation) return;
      const result = snapshot(raw, mode);
      if (
        result.id !== id ||
        result.kind !== kind ||
        !terminal.has(result.status) ||
        result.revision <= sequence
      )
        invalid();
      sequence = Math.max(sequence, result.revision);
      change({ status: result.status, kind: result.kind });
      if (result.status !== 'expired') start(true);
    } catch (error) {
      if (epoch === generation) fail(error);
    }
  }
  async function send(text, clientId) {
    if (!allowed('text') || sending || !validBody(text) || !string(clientId, 64)) return false;
    const epoch = generation,
      id = current.id;
    sending = true;
    try {
      const result = await api(
        '/api/encounter',
        { action: 'send', id, text, clientId },
        { signal: scope.signal },
      );
      if (epoch !== generation) return false;
      if (!allowed('text') || result.id !== id) invalid();
      observe(result);
      if (!allowed('text')) return false;
      return current.messages.some(
        (m) => m.from === 'peer' && m.clientId === clientId && m.text === text,
      );
    } catch (error) {
      if (epoch === generation && !['message_limit', 'invalid_message'].includes(error.message))
        fail(error);
      return false;
    } finally {
      if (epoch === generation) sending = false;
    }
  }
  async function media(signal) {
    if (!allowed('voice')) throw Error('expired');
    const epoch = generation,
      id = current.id;
    const grant = await api(
      '/api/encounter/media',
      { id },
      { signal: AbortSignal.any([signal, scope.signal]), timeout: 4200 },
    );
    if (epoch !== generation || !allowed('voice') || signal.aborted || grant.mode !== mode)
      throw Error('expired');
    return grant;
  }
  return { start, accept, end, send, media, allowed, close };
}

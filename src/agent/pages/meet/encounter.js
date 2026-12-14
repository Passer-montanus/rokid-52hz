import { safeLine, validBody, validPreview } from './model.js';

const terminal = ['declined', 'cancelled', 'expired', 'ended'];
const POLL_MS = 900,
  MAX_SILENCE = 4400;
const validMessage = (item) =>
  ['sender', 'peer'].includes(item?.from) && validBody(item.text) && safeLine(item.clientId, 64);

// This scope outlives dictation/review screens. One heartbeat is in flight at a
// time and never doubles as a send. Neither a new id nor an old revision can
// confer consent. Ending a scope invalidates its callbacks synchronously.
export function createInvitation({
  api,
  clock,
  matchId,
  kind,
  delivery,
  onFrame,
  onEnd,
  stage = false,
  localReply = (frame) => frame,
}) {
  // A direct letter starts unread. A voice invitation starts pending. The
  // second step is always driven by a new authoritative peer snapshot.
  const direct = kind === 'text' && !!delivery;
  // The low-level legacy test harness can still negotiate a text invite.
  // The product has no such control. It always supplies delivery for text.
  const initial = direct ? 'unread' : 'pending';
  const control = new AbortController();
  let closed = false,
    id,
    mode,
    status,
    revision = -1,
    deadline,
    lastSeen,
    pending = false;
  let nextPoll,
    cutoff,
    serial = 0;
  const now = clock.now;
  function revoke(who, action) {
    // A peer can accept as we cancel. End only that same invitation.
    if (!who) return;
    Promise.resolve()
      .then(() => api.encounter({ action, id: who }))
      .catch((error) => {
        if (action === 'cancel' && error?.message === 'already_accepted')
          return api.encounter({ action: 'end', id: who });
      })
      .catch(() => {
        /* Never re-open the local UI from a cleanup response. */
      });
  }
  function close(reason, notify = true) {
    if (closed) return;
    closed = true;
    if (nextPoll != null) clock.clearTimeout(nextPoll);
    if (cutoff != null) clock.clearTimeout(cutoff);
    control.abort();
    // The wearable service atomically withdraws this round and its contact
    // when the controller discards the match. A second cancel/end would race
    // that withdrawal, or erase a match retained when reception was disabled.
    if (notify && id && !stage) revoke(id, status === 'accepted' ? 'end' : 'cancel');
    id = null;
    if (reason) onEnd(reason, !notify);
  }
  function check() {
    if (closed) return false;
    if (now() >= deadline) {
      close('expired');
      return false;
    }
    if (now() - lastSeen >= MAX_SILENCE) {
      close('offline');
      return false;
    }
    return true;
  }
  function arm() {
    if (cutoff != null) clock.clearTimeout(cutoff);
    cutoff = clock.setTimeout(
      () => {
        if (check()) arm();
      },
      Math.max(1, Math.min(deadline, lastSeen + MAX_SILENCE) - now()),
    );
  }
  function accept(reply) {
    if (closed) return;
    const frame = localReply(reply);
    if (!Number.isSafeInteger(frame?.revision) || frame.revision < 0) return close('offline');
    if (frame.revision < revision) return;
    if (frame.status === 'idle') return close('ended', false);
    if (
      !safeLine(frame.id, 128) ||
      frame.kind !== kind ||
      (id && frame.id !== id) ||
      !['local', 'agora'].includes(frame.mode) ||
      (mode && mode !== frame.mode)
    )
      return close('offline');
    if (terminal.includes(frame.status)) return close(frame.status, false);
    if (
      (!id &&
        frame.status !== initial &&
        !(direct && delivery.retry && frame.status === 'accepted')) ||
      ![initial, 'accepted'].includes(frame.status) ||
      (status === 'accepted' && frame.status !== 'accepted') ||
      (frame.revision === revision && status !== frame.status) ||
      !Number.isSafeInteger(frame.expiresAt)
    )
      return close('offline');
    if (direct && frame.status === 'unread') {
      if (!validPreview(frame.preview) || frame.preview.rating !== delivery.rating)
        return close('rtm_unconfirmed');
    } else if (direct && frame.preview != null) return close('rtm_unconfirmed');
    id = frame.id;
    mode = frame.mode;
    // Only the confirmed, wearable two-window session can negotiate local
    // receipts on the real controller. It can never grant an RTC credential.
    if (api.real && mode !== 'agora' && !stage) return close('media_unavailable');
    if (frame.expiresAt <= now()) return close('expired');
    if (
      !Array.isArray(frame.messages) ||
      frame.messages.length > 40 ||
      ((frame.status !== 'accepted' || kind !== 'text') && frame.messages.length)
    )
      return close('offline');
    // A transport receipt is not consent. The first approved frame must
    // contain the frozen original and the approved attachment indication.
    if (direct && frame.status === 'accepted') {
      const head = frame.messages[0];
      if (
        !validMessage(head) ||
        head.from !== 'sender' ||
        head.clientId !== delivery.clientId ||
        head.text !== delivery.expectedText ||
        head.gesture !== delivery.gesture ||
        head.hasVoice !== (delivery.hasVoice ? true : undefined)
      )
        return close('rtm_unconfirmed');
    }
    const changed = revision !== frame.revision;
    if (!changed && frame.expiresAt !== deadline && !(stage && frame.expiresAt > deadline))
      return close('offline');
    lastSeen = now();
    deadline = frame.expiresAt;
    status = frame.status;
    revision = frame.revision;
    arm();
    if (changed)
      onFrame({
        status,
        kind,
        mode,
        expiresAt: deadline,
        ...(direct && frame.status === 'unread' ? { preview: { rating: delivery.rating } } : {}),
        messages: frame.messages.filter(validMessage).map(({ from, text }) => ({ from, text })),
      });
  }
  function fail(error) {
    if (!closed) close(error?.message || 'offline');
  }
  async function poll() {
    if (!check()) return;
    try {
      const frame = await api.encounter(undefined, control.signal);
      if (!check()) return;
      accept(frame);
      if (!closed) nextPoll = clock.setTimeout(poll, POLL_MS);
    } catch (error) {
      fail(error);
    }
  }
  async function start() {
    if (closed || pending || id) return;
    pending = true;
    // A late invite result after Back must still be withdrawn by its own id.
    // The transport bounds this one request and never receives message text.
    try {
      const body = direct
        ? {
            action: 'deliver',
            matchId,
            draftId: delivery.draftId,
            clientId: delivery.clientId,
            gesture: delivery.gesture,
            ...(delivery.hasVoice ? { hasVoice: true } : {}),
          }
        : { action: 'invite', kind, matchId };
      const frame = await api.encounter(body);
      if (closed) {
        if (
          frame?.kind === kind &&
          safeLine(frame.id, 128) &&
          [initial, 'accepted'].includes(frame.status)
        )
          revoke(frame.id, frame.status === 'accepted' ? 'end' : 'cancel');
        return;
      }
      accept(frame);
      if (!closed) nextPoll = clock.setTimeout(poll, POLL_MS);
    } catch (error) {
      fail(error);
    } finally {
      pending = false;
    }
  }
  function allowed(type) {
    return !!id && check() && status === 'accepted' && type === kind;
  }
  async function send(text) {
    if (pending || !allowed('text') || !validBody(text)) return false;
    pending = true;
    const clientId = 'lens-' + now().toString(36) + '-' + (++serial).toString(36);
    try {
      const reply = await api.encounter({ action: 'send', id, text, clientId }, control.signal);
      if (!allowed('text')) return false;
      accept(reply);
      if (!allowed('text')) return false;
      if (
        reply.id !== id ||
        !reply.messages?.some(
          (m) => m.from === 'sender' && m.clientId === clientId && m.text === text,
        )
      ) {
        close('rtm_unconfirmed');
        return false;
      }
      return true;
    } catch (error) {
      // A rejected draft does not invalidate an otherwise active conversation.
      if (['invalid_message', 'message_limit'].includes(error?.message) && allowed('text'))
        throw error;
      fail(error);
      return false;
    } finally {
      pending = false;
    }
  }
  async function media(signal) {
    if (!allowed('voice') || signal?.aborted) throw Error('expired');
    const info = await api.media(id, signal || control.signal);
    if (!allowed('voice') || signal?.aborted || info?.mode !== mode)
      throw Error('media_unavailable');
    if (mode === 'local') {
      if (Object.keys(info).length !== 1) throw Error('media_unavailable');
      return null;
    }
    const c = info.connection;
    if (typeof c?.token !== 'string' || !c.token.trim() || !c.channel || !c.baseURL || !c.uid)
      throw Error('media_unavailable');
    return { baseURL: c.baseURL, channel: c.channel, uid: c.uid, token: c.token };
  }
  return { start, close, allowed, send, media };
}

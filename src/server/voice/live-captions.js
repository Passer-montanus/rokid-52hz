import { transcriptSnapshot } from '../../agent/lib/agora-aiui/transcripts.js';
import { bounded } from '../../agent/lib/agora-aiui/errors.js';
import { ServiceError } from './errors.js';

// Each RTM update contains a complete, bounded snapshot. A slow reader can
// skip revisions and still receive the current text for both speakers.
export function createLiveCaptions(browser, connection, reportStatus, onPhotoLuminance, isActive) {
  let revision = 0;
  let status = 'connecting';
  let messages = [];
  let closed = false;
  let closePromise;
  let subscription;
  const waiters = new Set();

  function snapshot() {
    return { revision, status, messages };
  }
  function publish() {
    revision++;
    for (const finish of waiters) finish();
  }
  function onState(state) {
    if (closed) return;
    let next = state?.status ?? state;
    if (next === 'closed') next = status === 'failed' ? 'failed' : 'disconnected';
    if (!['connecting', 'connected', 'disconnected', 'failed'].includes(next) || next === status)
      return;
    status = next;
    reportStatus(next);
    publish();
  }
  function onUpdate(entries) {
    if (closed) return;
    messages = transcriptSnapshot(entries);
    publish();
  }
  try {
    subscription = browser.subscribe(connection, { onUpdate, onState, onPhotoLuminance, isActive });
    Promise.resolve(subscription.ready).catch(() => onState('failed'));
  } catch {
    onState('failed');
  }

  return {
    waitForGreeting() {
      return bounded(() => subscription?.ready, 1500);
    },
    async sendPhoto(image, mimeType, trial) {
      if (closed || status !== 'connected' || !subscription?.sendPhoto)
        throw new ServiceError(503, 'PHOTO_UNAVAILABLE');
      const result = await subscription
        .sendPhoto(image, mimeType, trial)
        .catch(() => 'unavailable');
      if (result === 'dark') throw new ServiceError(422, 'PHOTO_DARK');
      if (result === 'invalid') throw new ServiceError(400, 'INVALID_PHOTO');
      if (result === 'busy') throw new ServiceError(409, 'PHOTO_BUSY');
      if (result === 'timeout') throw new ServiceError(504, 'PHOTO_RECEIPT_TIMEOUT');
      if (result !== 'received') throw new ServiceError(502, 'PHOTO_NOT_CONFIRMED');
    },
    read(after, signal, timeout) {
      if (closed) throw new ServiceError(410, 'SESSION_ENDED');
      if (after !== revision || signal?.aborted) return snapshot();
      if (waiters.size >= 4) throw new ServiceError(429, 'CAPTION_LISTENER_LIMIT');
      return new Promise((resolve) => {
        function finish() {
          clearTimeout(timer);
          signal?.removeEventListener('abort', finish);
          waiters.delete(finish);
          resolve(snapshot());
        }
        const timer = setTimeout(finish, timeout);
        waiters.add(finish);
        signal?.addEventListener('abort', finish, { once: true });
      });
    },
    close() {
      if (!closed) {
        closed = true;
        messages = [];
        for (const finish of waiters) finish();
        closePromise = Promise.resolve().then(() => subscription?.close());
      }
      return closePromise;
    },
  };
}

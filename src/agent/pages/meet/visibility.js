// Location lives only for a foreground search or the nearby permission that
// resulted from it. Never refresh by matching again: that would mint a grant.
export const POSITION_AGE = 30000;
export const REFRESH_MS = 12000;

export function validAreaName(name) {
  return (
    typeof name === 'string' &&
    name.length <= 92 &&
    [...name].length <= 46 &&
    /\p{L}/u.test(name) &&
    /^[\p{L}\p{M} ·-]+$/u.test(name) &&
    name.trim() === name &&
    !/(?:街道|大街|大道|路|巷|街|门牌|号|\b(?:street|road|avenue|lane))$/iu.test(name)
  );
}

export function checkedPosition(p, now, maxAccuracy = 30) {
  const { latitude, longitude, accuracy, timestamp } = p || {};
  if (
    !Number.isFinite(latitude) ||
    Math.abs(latitude) > 90 ||
    !Number.isFinite(longitude) ||
    Math.abs(longitude) > 180
  )
    throw Error('geo_unavailable');
  if (!Number.isFinite(accuracy) || accuracy <= 0 || accuracy > maxAccuracy)
    throw Error('geo_accuracy');
  if (
    !Number.isSafeInteger(timestamp) ||
    timestamp <= 0 ||
    timestamp > now ||
    now - timestamp > POSITION_AGE
  )
    throw Error('geo_stale');
  return { latitude, longitude, accuracy, timestamp };
}

export function createVisibility({ api, clock, onExpire }) {
  const control = new AbortController();
  const { signal } = control;
  let until = 0,
    refresh,
    cutoff,
    round;
  const now = clock.now;
  function close() {
    if (signal.aborted) return;
    control.abort();
    if (refresh != null) clock.clearTimeout(refresh);
    if (cutoff != null) clock.clearTimeout(cutoff);
    // The revocation must not share the cancelled upload's signal.
    try {
      Promise.resolve(api.position({ position: null })).catch(() => {});
    } catch {}
  }
  function fail(error) {
    if (signal.aborted) return;
    close();
    onExpire(error);
  }
  async function publish() {
    const fix = await api.locate(signal);
    if (signal.aborted) throw Error('cancelled');
    const position = checkedPosition(fix?.position, now(), round ? 30 : 1000);
    if (position.accuracy > 30) {
      // A coarse observation can never publish a nearby position or renew
      // consent. Discard the coordinates and keep only a short-lived label.
      if (!validAreaName(fix.place)) throw Error('geo_accuracy');
      return { place: fix.place, timestamp: position.timestamp };
    }
    const body = { position };
    if (validAreaName(fix.place)) body.place = fix.place;
    const reply = await api.position(body, signal);
    if (signal.aborted) throw Error('cancelled');
    if (reply?.ok !== true) throw Error('service');
    checkedPosition(position, now());
    until = position.timestamp + POSITION_AGE + 1;
  }
  function valid() {
    return !signal.aborted && now() < until && (!round || now() < round.expiresAt);
  }
  function maintain(grant) {
    if (signal.aborted) return;
    round = grant;
    if (!valid()) return fail(Error('geo_stale'));
    if (cutoff != null) clock.clearTimeout(cutoff);
    // Recheck the local fix even when the OS or the network never settles.
    cutoff = clock.setTimeout(
      () => fail(Error(now() >= round.expiresAt ? 'expired' : 'geo_stale')),
      Math.max(0, Math.min(until, round.expiresAt) - now()),
    );
    refresh = clock.setTimeout(
      async () => {
        if (!valid()) return fail(Error('geo_stale'));
        try {
          await publish();
          maintain(grant);
        } catch (e) {
          fail(e);
        }
      },
      Math.min(REFRESH_MS, Math.max(1000, until - now() - 8000)),
    );
  }
  return { publish, maintain, valid, close };
}

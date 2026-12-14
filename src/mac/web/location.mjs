import { positionAge, positionError } from './personal-data.mjs';

const endpoint = '/api/nearby/position';
const refresh = 12_000;
const wait = 8_000;
const failures = { 1: 'denied', 2: 'unavailable', 3: 'timeout' };

// Only the click handler calls start(). Timers and late browser callbacks
// belong to this one foreground grant. Never substitute Date.now() for a fix.
export function locationSession({
  api,
  change,
  geo = navigator.geolocation,
  permissions = navigator.permissions,
  visible = () => !document.hidden,
  now = Date.now,
  timers = globalThis,
}) {
  let epoch = 0,
    active = false,
    closed = false,
    mayHaveFix = false;
  let next, expiry, deadline, current, permission, revoking;
  const live = (ticket) => active && ticket === epoch && !closed;
  const announce = (state) => {
    if (!closed) change(state);
  };

  function permissionChanged(event) {
    if (permission?.state === 'denied' && active) void stop('denied');
    // Some browsers reset an explicit grant to "prompt" on revocation.
    // A timer must never re-open that prompt on behalf of the wearer.
    if (event && permission?.state === 'prompt' && active) void stop('revoked');
  }
  function stop(reason = 'withdrawn') {
    if (revoking) return revoking;
    active = false;
    ++epoch;
    for (const task of [next, expiry, deadline]) timers.clearTimeout(task);
    current?.abort();
    current = undefined;
    permission?.removeEventListener?.('change', permissionChanged);
    permission = undefined;
    if (!mayHaveFix) {
      announce(reason);
      return Promise.resolve();
    }
    announce('revoking');
    revoking = (async () => {
      try {
        const result = await api(endpoint, { position: null }, { timeout: 8000, keepalive: true });
        if (result?.ok !== true) throw Error();
        mayHaveFix = false;
        announce(reason);
      } catch {
        announce('uncertain');
      }
    })().finally(() => {
      revoking = undefined;
    });
    return revoking;
  }

  function read(ticket) {
    if (!live(ticket)) return;
    if (!visible()) return void stop('hidden');
    const started = now();
    const controller = (current = new AbortController());
    const valid = () => live(ticket) && controller === current;
    let settled = false;
    function fail(reason) {
      if (!settled && valid()) {
        settled = true;
        void stop(reason);
      }
    }
    async function receive(raw) {
      if (settled || !valid()) return;
      settled = true;
      timers.clearTimeout(deadline);
      if (!visible()) return void stop('hidden');
      const { latitude, longitude, accuracy } = raw?.coords ?? {};
      const timestamp = Number.isFinite(raw?.timestamp) ? Math.floor(raw.timestamp) : null;
      const position = { latitude, longitude, accuracy, timestamp };
      const error = positionError(position, now());
      if (error) return void stop(error);
      try {
        mayHaveFix = true;
        const result = await api(
          endpoint,
          { position },
          { signal: controller.signal, timeout: 5000 },
        );
        if (!valid()) return;
        if (result?.ok !== true) throw Error();
        if (!visible()) return void stop('hidden');
        const until = timestamp + positionAge + 1 - now();
        if (until <= 0) return void stop('stale');
        timers.clearTimeout(expiry);
        expiry = timers.setTimeout(() => {
          if (live(ticket)) void stop('stale');
        }, until);
        next = timers.setTimeout(() => read(ticket), Math.max(0, started + refresh - now()));
        announce('sharing');
      } catch {
        if (valid()) void stop('failed');
      }
    }
    deadline = timers.setTimeout(() => fail('timeout'), wait + 100);
    try {
      geo.getCurrentPosition(receive, (e) => fail(failures[e?.code] || 'unavailable'), {
        enableHighAccuracy: true,
        maximumAge: 0,
        timeout: wait,
      });
    } catch {
      fail('unavailable');
    }
  }
  function start() {
    if (active || closed || revoking || mayHaveFix) return;
    if (!visible()) return announce('hidden');
    if (!geo?.getCurrentPosition) return announce('unavailable');
    const ticket = ++epoch;
    active = true;
    announce('locating');
    read(ticket);
    // Not all browsers expose PermissionStatus. Geolocation denial is also
    // handled through its own error callback on each refresh.
    if (permissions?.query) {
      void Promise.resolve()
        .then(() => permissions.query({ name: 'geolocation' }))
        .then((p) => {
          if (!live(ticket)) return;
          permission = p;
          permission.addEventListener?.('change', permissionChanged);
          permissionChanged();
        })
        .catch(() => {});
    }
  }
  return {
    start,
    stop,
    close() {
      closed = true;
      return stop('hidden');
    },
  };
}

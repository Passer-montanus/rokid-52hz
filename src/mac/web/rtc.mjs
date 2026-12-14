// This module has no SDK import, global microphone or automatic join. Loading
// the real UMD build is possible only on the dedicated Agora receiver origin.
let loading;
export async function loadWebRtc() {
  if (!window.isSecureContext) throw Error('context');
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      const failed = () => {
        clearTimeout(timer);
        script.onload = script.onerror = null;
        script.remove();
        reject(Error('sdk'));
      };
      const timer = setTimeout(failed, 8000);
      script.src = '/agora-sdk.js';
      script.onload = () => {
        clearTimeout(timer);
        if (window.AgoraRTC) resolve(window.AgoraRTC);
        else failed();
      };
      script.onerror = failed;
      document.head.append(script);
    }).catch((error) => {
      loading = undefined;
      throw error;
    });
  }
  return loading;
}
const safely = (fn) => {
  try {
    return fn();
  } catch {}
};
function release(track) {
  safely(() => track?.stop());
  safely(() => track?.close());
}
// R1.3 uses a user account, not the numeric RTC identifier. Preserve the
// exact value for join and renewal. Numeric offline fixtures remain valid.
export function validPeerUid(uid) {
  return typeof uid === 'string'
    ? /^agent-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(uid)
    : Number.isInteger(uid) && uid >= 1 && uid <= 4294967295;
}
function verify(grant) {
  if (
    grant?.mode !== 'agora' ||
    !validPeerUid(grant.uid) ||
    ![grant.appId, grant.channel, grant.token].every((v) => typeof v === 'string' && v.trim()) ||
    grant.connection
  )
    throw Error('grant');
}

// A single use room. The controller keeps permissions fresh, never restarts a
// microphone after disconnect, and drops work that completed after a hangup.
export function voiceRoom({
  mode,
  media,
  allowed,
  update,
  onRemoteLeft,
  load = loadWebRtc,
  timeout = 15000,
}) {
  const controller = new AbortController();
  const signal = controller.signal;
  let client,
    mic,
    remote,
    timer,
    state = {},
    busy = false,
    renewing = false,
    starting = false,
    audioEpoch = 0;
  const remove = [];
  const live = () => !signal.aborted && allowed();
  function publish(patch) {
    if (live()) update((state = { ...state, ...patch }));
  }
  function check() {
    if (!live()) throw Error('expired');
  }
  function watch(source, name, fn) {
    source.on(name, fn);
    remove.push(() => source.off(name, fn));
  }
  function silence() {
    ++audioEpoch;
    safely(() => remote?.stop());
    remote = null;
  }
  function stop() {
    if (signal.aborted) return;
    controller.abort();
    clearTimeout(timer);
    for (const fn of remove.splice(0)) safely(fn);
    silence();
    release(mic);
    mic = null;
    const previous = client;
    client = null;
    return Promise.resolve(safely(() => previous?.leave())).catch(() => {});
  }
  function fail(reason) {
    if (signal.aborted) return;
    void stop();
    update({ phase: 'error', reason });
  }
  function play() {
    if (!live() || !remote) return;
    try {
      publish({ blocked: false });
      const track = remote;
      Promise.resolve(track.play()).catch(() => {
        if (remote === track) publish({ blocked: true });
      });
    } catch {
      publish({ blocked: true });
    }
  }
  function events(sdk, connection, identity) {
    watch(connection, 'user-published', async (user, type) => {
      if (!live() || type !== 'audio' || user.uid === identity.uid) return;
      const ticket = ++audioEpoch;
      try {
        await connection.subscribe(user, 'audio');
        if (!live() || ticket !== audioEpoch) return;
        if (!user.audioTrack) throw Error('subscription');
        if (remote !== user.audioTrack) safely(() => remote?.stop());
        remote = user.audioTrack;
        publish({ subscribed: true });
        play();
      } catch {
        if (ticket === audioEpoch) fail('subscription');
      }
    });
    watch(connection, 'user-unpublished', (_user, type) => {
      if (type !== 'audio') return;
      silence();
      publish({ subscribed: false, blocked: false });
    });
    watch(connection, 'user-left', () => {
      silence();
      if (live() && onRemoteLeft) return onRemoteLeft();
      publish({ subscribed: false, blocked: false });
    });
    watch(connection, 'connection-state-change', (status) => {
      if (['DISCONNECTED', 'RECONNECTING', 'DISCONNECTING'].includes(status)) fail('connection');
    });
    watch(connection, 'token-privilege-will-expire', async () => {
      // A second overlapping request for this room would consume the same
      // renewal slot and turn a successful refresh into a disconnect.
      if (!live() || renewing) return;
      renewing = true;
      try {
        const grant = await media(signal);
        check();
        verify(grant);
        if (['appId', 'channel', 'uid'].some((key) => grant[key] !== identity[key]))
          throw Error('grant');
        await connection.renewToken(grant.token);
      } catch {
        fail('grant');
      } finally {
        renewing = false;
      }
    });
    watch(connection, 'token-privilege-did-expire', () => fail('grant'));
    watch(sdk, 'autoplay-failed', () => {
      if (remote) publish({ blocked: true });
    });
  }
  async function join() {
    if (starting || !live()) return;
    starting = true;
    timer = setTimeout(() => fail('timeout'), timeout);
    publish({ phase: 'joining', muted: false, subscribed: false });
    let stage = 'grant';
    try {
      const grant = await media(signal);
      check();
      if (grant.mode !== mode) throw Error('grant');
      if (mode === 'local') {
        clearTimeout(timer);
        publish({ phase: 'local' });
        return;
      }
      verify(grant);
      stage = 'sdk';
      const sdk = await load();
      check();
      sdk.setLogLevel(4);
      sdk.disableLogUpload();
      const connection = (client = sdk.createClient({ mode: 'rtc', codec: 'vp8' }));
      const { appId, channel, uid } = grant;
      events(sdk, connection, { appId, channel, uid });
      stage = 'permission';
      const track = await sdk.createMicrophoneAudioTrack({ encoderConfig: 'speech_standard' });
      if (!live()) {
        release(track);
        void stop();
        return;
      }
      mic = track;
      watch(track, 'track-ended', () => fail('permission'));
      stage = 'connection';
      await connection.join(appId, channel, grant.token, uid);
      if (!live()) {
        // A pending SDK join can finish even after an earlier leave().
        await Promise.resolve(safely(() => connection.leave())).catch(() => {});
        void stop();
        return;
      }
      stage = 'publish';
      await connection.publish([track]);
      check();
      clearTimeout(timer);
      publish({ phase: 'joined' });
    } catch {
      fail(stage);
    }
  }
  async function mute() {
    if (!live() || busy || !['local', 'joined'].includes(state.phase)) return;
    busy = true;
    const muted = !state.muted;
    try {
      if (mode === 'agora') await mic.setEnabled(!muted);
      if (live()) publish({ muted });
      else void stop();
    } catch {
      fail('permission');
    } finally {
      busy = false;
    }
  }
  return { join, stop, mute, play };
}

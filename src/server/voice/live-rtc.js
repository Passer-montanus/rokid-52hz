import { createRequire } from 'node:module';
import agoraToken from 'agora-token';
import { openRtmHost } from './caption-browser.js';
import { bounded } from '../../agent/lib/agora-aiui/errors.js';

const require = createRequire(import.meta.url);

// This function runs in an isolated local Chrome context with no microphone.
// Only the short-lived account token crosses the Node / RTC boundary.
export async function joinAudioRoom({ appId, channel, uid, botUid, token }) {
  const rtc = globalThis.AgoraRTC;
  rtc.setLogLevel(4);
  rtc.disableLogUpload?.();
  const client = rtc.createClient({ mode: 'rtc', codec: 'vp8' });
  const audio = new AudioContext();
  const destination = audio.createMediaStreamDestination();
  const output = rtc.createCustomAudioTrack({
    mediaStreamTrack: destination.stream.getAudioTracks()[0],
    encoderConfig: 'speech_standard',
  });
  let done = false,
    microphone,
    scheduled = 0,
    inflight = 0;
  const queued = new Set();
  function fail() {
    if (!done) void globalThis.onRoomFailure().catch(() => {});
  }
  function flush() {
    for (const node of queued) {
      try {
        node.stop();
      } catch {}
      node.disconnect();
    }
    queued.clear();
    scheduled = 0;
  }
  globalThis.receiveLivePcm = (value) => {
    if (done) return;
    if (!value) {
      flush();
      return;
    }
    const samples = new Int16Array(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)).buffer);
    if (!samples.length || scheduled - audio.currentTime > 30) throw Error('audio_queue_limit');
    const b = audio.createBuffer(1, samples.length, 24000),
      f = b.getChannelData(0);
    for (let i = 0; i < f.length; i++) f[i] = samples[i] / 32768;
    const node = audio.createBufferSource();
    node.buffer = b;
    node.connect(destination);
    node.onended = () => {
      node.disconnect();
      queued.delete(node);
    };
    queued.add(node);
    if (scheduled < audio.currentTime) scheduled = audio.currentTime + 0.075;
    node.start(scheduled);
    scheduled += b.duration;
  };
  globalThis.leaveLiveRoom = async () => {
    if (done) return;
    done = true;
    microphone?.setAudioFrameCallback(null);
    flush();
    output.stop();
    output.close();
    for (const track of destination.stream.getTracks()) track.stop();
    await Promise.allSettled([client.leave(), audio.close()]);
  };
  // Downsample the single incoming account to 16 kHz mono signed PCM.
  // Fractional windows persist across callbacks (including 44.1 kHz devices).
  let weight = 0,
    sum = 0;
  function frame(buffer) {
    if (done || inflight >= 6) return;
    const src = buffer.getChannelData(0);
    const width = buffer.sampleRate / 16000;
    if (!(width >= 1 && width <= 12)) return fail();
    const pcm = new Int16Array(Math.ceil(src.length / width) + 1);
    let n = 0;
    for (const x of src) {
      let remain = 1;
      while (remain > 1e-8) {
        const amount = Math.min(remain, width - weight);
        sum += x * amount;
        weight += amount;
        remain -= amount;
        if (width - weight < 1e-8) {
          pcm[n++] = Math.max(-32768, Math.min(32767, Math.round((sum / width) * 32768)));
          sum = 0;
          weight = 0;
        }
      }
    }
    if (n) {
      inflight++;
      const bytes = new Uint8Array(pcm.buffer, 0, n * 2);
      const value = btoa(String.fromCharCode(...bytes));
      void globalThis
        .onRoomPcm(value)
        .catch(fail)
        .finally(() => {
          inflight--;
        });
    }
  }
  // A silent WHIP participant can be present before it sends any PCM.
  // Only this room's pre-bound sender can trigger the optional greeting.
  let announced = false;
  function participant(user) {
    if (!done && !announced && user.uid === uid) {
      announced = true;
      void globalThis.onRoomJoined().catch(fail);
    }
  }
  client.on('user-joined', participant);
  client.on('user-published', async (user, type) => {
    participant(user);
    if (done || type !== 'audio' || user.uid !== uid) return;
    try {
      await client.subscribe(user, 'audio');
      if (done) return;
      microphone?.setAudioFrameCallback(null);
      microphone = user.audioTrack;
      microphone.setAudioFrameCallback(frame, 2048);
    } catch {
      fail();
    }
  });
  client.on('user-unpublished', (u, t) => {
    if (u.uid === uid && t === 'audio') {
      microphone?.setAudioFrameCallback(null);
      microphone = undefined;
    }
  });
  client.on('user-left', (u) => {
    if (u.uid === uid) fail();
  });
  client.on('connection-state-change', (state) => {
    if (state === 'DISCONNECTED') fail();
  });
  await audio.resume();
  await client.join(appId, channel, token, botUid);
  for (const user of client.remoteUsers ?? []) participant(user);
  await client.publish(output);
  if (audio.state !== 'running' || client.connectionState !== 'CONNECTED')
    throw Error('room_not_ready');
}

export async function connectLiveRoom({
  appId,
  certificate,
  channel,
  uid,
  botUid,
  maxDurationSeconds,
  executablePath,
  signal,
  onInput,
  onFailure,
}) {
  const lifetime = Math.max(1, Math.min(180, maxDurationSeconds));
  const token = agoraToken.RtcTokenBuilder.buildTokenWithUserAccount(
    appId,
    certificate,
    channel,
    botUid,
    agoraToken.RtcRole.PUBLISHER,
    lifetime,
    lifetime,
  );
  return connectGrantedRoom({
    appId,
    channel,
    uid,
    botUid,
    token,
    executablePath,
    signal,
    onInput,
    onFailure,
  });
}

// A consenting peer uses the short-lived grant issued for its own account.
// Neither this path nor the Web SDK needs the RTC application certificate.
export async function connectGrantedRoom({
  onJoined,
  appId,
  channel,
  uid,
  botUid,
  token,
  executablePath,
  signal,
  onInput,
  onFailure,
}) {
  signal.throwIfAborted();
  const { browser, url } = await openRtmHost(executablePath);
  let page, closing;
  function close() {
    return (closing ??= (async () => {
      signal.removeEventListener('abort', close);
      if (page && !page.isClosed())
        await bounded(() => page.evaluate(() => globalThis.leaveLiveRoom?.()), 800);
      await browser.close().catch(() => {
        browser.process()?.kill();
      });
    })());
  }
  try {
    signal.throwIfAborted();
    signal.addEventListener('abort', close, { once: true });
    page = await browser.newPage();
    const lost = () => {
      if (!closing && !signal.aborted) onFailure();
    };
    page.once('error', lost);
    page.once('close', lost);
    await page.goto(url);
    await page.addScriptTag({ path: require.resolve('agora-rtc-sdk-ng') });
    await page.exposeFunction('onRoomPcm', (value) => {
      if (
        !signal.aborted &&
        page.url() === url + '/' &&
        typeof value === 'string' &&
        value.length <= 8192
      )
        onInput(value);
    });
    await page.exposeFunction('onRoomJoined', () => {
      if (!signal.aborted && page.url() === url + '/') onJoined?.();
    });
    await page.exposeFunction('onRoomFailure', lost);
    await page.evaluate(joinAudioRoom, { appId, channel, uid, botUid, token });
    signal.throwIfAborted();
    return {
      async jpeg(base64, mimeType) {
        signal.throwIfAborted();
        return page.evaluate(
          async (image, type) => {
            const source = new Image();
            source.src = 'data:' + type + ';base64,' + image;
            await source.decode();
            const { naturalWidth: w, naturalHeight: h } = source;
            if (!w || !h || w * h > 36000000) throw Error('invalid_snapshot');
            const scale = Math.min(1, 1024 / Math.max(w, h));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(w * scale));
            canvas.height = Math.max(1, Math.round(h * scale));
            const ctx = canvas.getContext('2d', { alpha: false });
            ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/jpeg', 0.82).split(',')[1];
          },
          base64,
          mimeType,
        );
      },
      async play(value) {
        if (!closing && !signal.aborted)
          await page.evaluate((data) => globalThis.receiveLivePcm(data), value);
      },
      close,
    };
  } catch (e) {
    await close();
    throw e;
  }
}

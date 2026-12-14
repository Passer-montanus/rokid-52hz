import { createRequire } from 'node:module';
import { agoraEndpoint, whipOptions } from '../agent/lib/agora-aiui/agora.js';
const require = createRequire(import.meta.url);

// Runs only in local, isolated media tests. A muted HTML audio element lets
// Chromium pull the remote track into its Web Audio analyser. No mic access.
async function connectMedia({ kind, rtm }) {
  const ctx = new AudioContext();
  await ctx.resume();
  const destination = ctx.createMediaStreamDestination();
  const track = destination.stream.getAudioTracks()[0];
  const stats = { connected: false, subscribed: false, frames: 0, audibleFrames: 0 };
  let pc, client, out, source, analyser;
  const measure = (buffer) => {
    const data = buffer.getChannelData(0);
    let power = 0;
    for (const v of data) power += v * v;
    stats.frames++;
    if (Math.sqrt(power / data.length) > 0.001) stats.audibleFrames++;
  };
  globalThis.getStats = async () => {
    if (client) stats.sendBytes = client.getLocalAudioStats().sendBytes;
    if (pc) {
      for (const r of (await pc.getStats()).values()) {
        if (r.type === 'inbound-rtp' && r.kind === 'audio') {
          stats.bytes = r.bytesReceived;

          stats.packets = r.packetsReceived;
          stats.lost = r.packetsLost;
        }
      }
    }
    return { ...stats };
  };
  globalThis.endMedia = async () => {
    source?.disconnect();
    analyser?.disconnect();
    out?.close();
    track.stop();
    pc?.close();
    await Promise.allSettled([ctx.close(), client?.leave()]);
  };
  globalThis.speakQuestion = (input) => {
    const pcm = new Int16Array(Uint8Array.from(atob(input), (c) => c.charCodeAt(0)).buffer);
    const buf = ctx.createBuffer(1, pcm.length, 24000);
    buf.copyToChannel(
      Float32Array.from(pcm, (v) => v / 32768),
      0,
    );
    const node = ctx.createBufferSource();
    node.connect(destination);
    node.buffer = buf;
    node.start(ctx.currentTime + 0.3);
  };
  if (kind === 'rtc') {
    const rtc = globalThis.AgoraRTC;
    rtc.setLogLevel(4);
    rtc.disableLogUpload?.();
    client = rtc.createClient({ codec: 'vp8', mode: 'rtc' });
    if (globalThis.refreshPeerMedia) {
      client.on('token-privilege-will-expire', async () => {
        try {
          await client.renewToken(await globalThis.refreshPeerMedia());
          stats.renewed = true;
        } catch {
          stats.renewed = false;
        }
      });
    }
    client.on('user-published', async (u, media) => {
      if (media !== 'audio' || u.uid !== rtm.agentUserId) return;
      await client.subscribe(u, 'audio');
      stats.subscribed = true;
      u.audioTrack.setAudioFrameCallback(measure, 2048);
      u.audioTrack.play();
    });
    await client.join(rtm.appId, rtm.channel, rtm.token, rtm.userId);
    out = rtc.createCustomAudioTrack({ mediaStreamTrack: track, encoderConfig: 'speech_standard' });
    await client.publish(out);
    stats.connected = client.connectionState === 'CONNECTED';
    return;
  }
  pc = new RTCPeerConnection({ bundlePolicy: 'max-bundle' });
  pc.addTransceiver(track, { direction: 'sendrecv', streams: [destination.stream] });
  pc.ontrack = (event) => {
    const stream = new MediaStream([event.track]);
    const sink = document.createElement('audio');
    sink.srcObject = stream;
    sink.muted = true;
    document.body.appendChild(sink);
    void sink.play().catch(() => {});
    source = ctx.createMediaStreamSource(stream);
    analyser = ctx.createScriptProcessor(2048, 1, 1);
    analyser.onaudioprocess = (e) => measure(e.inputBuffer);
    source.connect(analyser);
    analyser.connect(ctx.destination);
    stats.subscribed = true;
  };
  pc.onconnectionstatechange = () => {
    stats.connected = pc.connectionState === 'connected';
  };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  for (let i = 0; i < 40 && pc.iceGatheringState !== 'complete'; i++)
    await new Promise((r) => setTimeout(r, 50));
  const sdp = await globalThis.negotiate(pc.localDescription.sdp);
  stats.duplex = sdp.includes('a=sendrecv');
  await pc.setRemoteDescription({ type: 'answer', sdp });
  for (let i = 0; i < 120 && !stats.connected; i++) await new Promise((r) => setTimeout(r, 100));
  if (!stats.connected) throw Error('ice_not_connected');
}

export async function connectTestAudio({ page, host, reservation, transport, result }) {
  let cleanup;
  await page.goto(host.url);
  if (transport === 'rtc') await page.addScriptTag({ path: require.resolve('agora-rtc-sdk-ng') });
  else {
    const endpoint = agoraEndpoint(reservation.whip);
    const authorization = await whipOptions(reservation.whip).authorization();
    let used = false;
    await page.exposeFunction('negotiate', async (sdp) => {
      if (used || page.url() !== host.url + '/' || typeof sdp !== 'string' || sdp.length > 100000)
        throw Error('invalid_offer');
      used = true;
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { authorization, 'Content-Type': 'application/sdp' },
        body: sdp,
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      });
      result.whipStatus = res.status;
      if (!res.ok) throw Error('whip_rejected');
      if (res.headers.get('location')) {
        const target = new URL(res.headers.get('location'), endpoint);
        if (target.origin === new URL(endpoint).origin)
          cleanup = async () =>
            fetch(target, {
              method: 'DELETE',
              headers: { authorization },
              signal: AbortSignal.timeout(3000),
            }).catch(() => {});
      }
      return res.text();
    });
  }

  await page.evaluate(connectMedia, {
    kind: transport,
    rtm: transport === 'rtc' ? reservation.rtm : undefined,
  });
  return cleanup;
}

import { validClip, CLIP_MAX_BYTES } from '../../agent/pages/meet/model.js';

// Playback has no microphone, synthesis, autoplay, prefetch or RTC client.
// Both adapters apply the lens's PCM constraints. Bound the view to the
// actual packet when Node provides a subarray of a larger buffer pool.
export const WAV_LIMIT = CLIP_MAX_BYTES;
export function assertWave(input) {
  const data = input instanceof ArrayBuffer ? new Uint8Array(input) : input;
  if (!(data instanceof Uint8Array) || data.byteLength > WAV_LIMIT) throw Error('invalid_clip');
  const bytes =
    data.byteOffset === 0 && data.byteLength === data.buffer.byteLength
      ? data.buffer
      : data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  try {
    if (!validClip(bytes)) throw Error('invalid_clip');
    const view = new DataView(bytes);
    const size = view.getUint32(24 + view.getUint32(16, true), true);
    return size / view.getUint32(28, true);
  } finally {
    if (bytes !== data.buffer) new Uint8Array(bytes).fill(0);
  }
}

export async function loadClip({ id, clientId }, signal) {
  const response = await fetch('/api/encounter/play', {
    method: 'POST',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', 'X-Jingyu-View': '1' },
    body: JSON.stringify({ id, clientId }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(5500)]),
  });
  if (
    !response.ok ||
    response.headers.get('content-type') !== 'audio/wav' ||
    response.headers.get('cache-control') !== 'no-store' ||
    !(
      Number(response.headers.get('content-length')) > 44 &&
      Number(response.headers.get('content-length')) <= WAV_LIMIT
    )
  ) {
    await response.body?.cancel();
    throw Error('clip_unavailable');
  }
  return response.arrayBuffer();
}

export function clipPlayer({ allowed, load, update, create = () => new Audio(), urls = URL }) {
  let active;
  function stop(reason = 'idle') {
    if (!active) return;
    const { audio, url, controller } = active;
    active = undefined;
    controller.abort();
    if (audio) {
      audio.onended = audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    if (url) urls.revokeObjectURL(url);
    update(reason);
  }
  async function toggle() {
    if (active) {
      stop();
      return;
    }
    if (!allowed()) return;
    const job = (active = { controller: new AbortController() });
    const live = () => active === job && allowed();
    const done = () => {
      if (active === job) stop();
    };
    const fail = () => {
      if (active === job) stop('error');
    };
    update('loading');
    let bytes;
    try {
      bytes = await load(job.controller.signal);
      if (!live()) return done();
      assertWave(bytes);
      const audio = (job.audio = create());
      audio.preload = 'none';
      audio.onended = done;
      audio.onerror = fail;
      job.url = urls.createObjectURL(new Blob([bytes], { type: 'audio/wav' }));
      audio.src = job.url;
      await audio.play();
      if (!live()) return done();
      update('playing');
    } catch {
      fail();
    } finally {
      if (bytes instanceof ArrayBuffer) new Uint8Array(bytes).fill(0);
    }
  }
  return { toggle, stop };
}

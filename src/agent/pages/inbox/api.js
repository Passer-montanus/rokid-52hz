import { validClip } from '../meet/model.js';

// The peer is a separate build/configuration. No role is inferred from a
// launch URL or notification, and sender credentials never enter this port.
export function createInboxApi(
  config,
  fetcher = typeof fetch === 'function' ? fetch : globalThis.fetch,
) {
  if (config?.role !== 'peer' || !config.url || !config.authorization) return null;
  const base = config.url.replace(/\/$/, '') + '/api/encounter';
  async function call(path, body, signal) {
    const headers = { Authorization: config.authorization };
    const options = {
      method: body ? 'POST' : 'GET',
      headers,
      signal,
      timeout: path === '/play' ? 5500 : body ? 9500 : 3200,
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
    };
    if (body) {
      headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    const response = await fetcher(base + path, options);
    if (signal?.aborted) throw Error('cancelled');
    if (!response.ok)
      throw Error([403, 409, 410].includes(response.status) ? 'expired' : 'offline');
    if (path !== '/play') return response.json();
    const bytes = await response.arrayBuffer();
    if (signal?.aborted || !validClip(bytes)) {
      if (bytes?.byteLength) new Uint8Array(bytes).fill(0);
      throw Error('unavailable');
    }
    return bytes;
  }
  return {
    receiving: (enabled, signal) =>
      call('/receiving', enabled === undefined ? undefined : { enabled }, signal),
    read: (signal) => call('', undefined, signal),
    command: (action, id, signal) => call('', { action, id }, signal),
    play: (id, clientId, signal) => call('/play', { id, clientId }, signal),
  };
}

// Single-use, in-memory playback. No speech synthesis, microphone or autoplay.
export function playClip(
  bytes,
  { ended, fail },
  Context = typeof AudioContext === 'function' ? AudioContext : globalThis.AudioContext,
) {
  let context,
    node,
    stopped = false;
  function stop() {
    if (stopped) return;
    stopped = true;
    if (node) {
      node.onended = null;
      try {
        node.stop();
      } catch {}
      try {
        node.disconnect();
      } catch {}
    }
    try {
      Promise.resolve(context?.close()).catch(() => {});
    } catch {}
    try {
      if (bytes?.byteLength) new Uint8Array(bytes).fill(0);
    } catch {}
    context = node = null;
  }
  async function start() {
    try {
      context = new Context();
      await context.resume();
      if (stopped) return;
      const buffer = await context.decodeAudioData(bytes);
      if (stopped) return;
      if (!buffer || !(buffer.duration > 0 && buffer.duration <= 10.001)) throw Error('clip');
      node = context.createBufferSource();
      node.buffer = buffer;
      node.connect(context.destination);
      node.onended = () => {
        if (!stopped) {
          stop();
          ended();
        }
      };
      node.start();
    } catch {
      if (!stopped) {
        stop();
        fail();
      }
    }
  }
  void start();
  return { stop };
}

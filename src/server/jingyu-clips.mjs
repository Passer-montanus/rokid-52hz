import { ServiceError } from './voice/errors.js';

const LIMIT = 2 * 1024 * 1024;
const bad = (status = 422) => new ServiceError(status, 'invalid_clip');

// Uncompressed little-endian PCM only. Validate the actual number of complete
// frames, not a duration, filename or MIME declaration supplied by the sender.
export function validateClip(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 44 || bytes.length > LIMIT) throw bad();
  const tag = (offset) => bytes.toString('latin1', offset, offset + 4);
  const int = (offset) => bytes.readUInt32LE(offset);
  const short = (offset) => bytes.readUInt16LE(offset);
  if (tag(0) !== 'RIFF' || int(4) !== bytes.length - 8 || tag(8) !== 'WAVE' || tag(12) !== 'fmt ')
    throw bad();
  const size = int(16),
    channels = short(22),
    rate = int(24),
    bits = short(34);
  if (
    (size !== 16 && size !== 18) ||
    (size === 18 && short(36) !== 0) ||
    short(20) !== 1 ||
    ![1, 2].includes(channels) ||
    rate < 8000 ||
    rate > 96000 ||
    ![8, 16, 24, 32].includes(bits)
  )
    throw bad();
  const block = (channels * bits) / 8;
  const data = 20 + size;
  if (
    short(32) !== block ||
    int(28) !== block * rate ||
    data + 8 > bytes.length ||
    tag(data) !== 'data'
  )
    throw bad();
  const count = int(data + 4);
  if (
    !count ||
    count % block ||
    count > rate * block * 10 ||
    data + 8 + count + (count % 2) !== bytes.length
  )
    throw bad();
}

// The caller checks the draft and role before starting the stream.
export function readClip(req, signal) {
  if (
    !/^audio\/wav(?:;|$)/i.test(req.headers['content-type'] ?? '') ||
    req.headers['content-encoding']
  )
    throw bad(415);
  const length = Number(req.headers['content-length'] ?? LIMIT);
  if (length > LIMIT) throw bad(413);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const bytes = Buffer.alloc(length);
    let used = 0;
    function data(chunk) {
      const end = used + chunk.length;
      if (end <= length) chunk.copy(bytes, used);
      chunk.fill(0);
      used = end;
      if (used > length) finish(bad(413));
    }
    const end = () => finish();
    const aborted = () => finish(bad(400));
    const stop = () => finish(new ServiceError(409, 'stale_operation'));
    const timer = setTimeout(() => finish(new ServiceError(408, 'clip_timeout')), 5000);
    function finish(error) {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      req.off('data', data).off('end', end).off('error', aborted).off('aborted', aborted);
      if (error) {
        req.pause();
        bytes.fill(0);
        reject(error);
      } else resolve(bytes.subarray(0, used));
    }
    signal.addEventListener('abort', stop, { once: true });
    req.on('data', data).once('end', end).once('error', aborted).once('aborted', aborted);
  });
}

export function writeClip(res, bytes, signal) {
  signal.throwIfAborted();
  return new Promise((resolve) => {
    function done() {
      clearTimeout(timer);
      res.off('close', done).off('finish', done);
      signal.removeEventListener('abort', stop);
      resolve();
    }
    const stop = () => res.destroy();
    const timer = setTimeout(stop, 5000);
    timer.unref();
    signal.addEventListener('abort', stop, { once: true });
    res.once('finish', done).once('close', done);
    res.writeHead(200, {
      'Content-Type': 'audio/wav',
      'Content-Length': bytes.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(bytes);
  });
}

// Never put audio or an attachment URL on a draft DTO, snapshot or RTM frame.
// A private key moves from the writing draft to the confirmed encounter.
export function createClips() {
  let owner, recording, upload, playback;
  let version = 0;
  function clear(key) {
    if (key !== undefined && owner !== key) return;
    version++;
    owner = undefined;
    upload?.abort();
    playback?.abort();
    upload = playback = undefined;
    recording?.fill(0);
    recording = undefined;
  }
  async function attach(key, read, signal, check) {
    if (upload) throw new ServiceError(429, 'busy');
    clear();
    owner = key;
    const job = (upload = new AbortController());
    const gate = AbortSignal.any([signal, job.signal]);
    let data;
    try {
      data = await read(gate);
      check();
      if (gate.aborted || upload !== job) throw new ServiceError(409, 'stale_operation');
      validateClip(data);
      recording = data;
      data = undefined;
      return { ok: true };
    } finally {
      data?.fill(0);
      if (upload === job) upload = undefined;
    }
  }
  function has(key) {
    return owner === key && !!recording;
  }
  async function play(key, send) {
    if (!has(key)) throw new ServiceError(403, 'clip_unavailable');
    if (playback) throw new ServiceError(429, 'busy');
    const job = (playback = new AbortController());
    const copy = Buffer.from(recording);
    const wipe = () => copy.fill(0);
    job.signal.addEventListener('abort', wipe, { once: true });
    try {
      await send(copy, job.signal);
    } finally {
      job.signal.removeEventListener('abort', wipe);
      wipe();
      if (playback === job) playback = undefined;
    }
  }
  return {
    clear,
    attach,
    play,
    has,
    version: (key) => (has(key) ? version : undefined),
    busy: () => !!upload,
    transfer(key, id) {
      if (!has(key)) throw new ServiceError(409, 'clip_unavailable');
      owner = id;
    },
  };
}

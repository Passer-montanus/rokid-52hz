import { matchPhoto } from './matcher.mjs';
import { ServiceError } from './voice/errors.js';

export const IMAGE_LIMIT = 8 * 1024 * 1024;
const TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'application/octet-stream']);

export function imageType(bytes) {
  if (bytes.length < 12) return;
  if (bytes[0] === 255 && bytes[1] === 216) return 'image/jpeg';
  if (bytes.readUInt32BE(0) === 0x89504e47 && bytes.readUInt32BE(4) === 0x0d0a1a0a)
    return 'image/png';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP')
    return 'image/webp';
}

// Authorization, round identity and admission are checked before reading any
// body. A stalled upload must release both the partial image and the frame slot.
function readImage(req, signal) {
  const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (!TYPES.has(type)) throw Error('bad_content_type');
  if (Number(req.headers['content-length']) > IMAGE_LIMIT) throw Error('too_large');
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    function data(chunk) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > IMAGE_LIMIT) finish(Error('too_large'));
    }
    function end() {
      const bytes = Buffer.concat(chunks);
      const format = imageType(bytes);
      if (!format || (type !== 'application/octet-stream' && type !== format)) {
        bytes.fill(0);
        return finish(Error('bad_frame'));
      }
      finish(null, bytes);
    }
    const aborted = () => finish(new ServiceError(400, 'body_aborted'));
    const stop = () => finish(signal.reason);
    function finish(error, bytes) {
      req.off('data', data).off('end', end).off('aborted', aborted).off('error', aborted);
      signal.removeEventListener('abort', stop);
      for (const chunk of chunks) chunk.fill(0);
      if (error) {
        req.pause();
        reject(error);
      } else resolve(bytes);
    }
    req.on('data', data).once('end', end).once('aborted', aborted).once('error', aborted);
    signal.addEventListener('abort', stop, { once: true });
  });
}

// A single absolute deadline includes upload and analysis. A worker that
// finishes after cancellation can never run the next stage or commit a result.
export async function analyzeImage(
  req,
  res,
  { detector, stylist, profile, controller, tracking, checkTrackLease, capture = false },
) {
  const { signal } = controller;
  const timeout = setTimeout(
    () => controller.abort(new ServiceError(504, 'model_timeout')),
    tracking ? 1000 : 9000,
  );
  const disconnect = () => controller.abort(new ServiceError(400, 'body_aborted'));
  res.once('close', disconnect);
  let bytes, cancel;
  try {
    bytes = await readImage(req, signal);
    // Expiry while the body was in flight aborts this exact controller.
    if (tracking) checkTrackLease();
    signal.throwIfAborted();
    const stopped = new Promise((_, reject) => {
      cancel = () => {
        reject(signal.reason);
        detector?.cancel?.(bytes);
        if (!tracking) stylist?.cancel?.(bytes);
      };
      signal.addEventListener('abort', cancel, { once: true });
    });
    const work = tracking
      ? detector.analyze(bytes, 2)
      : matchPhoto({
          bytes,
          detector,
          profile,
          stylist: {
            analyze(data, boxes) {
              signal.throwIfAborted();
              return stylist.analyze(data, boxes, signal);
            },
          },
        });
    const result = await Promise.race([work, stopped]);
    signal.throwIfAborted();
    // Only the successful personal first frame gets a private, separately owned
    // copy. Workers and all tracking uploads still lose their buffers below.
    if (capture && !tracking && result.view?.state === 'found')
      return { ...result, snapshot: Buffer.from(bytes) };
    return result;
  } finally {
    clearTimeout(timeout);
    res.off('close', disconnect);
    if (cancel) signal.removeEventListener('abort', cancel);
    bytes?.fill(0);
  }
}

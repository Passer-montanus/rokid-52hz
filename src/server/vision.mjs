import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

const binary = fileURLToPath(new URL('../.private/people', import.meta.url));
export function createDetector(executable = binary) {
  let child,
    pending,
    closed = false;
  function boot() {
    const worker = spawn(executable, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    child = worker;
    const lines = createInterface({ input: worker.stdout });
    const fail = () => {
      if (child !== worker) return;
      child = null;
      lines.close();
      if (pending) pending.finish(new Error('model_unavailable'));
      worker.kill();
    };
    worker.on('error', fail);
    worker.on('exit', fail);
    worker.stdin.on('error', fail);
    lines.on('line', (line) => {
      if (child !== worker || !pending) return;
      try {
        const body = JSON.parse(line);
        if (body.error || !Array.isArray(body.boxes) || !(body.w > 0 && body.h > 0))
          throw Error('bad_frame');
        pending.finish(null, body);
      } catch {
        pending.finish(new Error('bad_frame'));
      }
    });
    return worker;
  }
  function analyze(bytes, mode = 15) {
    if (closed || pending) return Promise.reject(new Error(closed ? 'model_closed' : 'model_busy'));
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 8388608)
      return Promise.reject(new Error('bad_frame'));
    const worker = child || boot();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => {
          if (child === worker) {
            child = null;
            worker.kill();
          }
          finish(new Error('model_timeout'));
        },
        mode === 32 || mode === 33 ? 30000 : 8000,
      );
      function finish(err, value) {
        if (pending?.finish !== finish) return;
        clearTimeout(timeout);
        pending = null;
        if (err) reject(err);
        else resolve(value);
      }
      pending = { finish, bytes };
      const header = Buffer.alloc(5);
      header.writeUInt32BE(bytes.length);
      header[4] = mode;
      worker.stdin.write(header);
      worker.stdin.write(bytes);
    });
  }
  // The pipe protocol has no request IDs. Retire this worker on cancellation
  // so a late line can never complete the next camera frame.
  function cancel(bytes) {
    if (!pending || pending.bytes !== bytes) return;
    const worker = child;
    child = null;
    pending.finish(new Error('model_cancelled'));
    worker?.kill();
  }
  function neutralFrame() {
    // A neutral 640x480 PPM primes the compiled models without opening a camera.
    const pixels = Buffer.alloc(640 * 480 * 3, 54);
    return Buffer.concat([Buffer.from('P6\n640 480\n255\n'), pixels]);
  }
  async function warmup() {
    const answer = await analyze(neutralFrame());
    return { ms: answer.ms, people: answer.boxes.length, segmentation: !!answer.mask };
  }
  function close() {
    closed = true;
    if (pending) pending.finish(new Error('model_closed'));
    child?.stdin.end();
    child?.kill();
    child = null;
  }
  async function readText(bytes, signal) {
    signal?.throwIfAborted();
    const stop = () => cancel(bytes);
    signal?.addEventListener('abort', stop, { once: true });
    try {
      const { lines } = await analyze(bytes, 32);
      if (!Array.isArray(lines) || !lines.every((s) => typeof s === 'string'))
        throw Error('text_unavailable');
      return [...lines.join('\n').trim()].slice(0, 1800).join('');
    } finally {
      signal?.removeEventListener('abort', stop);
    }
  }
  async function warmupText() {
    // A blank frame may leave the character model unloaded. Validate actual
    // glyphs in the dedicated local probe and retire a failed Vision worker.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { lines } = await analyze(Buffer.from([1]), 33);
        if (Array.isArray(lines) && lines.some((line) => line.includes('2026'))) return true;
      } catch (e) {
        if (closed || e.message === 'model_busy') throw e;
      }
      const failed = child;
      child = null;
      failed?.kill();
    }
    return false;
  }
  return { analyze, warmup, cancel, close, readText, warmupText };
}

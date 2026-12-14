import { execFile } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { fileURLToPath } from 'node:url';

const path = (file) => fileURLToPath(new URL('../../' + file, import.meta.url));
const runtime = path('.private/python/bin/python');
const entry = path('native/transcribe.py');
const unavailable = () => Error('speech_recognition_unavailable');

export function localRecognizer() {
  accessSync(runtime, constants.X_OK);
  for (const file of [
    entry,
    path('.private/asr/model.int8.onnx'),
    path('.private/asr/tokens.txt'),
    path('.private/asr/runtime/sherpa_onnx/__init__.py'),
  ])
    accessSync(file, constants.R_OK);
  return function recognize(pcm, signal) {
    return new Promise((resolve, reject) => {
      if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2 || pcm.length > 27 * 32000)
        return reject(unavailable());
      signal.throwIfAborted();
      const task = execFile(
        runtime,
        ['-I', '-B', entry],
        {
          env: { LANG: 'en_US.UTF-8' },
          signal,
          timeout: 7000,
          maxBuffer: 16384,
          encoding: 'utf8',
        },
        (error, text) => {
          if (error || text.length > 2000) return reject(unavailable());
          resolve(text.trim());
        },
      );
      task.stdin.on('error', () => reject(unavailable()));
      task.stdin.end(pcm);
    });
  };
}

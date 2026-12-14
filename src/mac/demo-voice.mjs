import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { assertWave } from './web/recording.mjs';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('./demo-voice.swift', import.meta.url));
const fingerprint = (bytes) => createHash('sha256').update(bytes).digest('hex');

function pcmWave(pcm) {
  const wav = Buffer.alloc(pcm.length + 44);
  wav.write('RIFF');
  wav.writeUInt32LE(pcm.length + 36, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);
  assertWave(wav);
  return wav;
}

// Only a locally generated fixture may cross the simulated upload gateway.
// The application retains fingerprints, never the audio, for this one round.
export function demoVoice() {
  const known = new Map();
  let busy = false;
  function expire() {
    for (const [key, until] of known) if (until <= Date.now()) known.delete(key);
  }
  return {
    async sample(signal) {
      if (busy || process.platform !== 'darwin') throw Error('fixture_unavailable');
      busy = true;
      const opts = {
        encoding: 'buffer',
        timeout: 9500,
        maxBuffer: 320000,
        signal,
        env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME },
      };
      try {
        // Check the toolchain first. Do not trigger a developer tools install.
        await execute('/usr/bin/xcode-select', ['--print-path'], opts);
        const { stdout } = await execute('/usr/bin/swift', [script], opts);
        try {
          const wav = pcmWave(stdout);
          expire();
          if (known.size >= 10) known.delete(known.keys().next().value);
          known.set(fingerprint(wav), Date.now() + 90000);
          return wav;
        } finally {
          stdout.fill(0);
        }
      } finally {
        busy = false;
      }
    },
    generated(bytes) {
      expire();
      return known.has(fingerprint(bytes));
    },
  };
}

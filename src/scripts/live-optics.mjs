// Optional local Vision acceptance run. No saved profile, media, account or server.
// Keep the common scoring and tracking paths: a box alone never counts as success.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDetector } from '../server/vision.mjs';
import { createPublicReplayProfile } from '../server/whale-personal.mjs';
import { matchPhoto } from '../server/matcher.mjs';
import { trackWhale } from '../server/whale-tracking.mjs';
import { scanHint } from './live-lan.mjs';
import { publicSamples } from './live-public.mjs';
import { calibrationImage } from './live-vision.mjs';

if (process.argv.length !== 2) throw Error('no_arguments');
const sample = await calibrationImage(
  new URL('../../.private/calibration-astronaut.png', import.meta.url),
);
const chart = execFileSync(
  '/usr/bin/swift',
  [fileURLToPath(new URL('live-optics.swift', import.meta.url))],
  { input: sample, maxBuffer: 4 * 1024 * 1024, timeout: 30000 },
);
const profile = createPublicReplayProfile({
  days: (await publicSamples()).sender,
}).matchingProfile();
const detector = createDetector();
const results = [];
try {
  let pos = 0,
    leftTarget;
  while (pos < chart.length) {
    const side = chart.readUInt32BE(pos);
    const size = chart.readUInt32BE(pos + 4);
    pos += 8;
    assert.ok(size > 0 && size <= chart.length - pos);
    const bytes = chart.subarray(pos, pos + size);
    pos += size;
    const scene = await detector.analyze(bytes, 31);
    const { view } = await matchPhoto({ detector: { analyze: () => scene }, bytes, profile });
    const state = view.state;
    const tracked = !!(state === 'found' && trackWhale(view, await detector.analyze(bytes, 2)));
    const offset = results.length === 12 ? -150 : results.length === 13 ? 150 : 0;
    if (offset < 0) leftTarget = view;
    if (offset > 0 || !side)
      assert.equal(trackWhale(leftTarget, await detector.analyze(bytes, 2)), null);
    results.push({ side, offset, state, tracked, score: view.score, hint: scanHint(scene) });
    if (side >= 144) {
      assert.equal(state, 'found', 'marker ' + side + ' offset ' + offset);
      assert.equal(tracked, true, 'track ' + side + ' offset ' + offset);
      assert.ok(view.score > 75 && view.appliedThreshold === 75);
    } else assert.equal(state, 'empty');
  }
  assert.equal(results.length, 17);
  assert.deepEqual(
    results.slice(-3).map((r) => r.hint),
    ['too_dark', 'low_contrast', 'too_bright'],
  );
  console.log(
    JSON.stringify({ source: 'public-calibration', cloud: false, device: false, results }),
  );
} finally {
  detector.close();
  chart.fill(0);
  sample.fill(0);
}

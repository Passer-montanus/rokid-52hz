import { createWhaleProfile } from '../server/whale-profile.mjs';
import { formProfile } from '../server/profile.mjs';
import { sceneOf, decodeShot, dynamic } from './web/scenes.mjs';
import { setTimeout as wait } from 'node:timers/promises';

// Independent stills on the existing 192-column grid. No subject identifiers,
// movement model, or connection between these locations and the bound peer.
// Each tuple specifies centre, score penalty and an optional visibility cue.
const layouts = {
  group: [
    [39, 8],
    [96, 4],
    [153, 16],
  ],
  threshold: [[96, 10]],
  margin: [[96, 19]],
  ambiguous: [
    [91, 4],
    [101, 8],
  ],
  near: [
    [69, 4],
    [123, 19],
  ],
  crossing: [
    [86, 4],
    [106, 19],
  ],
  swapped: [
    [123, 4],
    [69, 19],
  ],
  covered: [
    [76, 4, 'occluded'],
    [72, 19],
  ],
  departed: [[69, 19]],
  turned: [
    [69, 4, 'turned'],
    [123, 19],
  ],
};

// Each request independently builds the geometry of one 960x540 frame.
// The service, not the fixture, must decide whether continuity is credible.
function people(scene, seq) {
  if (layouts[scene]) return layouts[scene];
  if (scene === 'approaching') {
    const step = Math.min(64, seq * 2);
    return [
      [60 + step, 4],
      [132 - step, 8],
    ];
  }
  if (seq >= 10) {
    if (scene === 'leaving') return [[159, 19]];
    if (scene === 'obscured') return [[98, 4, 'hidden']];
    if (scene === 'turning') return [[31, 4, 'turned']];
  }
  const x = 96 + Math.round(23 * Math.sin(seq * 0.12));
  return [[x, 4]];
}

// Only the detector and style estimates are synthetic. The public APIs, consent
// checks, profile, matching, contour extraction and threshold run unmodified.
export function createSimulation({ now, seed, file, initialBandDays, recognitionMs = 0 } = {}) {
  const whale = createWhaleProfile({ now, seed, file, initialBandDays });
  const base = formProfile({ source: 'demo', days: [{ heartRateBpm: 66, sleepHours: 7.5 }] });
  const profile = () => base;
  const rules = () => whale.matchingProfile(base);
  const lifetime = new AbortController();
  const waiting = new WeakMap();
  const detector = {
    async analyze(bytes, mode) {
      const { scene, seq } = decodeShot(bytes);
      // A synthetic detector has no inference work. Budget a short interval
      // for observing the lens's actual crop hints and search animation.
      const latency =
        scene === 'stalled' && seq === 6
          ? 2000
          : dynamic(scene)
            ? Math.min(recognitionMs, seq ? 24 : 115)
            : recognitionMs;
      if (latency) {
        const job = new AbortController();
        waiting.set(bytes, job);
        try {
          await wait(latency, undefined, {
            signal: AbortSignal.any([job.signal, lifetime.signal]),
          });
        } finally {
          waiting.delete(bytes);
        }
      }
      if (scene === 'timeout') throw Error('model_timeout');
      const frame = {
        w: 960,
        h: 540,
        faces: [],
        poses: [],
        boxes: [],
        mask: Array.from({ length: 108 }, () => []),
        instances: Array.from({ length: 108 }, () => []),
      };
      if (scene === 'empty') return frame;
      const target = mode === 2 ? null : rules().target;
      for (const [i, [x, penalty, cue]] of people(scene, seq).entries()) {
        const cx = x / 192,
          w = 16 / 192,
          y = 16 / 108,
          h = 18 / 108;
        frame.boxes.push([cx - 0.125, 0.08, 0.25, 0.87, cue === 'hidden' ? 0.15 : 0.99]);
        if (target) {
          const span = w * target.shoulderSpan;
          const dx = (span * Math.cos(target.shoulderTilt)) / 2;
          const dy = (span * Math.sin(target.shoulderTilt) * frame.w) / frame.h / 2;
          frame.faces.push({
            rect: [cx - w / 2, y, w, h],
            pixels: 80 + i,
            confidence: cue === 'occluded' ? 0.25 : 0.99,
            yaw: cue === 'turned' ? 1.3 : 0,
            jaw: target.jaw,
            length: target.faceLength + penalty / 36,
          });
          frame.poses.push([
            [1, cx - dx, y + 1.43 * h - dy, 0.99],
            [2, cx + dx, y + 1.43 * h + dy, 0.99],
          ]);
        }
        for (let row = 14; row <= 100; row++) {
          if (cue === 'hidden' && row < 78) continue;
          const half =
            row < 34
              ? Math.max(4, Math.round(9 * Math.sqrt(1 - ((row - 24) / 10) ** 2)))
              : row < 38
                ? 5
                : row < 45
                  ? 8 + (row - 38) * 2
                  : row < 70
                    ? 21
                    : 18;
          const spans =
            row >= 80
              ? [
                  [x - 14, x - 2],
                  [x + 2, x + 14],
                ]
              : [[x - half, x + half]];
          for (const [a, b] of spans) {
            frame.instances[row].push(a, b, i + 1);
          }
        }
      }
      // Composite nearer spans over the farther person. Reconstruct sorted,
      // nonoverlapping foreground and instance runs even at a crossing.
      frame.instances.forEach((spans, y) => {
        const row = new Uint8Array(192);
        for (let i = 0; i < spans.length; i += 3) row.fill(spans[i + 2], spans[i], spans[i + 1]);
        const runs = (frame.instances[y] = []);
        let start = 0;
        for (let x = 0; x <= row.length; x++) {
          const before = row[x - 1] || 0,
            after = row[x] || 0;
          if (before === after) continue;
          if (!before || !after) frame.mask[y].push(x);
          if (before) runs.push(start, x, before);
          start = x;
        }
      });
      if (scene === 'ambiguous') delete frame.instances;
      return frame;
    },
    cancel(bytes) {
      waiting.get(bytes)?.abort();
    },
    close() {
      lifetime.abort();
    },
  };
  const stylist = {
    analyze(bytes, crops) {
      sceneOf(bytes);
      const { target, preference } = rules();
      return crops.map(() => [
        preference === 'masculine' ? -0.05 : 0.05,
        Math.log(target.relaxed / (1 - target.relaxed)) / 55,
      ]);
    },
    close() {},
  };
  return { whale, profile, detector, stylist };
}

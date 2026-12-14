import { timestamp, utcDay } from './whale-samples.mjs';
import { DAY, DAYS, MIN_DAYS } from './whale-wearable.mjs';
import { createStageWearable, readStageSignal } from './whale-stage-wearable.mjs';

const valid = (n, min, max) => Number.isFinite(n) && n >= min && n <= max;
const steps = (value) => Number.isInteger(value) && valid(value, 0, 100_000);
const hz = (value) => valid(value, 0.01, 150);

// Only the aggregate goes on the wire. Require the last completed day's
// three independent observations to agree with the summary. Never infer a
// missing value from the other two or splice an older date onto a new one.
function summary({ days, portrait: p }, at) {
  if (
    !p ||
    !Array.isArray(days) ||
    !Number.isInteger(p.days) ||
    !valid(p.days, MIN_DAYS, DAYS) ||
    p.days !== days.length ||
    p.band?.days !== p.days ||
    p.band.maxDays !== DAYS ||
    !valid(p.sleepHours, 0, 24) ||
    !valid(p.restingBpm, 30, 150) ||
    !Array.isArray(p.historyHz) ||
    !valid(p.historyHz.length, 1, 30)
  )
    return null;
  const today = utcDay(at);
  for (const [i, row] of days.entries()) {
    if (
      !timestamp(row?.at) ||
      utcDay(row.at) !== today - days.length + i ||
      !valid(row.sleepHours, 0, 24) ||
      !valid(row.restingBpm, 30, 150) ||
      !steps(row.steps)
    )
      return null;
  }
  const historyHz = [];
  for (const point of p.historyHz) {
    const { at: date, lowHz, frequencyHz, highHz } = point ?? {};
    if (
      !timestamp(date) ||
      date % DAY !== 0 ||
      utcDay(date) >= today ||
      date <= (historyHz.at(-1)?.at ?? -1) ||
      !hz(lowHz) ||
      !hz(frequencyHz) ||
      !hz(highHz) ||
      lowHz >= highHz ||
      frequencyHz < lowHz ||
      frequencyHz > highHz
    )
      return null;
    historyHz.push({ at: date, lowHz, frequencyHz, highHz });
  }
  const last = historyHz.at(-1);
  if (
    utcDay(last.at) !== today - 1 ||
    last.frequencyHz !== p.frequencyHz ||
    last.lowHz !== p.band.lowHz ||
    last.highHz !== p.band.highHz
  )
    return null;
  const { days: count, sleepHours, restingBpm, frequencyHz } = p;
  const { lowHz, highHz } = p.band;
  return {
    days: count,
    sleepHours,
    restingBpm,
    frequencyHz,
    band: { lowHz, highHz, days: count, maxDays: DAYS },
    trendHz: historyHz.slice(-7).map((row) => row.frequencyHz),
    historyHz,
  };
}

function pulse({ windows, sampledAt, live }, at) {
  const missing = { windows: [], sampledAt: null, live: null };
  if (!timestamp(sampledAt) || sampledAt > at) return missing;
  if (!live || at - sampledAt >= 15_000 || utcDay(at) !== utcDay(sampledAt))
    return { ...missing, sampledAt };
  if (!Array.isArray(windows) || windows.length > 4096) return missing;
  let previous = -1;
  for (const row of windows) {
    if (
      !timestamp(row?.at) ||
      row.at <= previous ||
      row.at > sampledAt ||
      typeof row.active !== 'boolean' ||
      !valid(row.heartRateBpm, 25, 250) ||
      !steps(row.steps)
    )
      return missing;
    previous = row.at;
  }
  const last = windows.at(-1);
  if (
    last?.at !== sampledAt ||
    last.heartRateBpm !== live.heartRateBpm ||
    last.steps !== live.steps
  )
    return missing;
  // A current pulse can be displayed without a full motion history. It must
  // not provide a resting response if part of the quiet window is missing.
  return {
    windows: windows[0].at <= at - 120_000 ? windows : [],
    sampledAt,
    live: { heartRateBpm: live.heartRateBpm, steps: live.steps },
  };
}

export function createStageDevice({
  role,
  now,
  startAt,
  lan = false,
  stream = createStageWearable({ role, now, startAt }),
}) {
  const glasses = role === 'sender' && lan;
  return {
    role,
    glasses,
    setFrequencyHz: (value) => stream.setFrequencyHz(value),
    read(at) {
      try {
        const raw = stream.read(at);
        const portrait = summary(raw, at);
        const { windows, sampledAt, live } = pulse(raw, at);
        const samples = { days: portrait ? raw.days : [], windows, moments: [] };
        const signal = readStageSignal({ ...samples, portrait, sampledAt }, at);
        // The 1.0.7 lens rejects even a millisecond ahead of its clock.
        // Pick a completed, still-fresh tick for display only. Keep the real
        // timestamp with both values, and never borrow yesterday's steps.
        if (glasses && live) {
          const tick = windows.findLast(
            (row) => row.at <= at - 4500 && at - row.at < 15000 && utcDay(row.at) === utcDay(at),
          );
          if (tick)
            return {
              portrait,
              sampledAt: tick.at,
              live: { heartRateBpm: tick.heartRateBpm, steps: tick.steps },
              signal,
              samples,
            };
        }
        return { portrait, sampledAt, live, signal, samples };
      } catch {
        // Device availability is independent of the profile and its write receipt.
        return { portrait: null, sampledAt: null, live: null, signal: null };
      }
    },
  };
}

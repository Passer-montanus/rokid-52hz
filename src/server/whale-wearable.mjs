import { createHash } from 'node:crypto';
import { formProfile } from './profile.mjs';

export const DAY = 86_400_000;
const INTERVAL = 5_000;
export const MIN_DAYS = 7;
export const DAYS = 28;
const TREND = 7;
const round = (n, places) => Number(n.toFixed(places));

function utcDay(time) {
  if (!Number.isSafeInteger(time)) throw new TypeError('invalid_clock');
  return Math.floor(time / DAY);
}

export function bandStartDay(time, initialBandDays = MIN_DAYS) {
  if (!Number.isInteger(initialBandDays) || initialBandDays < MIN_DAYS || initialBandDays > DAYS) {
    throw new RangeError('invalid_band_days');
  }
  // UTC day of the first completed sample. No daily counter or write on refresh.
  return utcDay(time) - initialBandDays;
}

function variance(values) {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
}

// Game range around the existing portrait. Use completed days only.
// More days reduce the first term, while a volatile last week can still widen the band.
export function frequencyBand(centerHz, dailyHz) {
  if (!Number.isFinite(centerHz) || !Array.isArray(dailyHz)) return null;
  const values = dailyHz.slice(-DAYS).filter((v) => Number.isFinite(v) && v > 0);
  const days = values.length;
  if (days < MIN_DAYS) return null;
  const recentVariance = variance(values.slice(-MIN_DAYS));
  const halfWidth = Math.sqrt((4 * (1 + variance(values))) / days + recentVariance / 4);
  const lowHz = round(centerHz - halfWidth, 1);
  const highHz = round(centerHz + halfWidth, 1);
  if (!(lowHz > 0 && lowHz < highHz && Number.isFinite(highHz))) return null;
  return { lowHz, highHz, days, maxDays: DAYS };
}

// Game scale only. A 7-hour, 65-bpm, 8000-step average centers on 52 Hz.
export function frequency(sleepHours, restingBpm, steps) {
  return round(52 + 1.6 * (sleepHours - 7) - 0.12 * (restingBpm - 65) + (steps - 8000) / 2500, 2);
}

// Each draw has its own key. Polling, restarting or rewinding the clock cannot
// change another sample. UTC days make the same simulation portable across Macs.
export function createWearable(seed, startDay) {
  const key = createHash('sha256').update(seed);
  const draw = (label) =>
    key
      .copy()
      .update('\0' + label)
      .digest()
      .readUInt32BE() /
    2 ** 32;
  const sleep = 6 + draw('sleep') * 2.5;
  const resting = 55 + draw('rest') * 20;
  const steps = 5_000 + draw('steps') * 7_000;

  function sampleDay(day) {
    return {
      sleepHours: round(sleep + 1.6 * (draw('sleep/' + day) - 0.5), 1),
      heartRateBpm: Math.round(resting + 8 * (draw('rest/' + day) - 0.5)),
      steps: Math.round(steps + 4_000 * (draw('steps/' + day) - 0.5)),
    };
  }

  function summarize(days) {
    const mean = (field) => days.reduce((sum, d) => sum + d[field], 0) / days.length;
    const sleepHours = round(mean('sleepHours'), 2);
    const restingBpm = round(mean('heartRateBpm'), 1);
    return {
      sleepHours,
      restingBpm,
      frequencyHz: frequency(sleepHours, restingBpm, mean('steps')),
    };
  }

  function history(today) {
    // Seven overlapping 28-day windows, all ending before today's live sample.
    const count = DAYS + TREND - 1;
    const samples = Array.from({ length: count }, (_, i) => sampleDay(today - count + i));
    const windows = Array.from({ length: TREND }, (_, i) => summarize(samples.slice(i, i + DAYS)));
    const recent = samples.slice(-DAYS);
    const validDays = Math.max(0, Math.min(DAYS, today - startDay));
    const dailyHz = recent
      .slice(DAYS - validDays)
      .map((d) => frequency(d.sleepHours, d.heartRateBpm, d.steps));
    const portrait = windows.at(-1);
    return {
      today,
      current: sampleDay(today),
      portrait: {
        ...portrait,
        days: DAYS,
        trendHz: windows.map((w) => w.frequencyHz),
        band: frequencyBand(portrait.frequencyHz, dailyHz),
      },
      // Reuse the existing rule's sleep and pulse inputs, never the current heartbeat.
      profile: formProfile({ days: recent }),
    };
  }

  let cached;
  function forDay(sampledAt) {
    const today = utcDay(sampledAt);
    if (cached?.today !== today) cached = history(today);
    return cached;
  }

  function read(sampledAt) {
    const { today, current, portrait } = forDay(sampledAt);
    const tick = Math.floor(sampledAt / INTERVAL);
    const hour = ((tick * INTERVAL - today * DAY) / DAY) * 24;
    // Quiet overnight, with most of the day's steps accumulated from 06:00 to 22:00.
    const active = Math.max(0, Math.min(1, (hour - 6) / 16));
    const progress = 0.04 * (hour / 24) + 0.96 * active;
    const movement = hour < 6 || hour >= 22 ? 2 : 14 + 7 * Math.sin(hour * 1.7);
    const pulse = current.heartRateBpm + movement + 9 * (draw('pulse/' + tick) - 0.5);
    return {
      live: { heartRateBpm: Math.round(pulse), steps: Math.floor(progress * current.steps) },
      portrait: structuredClone(portrait),
    };
  }

  function matchingProfile(sampledAt) {
    const { profile, portrait } = forDay(sampledAt);
    return { ...structuredClone(profile), frequencyHz: portrait.frequencyHz };
  }

  return { read, matchingProfile };
}

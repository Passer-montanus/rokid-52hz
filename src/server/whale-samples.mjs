import { isDeepStrictEqual } from 'node:util';
import { DAY, DAYS, MIN_DAYS } from './whale-wearable.mjs';

const sources = ['device', 'provided', 'manual'];
const limits = { days: DAYS, windows: 4096, moments: 256 };
const invalid = () => new TypeError('invalid_ingest');
const between = (n, low, high) => Number.isFinite(n) && n >= low && n <= high;
const stepCount = (n) => Number.isInteger(n) && between(n, 0, 100_000);
export const utcDay = (at) => Math.floor(at / DAY);
export const timestamp = (at) => Number.isSafeInteger(at) && between(at, 0, 8.64e15);

// Check descriptors before reading values. A nested accessor, unknown key or
// free-text note must never get copied into the wearable/feedback store.
export function fields(obj, allowed) {
  return (
    !!obj &&
    typeof obj === 'object' &&
    [null, Object.prototype].includes(Object.getPrototypeOf(obj)) &&
    Reflect.ownKeys(obj).every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(obj, key);
      return allowed.includes(key) && descriptor.enumerable && descriptor.value !== undefined;
    })
  );
}

function label(features) {
  if (
    !fields(features, ['posture', 'outline']) ||
    !['level', 'tilted', null].includes(features.posture) ||
    !['compact', 'medium', 'broad'].includes(features.outline)
  )
    throw invalid();
  return { posture: features.posture, outline: features.outline };
}

function validDay({ restingBpm, sleepHours, steps }) {
  return between(restingBpm, 30, 150) && between(sleepHours, 0, 24) && stepCount(steps);
}

// The sample is an explicit, immutable constructor input. Never send it
// through the wearable import path or invent a missing date between rows.
export function publicTimeline(rows) {
  const bad = () => new TypeError('invalid_public_replay');
  if (!Array.isArray(rows) || rows.length < MIN_DAYS || rows.length > DAYS) throw bad();
  const timeline = [];
  for (let i = 0; i < rows.length; i++) {
    const row = Object.getOwnPropertyDescriptor(rows, i)?.value;
    if (!fields(row, ['date', 'restingBpm', 'sleepHours', 'steps']) || !validDay(row)) throw bad();
    const { date, restingBpm, sleepHours, steps } = row;
    if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw bad();
    const at = Date.parse(date + 'T00:00:00Z');
    if (
      !Number.isFinite(at) ||
      new Date(at).toISOString().slice(0, 10) !== date ||
      (i && at <= timeline[i - 1].at)
    )
      throw bad();
    timeline.push({ at, restingBpm, sleepHours, steps });
  }
  const last = timeline.at(-1).at;
  if (last - timeline[0].at >= DAYS * DAY) throw bad();
  return (now) => {
    const shift = (utcDay(now) - 1) * DAY - last;
    return timeline.map((row) => ({ ...row, at: row.at + shift }));
  };
}

function cleanRow(kind, row, source, now) {
  const keys = {
    days: ['source', 'at', 'restingBpm', 'sleepHours', 'steps'],
    windows: ['source', 'at', 'active', 'heartRateBpm', 'steps'],
    moments: ['source', 'at', 'liked', 'features'],
  };
  if (!fields(row, keys[kind])) throw invalid();
  const { at } = row;
  if (Object.hasOwn(row, 'source')) source = row.source;
  if (!timestamp(at) || at > now || !sources.includes(source)) throw invalid();
  if (kind === 'days') {
    const { restingBpm, sleepHours, steps } = row;
    if (utcDay(at) >= utcDay(now) || !validDay(row)) throw invalid();
    return { at, source, restingBpm, sleepHours, steps };
  }
  if (kind === 'windows') {
    const { active, heartRateBpm, steps } = row;
    if (
      typeof active !== 'boolean' ||
      !between(heartRateBpm, 25, 250) ||
      (steps !== undefined && !stepCount(steps))
    )
      throw invalid();
    return { at, source, active, heartRateBpm, ...(steps === undefined ? {} : { steps }) };
  }
  // Only the wearer can label a moment, even in a batch of device readings.
  if (typeof row.liked !== 'boolean' || row.source === 'device') throw invalid();
  return { at, source: 'manual', liked: row.liked, features: label(row.features) };
}

export function retainedSamples(data, now) {
  const start = (utcDay(now) - DAYS) * DAY;
  const recent = ({ at }) => at >= start;
  return {
    days: data.days.filter(recent),
    windows: data.windows.filter(recent),
    moments: data.moments.filter(recent),
  };
}

// A temporarily rewound clock must not expose later data or delete it on a
// settings change. Re-reading after the clock recovers restores those rows.
export function recentSamples(data, now) {
  const { days, windows, moments } = retainedSamples(data, now);
  const observed = (row) => row.at <= now;
  return {
    days: days.filter((row) => utcDay(row.at) < utcDay(now)),
    windows: windows.filter(observed),
    moments: moments.filter(observed),
  };
}

// One summary per completed UTC day, one pulse and one label per instant.
// Reject inconsistent duplicates atomically, including conflicts within a batch.
export function mergeSamples(data, batch, now, { loading = false, correcting = false } = {}) {
  const kinds = Object.keys(limits);
  if (
    !fields(batch, ['source', ...kinds]) ||
    (Object.hasOwn(batch, 'source') && !sources.includes(batch.source))
  )
    throw invalid();
  const result = {};
  const start = (utcDay(now) - DAYS) * DAY;
  let received = false;
  for (const kind of kinds) {
    const key = ({ at }) => (kind === 'days' ? utcDay(at) : at);
    const rows = Object.hasOwn(batch, kind) ? batch[kind] : [];
    if (!Array.isArray(rows) || rows.length > (loading ? limits[kind] : 8192)) throw invalid();
    const map = new Map(data[kind].filter(({ at }) => at >= start).map((r) => [key(r), r]));
    for (const raw of rows) {
      const row = cleanRow(kind, raw, batch.source, now);
      if (row.at < start) continue;
      received = true;
      const prior = map.get(key(row));
      if (prior && !isDeepStrictEqual(prior, row)) {
        if (!correcting || kind !== 'moments' || !isDeepStrictEqual(prior.features, row.features))
          throw invalid();
      }
      map.set(key(row), row);
    }
    result[kind] = [...map.values()].sort((a, b) => a.at - b.at).slice(-limits[kind]);
  }
  if (!loading && !received) throw invalid();
  return result;
}

export function markMoment(data, moment, now) {
  try {
    if (!fields(moment, ['at', 'features', 'liked'])) throw invalid();
    return mergeSamples(data, { source: 'manual', moments: [moment] }, now, { correcting: true });
  } catch {
    throw new TypeError('invalid_feedback');
  }
}

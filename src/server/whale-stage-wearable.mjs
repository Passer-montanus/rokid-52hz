import { timestamp, utcDay } from './whale-samples.mjs';
import { readPersonal } from './whale-signal.mjs';
import { DAY, DAYS, frequency } from './whale-wearable.mjs';

const PERIOD = 14;
const WEEK = 7;
const HISTORY = 30;
const BACKFILL = HISTORY + PERIOD - 1;
const MOTION_MS = 120_000;
const FRESH_MS = 15_000;
const tenth = (n) => Number(n.toFixed(1));

// Each role owns a fixed review seed. Only raw observations are prescribed.
// Completed nights: sleep hours, resting bpm, steps. Opening walk: seconds,
// bpm, cumulative steps. No account, file, review tool or service is consulted.
// prettier-ignore
const seeds = {
  sender: {
    phase: 0, interval: 1000,
    nights: [
      [6.9,67,6750],[7.7,63,7140],[7.0,67,7400],[7.3,64,7400],
      [6.9,66,6800],[7.2,65,6600],[7.4,64,7050],[7.1,66,6840],
      [7.3,65,7310],[7.5,64,7296],[7.2,66,6270],[7.0,65,6520],
      [7.5,64,7260],[7.1,66,6850],
    ],
    walk: [
      [0,74,4386],[10,76,4386],[20,80,4396],[35,90,4417],
      [50,98,4442],[65,103,4468],[75,105,4481],[85,99,4481],
      [105,90,4481],[125,82,4481],[145,78,4481],[160,75,4481],
    ],
  },
  peer: {
    phase: 5, interval: 500,
    nights: [
      [7.6,62,8183],[6.9,66,6052],[7.4,64,7750],[7.1,63,6598],
      [6.8,65,6847],[7.3,62,7420],[7.6,63,9216],[7.2,62,7861],
      [7.0,64,7350],[6.9,65,7351],[7.4,64,6875],[7.3,63,8542],
      [7.7,63,8274],[7.4,62,8472],
    ],
    walk: [
      [0,69,5373],[15,71,5373],[35,70,5373],[45,73,5373],
      [55,81,5385],[75,89,5411],[90,97,5434],[100,96,5448],
      [110,91,5448],[125,84,5448],[145,76,5448],[160,73,5448],
    ],
  },
};

function checkTime(at) {
  if (!timestamp(at)) throw new TypeError('invalid_clock');
}

// Do not compress a missing calendar day into a shorter span or carry yesterday's
// estimate over to an unobserved date. Dates label the completed UTC day.
function summarize(rows, today) {
  const recent = [];
  for (const row of rows) {
    if (!timestamp(row?.at)) continue;
    const day = utcDay(row.at);
    if (day < today - BACKFILL || day >= today) continue;
    const { sleepHours, restingBpm, steps } = row;
    if (
      !Number.isFinite(sleepHours) ||
      sleepHours < 0 ||
      sleepHours > 24 ||
      !Number.isFinite(restingBpm) ||
      restingBpm < 30 ||
      restingBpm > 150 ||
      !Number.isInteger(steps) ||
      steps < 0 ||
      steps > 100_000
    )
      continue;
    const at = day * DAY;
    if (recent.length && at <= recent.at(-1).at) throw new TypeError('invalid_stage_days');
    recent.push({ at, sleepHours, restingBpm, steps });
  }

  const days = recent.slice(-PERIOD);
  const historyHz = [];
  const rates = recent.map((d) => frequency(d.sleepHours, d.restingBpm, d.steps));
  for (let end = PERIOD; end <= recent.length; end++) {
    const at = recent[end - 1].at;
    if (at - recent[end - PERIOD].at !== (PERIOD - 1) * DAY) continue;
    const sorted = rates.slice(end - PERIOD, end).sort((a, b) => a - b);
    const week = rates.slice(end - WEEK, end).sort((a, b) => a - b);
    historyHz.push({
      at,
      lowHz: tenth(sorted[1]),
      frequencyHz: tenth(week[3]),
      highHz: tenth(sorted.at(-2)),
    });
  }
  const last = historyHz.at(-1);
  if (last?.at !== (today - 1) * DAY) return { days, portrait: null };
  const { sleepHours, restingBpm } = readPersonal({ days, windows: [] }, today * DAY).portrait;
  const { lowHz, frequencyHz, highHz } = last;
  return {
    days,
    portrait: {
      days: days.length,
      sleepHours,
      restingBpm,
      frequencyHz,
      band: { lowHz, highHz, days: days.length, maxDays: DAYS },
      trendHz: historyHz.slice(-WEEK).map((d) => d.frequencyHz),
      historyHz,
    },
  };
}

function observe(rows, at) {
  const windows = [];
  let sampledAt = null;
  for (const row of rows) {
    if (!timestamp(row?.at) || row.at > at) continue;
    if (sampledAt !== null && row.at <= sampledAt) throw new TypeError('invalid_stage_windows');
    const { heartRateBpm, steps, active } = row;
    if (
      !Number.isFinite(heartRateBpm) ||
      heartRateBpm < 25 ||
      heartRateBpm > 250 ||
      !Number.isInteger(steps) ||
      steps < 0 ||
      steps > 100_000 ||
      typeof active !== 'boolean'
    )
      throw new TypeError('invalid_stage_windows');
    sampledAt = row.at;
    windows.push({ at: row.at, heartRateBpm, steps, active });
  }
  // The last real timestamp survives expiry, but a stale pulse must not leak
  // back into quietWindow or carry yesterday's cumulative steps past midnight.
  if (sampledAt === null || at - sampledAt >= FRESH_MS || utcDay(sampledAt) !== utcDay(at))
    return { windows: [], sampledAt, live: null };
  const { heartRateBpm, steps } = windows.at(-1);
  // Preserve the tick bracketing the left edge even between polls. The
  // scoring rule itself uses the exact inclusive 120 s cutoff.
  const first = windows.findLastIndex((row) => row.at <= sampledAt - MOTION_MS);
  if (first > 0) windows.splice(0, first);
  return { windows, sampledAt, live: { heartRateBpm, steps } };
}

// Replay boundary cases through the same reductions as the two generated streams.
export function readStageSamples({ days, windows }, at) {
  checkTime(at);
  return { ...summarize(days, utcDay(at)), ...observe(windows, at) };
}

// The stage estimate replaces only the frequency input. Motion gating, the
// other personal dimensions and the actual scoring rule stay with their owners.
export function readStageSignal({ days, windows, portrait, sampledAt }, at) {
  checkTime(at);
  if (
    !Number.isFinite(portrait?.frequencyHz) ||
    days.length !== PERIOD ||
    days.at(-1)?.at !== (utcDay(at) - 1) * DAY
  )
    return null;
  if (sampledAt !== null && (!timestamp(sampledAt) || sampledAt > at)) return null;
  const fresh = sampledAt !== null && at - sampledAt < FRESH_MS;
  const { signal } = readPersonal({ days, windows: fresh ? windows : [] }, at);
  return signal && { ...signal, frequencyHz: portrait.frequencyHz };
}

// Index relative to the shared opening day, never relative to the last poll.
function dailyInputs({ nights, phase }, offset) {
  if (offset >= -PERIOD && offset < 0) return nights.at(offset);
  const i = offset + BACKFILL + phase;
  const week = (i * 2 * Math.PI) / 7;
  const cycle = Math.sin(i * 0.26 - 0.95);
  return [
    tenth(7.15 + 0.36 * cycle + 0.32 * Math.sin(week)),
    Math.round(65 - 1.8 * cycle + 1.7 * Math.cos(week) - phase * 0.4),
    Math.round(7210 + 740 * cycle + 1070 * Math.sin(week + 0.7) + phase * 95),
  ];
}

function opening(walk, seconds) {
  const elapsed = Math.max(0, Math.min(seconds, walk.at(-1)[0]));
  const index = Math.max(
    1,
    walk.findIndex(([time]) => time >= elapsed),
  );
  const [a, h0, s0] = walk[index - 1];
  const [b, h1, s1] = walk[index];
  const k = (elapsed - a) / (b - a);
  return {
    pulse: Math.round(h0 + k * (h1 - h0)),
    gain: Math.round(s0 + k * (s1 - s0)) - walk[0][2],
    active: s1 > s0,
  };
}

function device(seed, startAt) {
  const { walk, phase, interval } = seed;
  const startDay = utcDay(startAt);
  const tick = (at) => startAt + Math.floor((at - startAt) / interval) * interval;
  const elapsed = (at) => (at - startAt) / 1000;
  // A just-opened UTC day cannot already contain a whole afternoon's steps.
  const prior = Math.min(walk[0][2], Math.max(0, Math.floor(((startAt % DAY) - MOTION_MS) / 700)));

  function schedule(day) {
    const offset = day - startDay;
    const [sleepHours, restingBpm, target] = dailyInputs(seed, offset);
    const midnight = day * DAY;
    // Subtract exactly the gain already credited to the last tick of the
    // preceding day, including when a single walk straddles the reset.
    const carried =
      offset < 0 ? target : offset === 0 ? prior : -opening(walk, elapsed(tick(midnight - 1))).gain;
    // Eight independent daytime outings. A session already under way when the
    // stage opens is replaced by the opening walk, never counted a second time.
    const walks = [];
    if (offset >= 0) {
      for (let i = 0; i < 8; i++) {
        const minute = 420 + 120 * i + 5 * phase + Math.round(12 * Math.sin(offset + i + phase));
        const start = tick(midnight + minute * 60_000);
        if (start < startAt + 240_000) continue;
        const steps = Math.round((target * (i + 1)) / 8) - Math.round((target * i) / 8);
        walks.push({ start, steps });
      }
    }

    function measure(at) {
      const seconds = elapsed(at);
      const { gain, pulse, active } = opening(walk, seconds);
      let steps = at === midnight ? 0 : carried + gain;
      if (seconds <= 160) {
        const firstStep = offset > 0 && at - interval <= midnight && steps > 0;
        return { at, heartRateBpm: pulse, steps, active: active || firstStep };
      }
      const angle = ((at % DAY) / DAY) * 2 * Math.PI;
      const drift = Math.sin(seconds / 4 + phase) + 0.6 * Math.sin(seconds / 1.7);
      const resting =
        70 - phase * 0.6 - 4 * Math.cos(angle) + 2 * Math.sin(53 * angle + phase) + drift;
      let bpm = resting + (pulse - resting) * Math.max(0, (240 - seconds) / 80);
      let moving = false;
      for (const outing of walks) {
        const since = (at - outing.start) / 1000;
        if (since <= 0) break;
        steps += Math.round(outing.steps * Math.min(1, since / 600));
        moving = since <= 600;
        const rise = Math.min(1, since / 75);
        const recovery = Math.max(0, 1 - Math.max(0, since - 600) / 120);
        bpm += (26 + phase) * rise * recovery ** 2;
      }
      return { at, heartRateBpm: Math.round(bpm), steps, active: moving };
    }

    function close() {
      const steps = offset < 0 ? target : measure(tick(midnight + DAY - 1)).steps;
      return { at: midnight, sleepHours, restingBpm, steps };
    }
    return { measure, close };
  }

  let cache;
  return function readDevice(at) {
    const today = utcDay(at);
    if (cache?.today !== today) {
      const days = [];
      for (let d = Math.max(0, startDay - BACKFILL, today - BACKFILL); d < today; d++)
        days.push(schedule(d).close());
      cache = {
        today,
        history: summarize(days, today),
        current: schedule(today),
        previous: schedule(today - 1),
      };
    }
    const rows = [];
    const last = tick(at);
    const midnight = today * DAY;
    // Sample on the device clock, including a midnight counter reset even
    // when the start millisecond is not aligned with a whole second.
    for (let t = Math.max(last - MOTION_MS, startAt - MOTION_MS); t <= last; t += interval) {
      if (t >= 0) rows.push((t < midnight ? cache.previous : cache.current).measure(t));
      if (t < midnight && t + interval > midnight) rows.push(cache.current.measure(midnight));
    }
    return { ...structuredClone(cache.history), ...observe(rows, at) };
  };
}

// A point dated D is the latest reading during D+1. Close that adjustment at
// the next UTC midnight. A later slider change must not rewrite older points.
function tune(portrait, changes, at) {
  for (const point of portrait.historyHz) {
    const end = point.at + 2 * DAY;
    if (end <= changes[0].at) continue;
    const chosen = changes.findLast((change) => change.at <= at && change.at < end)?.value;
    if (chosen == null) continue;
    const shift = chosen - point.frequencyHz;
    point.lowHz = tenth(point.lowHz + shift);
    point.highHz = tenth(point.highHz + shift);
    point.frequencyHz = chosen;
  }
  const { lowHz, frequencyHz, highHz } = portrait.historyHz.at(-1);
  portrait.frequencyHz = frequencyHz;
  Object.assign(portrait.band, { lowHz, highHz });
  portrait.trendHz = portrait.historyHz.slice(-WEEK).map((d) => d.frequencyHz);
}

export function createStageWearable({ role, now = Date.now, startAt } = {}) {
  if (role !== 'sender' && role !== 'peer') throw new TypeError('invalid_role');
  if (typeof now !== 'function') throw new TypeError('invalid_clock');
  if (startAt === undefined) startAt = now();
  checkTime(startAt);
  const readDevice = device(seeds[role], startAt);
  const changes = [];

  function read(at = now()) {
    checkTime(at);
    const sample = readDevice(at);
    if (sample.portrait && changes.length) tune(sample.portrait, changes, at);
    return sample;
  }

  function setFrequencyHz(value) {
    if (role !== 'peer') throw new TypeError('peer_only');
    if (
      value !== null &&
      (!Number.isFinite(value) || value < 47 || value > 57 || !Number.isInteger(value * 10))
    )
      throw new RangeError('invalid_frequency_hz');
    const at = now();
    checkTime(at);
    const index = changes.findLastIndex((change) => change.at <= at);
    if ((changes[index]?.value ?? null) === value) return;
    if (changes[index]?.at === at) changes[index].value = value;
    else changes.splice(index + 1, 0, { at, value });
  }

  return { read, setFrequencyHz };
}

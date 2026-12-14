import { DAYS, MIN_DAYS, frequency, frequencyBand } from './whale-wearable.mjs';
import { timestamp, utcDay } from './whale-samples.mjs';

const unit = (n) => Math.max(0, Math.min(1, n));
const round = (n, digits) => Number(n.toFixed(digits));
const inUnit = (n) => Number.isFinite(n) && n >= 0 && n <= 1;
const fresh = (at, now) => timestamp(at) && at <= now && now - at <= 30_000;

function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const i = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[i] : (sorted[i - 1] + sorted[i]) / 2;
}

// Daily summaries have equal weight. A burst of pulse readings cannot move
// the resting baseline or the wearer's long-term product frequency.
function baseline(days) {
  const sleepHours = round(median(days.map((d) => d.sleepHours)), 2);
  const restingBpm = round(median(days.map((d) => d.restingBpm)), 1);
  const steps = median(days.map((d) => d.steps));
  return { sleepHours, restingBpm, steps, frequencyHz: frequency(sleepHours, restingBpm, steps) };
}

// Only look backward from the event. Motion invalidates the whole interval,
// including an older still reading or a pulse immediately after exercise.
function quietWindow(windows, at) {
  let latest = null;
  for (let i = windows.length - 1; i >= 0; i--) {
    const row = windows[i];
    if (row.at > at) continue;
    if (at - row.at > 120_000) break;
    if (row.active) return null;
    latest ??= row;
  }
  return latest;
}

// Product axes, not physiological reference ranges. No unobserved pulse
// response is filled in, and the Hz axis is never interpreted as bpm.
function signalOf({ frequencyHz, restingBpm, sleepHours, steps }, days, window, asOf) {
  return {
    source: 'personal',
    asOf,
    frequencyHz,
    days,
    rest: unit((restingBpm - 40) / 60),
    habit: (unit((sleepHours - 4) / 6) + unit(steps / 16_000)) / 2,
    response: window ? unit((window.heartRateBpm - restingBpm) / 30) : null,
  };
}

export function readPersonal({ days, windows }, now) {
  const window = quietWindow(windows, now);
  const live = window ? { heartRateBpm: window.heartRateBpm, steps: window.steps ?? null } : null;
  const sampledAt = Math.max(days.at(-1)?.at ?? -1, windows.at(-1)?.at ?? -1);
  const reading = {
    sampledAt: sampledAt < 0 ? null : sampledAt,
    live,
    portrait: null,
    signal: null,
  };
  if (days.length < MIN_DAYS) return reading;
  const summary = baseline(days);
  const dailyHz = days.map((d) => frequency(d.sleepHours, d.restingBpm, d.steps));
  // Only chart points backed by at least seven completed days. No padding.
  const trendHz = [];
  for (let end = Math.max(MIN_DAYS, days.length - 6); end <= days.length; end++)
    trendHz.push(baseline(days.slice(0, end)).frequencyHz);
  const { frequencyHz, restingBpm, sleepHours } = summary;
  reading.portrait = {
    days: days.length,
    sleepHours,
    restingBpm,
    frequencyHz,
    trendHz,
    band: frequencyBand(frequencyHz, dailyHz),
  };
  reading.signal = signalOf(summary, days.length, window, now);
  return reading;
}

// A photograph never supplies someone else's wearable data. Compare the
// wearer's current state with their own explicitly liked moments. If no
// such baseline was available then, compare the most recent three days to
// the full baseline. Reusing all seven on day seven would always compare a
// person to an exact copy and hide a recent change of habits.
export function personalReference({ days, windows, moments }, now) {
  const anchors = [];
  const votes = { posture: {}, outline: {} };
  for (const { at, liked, features } of moments) {
    for (const key of ['posture', 'outline']) {
      const value = features[key];
      if (value === null) continue;
      const counts = (votes[key][value] ??= { total: 0, negative: 0 });
      counts.total++;
      if (!liked) counts.negative++;
    }
    if (!liked) continue;
    const before = days.filter((day) => utcDay(day.at) < utcDay(at));
    if (before.length >= MIN_DAYS)
      anchors.push(signalOf(baseline(before), before.length, quietWindow(windows, at), at));
  }
  if (!anchors.length) {
    const recent = days.slice(-3);
    anchors.push(signalOf(baseline(recent), recent.length, null, now));
  }
  const center = (key) => {
    const values = anchors.map((a) => a[key]).filter(Number.isFinite);
    return values.length ? median(values) : null;
  };
  const reference = {
    frequencyHz: center('frequencyHz'),
    rest: center('rest'),
    habit: center('habit'),
    response: center('response'),
  };
  return { reference, votes };
}

// Both routes compare normalized differences with the same weights,
// rounding once. Appearance/pose votes only condition the wearer's own hint.
function heartScore(a, b, costs = []) {
  let distance =
    4 * unit(Math.abs(a.frequencyHz - b.frequencyHz) / 12) +
    2 * Math.abs(a.rest - b.rest) +
    2 * Math.abs(a.habit - b.habit);
  let weight = 8;
  if (a.response !== null && b.response !== null) {
    distance += 2 * Math.abs(a.response - b.response);
    weight += 2;
  }
  for (const cost of costs) {
    distance += 0.75 * cost;
    weight += 0.75;
  }
  return Math.round(100 * unit(1 - distance / weight));
}

export function personalScore({ signal, reference, votes }, features) {
  const costs = ['posture', 'outline'].map((key) => {
    const value = features[key];
    if (value === null) return 0.75; // Do not reward an unobserved pose.
    const count = votes[key][value];
    return count ? (1 + count.negative) / (2 + count.total) : 0.5;
  });
  return heartScore(signal, reference, costs);
}

export function passes(score, threshold) {
  return Number.isInteger(score) && score > threshold && score <= 100;
}

function validSignal(role, now) {
  const { settings: s, signal: a } = role ?? {};
  return (
    s &&
    (s.onboarded === undefined || s.onboarded === true) &&
    ['masculine', 'feminine', 'any'].includes(s.preference) &&
    ['masculine', 'feminine', 'other', null].includes(s.gender) &&
    Number.isInteger(s.threshold) &&
    s.threshold >= 0 &&
    s.threshold <= 99 &&
    a?.source === 'personal' &&
    fresh(a.asOf, now) &&
    Number.isInteger(a.days) &&
    a.days >= MIN_DAYS &&
    a.days <= DAYS &&
    Number.isFinite(a.frequencyHz) &&
    a.frequencyHz >= frequency(0, 150, 0) &&
    a.frequencyHz <= frequency(24, 30, 100_000) &&
    inUnit(a.rest) &&
    inUnit(a.habit) &&
    (a.response === null || inUnit(a.response))
  );
}

function validPosition(p, now) {
  return (
    p &&
    fresh(p.timestamp, now) &&
    Number.isFinite(p.latitude) &&
    Math.abs(p.latitude) <= 90 &&
    Number.isFinite(p.longitude) &&
    Math.abs(p.longitude) <= 180 &&
    Number.isFinite(p.accuracy) &&
    p.accuracy > 0 &&
    p.accuracy <= 30
  );
}

function distanceMeters(a, b) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((b.latitude - a.latitude) * rad) / 2) ** 2 +
    Math.cos(a.latitude * rad) *
      Math.cos(b.latitude * rad) *
      Math.sin(((b.longitude - a.longitude) * rad) / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.sqrt(unit(h)));
}

// Visibility, receiving consent and account identity belong to the service.
// Coordinates and uncertainty stay here, never in the match result.
export function nearbyMatch(input) {
  const { sender, peer, now, radiusMeters } = input ?? {};
  if (
    !timestamp(now) ||
    !Number.isFinite(radiusMeters) ||
    radiusMeters <= 0 ||
    sender === peer ||
    !validSignal(sender, now) ||
    !validSignal(peer, now) ||
    !validPosition(sender.position, now) ||
    !validPosition(peer.position, now)
  )
    return null;
  const a = sender.position,
    b = peer.position;
  if (distanceMeters(a, b) + (a.accuracy + b.accuracy) > radiusMeters) return null;
  return scorePair(sender, peer);
}

// The local pair uses its active window lease in place of a position. Keep
// this path separate so no flag in a location request can waive distance.
export function stageMatch(sender, peer, now) {
  const { lowHz, highHz } = sender?.band ?? {};
  if (
    !timestamp(now) ||
    sender === peer ||
    !validSignal(sender, now) ||
    !validSignal(peer, now) ||
    sender.settings.onboarded !== true ||
    peer.settings.onboarded !== true ||
    !Number.isFinite(lowHz) ||
    !Number.isFinite(highHz) ||
    lowHz <= 0 ||
    lowHz >= highHz ||
    peer.signal.frequencyHz < lowHz ||
    peer.signal.frequencyHz > highHz
  )
    return null;
  return scorePair(sender, peer);
}

function scorePair(sender, peer) {
  const accepts = (a, b) => a.preference === 'any' || a.preference === b.gender;
  if (!accepts(sender.settings, peer.settings) || !accepts(peer.settings, sender.settings))
    return null;
  const appliedThreshold = Math.max(sender.settings.threshold, peer.settings.threshold);
  const score = heartScore(sender.signal, peer.signal);
  return passes(score, appliedThreshold) ? { score, appliedThreshold } : null;
}

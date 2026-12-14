// Shared by the Mac gateway, the receiver page and the local sender utility.
// The caller never needs a display name, pulse samples, images or coordinates
// in a profile response. The server remains authoritative for sample validity.
export const ingestLimit = 1024 * 1024;
export const positionAge = 30_000;
const sources = ['provided', 'device', 'manual'];
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const keys = (v, allowed) => record(v) && Object.keys(v).every((k) => allowed.includes(k));
const gender = (v) => [null, 'masculine', 'feminine', 'other'].includes(v);
const preference = (v) => ['any', 'masculine', 'feminine'].includes(v);
const threshold = (v) => Number.isInteger(v) && v >= 0 && v <= 99;

export function personalView(raw, expectedSource) {
  const s = raw?.settings;
  const days = raw?.portrait?.days;
  if (
    !['personal', 'public-replay'].includes(raw?.source) ||
    (expectedSource !== undefined && expectedSource !== raw.source) ||
    typeof raw.ready !== 'boolean' ||
    !record(s) ||
    !gender(s.gender) ||
    !(s.preference === null || preference(s.preference)) ||
    !threshold(s.threshold) ||
    (raw.ready && (!Number.isInteger(days) || days < 7 || days > 28))
  )
    throw Error('personal_required');
  return {
    source: raw.source,
    ready: raw.ready,
    settings: { gender: s.gender, preference: s.preference, threshold: s.threshold },
    portrait: raw.ready ? { days } : null,
  };
}

export function validSettings(patch) {
  return (
    keys(patch, ['gender', 'preference', 'threshold']) &&
    Object.keys(patch).length > 0 &&
    (!Object.hasOwn(patch, 'gender') || gender(patch.gender)) &&
    (!Object.hasOwn(patch, 'preference') || preference(patch.preference)) &&
    (!Object.hasOwn(patch, 'threshold') || threshold(patch.threshold))
  );
}

// Reject nested notes, identity and unrelated device exports in the browser
// before posting the file. The service checks ranges, dates and conflicts.
function validRow(type, row, inherited) {
  if (!record(row) || !Number.isSafeInteger(row.at)) return false;
  const source = Object.hasOwn(row, 'source') ? row.source : inherited;
  if (!sources.includes(source)) return false;
  if (type === 'days')
    return (
      keys(row, ['source', 'at', 'restingBpm', 'sleepHours', 'steps']) &&
      [row.restingBpm, row.sleepHours, row.steps].every(Number.isFinite)
    );
  if (type === 'windows')
    return (
      keys(row, ['source', 'at', 'heartRateBpm', 'active', 'steps']) &&
      Number.isFinite(row.heartRateBpm) &&
      typeof row.active === 'boolean' &&
      (!Object.hasOwn(row, 'steps') || Number.isFinite(row.steps))
    );
  return (
    keys(row, ['source', 'at', 'liked', 'features']) &&
    source !== 'device' &&
    typeof row.liked === 'boolean' &&
    keys(row.features, ['posture', 'outline']) &&
    [null, 'level', 'tilted'].includes(row.features.posture) &&
    ['compact', 'medium', 'broad'].includes(row.features.outline)
  );
}

export function parseBatch(text) {
  const batch = JSON.parse(text);
  const types = ['days', 'windows', 'moments'];
  if (
    !keys(batch, ['source', ...types]) ||
    (Object.hasOwn(batch, 'source') && !sources.includes(batch.source))
  )
    throw Error('invalid_ingest');
  let rows = 0;
  for (const type of types) {
    if (!Object.hasOwn(batch, type)) continue;
    const values = batch[type];
    if (!Array.isArray(values) || values.length > 8192) throw Error('invalid_ingest');
    for (const row of values) {
      if (!validRow(type, row, batch.source)) throw Error('invalid_ingest');
    }
    rows += values.length;
  }
  if (!rows) throw Error('invalid_ingest');
  return batch;
}

export function positionError(value, now) {
  if (
    !keys(value, ['latitude', 'longitude', 'accuracy', 'timestamp']) ||
    !Number.isFinite(value.latitude) ||
    Math.abs(value.latitude) > 90 ||
    !Number.isFinite(value.longitude) ||
    Math.abs(value.longitude) > 180 ||
    !Number.isFinite(value.accuracy) ||
    value.accuracy <= 0 ||
    !Number.isSafeInteger(value.timestamp) ||
    value.timestamp <= 0 ||
    value.timestamp > now
  )
    return 'unavailable';
  if (now - value.timestamp > positionAge) return 'stale';
  if (value.accuracy > 30) return 'imprecise';
}

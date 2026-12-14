import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { preferences } from './profile.mjs';
import { bandStartDay, createWearable } from './whale-wearable.mjs';

const characters = new Intl.Segmenter('zh', { granularity: 'grapheme' });
const impactStyles = ['shy', 'excited'];
const chargeLevels = ['ripple', 'wave', 'surge'];
const invalid = () => new TypeError('invalid_settings');
const unavailable = () => new Error('settings_unavailable');

export function displayName(value, { account = false } = {}) {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) throw invalid();
  // Speech transcription can split words, Latin letters and numbers with
  // spaces. Reject control characters before trimming and count each gap.
  const name = value.normalize('NFC').trim().replace(/ +/g, ' ');
  // A grapheme can contain arbitrarily many combining marks. readProfile on
  // the lens rejects an otherwise valid settings envelope beyond 48 code points.
  if (!account && Array.from(name).length > 48) throw invalid();
  let count = 0,
    end = 0;
  for (const { segment } of characters.segment(name)) {
    const visible = segment.replace(/\p{Default_Ignorable_Code_Point}/gu, '');
    if (segment !== ' ' && !/[\p{L}\p{N}\p{P}\p{S}]/u.test(visible)) throw invalid();
    // Hand-entered names keep the 12-grapheme rule. An account alias uses
    // the longest whole-grapheme prefix within 12 code points. Still check
    // the entire suffix for invalid characters after the prefix is full.
    count += account ? Array.from(segment).length : 1;
    if (count <= 12) end += segment.length;
    else if (!account) throw invalid();
  }
  if (!end) throw invalid();
  return name.slice(0, end).trimEnd();
}

export function validateWhaleSettings(patch, { personal = false } = {}) {
  if (
    !patch ||
    typeof patch !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(patch))
  ) {
    throw invalid();
  }
  const keys = Reflect.ownKeys(patch);
  if (!keys.length) throw invalid();
  const clean = {};
  for (const key of keys) {
    const { value } = Object.getOwnPropertyDescriptor(patch, key);
    if (key === 'userId') clean.userId = displayName(value);
    else if (
      personal &&
      key === 'gender' &&
      ['masculine', 'feminine', 'other', null].includes(value)
    )
      clean.gender = value;
    else if (key === 'preference' && preferences.includes(value)) clean.preference = value;
    else if (key === 'impactStyle' && impactStyles.includes(value)) clean.impactStyle = value;
    else if (key === 'chargeLevel' && chargeLevels.includes(value)) clean.chargeLevel = value;
    else if (key === 'threshold' && Number.isInteger(value) && value >= 0 && value <= 99) {
      clean.threshold = value === 0 ? 0 : value; // JSON round-trips -0 as 0.
    } else throw invalid();
  }
  return clean;
}

export function readLegacySettings(data) {
  const { seed, preference, startDay, ...rest } = data;
  if (
    typeof seed !== 'string' ||
    (startDay !== undefined && !Number.isSafeInteger(startDay)) ||
    !Object.hasOwn(rest, 'userId') ||
    !Object.hasOwn(rest, 'threshold')
  ) {
    throw invalid();
  }
  const settings = validateWhaleSettings(preference === null ? rest : { ...rest, preference });
  return { seed, startDay, ...settings, preference };
}

export function readWhaleFile(file, decode) {
  try {
    return decode(JSON.parse(readFileSync(file, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    // Never silently replace an unreadable existing profile with a new user.
    throw unavailable();
  }
}

export function saveWhaleFile(file, data) {
  const tmp = file + '.tmp-' + randomBytes(12).toString('hex');
  let created = false;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const fd = openSync(tmp, 'wx', 0o600);
    created = true;
    try {
      writeFileSync(fd, JSON.stringify(data) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, file);
  } catch {
    if (created) {
      try {
        unlinkSync(tmp);
      } catch {}
    }
    throw unavailable();
  }
}

export function initialWhaleSettings(seed = randomBytes(16).toString('hex')) {
  if (typeof seed !== 'string') throw new TypeError('invalid_seed');
  const tag = createHash('sha256')
    .update('name\0' + seed)
    .digest('hex')
    .slice(0, 4)
    .toUpperCase();
  return { userId: '小鲸' + tag, preference: null, threshold: 90 };
}

// Only settings, seed and the simulation's first UTC day are durable.
// Onboarding is derived from a committed preference only.
export function createWhaleProfile({ now = Date.now, file, seed, initialBandDays } = {}) {
  if (file !== undefined && (typeof file !== 'string' || !file)) throw unavailable();
  const saved = file ? readWhaleFile(file, readLegacySettings) : null;
  seed = saved?.seed ?? seed ?? randomBytes(16).toString('hex');
  const defaults = initialWhaleSettings(seed);
  const startDay = saved?.startDay ?? bandStartDay(now(), initialBandDays);
  const wearable = createWearable(seed, startDay);
  let current = {
    impactStyle: 'shy',
    chargeLevel: 'wave',
    ...(saved ?? { seed, ...defaults }),
    startDay,
  };
  // Persist missing defaults once, keeping the original simulation anchor.
  if (file && Object.keys(current).some((key) => saved?.[key] === undefined))
    saveWhaleFile(file, current);

  function snapshotOf({ userId, preference, threshold, impactStyle, chargeLevel }) {
    const sampledAt = now();
    const { live, portrait } = wearable.read(sampledAt);
    return {
      source: 'simulated',
      sampledAt,
      settings: {
        userId,
        preference,
        threshold,
        impactStyle,
        chargeLevel,
        onboarded: preference !== null,
      },
      live,
      portrait,
    };
  }

  function update(patch) {
    const next = { ...current, ...validateWhaleSettings(patch) };
    const result = snapshotOf(next);
    if (file) saveWhaleFile(file, next);
    current = next;
    return result;
  }

  function matchingProfile(base) {
    const profile = wearable.matchingProfile(now());
    return {
      ...base,
      ...profile,
      version: base?.version ?? profile.version,
      source: 'simulated',
      preference: current.preference ?? 'any',
      threshold: current.threshold,
      whale: true,
    };
  }

  return { snapshot: () => snapshotOf(current), update, matchingProfile };
}

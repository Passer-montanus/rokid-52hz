import {
  displayName,
  initialWhaleSettings,
  readLegacySettings,
  readWhaleFile,
  saveWhaleFile,
  validateWhaleSettings,
} from './whale-profile.mjs';
import {
  fields,
  markMoment,
  mergeSamples,
  publicTimeline,
  recentSamples,
  retainedSamples,
  timestamp,
} from './whale-samples.mjs';
import { personalReference, readPersonal } from './whale-signal.mjs';

export { nearbyMatch } from './whale-signal.mjs';

// The file format changes independently of the scoring rule.
const ruleVersion = 'whale-personal-1';
const fileVersion = (replay, revision) =>
  (replay ? 'whale-public-replay-' : 'whale-personal-') + revision;
const empty = () => ({ days: [], windows: [], moments: [] });
const defaults = { impactStyle: 'shy', chargeLevel: 'wave', gender: null };
const settingKeys = ['userId', 'threshold', 'preference', ...Object.keys(defaults)];
const storedKeys = [...settingKeys, 'genderSource', 'nameSource'];
const generatedName = /^小鲸[0-9A-F]{4}$/;

function defaultGender(preference) {
  if (preference === 'feminine') return 'masculine';
  if (preference === 'masculine') return 'feminine';
  return null;
}

// Old files lack provenance. Treat any existing gender and any unrecognized
// name as a deliberate choice. Only a successful write upgrades the file.
function withSources(settings) {
  return {
    ...settings,
    gender: settings.gender ?? defaultGender(settings.preference),
    genderSource: settings.gender === null ? 'auto' : 'custom',
    nameSource: generatedName.test(settings.userId) ? 'generated' : 'custom',
  };
}

function storedSettings(raw, legacy) {
  const keys = legacy ? settingKeys : storedKeys;
  if (!fields(raw, keys) || !keys.every((key) => Object.hasOwn(raw, key)))
    throw new Error('settings_unavailable');
  const { nameSource, genderSource, preference, ...rest } = raw;
  const clean = validateWhaleSettings(preference === null ? rest : { ...rest, preference }, {
    personal: true,
  });
  const settings = { ...clean, preference };
  if (legacy) return withSources(settings);
  if (
    !['auto', 'custom'].includes(genderSource) ||
    (genderSource === 'auto' && settings.gender !== defaultGender(preference)) ||
    !['generated', 'rokid', 'custom'].includes(nameSource) ||
    (nameSource === 'generated' && !generatedName.test(settings.userId)) ||
    (nameSource === 'rokid' && (preference === null || Array.from(settings.userId).length > 12))
  )
    throw new Error('settings_unavailable');
  return { ...settings, genderSource, nameSource };
}

function decode(data, now, replay) {
  if (!replay && !Object.hasOwn(data, 'version')) {
    // Recognize only the exact v0.1 settings format. Neither the seed nor
    // simulation start day is evidence. Migrate on the first successful write.
    const { seed, startDay, ...settings } = readLegacySettings(data);
    return { settings: withSources({ ...defaults, ...settings }), ...empty() };
  }
  const { settings, days, windows, moments } = data;
  const legacy = data.version === fileVersion(replay, 1);
  if (
    (!legacy && data.version !== fileVersion(replay, 2)) ||
    (replay && (!Array.isArray(moments) || moments.some((m) => m?.source !== 'manual'))) ||
    !fields(
      data,
      replay
        ? ['version', 'settings', 'moments']
        : ['version', 'settings', 'days', 'windows', 'moments'],
    )
  )
    throw new Error('settings_unavailable');
  const clean = storedSettings(settings, legacy);
  const samples = mergeSamples(empty(), replay ? { moments } : { days, windows, moments }, now, {
    loading: true,
  });
  return { settings: clean, ...samples };
}

export function createPersonalProfile(options = {}) {
  return createProfile(options);
}

// Only this factory can install a public baseline. No setting or import
// changes an existing profile's source.
export function createPublicReplayProfile({ now, file, days } = {}) {
  return createProfile({ now, file }, publicTimeline(days));
}

// Keep the replay input check even when the separate device supplies the data.
// A stage settings file is bound to one role. It contains neither the device
// stream nor feedback, which belongs solely to that wearer's saved memory.
export function createStageProfile({ now, file, days, device } = {}) {
  if (
    !['sender', 'peer'].includes(device?.role) ||
    typeof device.read !== 'function' ||
    (device.role === 'peer' && typeof device.setFrequencyHz !== 'function')
  )
    throw new TypeError('invalid_stage_wearable');
  return createProfile({ now, file }, publicTimeline(days), device);
}

function createProfile({ now = Date.now, file, seed }, replay, device) {
  if (file !== undefined && (typeof file !== 'string' || !file))
    throw new Error('settings_unavailable');
  function clock() {
    const at = now();
    if (!timestamp(at)) throw new TypeError('invalid_clock');
    return at;
  }
  const at = clock();
  const stageVersion = device && 'whale-stage-' + device.role + '-1';
  function restore(data) {
    if (!device) return decode(data, at, replay);
    if (!fields(data, ['version', 'settings']) || data.version !== stageVersion)
      throw new Error('settings_unavailable');
    return { settings: storedSettings(data.settings, false), ...empty() };
  }
  const saved = file ? readWhaleFile(file, restore) : null;
  let current = saved ?? {
    settings: withSources({
      ...defaults,
      ...initialWhaleSettings(seed),
      ...(replay && { threshold: 75 }),
    }),
    ...empty(),
  };
  // A replay file cannot supply its own baseline or accept a personal file.
  function persist(data) {
    if (!file) return;
    const { settings, moments } = data;
    if (device) return saveWhaleFile(file, { version: stageVersion, settings });
    saveWhaleFile(file, {
      version: fileVersion(replay, 2),
      ...(replay ? { settings, moments } : data),
    });
  }
  if (!saved) persist(current);

  function reading(data, at) {
    if (device) return device.read(at);
    const samples = recentSamples(data, at);
    if (replay) samples.days = replay(at);
    return { ...readPersonal(samples, at), samples };
  }

  function snapshotOf(data, at, sample = reading(data, at)) {
    const { sampledAt, live, portrait, signal } = sample;
    const { nameSource, genderSource, ...settings } = data.settings;
    return {
      source: replay ? 'public-replay' : 'personal',
      ...(device && { wearable: true }),
      ...(device?.glasses && { serverAt: at }),
      nameSource,
      ready: signal !== null,
      sampledAt,
      settings: { ...settings, onboarded: settings.preference !== null },
      portrait,
      live,
    };
  }

  function commit(next, at) {
    const snapshot = snapshotOf(next, at);
    persist(next);
    current = next;
    return snapshot;
  }

  function update(patch) {
    const at = clock();
    const changes = validateWhaleSettings(patch, { personal: true });
    const settings = { ...current.settings, ...changes };
    // Presence, not a value change, records an explicit choice (including null).
    if (Object.hasOwn(changes, 'userId')) settings.nameSource = 'custom';
    if (Object.hasOwn(changes, 'gender')) settings.genderSource = 'custom';
    else if (Object.hasOwn(changes, 'preference') && settings.genderSource === 'auto')
      settings.gender = defaultGender(settings.preference);
    if (device && storedKeys.every((key) => current.settings[key] === settings[key]))
      return snapshotOf(current, at);
    return commit({ settings, ...retainedSamples(current, at) }, at);
  }

  function syncAccount(account) {
    const at = clock();
    const { settings } = current;
    if (
      settings.preference === null ||
      settings.nameSource === 'custom' ||
      !fields(account, ['userName']) ||
      !Object.hasOwn(account, 'userName')
    )
      return snapshotOf(current, at);
    let userId;
    try {
      userId = displayName(account.userName, { account: true });
    } catch (error) {
      if (error.message !== 'invalid_settings') throw error;
      return snapshotOf(current, at);
    }
    if (settings.nameSource === 'rokid' && userId === settings.userId)
      return snapshotOf(current, at);
    return commit(
      {
        settings: { ...settings, userId, nameSource: 'rokid' },
        ...retainedSamples(current, at),
      },
      at,
    );
  }

  function ingest(batch) {
    if (replay) throw new TypeError('invalid_ingest');
    const at = clock();
    return commit({ ...current, ...mergeSamples(current, batch, at) }, at);
  }

  function feedback(moment) {
    if (device) throw new TypeError('invalid_feedback');
    const at = clock();
    return commit({ ...current, ...markMoment(current, moment, at) }, at);
  }

  function signal() {
    return reading(current, clock()).signal;
  }

  // Deliberately ignore any legacy base, including demo targets and settings.
  // The caller holds a detached, per-shot aggregate without raw history.
  function matchingProfile() {
    const at = clock();
    const { samples, signal } = reading(current, at);
    return {
      source: 'personal',
      version: ruleVersion,
      whale: true,
      ready: signal !== null,
      threshold: current.settings.threshold,
      frequencyHz: signal?.frequencyHz ?? null,
      signal,
      ...(signal && personalReference(samples, at)),
    };
  }

  return {
    snapshot: () => snapshotOf(current, clock()),
    ...(device && {
      stageRole: device.role,
      stageReading(at) {
        const sample = reading(current, at);
        const { settings, portrait } = snapshotOf(current, at, sample);
        return { settings, signal: sample.signal, band: portrait?.band };
      },
      ...(device.role === 'peer' && { setFrequencyHz: (value) => device.setFrequencyHz(value) }),
    }),
    update,
    syncAccount,
    ingest,
    feedback,
    signal,
    matchingProfile,
  };
}

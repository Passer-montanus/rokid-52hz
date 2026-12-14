// The lens keeps the wearer's settings, display readings and at most one
// winning geometry. Never render server errors verbatim.
// This is also the wheel order. Persist the key, never the row number.
export const choices = ['masculine', 'any', 'feminine'];
export const genders = [null, 'masculine', 'feminine', 'other'];
export const prefNames = ['男生', '不限', '女生'];
export const settingsItems = ['用户 ID', '心动性别', '心动设置', '网络自检'];
export const heartItems = ['心动阈值', '心动动效', '心动节奏'];
export const impactStyles = ['shy', 'excited'];
export const impactNames = ['害羞贴贴', '激动砰砰'];
export function impactTiming(style) {
  const contact = style === 'excited' ? 635 : 1040;
  return { contact, fadeStart: contact + 50, midpoint: contact + 290, settled: contact + 530 };
}
const isThreshold = (value) => Number.isInteger(value) && value >= 0 && value <= 99;
// One strictly increasing response for all styles. It only depends on the
// margin above this shot's threshold, never on pulse, a later edit or a brand.
export function impactIntensity(score, appliedThreshold) {
  if (
    !isThreshold(appliedThreshold) ||
    !Number.isInteger(score) ||
    score <= appliedThreshold ||
    score > 100
  )
    throw Error('result');
  const delta = score - appliedThreshold;
  return delta / (delta + 6);
}
export const actions = ['发送文字', '实时聊天', '问问鲸遇'];
export const isVoiceModel = (value) => value === 'gemini-live' || value === 'minimax';
export function readVoiceModels(frame) {
  const { selected, available } = frame || {};
  if (
    !Array.isArray(available) ||
    available.length > 2 ||
    !available.every(isVoiceModel) ||
    new Set(available).size !== available.length ||
    (selected !== null && (!isVoiceModel(selected) || !available.includes(selected)))
  )
    throw Error('model_unavailable');
  return { selected, available: available.slice() };
}
// Sender phases for the same Ink and Mac controls. No letter is delivered
// before confirmLetter. Only the separate voice route ever issues an invite.
export const composeItems = ['选个问题', '只转文字', '听写并附原声'];
export const gestureNames = { none: '不附动作', pat: '拍一拍', stroke: '摸一摸' };
export const letterPhases = [
  'compose',
  'suggesting',
  'questions',
  'preparing',
  'composeError',
  'tone',
  'attachment',
  'confirmLetter',
  'attaching',
  'clipError',
  'delivering',
  'deliveryError',
];
export function validRating(value) {
  return value === 'unrated' || value === 'friendly' || value === 'caution';
}
export function validPreview(value) {
  return (
    validRating(value?.rating) &&
    Object.keys(value).length === 1 &&
    Object.prototype.hasOwnProperty.call(value, 'rating')
  );
}
export function validQuestion(text) {
  return validBody(text) && text.trim() === text && Array.from(text).length <= 32;
}
export const FIRST_LETTER_MS = 10000;
export const FINAL_GRACE_MS = 2600;
export const CLIP_MAX_BYTES = 2 * 1024 * 1024;
// Only an in-memory PCM WAVE from this dictation may be attached. Limit the
// actual sample count too, even if a recorder callback is delayed.
export function validClip(bytes) {
  if (!bytes || bytes.byteLength < 44 || bytes.byteLength > CLIP_MAX_BYTES) return false;
  try {
    const view = new DataView(bytes),
      length = view.byteLength;
    const u16 = (p) => view.getUint16(p, true),
      u32 = (p) => view.getUint32(p, true);
    if (
      view.getUint32(0) !== 0x52494646 ||
      u32(4) !== length - 8 ||
      view.getUint32(8) !== 0x57415645
    )
      return false;
    if (view.getUint32(12) !== 0x666d7420) return false;
    const size = u32(16),
      channels = u16(22),
      rate = u32(24),
      bits = u16(34);
    if (
      (size !== 16 && size !== 18) ||
      (size === 18 && u16(36) !== 0) ||
      u16(20) !== 1 ||
      ![1, 2].includes(channels) ||
      rate < 8000 ||
      rate > 96000 ||
      ![8, 16, 24, 32].includes(bits)
    )
      return false;
    const block = (channels * bits) / 8,
      pos = 20 + size;
    if (u16(32) !== block || u32(28) !== rate * block || view.getUint32(pos) !== 0x64617461)
      return false;
    const count = u32(pos + 4);
    return (
      count > 0 &&
      count % block === 0 &&
      count <= rate * block * (FIRST_LETTER_MS / 1000) &&
      pos + 8 + count + (count % 2) === length
    );
  } catch {
    return false;
  }
}
export const FRESH_MS = 15000;
export const DAY_MS = 86400000;
export const ZOOM_STOPS = [7, 14, 30];

export function frequencyDays(days, direction) {
  const stops = direction < 0 ? ZOOM_STOPS : [...ZOOM_STOPS].reverse();
  return stops.find((n) => (n - days) * direction < 0) ?? days;
}

// Daily bands and estimates are observations. Keep their UTC dates (including
// gaps) and never synthesize a historical point from a legacy trend or band.
function readHistory(p, now) {
  const rows = p?.historyHz;
  if (!Array.isArray(rows) || !rows.length || rows.length > 30) return [];
  const result = [];
  let lastDay = -1;
  for (const row of rows) {
    const { at, lowHz, frequencyHz, highHz } = row || {};
    const day = Math.floor(at / DAY_MS);
    if (
      !Number.isSafeInteger(at) ||
      at <= 0 ||
      day <= lastDay ||
      day >= Math.floor(now / DAY_MS) ||
      ![lowHz, frequencyHz, highHz].every((n) => Number.isFinite(n) && n >= 0.01 && n <= 150) ||
      highHz <= lowHz ||
      frequencyHz < lowHz ||
      frequencyHz > highHz
    )
      return [];
    result.push({ at, lowHz, frequencyHz, highHz });
    lastDay = day;
  }
  const last = result[result.length - 1];
  if (
    last.frequencyHz !== p.frequencyHz ||
    last.lowHz !== p.band?.lowHz ||
    last.highHz !== p.band?.highHz
  )
    return [];
  return result;
}
// The transport limits message bodies by Unicode code point, not UTF-16 units.
// ZWJ is allowed in a message (e.g. joined emoji), never in a display name.
export function validBody(value) {
  return (
    typeof value === 'string' &&
    value.length <= 400 &&
    Array.from(value).length <= 200 &&
    !/[\p{Cc}\p{Cs}\u200b\u200c\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/u.test(value) &&
    /[\p{L}\p{N}\p{P}\p{S}]/u.test(value.replace(/[\p{Default_Ignorable_Code_Point}\u2800]/gu, ''))
  );
}
let segmenter;
export function glyphs(line) {
  if (globalThis.Intl?.Segmenter) {
    segmenter ??= new Intl.Segmenter('zh', { granularity: 'grapheme' });
    return Array.from(segmenter.segment(line), (x) => x.segment);
  }
  // Ink hosts without Intl.Segmenter still keep common joined emoji, accents,
  // skin tones and flag pairs intact when crossing a line or page boundary.
  const out = [];
  for (const point of line) {
    const last = out[out.length - 1];
    if (
      last &&
      (point === '\u200d' ||
        (last.endsWith('\u200d') && /\p{Extended_Pictographic}/u.test(point)) ||
        /[\p{M}\u{1f3fb}-\u{1f3ff}]/u.test(point) ||
        (/^[\u{1f1e6}-\u{1f1ff}]$/u.test(last) && /[\u{1f1e6}-\u{1f1ff}]/u.test(point)))
    ) {
      out[out.length - 1] += point;
    } else out.push(point);
  }
  return out;
}
export function readBand(band) {
  const { lowHz, highHz, days, maxDays } = band || {};
  if (
    !Number.isFinite(lowHz) ||
    !Number.isFinite(highHz) ||
    lowHz <= 0 ||
    highHz <= lowHz ||
    !Number.isInteger(days) ||
    days < 7 ||
    days > maxDays ||
    maxDays !== 28
  )
    return null;
  for (let digits = 1; digits <= 4; digits++) {
    const low = lowHz.toFixed(digits),
      high = highHz.toFixed(digits);
    if (low !== high && low.length <= 8 && high.length <= 8 && Number(low) > 0)
      return { label: low + '–' + high + ' Hz', days, maxDays };
  }
  return null;
}
export function spokenName(value) {
  // Strip only trailing ASR sentence punctuation from the nickname, before
  // showing it. A dictated message is never rewritten this way.
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) return '';
  const line = (value.normalize?.('NFC') ?? value)
    .trim()
    .replace(/[。．.!！?？]+$/u, '')
    .trim()
    .replace(/ +/g, ' ');
  if (!line || Array.from(line).length > 48 || /[^\S ]/.test(line)) return '';
  const chunks = glyphs(line);
  return chunks.length <= 12 &&
    chunks.every(
      (x) =>
        x === ' ' ||
        /[\p{L}\p{N}\p{P}\p{S}]/u.test(x.replace(/\p{Default_Ignorable_Code_Point}/gu, '')),
    )
    ? line
    : '';
}
// Split a two-row page at a nearby sentence boundary if both rows fit.
// Count graphemes and preserve every original character, including spaces.
export function messageLines(text) {
  const chars = glyphs(text),
    n = chars.length;
  if (n <= 18) return [text];
  if (n > 36) {
    const lines = [];
    for (let i = 0; i < n; i += 36) lines.push(...messageLines(chars.slice(i, i + 36).join('')));
    return lines;
  }
  const mark = /[。！？；，、：.!?,;:…]/u;
  let best = 0,
    cost = Infinity;
  for (let i = n - 18; i <= 18; i++) {
    const offset = Math.abs(i - n / 2);
    const score =
      offset +
      (mark.test(chars[i]) || /[（「“《【(]/u.test(chars[i - 1]) ? 9 : 0) -
      (mark.test(chars[i - 1]) ? Math.min(4, n / 6) : 0);
    if (score < cost) {
      best = i;
      cost = score;
    }
  }
  return [chars.slice(0, best).join(''), chars.slice(best).join('')];
}
export const safeLine = (v, limit) =>
  typeof v === 'string' &&
  !!v.trim() &&
  Array.from(v).length <= limit &&
  !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/.test(v);

// Stage presence is a capability of a dedicated public-replay profile only.
// Neither a legacy replay nor an unrelated personal profile can opt out of
// normal location authorization by returning a current-looking sample.
export const isRealSource = (value) => value === 'personal' || value === 'public-replay';
export function readProfile(frame, now, expected = frame?.source, timing = {}) {
  const s = frame?.settings;
  const personal = isRealSource(frame?.source);
  if (
    frame?.source !== expected ||
    (!personal && frame?.source !== 'simulated') ||
    (personal && (typeof frame.ready !== 'boolean' || !genders.includes(s?.gender))) ||
    !safeLine(s?.userId, 48) ||
    ![null, ...choices].includes(s.preference) ||
    (s.onboarded !== (s.preference !== null) && !(personal && s.onboarded === false)) ||
    !isThreshold(s.threshold) ||
    (s.impactStyle !== undefined && !impactStyles.includes(s.impactStyle)) ||
    (s.chargeLevel !== undefined && !chargeKeys.includes(s.chargeLevel))
  )
    throw Error('profile');
  const {
    userId,
    preference,
    threshold,
    onboarded,
    impactStyle = 'shy',
    chargeLevel = DEFAULT_CHARGE_LEVEL,
  } = s;
  const result = {
    settings: { userId, preference, threshold, onboarded, impactStyle, chargeLevel },
    sample: null,
  };
  const { live, portrait: p } = frame;
  let { sampledAt } = frame;
  if (personal) {
    result.source = frame.source;
    if (frame.source === 'public-replay' && frame.wearable === true) {
      if (frame.demoPeer !== undefined) throw Error('profile');
      result.wearable = true;
      // A Mac reply was stamped between request and arrival. Keep a prior
      // offset inside that interval or use its conservative upper bound.
      // Counting transit time never gives a late result extra lifetime.
      if (Number.isSafeInteger(frame.serverAt) && frame.serverAt > 0) {
        result.serverAt = frame.serverAt;
        const lower = frame.serverAt - now;
        const upper = frame.serverAt - Math.min(now, timing.sentAt ?? now);
        // A replayed snapshot is not a new clock observation. Recalculating
        // the offset on each retry would keep the same sample fresh forever.
        result.serverOffset =
          timing.offset >= lower && (timing.offset <= upper || frame.serverAt <= timing.serverAt)
            ? timing.offset
            : upper;
        if (Number.isSafeInteger(sampledAt) && sampledAt > 0)
          sampledAt = sampledAt <= frame.serverAt ? sampledAt - result.serverOffset : null;
      }
    }
    if (!onboarded) result.settings.preference = null;
    if (['generated', 'rokid', 'custom'].includes(frame.nameSource))
      result.nameSource = frame.nameSource;
    result.settings.gender = s.gender;
    result.ready = frame.ready;
    // A historical baseline and an instantaneous reading have separate
    // lifetimes. In particular, yesterday's baseline is still useful today.
    const valid = (n, min, max) => Number.isFinite(n) && n >= min && n <= max;
    const days = p?.days;
    if (frame.ready && Number.isInteger(days) && valid(days, 7, 28)) {
      const band = readBand(p.band);
      result.history = {
        days,
        band: band?.days === days ? band : null,
        frequency: valid(p.frequencyHz, 0.01, 150) ? p.frequencyHz : null,
        sleep: valid(p.sleepHours, 0, 24) ? p.sleepHours : null,
        rest: valid(p.restingBpm, 30, 150) ? p.restingBpm : null,
        historyHz: band?.days === days ? readHistory(p, result.serverAt ?? now) : [],
        trend:
          Array.isArray(p.trendHz) &&
          p.trendHz.length >= 2 &&
          p.trendHz.every((n) => valid(n, 0.01, 150))
            ? p.trendHz.slice(-28)
            : [],
      };
    }
    if (frame.source === 'public-replay' && !result.wearable) {
      if (frame.demoPeer === 'ai') result.demoPeer = 'ai';
      // Even if a faulty service includes a fresh-looking reading, historical
      // public days can never supply this wearer's pulse or current step count.
      result.liveStatus = 'replay';
      return result;
    }
    result.liveStatus = 'missing';
    const bpm = valid(live?.heartRateBpm, 25, 250) ? live.heartRateBpm : null;
    const steps = Number.isInteger(live?.steps) && valid(live.steps, 0, 100000) ? live.steps : null;
    if (
      Number.isSafeInteger(sampledAt) &&
      sampledAt > 0 &&
      sampledAt <= now &&
      (bpm != null || (steps != null && (result.wearable || live?.heartRateBpm == null)))
    ) {
      if (now - sampledAt >= FRESH_MS) result.liveStatus = 'expired';
      else {
        result.liveStatus = 'fresh';
        result.sample = { sampledAt, bpm, steps };
      }
    }
    return result;
  }
  if (!Number.isSafeInteger(sampledAt) || Math.abs(now - sampledAt) >= FRESH_MS) return result;
  const number = (x) => (Number.isFinite(x) && x >= 0 ? x : null);
  const trend = p?.trendHz;
  result.sample = {
    sampledAt,
    bpm: number(live?.heartRateBpm),
    steps: number(live?.steps),
    band: readBand(p?.band),
    days: number(p?.days),
    sleep: number(p?.sleepHours),
    rest: number(p?.restingBpm),
    trend:
      Array.isArray(trend) && trend.length >= 2 && trend.every((v) => number(v) !== null)
        ? trend.slice(-28)
        : [],
  };
  return result;
}

function geometry({ w, h, boxes, mask, lock }) {
  const box = boxes?.[0];
  if (
    ![w, h].every((n) => Number.isFinite(n) && n > 0) ||
    !Array.isArray(boxes) ||
    boxes.length !== 1 ||
    lock !== 0 ||
    !Array.isArray(box) ||
    box.length !== 4 ||
    !box.every((n) => Number.isFinite(n) && n >= 0 && n <= 1) ||
    box[2] <= 0 ||
    box[3] <= 0 ||
    box[0] + box[2] > 1.0002 ||
    box[1] + box[3] > 1.0002 ||
    !Array.isArray(mask) ||
    !mask.length ||
    mask.length > 256 ||
    !mask.every(
      (row) =>
        Array.isArray(row) &&
        row.length % 2 === 0 &&
        row.length <= 192 &&
        row.every((x, i) => Number.isInteger(x) && x >= 0 && x <= 192 && (!i || x >= row[i - 1])),
    )
  ) {
    throw Error('result');
  }
  // The stable frame must contain an actual foreground contour. A broken
  // result must not unlock an invitation or appear as an empty scene.
  const [x, y, width, height] = box;
  if (
    !mask.some((row, i) => {
      const v = (i + 0.5) / mask.length;
      return (
        v >= y - 0.01 &&
        v <= y + height + 0.01 &&
        row.some(
          (a, j) => j % 2 === 0 && row[j + 1] > a && row[j + 1] / 192 > x && a / 192 < x + width,
        )
      );
    })
  )
    throw Error('result');
  return { w, h, mask, boxes: [box], lock: 0 };
}
export const FOLLOW_INTERVAL_MS = 200;
export const MAX_FRAME_AGE_MS = 1200;
export const STILL_CANDIDATE_MS = 10000;
export const validMomentId = (value) =>
  typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value) && value !== 'none';

// Never infer contact from a successful photo, or draw a nearby account over
// a camera frame. The calling endpoint determines which grant is acceptable.
export function readRoute(frame, now, route, shot = {}) {
  const demo = route === 'nearby' && shot.demoPeer === 'ai';
  if (frame?.state === 'empty') {
    if (frame.demoPeer !== undefined || (demo && Object.keys(frame).length !== 1))
      throw Error('result');
    return null;
  }
  if (frame?.demoPeer !== (demo ? 'ai' : undefined)) throw Error('result');
  const { score, appliedThreshold, matchId, expiresAt, canContact } = frame || {};
  if (
    frame?.state !== 'found' ||
    frame.route !== route ||
    !validMomentId(matchId) ||
    !Number.isSafeInteger(expiresAt) ||
    !['personal', 'nearby'].includes(route) ||
    typeof canContact !== 'boolean' ||
    (route === 'personal' && canContact) ||
    (demo && !canContact)
  )
    throw Error('result');
  impactIntensity(score, appliedThreshold);
  if (expiresAt <= now) throw Error('expired');
  if (route === 'personal') {
    // Only the explicitly requested wearable still can carry an absolute
    // retention deadline. Never infer permission from a missing follow flag.
    if (shot.still === true) {
      const { stillUntil } = frame;
      if (
        shot.wearable !== true ||
        frame.follow !== false ||
        !Number.isSafeInteger(stillUntil) ||
        stillUntil > expiresAt ||
        stillUntil > now + STILL_CANDIDATE_MS
      )
        throw Error('result');
      if (stillUntil <= now) throw Error('expired');
      return { ...readMatch(frame, now, shot), route, canContact, stillUntil };
    }
    if (frame.stillUntil !== undefined || (shot.wearable && frame.follow !== true))
      throw Error('result');
    return { ...readMatch(frame, now, shot), route, canContact };
  }
  const allowed = [
    'state',
    'route',
    'canContact',
    'score',
    'appliedThreshold',
    'matchId',
    'expiresAt',
    ...(demo ? ['demoPeer'] : []),
  ];
  if (Object.keys(frame).some((key) => !allowed.includes(key))) throw Error('result');
  return {
    route,
    canContact,
    score,
    appliedThreshold,
    matchId,
    expiresAt: Math.min(expiresAt, now + 90000),
    ...(demo ? { demoPeer: 'ai' } : {}),
  };
}

// Read only the receipt for this grant. No location, photo, transcript or
// other server metadata is needed by the renderer.
export function readReceipt(reply, grant) {
  const current = reply?.current;
  if (current === null || (current && current.matchId !== grant.matchId)) throw Error('expired');
  if (
    !current ||
    current.route !== grant.route ||
    (current.demoPeer !== undefined && current.demoPeer !== grant.demoPeer) ||
    (grant.demoPeer === 'ai' && current.place != null && current.place !== '') ||
    current.score !== grant.score ||
    current.appliedThreshold !== grant.appliedThreshold ||
    typeof current.saved !== 'boolean' ||
    current.hasSnapshot !== (grant.route === 'personal')
  )
    throw Error('result');
  return current.saved;
}

export function readMatch(frame, now, shot = {}) {
  if (frame?.state === 'empty') return null;
  const fallback = typeof shot === 'number' ? shot : shot.threshold;
  const { score, matchId, expiresAt, appliedThreshold = fallback, follow } = frame || {};
  const { impactStyle = 'shy', chargeLevel = DEFAULT_CHARGE_LEVEL } = shot;
  if (
    frame?.state !== 'found' ||
    !impactStyles.includes(impactStyle) ||
    !chargeKeys.includes(chargeLevel) ||
    !safeLine(matchId, 128) ||
    !Number.isSafeInteger(expiresAt) ||
    (follow !== undefined && typeof follow !== 'boolean')
  )
    throw Error('result');
  impactIntensity(score, appliedThreshold);
  if (expiresAt <= now) throw Error('expired');
  return {
    ...geometry(frame),
    score,
    appliedThreshold,
    impactStyle,
    chargeLevel,
    matchId,
    expiresAt,
    follow: follow === true,
  };
}
// A refresh carries geometry only. It cannot issue a new grant, change the
// winning score, extend the original deadline or read a new preference.
export function readTracking(frame, previous, seq) {
  if (
    !previous?.follow ||
    frame?.matchId !== previous.matchId ||
    frame?.seq !== seq ||
    !Number.isSafeInteger(seq) ||
    seq < 1
  )
    throw Error('result');
  if (frame.state === 'lost') return null;
  if (frame.state !== 'tracking' || frame.w !== previous.w || frame.h !== previous.h)
    throw Error('result');
  return { ...previous, ...geometry(frame) };
}

// Milliseconds and completed directional strokes. The Mac input proxy, motion
// preview and the recognizer all use the same rule. No calibration is implied.
function rhythm(name, swipes, average) {
  return Object.freeze({ name, swipes, average, window: (swipes - 1) * average });
}
export const CHARGE_LEVELS = Object.freeze({
  ripple: rhythm('微澜', 4, 260),
  wave: rhythm('逐浪', 6, 240),
  surge: rhythm('潮涌', 8, 220),
});
export const chargeKeys = Object.keys(CHARGE_LEVELS);
export const DEFAULT_CHARGE_LEVEL = 'wave';
export function chargeRule(level = DEFAULT_CHARGE_LEVEL) {
  if (!chargeKeys.includes(level)) throw Error('chargeLevel');
  return CHARGE_LEVELS[level];
}
export const SWIPES = chargeRule().swipes;
export const SWIPE_MIN = 60;
export const SWIPE_GAP = 300;
export const SWIPE_WINDOW = chargeRule().window;
export const SWIPE_DECAY = 440;
export const MIN_TRAVEL = 0.5;
export const LEAP_LINE = 0.49;
export const HINT_DELAY = 10000;
export const HINT_DURATION = 3000;
// Positive y points down the lens. One completed stroke lifts every level
// by exactly the same fraction of screen height, to one shared surface.
export function tideFraction(level, strokes = 0) {
  const { swipes } = chargeRule(level);
  return LEAP_LINE + 0.056 * (swipes - Math.max(0, Math.min(swipes, strokes)));
}
// The cue and canvas share the same take-off, crest and splash instants.
export const LEAP = Object.freeze({ launch: 330, crest: 780, splash: 1230, end: 2050 });

// Only the desktop proxy provides a normalized travel distance. Glasses report
// completed direction events, never measured temple travel or finger pressure.
export function stroke(last, direction, now, distance, level) {
  const { swipes, window } = chargeRule(level);
  const gap = now - (last?.at ?? -Infinity);
  if (
    ![-1, 1].includes(direction) ||
    !Number.isFinite(now) ||
    (distance !== undefined &&
      (!Number.isFinite(distance) || distance < MIN_TRAVEL || distance > 1))
  )
    return { direction, at: now, started: now, count: 0, energy: 0 };
  if (last && gap >= 0 && gap < SWIPE_MIN && last.direction === direction) return last;
  if (last && gap < SWIPE_MIN) return { direction, at: now, started: now, count: 0, energy: 0 };
  const fits =
    last?.count > 0 &&
    last.direction !== direction &&
    gap <= SWIPE_GAP &&
    now - last.started <= window;
  const started = fits ? last.started : now,
    count = fits ? last.count + 1 : 1;
  const tempo =
    count > 1 ? 1 - ((now - started) / (count - 1) - SWIPE_MIN) / (SWIPE_GAP - SWIPE_MIN) : 0;
  const energy = (count / swipes) * (0.62 + 0.38 * tempo);
  return { direction, at: now, started, count, energy };
}

const failures = {
  offline: '未连到 Mac',
  network: '眼镜未联网',
  bluetooth: '请连接同一热点',
  private: '设备授权无效',
  origin: '连接被拒绝',
  contact_not_allowed: '暂时无法联系',
  voice_not_allowed: '语聊邀请已失效',
  service: '服务暂不可用',
  permission: '请允许相机权限',
  camera: '相机未就绪',
  followUnavailable: '无法连续取景',
  image: '取景失败',
  large: '照片过大',
  cameraTimeout: '相机超时',
  upload: '照片传输失败',
  timeout: '识别超时',
  busy: '服务正忙',
  model: '识别暂不可用',
  result: '结果不完整',
  profile: '设置暂不可用',
  profile_changed: '资料来源已更换',
  expired: '本轮已过期',
  invalid_settings: '请检查输入内容',
  settings_unavailable: '保存失败',
  memory_unavailable: '记录未确认',
  feedback_unavailable: '这次无法标注',
  invalid_feedback: '标注未确认',
  onboarding_required: '请先设置心动偏好',
  geo_denied: '未获定位权限',
  geo_timeout: '定位超时',
  geo_stale: '位置已过期',
  geo_accuracy: '位置不够准确',
  geo_unavailable: '暂时无法定位',
  peer_unbound: '暂时无法送达',
  delivery_unavailable: '暂时无法送达',
  peer_unavailable: '暂时无法送达',
  receiving_disabled: '暂时无法送达',
  rtm_unavailable: '信令暂不可用',
  rtm_unconfirmed: '未确认收到',
  encounter_busy: '上一轮尚未结束',
  message_limit: '本轮消息已满',
  invalid_message: '请重新听写',
  media_unavailable: '语聊暂不可用',
  voice_unavailable: '语音暂不可用',
  no_sentence: '没听清这句话',
  MICROPHONE: '请检查麦克风权限',
  AUDIO: '声音未恢复',
  UNSUPPORTED: '设备暂不支持语音',
  TIMEOUT: '语音连接超时',
  MEDIA: '语音连接中断',
  BACKEND: '语音服务不可用',
  AGENT: '鲸遇暂时没接通',
  CONFIGURATION: '语音通道不可用',
};
export function explain(error, fallback = '连接中断') {
  const code = error?.code || error?.message;
  return typeof failures[code] === 'string' ? failures[code] : fallback;
}

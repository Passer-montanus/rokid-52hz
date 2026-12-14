import {
  choices,
  frequencyDays,
  genders,
  letterPhases,
  FIRST_LETTER_MS,
  FINAL_GRACE_MS,
  validQuestion,
  validRating,
  validClip,
  MIN_TRAVEL,
  impactStyles,
  impactIntensity,
  impactTiming,
  isRealSource,
  readProfile,
  readVoiceModels,
  readMatch,
  readRoute,
  readReceipt,
  validMomentId,
  readTracking,
  safeLine,
  MAX_FRAME_AGE_MS,
  FOLLOW_INTERVAL_MS,
  validBody,
  glyphs,
  spokenName,
  stroke,
  chargeRule,
  chargeKeys,
  LEAP,
  HINT_DELAY,
  SWIPE_GAP,
  SWIPE_DECAY,
  FRESH_MS,
  explain,
} from './model.js';
import { createInvitation } from './encounter.js';
import { photoSize } from './geometry.js';
import { menuRows, modelLabel } from './menus.js';
import { createVisibility, POSITION_AGE } from './visibility.js';

const AIM_MS = 7600,
  WARM_UP_MS = 400,
  STILL_AIM_MS = 1400,
  PROBE_GAP_MS = 1000,
  MAX_PROBES = 7;

export const INTRO_MS = 2000;
export const OPENING_MS = 5000;
const GUIDE_KEY = 'jingyu.guide.1.0.8';
export const WELCOME_MS = 2000;
export const ENDING_MS = 1220;
export const SEARCH_MS = 1440;
export const realClock = {
  now: () => Date.now(),
  setTimeout: (f, t) => setTimeout(f, Math.ceil(t)),
  clearTimeout: (t) => {
    if (t != null) clearTimeout(t);
  },
};
const endpoints = ['unread', 'pending', 'invite', 'text', 'approved', 'joining', 'room', 'sending'];
const arrows = ['ArrowUp', 'ArrowDown'];
const validKeys = [...arrows, 'ArrowLeft', 'ArrowRight', 'Enter', 'Backspace'];
const titles = {
  boot: '正在连接',
  intro: '鲸遇',
  story: '鲸遇',
  preference: '你期待遇见谁？',
  welcome: '心动偏好已保存',
  ready: '向海而歌',
  choose: '鲸遇',
  gender: '我的性别',
  locating: '寻找附近同频',
  personal: '个人心动',
  feedback: '这次心动了吗？',
  retaining: '正在确认本轮',
  recording: '正在记录',
  data: '我的数据',
  frequency: '我的频率',
  settings: '设置',
  profile: '我的资料',
  id: '鲸名',
  recordDetail: '记录详情',
  heartSettings: '心动设置',
  impactStyle: '心动动效',
  threshold: '心动阈值',
  chargeLevel: '心动节奏',
  probe: '正在检查连接',
  saving: '正在保存',
  search: '寻找同频',
  found: '找到 Ta',
  empty: '仍需孤独遨游',
  pair: '同频中',
  interact: '鲸遇',
  dictate: '连接声网',
  review: '确认内容',
  compose: '写一封信',
  suggesting: '在找合适的问题',
  questions: '选个问题',
  preparing: '正在检查文字',
  tone: '来信提示',
  attachment: '附个小动作',
  confirmLetter: '确认送出',
  delivering: '正在投送',
  unread: '已送达 · 未读',
  invite: '正在发出邀请',
  pending: '等待对方同意',
  approved: '对方已同意',
  joining: '正在加入',
  room: '实时聊天',
  text: '文字聊天',
  sending: '正在发送',
  assistant: '连接鲸遇',
  expired: '本轮已过期',
};

// Time, device services and rendering are the only environment-specific parts.
// A phase owns its work. A consent scope, separately, can span several phases.
export function createLens({
  api,
  real = api?.real === true,
  voice,
  sound = {},
  render = () => {},
  exit = () => {},
  clock = realClock,
  getStorage = () => localStorage,
}) {
  let s = { phase: 'hidden' },
    visible = false,
    epoch = 0,
    work,
    reading,
    receiptCheck,
    call,
    invitation,
    frame;
  let stream,
    singleNext = false,
    chargeTimer,
    letter,
    serial = 0;
  let profile,
    match,
    visibility,
    alternate = false,
    previousTap,
    menuIndex = 0,
    settingIndex = 0;
  const now = clock.now;
  const modelSettings =
    real && typeof api.voiceModels === 'function' && typeof api.setVoiceModel === 'function';
  let models,
    account,
    nearbyWatch,
    profileIndex = 0,
    openedStory = false;
  let guideDone = false;
  function needsInstallGuide() {
    if (!real || !profile?.serverAt || guideDone) return false;
    try {
      guideDone = getStorage().getItem(GUIDE_KEY) === '1';
    } catch {}
    return !guideDone;
  }
  function finishInstallGuide() {
    if (!real || !profile?.serverAt) return;
    guideDone = true;
    // Retain just an acknowledgement. Preferences stay on the Mac.
    try {
      getStorage().setItem(GUIDE_KEY, '1');
    } catch {}
  }
  let inputAfter = 0,
    nextProfileAt = 0;
  function readOwnProfile(data, sentAt) {
    if (
      real &&
      profile &&
      (data?.source !== profile.source ||
        (profile.wearable === true) !==
          (data?.source === 'public-replay' && data?.wearable === true))
    )
      throw Error('profile_changed');
    if (real && !isRealSource(data?.source)) throw Error('profile');
    return readProfile(data, now(), real ? data.source : 'simulated', {
      sentAt,
      offset: profile?.serverOffset,
      serverAt: profile?.serverAt,
    });
  }
  // Only absolute server deadlines cross clock domains. Drawing, gesture
  // timing and local request timeouts always stay on the glasses' clock.
  function localReply(frame) {
    const offset = profile?.serverOffset;
    if (!offset || !Number.isSafeInteger(frame?.expiresAt)) return frame;
    const result = { ...frame, expiresAt: frame.expiresAt - offset };
    if (Number.isSafeInteger(frame.stillUntil)) result.stillUntil -= offset;
    return result;
  }
  const timers = new Set();
  function publish() {
    if (visible) render(s);
  }
  function patch(fields) {
    s = { ...s, ...fields };
    publish();
  }
  function live(key) {
    return visible && key === epoch;
  }
  function later(ms, fn) {
    const key = epoch;
    const task = clock.setTimeout(
      () => {
        timers.delete(task);
        if (live(key)) fn();
      },
      Math.max(0, ms),
    );
    timers.add(task);
    return task;
  }
  function clear(task) {
    if (task != null) clock.clearTimeout(task);
    timers.delete(task);
  }
  function hush() {
    try {
      sound.stop?.();
    } catch {}
  }
  function play(name) {
    try {
      Promise.resolve(sound.play?.(name)).catch(() => {});
    } catch {}
  }
  function stopCall() {
    const old = call;
    call = null;
    try {
      Promise.resolve(old?.stop()).catch(() => {});
    } catch {}
  }
  function clearPhase() {
    epoch++;
    if (['found', 'impactStyle', 'pair'].includes(s.phase)) hush();
    chargeTimer = null;
    for (const t of timers) if (t != null) clock.clearTimeout(t);
    timers.clear();
    work?.abort();
    work = null;
    reading?.abort();
    reading = null;
    receiptCheck?.abort();
    receiptCheck = null;
    stopCall();
  }
  function stopInvitation() {
    const old = invitation;
    invitation = null;
    frame = null;
    old?.close();
  }
  // A nearby poll can move the idle deadline while the wearer remains on
  // the same screen. Re-read it without resetting the screen or its controls.
  function watchExpiry(item, onExpired) {
    const check = () => {
      const left = item.expiresAt - now();
      if (left > 0) later(left, check);
      else onExpired();
    };
    later(item.expiresAt - now(), check);
  }
  function show(phase, fields = {}, keepReadout = false) {
    // Consent can outlive a nearby grant. Keep the AI label only for this
    // invitation, never for a normal search made from the same replay profile.
    const aiPeer = match?.demoPeer === 'ai' || (invitation && s.demoPeer === 'ai');
    if (phase !== 'found') stopFollowing();
    if (letter && !composing(phase, fields.purpose)) clearLetter();
    if (!keepReadout) clearPhase();
    s = { phase, title: titles[phase] || '', at: now(), cursor: 0, tip: '', ...fields };
    if (real) {
      s.real = true;
      s.replay = profile?.source === 'public-replay';
      if (profile?.wearable) s.wearable = true;
      if (aiPeer || (phase === 'choose' && profile?.demoPeer === 'ai')) s.demoPeer = 'ai';
      const rows = menuRows(phase, s);
      if (rows) s.rows = rows;
      if (match?.stillUntil != null) later(match.stillUntil - now(), () => expired('单拍已过期'));
      else if (match) watchExpiry(match, expired);
      // Keep watching the nearby grant while the wearer is composing or
      // dictating, too. Once an invitation exists its own heartbeat takes over.
      if (
        match?.route === 'nearby' &&
        !match.stage &&
        !['found', 'pair'].includes(phase) &&
        !['assistant', 'pending', 'invite', 'unread', 'delivering'].includes(phase)
      )
        checkMoment(2200);
    }
    if (letter) watchExpiry(letter, () => expired('这封信已过期'));
    publish();
    return epoch;
  }
  function request() {
    work?.abort();
    work = new AbortController();
    return work.signal;
  }
  function hide() {
    visible = false;
    stopAccount();
    stopFollowing();
    singleNext = false;
    clearLetter();
    clearPhase();
    stopInvitation();
    hush();
    releaseRound();
    profile = previousTap = null;
    models = undefined;
    alternate = false;
    settingIndex = menuIndex = profileIndex = inputAfter = 0;
    s = { phase: 'hidden' };
  }
  function quit() {
    hide();
    exit();
  }
  function open() {
    if (visible) return;
    visible = true;
    void boot();
  }
  function sourceChanged(error) {
    if (needsPreference(error)) return true;
    if (!real || error?.message !== 'profile_changed') return false;
    stopAccount();
    releaseRound();
    hush();
    profile = null;
    models = undefined;
    show('bootError', { title: explain(error), tip: '轻点重新读取 · 双击退出' });
    return true;
  }
  async function boot() {
    const key = show('boot');
    const unavailable = (e) =>
      show('bootError', { title: explain(e, '暂时连不上 Mac'), tip: '轻点重连 · 双击退出' });
    later(4800, () => unavailable(Error('offline')));
    try {
      const sentAt = now();
      const data = await api.profile(request());
      if (!live(key)) return;
      profile = readOwnProfile(data, sentAt);
      nextProfileAt = now() + 5000;
      if (profile.settings.onboarded && !needsInstallGuide()) return real ? enter() : home();
      // An unfinished foreground visit resumes the wheel. A fresh Page
      // never treats a local flag as permission to enter the product.
      if (real && openedStory)
        return profile.settings.onboarded ? preference(true) : requirePreference();
      opening();
    } catch (e) {
      if (live(key)) unavailable(e);
    }
  }
  function opening() {
    openedStory = true;
    const start = now();
    show('intro', { at: start });
    play('intro');
    later(INTRO_MS - (now() - start), () => {
      show('story', { at: start + INTRO_MS });
      later(OPENING_MS - (now() - start), () => preference(true));
    });
  }
  function preference(first, cursor = choices.indexOf(profile.settings.preference)) {
    hush();
    show('preference', { first, cursor: cursor < 0 ? choices.indexOf('any') : cursor });
  }
  function requirePreference() {
    openedStory = true;
    stopAccount();
    stopInvitation();
    stopFollowing();
    releaseRound();
    models = undefined;
    profile = { ...profile, settings: { ...profile.settings, onboarded: false, preference: null } };
    preference(true);
  }
  function needsPreference(error) {
    if (!real || !visible || !profile) return false;
    const code = typeof error === 'string' ? error : error?.message;
    if (code !== 'onboarding_required' && error?.code !== 'ONBOARDING_REQUIRED') return false;
    requirePreference();
    return true;
  }
  function stopAccount() {
    if (!account) return;
    const active = account;
    account = null;
    clock.clearTimeout(active.timer);
    active.control.abort();
  }
  function automaticName() {
    return profile?.settings.onboarded && ['generated', 'rokid'].includes(profile.nameSource);
  }
  // Account work is optional and belongs to one foreground visit. It may
  // survive menu navigation, never a profile edit, a new visit or a hide.
  async function syncName() {
    if (!real || !automaticName() || !api.accountName || !api.syncAccount) return;
    stopAccount();
    const job = (account = { control: new AbortController() });
    const { signal } = job.control;
    const current = () => visible && job === account && automaticName();
    job.timer = clock.setTimeout(() => {
      if (job === account) stopAccount();
    }, 4000);
    try {
      const userName = await api.accountName(signal);
      if (!current() || typeof userName !== 'string' || !userName.trim()) return;
      const reply = await api.syncAccount(userName, signal);
      if (!current() || !isRealSource(reply?.source)) return;
      const next = readOwnProfile(reply);
      if (!next.settings.onboarded) return requirePreference();
      // Account sync can finish after a fresher sensor read or after a
      // match starts. Never reset its readings, deadlines or clock offset.
      profile = { ...profile, nameSource: next.nameSource, settings: next.settings };
      if (s.phase === 'settings' || s.phase === 'profile') {
        const settings = profile.settings;
        patch({ settings, rows: menuRows(s.phase, { ...s, settings }) });
      }
    } catch (error) {
      if (current()) sourceChanged(error);
    } finally {
      if (job === account) stopAccount();
    }
  }
  function enter() {
    if (!profile.settings.onboarded) return requirePreference();
    home();
    void syncName();
  }
  function home() {
    if (real && !profile.settings.onboarded) return requirePreference();
    singleNext = false;
    stopInvitation();
    hush();
    releaseRound();
    alternate = false;
    readout('ready', real ? { title: '鲸遇' } : {});
    // Prefetch only for the foreground UI. Choosing a route cancels this
    // read; speech never waits for a model-list round trip.
    if (modelSettings && !models) void voiceModel('prefetch');
  }
  function endRound() {
    if (!visible || s.phase === 'ending') return;
    const solo = match?.route === 'personal';
    // Stop locally before even the first transition frame. Cleanup receipts
    // are intentionally fire-and-forget and cannot re-enter a finished round.
    stopCall();
    stopFollowing();
    stopInvitation();
    clearLetter();
    releaseRound();
    hush();
    singleNext = alternate = false;
    show('ending', { solo });
    later(ENDING_MS, () => {
      inputAfter = now() + 180;
      home();
    });
  }
  function backToSearch() {
    stopFollowing();
    stopInvitation();
    releaseRound();
    hush();
    show('search', {
      paused: true,
      capturing: false,
      at: now() - 1700,
      tip: '轻点重新寻找 · 双击回首页',
    });
  }
  function readings() {
    const value = sample();
    if (!real) return { sample: value, offline: !value };
    return {
      sample: value,
      history: profile.history,
      ready: profile.ready,
      liveStatus: !value && profile.liveStatus === 'fresh' ? 'expired' : profile.liveStatus,
    };
  }
  function sample() {
    const value = profile?.sample;
    return value && Math.abs(now() - value.sampledAt) < FRESH_MS ? value : null;
  }
  function onWearableReadout() {
    return real && profile?.wearable && ['ready', 'data', 'frequency'].includes(s.phase);
  }
  function readout(phase, fields) {
    // The three views share one reading and expiry timer. A slow hotspot
    // response may finish on any of them, but never after leaving the group.
    const continuing = onWearableReadout();
    show(phase, { ...readings(), ...fields }, continuing);
    if (!continuing) pollProfile();
  }
  function data() {
    readout('data');
  }
  function frequency() {
    readout('frequency', { daysShown: 7 });
  }
  function zoom(days, direct = true) {
    if (!visible || s.phase !== 'frequency' || !Number.isFinite(days)) return;
    const daysShown = Math.min(30, Math.max(7, Math.round(days)));
    if (daysShown === s.daysShown) return;
    patch({ daysShown, zoomFrom: direct ? daysShown : s.daysShown, zoomAt: now() });
  }
  function pollProfile(immediate = false) {
    const key = epoch;
    let expiry;
    // Data is a static screen. Invalidate it at the sample's own deadline even
    // while a refresh is pending, without waiting for the next animation frame.
    function watchSample() {
      clear(expiry);
      if (!s.sample) return;
      expiry = later(s.sample.sampledAt + FRESH_MS - now(), () => {
        profile.sample = null;
        patch(readings());
      });
    }
    watchSample();
    async function refresh() {
      // Voice-model prefetch uses work. It must never cancel this read.
      const controller = (reading = new AbortController());
      const { signal } = controller;
      const limit = later(4200, () => {
        if (!signal.aborted) {
          controller.abort();
          if (reading === controller) reading = null;
          miss();
        }
      });
      function miss() {
        clear(expiry);
        profile.sample = null;
        if (real) profile.liveStatus = 'offline';
        nextProfileAt = now() + 4000;
        patch(readings());
        later(4000, refresh);
      }
      try {
        const sentAt = now();
        const next = await api.profile(signal);
        if (!live(key) || signal.aborted) return;
        clear(limit);
        const fresh = readOwnProfile(next, sentAt);
        // A slow sensor sample must not mask a fresh server requirement.
        if (real && !fresh.settings.onboarded) {
          profile = fresh;
          return requirePreference();
        }
        if (fresh.sample && profile.sample && fresh.sample.sampledAt < profile.sample.sampledAt) {
          miss();
          return;
        }
        profile = fresh;
        if (!profile.settings.onboarded) return opening();
        nextProfileAt = now() + 5000;
        patch(readings());
        watchSample();
        later(5000, refresh);
      } catch (error) {
        if (!live(key) || signal.aborted) return;
        clear(limit);
        if (sourceChanged(error)) return;
        miss();
      } finally {
        if (reading === controller) reading = null;
      }
    }
    // Navigating between the three readouts must not reset the poll interval.
    // Re-entering after a long interaction should fetch immediately.
    if (real && profile.wearable) {
      const wait = Math.min(5000, nextProfileAt - now());
      if (immediate || wait <= 0) void refresh();
      else later(wait, refresh);
    } else if (!real && (['data', 'frequency'].includes(s.phase) || !s.sample)) void refresh();
    else if (real) later(5000, refresh);
    else
      later(Math.min(5000, Math.max(0, FRESH_MS - (now() - s.sample.sampledAt) - 4200)), refresh);
  }
  function settings(index = settingIndex, tip = '') {
    settingIndex = index;
    show('settings', {
      cursor: index,
      settings: profile.settings,
      tip,
      ...(modelSettings ? { modelLabel: modelLabel(models) } : {}),
    });
    if (modelSettings && !models) void voiceModel('prefetch');
  }
  function myProfile(index = profileIndex, tip = '') {
    profileIndex = index;
    show('profile', { cursor: index, settings: profile.settings, tip });
  }
  async function voiceModel(action, selected) {
    const save = action === 'save';
    const silent = action === 'prefetch';
    if (!modelSettings) {
      if (!silent) show('modelError', { title: '模型暂不可用', tip: '轻点重新读取 · 双击返回' });
      return;
    }
    if (save && !models?.available.includes(selected)) return;
    const key = silent
      ? epoch
      : show('modelBusy', {
          title: save ? '正在保存语音模型' : '正在读取语音模型',
          tip: '双击返回',
        });
    // A cancelled POST may already have committed. Do not use the old photo
    // hint again until the sender's own setting has been confirmed.
    if (save) models = undefined;
    const signal = request();
    function failed() {
      if (!silent)
        show('modelError', {
          title: save ? '保存未确认' : '模型暂不可用',
          tip: '轻点重新读取 · 双击返回',
        });
    }
    const timer = later(save ? 4200 : 3200, () => {
      if (signal.aborted) return;
      work.abort();
      failed();
    });
    try {
      const result = save
        ? await api.setVoiceModel(selected, signal)
        : await api.voiceModels(signal);
      if (!live(key) || signal.aborted) return;
      clear(timer);
      const next = readVoiceModels(result);
      if (save && next.selected !== selected) throw Error('model_unavailable');
      models = next;
      if (silent) {
        if (s.phase === 'settings') {
          const fields = { modelLabel: modelLabel(models) };
          patch({ ...fields, rows: menuRows('settings', { ...s, ...fields }) });
        }
      } else if (save) settings(settingIndex, '下次对话生效');
      else if (!models.available.length)
        show('modelError', {
          title: '暂无可用模型',
          tip: '轻点重新读取 · 双击返回',
        });
      else
        show('voiceModel', {
          title: '语音模型',
          models,
          cursor: Math.max(0, models.available.indexOf(models.selected)),
        });
    } catch (error) {
      if (!live(key) || signal.aborted || needsPreference(error)) return;
      clear(timer);
      failed();
    }
  }
  function heartSettings(cursor = 0, tip = '') {
    show('heartSettings', { cursor, settings: profile.settings, tip });
  }
  function audition(style, strength) {
    if (typeof sound.impact !== 'function') return;
    later(impactTiming(style).contact - (now() - s.at), () => {
      try {
        Promise.resolve(sound.impact(style, strength)).catch(() => {});
      } catch {}
    });
  }
  function styleEditor(cursor = impactStyles.indexOf(profile.settings.impactStyle)) {
    const value = impactStyles[cursor];
    // This is a labelled visual demonstration. No camera or match grant.
    const threshold = profile.settings.threshold;
    const strength = impactIntensity(Math.min(100, threshold + 6), threshold);
    show('impactStyle', { cursor, value, strength, saved: profile.settings.impactStyle });
    audition(value, strength);
  }
  function levelEditor(cursor = chargeKeys.indexOf(profile.settings.chargeLevel)) {
    show('chargeLevel', { cursor, value: chargeKeys[cursor], saved: profile.settings.chargeLevel });
  }
  function editor(i) {
    if (real) {
      const root = s.phase === 'settings';
      if (root) settingIndex = i;
      else profileIndex = i;
      const id = (root ? s.rows : menuRows('profile', profile))[i].id;
      if (id === 'profile') myProfile(0);
      if (id === 'gender')
        show('gender', {
          settings: profile.settings,
          cursor: genders.indexOf(profile.settings.gender),
        });
      if (id === 'id') {
        stopAccount();
        show('id', { name: profile.settings.userId });
      }
      if (id === 'preference') preference(false);
      if (id === 'heart') heartSettings();
      if (id === 'probe') void probe();
      if (id === 'voiceModel') void voiceModel('open');
      return;
    }
    settingIndex = i;
    if (i === 0) show('id', { name: profile.settings.userId });
    if (i === 1) preference(false);
    if (i === 2) heartSettings();
    if (i === 3) void probe();
  }
  async function save(patchData, first = false, checkFirst = false) {
    stopAccount();
    const heartIndex =
      'threshold' in patchData
        ? 0
        : 'impactStyle' in patchData
          ? 1
          : 'chargeLevel' in patchData
            ? 2
            : null;
    const wheel = 'preference' in patchData;
    const context = {
      first,
      heartIndex,
      patchData,
      ...(wheel
        ? { cursor: choices.indexOf(patchData.preference), preference: patchData.preference }
        : {}),
    };
    const key = show('saving', context);
    const failed = (e, uncertain = false) =>
      show('saveError', {
        ...context,
        title: uncertain ? '保存未确认' : explain(e, '保存未确认'),
        tip: wheel ? '轻点重试 · 双击重选' : '轻点重试 · 双击返回',
        uncertain,
      });
    const accept = (data, sentAt) => {
      const next = readOwnProfile(data, sentAt);
      if (real && !first && !next.settings.onboarded) return requirePreference();
      if (
        !next.settings.onboarded ||
        Object.keys(patchData).some((k) => next.settings[k] !== patchData[k])
      )
        throw Error('settings_unavailable');
      profile = next;
      nextProfileAt = now() + 5000;
      if (first) {
        finishInstallGuide();
        show('welcome', { preference: next.settings.preference });
        later(WELCOME_MS, leaveWelcome);
      } else if (heartIndex != null) heartSettings(heartIndex, '已保存');
      else if (real) myProfile(profileIndex, '已保存');
      else settings(settingIndex, '已保存');
    };
    // A timed-out write can already have committed. Re-read this profile
    // exactly once, without resending the mutation or accepting a late POST.
    const reconcile = async () => {
      if (!live(key)) return;
      if (!wheel || !real) return failed(Error('offline'));
      const read = request();
      patch({ checking: true });
      const timeout = later(4200, () => failed(null, true));
      try {
        const sentAt = now();
        const data = await api.profile(read);
        if (!live(key) || read.aborted) return;
        clear(timeout);
        accept(data, sentAt);
      } catch (error) {
        if (live(key) && !read.aborted && !sourceChanged(error))
          failed(error, error.message !== 'settings_unavailable');
      }
    };
    if (checkFirst) return reconcile();
    const signal = request();
    const timeout = later(6200, reconcile);
    try {
      const sentAt = now();
      const data = await api.save(patchData, signal);
      if (!live(key) || signal.aborted) return;
      clear(timeout);
      accept(data, sentAt);
    } catch (e) {
      if (!live(key) || signal.aborted) return;
      clear(timeout);
      if (sourceChanged(e)) return;
      if (
        wheel &&
        real &&
        ['timeout', 'offline', 'network', 'bluetooth', 'service'].includes(e.message)
      )
        return reconcile();
      failed(e);
    }
  }
  function leaveWelcome() {
    if (s.phase !== 'welcome') return;
    if (real) enter();
    else home();
  }
  async function probe() {
    const key = show('probe');
    const done = (title, tip) => show('probeResult', { title, tip });
    later(4300, () => done('检查超时', '请检查网络'));
    try {
      const available = await api.ready(request(), true, profile.source);
      if (!live(key)) return;
      if (real && available && typeof available === 'object') {
        done(
          '已连接 Mac',
          (available.voice ? '语音可用' : '语音未就绪') +
            (available.vision ? ' · 识别可用' : ' · 识别未就绪'),
        );
        return;
      }
      if (available !== true) throw Error('service');
      if (live(key)) done('已连接 Mac', '识别服务可达');
    } catch (e) {
      if (live(key) && !sourceChanged(e))
        done(
          explain(e),
          ['network', 'offline', 'bluetooth'].includes(e.message)
            ? real
              ? '请与 Mac 连同一 Wi-Fi'
              : '请与 Mac 连同一热点'
            : '请检查服务或设备授权',
        );
    }
  }
  function withdraw() {
    const scope = visibility;
    visibility = null;
    scope?.close();
  }
  function discard(id) {
    if (!real || !validMomentId(id)) return;
    try {
      Promise.resolve(api.command(id, 'discard')).catch(() => {});
    } catch {}
  }
  function releaseRound() {
    const last = match;
    match = null;
    stopNearbyWatch();
    if (!real) return;
    withdraw();
    // An active stream is released by stopFollowing(false). While the keep
    // receipt is pending, end that exact stream even if its upload was late.
    if (last?.stillUntil != null) {
      const release = finishRemote(last.matchId, false, true);
      // Only the private, coordinate-free grant can have a late keep receipt.
      if (s.phase === 'retaining') last.stillRelease = release;
    } else if (last?.follow) {
      if (s.phase === 'pair' && s.confirming) finishRemote(last.matchId, false);
    } else if (last && !last.retired) discard(last.matchId);
  }
  function options(title, tip = '') {
    const retry =
      ['locating', 'search', 'found', 'pair'].includes(s.phase) ||
      (s.phase === 'retaining' && match?.stillUntil != null);
    const demo = s.demoPeer === 'ai' && profile?.demoPeer === 'ai';
    stopInvitation();
    hush();
    releaseRound();
    if (demo) return show('choose', { cursor: 2, tip: title });
    show('options', { title, tip, cursor: retry ? 1 : 0 });
  }
  function unavailable(reason) {
    const missing = reason === 'profile_not_ready';
    options(missing ? '个人数据还不够' : reason, missing ? '需要 7 天有效数据' : '');
  }
  function readNearby(result, expected) {
    try {
      return readRoute(localReply(result), now(), 'nearby', expected);
    } catch (error) {
      if (result?.matchId !== match?.matchId) discard(result?.matchId);
      throw error;
    }
  }
  async function demo() {
    if (!real || profile?.source !== 'public-replay' || profile.demoPeer !== 'ai') return;
    stopInvitation();
    releaseRound();
    const key = show('demo', {
      demoPeer: 'ai',
      title: '与 AI 小屿匹配中',
      tip: '双击返回',
    });
    const deadline = now() + 90000;
    later(4000, () => options('连接超时'));
    try {
      const result = await api.demoNearby();
      if (!live(key)) {
        if (result?.matchId !== match?.matchId) discard(result?.matchId);
        return;
      }
      const grant = readNearby(result, { demoPeer: 'ai' });
      if (!grant) return options('未与小屿同频');
      grant.expiresAt = Math.min(grant.expiresAt, deadline);
      nearbyFound(grant);
    } catch (error) {
      if (!live(key)) return;
      if (needsPreference(error)) return;
      if (error?.message === 'receiving_disabled') options('小屿未开启接收');
      else if (error?.message === 'timeout') options('连接超时');
      else options(explain(error, '暂不可用'));
    }
  }
  function nearbyFound(grant) {
    const { chargeLevel, impactStyle } = profile.settings;
    match = { ...grant, chargeLevel, impactStyle, stage: profile.wearable === true };
    // A nearby candidate never contains a camera box, position or snapshot.
    found();
    if (match?.stage && s.phase === 'found') watchNearby(match, false, true);
  }
  async function find() {
    if (!real) return scan();
    stopInvitation();
    releaseRound();
    const stage = profile.wearable === true;
    const key = show('locating', { tip: stage ? '正在确认附近同频' : '正在定位' });
    play('find');
    const scope = stage
      ? null
      : (visibility = createVisibility({
          api,
          clock,
          onExpire(error) {
            if (visible && visibility === scope && !needsPreference(error))
              options(explain(error, '附近配对已结束'));
          },
        }));
    const signal = request();
    let note = '',
      approximate;
    later(13500, () => options('寻找超时'));
    try {
      approximate = await scope?.publish();
      if (!live(key)) return;
      if (approximate) {
        withdraw();
        note = '附近定位不准';
      } else {
        patch({ tip: '正在确认附近同频' });
        // A candidate can be created while Back is in flight. Keep the bounded
        // stage request readable, so its own id can be discarded on arrival.
        const result = await api.nearby(stage ? undefined : signal);
        if (!live(key)) {
          if (result?.route === 'nearby' && result.matchId !== match?.matchId)
            discard(result.matchId);
          return;
        }
        const grant = readNearby(result);
        // Let the whale reach the water even when a loopback reply takes
        // only a few milliseconds. Do not acquire frames while it descends.
        if (stage && now() - s.at < SEARCH_MS) {
          const wait = SEARCH_MS - (now() - s.at);
          if (!(await waitToAim(wait, signal)) || !live(key)) {
            if (grant && grant.matchId !== match?.matchId) discard(grant.matchId);
            return;
          }
        }
        if (grant) {
          scope?.maintain(grant);
          if (live(key)) nearbyFound(grant);
          else discard(grant.matchId);
          return;
        }
        note = '附近暂无配对';
      }
    } catch (error) {
      if (!live(key)) return;
      withdraw();
      if (needsPreference(error)) return;
      if (stage || ['private', 'origin', 'expired', 'result'].includes(error?.message)) {
        options(explain(error));
        return;
      }
      note = explain(error, '附近暂不可用');
    }
    if (!live(key)) return;
    if (!profile.ready) {
      unavailable('profile_not_ready');
      return;
    }
    patch({ title: '个人取景', tip: '请对准一人和双肩', aiming: true, note });
    try {
      if ((await api.ready(signal, false, profile.source)) !== true) throw Error('model');
      if (live(key)) await scan(note, approximate);
    } catch (error) {
      if (!live(key) || sourceChanged(error)) return;
      if (error?.message === 'profile_not_ready') unavailable('profile_not_ready');
      else options(explain(error, '暂时无法取景'), note);
    }
  }
  // A wearable source can probe empty frames, but never follows a hit.
  // Only legacy sessions can have an id on the capture stream itself.
  function finishRemote(id, keep, strict = false) {
    if (!id || typeof api.stopFollow !== 'function') return null;
    try {
      return Promise.resolve(api.stopFollow(id, keep)).then(
        (reply) => reply?.ok === true && (!strict || Object.keys(reply).length === 1),
        () => false,
      );
    } catch {
      return Promise.resolve(false);
    }
  }
  function stopSource(source) {
    try {
      Promise.resolve(source?.stop()).catch(() => {});
    } catch {}
  }
  function stopFollowing(keep = false) {
    const session = stream;
    if (!session) return null;
    stream = null;
    stopSource(session.source);
    forget(session.bytes);
    session.control.abort();
    return finishRemote(session.id, keep);
  }
  function lost(title = '跟丢了 Ta') {
    stopFollowing();
    if (real) return options(title === '跟丢了 Ta' ? '已失去跟随' : title);
    hush();
    match = null;
    show('lost', { title, tip: '轻点重新寻找 · 双击回首页' });
  }
  function forget(bytes) {
    try {
      if (bytes?.byteLength) new Uint8Array(bytes).fill(0);
    } catch {}
  }
  function track(session) {
    const key = epoch,
      signal = session.control.signal;
    let expiry;
    const currentRound = () => live(key) && stream === session && !signal.aborted;
    function schedule() {
      if (!currentRound()) return;
      clear(expiry);
      expiry = later(session.at + MAX_FRAME_AGE_MS - now(), () => lost('画面已过期'));
      // Sample only after the previous response. Skip missed slots on a busy
      // connection. No queue and no bursts trying to catch up.
      later(Math.max(1, session.at + FOLLOW_INTERVAL_MS - now()), refresh);
    }
    async function refresh() {
      if (!currentRound() || !current()) return;
      let bytes;
      const capturedAt = now(),
        seq = ++session.seq;
      try {
        bytes = await session.source.next(signal);
        if (!currentRound() || !current()) return;
        session.bytes = bytes;
        const result = await api.track(bytes, session.id, seq, signal);
        if (!currentRound() || !current()) return;
        const next = readTracking(result, match, seq);
        if (!next) {
          lost();
          return;
        }
        match = next;
        session.at = capturedAt;
        patch({ match, seq, frameAt: capturedAt });
        schedule();
      } catch (error) {
        if (currentRound()) {
          if (needsPreference(error)) return;
          if (error?.message === 'expired') expired();
          else lost(error?.message === 'permission' ? '相机权限已关闭' : '跟随已中断');
        }
      } finally {
        forget(bytes);
        session.bytes = null;
      }
    }
    schedule();
  }
  // Phase timers are cancelled on Back/hide. Resolve a waiting loop as well
  // so neither a stream nor an area label can outlive its search.
  function waitToAim(ms, signal) {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve(false);
      const cancel = () => resolve(false);
      signal.addEventListener('abort', cancel, { once: true });
      later(ms, () => {
        signal.removeEventListener('abort', cancel);
        resolve(true);
      });
    });
  }
  async function scan(note = '', approximate) {
    if (!profile?.settings.onboarded) return;
    const { threshold, impactStyle, chargeLevel } = profile.settings;
    stopInvitation();
    match = null;
    const key = show('search', {
      ...(real && s.phase === 'locating' ? { at: s.at } : {}),
      note,
      ...(real ? { title: '个人取景', tip: '请对准一人和双肩' } : {}),
    });
    const deadline = now() + AIM_MS;
    if (!real) play('find');
    const signal = request(),
      fallback = alternate,
      manualStill = singleNext;
    singleNext = false;
    let stage = 'camera',
      bytes,
      session;
    function fail(error) {
      if (needsPreference(error)) return;
      const code = error?.message;
      const retryStill =
        code !== 'permission' &&
        !!session &&
        stage === 'camera' &&
        ['followUnavailable', 'image', 'camera', 'large', 'cameraTimeout'].includes(code);
      singleNext = retryStill;
      alternate =
        !retryStill && ['camera', 'cameraTimeout', 'image', 'large'].includes(code) && !fallback;
      hush();
      if (real) {
        options(explain(error, '寻找失败'), retryStill ? '再次寻找将改用单拍' : note);
        return;
      }
      match = null;
      show('error', {
        title: explain(error, '寻找失败'),
        tip: retryStill ? '轻点改用单拍 · 双击回首页' : '轻点重试 · 双击回首页',
      });
    }
    later(real ? AIM_MS : 15000, () => {
      if (real && stage !== 'camera') return options('取景超时', '轻点重新寻找 · 双击回首页');
      fail(Error(stage === 'camera' ? 'cameraTimeout' : stage === 'link' ? 'offline' : 'timeout'));
    });
    try {
      // A known missing capability returns null before requesting the camera.
      // If an acquired source fails, only a new tap can take a still instead.
      const wearable = real && profile.wearable === true;
      if (!manualStill && api.openFollow && (wearable || api.track) && api.stopFollow) {
        session = stream = { control: new AbortController(), seq: 0 };
        const opening = api.openFollow(session.control.signal);
        const source = opening?.then ? await opening : opening;
        if (!live(key) || stream !== session) {
          stopSource(source);
          return;
        }
        if (source) session.source = source;
        else {
          stopFollowing();
          session = null;
        }
      }
      const continuous = !!session;
      // Camera acquisition and result handling are independent. All wearable
      // probes ask for a frozen candidate, including frames from a video source.
      const still = wearable;
      if (still && typeof api.stopFollow !== 'function') throw Error('service');
      // A still has no stream owner. Clear its buffer synchronously even if
      // an aborted fetch does not settle until after the page was hidden.
      if (real && !continuous)
        signal.addEventListener('abort', () => forget(bytes), { once: true });
      if (continuous && !real) {
        session.at = now();
        later(MAX_FRAME_AGE_MS, () =>
          stage === 'camera' ? fail(Error('followUnavailable')) : lost('画面已过期'),
        );
      }
      let result, capturedAt;
      if (real) patch({ following: continuous && !still, capturing: continuous, attempt: 0 });
      for (let attempt = 1; ; attempt++) {
        if (real) {
          const delay =
            attempt === 1
              ? continuous
                ? WARM_UP_MS
                : STILL_AIM_MS
              : Math.max(100, capturedAt + PROBE_GAP_MS - now());
          if (!(await waitToAim(delay, signal)) || !live(key)) return;
          if (now() >= deadline) return options('取景已结束', '轻点重新寻找 · 双击回首页');
          stage = 'camera';
          capturedAt = now();
          if (session) session.at = capturedAt;
          patch({ attempt });
        }
        const photo = continuous
          ? session.source.next(session.control.signal)
          : api.capture(signal, fallback);
        if (!real) patch({ following: continuous });
        const link = real ? true : api.ready(signal).catch((e) => e);
        bytes = await photo;
        if (!live(key)) return;
        if (session) session.bytes = bytes;
        stage = 'link';
        alternate = false;
        if (!real) patch({ size: photoSize(bytes) });
        const ready = await link;
        if (!live(key)) return;
        if (ready !== true) throw ready || Error('offline');
        stage = 'match';
        if (real) {
          const age = now() - approximate?.timestamp;
          const place = age >= 0 && age <= POSITION_AGE ? approximate.place : undefined;
          if (now() >= deadline) return options('取景已结束', '轻点重新寻找 · 双击回首页');
          result = still
            ? await api.match(bytes, signal, false, undefined, true)
            : await api.match(bytes, signal, continuous, place);
        } else result = await api.match(bytes, signal, continuous);
        if (
          !real ||
          !continuous ||
          !live(key) ||
          result?.state !== 'empty' ||
          result.reason === 'profile_not_ready' ||
          result.matchId ||
          attempt >= MAX_PROBES
        )
          break;
        // Empty and ambiguous frames never become targets. Await each complete
        // response and wipe its bytes before requesting another fresh frame.
        forget(bytes);
        bytes = session.bytes = null;
        stage = 'aim';
        patch({ obstructed: result.reason === 'ambiguous' });
      }
      if (still && continuous && stream === session) stopFollowing();
      if (!still && continuous && result?.follow === true && safeLine(result.matchId, 128)) {
        session.id = result.matchId;
        if (!live(key)) {
          finishRemote(session.id, false);
          return;
        }
      }
      if (!live(key)) {
        if (real && result?.route === 'personal' && result.matchId !== match?.matchId) {
          if (still && validMomentId(result.matchId)) finishRemote(result.matchId, false);
          else discard(result.matchId);
        }
        return;
      }
      if (real) withdraw();
      if (result?.state === 'empty') {
        if (still && validMomentId(result.matchId)) {
          finishRemote(result.matchId, false);
          throw Error('result');
        }
        if (real) {
          unavailable(
            result.reason === 'profile_not_ready'
              ? result.reason
              : result.reason === 'ambiguous'
                ? '画面遮挡，无法分辨'
                : '这次没有心动提示',
          );
          return;
        }
        if (result.reason === 'ambiguous')
          show('ambiguous', { title: '人群遮挡，无法分辨', tip: '轻点再找 · 双击回首页' });
        else show('empty');
        return;
      }
      const shot = { threshold, impactStyle, chargeLevel, wearable, still };
      try {
        match = real
          ? readRoute(localReply(result), now(), 'personal', shot)
          : readMatch(result, now(), shot);
      } catch (error) {
        // A malformed still can still have created a moment. A running
        // follow session owns its own cleanup via track/end.
        if (still && result?.route === 'personal' && validMomentId(result.matchId))
          finishRemote(result.matchId, false);
        else if (real && !session?.id && result?.state === 'found' && result.route === 'personal')
          discard(result.matchId);
        throw error;
      }
      if (match.follow && !continuous) {
        if (real) finishRemote(match.matchId, false);
        throw Error('result');
      }
      if (
        real &&
        (now() >= deadline ||
          now() < capturedAt ||
          (!still && now() - capturedAt >= MAX_FRAME_AGE_MS))
      ) {
        lost('画面已过期');
        return;
      }
      if (!match.follow) stopFollowing();
      else if (now() - session.at >= MAX_FRAME_AGE_MS) {
        lost('画面已过期');
        return;
      }
      found();
      if (match?.follow && stream === session) track(session);
    } catch (e) {
      if (live(key)) fail(e);
    } finally {
      forget(bytes);
      if (session) session.bytes = null;
    }
  }
  function expired(title = titles.expired) {
    if (real) return options(title);
    stopInvitation();
    hush();
    match = null;
    show('expired', { title, tip: '轻点重新寻找 · 双击回首页' });
  }
  function current() {
    if (match?.stillUntil != null && now() >= match.stillUntil) {
      expired('单拍已过期');
      return false;
    }
    if (real && match?.route === 'nearby' && !nearbyValid()) {
      expired('附近配对已结束');
      return false;
    }
    if (stream?.id && now() - stream.at >= MAX_FRAME_AGE_MS) {
      lost('画面已过期');
      return false;
    }
    if (match && now() < match.expiresAt) return true;
    expired();
    return false;
  }
  function matchScreen(phase, fields = {}) {
    if (!current()) return;
    show(phase, fields);
    if (!real) later(match.expiresAt - now(), expired);
  }
  function found(settled = false) {
    matchScreen('found', {
      match,
      ...(real ? { title: match.route === 'nearby' ? '附近同频' : '个人心动' } : {}),
      settled,
      following: !!stream,
      seq: stream?.seq,
      frameAt: stream?.at,
    });
    if (!real && !settled && s.phase === 'found')
      audition(match.impactStyle, impactIntensity(match.score, match.appliedThreshold));
  }
  function pair(energy = 0) {
    if (!current() || s.phase !== 'found') return;
    const {
      score,
      appliedThreshold,
      impactStyle,
      chargeLevel,
      matchId,
      expiresAt,
      route,
      canContact,
      demoPeer,
      stage,
      follow,
      stillUntil,
    } = match;
    const still = stillUntil != null;
    const retained = still ? finishRemote(matchId, true, true) : stopFollowing(true);
    // Discard every spatial coordinate as soon as the last stroke lands.
    const grant = (match = {
      score,
      appliedThreshold,
      impactStyle,
      chargeLevel,
      matchId,
      expiresAt,
      ...(still ? { stillUntil } : {}),
      follow: !!(real && follow && retained),
      ...(real ? { route, canContact, demoPeer, stage, saved: false } : {}),
    });
    if (still) {
      if (!retained) return lost('本轮未确认');
      // No frame, actions or leap while the one-shot permission is pending.
      matchScreen('retaining', { confirming: true, route });
    } else matchScreen('pair', { energy, confirming: !!(retained || stage), route });
    const key = epoch;
    function leap() {
      if (!live(key) || !current()) return;
      if (still) {
        delete grant.stillUntil;
        show('pair', { energy, route, confirming: false });
      } else if (s.confirming) patch({ confirming: false, at: now() });
      play('leap');
      later(LEAP.end, () => {
        // Swipes queued at the end of the animation cannot select a recipient.
        if (real) inputAfter = now() + 180;
        if (route === 'personal') personal();
        else interact(0);
      });
    }
    if (stage) {
      stopNearbyWatch();
      const timer = later(3700, () => lost('同频未确认'));
      void (async () => {
        try {
          const result = await api.confirmNearby(matchId, request());
          if (!live(key)) {
            if (result?.matchId === matchId && match?.matchId !== matchId) discard(matchId);
            return;
          }
          const confirmed = verifyNearby(result, grant);
          clear(timer);
          grant.canContact = confirmed.canContact;
          grant.expiresAt = confirmed.expiresAt;
          watchNearby(grant);
          leap();
        } catch (error) {
          if (live(key) && !needsPreference(error)) options(explain(error, '同频未确认'));
        }
      })();
      return;
    }
    if (!retained) return leap();
    const timeout = later(1800, () => lost('本轮未确认'));
    void retained.then(async (ok) => {
      if (!live(key)) {
        if (!real || !ok) return;
        // A confirmed track/end cancellation also revokes a keep that
        // reached the server first. Discard only if that cleanup failed.
        if (still && (await grant.stillRelease)) return;
        if (match?.matchId !== matchId) discard(matchId);
        return;
      }
      clear(timeout);
      if (!current()) return;
      if (!ok) return lost('本轮未确认');
      grant.follow = false;
      leap();
    });
  }
  function verifyNearby(frame, grant) {
    const next = readRoute(localReply(frame), now(), 'nearby');
    if (
      !next ||
      next.matchId !== grant.matchId ||
      next.score !== grant.score ||
      next.appliedThreshold !== grant.appliedThreshold
    )
      throw Error('expired');
    return next;
  }
  function stopNearbyWatch() {
    const watch = nearbyWatch;
    nearbyWatch = null;
    if (!watch) return;
    watch.control.abort();
    if (watch.next != null) clock.clearTimeout(watch.next);
    if (watch.limit != null) clock.clearTimeout(watch.limit);
  }
  // This lease belongs to the encounter, not to a single screen. Never abort
  // it to fetch suggestions, upload a clip, or move between draft pages.
  function watchNearby(grant, recovering = false, candidate = false) {
    stopNearbyWatch();
    const watch = (nearbyWatch = { control: new AbortController() });
    const active = () => visible && watch === nearbyWatch && match === grant;
    const fail = (error) => {
      if (!active() || needsPreference(error)) return;
      options(explain(error, '同频状态未确认'));
    };
    async function poll() {
      if (!active()) return;
      watch.limit = clock.setTimeout(() => fail(Error('offline')), 3000);
      try {
        const snapshot = await api.currentNearby(watch.control.signal, grant.matchId);
        if (!active()) return;
        clock.clearTimeout(watch.limit);
        watch.limit = null;
        if (snapshot?.state === 'empty') {
          // Let the invitation heartbeat distinguish a refusal from a normal
          // hang-up. It also bounds a missing receipt and stops the media.
          if (invitation && frame) return;
          grant.retired = true;
          if (recovering) return endRound();
        }
        const next = verifyNearby(snapshot, grant);
        if (candidate && next.canContact) throw Error('result');
        if (letter && letter.expiresAt === grant.expiresAt) letter.expiresAt = next.expiresAt;
        grant.expiresAt = next.expiresAt;
        if (!current()) return;
        if (candidate) {
          // A pre-confirmation heartbeat only keeps this private candidate.
          watch.next = clock.setTimeout(poll, 15000);
          return;
        }
        if (recovering) {
          recovering = false;
          grant.canContact = next.canContact;
          inputAfter = now() + 220;
          interact(next.canContact ? 2 : 0);
        } else updateContact(next.canContact);
        if (active()) watch.next = clock.setTimeout(poll, 1000);
      } catch (error) {
        fail(error);
      }
    }
    if (recovering) void poll();
    else watch.next = clock.setTimeout(poll, candidate ? 15000 : 1000);
  }
  function contactEnded() {
    // An ended receipt can also mean the peer just switched reception off.
    // Tear down all media and drafts first, then read this exact grant once.
    stopInvitation();
    hush();
    show('retaining');
    watchNearby(match, true);
  }
  function updateContact(enabled) {
    if (!match?.stage || enabled === match.canContact) return;
    match.canContact = enabled;
    if (s.phase === 'pair' || s.phase === 'assistant' || s.phase === 'askError') return;
    // Losing permission destroys the draft, recording and pending request.
    // Restoring it never resumes an operation or moves focus to a send action.
    const focus = s.rows?.[s.cursor]?.id;
    const rows = menuRows('interact', match);
    const cursor = Math.max(
      0,
      rows.findIndex((row) => row.id === focus),
    );
    inputAfter = now() + 220;
    interact(cursor);
  }
  function nearbyValid() {
    if (!visible || match?.route !== 'nearby' || now() >= match.expiresAt) return false;
    if (match.stage) return profile?.wearable === true;
    return match.demoPeer === 'ai' ? profile?.demoPeer === 'ai' : !!visibility?.valid();
  }
  function contactable() {
    return !real || !!(nearbyValid() && match.canContact === true && (!match.stage || nearbyWatch));
  }
  function interact(index = menuIndex) {
    stopInvitation();
    if (real) {
      if (!current() || match.route !== 'nearby') return;
      menuIndex = contactable() ? Math.max(0, Math.min(index, 2)) : 0;
      show('interact', {
        title: '同频了',
        score: match.score,
        canContact: contactable(),
        cursor: menuIndex,
        saved: match.saved,
      });
      return;
    }
    menuIndex = index;
    matchScreen('interact', { cursor: index });
  }
  function notice(title) {
    stopInvitation();
    if (real) return options(title);
    if (!match || now() >= match.expiresAt) {
      expired();
      return;
    }
    matchScreen('notice', { title, tip: '轻点回互动菜单 · 双击回首页' });
  }

  function personal(tip = '', focus = 'ask') {
    if (!current() || match.route !== 'personal') return;
    const { score, saved, feedback } = match;
    const cursor = Math.max(
      0,
      menuRows('personal', match).findIndex((row) => row.id === focus),
    );
    show('personal', { score, saved, feedback, cursor, tip });
  }
  function afterAssistant() {
    if (!real) return interact();
    if (!match) return home();
    if (match.route === 'nearby') return interact(2);
    personal();
    if (s.phase === 'personal') checkMoment(0);
  }
  // The relay can batch the user's final and the assistant's reply. A
  // transcript (including a model saying "saved") is never a receipt.
  function checkMoment(delay) {
    if (!match || !real) return;
    const key = epoch;
    const grant = match;
    later(delay, async () => {
      if (!current()) return;
      // A status read must not abort the user's draft, clip or composition.
      const check = new AbortController();
      receiptCheck = check;
      const { signal } = check;
      const timeout = later(3400, () => {
        check.abort();
        missed(Error('offline'));
      });
      function missed(error) {
        if (needsPreference(error)) return;
        if (error?.message === 'expired') return expired('本轮已结束');
        if (grant.route === 'nearby')
          return expired(grant.demoPeer === 'ai' ? '本轮状态未确认' : '附近状态未确认');
        patch({ receiptError: true });
        if (s.phase === 'assistant') checkMoment(2200);
      }
      try {
        const reply = await api.moment(signal);
        if (!live(key) || signal.aborted || !current()) return;
        clear(timeout);
        const saved = readReceipt(reply, grant);
        if (saved !== grant.saved || s.receiptError) {
          grant.saved = saved;
          const rows = menuRows(s.phase, grant);
          const focus = s.rows?.[s.cursor]?.id;
          // An asynchronous save can remove the highlighted save action.
          // Keep the next tap away from the microphone in that case.
          const index = rows?.findIndex((row) => row.id === focus);
          const cursor = rows ? (index >= 0 ? index : rows.length - 1) : s.cursor;
          patch({ saved, receiptError: false, ...(rows ? { rows, cursor } : {}) });
        }
        if (s.phase === 'assistant' || grant.route === 'nearby')
          checkMoment(s.phase === 'assistant' ? 1300 : 2200);
      } catch (error) {
        if (!live(key) || signal.aborted) return;
        clear(timeout);
        missed(error);
      }
    });
  }
  async function record(action) {
    if (
      !current() ||
      match.route !== 'personal' ||
      !['save', 'like', 'dislike'].includes(action) ||
      (action === 'save' ? match.saved : !match.saved || !profile.wearable)
    )
      return;
    const saving = action === 'save';
    const key = show('recording', { action, title: saving ? '正在记录' : '正在标注' });
    function failed(error) {
      if (needsPreference(error)) return;
      if (error?.message === 'expired') return expired();
      show('recordError', {
        action,
        title: saving ? '记录未确认' : '标注未确认',
        tip: '轻点重试 · 双击返回',
      });
    }
    later(5000, failed);
    try {
      const result = await api.command(match.matchId, action, request());
      if (!live(key) || !current()) return;
      if (
        result?.ok !== true ||
        result.saved !== true ||
        (result.matchId !== undefined && result.matchId !== match.matchId)
      )
        throw Error('result');
      match.saved = true;
      if (!saving) match.feedback = action;
      if (saving) personal('已记录此刻', 'details');
      else recordDetail(action === 'like' ? '已标为心动' : '已标为误触');
    } catch (error) {
      if (live(key)) failed(error);
    }
  }
  function recordDetail(tip = '') {
    if (!current() || match.route !== 'personal' || !match.saved) return;
    show('recordDetail', { tip, saved: true, score: match.score, feedback: match.feedback });
  }
  function selectPersonal(action) {
    if (s.phase !== 'personal' || !current() || match.route !== 'personal') return;
    if (action === 'ask') listen('assistant');
    else if (action === 'save' && !match.saved) void record(action);
    else if (action === 'details' && match.saved) recordDetail();
  }

  // Only this controller owns an unsent original and (optionally) a short WAV.
  // Never put a draft id, client id, or byte buffer in render/page data.
  function clearLetter() {
    forget(letter?.clip);
    letter = null;
  }
  function composing(phase, purpose) {
    return purpose === 'letter' || letterPhases.includes(phase);
  }
  function activeLetter() {
    if (!letter || !current() || !contactable()) return false;
    if (letter.expiresAt <= now()) {
      expired('这封信已过期');
      return false;
    }
    return true;
  }
  function compose(cursor = 0) {
    if (!current() || !contactable()) return;
    clearLetter();
    letter = { cursor, gesture: 'none', expiresAt: match.expiresAt };
    show('compose', { cursor, synthetic: voice?.synthetic === true });
  }
  function letterInput() {
    if (!activeLetter()) return;
    letter.cursor = s.cursor;
    if (!s.cursor) {
      void ask('suggest');
      return;
    }
    letter.wantsVoice = s.cursor === 2;
    listen('letter');
  }
  function questions(cursor = 0) {
    show('questions', { cursor, questions: letter.questions, source: letter.source });
  }
  function original(fromTone = false) {
    show('review', {
      purpose: 'letter',
      draft: letter.text,
      page: 0,
      source: letter.source,
      hasVoice: !!letter.clip,
      synthetic: voice?.synthetic === true,
      fromTone,
    });
  }
  function showTone() {
    if (!activeLetter()) return;
    show('tone', {
      source: letter.source,
      rating: letter.rating,
      hasVoice: !!letter.clip,
      synthetic: voice?.synthetic === true,
    });
  }
  function attachment() {
    show('attachment', { gesture: letter.gesture });
  }
  function confirmLetter(gesture) {
    if (!activeLetter()) return;
    letter.gesture = gesture;
    show('confirmLetter', {
      source: letter.source,
      rating: letter.rating,
      gesture,
      hasVoice: !!letter.clip,
      synthetic: voice?.synthetic === true,
    });
  }
  function discardVoice() {
    forget(letter.clip);
    letter.clip = null;
    letter.wantsVoice = false;
  }
  function clipProblem(title) {
    show('clipError', {
      title,
      canRetry: !!letter.clip,
      tip: letter.clip
        ? '轻点重试 · 上滑仅发文字 · 双击取消'
        : '轻点重说 · 上滑仅发文字 · 双击取消',
    });
  }
  function detach() {
    if (!activeLetter()) return;
    discardVoice();
    if (letter.rating) confirmLetter(letter.gesture);
    else original();
  }
  function writeError(error) {
    const reason = error?.message;
    if (match?.stage && ['contact_not_allowed', 'delivery_unavailable'].includes(reason))
      return updateContact(false);
    if (reason === 'expired' || reason === 'draft_expired') {
      expired('这封信已过期');
      return;
    }
    if (
      ['delivery_unavailable', 'peer_unavailable', 'peer_unbound', 'receiving_disabled'].includes(
        reason,
      )
    ) {
      if (match?.stage && reason === 'receiving_disabled') return updateContact(false);
      notice('暂时无法送达');
      return;
    }
    const blocked = [
      'unsafe_content',
      'content_rejected',
      'text_rejected',
      'rating_rejected',
      'invalid_message',
    ].includes(reason);
    const title = match?.stage
      ? reason === 'invalid_message'
        ? '请重说一段 200 字以内的内容'
        : s.phase === 'suggesting'
          ? '暂时没有建议'
          : '草稿未就绪'
      : blocked
        ? '换一句更合适的话'
        : ['timeout', 'compose_timeout'].includes(reason)
          ? '检查时间有点久'
          : '暂时无法判断语气';
    // A rejected response never echoes the user's text or untrusted model output.
    const cursor = letter.cursor;
    clearLetter();
    letter = { cursor, expiresAt: match.expiresAt };
    show('composeError', { title, tip: '轻点重新写 · 双击返回菜单' });
  }
  async function ask(action) {
    if (!activeLetter()) return;
    const suggest = action === 'suggest';
    const key = show(
      suggest ? 'suggesting' : 'preparing',
      !suggest && match.stage ? { title: '正在准备信件' } : {},
    );
    later(12300, () => writeError(Error('timeout')));
    try {
      const result = await api.compose(
        { action, matchId: match.matchId, ...(suggest ? {} : { text: letter.text }) },
        request(),
      );
      if (!live(key) || !activeLetter()) return;
      if (!['local', 'model'].includes(result?.source)) throw Error('compose_unavailable');
      letter.source = result.source;
      if (suggest) {
        if (
          !Array.isArray(result.questions) ||
          result.questions.length !== 3 ||
          !result.questions.every(validQuestion) ||
          new Set(result.questions).size !== 3
        )
          throw Error('compose_unavailable');
        letter.questions = result.questions.slice();
        questions();
        return;
      }
      if (
        !validRating(result.rating) ||
        Object.keys(result).some(
          (key) => !['source', 'draftId', 'rating', 'expiresAt'].includes(key),
        ) ||
        !safeLine(result.draftId, 128) ||
        !Number.isSafeInteger(result.expiresAt)
      )
        throw Error('invalid_rating');
      const expiresAt = localReply(result).expiresAt;
      if (expiresAt <= now()) throw Error('draft_expired');
      Object.assign(letter, {
        rating: result.rating,
        draftId: result.draftId,
        clientId: 'letter-' + now().toString(36) + '-' + (++serial).toString(36),
        expiresAt: Math.min(match.expiresAt, expiresAt),
      });
      showTone();
    } catch (error) {
      if (live(key) && !needsPreference(error)) writeError(error);
    }
  }
  async function deliver(retry = false) {
    if (!activeLetter() || !letter.draftId || !letter.clientId) return;
    if (letter.clip && !letter.attached) {
      const key = show('attaching');
      later(6900, () => clipProblem('原声上传超时'));
      try {
        const ok = await api.attachVoice(letter.draftId, letter.clip, request());
        if (!live(key) || !activeLetter()) return;
        if (ok?.ok !== true) throw Error('invalid_clip');
        letter.attached = true;
      } catch (error) {
        if (!live(key) || needsPreference(error)) return;
        if (error?.message === 'expired' || error?.message === 'draft_expired') {
          expired('这封信已过期');
          return;
        }
        clipProblem(error?.message === 'invalid_clip' ? '原声格式不可用' : '原声未上传');
        return;
      }
    }
    if (!activeLetter()) return;
    const { rating, draftId, clientId, gesture } = letter;
    startEncounter('text', {
      rating,
      draftId,
      clientId,
      gesture,
      hasVoice: !!letter.clip,
      expectedText: letter.text,
      retry,
    });
  }
  function letterBack() {
    if (!activeLetter()) return;
    switch (s.phase) {
      case 'delivering':
        if (real) return endRound();
        stopInvitation();
        notice('已停止投送');
        return;
      case 'compose':
      case 'composeError':
      case 'deliveryError':
        interact(0);
        return;
      case 'tone':
        original(true);
        return;
      case 'attachment':
        showTone();
        return;
      case 'confirmLetter':
        if (letter.gesture === 'none') showTone();
        else attachment();
        return;
      case 'preparing':
        original();
        return;
      case 'review':
        if (letter.questions) {
          discardVoice();
          const { questions: items, source, selected } = letter;
          letter = {
            questions: items,
            source,
            cursor: 0,
            selected,
            gesture: 'none',
            expiresAt: match.expiresAt,
          };
          questions(selected);
          return;
        }
        break;
    }
    compose(letter.cursor);
  }
  function letterMove(direction, distance) {
    const { phase, cursor } = s;
    if (phase === 'compose' || phase === 'questions') {
      patch({ cursor: (cursor + direction + 3) % 3 });
      return;
    }
    if (phase === 'clipError' && direction < 0) {
      detach();
      return;
    }
    if (phase === 'confirmLetter' && direction < 0 && letter.clip) {
      detach();
      return;
    }
    if (phase === 'tone') {
      if (direction > 0) confirmLetter('none');
      else original(true);
      return;
    }
    if (phase !== 'attachment') return;
    const travel =
      distance === undefined ||
      (Number.isFinite(distance) && distance >= MIN_TRAVEL && distance <= 1);
    if (!travel) {
      patch({ sweep: null });
      return;
    }
    const gap = now() - (s.sweep?.at ?? -Infinity);
    if (gap >= 60 && gap <= 1100 && s.sweep?.direction === -direction) confirmLetter('stroke');
    else patch({ sweep: gap < 60 ? null : { direction, at: now() } });
  }
  // Invitation state persists while the user dictates, reads or confirms a draft.
  function startEncounter(kind, delivery) {
    if (!current() || !contactable()) return;
    const name = profile.settings.userId;
    if (delivery) show('delivering');
    else show('invite', { kind, name });
    const scope = createInvitation({
      api,
      clock,
      localReply,
      matchId: match.matchId,
      stage: real && match.stage === true && !!nearbyWatch,
      kind,
      delivery,
      onFrame: (next) => {
        if (!visible || scope !== invitation) return;
        if (match?.demoPeer === 'ai' && !current()) return;
        const prev = frame;
        frame = next;
        if (next.status === 'unread') {
          if (s.phase !== 'unread')
            show('unread', { mode: next.mode, preview: next.preview, until: next.expiresAt });
        } else if (next.status === 'pending') {
          if (s.phase !== 'pending')
            show('pending', { kind, name, mode: next.mode, until: next.expiresAt, at: s.at });
        } else if (!prev || prev.status !== 'accepted') {
          // Consent now has its own encounter heartbeat and expiry. Neither
          // side needs to keep publishing a location to use that conversation.
          // The two-window lease also protects an accepted conversation.
          // Discarding it here would close the other window before join.
          if (real && !match?.stage) releaseRound();
          if (kind === 'text') thread();
          else show('approved', { mode: next.mode });
        } else if (s.phase === 'text') {
          thread();
        }
      },
      onEnd: (reason, remote) => {
        if (!visible || scope !== invitation) return;
        if (needsPreference(reason)) return;
        if (match?.stage && remote) {
          if (reason === 'ended') return contactEnded();
          match.retired = true;
        }
        if (match?.stage && ['contact_not_allowed', 'delivery_unavailable'].includes(reason))
          return updateContact(false);
        if (reason === 'expired' || reason === 'draft_expired') {
          expired(
            s.phase === 'unread' || s.phase === 'delivering'
              ? '信件已过期'
              : ['pending', 'invite'].includes(s.phase)
                ? '邀请已超时'
                : titles.expired,
          );
          return;
        }
        if (
          delivery?.hasVoice &&
          s.phase === 'delivering' &&
          !frame &&
          ['clip_unavailable', 'invalid_clip'].includes(reason)
        ) {
          stopInvitation();
          letter.attached = false;
          clipProblem('原声未确认');
          return;
        }
        if (
          delivery &&
          s.phase === 'delivering' &&
          !frame &&
          ['rtm_unconfirmed', 'offline', 'network', 'timeout', 'rtm_unavailable'].includes(reason)
        ) {
          stopInvitation();
          show('deliveryError', { title: '未确认送达', tip: '轻点重试同一封信 · 双击退出' });
          return;
        }
        if (real && reason === 'ended' && frame?.status === 'accepted') return endRound();
        if (match?.stage && reason === 'receiving_disabled') return updateContact(false);
        const label = {
          declined: delivery ? 'Ta 没有收下这封信' : '对方婉拒了邀请',
          ended: '互动已结束',
          cancelled: '邀请已撤回',
        };
        notice(label[reason] || explain(Error(reason), '互动已中断'));
      },
    });
    invitation = scope;
    later(11200, () => notice(delivery ? '未确认送达' : '未确认邀请状态'));
    void scope.start();
  }
  function thread(full = false) {
    if (!invitation?.allowed('text')) return;
    const pages = messagePages({ phase: 'text', messages: frame.messages });
    const reading =
      s.phase === 'text' &&
      s.page > 0 &&
      s.messages.every(
        (old, i) => old.from === frame.messages[i]?.from && old.text === frame.messages[i]?.text,
      );
    const offset = reading ? pages.length - s.pages.length : 0;
    show('text', {
      mode: frame.mode,
      messages: frame.messages,
      pages,
      page: reading ? s.page + offset : 0,
      unread: reading && (offset > 0 || s.unread),
      full: full || frame.messages.length >= 40,
    });
  }
  function stopPeer() {
    if (real) return endRound();
    const waiting = ['invite', 'pending'].includes(s.phase);
    stopInvitation();
    notice(waiting ? '已请求撤回邀请' : s.phase === 'unread' ? '已请求撤回信件' : '已退出聊天');
  }
  async function send() {
    if (!invitation?.allowed('text')) return;
    const draft = s.draft;
    const key = show('sending', { mode: frame.mode });
    try {
      const delivered = await invitation.send(draft);
      if (!live(key)) return;
      if (delivered) thread();
      else notice('未能确认发送');
    } catch (error) {
      if (!live(key)) return;
      if (error.message === 'message_limit') thread(true);
      else voiceError('text', error);
    }
  }
  function voiceError(purpose, error) {
    if (needsPreference(error)) return;
    const title = explain(error, '语音暂不可用');
    if (purpose === 'assistant') {
      if (real) {
        show('askError', { title, tip: '轻点重试 · 双击返回' });
        return;
      }
      notice(title);
      return;
    }
    if (purpose === 'peer') {
      if (match?.stage && error?.message === 'voice_not_allowed') return contactEnded();
      notice(title);
      return;
    }
    show('listenError', { purpose, title, tip: '轻点重试 · 双击返回', mode: frame?.mode });
  }
  function review(purpose, text, clip) {
    if (purpose === 'text' && !invitation?.allowed('text')) return;
    const draft = purpose === 'id' ? spokenName(text) : text;
    if (purpose === 'letter' && !activeLetter()) {
      forget(clip);
      return;
    }
    if (purpose === 'id' ? !draft : !validBody(draft)) {
      forget(clip);
      show('listenError', {
        purpose,
        title: purpose === 'id' ? '请说 1 至 12 个可见字符' : '请说 200 字以内的内容',
        tip: '轻点重说 · 双击返回',
        mode: frame?.mode,
      });
      return;
    }
    if (purpose === 'letter') {
      letter.text = draft;
      if (letter.wantsVoice) {
        if (!validClip(clip)) {
          forget(clip);
          clipProblem('没有可用的原声');
          return;
        }
        letter.clip = clip;
      } else forget(clip);
      original();
      return;
    }
    forget(clip);
    show('review', { purpose, draft, page: 0, mode: frame?.mode });
  }
  function listen(purpose) {
    if (real && !profile?.settings.onboarded) return;
    const assistant = purpose === 'assistant',
      peer = purpose === 'peer';
    if (assistant && (!real || match) && !current()) return;
    if (real && assistant) hush();
    if (purpose === 'letter' && !activeLetter()) return;
    const firstLetter = purpose === 'letter';
    const attachVoice = firstLetter && letter.wantsVoice === true;
    let startup,
      readyAt,
      noticeTimer,
      stopped = false,
      completed = false;
    if ((peer || purpose === 'text') && !invitation?.allowed(peer ? 'voice' : 'text')) return;
    const key = show(peer ? 'joining' : assistant ? 'assistant' : 'dictate', {
      purpose,
      mode: frame?.mode,
      ...(real && assistant ? { saved: match?.saved, route: match?.route, listening: false } : {}),
      ...(assistant && modelSettings ? { voiceModel: models?.selected ?? null } : {}),
      ...(firstLetter ? { firstLetter, attachVoice, synthetic: voice?.synthetic === true } : {}),
    });
    const fail = (e) => {
      if (live(key)) voiceError(purpose, e);
    };
    function closeInput() {
      if (stopped) return;
      stopped = true;
      // A first letter requires an actual stop, not only a timed UI change.
      // A port unable to stop the audio must terminate the whole session.
      try {
        call.stopInput();
      } catch {
        fail(Error('voice_unavailable'));
      }
    }
    function inputReady() {
      if (!firstLetter || !live(key) || readyAt != null) return;
      clear(startup);
      readyAt = now();
      later(FIRST_LETTER_MS, () => {
        closeInput();
        if (!live(key) || completed) return;
        const remaining = readyAt + FIRST_LETTER_MS + FINAL_GRACE_MS - now();
        if (remaining <= 0) {
          fail(Error('no_sentence'));
          return;
        }
        patch({ finalizing: true, recording: null, title: '正在转写' });
        later(remaining, () => fail(Error('no_sentence')));
      });
      patch({ inputAt: readyAt, finalizing: false, title: real ? '正在听写' : '说一句招呼吧' });
    }
    const events = {
      inputReady,
      state: (state) => {
        if (!live(key)) return;
        if (
          state.lifecycle === 'failed' ||
          state.lifecycle === 'stopped' ||
          ['failed', 'closed', 'disconnected'].includes(state.media)
        ) {
          fail(state.error || { code: 'MEDIA' });
          return;
        }
        if (
          state.lifecycle !== 'running' ||
          firstLetter ||
          (real && (peer || assistant) && state.media !== 'connected')
        )
          return;
        const resume = !state.reading && state.audio === 'suspended';
        const title = resume
          ? '轻点恢复声音'
          : assistant
            ? real
              ? '问问鲸遇'
              : state.reading
                ? '正在播报'
                : '问问鲸遇'
            : peer
              ? '语音通道已连接'
              : purpose === 'id'
                ? '请说出新 ID'
                : '请说出想发送的文字';
        const listening = !resume && !state.microphoneMuted && !state.microphoneSuppressed;
        if (title !== s.title || s.listening !== listening || s.reading !== state.reading)
          patch({
            phase: peer ? 'room' : s.phase,
            title,
            resume,
            reading: state.reading,
            listening,
            connected: true,
            ...(peer && s.phase !== 'room' ? { at: now() } : {}),
          });
      },
      recording: (status) => {
        if (live(key) && attachVoice && !stopped) patch({ recording: status });
      },
      final: (text, clip) => {
        if (!live(key) || assistant || peer || completed) {
          forget(clip);
          return;
        }
        if (firstLetter) {
          if (readyAt == null) {
            forget(clip);
            return;
          }
          completed = true;
          closeInput();
          if (!live(key)) {
            forget(clip);
            return;
          }
          if (
            now() - readyAt >= FIRST_LETTER_MS + FINAL_GRACE_MS ||
            typeof text !== 'string' ||
            !text.trim()
          ) {
            forget(clip);
            fail(Error('no_sentence'));
            return;
          }
        }
        if (typeof text === 'string') review(purpose, text, clip);
        else forget(clip);
      },
      caption: (m) => {
        if (!live(key) || !assistant || typeof m?.text !== 'string') return;
        const line = real
          ? m.text
              .slice(-2000)
              .replace(/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/gu, ' ')
              .trim()
          : m.text;
        if (!line) return;
        if (real && m.role === 'receipt') {
          clear(noticeTimer);
          noticeTimer = later(3000, () => patch({ localNotice: '', receipt: false }));
          patch({ receipt: true, localNotice: glyphs(line).slice(0, 18).join('') });
          return;
        }
        if (m.role !== 'assistant' && m.role !== 'user') return;
        const answer = m.role === 'assistant';
        const caption = glyphs(line).slice(-36).join('');
        patch({
          caption,
          answer,
          receipt: false,
          noCaptions: false,
          ...(real
            ? {
                captionAt: now(),
                transcript: line,
                ...(answer ? {} : { question: line, questionAt: now() }),
              }
            : {}),
        });
      },
      audioStatus: (status) => {
        if (real && assistant && live(key)) patch({ audioStatus: status });
      },
      noCaptions: () => {
        if (real && assistant && live(key)) patch({ noCaptions: true });
      },
      fail,
    };
    try {
      const scope = invitation;
      if (peer && frame.mode === 'local') {
        void scope
          .media(request())
          .then(() => {
            if (live(key) && scope.allowed('voice'))
              show('room', {
                mode: 'local',
                title: '语聊未接通',
                purpose,
                listening: false,
                connected: false,
              });
          })
          .catch(fail);
        later(5500, () => fail(Error('media_unavailable')));
        return;
      }
      const session = peer
        ? voice.chat(async ({ signal }) => {
            try {
              return await scope.media(signal);
            } catch (error) {
              // Handle the sender's denial before the media library maps
              // connection-provider errors to a generic backend failure.
              if (live(key) && match?.stage && error?.message === 'voice_not_allowed')
                contactEnded();
              else if (live(key)) needsPreference(error);
              throw error;
            }
          }, events)
        : voice.speech(
            firstLetter ? 'text' : purpose,
            events,
            firstLetter
              ? { firstLetter, attachVoice }
              : real && assistant
                ? { moment: match?.matchId ?? 'none' }
                : {},
          );
      if (!live(key)) {
        void session.stop();
        return;
      }
      call = session;
      if (assistant && !real) later(match.expiresAt - now(), expired);
      if (assistant && real && match && !match.stage) checkMoment(900);
      if (!peer)
        startup = later(assistant ? 65000 : 28000, () =>
          assistant ? notice('问答已结束') : fail({ code: 'TIMEOUT' }),
        );
      void Promise.resolve(call.start()).catch(fail);
    } catch (e) {
      fail(e);
    }
  }
  function resume() {
    const key = epoch;
    function failed() {
      if (live(key)) voiceError(s.purpose, { code: 'AUDIO' });
    }
    try {
      Promise.resolve(call?.resume()).catch(failed);
    } catch {
      failed();
    }
  }
  function back() {
    const { phase, first, purpose } = s;
    if (
      ['boot', 'bootError', 'ready', 'story', 'intro'].includes(phase) ||
      (phase === 'preference' && first)
    ) {
      quit();
      return;
    }
    if (composing(phase, purpose)) {
      letterBack();
      return;
    }
    if (phase === 'frequency') return data();
    if (phase === 'welcome') return leaveWelcome();
    if (phase === 'ending') return;
    if (real && ['preference', 'gender', 'id'].includes(phase)) {
      myProfile();
      return;
    }
    if (
      real &&
      (['found', 'pair'].includes(phase) || (phase === 'retaining' && match?.stillUntil != null))
    )
      return backToSearch();
    if (real && ['personal', 'interact'].includes(phase)) return endRound();
    if (phase === 'recordDetail') return personal('', 'details');
    if (real && ['feedback', 'recordError', 'recording'].includes(phase)) {
      if (s.action === 'save') personal('', 'save');
      else recordDetail();
      return;
    }
    const detail = ['threshold', 'impactStyle', 'chargeLevel'].indexOf(phase);
    if (detail !== -1) {
      heartSettings(detail);
      return;
    }
    if (
      phase === 'profile' ||
      phase === 'preference' ||
      phase === 'gender' ||
      phase === 'voiceModel' ||
      phase === 'modelBusy' ||
      phase === 'modelError' ||
      phase === 'id' ||
      phase === 'heartSettings' ||
      phase === 'probe' ||
      phase === 'probeResult'
    ) {
      settings();
      return;
    }
    if (phase === 'saving' || phase === 'saveError') {
      if (s.preference) preference(first, choices.indexOf(s.preference));
      else if (s.heartIndex != null) heartSettings(s.heartIndex);
      else if (real) myProfile();
      else settings();
      return;
    }
    if (phase === 'review' || phase === 'listenError' || phase === 'dictate') {
      if (purpose === 'id') editor(0);
      else thread();
      return;
    }
    if (phase === 'assistant') return afterAssistant();
    if (real && phase === 'askError' && match) return afterAssistant();
    if (endpoints.includes(phase)) {
      stopPeer();
      return;
    }
    if (phase === 'pair' || phase === 'interact') {
      if (real || s.confirming) {
        home();
        return;
      }
      found(true);
      return;
    }
    home();
  }
  function resetCharge() {
    clear(chargeTimer);
    chargeTimer = null;
    if (!s.gesture?.count) return;
    const falling = { ...s.gesture, at: now() };
    patch({
      gesture: null,
      falling,
      hintSpent: s.hintSpent || now() + SWIPE_DECAY >= s.at + HINT_DELAY,
    });
    chargeTimer = later(SWIPE_DECAY, () => {
      chargeTimer = null;
      patch({ falling: null });
    });
  }
  function move(direction, distance) {
    const { phase, cursor } = s;
    if (real && s.rows) {
      if (match && !current()) return;
      const n = s.rows.length;
      patch({ cursor: (cursor + direction + n) % n, ...(phase === 'options' ? {} : { tip: '' }) });
      return;
    }
    if (phase === 'ready') {
      if (direction < 0) data();
      else settings(0);
      return;
    }
    if (phase === 'data') {
      // Keep the standalone assistant and the expressly enabled legacy AI
      // route reachable without taking a picture or requesting a location.
      if (real && direction < 0 && !profile.wearable) show('choose');
      return;
    }
    if (phase === 'frequency') {
      if (distance === undefined) zoom(frequencyDays(s.daysShown, direction), false);
      else if (Number.isFinite(distance) && distance > 0 && distance <= 1)
        zoom(s.daysShown - direction * Math.round(distance * 23), false);
      return;
    }
    if (phase === 'preference') {
      const dt = Math.min(1, Math.max(0, (now() - (s.movedAt ?? 0)) / 225));
      const remainder = (s.slide || 0) * (1 - dt * dt * (3 - 2 * dt));
      patch({
        cursor: (cursor + direction + choices.length) % choices.length,
        movedAt: now(),
        slide: Math.min(1.5, Math.max(-1.5, remainder + direction)),
      });
      return;
    }
    if (letterPhases.includes(phase)) {
      if (activeLetter()) letterMove(direction, distance);
      return;
    }
    if (phase === 'found') {
      if (!current()) return;
      const { swipes, window } = chargeRule(match.chargeLevel);
      const gesture = stroke(s.gesture, direction, now(), distance, match.chargeLevel);
      if (gesture === s.gesture) return;
      clear(chargeTimer);
      if (!gesture.count) {
        resetCharge();
        return;
      }
      if (gesture.count >= swipes) {
        pair(gesture.energy);
        return;
      }
      patch({ gesture, falling: null, hintSpent: s.hintSpent || now() >= s.at + HINT_DELAY });
      const until = Math.min(gesture.at + SWIPE_GAP, gesture.started + window);
      chargeTimer = later(until - now() + 1, () => resetCharge());
      return;
    }
    if (['settings', 'interact', 'heartSettings'].includes(phase)) {
      const n = phase === 'settings' ? 4 : 3;
      patch({ cursor: (cursor + direction + n) % n, tip: '' });
      return;
    }
    if (phase === 'chargeLevel') {
      levelEditor((cursor + direction + chargeKeys.length) % chargeKeys.length);
      return;
    }
    if (phase === 'impactStyle') {
      styleEditor(1 - cursor);
      return;
    }
    if (phase === 'threshold') {
      patch({ value: Math.max(0, Math.min(99, s.value - direction)) });
      return;
    }
    if (phase === 'text' || phase === 'review') {
      const pages = messagePages(s);
      const page = Math.max(0, Math.min(pages.length - 1, s.page + direction));
      patch({ page, unread: page > 0 && s.unread });
    }
  }
  function tap() {
    const { phase, cursor, first, purpose } = s;
    if (s.resume) {
      resume();
      return;
    }
    if (real) {
      const action = s.rows?.[cursor]?.id;
      switch (phase) {
        case 'ready':
          void find();
          return;
        case 'choose':
        case 'options':
          if (action === 'ask') listen('assistant');
          else if (action === 'find') void find();
          else if (action === 'demo') void demo();
          return;
        case 'gender':
          void save({ gender: genders[cursor] });
          return;
        case 'voiceModel':
          void voiceModel('save', action);
          return;
        case 'modelError':
          void voiceModel('open');
          return;
        case 'personal':
          void selectPersonal(action);
          return;
        case 'recordDetail':
          // Older servers use like/dislike as training signals. Only the
          // wearable service records these as private annotations.
          if (profile.wearable && current() && match.saved && match.route === 'personal')
            show('feedback', { saved: true, feedback: match.feedback });
          return;
        case 'feedback':
          void record(action);
          return;
        case 'recordError':
          void record(s.action);
          return;
        case 'askError':
          listen('assistant');
          return;
        case 'assistant':
          afterAssistant();
          return;
        case 'interact':
          if (!current() || (action !== 'ask' && !contactable())) return;
          menuIndex = cursor;
          if (action === 'ask') listen('assistant');
          else if (action === 'invite') startEncounter('voice');
          else if (action === 'letter') compose();
          return;
      }
    }
    switch (phase) {
      case 'bootError':
        void boot();
        break;
      case 'intro':
      case 'story':
        preference(true);
        break;
      case 'preference':
        void save({ preference: choices[cursor] }, first);
        break;
      case 'saveError':
        void save(s.patchData, first, s.uncertain);
        break;
      case 'welcome':
        leaveWelcome();
        break;
      case 'data':
        frequency();
        break;
      case 'frequency':
        data();
        break;
      case 'ready':
      case 'empty':
      case 'ambiguous':
      case 'lost':
      case 'expired':
      case 'error':
        void find();
        break;
      case 'settings':
      case 'profile':
        editor(cursor);
        break;
      case 'heartSettings':
        if (cursor === 0) show('threshold', { value: profile.settings.threshold });
        else if (cursor === 1) styleEditor();
        else levelEditor();
        break;
      case 'chargeLevel':
        void save({ chargeLevel: s.value });
        break;
      case 'impactStyle':
        void save({ impactStyle: s.value });
        break;
      case 'id':
        listen('id');
        break;
      case 'threshold':
        void save({ threshold: s.value });
        break;
      case 'probeResult':
        void probe();
        break;
      case 'search':
        if (real && s.paused) void find();
        else if (!real && now() - s.at > 400) home();
        break;
      case 'found':
        // A tap is never a stroke, consent, or a shortcut to an action.
        if (!real && current()) resetCharge();
        break;
      case 'interact':
        menuIndex = cursor;
        if (cursor === 2) listen('assistant');
        else if (cursor === 1) startEncounter('voice');
        else compose();
        break;
      case 'compose':
        letterInput();
        break;
      case 'questions':
        if (activeLetter()) {
          letter.selected = cursor;
          letter.text = s.questions[cursor];
          original();
        }
        break;
      case 'composeError':
        compose(letter.cursor);
        break;
      case 'tone':
        attachment();
        break;
      case 'attachment':
        confirmLetter('pat');
        break;
      case 'confirmLetter':
        if (now() - s.at >= 220) void deliver();
        break;
      case 'clipError':
        if (letter.clip) void deliver();
        else {
          discardVoice();
          letter.wantsVoice = true;
          listen('letter');
        }
        break;
      case 'deliveryError':
        void deliver(true);
        break;
      case 'unread':
      case 'invite':
      case 'pending':
      case 'joining':
      case 'room':
        stopPeer();
        break;
      case 'approved':
        listen('peer');
        break;
      case 'text':
        if (!s.full) listen('text');
        break;
      case 'dictate':
        back();
        break;
      case 'listenError':
        listen(purpose);
        break;
      case 'review':
        if (s.page < messagePages(s).length - 1) {
          move(1);
          break;
        }
        if (purpose === 'id') void save({ userId: s.draft });
        else if (purpose === 'letter') {
          if (letter.rating) showTone();
          else void ask('prepare');
        } else void send();
        break;
      case 'assistant':
      case 'notice':
        interact();
        break;
    }
  }
  function press(code, source = 'key', distance) {
    if (!visible || !validKeys.includes(code)) return;
    if (s.phase === 'ending' || (s.phase === 'ready' && now() < inputAfter)) return;
    if (letter && !activeLetter()) return;
    if (code === 'Backspace') {
      previousTap = { at: now(), source: 'back' };
      back();
      return;
    }
    if (now() < inputAfter) return;
    if (code === 'ArrowLeft' || code === 'ArrowRight') {
      if (s.phase === 'frequency') move(code === 'ArrowLeft' ? -1 : 1, distance);
      return;
    }
    if (code === 'Enter') {
      // Hosts can deliver bindtap and Enter for a single action. Keep arrows
      // independent and permit a new, intentional tap after skipping the story.
      const gap = now() - (previousTap?.at ?? -Infinity);
      if (gap < (previousTap?.transition && previousTap.source !== source ? 360 : 220)) return;
      previousTap = {
        at: now(),
        source,
        transition: ['intro', 'story', 'welcome'].includes(s.phase),
      };
      tap();
    } else move(code === 'ArrowUp' ? -1 : 1, distance);
  }
  function reconnectReadings(immediate) {
    // Abort the old screen's request and invalidate even a response already
    // being parsed. Preserve selection and zoom while replacing just the data.
    show(s.phase, { ...s, ...readings() });
    pollProfile(immediate);
  }
  function online() {
    if (visible && !reading && onWearableReadout() && profile.liveStatus === 'offline')
      reconnectReadings(true);
  }
  function offline() {
    if (!visible) return;
    stopAccount();
    if (profile) profile.sample = null;
    if (real && profile) {
      profile.liveStatus = 'offline';
      if (onWearableReadout()) {
        nextProfileAt = now() + 4000;
        return reconnectReadings(false);
      }
      if (invitation && !match) return notice('连接已中断');
      if (s.phase === 'modelBusy' || s.phase === 'voiceModel') {
        show('modelError', { title: '连接中断 · 请重新确认', tip: '轻点重新读取 · 双击返回' });
        return;
      }
      if (
        match ||
        visibility ||
        ['search', 'locating', 'demo', 'assistant', 'recording'].includes(s.phase)
      ) {
        options(s.phase === 'recording' ? '结果未确认' : '连接已中断');
        return;
      }
    }
    if (letter) {
      stopInvitation();
      notice('连接中断，草稿已清除');
      return;
    }
    if (invitation) {
      notice('连接中断');
      return;
    }
    if (['found', 'pair', 'interact'].includes(s.phase)) {
      lost('连接已中断');
      return;
    }
    if (s.phase === 'ready') home();
    else if (['data', 'frequency'].includes(s.phase)) patch(readings());
    else if (s.phase === 'search') {
      hush();
      show('error', { title: '眼镜未联网', tip: '轻点重试 · 双击回首页' });
    } else if (s.phase === 'assistant' || s.phase === 'dictate')
      voiceError(s.purpose, Error('offline'));
  }
  return { open, hide, press, zoom, offline, online, view: () => s };
}

// Newest message first. Long messages and drafts can be read in full even on
// the short lens. A send is never confirmed from a truncated first page.
export function messagePages(s) {
  if (s.phase === 'text' && s.pages) return s.pages;
  const items = s.phase === 'review' ? [{ text: s.draft }] : s.messages.slice().reverse();
  const pages = [];
  for (const message of items) {
    const chars = glyphs(message.text);
    for (let i = 0; i < chars.length; i += 36)
      pages.push({ from: message.from, text: chars.slice(i, i + 36).join('') });
  }
  return pages;
}

// In-memory fixtures for the self-contained menu review only. Every scene
// goes through the production controller, including the shortcut buttons.
export function virtualClock() {
  let time = Date.UTC(2026, 11, 12, 10),
    id = 0;
  const tasks = new Map();
  async function settle() {
    for (let i = 0; i < 20; i++) await Promise.resolve();
  }
  return {
    now: () => time,
    setTimeout(fn, delay) {
      tasks.set(++id, { time: time + Math.ceil(delay), fn });
      return id;
    },
    clearTimeout(key) {
      tasks.delete(key);
    },
    pending: () => tasks.size,
    async advance(ms) {
      const end = time + ms;
      await settle();
      for (;;) {
        const next = Array.from(tasks).sort((a, b) => a[1].time - b[1].time)[0];
        if (!next || next[1].time > end) break;
        tasks.delete(next[0]);
        time = next[1].time;
        next[1].fn();
        await settle();
      }
      time = end;
    },
  };
}

export function rehearsal(
  createLens,
  {
    mode = 'solo',
    issue = '',
    margin = 4,
    replay = false,
    wearable = false,
    local = false,
    receiving = true,
    sound = {},
    modelState,
    firstVisit = false,
    profileState = {},
    render = () => {},
  } = {},
) {
  const clock = virtualClock();
  if (wearable) replay = true;
  const demo = replay && !wearable && mode === 'demo';
  // Layer shortcuts use an already confirmed sample unless the reviewer
  // explicitly starts a new profile. Reopening never confirms a choice.
  const settings = (profileState.settings ??= {
    userId: demo ? '小舟' : '小屿',
    preference: firstVisit ? null : 'any',
    gender: null,
    // New sample and personal fixtures follow the respective server defaults.
    // The production controller always reads the wearer's returned setting.
    threshold: replay ? 75 : 90,
    impactStyle: 'shy',
    chargeLevel: 'wave',
    onboarded: !firstVisit,
  });
  const trace = [];
  const calls = [];
  const ready = (replay || mode !== 'solo') && issue !== 'missing';
  let round,
    invitation,
    first,
    draft,
    confirmed,
    candidate,
    fault = issue;
  const startAt = clock.now();
  const day = 86400000;
  // A self-contained, role-local series for offline rendering only. The
  // product renderer receives timestamps and three independent observations.
  const historyHz = Array.from({ length: 30 }, (_, i) => {
    const j = 29 - i;
    return {
      at: Math.floor(startAt / day) * day - (j + 1) * day,
      lowHz: Number((51.2 - 0.53 * Math.sin(j * 0.36) ** 2).toFixed(1)),
      highHz: Number((52.6 + 0.88 * Math.sin(j * 0.19) ** 2).toFixed(1)),
      frequencyHz: Number((51.6 + 0.5 * Math.sin(j * 0.53) ** 2).toFixed(1)),
    };
  });
  let probes = 0,
    seq = 0,
    seen = 0;
  function profile() {
    return {
      source: replay ? 'public-replay' : 'personal',
      ...(demo ? { demoPeer: 'ai' } : {}),
      ...(wearable ? { wearable: true } : {}),
      ready,
      settings: { ...settings },
      sampledAt: !ready
        ? null
        : clock.now() - (replay && !wearable ? 86400000 : fault === 'stale' ? 75000 : 0),
      live:
        ready && wearable
          ? {
              heartRateBpm: 74 + Math.round(6 * Math.sin((clock.now() - startAt) / 14000)),
              steps: 4386 + Math.floor((clock.now() - startAt) / 1200),
            }
          : ready && !replay
            ? { heartRateBpm: 74, steps: null }
            : null,
      portrait: ready
        ? {
            days: 12,
            sleepHours: 7.2,
            restingBpm: 65,
            frequencyHz: wearable ? 51.6 : 51.9,
            ...(wearable ? { historyHz } : {}),
            band: { lowHz: 51.2, highHz: 52.6, days: 12, maxDays: 28 },
            trendHz: wearable
              ? historyHz.slice(-7).map((row) => row.frequencyHz)
              : [51.4, 51.7, 51.6, 52.0, 51.9],
          }
        : null,
    };
  }
  function geometry(n) {
    const x = 97 + Math.round(12 * Math.sin(n / 8));
    const mask = Array.from({ length: 96 }, (_, y) => {
      if (y < 3 || y > 92) return [];
      if (y < 28) {
        const r = Math.max(4, Math.round(Math.sqrt(1 - ((y - 15) / 13) ** 2) * 11));
        return [x - r, x + r];
      }
      const r = Math.min(26, 6 + 2 * Math.max(0, y - 31));
      return [x - r, x + r];
    });
    return { w: 960, h: 480, boxes: [[(x - 26) / 192, 0.03, 52 / 192, 0.94]], mask, lock: 0 };
  }
  function found(route, follow = false) {
    const personal = route === 'personal';
    const result = {
      state: 'found',
      route,
      canContact: !personal,
      matchId: 'review-' + ++seq,
      score: Math.min(100, settings.threshold + margin),
      appliedThreshold: settings.threshold,
      expiresAt: clock.now() + 90000,
    };
    round = {
      route,
      matchId: result.matchId,
      at: clock.now(),
      place: null,
      score: result.score,
      appliedThreshold: result.appliedThreshold,
      hasSnapshot: personal,
      saved: false,
    };
    return personal ? { ...result, ...geometry(0), follow } : result;
  }
  function voiceOptions() {
    if (fault === 'modelDown') throw Error('offline');
    const available =
      fault === 'noModels' ? [] : fault === 'miniOnly' ? ['minimax'] : ['gemini-live', 'minimax'];
    const selected = available.includes(modelState.selected) ? modelState.selected : null;
    return { selected, available };
  }
  const api = {
    real: true,
    ...(modelState
      ? {
          voiceModels: async () => voiceOptions(),
          async setVoiceModel(selected) {
            if (fault === 'modelSave') {
              fault = '';
              throw Error('offline');
            }
            if (!voiceOptions().available.includes(selected)) throw Error('model_unavailable');
            modelState.selected = selected;
            return voiceOptions();
          },
        }
      : {}),
    profile: async () => profile(),
    save: async (patch) => {
      if (!settings.onboarded && fault === 'firstSave') {
        fault = '';
        throw Error('offline');
      }
      if ('gender' in patch) profileState.genderSet = true;
      if ('preference' in patch && !profileState.genderSet) {
        settings.gender =
          { masculine: 'feminine', feminine: 'masculine' }[patch.preference] ?? null;
      }
      Object.assign(settings, patch);
      settings.onboarded = settings.preference !== null;
      return profile();
    },
    async ready(_, probe) {
      if (probe) throw Error('offline');
      return true;
    },
    async locate() {
      trace.push('locate');
      if (fault === 'denied') throw Error('geo_denied');
      if (fault === 'coarse')
        return {
          position: { latitude: 0, longitude: 0, timestamp: clock.now(), accuracy: 240 },
          place: '示例区',
        };
      return { position: { latitude: 0, longitude: 0, timestamp: clock.now(), accuracy: 9 } };
    },
    async position(body) {
      trace.push(body.position ? 'position' : 'withdraw');
      return { ok: true };
    },
    async nearby() {
      trace.push('nearby');
      if (!ready || mode !== 'nearby' || ['peerOff', 'noMatch'].includes(fault))
        return { state: 'empty' };
      candidate = { ...found('nearby'), canContact: !wearable && receiving };
      return { ...candidate };
    },
    async confirmNearby(id) {
      trace.push('confirm');
      if (!wearable || !candidate || candidate.matchId !== id || fault === 'peerOff' || confirmed)
        throw Error('expired');
      confirmed = { ...candidate, canContact: receiving };
      return { ...confirmed };
    },
    async currentNearby(signal, matchId) {
      trace.push('current');
      if (wearable && candidate && round && fault !== 'peerOff' && candidate.matchId === matchId) {
        candidate.expiresAt = clock.now() + 90000;
        if (!confirmed) return { ...candidate, canContact: false };
        confirmed.expiresAt = candidate.expiresAt;
      }
      return !confirmed || !round || fault === 'peerOff'
        ? { state: 'empty' }
        : { ...confirmed, canContact: receiving };
    },
    async demoNearby() {
      trace.push('demo');
      if (!demo || fault === 'peerOff') throw Error('receiving_disabled');
      if (fault === 'noPreference') {
        fault = '';
        settings.onboarded = false;
        settings.preference = null;
      }
      if (!settings.onboarded) throw Error('onboarding_required');
      if (!ready || fault === 'noMatch') return { state: 'empty' };
      return { ...found('nearby'), demoPeer: 'ai' };
    },
    openFollow() {
      probes = 0;
      trace.push('camera');
      if (fault === 'camera') throw Error('permission');
      if (fault === 'still') return null;
      return {
        next: async () => new ArrayBuffer(12),
        stop() {
          trace.push('stopCamera');
        },
      };
    },
    capture: async () => new ArrayBuffer(12),
    async match(_, signal, follow, place, still = false) {
      trace.push('match');
      probes++;
      if (fault === 'empty') return { state: 'empty' };
      if (fault === 'obstructed') return { state: 'empty', reason: 'ambiguous' };
      if (fault === 'coarse' && probes < 3)
        return probes === 1 ? { state: 'empty' } : { state: 'empty', reason: 'ambiguous' };
      const result = found('personal', follow);
      if (still) {
        if (!wearable || follow || place) throw Error('result');
        result.stillUntil = clock.now() + 10000;
        round.stillUntil = result.stillUntil;
      }
      if (place) round.place = '约·' + place;
      return result;
    },
    async track(bytes, matchId, seq) {
      if (round?.stillUntil != null) throw Error('expired');
      if (fault === 'lost' && seq > 4) return { state: 'lost', matchId, seq };
      return { state: 'tracking', matchId, seq, ...geometry(seq) };
    },
    async stopFollow(id, keep) {
      trace.push(keep ? 'keep' : 'release');
      if (keep && round?.stillUntil != null) {
        if (round.matchId !== id || clock.now() >= round.stillUntil) throw Error('expired');
        delete round.stillUntil;
      }
      if (!keep && round?.matchId === id) round = null;
      return { ok: true };
    },
    async command(id, action) {
      trace.push(action);
      if (round?.matchId !== id) throw Error('expired');
      if (round.stillUntil != null && action !== 'discard') throw Error('expired');
      if (action === 'save' && fault === 'save') {
        fault = '';
        throw Error('offline');
      }
      if (action === 'save') round.saved = true;
      const saved = round.saved;
      if (action === 'discard') {
        round = null;
        if (wearable) first = invitation = confirmed = null;
      }
      return { ok: true, saved };
    },
    async moment() {
      if (round?.stillUntil != null) return { current: null };
      if (demo && fault === 'peerOff' && round?.route === 'nearby') return { current: null };
      return { current: round ? { ...round } : null };
    },
    async compose(body) {
      if (body.action === 'suggest')
        return {
          source: 'model',
          questions: [
            '今天有什么让你开心的小事吗？',
            '你也喜欢来这儿散步吗？',
            '最近听到什么好听的歌？',
          ],
        };
      draft = body.text;
      return {
        rating: 'friendly',
        draftId: 'review-draft',
        source: 'model',
        expiresAt: clock.now() + 35000,
      };
    },
    async encounter(body) {
      if (!body) {
        if (demo && fault === 'peerOff' && invitation?.status !== 'accepted')
          return { ...invitation, status: 'cancelled', revision: ++invitation.revision };
        if (invitation && invitation.status !== 'accepted' && ++seen >= 3) {
          invitation.status = 'accepted';
          invitation.revision++;
          delete invitation.preview;
          if (invitation.kind === 'text') {
            invitation.messages.push(first);
            if (demo)
              invitation.messages.push({
                from: 'peer',
                clientId: 'review-reply',
                text: '刚在公园听到一首喜欢的歌。你呢？',
              });
          }
        }
        return { ...invitation };
      }
      trace.push(body.action);
      if (['end', 'cancel'].includes(body.action)) {
        if (invitation?.id === body.id) first = invitation = null;
        return { ok: true };
      }
      if (body.action === 'send') {
        invitation.messages.push({ from: 'sender', clientId: body.clientId, text: body.text });
        invitation.revision++;
      } else {
        const mail = body.action === 'deliver';
        seen = 0;
        first = mail
          ? { from: 'sender', text: draft, clientId: body.clientId, gesture: body.gesture }
          : null;
        invitation = {
          kind: mail ? 'text' : 'voice',
          mode: local ? 'local' : 'agora',
          id: 'review-invitation-' + ++seq,
          revision: 1,
          status: mail ? 'unread' : 'pending',
          expiresAt: clock.now() + 30000,
          messages: [],
          ...(mail ? { preview: { rating: 'friendly' } } : {}),
        };
      }
      return { ...invitation };
    },
    async media() {
      trace.push('join');
      if (local) return { mode: 'local' };
      return {
        mode: 'agora',
        connection: { channel: 'preview', uid: 'review', baseURL: 'offline', token: 'review' },
      };
    },
  };
  function port(purpose, events, options = {}, connect) {
    let timer;
    const call = {
      purpose,
      events,
      options,
      stopped: false,
      async start() {
        trace.push(purpose);
        if (fault === 'mic') throw Object.assign(Error('permission'), { code: 'MICROPHONE' });
        if (connect) await connect({});
        if (call.stopped) return;
        if (!local) events.state({ lifecycle: 'running', media: 'connected', audio: 'running' });
        if (purpose === 'assistant') {
          events.caption({ role: 'user', text: '怎么和对方打个招呼？' });
          timer = clock.setTimeout(() => {
            events.caption({ role: 'assistant', text: '可以从身边的小事聊起，比如一起听到的歌。' });
            if (!local) events.audioStatus(fault === 'silent' ? 'silent' : 'incoming');
          }, 1400);
        } else if (purpose !== 'peer') {
          events.inputReady?.();
          timer = clock.setTimeout(
            () => events.final(purpose === 'id' ? '小海' : '你好，今天过得怎么样？'),
            1300,
          );
        }
      },
      stopInput() {},
      cancelReply() {
        if (timer != null) clock.clearTimeout(timer);
      },
      stop() {
        call.stopped = true;
        if (timer != null) clock.clearTimeout(timer);
        trace.push('stopVoice');
      },
    };
    calls.push(call);
    return call;
  }
  const voice = { speech: port, chat: (connect, events) => port('peer', events, {}, connect) };
  const app = createLens({ api, voice, render, clock, sound });
  const press = async (code, delay = 230) => {
    await clock.advance(delay);
    app.press(code);
    await clock.advance(0);
  };
  async function select(i) {
    const page = app.view();
    const n = page.phase === 'preference' ? 3 : page.rows?.length;
    if (!n || !Number.isInteger(i) || i < 0 || i >= n) return;
    for (let j = (i - page.cursor + n) % n; j > 0; j--) app.press('ArrowDown');
    await press('Enter');
  }
  async function complete() {
    const state = app.view();
    if (state.phase !== 'found') return;
    const count = { ripple: 4, wave: 6, surge: 8 }[state.match.chargeLevel];
    for (let i = 0; i < count && app.view().phase === 'found'; i++)
      await press(i % 2 ? 'ArrowDown' : 'ArrowUp', state.match.chargeLevel === 'surge' ? 200 : 230);
    if (app.view().phase === 'pair') await clock.advance(2250);
  }
  async function jump(target) {
    app.hide();
    await clock.advance(0);
    trace.length = calls.length = 0;
    round = candidate = confirmed = invitation = first = draft = null;
    app.open();
    await clock.advance(0);
    if (target === 'home' || target === 'first' || app.view().phase !== 'ready') return;
    if (['data', 'frequency'].includes(target)) {
      await press('ArrowUp');
      if (target === 'frequency') await press('Enter');
      return;
    }
    if (
      ['settings', 'profile', 'gender', 'preference', 'heartSettings', 'voiceModel'].includes(
        target,
      )
    ) {
      await press('ArrowDown');
      if (target === 'settings') return;
      if (target === 'voiceModel') return select(2);
      if (target === 'heartSettings') return select(1);
      await select(0);
      if (target !== 'profile') await select(target === 'gender' ? 1 : 2);
      return;
    }
    if (!wearable && (target === 'choose' || target === 'solo' || (demo && target !== 'aim'))) {
      await press('ArrowUp');
      await press('ArrowUp');
      if (target === 'choose') return;
      if (target === 'solo') return select(0);
      await select(2);
    } else {
      await press('Enter');
      if (wearable && app.view().phase === 'locating') await clock.advance(1440);
    }
    if (target === 'aim') return;
    if (app.view().phase === 'search')
      await clock.advance(app.view().following === false ? 1400 : 400);
    if (app.view().phase === 'search' && ['coarse', 'obstructed', 'empty'].includes(fault))
      await clock.advance(fault === 'coarse' ? 2000 : 6000);
    if (target === 'found' || (target === 'result' && app.view().match?.route !== 'nearby')) return;
    await complete();
    const phase = app.view().phase;
    if (['result', 'complete'].includes(target) || !['personal', 'interact'].includes(phase))
      return;
    if (target === 'ask') return select(app.view().rows.findIndex((row) => row.id === 'ask'));
    if (phase === 'personal') {
      await select(1);
      if (target === 'feedback' && app.view().saved) {
        await select(1);
        await press('Enter');
      }
      return;
    }
    if (demo && target === 'reply') {
      await select(0);
      // Exercise the review, skip-gesture and final confirmation steps using
      // the same buttons as a wearer. No direct writes into the lens state.
      for (const [phase, key] of [
        ['compose', 'Enter'],
        ['questions', 'Enter'],
        ['review', 'Enter'],
        ['tone', 'ArrowDown'],
        ['confirmLetter', 'Enter'],
      ]) {
        if (app.view().phase !== phase) return;
        await press(key);
      }
      return clock.advance(2700);
    }
    await select(target === 'letter' ? 0 : 1);
  }
  function userReceipt() {
    const call = calls.at(-1);
    if (call?.purpose !== 'assistant' || call.stopped || !round) return;
    round.saved = true;
    call.cancelReply();
    call.events.caption({ role: 'receipt', text: '已记下这次相遇。' });
  }
  return {
    app,
    clock,
    api,
    voice,
    trace,
    calls,
    press,
    complete,
    setReceiving(value) {
      receiving = value;
    },
    select,
    jump,
    userReceipt,
    current: () => round,
    setIssue: (value) => {
      fault = value;
    },
  };
}

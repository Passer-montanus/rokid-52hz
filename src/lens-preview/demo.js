// Offline rehearsal. All navigation (including jumps) is performed by sending
// ordinary lens inputs to createLens. This file never touches a real device.
const $ = (id) => document.getElementById(id);
const lensCanvas = $('lens'),
  ctx = lensCanvas.getContext('2d');
const labels = ['初遇', '首页', '设置', '寻找', '配对', '互动'];
const scenes = [
  [
    ['intro', '入水'],
    ['story', '故事'],
    ['preference', '偏好'],
    ['wheel', '纵向滚选'],
    ['welcome', '保存回执'],
  ],
  [
    ['ready', '首页'],
    ['data', '频率画像'],
    ['stale', '失联'],
  ],
  [
    ['settings', '四项同屏'],
    ['id', '用户 ID'],
    ['prefEdit', '心动性别'],
    ['heartSettings', '心动设置'],
    ['threshold', '心动阈值'],
    ['impactStyle', '心动动效'],
    ['chargeLevel', '心动节奏'],
    ['probeResult', '网络自检'],
  ],
  [
    ['search', '发声寻找'],
    ['found', '命中'],
    ['approach', '接近'],
    ['impact', '接触'],
    ['fade', '淡出'],
    ['afloat', '游动'],
    ['moving', '移动跟随'],
    ['single', '单拍'],
    ['ambiguous', '人群遮挡'],
    ['lost', '跟丢'],
    ['stalled', '停帧'],
    ['empty', '未命中'],
    ['error', '超时'],
  ],
  [
    ['gesture', '往返滑动'],
    ['ebb', '退潮'],
    ['poem', '久候'],
    ['pair', '鲸跃'],
    ['crest', '腾空'],
    ['splash', '落水'],
    ['recap', '已拍结果'],
    ['interact', '互动菜单'],
  ],
  [
    ['compose', '写信'],
    ['questions', '选问题'],
    ['dictated', '本人听写'],
    ['limit', '说满一句'],
    ['finalizing', '停下转写'],
    ['emptyTake', '重说'],
    ['withVoice', '合成样音'],
    ['letterDraft', '看原话'],
    ['rejected', '重写'],
    ['tone', '投信预览'],
    ['warningDraft', '警示预览'],
    ['attachment', '附动作'],
    ['confirmLetter', '确认投送'],
    ['unread', '未读'],
    ['text', '同意后'],
    ['voiceInvite', '语聊邀请'],
    ['assistant', '问问鲸遇'],
    ...inboxScenes,
  ],
];
const E = 'Enter',
  U = 'ArrowUp',
  D = 'ArrowDown',
  B = 'Backspace';
let muted = true,
  paused = false,
  height = Number(document.body.dataset.height),
  scenario,
  chapter;
let page,
  app,
  clock,
  sound,
  fixture,
  frame = 0,
  animator,
  lastFrame = 0,
  locked = false;
let profileDays = 7,
  points = 96;
// Synthetic controls live in the page only. They are never sent to a device.
const { chargeRule, chargeKeys, LEAP, MIN_TRAVEL, DEFAULT_CHARGE_LEVEL, SWIPE_DECAY, SWIPE_GAP } =
  lib.model;
const rehearsalSettings = { impactStyle: 'shy', threshold: 90, chargeLevel: DEFAULT_CHARGE_LEVEL };
let proxyLevel;
let comparisonSettings = null;
const buttons = (parent, text, click, cls = '') => {
  const b = document.createElement('button');
  b.textContent = text;
  b.onclick = click;
  b.className = cls;
  parent.append(b);
  return b;
};
const note = (parent, text) => {
  const span = document.createElement('small');
  span.textContent = text;
  parent.append(span);
};
function choose(parent, items, selected, change) {
  const select = document.createElement('select');
  for (const [value, text] of items) select.add(new Option(text, String(value)));
  select.value = String(selected);
  select.onchange = () => change(select.value);
  parent.append(select);
  return select;
}
function virtualTime() {
  let at = Date.now(),
    n = 0;
  const jobs = new Map();
  return {
    now: () => Math.floor(at),
    setTimeout(fn, delay) {
      jobs.set(++n, { at: at + delay, fn });
      return n;
    },
    clearTimeout: (id) => jobs.delete(id),
    async advance(delta) {
      const end = at + Math.max(0, delta);
      for (;;) {
        for (let i = 0; i < 8; i++) await Promise.resolve();
        const task = Array.from(jobs.entries()).sort((a, b) => a[1].at - b[1].at)[0];
        if (!task || task[1].at > end) break;
        at = task[1].at;
        jobs.delete(task[0]);
        task[1].fn();
      }
      at = Math.max(at, end);
    },
  };
}
function silhouettes(shift = 0, solo = false) {
  // Synthetic foreground spans, in the 192-column server mask space.
  const mask = [];
  for (let y = 0; y < 108; y++) {
    const line = [];
    for (const [x, top, scale, skew] of [
      [39, 22, 0.91, -1],
      [102, 5, 1.04, 1],
      [160, 25, 0.85, -1],
    ]) {
      if (solo && x !== 102) continue;
      const j = (y - top) / scale;
      if (j < 0) continue;
      const mid = x + (x === 102 ? shift : 0) + skew * Math.round(Math.sin(j / 22) * 1.6);
      const span = (a, b) => line.push(Math.round(mid + a * scale), Math.round(mid + b * scale));
      if (j < 26) {
        const radius = Math.sqrt(Math.max(0, 1 - ((j - 13) / 13) ** 2)) * (j < 16 ? 11 : 10);
        span(-Math.max(4, radius), Math.max(4, radius));
      } else if (j < 30) span(-5, 5);
      else if (j < 42) {
        const width = Math.min(22, 6 + (j - 30) * 1.8);
        span(-width, width);
      } else if (j < 62) span(-22 - (j - 42) * 0.11, 22 + (j - 42) * 0.11);
      else {
        const torso = Math.round(15 + Math.sin(j / 11));
        if (j < 88) span(-24, -18);
        span(-torso, torso);
        if (j < 91) span(18, 24);
      }
    }
    mask.push(line);
  }
  return mask;
}
function rehearsal(name, startAt) {
  const fresh = chapter === 0;
  const settings = {
    userId: profiles[profileDays].defaultName,
    preference: fresh ? null : 'any',
    onboarded: !fresh,
    ...rehearsalSettings,
    ...(chapter === 3 && comparisonSettings ? comparisonSettings : {}),
    ...(chapter === 4 && proxyLevel ? { chargeLevel: proxyLevel } : {}),
  };
  if (chapter >= 3 && name !== 'empty' && name !== 'error' && points <= settings.threshold)
    points = settings.threshold + 1;
  let seq = 0,
    session,
    draft,
    firstMessage,
    finish,
    hold;
  const fake = {
    // Positive shortcuts explicitly opt the simulated peer in. A new manual
    // rehearsal otherwise starts with its receiver turned off.
    receiving: ['unread', 'text', 'voiceInvite'].includes(name),
    shots: 0,
    frames: 0,
    streaming: false,
    ends: [],
    invites: 0,
    deliveries: 0,
    uploads: 0,
    offline: false,
    outcome: ['empty', 'error', 'moving', 'single', 'lost', 'stalled', 'ambiguous'].includes(name)
      ? name
      : 'found',
  };
  const check = () => {
    if (fake.offline) throw Error('offline');
  };
  const copy = () => ({ ...session, messages: session.messages.map((m) => ({ ...m })) });
  async function profile() {
    check();
    const p = profiles[profileDays],
      tick = Math.floor((clock.now() - startAt) / 5000);
    return {
      source: 'simulated',
      sampledAt: clock.now(),
      settings: { ...settings },
      portrait: p.portrait,
      live: {
        heartRateBpm: p.live.heartRateBpm + [0, 2, -1, -3, 1][tick % 5],
        steps: p.live.steps + tick * 4,
      },
    };
  }
  const mockFrame = () => Uint8Array.from([255, 216, 255, 192, 0, 8, 8, 2, 28, 3, 192, 0]).buffer;
  const geometry = (shift = 0) => ({
    w: 960,
    h: 540,
    mask: silhouettes(shift, ['moving', 'lost'].includes(fake.outcome)),
    boxes: [[0.397 + shift / 192, 0.038, 0.27, 0.962]],
    lock: 0,
  });
  const api = {
    profile,
    save: async (patch) => {
      check();
      Object.assign(settings, patch);
      if ('threshold' in patch) rehearsalSettings.threshold = patch.threshold;
      if ('impactStyle' in patch) rehearsalSettings.impactStyle = patch.impactStyle;
      if ('chargeLevel' in patch) {
        rehearsalSettings.chargeLevel = patch.chargeLevel;
        proxyLevel = null;
      }
      comparisonSettings = null;
      settings.onboarded = !!settings.preference;
      return profile();
    },
    ready: async () => {
      check();
      return true;
    },
    capture: async () => {
      fake.shots++;
      return mockFrame();
    },
    openFollow(signal) {
      if (fake.outcome === 'single') return null;
      fake.shots++;
      fake.streaming = true;
      let closed = false;
      return {
        async next() {
          if (closed || signal.aborted) throw Error('cancelled');
          fake.frames++;
          return mockFrame();
        },
        stop() {
          closed = true;
          fake.streaming = false;
        },
      };
    },
    // A simulated server supplies geometry only. No camera, local detector or
    // user content is present in this rehearsal.
    async track(bytes, matchId, seq, signal) {
      check();
      if (signal.aborted || !fake.streaming) throw Error('cancelled');
      if (fake.outcome === 'stalled' && seq >= 3) {
        return new Promise((_, reject) =>
          signal.addEventListener('abort', () => reject(Error('cancelled')), { once: true }),
        );
      }
      if (fake.outcome === 'lost' && seq >= 8) return { state: 'lost', matchId, seq };
      const x = ['moving', 'lost'].includes(fake.outcome)
        ? Math.round(41 * Math.sin(seq * 0.22))
        : 0;
      return { state: 'tracking', matchId, seq, ...geometry(x) };
    },
    async stopFollow(id, keep) {
      fake.ends.push({ keep });
      return { ok: true };
    },
    match: async (_bytes, signal, follow) => {
      const appliedThreshold = settings.threshold,
        score = points;
      // Emulate a network round trip in the offline model only.
      await new Promise((resolve, reject) => {
        const scheduler = clock;
        const token = scheduler.setTimeout(resolve, 900);
        signal.addEventListener(
          'abort',
          () => {
            scheduler.clearTimeout(token);
            reject(Error('cancelled'));
          },
          { once: true },
        );
      });
      check();
      if (fake.outcome === 'error') throw Error('timeout');
      if (fake.outcome === 'ambiguous') return { state: 'empty', reason: 'ambiguous' };
      if (fake.outcome === 'empty' || score <= appliedThreshold) return { state: 'empty' };
      return {
        state: 'found',
        score,
        appliedThreshold,
        ...geometry(),
        ...(follow ? { follow: true } : {}),
        matchId: 'sample-' + fake.shots,
        expiresAt: clock.now() + 90000,
      };
    },
    async compose(body, signal) {
      check();
      draft = null;
      if (signal.aborted) throw Error('cancelled');
      if (body.action === 'suggest')
        return { source: 'local', questions: letters.questions.slice() };
      if (!Object.hasOwn(letters.ratings, body.text)) throw Error('content_rejected');
      const response = {
        source: 'local',
        draftId: 'draft-' + ++seq,
        expiresAt: clock.now() + 60000,
        rating: letters.ratings[body.text],
      };
      draft = { ...response, text: body.text };
      return response;
    },
    async attachVoice(id, bytes, signal) {
      check();
      if (signal.aborted || draft?.draftId !== id || !lib.model.validClip(bytes))
        throw Error('invalid_clip');
      fake.uploads++;
      draft.attached = true;
      return { ok: true };
    },
    encounter: async (body) => {
      check();
      if (['deliver', 'invite'].includes(body?.action) && !fake.receiving) {
        draft = null;
        throw Error('delivery_unavailable');
      }
      if (body?.action === 'deliver') {
        if (session && firstMessage?.clientId === body.clientId) return copy();
        if (
          body.draftId !== draft?.draftId ||
          draft.expiresAt <= clock.now() ||
          (body.hasVoice && !draft.attached)
        )
          throw Error('expired');
        const gesture = { gesture: body.gesture, ...(body.hasVoice ? { hasVoice: true } : {}) };
        firstMessage = { ...gesture, clientId: body.clientId, from: 'sender', text: draft.text };
        session = {
          id: 'letter-' + ++seq,
          kind: 'text',
          mode: 'local',
          status: 'unread',
          revision: 1,
          from: /^小鲸[0-9A-F]{4}$/.test(settings.userId) ? settings.userId : '小鲸073A',
          expiresAt: clock.now() + 90000,
          messages: [],
          preview: { rating: draft.rating },
        };
        fake.deliveries++;
        draft = null;
      } else if (body?.action === 'invite') {
        if (body.kind !== 'voice') throw Error('invalid');
        fake.invites++;
        session = {
          id: 'pair-' + ++seq,
          status: 'pending',
          from: /^小鲸[0-9A-F]{4}$/.test(settings.userId) ? settings.userId : '小鲸073A',
          kind: body.kind,
          mode: 'local',
          revision: 1,
          expiresAt: clock.now() + 30000,
          messages: [],
        };
      } else if (body) {
        if (!session || session.id !== body.id) throw Error('expired');
        if (body.action === 'send') {
          if (session.status !== 'accepted' || session.kind !== 'text') throw Error('expired');
          if (!session.messages.some((m) => m.clientId === body.clientId))
            session.messages.push({ text: body.text, from: 'sender', clientId: body.clientId });
        } else {
          session.status = body.action === 'end' ? 'ended' : 'cancelled';
          firstMessage = null;
          delete session.preview;
          session.messages = [];
        }
        session.revision++;
      }
      return copy();
    },
    media: async (id) => {
      if (session.id !== id || session.status !== 'accepted' || session.kind !== 'voice')
        throw Error('expired');
      return { mode: 'local' };
    },
  };
  fake.peer = async (status, text) => {
    if (!session) return;
    if (status === 'reply' && session.status === 'accepted' && session.kind === 'text') {
      session.messages.push({ from: 'peer', text, clientId: 'reply-' + ++seq });
    } else if (status === 'accepted' && ['pending', 'unread'].includes(session.status)) {
      if (session.status === 'unread') {
        session.messages = [firstMessage];
        firstMessage = null;
        delete session.preview;
      }
      session.status = status;
      session.expiresAt = clock.now() + 90000;
    } else if (['declined', 'ended', 'expired'].includes(status)) {
      session.status = status;
      firstMessage = null;
      delete session.preview;
      session.messages = [];
    }
    session.revision++;
    await advance(910);
  };
  fake.input = (text) => finish?.(text);
  fake.hold = (text) => hold?.(text);
  fake.discard = () => {
    draft = firstMessage = session = null;
    finish = hold = null;
  };
  const voice = {
    synthetic: true,
    speech(purpose, events, { firstLetter = false, attachVoice = false } = {}) {
      let timer,
        partial = '',
        stopped = false;
      return {
        async start() {
          check();
          if (purpose !== 'assistant') {
            if (attachVoice) events.recording('recording');
            if (firstLetter)
              hold = (text) => {
                partial = text;
              };
            finish = (text) => {
              partial = '';
              events.final(text, attachVoice ? exampleClip() : undefined);
            };
          }
          events.state({ lifecycle: 'running', media: 'connected' });
          if (firstLetter) events.inputReady();
          if (purpose === 'assistant') {
            timer = clock.setTimeout(
              () =>
                events.caption({ role: 'assistant', text: '可以先分享，你今天遇见的一件小事。' }),
              480,
            );
          }
        },
        stopInput() {
          if (stopped) return;
          stopped = true;
          // Freeze only the simulated input that was present at cutoff.
          const spoken = partial;
          partial = '';
          finish = hold = null;
          if (spoken.trim())
            timer = clock.setTimeout(
              () => events.final(spoken, attachVoice ? exampleClip() : undefined),
              520,
            );
        },
        stop() {
          if (timer != null) clock.clearTimeout(timer);
          finish = hold = null;
          partial = '';
        },
      };
    },
  };
  return { api, voice, fake };
}
function draw() {
  if (!page) return;
  if (fixture.receiver) {
    lib.inboxPaint.drawInbox(ctx, 480, height, page, clock.now());
    $('meter').textContent = '模拟接收端 · ' + (fixture.enabled() ? '接收已开' : '接收已关');
    return;
  }
  lib.hud.drawLens(ctx, 480, height, page, clock.now());
  const elapsed = clock.now() - page.at;
  const time =
    page.phase === 'intro' || page.phase === 'story'
      ? ((elapsed + (page.phase === 'story' ? 2000 : 0)) / 1000).toFixed(1) + ' / 5.0 秒'
      : page.phase === 'found'
        ? (page.settled ? '已停摄' : page.following ? '模拟跟随' : '单拍') +
          ' · ' +
          chargeRule(page.match.chargeLevel).name
        : page.sample?.band
          ? page.sample.band.days + ' 天样本'
          : page.phase === 'pair'
            ? '双鲸跃水'
            : fixture.streaming
              ? '模拟取景'
              : '未采音 · 无相机';
  $('meter').textContent =
    chapter === 5
      ? '离线模拟 · 对端接收已' + (fixture.receiving ? '开启' : '关闭')
      : '离线候选 · ' + time;
}
function size(h) {
  height = h;
  lensCanvas.height = height;
  document
    .querySelectorAll('button[data-height]')
    .forEach((b) => b.setAttribute('aria-pressed', Number(b.dataset.height) === height));
  draw();
}
async function advance(ms) {
  await clock.advance(ms);
  draw();
}
async function input(code, ms = 235) {
  await advance(ms);
  app.press(code);
  await advance(0);
}
async function route(name) {
  // Enter each subpage by reproducing its ordinary operation history.
  if (name === 'intro' || name === 'ready') return;
  if (name === 'story') return advance(2700);
  if (chapter === 0) {
    await input(E);
    if (name === 'wheel') await input(U);
    if (name === 'welcome') await input(E);
    return;
  }
  if (chapter === 1) {
    await input(U);
    if (name === 'stale') {
      fixture.offline = true;
      app.offline();
      await advance(0);
    }
    return;
  }
  if (chapter === 2) {
    await input(D);
    const detail = ['threshold', 'impactStyle', 'chargeLevel'].indexOf(name);
    const i = detail !== -1 ? 2 : ['id', 'prefEdit', 'heartSettings', 'probeResult'].indexOf(name);
    if (i >= 0) {
      for (let j = 0; j < i; j++) await input(D);
      await input(E);
      if (detail !== -1) {
        for (let n = 0; n < detail; n++) await input(D);
        await input(E);
      }
    }
    return;
  }
  await input(E);
  if (name === 'search') return advance(20);
  const style = (chapter === 3 && comparisonSettings ? comparisonSettings : rehearsalSettings)
    .impactStyle;
  const timing = lib.model.impactTiming(style);
  const still = {
    approach: style === 'shy' ? 710 : 225,
    impact: timing.contact,
    fade: timing.midpoint,
    afloat: timing.contact + 1800,
    poem: 11100,
  }[name];
  await advance(900 + (still ?? (name === 'found' ? 30 : 20)));
  if (still != null) {
    paused = true;
    $('pause').textContent = '继续';
  }
  if (['lost', 'stalled'].includes(name)) await advance(2550);
  if (chapter === 3 || name === 'gesture' || name === 'poem') return;
  const { swipes } = chargeRule(page.match.chargeLevel);
  // Let the hit play before an automated jump. Manual inputs are never gated.
  await advance(timing.settled + 250);
  for (let i = 0; i < swipes; i++) {
    if (i === swipes - 1) {
      if (name === 'ebb') return advance(SWIPE_GAP + 40);
      if (name === 'pair') sound.mute(muted);
    }
    await input(i % 2 ? D : U, 143);
  }
  if (name === 'pair') return;
  if (name === 'crest' || name === 'splash') {
    await advance(name === 'crest' ? LEAP.crest : LEAP.splash + 340);
    paused = true;
    $('pause').textContent = '继续';
    return;
  }
  await advance(LEAP.end + 5);
  if (name === 'recap') return input(B);
  if (name === 'interact') return;
  if (name === 'voiceInvite' || name === 'assistant') {
    await input(name === 'voiceInvite' ? D : U);
    return input(E);
  }
  await input(E);
  if (name === 'compose') return;
  if (['limit', 'finalizing', 'emptyTake'].includes(name)) {
    await input(D);
    await input(E);
    if (name !== 'emptyTake') fixture.hold(letters.typed);
    await advance(
      lib.model.FIRST_LETTER_MS +
        (name === 'limit' ? -1100 : name === 'emptyTake' ? lib.model.FINAL_GRACE_MS : 0),
    );
    paused = name !== 'emptyTake';
    $('pause').textContent = paused ? '继续' : '暂停';
    return;
  }
  if (['dictated', 'withVoice', 'rejected', 'warningDraft'].includes(name)) {
    await input(name === 'withVoice' ? U : D);
    await input(E);
    if (name === 'dictated') return;
    fixture.input(
      name === 'rejected'
        ? '请把我的手机号发出去'
        : name === 'warningDraft'
          ? letters.caution
          : letters.typed,
    );
    if (name === 'withVoice') return;
  } else {
    await input(E);
    if (name === 'questions') return;
    await input(E);
    if (name === 'letterDraft') return;
  }
  await input(E);
  if (name === 'tone' || name === 'warningDraft' || name === 'rejected') return;
  await input(E);
  if (name === 'attachment') return;
  await input(E);
  if (name === 'confirmLetter') return;
  await input(E);
  if (name === 'unread') return;
  if (name === 'text') await fixture.peer('accepted');
}
function refreshNav(active = scenario) {
  const category = $('chapters');
  category.replaceChildren();
  labels.forEach((label, i) => {
    const b = buttons(category, label, () => jump(scenes[i][0][0]));
    const num = document.createElement('small');
    num.textContent = '0' + (i + 1);
    b.prepend(num);
    b.setAttribute('aria-pressed', i === chapter);
  });
  const nav = $('quick');
  nav.replaceChildren();
  let links = scenes[chapter];
  if (chapter === 5) {
    const roles = document.createElement('div');
    roles.className = 'roles';
    roles.setAttribute('aria-label', '切换离线场景');
    nav.append(roles);
    const groups = [
      ['写信', 'compose'],
      ['收信', 'inbox'],
      ['语聊', 'ring'],
      ['问问鲸遇', 'assistant'],
    ];
    function partOf(name) {
      if (name === 'assistant') return 3;
      if (['voiceInvite', 'ring', 'stillRing', 'callDecision'].includes(name)) return 2;
      return inboxScenes.some(([key]) => key === name) ? 1 : 0;
    }
    const index = partOf(active);
    for (const [i, [label, target]] of groups.entries()) {
      const b = buttons(roles, label, () => jump(target));
      b.setAttribute('aria-pressed', index === i);
    }
    links = links.filter(([name]) => partOf(name) === index);
    if (links.length === 1) return;
  } else note(nav, '跳转');
  for (const [name, label] of links) {
    const b = buttons(nav, label, () => jump(name));
    b.setAttribute('aria-pressed', name === active);
  }
}
// The location follows the wearer. Replay remains anchored to the last scene
// explicitly selected, so a full first launch can be rehearsed a second time.
function followNavigation(state) {
  const type = state.phase;
  if (fixture.receiver) {
    let active = 'inbox';
    if (type === 'preview') active = state.rating === 'caution' ? 'warning' : 'plain';
    if (type === 'badge') active = 'folded';
    if (type === 'decision') active = 'decision';
    if (type === 'diving') active = 'dive';
    if (type === 'letter')
      active = ['strokeLetter', 'noGesture'].includes(scenario) ? scenario : 'letter';
    if (state.kind === 'voice' || ['approved', 'room'].includes(type)) {
      active = type === 'preview' ? 'ring' : type === 'badge' ? 'stillRing' : 'callDecision';
    }
    refreshNav(active);
    return;
  }
  let active = type;
  if (type === 'preference' && !state.first) active = 'prefEdit';
  if (type === 'data' && state.offline) active = 'stale';
  if (type === 'found') {
    if (state.settled) active = 'recap';
    else if (state.gesture || chapter === 4) active = 'gesture';
    else if (fixture.outcome === 'moving' || fixture.outcome === 'single') active = fixture.outcome;
  }
  if (type === 'probe') active = 'probeResult';
  if (type === 'invite' || type === 'pending') active = 'voiceInvite';
  if (type === 'composeError') active = 'rejected';
  if (state.purpose === 'letter')
    active =
      type === 'dictate'
        ? state.finalizing
          ? 'finalizing'
          : 'dictated'
        : type === 'listenError'
          ? 'emptyTake'
          : state.hasVoice
            ? 'withVoice'
            : 'letterDraft';
  if (['approved', 'joining', 'room'].includes(type)) active = 'voiceInvite';
  if (type === 'text' || type === 'sending' || state.purpose === 'text') active = 'text';
  if (state.purpose === 'id') active = 'id';
  const index = scenes.findIndex((group) => group.some(([key]) => key === active));
  if (index >= 0) {
    chapter = index;
    refreshNav(active);
  }
}
const help = {
  intro: '入水约 2 秒，随后是两句故事。轻点可跳过开场。',
  story: '轻点直接进入三个选项，音乐同时停止。',
  preference: '上下滑动切换，三项均轻点一次保存。',
  welcome: '两秒后回到首页，轻点可提前进入。',
  ready: '上滑看频率画像，下滑改设置，轻点发声。本页只使用合成画面。',
  data: '有效日数和近期波动共同决定频率范围。这里使用同一天的三组模拟样本。',
  settings: '四项同屏。上下滑动只移动焦点，轻点进入，双击退回首页。',
  heartSettings: '选择心动阈值、动效或节奏。双击返回四行设置。',
  chargeLevel: '先看起始水面，再看涨潮。滑动切换，轻点保存，双击取消。',
  impactStyle: '左侧为示意。滑动比较两种性格，轻点保存，双击放弃修改。预览不会拍照。',
  threshold: '上滑加一分，下滑减一分。仅匹配严格高于阈值的目标。',
  id: '轻点后用文字模拟声网最终转写，预览后才保存。',
  search: '四个光点提示模拟取景范围，未做设备光学校准。',
  found: '上下交替快滑，或在模拟镜腿上每次横跨半条以上。轻点不配对。这里只测代理输入。',
  lost: '位置不再可靠，标记和本轮资格已撤回。轻点重新寻找，双击回首页。',
  ambiguous: '首帧人物重叠，无法分出唯一目标。轻点再找，双击返回。',
  empty: '轻点再找一轮，双击回首页。',
  pair: '动作只打开菜单，不代表对方同意。',
  interact: '来信只显示小信，可能冒犯时加三角提示。语聊另行邀请。「问问鲸遇」只进入个人助手。',
  compose: '选问题或模拟听写。附声只用合成测试音，不录音，不冒充本人原声。',
  questions: '三个问题来自本地示例。滑动选择，轻点核对原话。',
  tone: 'Ta 先看到小信，可能冒犯时另有三角提醒。下滑跳过动作，或轻点选择。',
  attachment: '轻点选拍一拍，上下往返一次选摸一摸。选完都要另行确认。',
  confirmLetter: '再次轻点才投送。可双击退回，附有合成样音时可上滑移除。',
  composeError: '这是本地受限示例。可重写、换示例问题，或双击退出。不会投送被拒绝的文字。',
  unread: '点开小信只供选择。同意后才展开原话和动作，附音需手动播放。',
  dictate: '请使用预置的一句模拟听写。写信仅允许本地已检查的示例，其他原话会提示重写。',
  pending: '这里只发送语聊邀请。双方同意后仍要主动加入，模拟全程不开麦。',
  approved: '对方已经同意，轻点加入模拟语聊。',
  room: '仅展示本地语聊状态，双击或模拟对端挂断即可结束。',
  text: '双方已同意文字互动。轻点开始模拟听写，上下滑动翻页，双击结束。',
  review: '轻点确认前只在本端显示。长文字先翻页，双击可取消。',
  assistant: '示例回复只在本端显示。此预览不调用云端助手。',
  notice: '轻点返回互动菜单，双击回首页。',
  error: '连接或识别错误可以轻点重试，不会被算作未命中。',
};
function stopDemo() {
  const task = animator;
  animator = null;
  if (task != null) task.clock.clearTimeout(task.id);
}
function demoSweeps(full) {
  if (page?.phase !== 'found') return;
  stopDemo();
  unpause();
  const { swipes, average } = chargeRule(page.match.chargeLevel);
  let done = 0;
  function next() {
    if (page?.phase !== 'found' || paused) return;
    app.press(done++ % 2 ? D : U, 'demo', 0.94);
    if (done < (full ? swipes : swipes - 1) && page.phase === 'found') {
      animator = { clock, id: clock.setTimeout(next, Math.round(average * 0.7)) };
    } else stopDemo();
  }
  next();
}
function addRail(parent) {
  const rail = document.createElement('div');
  rail.id = 'rail';
  rail.setAttribute('role', 'group');
  rail.setAttribute('aria-label', '模拟镜腿，按住左右来回滑，每次至少横跨半条轨道');
  rail.textContent = '‹　按住，左右来回滑　›';
  parent.append(rail);
  let pointer, start, sign;
  const position = (e) => {
    const r = rail.getBoundingClientRect();
    const x = Math.min(1, Math.max((e.clientX - r.left) / r.width, 0));
    rail.style.setProperty('--cursor', x * 100 + '%');
    return x;
  };
  function move(e) {
    if (pointer !== e.pointerId || !['found', 'attachment'].includes(page?.phase)) return;
    const x = position(e),
      d = x - start;
    if (Math.sign(d) === sign) {
      start = x;
      return;
    }
    if (Math.abs(d) < MIN_TRAVEL) return;
    sign = Math.sign(d);
    start = x;
    app.press(sign > 0 ? U : D, 'rail', Math.abs(d));
  }
  function release(e) {
    if (pointer !== e.pointerId) return;
    if (e.type === 'pointerup') move(e);
    pointer = null;
    rail.removeAttribute('data-grab');
    if (rail.hasPointerCapture?.(e.pointerId)) rail.releasePointerCapture(e.pointerId);
  }
  rail.onpointerdown = (e) => {
    if (locked || pointer != null || e.button !== 0) return;
    stopDemo();
    unpause();
    pointer = e.pointerId;
    start = position(e);
    sign = 0;
    rail.setAttribute('data-grab', '');
    if (e.isTrusted) rail.setPointerCapture?.(pointer);
  };
  rail.onpointermove = move;
  rail.onpointerup = rail.onpointercancel = rail.onlostpointercapture = release;
}
function changeExtras() {
  const area = $('extras');
  area.replaceChildren();
  const type = page.phase;
  if (fixture.receiver) {
    inboxExtras(area, page);
    return;
  }
  if (
    ['interact', 'compose', 'questions', 'tone', 'confirmLetter', 'attachment', 'notice'].includes(
      type,
    )
  ) {
    const toggle = buttons(area, fixture.receiving ? '关闭模拟接收' : '开启模拟接收', () => {
      fixture.receiving = !fixture.receiving;
      changeExtras();
      draw();
    });
    toggle.setAttribute('aria-pressed', fixture.receiving);
    note(area, '仅模拟对端开关 · 不自动投送');
  }
  if (['ready', 'data'].includes(type)) {
    note(area, '积累');
    for (const days of [7, 14, 28]) {
      const b = buttons(area, days + ' 天', async () => {
        profileDays = days;
        fixture.offline = false;
        await advance(5080);
        changeExtras();
      });
      b.setAttribute('aria-pressed', profileDays === days);
    }
  }
  if (['ready', 'empty', 'error', 'expired', 'lost', 'ambiguous'].includes(type)) {
    const v = choose(
      area,
      [
        ['found', '多人命中'],
        ['moving', '移动跟随'],
        ['single', '单拍'],
        ['lost', '中途跟丢'],
        ['stalled', '停帧'],
        ['ambiguous', '人群遮挡'],
        ['empty', '无人过线'],
        ['error', '识别超时'],
      ],
      fixture.outcome,
      (x) => {
        fixture.outcome = x;
      },
    );
    v.setAttribute('aria-label', '下次取景结果');
    const score = choose(
      area,
      [
        [81, '81 分'],
        [91, '91 分'],
        [95, '95 分'],
        [96, '96 分'],
        [97, '97 分'],
        [100, '100 分'],
      ],
      points,
      (x) => {
        points = Number(x);
      },
    );
    score.setAttribute('aria-label', '合成分值');
  }
  if (type === 'found') {
    const { impactNames, impactStyles } = lib.model;
    const match = page.match;
    function compare(style, score, threshold) {
      comparisonSettings = { impactStyle: style, threshold };
      points = score;
      return jump('found');
    }
    for (const [i, style] of impactStyles.entries()) {
      const b = buttons(area, impactNames[i], () =>
        compare(style, match.score, match.appliedThreshold),
      );
      b.setAttribute('aria-pressed', style === match.impactStyle);
    }
    const pairs = [
      [96, 95],
      [96, 85],
      [81, 80],
      [96, 90],
    ];
    if (!pairs.some(([a, b]) => a === match.score && b === match.appliedThreshold))
      pairs.push([match.score, match.appliedThreshold]);
    const options = pairs.map(([a, b]) => [
      a + '-' + b,
      a + ' 分 / 阈值 ' + b + '  ·  高 ' + (a - b) + ' 分',
    ]);
    const comparison = choose(area, options, match.score + '-' + match.appliedThreshold, (code) => {
      const [score, threshold] = code.split('-').map(Number);
      return compare(match.impactStyle, score, threshold);
    });
    comparison.setAttribute('aria-label', '合成分数与当拍阈值');
    buttons(area, '重新取景', async () => {
      unpause();
      await input(B);
      await input(E);
    });
    const level = choose(
      area,
      chargeKeys.map((key) => {
        const { name, swipes } = chargeRule(key);
        return [key, name + ' · ' + swipes + ' 下'];
      }),
      match.chargeLevel,
      (x) => {
        proxyLevel = x;
        return jump('gesture');
      },
    );
    level.setAttribute('aria-label', '试用节奏，重新模拟一轮');
    buttons(area, '模拟往返', () => demoSweeps(true), 'primary');
    buttons(area, '中途松手', () => demoSweeps(false));
    if (page.following)
      buttons(area, '模拟遮挡', () => {
        fixture.outcome = 'lost';
        unpause();
      });
    addRail(area);
    note(area, '模拟行程 · 每次至少半条轨道');
  }
  if (type === 'pair' || type === 'interact') {
    buttons(area, '重播鲸跃', () => jump('pair'));
    buttons(area, '试听鲸跃', () => {
      muted = false;
      $('mute').textContent = '静音';
      return jump('pair');
    });
  }
  if (type === 'pending' || type === 'unread') {
    note(area, '模拟接收端');
    for (const [code, label] of [
      ['accepted', '同意'],
      ['declined', type === 'unread' ? '拒收' : '拒绝'],
      ['expired', '超时'],
    ])
      buttons(area, label, () => fixture.peer(code), code === 'accepted' ? 'primary' : '');
  }
  if (type === 'attachment') addRail(area);
  if (type === 'dictate' && page.finalizing) {
    note(area, '输入已停止');
    buttons(area, '等待转写', () => advance(lib.model.FINAL_GRACE_MS));
  }
  if ((type === 'dictate' && !page.finalizing) || (type === 'text' && !page.full)) {
    const reply = type === 'text';
    const line = document.createElement('input');
    line.setAttribute('aria-label', reply ? '模拟对方回复' : '模拟听写');
    line.value = reply
      ? '好呀，一起去看海。'
      : page.purpose === 'id'
        ? '小屿 0724。'
        : letters.typed;
    line.maxLength = 400;
    area.append(line);
    if (page.firstLetter) {
      line.oninput = () => fixture.hold(line.value);
      const end = async (empty) => {
        fixture.hold(empty ? '' : line.value);
        await advance(Math.max(0, page.inputAt + lib.model.FIRST_LETTER_MS - clock.now()));
      };
      buttons(area, '说到时限', () => end(false));
      buttons(area, '全程安静', () => end(true));
    }
    const send = () => {
      if (!line.value.trim()) return;
      if (reply && !lib.model.validBody(line.value)) {
        $('note').textContent = '请使用 200 个码点以内的可见单行文字。';
        return;
      }
      if (reply) return fixture.peer('reply', line.value);
      fixture.input(line.value);
    };
    buttons(area, reply ? '模拟对方回复' : '模拟转写完成', send, 'primary');
    line.onkeydown = (e) => {
      if (e.key === 'Enter' && !e.isComposing) send();
    };
  }
  if (type === 'room' || type === 'approved' || type === 'text')
    buttons(area, '对方结束', () => fixture.peer('ended'));
  if (
    [
      'ready',
      'data',
      'settings',
      'found',
      'lost',
      'error',
      'probeResult',
      'pending',
      'unread',
      'tone',
      'confirmLetter',
      'text',
      'room',
      'review',
    ].includes(type)
  )
    buttons(area, fixture.offline ? '恢复网络' : '模拟断网', async () => {
      fixture.offline = !fixture.offline;
      if (fixture.offline) app.offline();
      await advance(fixture.offline ? 0 : 5100);
      changeExtras();
    });
  if (type === 'hidden')
    buttons(area, '重新打开', async () => {
      app.open();
      await advance(0);
    });
}
function render(state) {
  const before = page;
  page = state;
  const type = state.phase;
  if (type !== 'found') stopDemo();
  if (!fixture.receiver && ['hidden', 'notice', 'expired', 'ready'].includes(type))
    fixture?.discard();
  if (
    !locked &&
    (before?.phase !== type ||
      !!before?.gesture !== !!state.gesture ||
      before?.offline !== state.offline)
  )
    followNavigation(state);
  const closedCall = state.kind === 'voice' && ['preview', 'badge'].includes(type);
  const name = fixture.receiver
    ? closedCall
      ? '语聊 · 角落提示'
      : inboxNames[type]
    : {
        ready: '首页',
        preference: '选择偏好',
        welcome: '心动偏好已保存',
        story: '故事',
        intro: '鲸鱼入水',
        pending: '语聊邀请',
        found: state.settled ? '已拍结果' : state.following ? '跟随模拟' : '单拍结果',
        pair: '双鲸跃水',
        room: '语聊未接通',
        dictate: '文字输入',
        hidden: '已退出',
      }[type] || page.title;
  $('scene').textContent = 'P' + (chapter + 1) + '  /  ' + name;
  lensCanvas.setAttribute('aria-label', '模拟镜片，' + name);
  $('note').textContent = fixture.receiver
    ? closedCall
      ? '点右上角耳机查看邀请。耳机轻闪后静留，全程无声。'
      : inboxHelp[type] || '仅演示独立接收页。'
    : type === 'dictate' && state.firstLetter
      ? state.finalizing
        ? '等待已经说完的这一句。'
        : '首封最多说 10 秒。到点停下，收到转写后先由本人核对。'
      : type === 'found' && state.settled
        ? '相机已关，返回只保留本轮结果。可再次往返进入菜单。'
        : help[type] || state.tip || '轻点确认，双击返回上一级。';
  if (
    !before ||
    before.phase !== type ||
    before.sample?.band?.days !== state.sample?.band?.days ||
    before.offline !== state.offline ||
    before.finalizing !== state.finalizing ||
    before.full !== state.full
  )
    changeExtras();
  draw();
}
async function jump(name) {
  if (locked) return;
  locked = true;
  try {
    stopDemo();
    app?.hide();
    fixture?.discard();
    sound?.stop();
    page = null;
    scenario = name;
    chapter = scenes.findIndex((group) => group.some(([key]) => key === name));
    if (chapter !== 3) comparisonSettings = null;
    if (chapter !== 4) proxyLevel = null;
    if (chapter < 0) {
      chapter = 0;
      scenario = 'intro';
    }
    refreshNav();
    clock = virtualTime();
    const receiver = inboxScenes.some(([key]) => key === scenario);
    const demo = receiver ? receiverDemo() : rehearsal(scenario, clock.now());
    fixture = demo.fake;
    const quietJump = !['intro', 'search'].includes(scenario);
    sound = lib.sound.createSound({ muted: muted || quietJump, audition: true });
    app = (receiver ? lib.inbox.createInbox : lib.lens.createLens)({
      ...demo,
      sound,
      clock,
      render,
      exit: () => render({ phase: 'hidden' }),
    });
    paused = false;
    $('pause').textContent = '暂停';
    app.open();
    await advance(0);
    if (receiver) await replayInbox(scenario);
    else await route(scenario);
    sound.mute(muted);
    lastFrame = performance.now();
  } finally {
    locked = false;
  }
}
function unpause() {
  if (paused) {
    paused = false;
    $('pause').textContent = '暂停';
    lastFrame = performance.now();
  }
}
function key(code) {
  if (locked) return;
  stopDemo();
  unpause();
  if (page?.phase === 'hidden') {
    app.open();
    return;
  }
  app.press(code);
}
document.querySelectorAll('[data-key]').forEach((b) => (b.onclick = () => key(b.dataset.key)));
document
  .querySelectorAll('button[data-height]')
  .forEach((b) => (b.onclick = () => size(Number(b.dataset.height))));
$('restart').onclick = () => jump(scenario);
$('pause').onclick = () => {
  paused = !paused;
  if (paused) {
    stopDemo();
    sound.stop();
    fixture?.silence?.();
  }
  lastFrame = performance.now();
  $('pause').textContent = paused ? '继续' : '暂停';
};
$('mute').onclick = () => {
  muted = !muted;
  sound.mute(muted);
  $('mute').textContent = muted ? '开启声音' : '静音';
  if (muted) {
    fixture?.silence?.();
    return;
  }
  if (page.phase === 'pair') {
    void jump('pair');
    return;
  }
  if (page.phase === 'found') {
    const { score, appliedThreshold, impactStyle } = page.match;
    if (
      paused ||
      page.settled ||
      clock.now() - page.at >= lib.model.impactTiming(impactStyle).contact
    )
      sound.impact(impactStyle, lib.model.impactIntensity(score, appliedThreshold));
  } else if (page.phase === 'impactStyle') {
    if (paused || clock.now() - page.at >= lib.model.impactTiming(page.value).contact)
      sound.impact(page.value, page.strength);
  } else if (!paused && ['intro', 'story'].includes(page.phase)) sound.play('intro');
  else if (!paused && ['ready', 'search', 'empty'].includes(page.phase)) sound.play('find');
};
lensCanvas.onclick = (e) => {
  if (locked) return;
  if (fixture.receiver && page.kind === 'voice' && ['preview', 'badge'].includes(page.phase)) {
    const b = lensCanvas.getBoundingClientRect();
    app.tapAt(
      480,
      ((e.clientX - b.left) * 480) / b.width,
      ((e.clientY - b.top) * height) / b.height,
    );
    return;
  }
  key(E);
};
document.addEventListener('keydown', (event) => {
  if (
    event.ctrlKey ||
    event.altKey ||
    event.metaKey ||
    event.isComposing ||
    ['INPUT', 'SELECT'].includes(event.target.tagName)
  )
    return;
  const code = event.code === 'Escape' ? B : event.code;
  if (![U, D, E, B].includes(code) || (code === E && event.target.tagName === 'BUTTON')) return;
  event.preventDefault();
  if (!event.repeat) key(code);
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopDemo();
    sound?.stop();
    if (
      fixture.receiver ||
      [
        ...lib.model.letterPhases,
        'search',
        'found',
        'pair',
        'pending',
        'unread',
        'invite',
        'room',
        'dictate',
        'text',
        'review',
        'approved',
        'assistant',
      ].includes(page?.phase)
    ) {
      app.hide();
      render({ phase: 'hidden' });
    }
  }
  lastFrame = performance.now();
});
window.addEventListener('pagehide', () => {
  stopDemo();
  app?.hide();
  fixture?.discard();
  sound?.stop();
  cancelAnimationFrame(frame);
});
async function tick(ts) {
  if (!locked && !paused && !document.hidden && ts - lastFrame >= 42) {
    const delta = Math.min(ts - lastFrame, 180);
    lastFrame = ts;
    await advance(delta);
  }
  frame = requestAnimationFrame(tick);
}
size(height);
jump(document.body.dataset.start).then(() => {
  frame = requestAnimationFrame(tick);
});

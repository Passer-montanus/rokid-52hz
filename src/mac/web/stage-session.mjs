import { createLens } from '../../agent/pages/meet/lens.js';
import { readProfile, spokenName } from '../../agent/pages/meet/model.js';
import { createContact } from './stage-contact.mjs';

const presence = '/api/nearby/presence';
const current = '/api/nearby/current';
const receiving = '/api/encounter/receiving';
const whale = '/api/whale';
const canInterrupt = new Set([
  'ready',
  'data',
  'frequency',
  'settings',
  'profile',
  'heartSettings',
  'probeResult',
  'modelError',
]);

// The lifetime of a visit is shorter than that of the document: hidden,
// offline, end-of-round and power-off all close it. No old callback may
// update a later visit, even if its transport ignored AbortSignal.
export function stageSession({
  mode,
  request,
  sound,
  render,
  exit,
  visible = true,
  frequencyHz = null,
}) {
  let visit,
    serial = 0,
    status = 'closed',
    transition,
    timer,
    allowInput = 0;
  const retired = new Set();
  const live = (s) => visit === s;
  function emit() {
    const s = visit;
    let lens = transition || s?.contact?.view() || s?.round || s?.search || s?.base;
    if (s && lens === s.base && lens) {
      if (['ready', 'data', 'frequency'].includes(lens.phase) && s.profile)
        lens = { ...lens, history: s.profile.history, ready: s.profile.ready };
      if (lens.phase === 'id')
        lens = {
          phase: 'peerNotice',
          title: lens.name,
          tip: '轻点修改鲸名 · 双击返回',
          at: lens.at,
        };
      if (lens.phase === 'dictate' && lens.purpose === 'id')
        lens = { phase: 'peerName', at: lens.at, text: s.name || '', tip: s.nameTip };
      if (lens.phase === 'probeResult' && lens.title === '已连接 Mac')
        lens = { ...lens, title: '连接正常', tip: '我的资料可读取' };
    }
    render(lens, {
      status,
      visible,
      frequencyHz,
      actualHz: s?.profile?.history?.frequency,
      enabled: s?.enabled,
      busy: !!s?.changing,
      onboarded: s?.profile?.settings.onboarded === true,
      matched: !!s?.round,
      warning: s?.warning,
    });
  }
  function clearContact(s) {
    s.contact?.close();
    s.contact = undefined;
  }
  function clearRound(s) {
    clearContact(s);
    clearTimeout(s.expiry);
    if (s.round) {
      retired.add(s.round.matchId);
      if (retired.size > 64) retired.delete(retired.values().next().value);
    }
    s.round = undefined;
  }
  function deactivate() {
    const s = visit;
    visit = undefined;
    clearTimeout(timer);
    transition = undefined;
    if (!s) return Promise.resolve();
    clearInterval(s.heartbeat);
    clearInterval(s.poll);
    clearRound(s);
    s.lens?.hide();
    s.controller.abort();
    sound.stop();
    return request(
      s.id,
      presence,
      { online: false, visible: false, frequencyHz },
      { keepalive: true },
    );
  }
  function stop() {
    void deactivate().catch(() => {});
    status = 'closed';
    emit();
  }
  function fail(title) {
    void deactivate().catch(() => {});
    status = 'failed';
    transition = { phase: 'peerNotice', title, tip: '轻点重连 · 双击退出', at: Date.now() };
    emit();
  }
  function finish(s, { fault, declined } = {}) {
    if (!live(s)) return;
    if (fault) return fail(fault);
    const released = deactivate();
    status = 'ending';
    const scene = (transition = declined
      ? { phase: 'incomingLetter', step: 'dismiss', at: Date.now() }
      : { phase: 'ending', at: Date.now() });
    emit();
    const duration = declined ? 1550 : 1220;
    released.then(
      () => {
        if (scene !== transition) return;
        timer = setTimeout(
          () => {
            if (scene !== transition) return;
            allowInput = Date.now() + 200;
            open(true);
          },
          Math.max(0, duration - (Date.now() - scene.at)),
        );
      },
      () => {
        if (scene === transition) fail('未能确认退出');
      },
    );
  }
  async function readProfileFor(s, signal, patch) {
    const order = ++s.readOrder;
    const data = await s.api(whale, patch, { signal, timeout: patch ? 5800 : 3800 });
    if (!live(s) || signal?.aborted) throw Error('cancelled');
    const p = readProfile(data, Date.now(), 'public-replay');
    if (!p.wearable) throw Error('profile_changed');
    if (order >= s.profileOrder) {
      s.profileOrder = order;
      s.profile = p;
      emit();
    }
    return data;
  }
  function mountLens(s) {
    const api = {
      real: true,
      profile: (signal) => readProfileFor(s, signal),
      save: (patch, signal) => readProfileFor(s, signal, patch),
      async ready(signal) {
        // The role cannot probe sender vision, model configuration or location.
        await readProfileFor(s, signal);
        return {};
      },
    };
    // Mac keyboard input uses the existing review/commit path. There is no
    // dictation session, account lookup or claim that a microphone was started.
    const voice = {
      speech(purpose, events) {
        if (purpose !== 'id') throw Error('voice_unavailable');
        return {
          start() {
            s.nameInput = events.final;
          },
          stop() {
            s.nameInput = s.name = s.nameTip = undefined;
          },
        };
      },
    };
    s.lens = createLens({
      api,
      voice,
      sound,
      exit,
      render(state) {
        if (!live(s)) return;
        const enteredHome = state.phase === 'ready' && s.base?.phase !== 'ready';
        if (enteredHome && s.base?.phase === 'welcome') allowInput = Date.now() + 240;
        s.base = state;
        if (state.phase !== 'boot') transition = undefined;
        emit();
        if (enteredHome) void check(s);
      },
    });
    s.lens.open();
  }
  function applyRound(s, result) {
    if (result.state === 'empty' || retired.has(result.matchId) || Date.now() >= result.expiresAt) {
      if (s.round) finish(s, Date.now() >= s.round.expiresAt ? { fault: '本轮同频已过期' } : {});
      return;
    }
    if (s.round?.matchId !== result.matchId) {
      clearRound(s);
      s.search = undefined;
      sound.stop();
      s.round = {
        phase: 'interact',
        real: true,
        role: 'peer',
        at: Date.now(),
        matchId: result.matchId,
      };
      allowInput = Date.now() + 220;
    }
    const allowed = result.canContact === true && s.enabled === true;
    s.round = { ...s.round, expiresAt: result.expiresAt, canContact: allowed };
    clearTimeout(s.expiry);
    s.expiry = setTimeout(
      () => finish(s, { fault: '本轮同频已过期' }),
      Math.max(0, result.expiresAt - Date.now()),
    );
    if (!allowed) clearContact(s);
    else if (!s.contact) {
      const contact = (s.contact = createContact({
        mode,
        api: s.api,
        render() {
          if (live(s) && s.contact === contact) emit();
        },
        finish(outcome) {
          if (s.contact === contact) finish(s, outcome);
        },
      }));
      contact.start();
    }
    emit();
  }
  async function check(s) {
    if (
      !live(s) ||
      status !== 'online' ||
      s.checking ||
      s.changing ||
      !visible ||
      !s.profile?.settings.onboarded ||
      !canInterrupt.has(s.base?.phase) ||
      // Conversation heartbeats refresh the conversation only. The window
      // and its gateway also need the sender's renewed nearby deadline.
      (s.contact?.hasInteraction() && s.round.expiresAt - Date.now() > 30000)
    )
      return;
    const version = s.version;
    s.checking = true;
    try {
      const result = await s.api(current);
      if (!live(s) || version !== s.version || !canInterrupt.has(s.base?.phase)) return;
      // During a letter or call, accept only a later deadline for this exact
      // match. Leave refusal, end and revocation to the contact receipt.
      if (
        s.contact?.hasInteraction() &&
        (result.state !== 'found' ||
          result.matchId !== s.round.matchId ||
          !result.canContact ||
          !s.enabled ||
          result.expiresAt <= s.round.expiresAt)
      )
        return;
      applyRound(s, result);
    } catch {
      if (live(s) && version === s.version) fail('同频连接中断');
    } finally {
      s.checking = false;
    }
  }
  async function refreshReceiving(s) {
    const version = s.version;
    const { enabled } = await s.api(receiving);
    if (!live(s) || version !== s.version) return;
    s.enabled = enabled;
    if (!enabled) clearContact(s);
    emit();
  }
  async function renew(s) {
    if (!live(s) || s.changing || s.renewing) return;
    s.renewing = true;
    try {
      await s.api(presence, { online: true, visible, frequencyHz });
      if (!live(s)) return;
      await refreshReceiving(s);
    } catch {
      if (live(s)) fail('镜片连接中断');
    } finally {
      s.renewing = false;
    }
  }
  async function activate(s) {
    try {
      await s.api(presence, { online: true, visible, frequencyHz }, { timeout: 8200 });
      if (!live(s)) return;
      s.heartbeat = setInterval(() => void renew(s), 3000);
      await refreshReceiving(s);
      if (!live(s)) return;
      status = 'online';
      mountLens(s);
      s.poll = setInterval(() => void check(s), 1000);
    } catch (error) {
      if (live(s)) fail(error.status === 409 ? '已有镜片窗口打开' : '暂时无法连接');
    }
  }
  function open(returning = false) {
    if (visit) return;
    if (!returning) transition = undefined;
    status = 'connecting';
    const s = (visit = {
      id: ++serial,
      controller: new AbortController(),
      version: 0,
      readOrder: 0,
      profileOrder: 0,
    });
    s.api = (path, body, options = {}) =>
      request(s.id, path, body, {
        ...options,
        signal: options.signal
          ? AbortSignal.any([s.controller.signal, options.signal])
          : s.controller.signal,
      });
    emit();
    void activate(s);
  }
  async function change(key, value) {
    const s = visit;
    if (!s || status !== 'online' || s.changing) return;
    if (key === 'frequencyHz') {
      if (
        value !== null &&
        (!Number.isFinite(value) || value < 47 || value > 57 || !Number.isInteger(value * 10))
      )
        return;
    } else if (!['visible', 'enabled'].includes(key) || typeof value !== 'boolean') return;
    if (value === { visible, frequencyHz, enabled: s.enabled }[key]) return;
    s.version++;
    s.changing = true;
    s.warning = '';
    if (key === 'enabled' && !value) clearContact(s);
    if ((key === 'visible' && !value) || (key === 'frequencyHz' && value !== frequencyHz)) {
      clearRound(s);
      s.search = undefined;
    }
    emit();
    try {
      if (key === 'enabled') {
        const result = await s.api(receiving, { enabled: value }, { timeout: 5300 });
        if (!live(s)) return;
        s.enabled = result.enabled;
      } else {
        const next = { online: true, visible, frequencyHz, [key]: value };
        await s.api(presence, next);
        if (!live(s)) return;
        visible = next.visible;
        frequencyHz = next.frequencyHz;
        if (key === 'frequencyHz') await readProfileFor(s);
      }
    } catch {
      if (!live(s)) return;
      if (key !== 'enabled') return fail('附近状态未确认');
      try {
        await refreshReceiving(s);
        s.warning = '未确认更改，已重新读取接收状态';
      } catch {
        if (live(s)) fail('接收状态未确认');
      }
    } finally {
      if (live(s)) {
        s.changing = false;
        emit();
        void check(s);
      }
    }
  }
  function press(code, source = 'key') {
    if (status === 'failed') {
      if (code === 'Enter') open();
      else if (code === 'Backspace') exit();
      return;
    }
    const s = visit;
    if (!s || !s.lens || (s.changing && code !== 'Backspace') || Date.now() < allowInput) return;
    if (s.contact?.view()) return s.contact.press(code);
    if (s.round) {
      if (code === 'Backspace') finish(s);
      return;
    }
    if (s.search) {
      if (code === 'Backspace') {
        s.search = undefined;
        sound.stop();
        emit();
      }
      return;
    }
    if (s.base?.phase === 'ready' && code === 'Enter') {
      // The peer can listen for confirmed matches, never call sender match,
      // confirm, capture or assistant APIs.
      s.search = visible
        ? { phase: 'search', real: true, role: 'peer', capturing: false, at: Date.now() }
        : { phase: 'peerNotice', title: '附近可见已关闭', tip: '双击返回', at: Date.now() };
      if (visible) sound.play('find');
      emit();
      void check(s);
      return;
    }
    if (s.nameInput && code === 'Enter') {
      const name = spokenName(s.name);
      if (name) s.nameInput(name);
      else {
        s.nameTip = '请写 1 至 12 个可见字符';
        emit();
      }
      return;
    }
    s.lens.press(code, source);
  }
  return {
    open,
    stop,
    press,
    change,
    edit(text) {
      if (visit?.nameInput) {
        visit.name = text;
        visit.nameTip = '';
        emit();
      } else visit?.contact?.edit(text);
    },
    focus() {
      const s = visit;
      if (!s || status !== 'online' || s.changing) return;
      void refreshReceiving(s).then(
        () => check(s),
        () => {
          if (live(s)) fail('接收状态未确认');
        },
      );
    },
    zoom(days) {
      if (visit && !visit.round) visit.lens?.zoom(days);
    },
    disconnect: () => fail('网络连接中断'),
    status: () => status,
  };
}

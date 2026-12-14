import { receiver, validBody } from './conversation.mjs';
import { voiceRoom } from './rtc.mjs';
import { clipPlayer } from './recording.mjs';
import { glyphs } from '../../agent/pages/meet/model.js';

function pagesOf(messages) {
  const pages = [];
  for (const [index, message] of messages.entries()) {
    const chars = glyphs(message.text);
    for (let i = 0; i < chars.length; i += 36)
      pages.push({ text: chars.slice(i, i + 36).join(''), from: message.from, first: index === 0 });
  }
  return pages;
}

const connectionErrors = {
  connection: '语聊连接中断',
  grant: '语聊许可已失效',
  timeout: '加入超时',
  sdk: '语聊服务未就绪',
  subscription: '未能接收对方声音',
  publish: '声音未能发送',
};

// One instance per *confirmed* match. The established receiver owns polling,
// consent, expiry and delivery receipts. This adapter owns only the peer UI,
// input and the media that were explicitly started in this visit.
export function createContact({ mode, api, render, finish, roomFactory = voiceRoom }) {
  let frame,
    screen,
    player,
    room,
    pages = [],
    page = 0,
    gestureAt,
    draft,
    startedAt,
    initialGrant;
  let ended = false,
    closing = false,
    answering = false,
    blockedUntil = 0;
  const client = receiver({
    mode,
    api,
    change,
    renewable: true,
    listening: () => !ended && !closing,
  });
  function show(phase, fields = {}) {
    if (ended) return;
    screen = { phase, at: Date.now(), cursor: 0, ...fields };
    render(screen);
  }
  function patch(fields) {
    if (!ended && screen) render((screen = { ...screen, ...fields }));
  }
  function stopMedia() {
    const active = room;
    room = undefined;
    void active?.stop();
    const clip = player;
    player = undefined;
    clip?.stop();
  }
  function clear() {
    stopMedia();
    frame = draft = screen = gestureAt = startedAt = initialGrant = undefined;
    pages = [];
    page = 0;
  }
  function close() {
    if (ended) return;
    ended = true;
    clear();
    // The window gateway revokes the exact id on withdrawal. Never reacquire
    // a new current id as a substitute for the one being closed.
    client.close({ notify: false });
  }
  function complete(outcome) {
    close();
    finish(outcome);
  }
  function change(next) {
    if (ended || next.status === 'idle') return;
    if (next.status === 'closing') {
      closing = true;
      clear();
      show('peerClosing');
      return;
    }
    const same = next.id === frame?.id && next.status === frame?.status;
    if (next.status === 'pending' || next.status === 'unread') {
      if (same) return;
      if (next.status === 'pending' && next.kind !== 'voice')
        return complete({ fault: '邀请不可用' });
      frame = next;
      blockedUntil = Date.now() + 230;
      if (next.kind === 'voice') show('incomingCall', { step: 'choice' });
      else show('incomingLetter', { step: 'incoming', rating: next.preview.rating });
      return;
    }
    if (next.status === 'accepted') {
      if (!client.allowed(next.kind)) return;
      answering = false;
      frame = next;
      if (!same) blockedUntil = Date.now() + 240;
      if (next.kind === 'voice') {
        if (same) return;
        show('incomingCall', { step: 'accepted' });
      } else {
        const last = pages.length;
        pages = pagesOf(next.messages);
        if (!pages.length) return complete({ fault: '来信内容不可用' });
        if (!same) {
          gestureAt = Date.now();
          reading(0);
        } else if (screen?.phase === 'peerLetter' && pages.length !== last) {
          reading(page === last - 1 ? last : page);
        }
      }
      return;
    }
    if (next.status === 'offline' || next.status === 'expired')
      return complete({ fault: next.status === 'expired' ? '本次互动已过期' : '互动连接中断' });
    complete({ declined: next.status === 'declined' && next.kind === 'text' });
  }
  function reading(index) {
    if (!client.allowed('text')) return;
    player?.stop();
    page = Math.max(0, Math.min(index, pages.length - 1));
    const item = pages[page];
    const first = frame.messages[0];
    const actions = [];
    if (page > 0) actions.push('上一页');
    if (page < pages.length - 1) actions.push('下一页');
    if (item.first && first.hasVoice) actions.push('播放原声');
    actions.push('回信', '结束');
    show('peerLetter', {
      item,
      page,
      count: pages.length,
      actions,
      playing: 'idle',
      gesture: item.first ? first.gesture : 'none',
      gestureAt,
    });
  }
  function listen() {
    if (!client.allowed('text') || !pages[page]?.first || !frame.messages[0]?.hasVoice) return;
    if (!player) {
      const id = frame.id,
        clientId = frame.messages[0].clientId;
      player = clipPlayer({
        allowed: () =>
          !ended &&
          screen?.phase === 'peerLetter' &&
          pages[page]?.first &&
          client.allowed('text') &&
          frame.id === id,
        load: (signal) => api('/api/encounter/play', { id, clientId }, { signal, timeout: 5800 }),
        update: (playing) => {
          if (screen?.phase === 'peerLetter') patch({ playing });
        },
      });
    }
    void player.toggle();
  }
  function compose() {
    player?.stop();
    if (!client.allowed('text')) return;
    show('peerReply', { text: draft?.text || '' });
  }
  function edit(text) {
    if (screen?.phase !== 'peerReply' || !client.allowed('text')) return;
    draft = { text };
    patch({ text, tip: '' });
  }
  function review() {
    const text = draft?.text.trim();
    if (!validBody(text)) return patch({ tip: '请写 1 至 200 个字' });
    draft = { text, clientId: crypto.randomUUID() };
    show('peerReview', { pages: pagesOf([{ text, from: 'peer' }]), page: 0 });
  }
  async function send() {
    if (!draft || !client.allowed('text')) return;
    const item = draft;
    show('peerNotice', { title: '正在送出' });
    const sent = await client.send(item.text, item.clientId);
    if (ended || draft !== item || !client.allowed('text')) return;
    if (!sent) {
      show('peerReview', {
        pages: pagesOf([{ text: item.text, from: 'peer' }]),
        page: 0,
        tip: '未确认送达',
      });
      return;
    }
    draft = undefined;
    reading(pages.length - 1);
  }
  function answer(accept) {
    blockedUntil = Date.now() + 320;
    if (!accept) {
      void client.end('decline');
      return;
    }
    answering = true;
    show('peerNotice', { title: '正在确认' });
    void client.accept();
  }
  function join() {
    if (room || !client.allowed('voice')) return;
    const current = (room = roomFactory({
      mode,
      // Microphone denial occurs after issuance and before SDK join. Keep that
      // one grant only for an explicit retry under the same live consent.
      async media(signal) {
        if (initialGrant) return initialGrant;
        const value = await client.media(signal);
        if (room !== current || signal.aborted || !client.allowed('voice')) throw Error('expired');
        if (screen?.step === 'joining') initialGrant = value;
        return value;
      },
      allowed: () => !ended && room === current && client.allowed('voice'),
      onRemoteLeft: () => {
        if (current === room) void client.end();
      },
      update(state) {
        if (room !== current || ended || !client.allowed('voice')) return;
        if (state.phase === 'error') {
          stopMedia();
          if (state.reason === 'permission') {
            blockedUntil = Date.now() + 320;
            show('peerNotice', {
              title: '未获得麦克风权限',
              tip: '轻点重试 · 双击退出',
              retry: 'mic',
            });
          } else complete({ fault: connectionErrors[state.reason] || '语聊连接中断' });
          return;
        }
        if (state.phase === 'local') {
          initialGrant = undefined;
          show('incomingCall', { step: 'local', mode: 'local' });
          return;
        }
        if (state.phase !== 'joined') {
          if (screen?.step !== 'joining') show('incomingCall', { step: 'joining' });
          return;
        }
        initialGrant = undefined;
        // A successful local publish proves nothing about the other microphone.
        if (!state.subscribed) {
          show('peerNotice', {
            title: '已加入 · 等待对方',
            tip: state.muted ? '已静音 · 双击挂断' : '麦克风已开 · 双击挂断',
            connected: true,
          });
          return;
        }
        startedAt ??= Date.now();
        show('incomingCall', {
          step: 'talk',
          at: startedAt,
          muted: state.muted,
          blocked: state.blocked,
        });
      },
    }));
    void current.join();
  }
  function press(code) {
    if (ended || !screen || closing) return;
    const { phase, step, cursor } = screen;
    const back = code === 'Backspace',
      tap = code === 'Enter';
    const direction = ['ArrowUp', 'ArrowLeft'].includes(code) ? -1 : 1;
    if (tap && Date.now() < blockedUntil) return;
    if (tap) blockedUntil = Date.now() + 210;
    if (phase === 'incomingLetter' || (phase === 'incomingCall' && step === 'choice')) {
      const mail = phase === 'incomingLetter';
      if (back) {
        if (mail) show('incomingLetter', { step: 'badge', rating: screen.rating });
        else show('peerFolded', { kind: 'voice' });
      } else if (step === 'choice') {
        if (tap) answer(cursor === 0);
        else patch({ cursor: 1 - cursor });
      } else if (tap) show('incomingLetter', { step: 'choice', rating: screen.rating });
      return;
    }
    if (phase === 'peerFolded') {
      if (tap && screen.kind === 'voice') show('incomingCall', { step: 'choice' });
      else if (tap) reading(page);
      else if (back) void client.end();
      return;
    }
    if (phase === 'peerLetter') {
      if (back) {
        player?.stop();
        show('peerFolded', { kind: 'text' });
      } else if (['ArrowLeft', 'ArrowRight'].includes(code)) reading(page + direction);
      else if (!tap)
        patch({ cursor: (cursor + direction + screen.actions.length) % screen.actions.length });
      else {
        const selected = screen.actions[cursor];
        if (selected === '播放原声') listen();
        else if (selected === '回信') compose();
        else if (selected === '结束') void client.end();
        else reading(page + (selected === '下一页' ? 1 : -1));
      }
      return;
    }
    if (phase === 'peerReply') {
      if (back) {
        draft = undefined;
        reading(page);
      } else if (tap) review();
      return;
    }
    if (phase === 'peerReview') {
      if (back) compose();
      else if (!tap)
        patch({ page: Math.max(0, Math.min(screen.pages.length - 1, screen.page + direction)) });
      else if (screen.page < screen.pages.length - 1) patch({ page: screen.page + 1 });
      else void send();
      return;
    }
    if (back) void client.end();
    else if (tap && (step === 'accepted' || screen.retry === 'mic')) join();
    else if (tap && screen.blocked) room?.play();
    else if (tap && (step === 'talk' || screen.connected)) void room?.mute();
  }
  return {
    start: () => client.start(),
    press,
    edit,
    close,
    view: () => screen,
    // Once an invitation exists its own heartbeat carries the terminal reason.
    // Do not let a concurrent empty nearby result mask expiry as a normal exit.
    hasInteraction: () => closing || answering || !!frame,
  };
}

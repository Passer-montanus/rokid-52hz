import {
  api,
  feedback,
  mode,
  screen,
  actions,
  options,
  hint,
  button,
  el,
  input,
  scene,
  status,
} from './controls.mjs';
import { receiver, validBody } from './conversation.mjs';
import { voiceRoom } from './rtc.mjs';
import { callBadge, illustration } from './invitation.mjs';
import { reader } from './reader.mjs';

const outcomes = {
  idle: '等待来信或语聊',
  declined: '已婉拒邀请',
  cancelled: '对方已撤回',
  ended: '互动已结束',
  expired: '本轮已过期',
  offline: '连接已中断',
  closing: '正在结束',
  closed: '已退出',
};
const errors = {
  sdk: 'Web RTC 组件不可用',
  permission: '未获得麦克风权限',
  grant: '语音许可不可用',
  connection: '语音连接已中断',
  subscription: '无法接收对方声音',
  publish: '无法发布声音',
  timeout: '加入超时',
};
const local = mode === 'local';
const foreground = local ? (await import('./foreground.mjs')).foreground : null;

export function peer(_exit, personalPanel) {
  let room,
    personal,
    art,
    removeKeys,
    mail,
    appFocus,
    actionDelay,
    tick,
    view,
    reading,
    draft,
    editing,
    asleep = false,
    foldTask,
    enabled = false,
    inboxView,
    permission;
  const client = receiver({ mode, api, change, listening: () => enabled && !asleep && !inboxView });
  const apps = local ? foreground() : null;
  const control = button('检查接收状态', () => void receiving(!enabled), 'permission', 'receiving');
  control.setAttribute('role', 'switch');
  const inkButton = button('Ink 收件页', () => void switchInbox(), 'link', 'app-ink');
  function tabAccess(allowed) {
    apps?.enable(allowed);
    inkButton.disabled = !allowed;
  }
  function rememberFocus(target) {
    if (target?.closest?.('.foreground,.apps')) appFocus = target;
  }
  function background() {
    tabAccess(true);
    if (apps) apps.show();
    else if (!view) scene('正在检查接收状态', '开启接收不会自动定位或开麦', 'peer-waiting');
    else
      scene(
        enabled ? '等候来信与语聊' : '接收配对已关闭',
        enabled ? '点开信封或耳机后，再决定是否接受' : '开启接收不会自动定位或开麦',
        'peer-waiting',
      );
    if (appFocus?.isConnected && document.hasFocus() && !appFocus.closest('[hidden]')) {
      appFocus.focus({ preventScroll: true });
    }
    appFocus = undefined;
  }
  const time = el('span', '', 'timer');
  function clearArt() {
    removeKeys?.();
    removeKeys = undefined;
    art?.close();
    art = undefined;
    clearTimeout(actionDelay);
    mail?.remove();
    mail = undefined;
  }
  function clear() {
    clearTimeout(foldTask);
    clearArt();
    reading?.close();
    reading = undefined;
    clearInterval(tick);
    time.hidden = true;
    void room?.stop();
    room = draft = editing = undefined;
    actions.replaceChildren();
    hint.textContent = '';
  }
  function countdown() {
    time.hidden = false;
    const paint = () => {
      time.textContent =
        '剩余 ' + Math.max(0, Math.ceil((view.expiresAt - Date.now()) / 1000)) + ' 秒';
    };
    clearInterval(tick);
    paint();
    tick = setInterval(paint, 500);
  }
  function change(next) {
    // A presence refresh (including a higher service revision) never
    // opens, folds or restarts the animation of the same notification.
    if (
      view?.id === next.id &&
      view?.status === next.status &&
      (next.status === 'pending' || next.status === 'unread')
    ) {
      view = next;
      return;
    }
    if (
      next.status === 'accepted' &&
      next.kind === 'text' &&
      view?.status === 'accepted' &&
      view.id === next.id &&
      reading
    ) {
      view = next;
      reading.update(next.messages);
      return;
    }
    // A decline seals the view synchronously. The network request and visual
    // are independent. A failure, a new letter or leaving cancels the visual.
    if (view?.diving && next.status === 'declined' && next.kind === 'text') {
      view = next;
      return;
    }
    const origin = art?.elapsed?.();
    const waiting = view?.status === 'pending' && view.kind === 'voice';
    clear();
    view = next;
    if (next.status === 'unread' || (next.status === 'pending' && next.kind === 'voice'))
      return notify(true);
    tabAccess(false);
    if (next.diving) {
      status('diving', '');
      const canvas = el('div', undefined, 'diving');
      screen.replaceChildren(canvas);
      art = illustration(canvas, 'decline', {
        origin,
        done: () => {
          art = undefined;
          if (view === next) view = { status: 'closing' };
          status(view.status, '');
          background();
        },
      });
      return;
    }
    if (next.status === 'pending') {
      // Legacy text handshakes remain a service compatibility test only.
      status('legacy', '旧版文字邀请');
      actions.append(button('关闭旧版邀请', () => client.end(), '', 'dismiss'));
      hint.textContent = '请对方在新版中直接写信';
      return;
    }
    if (next.status === 'accepted')
      return next.kind === 'text' ? chat() : voice({ phase: 'ready' });
    const offline = next.status === 'offline' || next.status === 'expired';
    const label =
      next.status === 'declined' && next.kind === 'text' ? '' : outcomes[next.status] || '';
    status(next.status, label);
    if (offline && !waiting) scene(label, '重新连接后，只接收新的互动');
    else background();
    if (offline) actions.append(button('重新连接', restart, 'primary', 'reconnect'));
    if (offline) {
      control.disabled = true;
      if (!local) stopViews();
    }
    hint.textContent = offline
      ? '本端已停止轮询和播放'
      : enabled
        ? '点开小信查看选项，同意后可看原话'
        : local
          ? '接收由本端独立决定，切换模拟应用不会更改'
          : '接收和定位需要分别开启';
  }
  function warning() {
    const tag = el('span', undefined, 'caution');
    const mark = el('i', undefined, 'triangle');
    mark.setAttribute('aria-hidden', 'true');
    tag.append(mark, el('span', '可能冒犯'));
    return tag;
  }
  function notify(first) {
    const voice = view?.status === 'pending' && view.kind === 'voice';
    if (!voice && view?.status !== 'unread') return;
    clearArt();
    background();
    clearInterval(tick);
    time.hidden = true;
    clearTimeout(foldTask);
    const caution = !voice && view.preview.rating === 'caution';
    status(view.status, '');
    // No display name, gesture or attachment flag crosses the passive
    // notification boundary. A poll never creates another entrance.
    const badge = button(
      '',
      () => {
        if (mail === surface) decision();
      },
      voice ? '' : 'badge',
      voice ? 'call-badge' : 'unfold',
    );
    const surface = (mail = voice ? el('div', undefined, 'incoming') : badge);
    badge.onpointerdown = () => rememberFocus(document.activeElement);
    badge.onfocus = (event) => rememberFocus(event.relatedTarget);
    badge.onkeydown = (event) => {
      if (event.repeat && ['Enter', ' '].includes(event.key)) event.preventDefault();
    };
    actions.replaceChildren();
    if (voice) {
      badge.setAttribute('aria-label', '查看语聊邀请');
      surface.append(badge);
      screen.append(surface);
      art = callBadge(surface, !first);
      hint.textContent = '';
      return;
    }
    badge.setAttribute('aria-label', caution ? '未读来信 · 可能冒犯' : '未读来信');
    badge.append(el('i', undefined, 'envelope'));
    if (caution) badge.append(warning());
    badge.append(el('b', undefined, 'dot'));
    if (first) {
      badge.classList.add('arrival');
      foldTask = setTimeout(() => {
        if (mail === badge) badge.classList.remove('arrival');
      }, 4000);
    }
    screen.append(badge);
    hint.textContent = '点开小信，只看选项。同意后才能看原话。';
  }
  function decision() {
    clearTimeout(foldTask);
    rememberFocus(document.activeElement);
    clearArt();
    tabAccess(false);
    const text = view.kind === 'text';
    status(view.status, '');
    const card = (mail = el('section', undefined, text ? 'letter' : 'invitation'));
    card.setAttribute('aria-label', text ? '鲸遇来信' : '语聊邀请');
    const info = el('div', undefined, 'offer');
    const heading = el('div', undefined, 'byline');
    heading.append(el('h3', view.from));
    if (text && view.preview.rating === 'caution') heading.append(warning());
    const choices = el('div', undefined, 'choice');
    // Retain keyboard focus on refusal during the opening guard. A repeated
    // event that opened the headphones must not resolve the invitation.
    const chosen = () => mail === card && !choices.hasAttribute('aria-disabled');
    const retreat = () => {
      if (!chosen() || decline.disabled) return;
      void client.end('decline');
    };
    const decline = button(text ? '拒收' : '拒绝', retreat, '', 'decline');
    const accept = button(
      text ? '同意' : '同意语聊',
      async () => {
        if (!chosen() || accept.disabled) return;
        accept.disabled = decline.disabled = true;
        fold.disabled = true;
        accept.textContent = '确认中';
        await client.accept();
      },
      '',
      'accept',
    );
    const fold = button(
      '×',
      () => {
        if (mail === card && !fold.disabled) notify(false);
      },
      '',
      'fold',
    );
    fold.setAttribute('aria-label', '收起');
    card.append(fold);
    if (!text) {
      choices.setAttribute('aria-disabled', 'true');
      actionDelay = setTimeout(() => {
        if (mail === card) choices.removeAttribute('aria-disabled');
      }, 240);
    }
    function highlight(active) {
      for (const item of [accept, decline]) item.classList.toggle('selected', item === active);
    }
    for (const item of [accept, decline]) item.onfocus = () => highlight(item);
    highlight(decline);
    choices.append(decline, accept);
    info.append(heading, el('p', text ? '同意后看原话' : '语聊邀请 · 未开麦'), choices);
    card.append(info);
    screen.replaceChildren(card);
    art = illustration(card, view.kind);
    countdown();
    // The passive badge never grabs focus. Only an explicit opening selects
    // the safe choice. Native buttons handle Enter, Space and tab traversal.
    decline.focus({ preventScroll: true });
    const keydown = (event) => {
      if (mail !== card || accept.disabled || event.altKey || event.metaKey || event.ctrlKey)
        return;
      if (event.repeat && ['Enter', ' '].includes(event.key)) {
        event.preventDefault();
        return;
      }
      if (['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'].includes(event.key)) {
        event.preventDefault();
        (['ArrowLeft', 'ArrowUp'].includes(event.key) ? decline : accept).focus({
          preventScroll: true,
        });
      } else if (event.key === 'Escape') {
        event.preventDefault();
        fold.click();
      }
    };
    document.addEventListener('keydown', keydown);
    removeKeys = () => document.removeEventListener('keydown', keydown);
    hint.textContent = text ? '方向键切换，回车确认，Esc 收起' : '同意后仍需主动加入';
  }
  function chat() {
    status('text', '文字聊天');
    reading = reader(view, (id) => view?.id === id && client.allowed('text'));
    countdown();
    compose();
  }
  function compose() {
    if (!client.allowed('text')) return;
    const end = button('结束', () => client.end(), 'danger', 'end');
    const field = input('输入回复，最多 200 字', preview);
    editing = field;
    field.value = draft?.text || '';
    actions.replaceChildren(field, button('预览', preview, 'primary', 'preview'), end);
    hint.textContent = '确认后才会发送，结束后双方清空正文';
    function preview() {
      if (!client.allowed('text') || field !== editing) return;
      if (!validBody(field.value)) {
        feedback('请输入单行文字，最多 200 个字符');
        return;
      }
      const text = field.value;
      if (draft?.text !== text) draft = { text, id: crypto.randomUUID() };
      const item = draft;
      const confirm = button(
        '确认发送',
        async () => {
          if (draft !== item || confirm.disabled) return;
          confirm.disabled = edit.disabled = true;
          hint.textContent = '等待本轮确认';
          const ok = await client.send(item.text, item.id);
          if (item !== draft || !client.allowed('text')) return;
          if (ok) {
            draft = undefined;
            compose();
            editing?.focus();
          } else {
            confirm.disabled = edit.disabled = false;
            feedback('未确认发送，请检查内容或结束本轮');
          }
        },
        'primary',
        'confirm',
      );
      const edit = button('修改', compose);
      editing = undefined;
      actions.replaceChildren(el('p', text, 'draft'), edit, confirm, end);
      hint.textContent = '核对文字后发送';
    }
  }
  function voice(state) {
    if (!client.allowed('voice')) return;
    clearArt();
    const active = state.phase === 'local' || state.phase === 'joined';
    const joining = state.phase === 'joining';
    const failed = state.phase === 'error';
    status(active ? 'room' : failed ? 'error' : 'approved', '');
    const title = failed
      ? errors[state.reason] || '加入失败'
      : joining
        ? '正在加入'
        : active
          ? state.muted
            ? '已静音'
            : local
              ? '语聊中'
              : state.subscribed
                ? '已订阅对方音轨'
                : '本端已发布音轨'
          : '已同意语聊';
    const tip = local
      ? ''
      : active
        ? state.blocked
          ? '浏览器暂停了播放'
          : state.subscribed
            ? '请双方确认听感'
            : '等待对方发布声音'
        : failed
          ? '检查权限后可重试'
          : '加入后请求麦克风权限';
    const card = (mail = el('section', undefined, 'call'));
    const info = el('div', undefined, 'offer');
    info.append(el('h3', title));
    if (tip) info.append(el('p', tip));
    const choices = el('div', undefined, 'choice');
    if (active) {
      choices.append(button(state.muted ? '取消静音' : '静音', () => room?.mute(), '', 'mute'));
      if (state.blocked) choices.append(button('恢复播放', () => room?.play(), '', 'play'));
    } else if (!joining) {
      const join = button(
        failed ? '重试' : local ? '加入语聊' : '加入并开麦',
        () => {
          if (mail !== card || join.disabled || !client.allowed('voice')) return;
          void room?.stop();
          room = voiceRoom({
            mode,
            media: client.media,
            allowed: () => client.allowed('voice'),
            update: voice,
          });
          void room.join();
        },
        'selected',
        'join',
      );
      // A rapid second click on consent must not start media.
      choices.append(join);
    }
    choices.append(button('挂断', () => client.end(), '', 'hangup'));
    if (state.phase === 'ready') {
      for (const item of choices.children) item.disabled = true;
      actionDelay = setTimeout(() => {
        if (mail === card) for (const item of choices.children) item.disabled = false;
      }, 300);
    }
    info.append(choices);
    card.append(info);
    screen.replaceChildren(card);
    art = illustration(card, 'voice');
    countdown();
    hint.textContent = local
      ? '仅演示房间操作，任一端都可挂断'
      : state.muted
        ? '已停止本端麦克风采集'
        : '入房和订阅均不能证明对方听见了声音';
  }
  async function receiving(wanted) {
    if (asleep || inboxView || permission) return;
    const job = (permission = new AbortController());
    control.disabled = inkButton.disabled = true;
    control.textContent = wanted === false ? '正在关闭' : wanted === true ? '正在开启' : '正在检查';
    // A late poll must not redraw the old invitation while "off" is in
    // flight. Already accepted conversations still require their own exit.
    if (wanted === false && view?.status !== 'accepted') {
      enabled = false;
      client.close({ status: 'idle', notify: false });
      inkButton.disabled = true;
    }
    if (!local && wanted === false) personal?.withdraw();
    try {
      const result = await api(
        '/api/encounter/receiving',
        wanted === undefined ? undefined : { enabled: wanted },
        { signal: job.signal, timeout: 4200 },
      );
      if (job !== permission || asleep || inboxView) return;
      if (
        typeof result.enabled !== 'boolean' ||
        (wanted !== undefined && result.enabled !== wanted)
      )
        throw Error('receiving_unconfirmed');
      enabled = result.enabled;
      control.textContent = enabled ? '接收配对已开启' : '开启接收配对';
      control.setAttribute('aria-checked', String(enabled));
      control.title = enabled
        ? '关闭接收配对，清除未读来信与未决邀请'
        : '允许预绑定的另一端发来信件和语聊邀请';
      control.disabled = false;
      if (view?.status !== 'accepted') {
        if (enabled) client.start();
        else change({ status: 'idle' });
      }
    } catch {
      if (job !== permission) return;
      control.textContent = '接收状态未确认';
      control.removeAttribute('aria-checked');
      disconnect();
    } finally {
      if (job === permission) permission = undefined;
    }
  }
  function stopViews() {
    personal?.close();
    personal = undefined;
    permission?.abort();
    permission = undefined;
    inboxView?.close();
    inboxView = undefined;
  }
  function restart() {
    stopViews();
    asleep = false;
    status('boot', '重新连接');
    open();
  }
  async function switchInbox() {
    if (asleep || permission || inboxView || inkButton.disabled || !local) return;
    client.close({ notify: false });
    clear();
    const ticket = (inboxView = { close() {} });
    try {
      const { inbox } = await import('./inbox.mjs');
      if (inboxView !== ticket) return;
      inboxView = inbox(restart);
      await inboxView.open();
    } catch {
      if (ticket === inboxView) restart();
    }
  }
  function disconnect() {
    if (asleep) return;
    asleep = true;
    stopViews();
    control.disabled = true;
    client.close({ status: 'offline' });
  }
  function open() {
    const bar = el('div', undefined, 'line');
    bar.append(control);
    time.hidden = true;
    bar.append(time);
    if (local) bar.append(button('模拟断网', disconnect, 'link', 'disconnect'));
    options.replaceChildren(bar);
    if (local) {
      const toolbar = el('div', undefined, 'toolbar');
      toolbar.append(apps.row);
      if (document.documentElement.dataset.ink === 'yes') toolbar.append(inkButton);
      options.append(toolbar);
    }
    if (!local) {
      personal = personalPanel(options);
      options.append(
        el('p', '仅限预绑定眼镜。同意语聊后，仍须主动加入才会请求麦克风。', 'metadata'),
      );
    }
    view = undefined;
    background();
    void receiving();
  }
  return {
    open,
    offline: disconnect,
    resize() {
      if (inboxView?.open) void inboxView.open();
      else art?.resize?.();
    },
    suspend: disconnect,
    close() {
      asleep = true;
      stopViews();
      client.close();
      clear();
      view = undefined;
    },
  };
}

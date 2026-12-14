// The display consumes only the seven-field AI peer snapshot. A read never
// carries a command, requests permission, or joins either media channel.
const labels = {
  loading: ['正在连接', '正在查看状态', '正在读取小屿的接收状态。'],
  hidden: ['画面已隐藏', '已暂停显示', '返回此窗口后重新查看。'],
  offline: ['连接中断', '正在重新连接', '暂时无法读取状态，稍后自动重试。'],
  switching: ['正在确认', '切换接收中', '请等待小屿确认接收状态。'],
  off: ['接收已关闭', '小屿休息中', '开启自动接收后，小屿会回复来信、接听语聊。'],
  idle: ['自动接收中', '小屿在线', '等待来自眼镜的文字或语聊邀请。'],
  unread: ['收到来信', '新来信', '小屿确认接收后，才会显示原文。'],
  writing: ['文字对话', '小屿正在回信', '本轮来信已接收，正在准备回复。'],
  text: ['文字对话', '来信与回信', '在眼镜上可以继续回复小屿。'],
  invited: ['收到邀请', '收到语聊邀请', '小屿将自动接听本次邀请。'],
  joining: ['正在连接', '正在加入语聊', '佩戴者仍需在眼镜上主动加入。'],
  voice: ['实时语聊', '语聊中', '小屿通过声网与眼镜对话。'],
  ended: ['自动接收中', '本轮已结束', '本次对话已清空，可以重新发起同频。'],
  error: ['互动异常', '本轮未完成', '请确认接收状态，再从眼镜重新发起。'],
};

const byId = (id) => document.getElementById(id);
const control = byId('switch');
const history = byId('history');
const countdown = byId('countdown');
function setText(id, text) {
  const target = byId(id);
  if (target.textContent !== text) target.textContent = text;
}

function renderRows(rows) {
  let changed = false;
  // Preserve selection and scroll position across identical polls. Keep no
  // transcript cache once the DOM is cleared.
  while (history.childElementCount > rows.length) {
    history.lastElementChild.remove();
    changed = true;
  }
  for (const [index, { role, text }] of rows.entries()) {
    const old = history.children[index];
    if (old?.dataset.role === role && old.lastElementChild.textContent === text) continue;
    const row = document.createElement('div');
    row.className = 'turn ' + role;
    row.dataset.role = role;
    const speaker = document.createElement('strong');
    speaker.textContent = role === 'peer' ? 'AI 小屿' : '佩戴者';
    const line = document.createElement('p');
    line.dir = 'auto';
    line.textContent = text;
    row.append(speaker, line);
    if (old) old.replaceWith(row);
    else history.append(row);
    changed = true;
  }
  if (changed) history.scrollTop = history.scrollHeight;
}

function direction(name, active) {
  const target = byId(name);
  target.parentElement.dataset.active = String(active);
  target.textContent = active ? '检测到声音' : '暂无音频活动';
}

function paint(phase, state, message) {
  const [connection, title, detail] = labels[phase];
  const enabled = state?.enabled === true;
  const isVoice = ['invited', 'joining', 'voice'].includes(phase);
  const isText = ['unread', 'writing', 'text'].includes(phase);
  const talking = phase === 'voice';
  const waiting = byId('waiting');
  const notice = byId('notice');
  document.body.dataset.phase = phase;
  document.body.dataset.connected = String(enabled && phase !== 'error');
  setText('connection', connection);
  setText('phase', title);
  setText('detail', detail);
  control.disabled = !state;
  control.setAttribute('aria-checked', String(enabled));
  byId('toggle-state').textContent = !state ? '未确认' : enabled ? '已开启' : '已关闭';
  notice.hidden = !message;
  setText('notice', message || '');
  byId('guide').hidden = isVoice || isText;
  byId('guide-title').textContent = enabled
    ? '等待眼镜发起同频'
    : phase === 'off'
      ? '自动接收已关闭'
      : '同频演示';
  byId('instruction').textContent =
    phase === 'off'
      ? '请先开启上方的自动接收，再在眼镜上选择「同频演示」。'
      : enabled
        ? '在眼镜上选择「同频演示」，配对成功后选择一种互动。'
        : '小屿只参与单人演示，当前画面没有会话内容。';
  byId('session').hidden = !(isVoice || isText);
  // The peer's public projection carries no model configuration. A new
  // selection applies to future conversations, never relabel a live turn.
  const route = isVoice ? 'voice-route' : isText ? 'text-route' : null;
  setText('channel', route ? byId(route).textContent : '');
  byId('activity').hidden = !talking;
  direction('incoming', talking && state.incoming);
  direction('outgoing', talking && state.outgoing);
  const rows = talking ? state.captions : ['writing', 'text'].includes(phase) ? state.messages : [];
  waiting.textContent =
    {
      unread: '等待小屿确认接收…',
      writing: '小屿正在输入…',
      invited: '等待小屿接听…',
      joining: '双方加入后开始语聊…',
      voice: rows.length ? '' : '等待本轮语聊字幕…',
      text: rows.length ? '' : '等待本轮文字…',
    }[phase] ?? '';
  waiting.hidden = !waiting.textContent;
  history.setAttribute('aria-label', isVoice ? '本轮语聊字幕' : '本轮文字');
  renderRows(rows);
}

function mountAiPeerPanel(request) {
  const interval = 750;
  let sequence = 0,
    active = false,
    enabled,
    pending,
    poll,
    expiry,
    freshness,
    clock;
  let warning = '';

  function stopDisplayTimers() {
    clearTimeout(expiry);
    clearTimeout(freshness);
    clearInterval(clock);
  }
  function cancel() {
    sequence++;
    clearTimeout(poll);
    stopDisplayTimers();
    pending?.abort();
    pending = undefined;
  }
  function clear(phase) {
    stopDisplayTimers();
    countdown.textContent = '';
    countdown.hidden = true;
    enabled = undefined;
    paint(phase, null, warning);
  }
  function show(state) {
    stopDisplayTimers();
    enabled = state.enabled;
    const end = state.expiresAt;
    const expired = end !== null && Date.now() >= end;
    const phase = state.phase === 'error' ? 'error' : !enabled ? 'off' : expired ? 'ended' : state.phase;
    paint(phase, state, warning);
    countdown.textContent = '';
    countdown.hidden = true;
    if (
      end !== null &&
      !expired &&
      ['unread', 'writing', 'text', 'invited', 'joining', 'voice'].includes(phase)
    ) {
      const tick = () => {
        countdown.textContent = '剩余 ' + Math.max(0, Math.ceil((end - Date.now()) / 1000)) + ' 秒';
      };
      tick();
      countdown.hidden = false;
      clock = setInterval(tick, 250);
      expiry = setTimeout(
        () => {
          cancel();
          show({ enabled, phase: 'ended', expiresAt: null });
          poll = setTimeout(refresh, interval);
        },
        Math.max(0, end - Date.now()),
      );
    }
    // A stalled read cannot keep the previous turn on the projector. Retire
    // its generation, even if the transport later ignores cancellation.
    freshness = setTimeout(() => {
      cancel();
      clear('offline');
      void refresh();
    }, interval * 2);
  }
  async function refresh(wanted) {
    if (!active) return;
    if (document.hidden || !document.hasFocus()) return suspend();
    const changing = typeof wanted === 'boolean';
    const ticket = ++sequence;
    const started = performance.now();
    const controller = (pending = new AbortController());
    const timeout = changing ? 5500 : 1400;
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const state = await request(wanted, controller.signal);
      if (!active || ticket !== sequence) return;
      if (document.hidden || !document.hasFocus()) return suspend();
      if (
        controller.signal.aborted ||
        performance.now() - started >= timeout ||
        (changing && state.enabled !== wanted)
      )
        throw Error();
      show(state);
    } catch {
      if (ticket !== sequence || !active) return;
      if (changing) warning = '接收开关未获确认。请核对当前状态后重试。';
      clear('offline');
    } finally {
      clearTimeout(timer);
      if (ticket === sequence && active) {
        pending = undefined;
        poll = setTimeout(refresh, Math.max(0, interval - (performance.now() - started)));
      }
    }
  }
  control.addEventListener('click', () => {
    if (!active || control.disabled || enabled === undefined) return;
    const wanted = !enabled;
    cancel();
    warning = '';
    clear('switching');
    void refresh(wanted);
  });
  function suspend() {
    active = false;
    cancel();
    warning = '';
    clear('hidden');
  }
  function resume() {
    if (active || document.hidden || !document.hasFocus()) return;
    active = true;
    clear('loading');
    void refresh();
  }
  window.addEventListener('blur', suspend);
  window.addEventListener('pagehide', suspend);
  window.addEventListener('pageshow', resume);
  window.addEventListener('focus', resume);
  document.addEventListener('visibilitychange', () => (document.hidden ? suspend() : resume()));
  if (document.hidden || !document.hasFocus()) suspend();
  else resume();
  return () => {
    if (!active) return;
    cancel();
    warning = '';
    clear('loading');
    void refresh();
  };
}

const proof = document.querySelector('meta[name="jingyu-panel"]')?.content;
if (proof) {
  mountAiPeerPanel(async (wanted, signal) => {
    const write = typeof wanted === 'boolean';
    const response = await fetch(write ? '/api/enabled' : '/api/state', {
      method: write ? 'POST' : 'GET',
      mode: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      credentials: 'omit',
      headers: { 'X-Jingyu-Panel': proof, ...(write ? { 'Content-Type': 'application/json' } : {}) },
      body: write ? JSON.stringify({ enabled: wanted }) : undefined,
      signal,
    });
    if (!response.ok) throw Error('unconfirmed');
    return response.json();
  });
}

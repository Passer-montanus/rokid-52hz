// Isolated, in-memory peer for the lens preview. The switch is off at boot.
// Shortcuts replay a deliberate enable, then inject an already checked fixture.
const inboxScenes = [
  ['inbox', '接收开关'],
  ['plain', '普通小信'],
  ['warning', '警示小信'],
  ['folded', '收起后'],
  ['decision', '拒收或同意'],
  ['letter', '拍一拍'],
  ['strokeLetter', '摸一摸'],
  ['noGesture', '无动作'],
  ['dive', '拒收归海'],
  ['ring', '耳机轻闪'],
  ['stillRing', '耳机静留'],
  ['callDecision', '点开耳机'],
];
const inboxNames = {
  diving: '收信',
  off: '接收已关',
  idle: '等候来信',
  preview: '新来信',
  badge: '未读',
  switch: '接收设置',
  decision: '选择',
  letter: '原话',
  opening: '打开收件页',
  answering: '确认中',
  saving: '保存中',
  approved: '已同意语聊',
  room: '模拟语聊',
  expired: '已过期',
  offline: '连接中断',
  hidden: '已退出',
};
const inboxHelp = {
  diving: ' ',
  off: '独立接收页默认关闭。轻点开启模拟接收，再试投一封信。',
  idle: '接收已开。可模拟来信或语聊邀请，轻点关闭接收。',
  preview: '轻点查看可选操作，滑动管理接收。4 秒后收起，仍可轻点查看。',
  badge: '轻点查看，滑动管理接收。未读期间不会显示原话或播放声音。',
  switch: '轻点关闭接收并清除未决消息，双击返回。',
  decision: '上下滑动选择。轻点确认，双击只收起，默认不会同意。',
  letter: '仅首条附有合成样音，开启声音后轻点播放。',
  approved: '已同意语聊，仍需主动加入。模拟中不使用麦克风。',
  room: '仅演示本地加入状态。双击结束。',
  hidden: '这次查看已结束。重新打开会再次读取开关和当前状态。',
};
function receiverDemo() {
  let enabled = false,
    rev = 0,
    serial = 0,
    frame = { status: 'idle', revision: 0, messages: [] };
  let playback, release;
  const fake = { receiver: true, commands: [], plays: 0, enabled: () => enabled };
  const snapshot = () => ({ ...frame, messages: frame.messages.map((m) => ({ ...m })) });
  function retire(status) {
    release = null;
    frame = { id: frame.id, status, revision: ++rev, messages: [] };
  }
  const api = {
    async receiving(next) {
      if (next !== undefined) {
        enabled = next;
        if (!enabled && frame.status !== 'accepted') retire('ended');
      }
      return { enabled };
    },
    async read() {
      if (frame.expiresAt && clock.now() >= frame.expiresAt) retire('expired');
      return snapshot();
    },
    async command(action, id) {
      if (!frame.id || id !== frame.id) throw Error('expired');
      fake.commands.push(action);
      if (action === 'accept' && enabled && ['pending', 'unread'].includes(frame.status)) {
        const { preview, ...prior } = frame;
        const first = frame.kind === 'text' ? [release] : [];
        release = null;
        frame = {
          ...prior,
          status: 'accepted',
          revision: ++rev,
          messages: first,
          expiresAt: clock.now() + 90000,
        };
      } else if (action === 'decline' || action === 'end')
        retire(action === 'decline' ? 'declined' : 'ended');
      else throw Error('expired');
      return snapshot();
    },
    async play(id, clientId, signal) {
      if (
        signal.aborted ||
        frame.id !== id ||
        frame.status !== 'accepted' ||
        !frame.messages[0]?.hasVoice ||
        frame.messages[0].clientId !== clientId
      )
        throw Error('expired');
      fake.plays++;
      return exampleClip();
    },
  };
  fake.arrive = async (rating, gesture = 'pat') => {
    if (!enabled || ['accepted', 'unread', 'pending'].includes(frame.status)) return;
    const text = rating !== 'voice';
    release = text
      ? {
          text: rating === 'caution' ? letters.caution : letters.typed,
          gesture,
          clientId: 'first',
          from: 'sender',
          hasVoice: true,
        }
      : null;
    frame = {
      id: 'example-' + ++serial,
      from: '小鲸07AC',
      revision: ++rev,
      kind: text ? 'text' : 'voice',
      mode: 'local',
      status: text ? 'unread' : 'pending',
      messages: [],
      ...(text ? { preview: { rating } } : {}),
      expiresAt: clock.now() + (text ? 90000 : 30000),
    };
    await advance(900);
  };
  fake.withdraw = async () => {
    retire('cancelled');
    await advance(900);
  };
  fake.reply = async () => {
    if (frame.status === 'accepted' && frame.kind === 'text' && frame.messages.length < 40) {
      frame.messages.push({ clientId: 'reply-' + rev, from: 'peer', text: '谢谢你写信给我。' });
      frame.revision = ++rev;
      await advance(900);
    }
  };
  fake.silence = () => {
    playback?.stop();
    playback = null;
  };
  fake.discard = () => {
    fake.silence();
    retire('ended');
  };
  function sample(bytes, events) {
    if (muted) {
      new Uint8Array(bytes).fill(0);
      events.ended();
      $('note').textContent = '当前静音。先开启声音，再轻点播放合成样音。';
      return;
    }
    const handle = playClip(bytes, events);
    let stopped = false;
    playback = {
      stop() {
        if (stopped) return;
        stopped = true;
        handle.stop();
        events.ended();
      },
    };
    return playback;
  }
  return { api, fake, playClip: sample, synthetic: true };
}
async function replayInbox(name) {
  if (name === 'inbox') return;
  await input(E);
  await fixture.arrive(
    ['ring', 'stillRing', 'callDecision'].includes(name)
      ? 'voice'
      : ['warning', 'folded', 'decision'].includes(name)
        ? 'caution'
        : 'friendly',
    name === 'strokeLetter' ? 'stroke' : name === 'noGesture' ? 'none' : 'pat',
  );
  if (name === 'folded') await advance(lib.inbox.COLLAPSE_MS);
  if (name === 'stillRing') await advance(lib.courier.CALL_FLASH_MS);
  if (name === 'callDecision') await input(E);
  if (['decision', 'letter', 'strokeLetter', 'noGesture', 'dive'].includes(name)) await input(E);
  if (name === 'dive') {
    await input(E);
    return;
  }
  if (['letter', 'strokeLetter', 'noGesture'].includes(name)) {
    await input(D);
    await input(E);
  }
}
function inboxExtras(area, state) {
  const type = state.phase;
  if (type === 'idle') {
    for (const [rating, label] of [
      ['friendly', '模拟普通来信'],
      ['caution', '模拟警示来信'],
      ['voice', '模拟语聊邀请'],
    ])
      buttons(area, label, () => fixture.arrive(rating));
  }
  if (['preview', 'badge', 'decision'].includes(type)) {
    buttons(area, '模拟撤回', () => fixture.withdraw());
    buttons(area, '模拟到期', () => advance(90000));
    if (type === 'preview') {
      if (state.kind === 'voice')
        buttons(area, '等到静留', () => advance(lib.courier.CALL_FLASH_MS));
      else buttons(area, '等到收起', () => advance(lib.inbox.COLLAPSE_MS));
    }
  }
  if (type === 'letter') buttons(area, '模拟我的回复', () => fixture.reply());
  if (type === 'hidden')
    buttons(area, '重新打开', async () => {
      app.open();
      await advance(0);
    });
  if (type === 'idle' || type === 'off') note(area, '仅页内模拟');
}

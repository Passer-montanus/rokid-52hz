// No device, network, media or storage APIs in this file. Even the jumps
// replay real key presses against disposable in-memory ports.
const $ = (id) => document.getElementById(id);
const canvas = $('lens');
const context = canvas.getContext('2d');
const labels = new Map();
// Keep only the reviewer's synthetic selection in this document. Switching
// profiles cannot transfer the choice to the other demonstration account.
const modelStates = new Map();
const profileStates = new Map();
const modes = { solo: '独自使用', personal: '个人心动', nearby: '附近配对', demo: 'AI 小屿' };
const scopes = {
  solo: '没有实时读数或接收者，也能主动问鲸遇。选择问询前保持关麦。',
  personal: '个人提示没有收件人。问询、记录和反馈都会先停摄。快照默认不发给模型。',
  nearby: '附近同频后，只有对方开启接收才可发信和邀请语聊。双方同意后仍须各自加入。',
  demo: 'AI 小屿使用独立的授权入口，切回普通档案即可隐藏。',
};
const chapters = {
  solo: [
    ['solo', '问问鲸遇'],
    ['result', '数据不足'],
    ['data', '我的频率'],
  ],
  personal: [
    ['aim', '个人取景'],
    ['found', '滑动涨潮'],
    ['complete', '心动提示'],
    ['ask', '问问鲸遇'],
    ['record', '记录'],
    ['feedback', '反馈'],
  ],
  nearby: [
    ['found', '滑动涨潮'],
    ['result', '配对成功'],
    ['letter', '写信'],
    ['invite', '语聊邀请'],
    ['ask', '问问鲸遇'],
  ],
  demo: [
    ['result', '与小屿同频'],
    ['letter', '写信'],
    ['reply', '回信示例'],
    ['invite', '语聊邀请'],
    ['ask', '问问鲸遇'],
  ],
};
const issues = {
  solo: [
    ['', '无实时读数'],
    ['mic', '麦克风被拒'],
    ['silent', '未收到原声'],
  ],
  personal: [
    ['', '正常跟随'],
    ['coarse', '定位不准 · 第三帧命中'],
    ['obstructed', '持续遮挡'],
    ['still', '仅支持单拍'],
    ['denied', '定位被拒'],
    ['camera', '相机被拒'],
    ['lost', '跟随中断'],
    ['empty', '连续空结果'],
    ['save', '首次记录失败'],
    ['mic', '麦克风被拒'],
    ['silent', '未收到原声'],
    ['stale', '实时采样过期'],
  ],
  nearby: [
    ['', '双方已开启'],
    ['noContact', '接收信息关闭'],
    ['peerOff', '对方已离线'],
    ['denied', '定位被拒'],
    ['missing', '无个人基线'],
    ['silent', '未收到原声'],
  ],
  demo: [
    ['', '小屿已开启接收'],
    ['noMatch', '未达同频阈值'],
    ['peerOff', '小屿关闭接收'],
    ['noPreference', '未设置偏好'],
  ],
};
const demoHints = {
  choose: '上滑一次选中「遇见小屿」，轻点开始寻找，再往返滑动。不取景、不定位、不开麦。',
  interact: '给 AI 小屿写信需确认送出，语聊邀请不会开麦。',
  compose: '可从问题开始，核对原话后下滑跳过动作，再轻点送出。',
  unread: '已确认送出。AI 小屿同意后才可读原话并回信。',
  text: '滑动翻页，双击退出聊天。',
  pending: '已向 AI 小屿发送邀请，等待时不会开麦，轻点可撤回。',
  approved: 'AI 小屿已同意。本人轻点加入才开麦，双击可退出。',
  room: '正在预览与 AI 小屿的语聊界面。双击挂断，本页不采音。',
  assistant: '正在问鲸遇。小屿无法听到问答，本轮没有快照。',
};
const descriptions = {
  intro: '鲸头朝右，轻点可直接到选择页。',
  story: '读完两句后自动进入偏好选择。',
  welcome: '两秒后进入首页，也可以轻点继续。',
  ready: '轻点开始寻找。上滑查看我的数据，下滑进入设置。',
  choose: '问询和寻找分开。只有选中问询后才开麦，寻找先试定位。',
  options: '取景结束后默认重试。滑动可改选问询，确认才开麦。',
  search: '同一视频源先稳定约 400 毫秒，空结果和遮挡可继续对准。7.6 秒内最多 7 帧，单拍只拍一次。',
  found: '在镜片上往返滑动或交替按 ↑ ↓ 涨潮。轻点不涨潮，双击返回。慢下来时潮水回落。',
  pair: '鲸跃后进入本轮操作。等待中不会打开麦克风。',
  ending: '本轮已清理，小鲸游回首页。',
  personal: '相机已关闭。相遇记录以服务端回执为准，退出不删除已保存的记录。',
  feedback: '只有本人选中并确认后才作标注，标注不等于保存照片。',
  interact: '写信需本人核对，邀请语聊不会开麦。接收关闭时仍可同频。',
  assistant: '浅色是当前问题，亮色是回答。轻点或双击结束问答。',
  recordError: '尚未确认记录成功。轻点重试同一次记录。',
  askError: '权限未获准时已停止会话。双击可回到首页。',
  approved: '对方已同意，仍需本人轻点加入才开麦。',
  pending: '等待中还没开麦，可轻点撤回。',
  room: '本页没有实际音频连接。双击结束本轮。',
  settings: '可改鲸名、本人性别和心动偏好。手动选过性别或清空后，修改偏好会保留你的选择。',
  voiceModel:
    '鲸遇和 AI 小屿共用选择，下次对话生效。MiniMax 仅语音。Gemini Live 仅在个人命中当轮明确说「看看这张快照」后才看图。',
  modelError: '未确认更改。轻点重新读取可用项，或双击返回设置。',
  gender: '选填，也可清空。单独修改不会更改心动偏好。',
  preference: '上下滑动切换，轻点一次保存。不限不会自动推断本人性别。',
  saveError: '保存尚未确认。轻点重试，双击重选。',
  data: '轻点看频率，双击回到首页。',
  frequency: '← 拉长，→ 缩短。也可以直接横向拖动。',
  hidden: '预览已退出。重新打开时会检查是否已经确认偏好。',
};
const names = {
  ready: '首页',
  choose: '独立入口',
  options: '可选操作',
  assistant: '问问鲸遇',
  found: '滑动涨潮',
  personal: '本轮回顾',
  recordError: '记录未确认',
  askError: '语音不可用',
  hidden: '已退出',
};
let mode = 'solo',
  scene,
  locked = false,
  inspecting = false,
  previous = '',
  lastTick = 0;
const replay = () => $('source').value === 'public-replay';
const wearable = () => $('source').value === 'wearable';
function makeButton(parent, text, action, active) {
  const b = document.createElement('button');
  b.textContent = text;
  if (active !== undefined) b.setAttribute('aria-pressed', String(active));
  b.onclick = action;
  parent.append(b);
  return b;
}
function paint() {
  const state = scene.app.view();
  const rows = state.rows?.map((row, i) => ({
    ...row,
    label: labels.get(labelKey(state, i)) || row.label,
  }));
  lib.hud.drawLens(
    context,
    480,
    canvas.height,
    rows ? { ...state, rows } : state,
    scene.clock.now(),
  );
}
function labelKey(state, i) {
  const row = state.rows[i];
  return state.phase + '/' + row.id + '/' + row.label;
}
function sync() {
  const page = scene.app.view();
  if (page.phase !== 'search') inspecting = false;
  const key = [
    mode,
    page.at,
    page.phase,
    page.cursor,
    page.saved,
    page.title,
    page.tip,
    page.attempt,
    page.modelLabel,
    page.canContact,
    page.daysShown,
    page.step,
    inspecting,
  ].join('|');
  if (key === previous) return;
  previous = key;
  layers(page);
  $('screen').textContent =
    page.phase === 'preference'
      ? page.first
        ? '初次引导'
        : '改偏好'
      : names[page.phase] || page.title || '镜片';
  $('summary').textContent =
    (page.demoPeer === 'ai' && demoHints[page.phase]) ||
    (wearable() &&
      page.phase === 'voiceModel' &&
      '两种语音模型都能回答画面文字。另说「看看这张快照」才会把整张图交给 Gemini Live。') ||
    (wearable() &&
      page.phase === 'found' &&
      page.match?.route === 'personal' &&
      '命中位置已固定，相机已关。10 秒内往返滑动完成鲸跃，双击返回。') ||
    descriptions[page.phase] ||
    '按镜片提示操作，双击返回上一级。';
  const actions = $('actions');
  actions.replaceChildren();
  if (page.rows) {
    page.rows.forEach((row, i) => {
      const b = makeButton(actions, '', () => run(() => scene.select(i)), page.cursor === i);
      const label = document.createElement('strong');
      label.textContent = labels.get(labelKey(page, i)) || row.label;
      const detail = document.createElement('small');
      detail.textContent = row.detail || '轻点确认';
      b.append(label, detail);
    });
  } else if (page.phase === 'preference') {
    lib.model.prefNames.forEach((label, i) =>
      makeButton(actions, label, () => run(() => scene.select(i)), page.cursor === i),
    );
    makeButton(actions, page.first ? '双击退出' : '双击返回', () => send('Backspace'));
  } else if (page.phase === 'ready') {
    for (const [name, code] of [
      ['开始寻找', 'Enter'],
      ['我的数据', 'ArrowUp'],
      ['设置', 'ArrowDown'],
    ])
      makeButton(actions, name, () => send(code));
  } else if (page.phase === 'frequency') {
    makeButton(actions, '← 拉长时间', () => send('ArrowLeft'));
    makeButton(actions, '缩短时间 →', () => send('ArrowRight'));
    makeButton(actions, '双击返回', () => send('Backspace'));
  } else if (page.phase === 'found') {
    makeButton(actions, '向上滑', () => send('ArrowUp'));
    makeButton(actions, '向下滑', () => send('ArrowDown'));
    makeButton(actions, '双击返回', () => send('Backspace'));
  } else if (page.phase === 'ending' || page.phase === 'pair') {
    if (page.phase === 'pair') makeButton(actions, '双击返回', () => send('Backspace'));
  } else if (page.phase === 'search' && !page.paused) {
    if (inspecting) {
      $('summary').textContent =
        (page.following === false
          ? '单拍会先留出 1.4 秒对准时间，只拍一次。'
          : '逐帧评审已暂停。' +
            (page.attempt ? '已取 ' + page.attempt + ' 帧。' : '第一帧前先稳定约 400 毫秒。')) +
        ($('issue').value === 'coarse' ? '大致区名只用于个人记录，不参与附近配对。' : '');
      makeButton(actions, page.following === false ? '演示单拍' : '查看下一帧', () =>
        run(() => scene.clock.advance(page.following === false ? 1400 : page.attempt ? 1000 : 400)),
      );
      makeButton(actions, '继续播放', () =>
        run(() => {
          inspecting = false;
        }),
      );
    } else
      makeButton(actions, '暂停评审', () =>
        run(() => {
          inspecting = true;
        }),
      );
    makeButton(actions, '双击返回', () => send('Backspace'));
  } else if (page.phase === 'hidden') makeButton(actions, '重新打开', () => jump('home'));
  else {
    makeButton(actions, page.phase === 'assistant' ? '结束问答' : '轻点确认', () => send('Enter'));
    makeButton(actions, '双击返回', () => send('Backspace'));
  }
  $('edit').hidden = !page.rows || page.phase === 'voiceModel';
  if (page.rows)
    $('word').value = labels.get(labelKey(page, page.cursor)) || page.rows[page.cursor].label;
  const extra = $('extra');
  extra.replaceChildren();
  if (page.phase === 'search' && page.following)
    makeButton(extra, '查看本轮结果', () => run(() => scene.clock.advance(7600)));
  if (page.phase === 'assistant' && page.route && !page.saved)
    makeButton(extra, '演示本人说「记下这次相遇」', () =>
      run(async () => {
        scene.userReceipt();
        await scene.clock.advance(1500);
      }),
    );
  if (page.phase === 'found' && page.following)
    makeButton(extra, '演示失跟', () =>
      run(async () => {
        scene.setIssue('lost');
        await scene.clock.advance(1220);
      }),
    );
  if (page.phase === 'interact' && page.demoPeer === 'ai') {
    makeButton(extra, '小屿关闭接收', () =>
      run(async () => {
        scene.setIssue('peerOff');
        await scene.clock.advance(2300);
      }),
    );
    makeButton(extra, '演示 90 秒到期', () => run(() => scene.clock.advance(90000)));
  } else if (page.phase === 'interact' && wearable()) {
    makeButton(extra, page.canContact ? '关闭接收' : '开启接收', () =>
      run(async () => {
        scene.setReceiving(!page.canContact);
        await scene.clock.advance(1200);
      }),
    );
    makeButton(extra, '对方离线', () =>
      run(async () => {
        scene.setIssue('peerOff');
        await scene.clock.advance(1200);
      }),
    );
  } else if (page.phase === 'interact')
    makeButton(extra, '演示撤回位置', () =>
      run(async () => {
        scene.setIssue('denied');
        await scene.clock.advance(12200);
      }),
    );
  if (['pending', 'unread'].includes(page.phase))
    makeButton(extra, page.demoPeer === 'ai' ? '查看小屿回应' : '演示对方同意', () =>
      run(() => scene.clock.advance(2800)),
    );
  if (page.phase === 'personal' || page.phase === 'assistant' || page.phase === 'found')
    makeButton(extra, '演示断网', () => run(() => scene.app.offline()));
}
async function run(action) {
  if (locked) return;
  locked = true;
  try {
    await action();
    await scene.clock.advance(0);
    sync();
    paint();
  } finally {
    locked = false;
  }
}
function send(code) {
  const phase = scene.app.view().phase;
  if (phase === 'found' || phase === 'pair' || phase === 'ending')
    return run(() => scene.app.press(code));
  return run(() => scene.press(code));
}
function sizes() {
  $('sizes').replaceChildren();
  for (const h of [352, 168])
    makeButton(
      $('sizes'),
      '480 × ' + h,
      () => {
        canvas.height = h;
        sizes();
        paint();
      },
      canvas.height === h,
    );
}
function layers(page) {
  $('layers').replaceChildren();
  const activeChapter =
    {
      ready: 'home',
      preference: page.first ? 'first' : 'preference',
      intro: 'first',
      story: 'first',
      welcome: 'first',
      search: 'aim',
      assistant: page.route ? 'ask' : 'solo',
      personal: page.saved ? 'record' : 'complete',
      found: 'found',
      interact: 'result',
      compose: 'letter',
      text: 'reply',
      pending: 'invite',
    }[page.phase] || page.phase;
  const views =
    mode === 'solo' && replay()
      ? [
          ['solo', '问问鲸遇'],
          ['result', '个人心动'],
        ]
      : chapters[mode].filter(([id]) => id !== 'data');
  const items = [
    ['first', '初次引导'],
    ['home', '首页'],
    ...(!wearable() ? [['choose', '独立入口']] : []),
    ...views.filter(([id]) => id !== 'feedback' || wearable()),
    ['data', '我的数据'],
    ['frequency', '我的频率'],
    ['profile', '我的资料'],
    ['settings', '设置'],
    ['gender', '我的性别'],
    ['preference', '改偏好'],
    ['heartSettings', '心动设置'],
    ['voiceModel', '语音模型'],
  ];
  for (const [id, label] of items)
    makeButton($('layers'), label, () => jump(id), id === activeChapter);
}
function jump(target) {
  return run(async () => {
    const account = mode === 'demo' ? 'demo' : $('source').value;
    scene?.app.hide();
    if (
      target !== 'first' &&
      scene?.account === account &&
      profileStates.get(account)?.settings?.onboarded === false
    ) {
      // A chapter jump cannot bypass the unconfirmed profile.
      scene.setIssue($('issue').value);
      scene.app.open();
      return;
    }
    if (!modelStates.has(account)) modelStates.set(account, { selected: 'gemini-live' });
    if (target === 'first' || !profileStates.has(account)) profileStates.set(account, {});
    scene = rehearsal(lib.lens.createLens, {
      mode,
      firstVisit: target === 'first',
      profileState: profileStates.get(account),
      modelState: modelStates.get(account),
      issue: $('issue').value,
      margin: Number($('margin').value),
      replay: replay(),
      wearable: wearable(),
      local: wearable(),
      receiving: $('issue').value !== 'noContact',
    });
    scene.account = account;
    const { settings } = await scene.api.profile();
    $('margin').max = String(100 - settings.threshold);
    $('margin').value = String(Math.min(Number($('margin').value), Number($('margin').max)));
    $('margin').oninput();
    previous = '';
    await scene.jump(target);
    inspecting = target === 'aim' && scene.app.view().phase === 'search';
  });
}
function chooseMode(next, target) {
  if (locked) return;
  mode = next;
  if (mode === 'demo') $('source').value = 'public-replay';
  if (mode === 'solo' && wearable()) $('source').value = 'personal';
  $('modes').replaceChildren();
  for (const [id, text] of Object.entries(modes))
    makeButton($('modes'), text, () => chooseMode(id), id === mode);
  $('scope').textContent =
    wearable() && mode === 'personal'
      ? '首次命中即停拍，不跟随，不取地理位置。鲸跃后可直接询问首帧文字。'
      : mode === 'solo' && replay()
        ? '独立问答不依赖全日记录，选中问询才开麦。'
        : scopes[mode];
  $('score').hidden = mode !== 'personal';
  $('issue').replaceChildren();
  for (const [id, text] of [
    ...issues[mode],
    ['firstSave', '首次确认偏好失败'],
    ['miniOnly', '仅 MiniMax 可用'],
    ['noModels', '暂无语音模型'],
    ['modelDown', '模型读取失败'],
    ['modelSave', '首次保存模型失败'],
  ]) {
    if (
      (replay() && id === 'stale') ||
      (wearable() && ['coarse', 'denied', 'silent', 'lost'].includes(id)) ||
      (!wearable() && ['noContact', 'peerOff'].includes(id) && mode === 'nearby')
    )
      continue;
    const option = document.createElement('option');
    option.value = id;
    option.textContent =
      wearable() && mode === 'personal' && !id
        ? '首帧固定'
        : replay() && mode === 'solo' && !id
          ? '只有历史记录'
          : text;
    $('issue').append(option);
  }
  $('issue').value = '';
  return jump(target || (mode === 'solo' ? 'home' : mode === 'demo' ? 'choose' : 'found'));
}
function changeWord(value) {
  const page = scene.app.view();
  if (!page.rows) return;
  const key = labelKey(page, page.cursor);
  const text = Array.from(value.trim()).slice(0, 6).join('');
  if (text) labels.set(key, text);
  else labels.delete(key);
  previous = '';
  sync();
  paint();
}
$('word').onchange = () => changeWord($('word').value);
$('restore').onclick = () => changeWord('');
$('reset').onclick = () => jump('home');
$('source').onchange = () =>
  chooseMode(
    (mode === 'demo' && !replay()) || (mode === 'solo' && wearable()) ? 'personal' : mode,
    'home',
  );
$('margin').oninput = () => {
  $('points').textContent = $('margin').value + ' 分';
};
$('margin').onchange = () => jump('result');
$('issue').onchange = () => {
  const issue = $('issue').value;
  if (issue === 'firstSave')
    return scene && scene.app.view().first ? run(() => scene.setIssue(issue)) : jump('first');
  if (['miniOnly', 'noModels', 'modelDown', 'modelSave'].includes(issue)) return jump('voiceModel');
  if (issue === 'save') return jump('record');
  if (issue === 'stale') return jump('home');
  if (mode === 'solo') return jump('solo');
  if (['still', 'coarse', 'denied', 'empty', 'obstructed'].includes(issue)) return jump('aim');
  return jump(
    ['mic', 'silent'].includes(issue)
      ? 'ask'
      : mode === 'demo' || issue === 'noContact'
        ? 'result'
        : 'found',
  );
};
for (const b of $('keys').querySelectorAll('button')) b.onclick = () => send(b.dataset.key);
let anchor,
  dragged = false;
canvas.onpointerdown = (event) => {
  if (event.isPrimary === false || event.button !== 0) return;
  dragged = false;
  const state = scene.app.view();
  anchor = {
    x: event.clientX,
    y: event.clientY,
    id: event.pointerId,
    phase: state.phase,
    at: state.at,
    days: state.daysShown,
  };
  canvas.setPointerCapture?.(event.pointerId);
};
canvas.onpointermove = (event) => {
  if (!anchor || event.pointerId !== anchor.id || anchor.phase !== 'frequency') return;
  const delta = (event.clientX - anchor.x) / canvas.getBoundingClientRect().width;
  if (Math.abs(delta) < 0.025 && !dragged) return;
  dragged = true;
  if (scene.app.view().at === anchor.at) {
    scene.app.zoom(anchor.days - delta * 46);
    sync();
    paint();
  }
};
canvas.onpointerup = (event) => {
  if (!anchor || event.pointerId !== anchor.id) return;
  canvas.onpointermove(event);
  const point = anchor;
  anchor = null;
  const dx = event.clientX - point.x,
    dy = event.clientY - point.y;
  const state = scene.app.view();
  if (state.at !== point.at || state.phase !== point.phase) {
    dragged = true;
    return;
  }
  if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
  dragged = true;
  if (Math.abs(dy) > Math.abs(dx) && point.phase !== 'frequency') {
    const travel = Math.min(1, Math.abs(dy) / canvas.getBoundingClientRect().height);
    return run(() => scene.app.press(dy < 0 ? 'ArrowUp' : 'ArrowDown', 'swipe', travel));
  }
};
canvas.onpointercancel = () => {
  anchor = null;
  dragged = true;
};
canvas.onclick = (event) => {
  if (dragged) {
    dragged = false;
    return;
  }
  const page = scene.app.view();
  if (!page.rows && page.phase !== 'preference') return send('Enter');
  const bounds = canvas.getBoundingClientRect();
  const x = ((event.clientX - bounds.left) * canvas.width) / bounds.width;
  const y = ((event.clientY - bounds.top) * canvas.height) / bounds.height;
  const p = lib.painter.painter(context, canvas.width, canvas.height);
  if (page.phase === 'preference') {
    const { pitch, width, x: middleX, y: middle, height } = lib.hud.preferenceLayout(p);
    const offset = Math.round((y - middle) / pitch);
    if (
      Math.abs(x - middleX) > width / 2 ||
      Math.abs(offset) > 1 ||
      Math.abs(y - middle - offset * pitch) > height / 2
    )
      return;
    return run(() => scene.select((page.cursor + offset + 3) % 3));
  }
  if (page.phase === 'personal' || page.phase === 'interact') {
    const { rowY, height, size } = lib.realhud.personalLayout(p, page);
    if (Math.abs(y - rowY) > height / 2) return;
    const i = Math.floor((x - p.cx) / size + page.rows.length / 2);
    if (Math.abs(x - p.cx - (i - (page.rows.length - 1) / 2) * size) > 65) return;
    return run(() => scene.select(i));
  }
  const { left, width, top, pitch, visible, start } = lib.realhud.menuLayout(p, page);
  const i = Math.round((y - top) / pitch);
  if (x < left || x > left + width || i < 0 || i >= visible) return;
  return run(() => scene.select(start + i));
};
document.addEventListener('keydown', (event) => {
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(event.target?.tagName)) return;
  const code = event.code === 'Escape' ? 'Backspace' : event.code;
  if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Backspace', 'Enter'].includes(code))
    return;
  if (
    code === 'Enter' &&
    ['BUTTON', 'SUMMARY'].includes(event.target?.tagName) &&
    event.target.matches(':focus-visible')
  )
    return;
  event.preventDefault();
  if (!event.repeat) send(code);
});
async function tick(ms) {
  if (!locked && !inspecting && ms - lastTick >= 35) {
    const delta = Math.min(200, Math.round(ms - lastTick));
    lastTick = ms;
    await run(() => scene.clock.advance(delta));
  }
  requestAnimationFrame(tick);
}
window.addEventListener('pagehide', () => scene.app.hide());
lib.pixel.whale($('brand').getContext('2d'), 33, 16, 2, 70, { joy: 0.5 });
sizes();
chooseMode('personal', 'home').then(() => requestAnimationFrame(tick));

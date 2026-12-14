import { createLens, messagePages } from '/lens/lens.js';
import { createLensApi } from '/lens/api.js';
import {
  actions as menu,
  prefNames,
  settingsItems,
  heartItems,
  impactNames,
  chargeRule,
  composeItems,
  gestureNames,
} from '/lens/model.js';
import { validBody } from './conversation.mjs';
import { createSound } from '/lens/sound.js';
import { syntheticShot, crowdScenes, movingScenes, dynamic, syntheticSource } from './scenes.mjs';
import { demoSpeech, sentenceChoices } from './demo-speech.mjs';
import { makeRail } from './rail.mjs';
import {
  api,
  root,
  feedback,
  screen,
  actions,
  options,
  hint,
  button,
  el,
  input,
  scene,
  status,
  size,
} from './controls.mjs';
import { drawLens } from '/lens/hud.js';

let lastScene = 'moving';

// These fixed, local test phrases never leave the text-only input unless the
// author explicitly reviews them and confirms delivery through the lens.
function examples(field) {
  const menu = el('select');
  menu.id = 'examples';
  menu.setAttribute('aria-label', '填入本机示例');
  for (const [key, label] of [
    ['', '填入示例'],
    ['hello', '问好'],
    ['direct', '直白'],
    ['long', '长信边界'],
  ])
    menu.add(new Option(label, key));
  let previous = '';
  field.addEventListener('input', () => {
    menu.disabled = !!field.value && field.value !== previous;
    if (menu.disabled || !field.value) menu.value = '';
  });
  menu.onchange = async () => {
    if (!menu.value || menu.disabled) return;
    const key = menu.value;
    menu.disabled = true;
    try {
      const sample = (await api('/demo-letters'))[key];
      if (!field.isConnected || (field.value && field.value !== previous)) return;
      if (!validBody(sample)) throw Error('sample');
      field.value = previous = sample;
      field.dispatchEvent(new Event('input'));
      field.focus();
    } catch {
      if (field.isConnected) feedback('示例暂不可用，请手动输入');
    } finally {
      menu.disabled = !!field.value && field.value !== previous;
    }
  };
  return menu;
}

export function sender(exit) {
  let canvas,
    state,
    ink,
    epoch = 0,
    shots = 0,
    animation,
    pendingTap,
    enableDelivery,
    lastPress = 0,
    running = false;
  let finishInput,
    muted = true,
    offline = false,
    inkMode = false,
    swipeTask,
    strokesNeeded = chargeRule().swipes;
  const sound = createSound({ muted, audition: true });
  const sceneSelect = el('select');
  const sentence = el('select');
  sentence.id = 'sentence';
  sentence.setAttribute('aria-label', '首句模拟转写');
  const presets = el('div', undefined, 'line sentence');
  const fieldName = el('label', '模拟转写');
  fieldName.htmlFor = 'sentence';
  const inputState = el('span', '仅首封听写', 'metadata');
  inputState.id = 'input-state';
  presets.append(fieldName, sentence, inputState);
  function setChoices() {
    const old = sentence.value;
    sentence.replaceChildren();
    const labels = [
      inkMode ? '即时样本' : '键盘或即时样本',
      '提前说完',
      '10 秒停下后出稿',
      '10 秒无终稿',
    ];
    sentenceChoices.forEach((key, i) => sentence.add(new Option(labels[i], key)));
    if (old) sentence.value = old;
    sentence.disabled = false;
    presets.hidden = !inkMode;
    inputState.textContent = '仅首封听写';
  }
  sceneSelect.id = 'scene';
  sceneSelect.setAttribute('aria-label', '合成取景');
  const moving = el('optgroup');
  moving.label = '动态 · 合成帧';
  for (const [name, label] of Object.entries(movingScenes)) moving.append(new Option(label, name));
  sceneSelect.add(moving);
  const stills = el('optgroup');
  stills.label = '单拍 · 基准与回退';
  for (const [name, label] of [
    ['group', '多人命中 · 看转圈'],
    ['empty', '无人空景'],
    ['threshold', '90 分边界'],
    ['margin', '81 分样本'],
    ['timeout', '识别超时'],
  ]) {
    stills.append(new Option(label, name));
  }
  sceneSelect.add(stills);
  const crowd = el('optgroup');
  crowd.label = '人群变化 · 独立单拍';
  for (const [name, label] of Object.entries(crowdScenes)) crowd.append(new Option(label, name));
  sceneSelect.add(crowd);
  const risk = el('p', undefined, 'metadata');
  risk.id = 'risk';
  risk.hidden = true;
  const tracking = el('span', '', 'metadata');
  tracking.id = 'tracking';
  const rail = makeRail((code, distance) => {
    clearTimeout(swipeTask);
    key(code, distance);
  });
  function updateMode() {
    if (!sceneSelect.disabled) {
      tracking.textContent = dynamic(sceneSelect.value) ? '动态合成' : '单拍合成';
      tracking.dataset.active = 'no';
      delete tracking.dataset.seq;
    }
  }
  sceneSelect.onchange = () => {
    lastScene = sceneSelect.value;
    updateMode();
    risk.hidden = !Object.hasOwn(crowdScenes, sceneSelect.value);
    risk.textContent = risk.hidden
      ? ''
      : '仅为单拍位置。换景后旧轮廓可能落在别人身上，请返回首页重新发声。';
  };
  sceneSelect.value = lastScene;
  sceneSelect.onchange();
  const count = el('span', '取景 0 次', 'metadata');
  count.id = 'shots';
  const progress = el('span', '', 'metadata');
  progress.id = 'sample';
  const network = button(
    '模拟断网',
    () => (offline ? restart() : disconnect()),
    'link',
    'disconnect',
  );
  const audio = button(
    '开启音效',
    () => {
      muted = !muted;
      sound.mute(muted);
      audio.textContent = muted ? '开启音效' : '关闭音效';
      if (!muted && ['intro', 'story'].includes(state?.phase)) sound.play('intro');
    },
    'link',
    'audio',
  );
  const adapter = button(
    '切换到 Ink',
    () => {
      inkMode = !inkMode;
      restart();
    },
    'link',
    'adapter',
  );
  const back = button('双击返回', () => key('Backspace'), 'link', 'back');
  function setLevel(level) {
    const { swipes, name } = chargeRule(level);
    strokesNeeded = swipes;
    rail.row.title = name + ' · 快速往返 ' + swipes + ' 下，每次至少半条滑轨';
  }
  function observe(seq) {
    if (seq === null) {
      sceneSelect.disabled = false;
      if (tracking.dataset.active === 'yes') {
        tracking.dataset.active = 'no';
        tracking.textContent = '已停 · 更新 ' + tracking.dataset.seq + ' 帧';
      }
      return;
    }
    if (!running) return;
    sceneSelect.disabled = true;
    if (seq === 0) count.textContent = '取景 ' + ++shots + ' 次';
    tracking.dataset.active = 'yes';
    tracking.dataset.seq = String(seq);
    tracking.textContent = '动态 · 更新 ' + seq + ' 帧';
  }
  function shot() {
    updateMode();
    count.textContent = '取景 ' + ++shots + ' 次';
    return syntheticShot(sceneSelect.value);
  }
  const api = createLensApi({ url: location.origin, authorization: 'simulator' }, (url, opts) => {
    const cleanup =
      url.endsWith('/api/track/end') ||
      (typeof opts.body === 'string' && ['cancel', 'end'].includes(JSON.parse(opts.body).action));
    if (offline && !cleanup) return Promise.reject(Error('offline'));
    const signals = [AbortSignal.timeout(opts.timeout)];
    if (opts.signal) signals.push(opts.signal);
    return fetch(url, { ...opts, keepalive: !!cleanup, signal: AbortSignal.any(signals) });
  });
  api.openFollow = (signal) =>
    syntheticSource(sceneSelect.value, signal, {
      onFrame: observe,
      onStop: () => observe(null),
    });
  api.capture = async (signal) => {
    if (signal.aborted) throw Error('cancelled');
    return shot().buffer;
  };
  const voice = demoSpeech(
    location.origin,
    (final) => {
      finishInput = final;
      return () => {
        if (finishInput === final) finishInput = undefined;
      };
    },
    { select: () => sentence.value },
  );
  const lens = createLens({ api, voice, sound, render, exit });

  function key(code, distance) {
    if (!running) return;
    if (code === 'Backspace' || code === 'Enter') {
      clearTimeout(swipeTask);
      rail.reset();
    }
    if (inkMode) {
      ink?.press(code);
      return;
    }
    if (code === 'Enter' || code === 'Backspace') lastPress = Date.now();
    lens.press(code, 'key', distance);
  }
  function tap() {
    clearTimeout(pendingTap);
    const before = state;
    const delay = 225 - (Date.now() - lastPress);
    if (delay <= 0) key('Enter');
    else
      pendingTap = setTimeout(() => {
        if (
          state === before ||
          (['data', 'ready'].includes(before.phase) &&
            state?.phase === before.phase &&
            state.at === before.at)
        )
          key('Enter');
      }, delay);
  }
  function enter(label, cls = 'primary', id = 'tap') {
    return button(label, tap, cls, id);
  }
  function choose(index) {
    const steps = index - state.cursor;
    for (let i = 0; i < Math.abs(steps); i++) key(steps > 0 ? 'ArrowDown' : 'ArrowUp');
    tap();
  }
  function sweep() {
    clearTimeout(swipeTask);
    const at = epoch;
    const target = strokesNeeded;
    let strokes = 0;
    function next() {
      if (!running || epoch !== at || (!inkMode && state.phase !== 'found')) return;
      key(strokes % 2 === 0 ? 'ArrowUp' : 'ArrowDown');
      if (++strokes < target) swipeTask = setTimeout(next, 130);
    }
    next();
  }
  function keyboard(event) {
    if (
      event.isComposing ||
      event.metaKey ||
      event.altKey ||
      event.ctrlKey ||
      ['INPUT', 'SELECT', 'TEXTAREA'].includes(event.target.tagName)
    )
      return;
    if (!['ArrowUp', 'ArrowDown', 'Enter', 'Backspace', 'Escape'].includes(event.code)) return;
    if (event.code === 'Enter' && event.target.tagName === 'BUTTON') return;
    event.preventDefault();
    if (!event.repeat) key(event.code === 'Escape' ? 'Backspace' : event.code);
  }
  function setup() {
    canvas = el('canvas');
    canvas.width = 480;
    canvas.height = size();
    canvas.tabIndex = 0;
    canvas.setAttribute('aria-label', '发起端镜片');
    canvas.onclick = () => key('Enter');
    screen.replaceChildren(canvas);
    const line = el('div', undefined, 'line');
    const group = el('div', undefined, 'group');
    group.append(el('span', '合成取景'), sceneSelect);
    line.append(group, count, tracking, progress);
    const toolbar = el('div', undefined, 'toolbar');
    toolbar.append(back, network);
    if (!inkMode) toolbar.append(audio);
    adapter.textContent = inkMode ? '切回双端演示' : '切换到 Ink';
    if (root.dataset.ink === 'yes') toolbar.append(adapter);
    rail.row.hidden = !inkMode;
    setChoices();
    options.replaceChildren(rail.row, presets, line, risk, toolbar);
    window.addEventListener('keydown', keyboard);
  }
  function drawFrame() {
    if (!running || inkMode || !state) return;
    drawLens(canvas.getContext('2d'), canvas.width, canvas.height, state);
  }
  function render(s) {
    if (!running || inkMode) return;
    const previousState = state;
    state = s;
    status(s.phase, s.title);
    const first = s.phase === 'dictate' && s.firstLetter;
    const typing = first && !s.attachVoice && sentence.value === 'manual';
    presets.hidden = !(
      s.phase === 'compose' ||
      first ||
      (s.purpose === 'letter' && s.phase === 'listenError')
    );
    sentence.disabled = !!first;
    inputState.textContent = !first
      ? '仅首封听写'
      : typing
        ? '手敲素材不计时'
        : s.finalizing
          ? '已停止输入，等终稿'
          : s.inputAt != null
            ? '合成输入中'
            : '准备合成样本';
    inputState.dataset.stage = !first
      ? 'idle'
      : typing
        ? 'typing'
        : s.finalizing
          ? 'sealed'
          : s.inputAt != null
            ? 'active'
            : 'preparing';
    const band = s.sample?.band;
    progress.textContent = band ? '模拟 ' + band.days + '/' + band.maxDays + ' 天' : '';
    canvas.setAttribute(
      'aria-label',
      s.phase === 'text'
        ? messagePages(s)[s.page]?.text || s.title
        : s.phase === 'review'
          ? messagePages(s)[s.page]?.text || s.title
          : s.phase === 'ready' || s.phase === 'data'
            ? s.title + ' ' + (band?.label || '频率待更新')
            : s.title,
    );
    drawFrame();
    rail.row.hidden = !['found', 'attachment'].includes(s.phase);
    if (previousState?.phase === 'found' && s.phase === 'found') return;
    if (previousState?.phase === 'attachment' && s.phase === 'attachment') return;
    clearTimeout(enableDelivery);
    if (s.phase === 'found') setLevel(s.match.chargeLevel);
    if (s.phase !== 'found') {
      clearTimeout(swipeTask);
      rail.reset();
    }
    // A live profile refresh must not replace a button under a user's pointer.
    if (
      previousState?.phase === s.phase &&
      ['ready', 'data'].includes(s.phase) &&
      previousState.offline === s.offline
    )
      return;
    actions.replaceChildren();
    hint.textContent = s.tip || '';
    const previous = button('上滑 ↑', () => key('ArrowUp'), '', 'up');
    const next = button('下滑 ↓', () => key('ArrowDown'), '', 'down');
    const cancel = button('返回', () => key('Backspace'), '', 'cancel');
    function menuButtons(labels) {
      labels.forEach((text, i) =>
        actions.append(
          button(text, () => choose(i), s.cursor === i ? 'active' : '', 'option-' + i),
        ),
      );
    }
    switch (s.phase) {
      case 'intro':
      case 'story':
        actions.append(enter('跳过开场'));
        hint.textContent = '约 5 秒后自动进入选择';
        break;
      case 'preference':
        menuButtons(prefNames);
        hint.textContent = '仅用于模拟匹配，可在设置中修改';
        break;
      case 'any':
        actions.append(cancel, enter('性别不限（志同道合）'));
        break;
      case 'welcome':
        actions.append(enter('开始遨游'));
        break;
      case 'ready':
        previous.textContent = '上滑 · 数据';
        next.textContent = '下滑 · 设置';
        actions.append(previous, enter('轻点发声'), next);
        hint.textContent = s.offline
          ? '数据暂不可用，请检查连接'
          : '轻点找一轮，只在找寻和命中时取景';
        break;
      case 'data':
        actions.append(enter('回首页'));
        hint.textContent = '模拟数据 · 按日累积，最多 28 天';
        break;
      case 'settings':
        actions.append(previous, enter('进入' + settingsItems[s.cursor]), next);
        hint.textContent = s.tip || '滑动切换高亮，轻点进入，双击返回';
        break;
      case 'id':
        actions.append(cancel, enter('模拟听写 ID'));
        break;
      case 'heartSettings':
        actions.append(previous, enter('进入' + heartItems[s.cursor]), next);
        hint.textContent = s.tip || '滑动选择，轻点调整，双击返回设置';
        break;
      case 'chargeLevel':
        previous.textContent = '上一个';
        next.textContent = '下一个';
        actions.append(previous, enter('保存' + chargeRule(s.value).name), next);
        hint.textContent = '滑动预览，轻点保存，双击取消';
        break;
      case 'impactStyle':
        previous.textContent = '上一个';
        next.textContent = '下一个';
        actions.append(previous, enter('保存' + impactNames[s.cursor]), next);
        hint.textContent = '滑动预览，轻点保存，双击取消';
        break;
      case 'threshold':
        previous.textContent = '提高 1 分';
        next.textContent = '降低 1 分';
        actions.append(previous, next, enter('保存阈值'));
        hint.textContent = '仅当分数严格高于 ' + s.value + ' 分才命中';
        break;
      case 'probeResult':
        actions.append(cancel, enter('重新检查'));
        break;
      case 'search':
        actions.append(cancel);
        hint.textContent = '正在处理合成画面';
        break;
      case 'empty':
      case 'ambiguous':
      case 'lost':
      case 'expired':
      case 'error':
        actions.append(cancel, enter('再找一轮'));
        break;
      case 'found':
        actions.append(previous, button('模拟往返快滑', sweep, 'primary', 'sweep'), next);
        hint.textContent = '按住滑轨快速往返，每次滑过一半。也可交替按 ↑ ↓';
        break;
      case 'interact':
        menuButtons(menu);
        hint.textContent = '对方先看到小信，同意后可看原话与动作。语聊需另行邀请';
        break;
      case 'compose':
        menuButtons([composeItems[0], composeItems[1], '附合成语音']);
        hint.textContent = '本机示例 · 听写用键盘，附声只用固定合成样本，全程不录音';
        break;
      case 'questions':
        actions.append(previous, enter('选择这个问题'), next);
        hint.textContent = '本机示例问题 · 滑动切换，选择后仍可返回';
        break;
      case 'tone':
        previous.textContent = '看原话';
        next.textContent = '不附动作';
        actions.append(previous, enter('加个动作'), next);
        hint.textContent = '本机规则示例 · 只提示文字语气，未评估语音内容';
        break;
      case 'attachment':
        actions.append(previous, enter('拍一拍'), next);
        rail.row.title = '按住来回滑一次即可选摸一摸';
        hint.textContent = '轻点选拍一拍，滑轨往返一次选摸一摸。下一步再确认';
        break;
      case 'confirmLetter': {
        const send = button('确认投送', () => key('Enter'), 'primary', 'deliver');
        send.disabled = true;
        enableDelivery = setTimeout(() => {
          if (state === s && running) send.disabled = false;
        }, 240);
        actions.append(cancel);
        if (s.hasVoice) {
          previous.textContent = '移除合成语音';
          actions.append(previous);
        }
        actions.append(send);
        hint.textContent =
          gestureNames[s.gesture] +
          ' · 对方先看到语气提示，同意后可看原话' +
          (s.hasVoice ? '并手动播放合成语音' : '');
        break;
      }
      case 'composeError':
        actions.append(cancel, enter('重新写'));
        break;
      case 'deliveryError':
        actions.append(cancel, enter('重试这封信'));
        break;
      case 'clipError':
        previous.textContent = '改为纯文字';
        actions.append(previous, enter('重试合成语音'), cancel);
        hint.textContent = '没有投送 · 请确认 Mac 的 Swift 和系统中文语音可用';
        break;
      case 'attaching':
      case 'preparing':
      case 'suggesting':
      case 'delivering':
        actions.append(cancel);
        hint.textContent = s.title;
        break;
      case 'unread':
        actions.append(button('撤回来信', () => key('Backspace'), 'danger', 'withdraw'));
        hint.textContent = '小信已送达，等对方决定是否收下原话';
        break;
      case 'pending':
      case 'invite':
        actions.append(button('撤回语聊邀请', () => key('Backspace'), 'danger', 'withdraw'));
        hint.textContent = '请在接收端独立决定是否同意';
        break;
      case 'text':
        if (messagePages(s).length > 1) actions.append(previous, next);
        actions.append(
          enter('模拟听写文字'),
          button('结束', () => key('Backspace'), 'danger', 'end'),
        );
        hint.textContent = '用键盘模拟听写，预览确认后发送';
        break;
      case 'dictate': {
        if (s.firstLetter && !typing) {
          actions.append(cancel);
          hint.textContent = '使用固定样本。即使得到终稿，仍需本人审阅并确认投送';
          break;
        }
        const field = input(
          s.purpose === 'id' ? '输入模拟昵称' : '输入想发送的文字',
          preview,
          s.purpose === 'id' ? 24 : undefined,
        );
        function preview() {
          if (!field.value.trim()) {
            feedback('请先输入内容');
            return;
          }
          if (s.purpose !== 'id' && !validBody(field.value)) {
            feedback('请输入单行文字，最多 200 个字符');
            return;
          }
          finishInput?.(field.value);
        }
        if (s.purpose === 'letter') actions.append(examples(field));
        actions.append(field, button('预览', preview, 'primary', 'preview'), cancel);
        hint.textContent = '仅模拟最终转写，不采集声音';
        field.focus();
        break;
      }
      case 'review': {
        const more = s.page < messagePages(s).length - 1;
        actions.append(
          cancel,
          enter(
            more
              ? '下一页'
              : s.purpose === 'id'
                ? '确认保存'
                : s.purpose === 'letter'
                  ? s.fromTone
                    ? '回到语气提示'
                    : '查看语气提示'
                  : '确认发送',
            'primary',
            'confirm',
          ),
        );
        if (s.page > 0) actions.prepend(previous);
        hint.textContent =
          s.purpose === 'letter'
            ? (s.hasVoice ? '固定合成语音样本 · ' : '') +
              '先核对原话，查看语气提示后还要单独确认投送'
            : '确认前内容仅在本端可见';
        break;
      }
      case 'approved':
        actions.append(enter('加入模拟语聊'), cancel);
        break;
      case 'room':
      case 'joining':
        actions.append(button('挂断', () => key('Backspace'), 'danger', 'hangup'));
        hint.textContent = '模拟语聊 · 不采集或传输声音';
        break;
      case 'notice':
        actions.append(cancel, enter('回互动菜单'));
        break;
      case 'bootError':
      case 'saveError':
      case 'listenError':
        actions.append(cancel, enter('重试'));
        break;
      default:
        actions.append(el('span', s.title || '请稍候', 'metadata'));
    }
  }

  async function open() {
    const ticket = ++epoch;
    running = true;
    offline = false;
    lastPress = 0;
    network.textContent = '模拟断网';
    for (const item of [back, audio, adapter]) item.disabled = false;
    setup();
    if (!inkMode) {
      lens.open();
      animation = setInterval(drawFrame, 50);
      return;
    }
    status('inkBoot', 'Ink 加载中');
    actions.replaceChildren();
    hint.textContent = '正在加载本机 Ink Web 运行时';
    try {
      const { openInk } = await import('./ink.mjs');
      if (epoch !== ticket) return;
      const instance = await openInk({
        canvas,
        shot,
        selection: () => sceneSelect.value,
        sentence: () => sentence.value,
        observe,
        setLevel,
        current: () => epoch === ticket,
        exit: () => {
          if (epoch === ticket) exit();
        },
      });
      if (epoch !== ticket) {
        instance.close();
        return;
      }
      ink = instance;
      status('ink', 'Ink Web');
      actions.append(
        button('上滑 ↑', () => key('ArrowUp'), '', 'up'),
        button('轻点', () => key('Enter'), 'primary', 'tap'),
        button('下滑 ↓', () => key('ArrowDown'), '', 'down'),
        button('往返快滑', sweep, '', 'sweep'),
      );
      hint.textContent = 'Ink Web · 取景、听写和语音附件均为固定合成样例，不采音';
    } catch {
      if (epoch !== ticket) return;
      status('inkError', 'Ink 不可用');
      scene('载入失败', '请检查 Ink Web 运行时或切回双端演示');
      hint.textContent = '未使用现场包';
    }
  }
  function close() {
    running = false;
    epoch++;
    clearInterval(animation);
    clearTimeout(pendingTap);
    clearTimeout(enableDelivery);
    clearTimeout(swipeTask);
    rail.reset();
    rail.row.hidden = true;
    observe(null);
    window.removeEventListener('keydown', keyboard);
    lens.hide();
    ink?.close();
    ink = null;
    state = null;
    finishInput = undefined;
    progress.textContent = '';
    sound.stop();
  }
  function restart() {
    close();
    void open();
  }
  function disconnect() {
    if (offline) return;
    close();
    offline = true;
    actions.replaceChildren(button('重新连接', restart, 'primary', 'reconnect'));
    status('offline', '已断开');
    scene('连接已中断', '已停止取景与互动');
    hint.textContent = '重新连接后需要重新寻找';
    network.textContent = '恢复连接';
    for (const item of [back, audio, adapter]) item.disabled = true;
  }
  return {
    open,
    close,
    offline: disconnect,
    suspend: disconnect,
    resize() {
      if (!running) return;
      if (inkMode) {
        restart();
        return;
      }
      canvas.height = size();
      drawFrame();
    },
  };
}

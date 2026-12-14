import { drawCourier } from './courier.js';
import { painter } from './painter.js';
import { tint, icon, whale, heartAt } from './pixel.js';
import {
  openingScene,
  ring,
  fade,
  dataScene,
  frequencyScene,
  sameScene,
  personalScene,
  incomingLetter,
  incomingCall,
  endingScene,
  homeScene,
  searching,
  foundScene,
  emptyScene,
  pairScene,
  styleScene,
  rhythmScene,
} from './paint.js';
import {
  choices,
  composeItems,
  gestureNames,
  prefNames,
  settingsItems,
  heartItems,
  chargeKeys,
  chargeRule,
  impactStyles,
  impactNames,
  actions,
  FIRST_LETTER_MS,
  glyphs,
  messageLines,
} from './model.js';
import { messagePages } from './lens.js';
import { drawMenu, assistantScene } from './realhud.js';
import { menuRows } from './menus.js';

export function preferenceLayout({ mini }) {
  return {
    x: 310,
    y: mini ? 85 : 182,
    pitch: mini ? 34 : 63,
    width: mini ? 174 : 194,
    height: mini ? 32 : 55,
  };
}
function selectPreference(p, s, t) {
  const { mini: m, label, ctx } = p;
  const { x, y, pitch, width, height } = preferenceLayout(p);
  const slide =
    s.movedAt == null ? 0 : (s.slide || 0) * (1 - fade(s.at + t, s.movedAt, s.movedAt + 225));
  label(s.first === false ? '心动偏好' : '你期待遇见谁？', 240, m ? 18 : 42, m ? 21 : 27, 1, 600);
  const wx = m ? 99 : 110,
    wy = y + Math.sin(t / 550) * (m ? 1 : 3);
  p.glints(wx, wy, m ? 54 : 78, t);
  whale(ctx, wx - 3, wy, m ? 3 : 4, t, { joy: 0.58, spout: !m });
  ring(ctx, wx, wy + (m ? 29 : 40), m ? 43 : 54, m ? 3 : 4, 0.4, 1.4);
  p.panel(x - width / 2, y - height / 2, width, height, true);
  ctx.save();
  ctx.beginPath();
  ctx.rect(205, y - 1.49 * pitch, 211, 2.98 * pitch);
  ctx.clip();
  for (let d = -3; d <= 3; d++) {
    const rel = d + slide,
      dist = Math.abs(rel);
    if (dist > 1.43) continue;
    const strength = 1 - Math.min(1, dist);
    const opacity = (0.62 + 0.38 * strength) * (1 - fade(dist, 1, 1.43));
    const fs = Math.round((m ? 17 : 21) + (m ? 7 : 10) * strength);
    label(
      prefNames[((s.cursor ?? 1) + d + 3) % 3],
      x,
      y + rel * pitch,
      fs,
      opacity,
      dist < 0.5 ? 600 : 500,
    );
  }
  ctx.restore();
  for (const side of [-1, 1])
    icon(ctx, side < 0 ? 'up' : 'down', 424, y + side * pitch, m ? 1.5 : 2, 0.74);
  label(
    '上下滑动选择 · 轻点保存 · 双击' + (s.first ? '退出' : '返回'),
    240,
    m ? 150 : 312,
    m ? 15 : 17,
    0.81,
  );
}
function preferenceReceipt(p, s, t) {
  const { mini: m, label, ctx } = p;
  const x = m ? 103 : 237,
    y = m ? 82 : 120,
    tx = m ? 310 : 240;
  const selected = s.phase === 'welcome',
    failed = s.phase === 'saveError';
  const name = prefNames[choices.indexOf(s.preference)];
  whale(ctx, x, y, m ? 3 : 5, t, { joy: selected ? 0.69 : failed ? 0.18 : 0.4 });
  if (selected) {
    heartAt(ctx, x + (m ? 6 : 10), y - (m ? 38 : 57) - Math.round(5 * fade(t, 0, 350)), m ? 2 : 3);
    label('心动偏好已保存', tx, m ? 54 : 193, m ? 19 : 22, 0.82);
    label(
      s.preference === 'any' ? '性别不限' : '想遇见' + name,
      tx,
      m ? 94 : 240,
      m ? 25 : 29,
      1,
      600,
    );
    label('可在设置中修改', 240, m ? 150 : 312, m ? 15 : 17, 0.81);
  } else if (failed) {
    label(
      s.uncertain ? '保存未确认' : s.title === '保存失败' ? '偏好未保存' : s.title,
      tx,
      m ? 61 : 199,
      m ? 21 : 25,
      1,
      600,
      'center',
      m ? 266 : 408,
    );
    label('你的选择 · ' + name, tx, m ? 96 : 240, m ? 17 : 20, 0.8);
    label('轻点重试 · 双击重选', 240, m ? 150 : 312, m ? 15 : 17, 0.81);
  } else {
    p.wave(tx, m ? 64 : 199, t, 2, 0.92);
    label(s.checking ? '正在核对偏好' : '正在保存', tx, m ? 99 : 237, m ? 20 : 24, 0.85);
  }
}
function list(p, s) {
  const { ctx, mini, w, h, cx, label, panel, helper } = p;
  const settings = s.phase === 'settings';
  const sub = s.phase === 'heartSettings';
  const heading = settings ? '设置' : sub ? '心动设置' : '选择互动';
  const style = impactNames[impactStyles.indexOf(s.settings?.impactStyle || 'shy')];
  const rows = settings ? settingsItems : sub ? heartItems : actions;
  const names = settings
    ? ['id', 'heart', 'sliders', 'link']
    : sub
      ? ['sliders', 'heart', 'tide']
      : ['send', 'voice', 'ask'];
  const values = settings
    ? [
        s.settings.userId,
        s.settings.preference === 'any'
          ? '性别不限'
          : prefNames[choices.indexOf(s.settings.preference)],
        s.settings.threshold + ' 分 · ' + style.slice(0, 2),
        '轻点检查',
      ]
    : sub
      ? [s.settings.threshold + ' 分', style, chargeRule(s.settings.chargeLevel).name]
      : ['写一封信', '先征得同意', '语音助手'];
  const dy = mini ? (settings ? 34 : 40) : settings ? 55 : 64;
  const width = Math.min(w - 36, mini ? 437 : 394);
  const x = cx - width / 2;
  const y = h / 2 + (mini ? 6 : 3) - ((rows.length - 1) * dy) / 2;
  const height = dy - (mini ? 4 : 8);
  if (mini) {
    label(heading, x + 2, 14, 16, 1, 600, 'left');
    label(s.tip || '滑动选择 · 轻点进入 · 双击返回', x + width - 2, 14, 13, 0.78, 500, 'right');
  } else {
    p.title(heading);
    helper(s.tip || '滑动选择 · 轻点进入 · 双击返回');
  }
  rows.forEach((name, i) => {
    const yy = y + i * dy,
      active = i === s.cursor;
    if (active) panel(x, yy - height / 2, width, height, true);
    icon(ctx, names[i], x + 24, yy, 2, active ? 1 : 0.68);
    label(name, x + 44, yy, mini ? 17 : 20, active ? 1 : 0.82, active ? 600 : 500, 'left', 120);
    label(
      values[i],
      x + width - 36,
      yy,
      mini ? 16 : 18,
      active ? 1 : 0.75,
      500,
      'right',
      width - 176,
    );
    if (active) icon(ctx, 'arrow', x + width - 15, yy, 2);
  });
}
function selectStyle(p, s, t) {
  const { mini, cy, label, panel, title, helper } = p;
  title('心动动效 · 预览');
  styleScene(p, s, t);
  const dy = mini ? 43 : 65,
    x = 236,
    width = mini ? 219 : 207;
  impactNames.forEach((name, i) => {
    const y = cy + (i - 0.5) * dy,
      active = i === s.cursor,
      hh = dy - (mini ? 7 : 9);
    if (active) panel(x, y - hh / 2, width, hh, true);
    label(name, x + 20, y, mini ? 18 : 21, active ? 1 : 0.74, active ? 600 : 500, 'left');
    if (s.saved === impactStyles[i])
      label('已选', x + width - 14, y, mini ? 14 : 16, 0.8, 500, 'right');
  });
  helper('滑动预览 · 轻点保存 · 双击取消');
}
function selectRhythm(p, s, t) {
  // A full-height water column keeps the same starting level as a real hit.
  // Text and selection are entirely to its right, including on the short lens.
  const { mini, cy, h, ctx, label, panel } = p;
  const x = 221,
    width = 237,
    dy = mini ? 35 : 58,
    cx = x + width / 2;
  label('心动节奏', cx, mini ? 16 : 47, mini ? 19 : 24, 1, 600);
  rhythmScene(p, s, t);
  chargeKeys.forEach((level, i) => {
    const active = i === s.cursor,
      y = cy + (i - 1) * dy,
      hh = dy - (mini ? 5 : 9);
    if (active) panel(x, y - hh / 2, width, hh, true);
    label(
      chargeRule(level).name,
      x + 22,
      y,
      mini ? 18 : 21,
      active ? 1 : 0.74,
      active ? 600 : 500,
      'left',
    );
    if (s.saved === level) label('已选', x + width - 36, y, mini ? 14 : 16, 0.81, 500, 'right');
    if (active) icon(ctx, 'arrow', x + width - 15, y, 2);
  });
  label(
    '滑动预览 · 轻点保存 · 双击取消',
    cx,
    h - (mini ? 15 : 32),
    mini ? 14 : 16,
    0.83,
    500,
    'center',
    width + 12,
  );
}
function paragraphs(p, text, y) {
  const lines = messageLines(text);
  const n = lines.length;
  const dy = p.mini ? 25 : 33;
  for (let i = 0; i < n; i++)
    p.label(
      lines[i],
      p.cx,
      y + dy * (i - (n - 1) * 0.5),
      p.mini ? 20 : 23,
      1,
      500,
      'center',
      p.w - 40,
    );
}
function letterPage(p, s, t) {
  const { ctx, cx, cy, mini, title, label, panel, helper } = p;
  const ai = s.demoPeer === 'ai';
  const demo = s.synthetic;
  const voice = demo ? '声音' : '原声';
  if (s.phase === 'compose') {
    ctx.save();
    if (!mini) {
      ctx.translate(-20, 55);
      ctx.scale(1.06, 1.35);
    }
    drawCourier(ctx, 480, 168, 'text', t);
    ctx.restore();
    if (ai) label('写给 AI 小屿', mini ? 352 : 349, mini ? 14 : 47, mini ? 15 : 21);
    const dy = mini ? 34 : 56,
      x = mini ? 241 : 237,
      w = mini ? 225 : 225;
    composeItems.forEach((name, i) => {
      const y = cy + (i - 1) * dy - (mini ? 9 : 0),
        hh = dy - (mini ? 5 : 9),
        active = s.cursor === i;
      if (active) panel(x, y - hh / 2, w, hh, true);
      label(
        i === 2 && demo ? '文字并附声音' : name,
        x + 17,
        y,
        mini ? 17 : 21,
        active ? 1 : 0.76,
        active ? 600 : 500,
        'left',
        w - 45,
      );
      if (active) icon(ctx, 'arrow', x + w - 16, y, 2);
    });
    if (s.cursor === 2) helper(demo ? '附声音 · 不采音' : '轻点听写并录原声 · 最长 10 秒');
    else if (s.cursor === 1) helper(demo ? '仅文字 · 不采音' : '轻点开始听写 · 不附原声');
    return;
  }
  if (s.phase === 'questions') {
    title(ai ? '问 AI 小屿' : '选个问题');
    const dy = mini ? 34 : 58;
    s.questions.forEach((question, i) => {
      const y = cy + (i - 1) * dy,
        active = i === s.cursor,
        chars = glyphs(question);
      const text = chars.length > 22 ? chars.slice(0, 21).join('') + '…' : question;
      if (active) panel(19, y - (dy - 5) / 2, 442, dy - 5, true);
      label(text, 37, y, mini ? 17 : 20, active ? 1 : 0.76, active ? 600 : 500, 'left', 391);
      if (active) icon(ctx, 'arrow', 441, y, 2);
    });
    helper('滑动选择 · 轻点看全文 · 双击返回');
    return;
  }
  if (s.phase === 'attachment') {
    title(ai ? '给 AI 小屿捎个动作' : '捎个小动作');
    const active = s.sweep && t - (s.sweep.at - s.at) <= 1100;
    const left = cx - 109,
      right = cx + 109;
    const y = cy - (mini ? 14 : 20),
      u = mini ? 1 : 2;
    whale(ctx, left, y + 5, u, t, { joy: 0.53 });
    const f = (t % 1130) / 1130;
    heartAt(ctx, left + 7 * u, y - u * (10 + 9 * Math.abs(Math.sin(f * Math.PI))), u);
    const shift = Math.sin(t / 300) * u * 10;
    whale(ctx, right + shift, y + 4, u, t, { joy: 0.62 });
    icon(ctx, 'up', right - 38 * u, y, 2, active && s.sweep.direction === -1 ? 0.39 : 1);
    icon(ctx, 'down', right + 38 * u, y, 2, active && s.sweep.direction === 1 ? 0.39 : 1);
    label('轻点 · 拍一拍', left, cy + (mini ? 21 : 39), mini ? 17 : 21, 1, 600);
    label(
      active ? '反向滑回 · 摸一摸' : '往返滑动 · 摸一摸',
      right,
      cy + (mini ? 21 : 39),
      mini ? 17 : 21,
      1,
      600,
    );
    helper('双击返回 · 在预览页下滑可不附动作');
    return;
  }
  const pending = s.phase === 'unread',
    confirm = s.phase === 'confirmLetter';
  const x = mini ? 352 : cx;
  if (pending) {
    // Receipt data contains only the rating. Never reconstruct attachment
    // details from the peer's unread preview.
    drawCourier(ctx, p.w, p.h, 'text', t);
    label(ai ? 'AI 小屿 · 未读' : '已送达 · 未读', x, mini ? 57 : 241, mini ? 21 : 24, 1, 600);
    label('轻点撤回', x, mini ? 108 : 297, mini ? 17 : 20, 0.87);
    return;
  }
  const media = s.hasVoice ? '附' + voice : '仅文字';
  const choice = confirm
    ? gestureNames[s.gesture] + ' · ' + media
    : s.rating === 'unrated'
      ? '捎个小动作吗？'
    : ai
      ? '写给 AI 小屿'
      : 'Ta 先看到这封信';
  const consent = ai
    ? 'AI 小屿同意后可读原话' + (s.hasVoice ? '和接收' + voice : '')
    : s.hasVoice
      ? '同意后可读原话、手动听' + voice
      : '同意后可读原话';
  p.mail(s.rating, cx, mini ? 31 : 76, mini ? 3 : 6);
  label(choice, cx, mini ? 73 : 154, mini ? 20 : 25, 1, 600);
  label(consent, cx, mini ? 105 : 201, mini ? 16 : 19, 0.86);
  helper(
    confirm ? '轻点送出' + (s.hasVoice ? ' · 上滑移除' + voice : '') : '轻点附动作 · 下滑跳过',
  );
}

function conversation(p, s, t) {
  const { ctx, cx, cy, mini, label, helper, wave, title } = p;
  const ai = s.demoPeer === 'ai';
  const main = (text, off = 0) => label(text, cx, cy + off, mini ? 21 : 25, 1, 600);
  const middle = mini ? 27 : 40;
  switch (s.phase) {
    case 'invite':
    case 'pending':
    case 'approved':
    case 'joining':
    case 'room': {
      const x = mini ? 353 : cx;
      drawCourier(ctx, p.w, p.h, 'voice', t);
      const sender = s.phase === 'invite' || s.phase === 'pending';
      const local = s.mode === 'local';
      const heading = sender
        ? '语聊邀请'
        : s.phase === 'approved'
          ? 'Ta 已同意'
          : s.phase === 'joining'
            ? '正在加入'
            : local || !s.connected
              ? '语聊未接通'
              : '语音通道已连接';
      const state = sender
        ? s.phase === 'pending'
          ? '等待回应 · 未开麦'
          : '发送中 · 未开麦'
        : s.phase === 'approved'
          ? local
            ? '轻点加入 · 不开麦'
            : '轻点加入并开麦'
          : local
            ? '麦克风已关'
            : s.phase === 'joining'
              ? '正在连接麦克风'
              : s.connected && s.listening
                ? '麦克风已开启'
                : '麦克风已关';
      const action = sender
        ? '轻点撤回'
        : s.phase === 'approved'
          ? '双击退出'
          : s.resume
            ? '轻点恢复声音'
            : local || !s.connected
              ? '双击退出'
              : '双击挂断';
      const name = ai
        ? s.phase === 'approved'
          ? 'AI 小屿已同意'
          : 'AI 小屿 · ' + heading
        : heading;
      label(name, x, mini ? 39 : 227, mini ? 22 : 25, 1, 600, 'center', mini ? 219 : 420);
      label(state, x, mini ? 78 : 265, mini ? 17 : 20, 0.96);
      label(action, x, mini ? 123 : 312, mini ? 16 : 18, 0.79);
      break;
    }
    case 'text':
    case 'review': {
      const read = s.phase === 'text',
        pages = messagePages(s),
        page = pages[s.page];
      const counter = pages.length > 1 ? '   ' + (s.page + 1) + ' / ' + pages.length : '';
      const next = s.page < pages.length - 1;
      const letter = s.purpose === 'letter';
      const caption = letter
        ? '我的原话' + (s.hasVoice ? (s.synthetic ? ' · 附声音' : ' · 附原声') : ' · 仅文字')
        : read
          ? page
            ? page.from === 'peer'
              ? '对方的消息'
              : '我的消息'
            : '对方已同意'
          : s.purpose === 'id'
            ? '确认鲸名'
            : '发送前预览';
      const who =
        ai && read && page?.from === 'peer' ? 'AI 小屿回信' : ai ? 'AI 小屿 · ' + caption : caption;
      title(who + counter + (s.unread ? ' · 新消息' : ''));
      if (page) paragraphs(p, page.text, cy);
      else main('轻点听写第一句话');
      helper(
        letter
          ? next
            ? '轻点下一页 · 滑动翻页 · 双击重写'
            : (s.wearable ? '轻点继续' : s.fromTone ? '轻点看预览' : '轻点检查文字') +
              (pages.length > 1 ? ' · 滑动翻页' : '') +
              ' · 双击重写'
          : read
            ? s.full
              ? '本轮已满 · 滑动翻页 · 双击结束'
              : pages.length > 1
                ? '滑动翻页 · 轻点听写 · 双击结束'
                : '轻点听写 · 双击结束'
            : (next ? '轻点下一页' : s.purpose === 'id' ? '轻点保存' : '轻点发送') +
              (pages.length > 1 ? ' · 滑动翻页' : '') +
              ' · 双击取消',
      );
      break;
    }
    case 'dictate':
      if (s.purpose === 'letter') {
        const started = s.inputAt != null,
          capturing = started && !s.finalizing;
        const age = started ? Math.max(0, t + s.at - s.inputAt) : 0;
        const f = Math.min(1, age / FIRST_LETTER_MS);
        const labelText = !started
          ? '正在连接'
          : s.finalizing
            ? '已停下 · 正在转写'
            : s.synthetic
              ? s.attachVoice
                ? '附声音'
                : '仅文字'
              : !s.attachVoice
                ? '听写 · 仅文字'
                : s.recording === 'recording'
                  ? '正在录原声'
                  : s.recording === 'unavailable'
                    ? '原声不可用 · 继续转写'
                    : '正在准备原声';
        const x = cx + (f - 0.5) * (mini ? 234 : 279),
          y = cy - (mini ? 18 : 31);
        whale(ctx, x, y + (capturing ? 2 * Math.sin(age / 390) : 0), mini ? 2 : 3, t, {
          joy: 0.52,
        });
        if (capturing) {
          for (let j = 0; j < 19; j++) {
            const dx = (mini ? 234 : 279) * (j / 18 - 0.5),
              done = j / 18 <= f;
            ctx.fillStyle = tint(done ? 0.83 : 0.22);
            ctx.fillRect(
              Math.round(cx + dx),
              Math.round(y + (mini ? 26 : 38) + 1.5 * Math.sin(j * 0.86 + age / 380)),
              6,
              2,
            );
          }
        }
        label(labelText, cx, cy + (mini ? 38 : 78), mini ? 19 : 23, 1, 600);
        break;
      }
      title(s.purpose === 'id' ? '声网听写 · 鲸名' : ai ? '回复 AI 小屿' : '声网听写 · 文字');
      wave(cx, cy - 15, t, mini ? 2 : 3);
      main(s.title, middle);
      helper('双击取消');
      break;
    case 'assistant':
      if (s.real) return assistantScene(p, s, t);
      title(s.title);
      if (s.caption) paragraphs(p, s.caption, cy);
      else {
        whale(ctx, cx - 6, cy, mini ? 2 : 4, t, { joy: 0.6 });
      }
      helper(s.resume ? '双击结束' : '轻点结束 · 双击返回');
      break;
  }
}
export function drawLens(ctx, w, h, s, now = Date.now()) {
  if (!ctx || !s || w <= 0 || h <= 0) return;
  const t = Math.max(0, now - (s.at ?? now));
  ctx.clearRect(0, 0, w, h);
  const p = painter(ctx, w, h);
  const { mini, cx, cy, title, label, helper } = p;
  if (
    s.real &&
    !s.rows &&
    ['settings', 'profile', 'heartSettings', 'gender', 'interact', 'personal'].includes(s.phase)
  )
    s = { ...s, cursor: s.cursor ?? 0, rows: menuRows(s.phase, s) };
  if (s.real && s.rows && !['found', 'personal', 'interact'].includes(s.phase)) {
    drawMenu(p, s, t);
    ctx.flush?.();
    return;
  }
  switch (s.phase) {
    case 'hidden':
      break;
    case 'intro':
    case 'story':
      openingScene(p, s, t);
      break;
    case 'preference':
      selectPreference(p, s, t);
      break;
    case 'welcome':
      preferenceReceipt(p, s, t);
      break;
    case 'incomingLetter':
      incomingLetter(p, s, t);
      break;
    case 'incomingCall':
      incomingCall(p, s, t);
      break;
    case 'ending':
      endingScene(p, s, t);
      break;
    case 'ready':
      homeScene(p, s, t, now);
      break;
    case 'data':
      dataScene(p, s, t, now);
      break;
    case 'frequency':
      frequencyScene(p, s, t, now);
      break;
    case 'interact':
      if (s.real || s.role === 'peer') sameScene(p, s, t);
      else list(p, s);
      break;
    case 'settings':
    case 'heartSettings':
      list(p, s);
      break;
    case 'chargeLevel':
      selectRhythm(p, s, t);
      break;
    case 'impactStyle':
      selectStyle(p, s, t);
      break;
    case 'id':
      title('鲸名');
      label(s.name, cx, cy - (mini ? 12 : 16), mini ? 24 : 29, 1, 600);
      label('声网听写 · 1 至 12 个字符', cx, cy + (mini ? 19 : 28), mini ? 15 : 18, 0.8);
      helper('轻点开始听写 · 双击返回');
      break;
    case 'threshold':
      title('心动阈值');
      label(s.value + ' 分', cx, cy - (mini ? 12 : 20), mini ? 31 : 44, 1, 600);
      icon(ctx, 'up', cx - 75, cy - 13, 2);
      icon(ctx, 'down', cx + 75, cy - 13, 2);
      label('仅匹配高于此分数的目标', cx, cy + (mini ? 19 : 32), mini ? 15 : 18, 0.84);
      helper('滑动调分 · 轻点保存 · 双击取消');
      break;
    case 'probeResult':
      title('网络自检');
      label(s.title, cx, cy - 12, mini ? 22 : 25, 1, 600);
      label(s.tip, cx, cy + (mini ? 17 : 24), mini ? 16 : 18, 0.8);
      helper('轻点复查 · 双击返回');
      break;
    case 'locating':
    case 'search':
      searching(p, s, t);
      break;
    case 'found':
      foundScene(p, s, t, now);
      break;
    case 'personal':
      personalScene(p, s, t);
      break;
    case 'recordDetail':
      title('已记录此刻');
      whale(ctx, cx - (mini ? 69 : 89), cy, mini ? 2 : 4, t, { joy: 0.61 });
      label(s.score + ' 分', cx + (mini ? 62 : 91), cy - (mini ? 8 : 14), mini ? 22 : 28, 1, 600);
      label(
        s.tip ||
          (s.feedback === 'like'
            ? '已标记心动'
            : s.feedback === 'dislike'
              ? '已标记误触'
              : '仅自己可见'),
        cx + (mini ? 62 : 91),
        cy + (mini ? 19 : 25),
        mini ? 14 : 16,
        0.78,
      );
      helper(s.wearable ? '轻点标注心动反馈 · 双击返回' : '双击返回');
      break;
    case 'empty':
      emptyScene(p, t);
      break;
    case 'pair':
      pairScene(p, s, t);
      break;
    case 'compose':
    case 'questions':
    case 'tone':
    case 'attachment':
    case 'confirmLetter':
    case 'unread':
      letterPage(p, s, t);
      break;
    case 'invite':
    case 'pending':
    case 'approved':
    case 'joining':
    case 'room':
    case 'text':
    case 'review':
    case 'dictate':
    case 'assistant':
      conversation(p, s, t);
      break;
    default: {
      if (s.preference && ['saving', 'saveError'].includes(s.phase)) {
        preferenceReceipt(p, s, t);
        break;
      }
      const busy = [
        'probe',
        'boot',
        'saving',
        'retaining',
        'recording',
        'sending',
        'suggesting',
        'preparing',
        'attaching',
        'delivering',
      ].includes(s.phase);
      if (busy) p.wave(cx, cy - (mini ? 20 : 32), t, 2);
      else whale(ctx, cx - 7, cy - (mini ? 28 : 48), mini ? 2 : 3, t);
      label(s.title, cx, cy + (mini ? 18 : 30), mini ? 21 : 25, 1, 600);
      helper(s.tip || (busy ? '双击返回' : ''));
      break;
    }
  }
  ctx.flush?.();
}

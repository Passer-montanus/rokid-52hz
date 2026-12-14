import { icon, tint, whale } from './pixel.js';
import { FRESH_MS, glyphs, messageLines } from './model.js';
import { modelLabel } from './menus.js';
import { water } from './paint.js';

export function liveLabel(s, now, clock = false) {
  if (s.liveStatus === 'offline') return '刷新失败';
  if (s.replay && !s.wearable) return '无实时数据';
  if (!s.sample) return s.liveStatus === 'expired' ? '采样已过期' : '暂无实时数据';
  const age = now - s.sample.sampledAt;
  if (age < 0 || age >= FRESH_MS) return '采样已过期';
  if (!s.sample.bpm) return '暂无心率';
  if (!clock) return '实时 ' + s.sample.bpm + ' 次/分';
  const d = new Date(s.sample.sampledAt);
  return (
    '采样 ' +
    [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
  );
}

export function personalHz(s) {
  return s.history?.band?.label || '频率积累中';
}

const groupTitles = {
  settings: '设置',
  profile: '我的资料',
  heartSettings: '心动设置',
  gender: '我的性别',
  voiceModel: '语音模型',
  feedback: '这次心动了吗？',
};

// One geometry for drawing, focus and offline hit testing. Fit every primary
// setting on the short lens; a focus change must not move the other rows.
export function menuLayout({ mini, cx, cy, w }, s) {
  const count = s.rows.length;
  const visible = mini ? Math.min(4, count) : count;
  const start = Math.max(0, Math.min(count - visible, s.cursor - 1));
  const pitch = mini ? (visible === 4 ? 32 : visible < 3 ? 46 : 40) : Math.min(68, 264 / visible);
  const left = mini ? 23 : 36;
  const width = w - left * 2;
  const top = cy + (mini ? 15 : 26) - ((visible - 1) * pitch) / 2;
  return { count, visible, start, pitch, width, left, top };
}

export function drawMenu(p, s, t = 0) {
  const { ctx, mini: m, label, panel } = p;
  const { count, visible, start, pitch, width, left, top } = menuLayout(p, s);
  const title = s.title || groupTitles[s.phase] || '';
  const hint = s.tip || (s.phase === 'voiceModel' ? '当前 ' + modelLabel(s.models) : '');
  const right = left + width,
    head = m ? 16 : 37;
  const inset = m ? 48 : 79;
  whale(ctx, left + (m ? 17 : 30), head + Math.sin(t / 620) * (m ? 1 : 2), m ? 1 : 2, t, {
    joy: 0.35,
  });
  const titleWidth = hint ? (m ? 158 : 146) : width - inset - (m ? 50 : 64);
  label(title, left + inset, head, m ? 18 : 24, 1, 600, 'left', titleWidth);
  if (hint)
    label(hint, right, head, m ? 13 : 16, 0.84, 500, 'right', width - inset - titleWidth - 12);
  else
    for (let i = 0; i < count; i++) {
      const x = right - (count - 1 - i) * (m ? 11 : 15);
      ctx.fillStyle = tint(s.cursor === i ? 1 : 0.36);
      ctx.fillRect(x - (s.cursor === i ? 4 : 2), head - 2, s.cursor === i ? 8 : 4, 4);
    }
  for (let k = 0; k < visible; k++) {
    const i = start + k,
      row = s.rows[i],
      active = s.cursor === i,
      y = top + k * pitch;
    const height = pitch - (m ? 3 : 7),
      alpha = active ? 1 : 0.75;
    if (active) panel(left, y - height / 2, width, height, true);
    icon(ctx, row.icon, left + (m ? 28 : 37), y, m ? 2 : 3, alpha);
    label(
      row.label,
      left + (m ? 54 : 72),
      y,
      m ? 17 : 23,
      alpha,
      active ? 600 : 500,
      'left',
      m ? 155 : 125,
    );
    label(
      row.detail,
      right - (m ? 39 : 53),
      y,
      m ? 16 : 19,
      active ? 0.94 : 0.72,
      500,
      'right',
      m ? 174 : 148,
    );
    icon(ctx, 'arrow', right - (m ? 18 : 24), y, m ? 1.5 : 2, active ? 1 : 0.53);
  }
}

export function personalLayout({ mini, h }, s) {
  const nearby = s.phase === 'interact';
  return {
    rowY: h - (nearby ? (mini ? 26 : 53) : mini ? 27 : 58),
    size: nearby ? 147 : 166,
    height: mini ? 34 : 46,
  };
}

// Split by grapheme, preferring a complete clause near a page boundary.
// The relay can send partial replacements; keep the newest page in view
// during streaming, then cycle from the start for hands-free reading.
export function captionPages(text, mini) {
  const words = glyphs(text),
    limit = mini ? 28 : 34,
    pages = [];
  for (let i = 0; i < words.length;) {
    let end = Math.min(i + limit, words.length);
    if (end < words.length) {
      for (let j = end; j >= end - 7; j--) {
        if (/[。！？；，、：.!?,;:…]/u.test(words[j - 1])) {
          end = j;
          break;
        }
      }
    }
    let lines = messageLines(words.slice(i, end).join(''));
    if (mini && lines.some((line) => glyphs(line).length > 15)) {
      const middle = i + Math.ceil((end - i) / 2);
      lines = [words.slice(i, middle).join(''), words.slice(middle, end).join('')];
    }
    pages.push(lines);
    i = end;
  }
  return pages;
}

export function assistantScene(p, s, t) {
  const { ctx, mini: m, cx, h, label, pad, w } = p;
  // A local caption track does not establish a model, microphone, or
  // picture-sharing session. Only the host renderer can opt into this view.
  const captionsOnly = s.captionsOnly === true;
  const model =
    s.voiceModel === 'gemini-live'
      ? 'Gemini Live'
      : s.voiceModel === 'minimax'
        ? 'MiniMax'
        : '模型未确认';
  const text = s.transcript || s.caption || '';
  const answer = !!(text && s.answer),
    both = answer && s.question;
  const title = s.resume
    ? '轻点恢复声音'
    : answer
      ? '鲸遇'
      : !captionsOnly && s.listening
        ? '聆听中'
        : !captionsOnly && !text && !s.connected
          ? '正在连接'
          : '问问鲸遇';
  const y = m ? 16 : 34;
  icon(ctx, 'voice', pad + 10, y, m ? 2 : 3, 0.95);
  label(title, pad + (m ? 31 : 36), y, m ? 16 : 20, 0.98, 600, 'left', m ? 126 : 151);
  if (!captionsOnly) label(model, w - pad, y, m ? 14 : 17, 0.78, 500, 'right', m ? 121 : 130);
  const status =
    s.audioStatus === 'silent'
      ? '未检测到原声'
      : s.noCaptions
        ? '字幕不可用'
        : !s.receipt && s.audioStatus === 'incoming'
          ? '已收到原声'
          : s.saved
            ? '已记录此刻'
            : s.receiptError
              ? '记录未确认'
              : '';
  label(status, cx + 9, y, m ? 13 : 15, 0.74, 500, 'center', m ? 126 : 117);
  const x = m ? 79 : 235,
    wy = m ? 82 : both ? 101 : 111;
  p.glints(x, wy, m ? 49 : 86, t);
  whale(ctx, x, wy + Math.sin(t / 445) * (m ? 1 : 3), m ? 3 : 4, t, {
    sing: answer ? 0.4 + 0.4 * Math.sin(t / 132) : 0,
    joy: answer ? 0.65 : 0.2,
  });
  const tx = m ? 305 : cx,
    base = m ? 85 : 214;
  if (both) {
    // Keep the entire latest question readable. Incoming answer deltas must
    // not restart its pagination, even on the short lens.
    const parts = glyphs(s.question),
      limit = m ? 19 : 23;
    const partsPerPage = limit - 2;
    const age = Math.max(0, s.at + t - (s.questionAt ?? s.at));
    const start = (Math.floor(age / 3800) % Math.ceil(parts.length / partsPerPage)) * partsPerPage;
    const question =
      parts.length <= limit
        ? s.question
        : (start ? '…' : '') +
          parts.slice(start, start + partsPerPage).join('') +
          (start + partsPerPage < parts.length ? '…' : '');
    label(question, tx, m ? 43 : 167, m ? 15 : 18, 0.58, 500, 'center', m ? 296 : 418);
  }
  if (!text) {
    const prompt = captionsOnly
      ? '准备中'
      : !s.connected
        ? '连接中'
        : s.listening
          ? '我在听'
          : '麦克风已关';
    if (!captionsOnly && s.listening)
      for (const d of [-1, 1]) p.wave(tx + d * (m ? 68 : 88), base, t, 1.7);
    label(prompt, tx, base, m ? 21 : 25, 0.93, 550);
  } else {
    const pages = captionPages(text, m);
    const age = Math.max(0, s.at + t - (s.captionAt ?? s.at));
    const page = (pages.length - 1 + Math.floor(age / 3800)) % pages.length;
    const lines = pages[page];
    const mid = both ? base + (m ? 5 : 14) : base;
    lines.forEach((line, i) =>
      label(
        line,
        tx,
        mid + (i - (lines.length - 1) / 2) * (m ? 28 : 36),
        m ? 20 : 25,
        1,
        550,
        'center',
        m ? 302 : 421,
      ),
    );
    if (pages.length > 1)
      label(page + 1 + ' / ' + pages.length, m ? 80 : 412, m ? 120 : 276, m ? 12 : 14, 0.78);
  }
  const note = s.localNotice
    ? '本机回执 · ' + s.localNotice
    : s.noCaptions && s.audioStatus === 'silent'
      ? '字幕不可用'
      : s.demoPeer === 'ai'
        ? '与 AI 小屿同频 · 仅自己可见'
        : !captionsOnly && s.route === 'personal'
          ? s.voiceModel === 'gemini-live'
            ? s.wearable
              ? '直接问画面里的字 · 说「看看这张快照」可发图'
              : '默认不传图 · 说「看看这张快照」才发给 Gemini Live'
            : s.voiceModel === 'minimax'
              ? s.wearable
                ? '直接问画面里的字'
                : 'MiniMax · 仅语音'
              : '默认不传图'
          : '';
  label(note, cx, h - (m ? 15 : 30), m ? 13 : 16, 0.78, 500, 'center', w - pad * 2);
  if (!note && captionsOnly)
    water(ctx, cx, m ? 144 : 313, m ? 119 : 139, t, m ? 0.54 : 0.89, answer ? 0.4 : 0.95, 0.75);
  else if (!note && !m) p.wave(cx, 313, t, 1.8, 0.75);
}

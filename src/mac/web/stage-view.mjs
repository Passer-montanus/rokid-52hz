import { drawLens } from '../../agent/pages/meet/hud.js';
import { painter } from '../../agent/pages/meet/painter.js';
import { icon, whale } from '../../agent/pages/meet/pixel.js';
import { drawLetterResponse, GESTURE_MS } from '../../agent/pages/meet/courier.js';
import { glyphs, messageLines } from '../../agent/pages/meet/model.js';

function textBlock(p, text) {
  const lines = messageLines(text);
  const gap = p.mini ? 24 : 36;
  const y = p.cy + (p.mini ? -5 : 5) - (gap * (lines.length - 1)) / 2;
  lines.forEach((line, index) =>
    p.label(line, p.cx, y + index * gap, p.mini ? 19 : 24, 1, 500, 'center', p.w - 42),
  );
}
function letter(p, s, now) {
  const { ctx, w, h, mini: m, label, cx } = p;
  const t = now - s.gestureAt;
  if (s.gesture !== 'none' && t < GESTURE_MS) {
    ctx.save();
    const scale = m ? 0.69 : 0.84;
    ctx.translate(cx * (1 - scale), m ? -5 : -6);
    ctx.scale(scale, scale);
    drawLetterResponse(ctx, w, h, s.gesture, t);
    ctx.restore();
  } else {
    icon(ctx, 'send', m ? 39 : 49, m ? 23 : 49, m ? 2 : 3);
    label(
      s.item.from === 'sender' ? 'Ta 的来信' : '我的回信',
      m ? 63 : 78,
      m ? 23 : 49,
      m ? 17 : 21,
      1,
      600,
      'left',
    );
  }
  if (s.count > 1)
    label(s.page + 1 + ' / ' + s.count, w - 25, m ? 22 : 48, m ? 14 : 17, 0.73, 500, 'right');
  textBlock(p, s.item.text);
  const pitch = (w - 28) / s.actions.length;
  const cy = h - (m ? 24 : 47);
  const bw = Math.min(pitch - 5, 134),
    bh = m ? 34 : 43;
  s.actions.forEach((action, i) => {
    let text = action;
    if (action === '播放原声')
      text = { loading: '正在读取', playing: '停止播放', error: '重试播放' }[s.playing] || action;
    const x = cx + (i - (s.actions.length - 1) / 2) * pitch;
    if (s.cursor === i) p.panel(x - bw / 2, cy - bh / 2, bw, bh, true);
    label(text, x, cy, m ? 16 : 18, s.cursor === i ? 1 : 0.73, 550, 'center', bw - 13);
  });
}

// P01–P12 transitions, silhouettes, the peer pair and both invitations
// belong to the shared lens renderer. Only peer-specific detail is added here.
export function drawStage(ctx, w, h, s, now = Date.now()) {
  if (!s) return ctx.clearRect(0, 0, w, h);
  // Hold the first silent frame while the end or decline receipt is pending.
  if (s.phase === 'peerClosing') return drawLens(ctx, w, h, { phase: 'ending', at: now }, now);
  if (!s.phase.startsWith('peer')) {
    drawLens(ctx, w, h, s, now);
    if (s.phase === 'incomingCall' && s.step === 'talk' && (s.blocked || s.muted))
      painter(ctx, w, h).label(
        s.blocked ? '轻点恢复声音' : '已静音',
        w - 23,
        h - (h < 215 ? 24 : 48),
        15,
        0.94,
        550,
        'right',
        142,
      );
    return;
  }
  ctx.clearRect(0, 0, w, h);
  const p = painter(ctx, w, h);
  const { mini: m, cx, cy, label } = p;
  if (s.phase === 'peerLetter') return letter(p, s, now);
  if (s.phase === 'peerFolded') {
    drawLens(ctx, w, h, { phase: 'interact', at: s.at, real: true, role: 'peer' }, now);
    icon(ctx, s.kind === 'voice' ? 'headphones' : 'envelope', 428, m ? 23 : 44, m ? 2 : 3);
    if (s.kind === 'voice') icon(ctx, 'dot', 447, m ? 14 : 28, 1.5);
  } else if (s.phase === 'peerName' || s.phase === 'peerReply') {
    const name = s.phase === 'peerName';
    p.title(name ? '修改鲸名' : '写回信');
    const chars = glyphs(s.text);
    textBlock(p, chars.length ? chars.slice(-36).join('') : '请用键盘输入');
    p.helper(s.tip || (name ? '轻点预览 · 双击取消' : chars.length + ' 字 · 轻点预览'));
  } else if (s.phase === 'peerReview') {
    p.title('确认回信');
    textBlock(p, s.pages[s.page].text);
    const more = s.page + 1 < s.pages.length;
    const count = s.pages.length > 1 ? s.page + 1 + ' / ' + s.pages.length + '　' : '';
    p.helper(count + (s.tip || (more ? '轻点下一页' : '轻点送出')) + ' · 双击修改');
  } else {
    whale(ctx, cx, cy - (m ? 30 : 49), m ? 2 : 4, now - s.at, { joy: 0.33 });
    label(s.title, cx, cy + (m ? 17 : 37), m ? 20 : 25, 1, 600);
    if (s.tip) label(s.tip, cx, cy + (m ? 48 : 83), m ? 15 : 18, 0.78);
  }
}

import { glyphs, messageLines } from '../../agent/pages/meet/model.js';
import { el, button, screen, mode } from './controls.mjs';
import { illustration } from './invitation.mjs';
import { clipPlayer, loadClip } from './recording.mjs';

// The first receipt creates this view once. Polls and replies only change
// the pages. Keep a complete grapheme and its joiners together across turns.
function pagesOf(messages) {
  const result = [];
  for (const [index, message] of messages.entries()) {
    const chars = glyphs(message.text);
    for (let i = 0; i < chars.length; i += 36) {
      result.push({
        first: index === 0,
        from: message.from,
        lines: messageLines(chars.slice(i, i + 36).join('')),
      });
    }
  }
  return result;
}

export function reader(frame, allowed) {
  const first = frame.messages[0],
    id = frame.id;
  const area = el('section', undefined, 'chat');
  const body = el('div', undefined, 'messages');
  body.setAttribute('aria-live', 'polite');
  const bar = el('div', undefined, 'reading');
  const author = el('span');
  const count = el('span');
  const controls = el('div', undefined, 'pages');
  const prev = button('‹', () => go(index - 1), '', 'prev-page');
  const next = button('›', () => go(index + 1), '', 'next-page');
  prev.setAttribute('aria-label', '上一页');
  next.setAttribute('aria-label', '下一页');
  controls.append(prev, count, next);
  bar.append(author, controls);
  area.append(body, bar);
  screen.replaceChildren(area);
  let index = 0,
    pages = pagesOf(frame.messages),
    art,
    gesture,
    playback,
    play,
    closed = false;
  const onOriginal = () => !closed && pages[index]?.first && !!first?.hasVoice;
  if (first?.hasVoice) {
    const clientId = first.clientId;
    const label = mode === 'local' ? '播放合成语音' : '播放原声';
    play = button(label, () => void playback.toggle(), '', 'play-clip');
    play.dataset.playback = 'idle';
    play.title = '仅主动播放，文字提示不代表声音已经核验';
    playback = clipPlayer({
      allowed: () => onOriginal() && allowed(id),
      load: (signal) => loadClip({ id, clientId }, signal),
      update: (state) => {
        play.textContent =
          state === 'idle' ? label : state === 'error' ? '播放失败，重试' : '停止播放';
        play.dataset.playback = state;
      },
    });
  }
  function stopArt() {
    art?.close();
    art = undefined;
    gesture?.remove();
    gesture = undefined;
    delete area.dataset.gesture;
  }
  function show() {
    const page = pages[index];
    if (!page) {
      body.replaceChildren(el('p', '可以开始聊天了', 'placeholder'));
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    author.textContent = page.from === 'peer' ? '我' : frame.from;
    const text = el('p', undefined, page.from === 'peer' ? 'mine' : '');
    for (const line of page.lines) text.append(el('span', line));
    body.replaceChildren(text);
    if (onOriginal()) {
      if (!play.isConnected) bar.insertBefore(play, controls);
    } else {
      playback?.stop();
      play?.remove();
    }
    if (!page.first) stopArt();
    controls.hidden = pages.length < 2;
    count.textContent = index + 1 + ' / ' + pages.length;
    prev.disabled = index === 0;
    next.disabled = index === pages.length - 1;
  }
  function go(i) {
    if (!closed && allowed(id) && i >= 0 && i < pages.length && index !== i) {
      index = i;
      stopArt();
      show();
    }
  }
  const arrows = (event) => {
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.target.matches('input,textarea,[contenteditable]')
    )
      return;
    const delta = ['ArrowRight', 'ArrowDown'].includes(event.key)
      ? 1
      : ['ArrowLeft', 'ArrowUp'].includes(event.key)
        ? -1
        : 0;
    if (!delta) return;
    event.preventDefault();
    go(index + delta);
  };
  document.addEventListener('keydown', arrows);
  show();
  if (first?.gesture === 'pat' || first?.gesture === 'stroke') {
    area.dataset.gesture = first.gesture;
    gesture = el('span', first.gesture === 'pat' ? '拍一拍' : '摸一摸', 'gesture');
    area.append(gesture);
    art = illustration(area, first.gesture, { done: stopArt });
  }
  return {
    update(messages) {
      if (closed) return;
      const oldCount = pages.length;
      pages = pagesOf(messages);
      // Don't skip unread pages if a reply arrives in the middle of a letter.
      if (index === oldCount - 1 && pages.length > oldCount) index = oldCount;
      index = Math.max(0, Math.min(index, pages.length - 1));
      show();
    },
    close() {
      closed = true;
      document.removeEventListener('keydown', arrows);
      stopArt();
      playback?.stop();
      pages = [];
      area.remove();
    },
  };
}

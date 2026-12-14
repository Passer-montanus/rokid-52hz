import { actions, button, el, hint, options, scene, screen, size, status } from './controls.mjs';
import { openInk } from './ink.mjs';

// A separate Ink application bound only to the peer listener. Opening a
// notification just launches this entry point. Only its own Enter event can
// confirm an action and no payload is carried over from the Mac interface.
export function inbox(exit) {
  let session,
    generation = 0;
  const keys = ['ArrowUp', 'ArrowDown', 'Enter', 'Backspace'];
  function keyboard(event) {
    if (event.repeat && (event.code === 'Enter' || event.code === 'Space')) {
      event.preventDefault();
      return;
    }
    if (
      event.isComposing ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      !keys.includes(event.code) ||
      (event.target.tagName === 'BUTTON' && event.code === 'Enter')
    )
      return;
    event.preventDefault();
    if (!event.repeat) session?.press(event.code);
  }
  function close() {
    generation++;
    window.removeEventListener('keydown', keyboard);
    session?.close();
    session = undefined;
  }
  async function open() {
    close();
    const version = generation;
    const canvas = el('canvas');
    canvas.width = 480;
    canvas.height = size();
    canvas.tabIndex = 0;
    canvas.setAttribute('aria-label', 'Ink Web 收件页');
    canvas.onclick = (event) => {
      const bounds = canvas.getBoundingClientRect();
      session?.tap(
        ((event.clientX - bounds.left) * canvas.width) / bounds.width,
        ((event.clientY - bounds.top) * canvas.height) / bounds.height,
      );
    };
    status('inboxBoot', '加载收件页');
    screen.replaceChildren(canvas);
    hint.textContent = '仅从本机接收端查询当前状态';
    actions.replaceChildren();
    const back = button('回到模拟应用', exit, 'link', 'app-mac');
    options.replaceChildren(back);
    const current = () => generation === version;
    try {
      const view = await openInk({
        inbox: true,
        canvas,
        current,
        exit: () => {
          if (current()) exit();
        },
      });
      if (!current()) {
        view.close();
        return;
      }
      session = view;
      window.addEventListener('keydown', keyboard);
      status('inbox', 'Ink 收件页');
      for (const [key, name, id] of [
        ['ArrowUp', '上滑 ↑', 'up'],
        ['Enter', '轻点', 'tap'],
        ['ArrowDown', '下滑 ↓', 'down'],
        ['Backspace', '双击返回', 'back'],
      ])
        actions.append(button(name, () => session?.press(key), id === 'tap' ? 'primary' : '', id));
      hint.textContent = '本机 Ink Web · 轻点看选项，滑动选择，轻点确认。仅合成样例';
    } catch {
      if (!current()) return;
      status('inboxError', '收件页不可用');
      scene('暂时打不开', '请检查本机 Ink 运行时和收件页');
      hint.textContent = '可返回模拟应用';
    }
  }
  return { open, close };
}

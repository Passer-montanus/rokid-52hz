import { api } from './controls.mjs';

let owner;
export async function openInk({
  canvas,
  shot,
  exit,
  current,
  selection,
  sentence,
  observe,
  setLevel,
  inbox = false,
}) {
  const { createInkView, setInkRequestInterceptor, clearInkRequestInterceptor } =
    await import('/ink/index.js');
  const ink = crypto.randomUUID();
  const files = await api(inbox ? '/inbox-bundle' : '/lens-bundle', undefined, { ink });
  let view,
    closed = false;
  function close() {
    if (closed) return;
    closed = true;
    void api('/ink/exit', {}, { ink, keepalive: true }).catch(() => {});
    try {
      view?.setOnCloseRequested(null);
      view?.destroy();
    } finally {
      if (owner === ink) {
        owner = undefined;
        clearInkRequestInterceptor();
      }
    }
  }
  try {
    view = await createInkView({
      width: canvas.width,
      height: canvas.height,
      scaleFactor: 1,
      canvas,
      themeName: 'yodaos-sprite-greenonly',
      permissionChecks: true,
      permissionRequests: true,
      scriptExecution: { timeoutMs: 10000 },
      hostCapabilities: {
        permissions: {
          request: ({ permissions }) =>
            permissions.map((name) => ({ name, granted: !inbox && name === 'camera' })),
        },
        media: {
          takePhoto: async () => {
            if (inbox) throw Error('camera_disabled');
            return { data: shot(), mimeType: 'image/jpeg' };
          },
          getUserMedia: async () => {
            throw Error('microphone_disabled');
          },
        },
      },
    });
    if (!current()) {
      close();
      return { close };
    }
    owner = ink;
    setInkRequestInterceptor(({ url, method, headers }) => {
      const target = new URL(url, location.origin);
      if (closed || !current() || target.origin !== location.origin)
        return { action: 'block', reason: 'local_only' };
      const updated = { ...headers, 'X-Jingyu-Ink': ink };
      if (inbox) {
        if (
          !['/api/encounter', '/api/encounter/receiving', '/api/encounter/play'].includes(
            target.pathname,
          )
        )
          return { action: 'block', reason: 'inbox_only' };
        return { action: 'rewrite', headers: updated };
      }
      const input = new Headers(headers);
      if (target.pathname === '/ink-source') {
        if (method === 'POST') observe(null);
        else {
          updated['X-Jingyu-Scene'] = selection();
          updated['X-Jingyu-Sentence'] = sentence();
        }
      }
      if (target.pathname === '/api/match') {
        if (input.get('X-Jingyu-Follow') === '1') observe(0);
        // Only the simulator's shortcut needs the level. The actual gesture
        // decision remains inside the unmodified lens, also for manual input.
        void api('/ink-source', undefined, { ink })
          .then(({ chargeLevel }) => {
            if (current()) setLevel(chargeLevel);
          })
          .catch(() => {});
      }
      if (target.pathname === '/api/track') observe(Number(input.get('X-Jingyu-Seq')));
      if (target.pathname === '/api/track/end') observe(null);
      return { action: 'rewrite', headers: updated };
    });
    view.setOnCloseRequested(() =>
      queueMicrotask(() => {
        if (!closed) exit();
      }),
    );
    view.openBundle({
      appId: inbox ? 'jingyu-inbox' : 'jingyu-local',
      files,
      hostOptions: { initialTarget: '_blank', initialFocus: 'focus' },
    });
    view.startRendering();
    return {
      tap(x, y) {
        if (closed || !inbox) return;
        view.focus();
        view.notifyUserInteraction();
        view.dispatchPointer('pointerdown', x, y, 1, 0);
        view.dispatchPointer('pointerup', x, y, 1, 0);
      },
      press(code) {
        if (closed) return;
        view.focus();
        view.notifyUserInteraction();
        view.dispatchInput('keydown', code);
        view.dispatchInput('keyup', code);
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

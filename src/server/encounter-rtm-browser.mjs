import { openRtmHost } from './voice/caption-browser.js';
import { bounded } from '../agent/lib/agora-aiui/errors.js';

// Runs inside a fresh browser context for this endpoint. Only a short-lived RTM
// login token crosses the process boundary. The certificate always stays in Node.
export async function loginEndpoint({ appId, userId, target }) {
  const client = new globalThis.AgoraRTM.RTM(appId, userId, {
    logLevel: 'none',
    logUpload: false,
    useStringUserId: true,
  });
  let ready = false,
    closed = false;
  const fail = () => {
    if (!closed) {
      ready = false;
      void globalThis.pairDisconnected().catch(() => {});
    }
  };
  client.addEventListener('linkState', ({ currentState }) => {
    if (
      ['FAILED', 'DISCONNECTED', 'SUSPENDED'].includes(currentState) ||
      (ready && currentState !== 'CONNECTED')
    )
      fail();
  });
  client.addEventListener('tokenPrivilegeWillExpire', () => {
    if (!closed)
      void globalThis
        .pairToken()
        .then((token) => {
          if (!closed) return client.renewToken(token);
        })
        .catch(fail);
  });
  client.addEventListener('message', (event) => {
    if (
      !ready ||
      closed ||
      event.channelType !== 'USER' ||
      event.publisher !== target ||
      event.customType !== 'jingyu.r1' ||
      typeof event.message !== 'string' ||
      event.message.length > 8192
    )
      return;
    void globalThis.pairReceipt(event.message).catch(fail);
  });
  globalThis.pairLogout = async () => {
    closed = true;
    ready = false;
    await client.logout();
  };
  await client.login({ token: await globalThis.pairToken() });
  if (closed) throw new Error('closed');
  ready = true;
  globalThis.pairPublish = async (wire) => {
    if (!ready || closed) throw new Error('offline');
    await client.publish(target, wire, {
      channelType: 'USER',
      customType: 'jingyu.r1',
      storeInHistory: false,
    });
  };
}

export async function openRtmPair({
  appId,
  ids,
  tokenFor,
  receive,
  disconnected,
  executablePath,
  signal,
}) {
  const { browser, url } = await openRtmHost(executablePath);
  const pages = new Map();
  let closing;
  const lost = () => {
    if (!closing && !signal.aborted) disconnected();
  };
  browser.once('disconnected', lost);
  function close() {
    closing ??= Promise.resolve().then(async () => {
      signal.removeEventListener('abort', release);
      await Promise.all(
        [...pages.values()].map((page) =>
          bounded(() => page.evaluate(() => globalThis.pairLogout?.()), 800),
        ),
      );
      await browser.close();
    });
    return closing;
  }
  const release = () => {
    void close().catch(() => {});
  };
  signal.addEventListener('abort', release, { once: true });
  async function login(role, opposite) {
    signal.throwIfAborted();
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    pages.set(role, page);
    page.once('error', lost);
    page.once('close', lost);
    await page.goto(url);
    await page.addScriptTag({ url: url + '/rtm.js' });
    const valid = () => !signal.aborted && !closing && page.url() === url + '/';
    await page.exposeFunction('pairToken', () => {
      if (!valid()) throw new Error('closed');
      return tokenFor(role);
    });
    await page.exposeFunction('pairReceipt', (wire) => {
      if (valid()) receive(role, wire);
    });
    await page.exposeFunction('pairDisconnected', lost);
    signal.throwIfAborted();
    await page.evaluate(loginEndpoint, { appId, userId: ids[role], target: ids[opposite] });
  }
  try {
    await Promise.all([login('sender', 'peer'), login('peer', 'sender')]);
    signal.throwIfAborted();
    return {
      publish(role, wire) {
        signal.throwIfAborted();
        return pages.get(role).evaluate((value) => globalThis.pairPublish(value), wire);
      },
      close,
    };
  } catch {
    await close().catch(() => {});
    throw new Error('rtm_login_failed');
  }
}

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import puppeteer from 'puppeteer-core';
import { bounded } from '../../agent/lib/agora-aiui/errors.js';

const require = createRequire(import.meta.url);
const captionError = () => new Error('The live caption subscription is unavailable.');

// Chrome helpers on macOS can inherit pipe descriptors after the browser
// process exits. Do not wait for EOF from an unrelated helper. The streams
// belong to this one headless launch, never to a connected user browser.
export function releaseHostPipesOnExit(child) {
  if (!child) return;
  const release = () => {
    for (const pipe of child.stdio) {
      if (pipe && !pipe.destroyed) pipe.destroy();
    }
  };
  if (child.exitCode !== null || child.signalCode !== null) release();
  else child.once('exit', release);
}

// Only aggregate integers from the local relay browser may reach the diagnostic log.
function numericSample(value) {
  const { width, height, mean, p95, nearBlackPct } = value ?? {};
  if (![width, height, mean, p95, nearBlackPct].every(Number.isSafeInteger)) return null;
  return { width, height, mean, p95, nearBlackPct };
}

export async function openRtmHost(executablePath) {
  const assets = new Map();
  assets.set('/', '<!doctype html><meta charset="utf-8"><title>Caption subscriber</title>');
  assets.set('/rtm.js', await readFile(require.resolve('agora-rtm')));
  for (const name of ['rtm-transcripts.js', 'transcripts.js', 'errors.js']) {
    assets.set(
      '/' + name,
      await readFile(new URL('../../agent/lib/agora-aiui/' + name, import.meta.url)),
    );
  }
  assets.set('/photo-rtm.js', await readFile(new URL('./photo-rtm.js', import.meta.url)));
  const server = createServer((request, response) => {
    const asset = assets.get(request.url);
    if (request.method !== 'GET' || !asset) {
      response.writeHead(404).end();
      return;
    }
    response
      .writeHead(200, {
        'Content-Type': request.url === '/' ? 'text/html' : 'text/javascript',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': "frame-src 'none'; frame-ancestors 'none'; base-uri 'none'",
      })
      .end(asset);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const browser = await puppeteer.launch({
      ...(executablePath ? { executablePath } : { channel: 'chrome' }),
      headless: true,
      pipe: true,
      timeout: 15000,
    });
    releaseHostPipesOnExit(browser.process());
    browser.once('disconnected', () => server.close());
    return { browser, url: 'http://127.0.0.1:' + server.address().port };
  } catch (error) {
    server.close();
    throw error;
  }
}

/** Keep the official Web Signaling SDK in a browser, isolated from the voice participants. */
export function createCaptionBrowser({ executablePath } = {}) {
  const subscriptions = new Set();
  let host;
  let shutdown;

  function getHost() {
    if (!host) {
      const opening = openRtmHost(executablePath);
      host = opening;
      const forget = () => {
        if (host === opening) host = undefined;
      };
      opening.then(({ browser }) => browser.once('disconnected', forget), forget);
    }
    return host;
  }

  function subscribe(connection, { onUpdate, onState, onPhotoLuminance }) {
    if (shutdown) throw captionError();
    const controller = new AbortController();
    let context;
    let page;
    let closing;
    let previousStatus;
    const photoTrials = new Map();
    function report(status) {
      if (controller.signal.aborted || previousStatus === status) return;
      previousStatus = status;
      onState({ status, error: status === 'failed' ? { code: 'TRANSCRIPTS' } : null });
    }

    async function releaseContext() {
      const current = context;
      context = undefined;
      if (!current) return;
      if (page && !page.isClosed()) {
        // Logout when possible; losing the RTM network must not strand a browser context.
        await bounded(
          () =>
            page.evaluate(() => {
              globalThis.photoSender?.close();
              return globalThis.captionSubscription?.close();
            }),
          800,
        );
      }
      await current.close().catch(() => {});
    }

    const { appId, userId, agentUserId, channel, token } = connection;
    async function connect() {
      const { browser, url } = await getHost();
      controller.signal.throwIfAborted();
      context = await browser.createBrowserContext();
      controller.signal.throwIfAborted();
      page = await context.newPage();
      const failed = () => report('failed');
      page.once('error', failed);
      page.once('close', failed);
      await page.goto(url);
      await page.addScriptTag({ url: url + '/rtm.js' });
      await page.exposeFunction('readCaptionToken', async () => {
        if (controller.signal.aborted || page.url() !== url + '/') throw captionError();
        try {
          return typeof token === 'function' ? await token({ signal: controller.signal }) : token;
        } catch {
          throw captionError();
        }
      });
      await page.exposeFunction('updateCaptions', (messages) => {
        if (!controller.signal.aborted) onUpdate(messages);
      });
      await page.exposeFunction('updateCaptionState', report);
      await page.exposeFunction('reportPhotoLuminance', (photoId, source, sent) => {
        const trial = photoTrials.get(photoId);
        photoTrials.delete(photoId);
        if (!trial || controller.signal.aborted) return;
        const original = numericSample(source);
        const compressed = numericSample(sent);
        if (original && compressed) onPhotoLuminance?.(trial, original, compressed);
      });
      await page.evaluate(
        async (account) => {
          const { createAgoraRtmTranscripts } = await import('/rtm-transcripts.js');
          const { createPhotoSender } = await import('/photo-rtm.js');
          // Share the logged-in caption client's RTM user. Another login would displace it.
          function SessionRtm(...args) {
            const client = new globalThis.AgoraRTM.RTM(...args);
            globalThis.photoSender = createPhotoSender(client, account);
            return client;
          }
          const subscriber = createAgoraRtmTranscripts({ RTM: SessionRtm });
          const feed = subscriber.connect({
            connection: { ...account, token: () => globalThis.readCaptionToken() },
            onUpdate: (messages) => void globalThis.updateCaptions(messages).catch(() => {}),
            onState: ({ status }) => void globalThis.updateCaptionState(status).catch(() => {}),
          });
          globalThis.captionSubscription = feed;
          await feed.ready;
        },
        { appId, userId, agentUserId, channel },
      );
    }

    const ready = connect().catch(async () => {
      report('failed');
      controller.abort();
      await releaseContext();
      subscriptions.delete(close);
      throw captionError();
    });
    function close() {
      if (!closing) {
        controller.abort();
        closing = releaseContext()
          .then(() => ready.catch(() => {}))
          .finally(() => {
            subscriptions.delete(close);
          });
      }
      return closing;
    }
    subscriptions.add(close);
    async function sendPhoto(image, mimeType, trial) {
      if (controller.signal.aborted || !page || page.isClosed()) return 'unavailable';
      if (trial) {
        // An unmeasurable photo must not retain callbacks or hold up later uploads.
        if (photoTrials.size >= 16) photoTrials.delete(photoTrials.keys().next().value);
        photoTrials.set(trial.photoId, trial);
      }
      return page.evaluate(
        async (raw, type, photoId, checkDark) => {
          const { deliverPhoto } = await import('/photo-rtm.js');
          const report = photoId
            ? (source, sent) => globalThis.reportPhotoLuminance(photoId, source, sent)
            : undefined;
          return deliverPhoto(raw, type, globalThis.photoSender, { report, checkDark });
        },
        image,
        mimeType,
        trial?.photoId,
        trial?.photoTrial === '1.0.10/ink-camera',
      );
    }
    return { ready, close, sendPhoto };
  }

  return {
    subscribe,
    close() {
      shutdown ??= (async () => {
        await Promise.all(Array.from(subscriptions, (close) => close()));
        const current = await host?.catch(() => undefined);
        await current?.browser.close();
      })();
      return shutdown;
    },
  };
}

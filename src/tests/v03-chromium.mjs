import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import puppeteer from 'puppeteer-core';
import { tempRoot } from './v03-fixture.mjs';
export const executablePath =
  process.env.PUPPETEER_EXECUTABLE_PATH ||
  [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].find(existsSync);
export const browserTest = { skip: !executablePath && '需要 Chrome 或 Chromium', timeout: 65000 };
export async function localChromium(t) {
  const root = await tempRoot(t);
  const browser = await puppeteer.launch({
    executablePath,
    headless: true,
    env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, LANG: 'en_US.UTF-8' },
    args: [
      '--disable-background-networking',
      '--no-first-run',
      '--disable-sync',
      '--disable-dev-shm-usage',
      '--disable-component-update',
      '--disable-extensions',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  t.after(async () => {
    await browser.close();
  });
  return browser;
}
export async function safePage(t, browser, origin, handler = () => {}) {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const issues = [];
  page.on('pageerror', (error) =>
    issues.push(
      error.name +
        ' ' +
        (error.message + ' ' + (error.stack?.split('\n')[1] || ''))
          .replace(/Bearer\s+\S+/g, '…')
          .slice(0, 220),
    ),
  );
  page.checkLocal = () => assert.deepEqual(issues, [], '网页异常或请求超出本机地址');
  await page.setRequestInterception(true);
  page.on('request', async (request) => {
    const url = new URL(request.url());
    if (url.protocol === 'blob:' || url.protocol === 'data:') return request.continue();
    if (url.origin !== origin) {
      issues.push('非本机请求');
      return request.abort();
    }
    const reply = await handler(url.pathname, request);
    if (reply) return request.respond(reply);
    await request.continue();
  });
  return page;
}

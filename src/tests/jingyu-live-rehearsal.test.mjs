import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { buildRehearsal } from '../scripts/live-rehearsal.mjs';
import puppeteer from 'puppeteer-core';
const executablePath =
  process.env.PUPPETEER_EXECUTABLE_PATH ||
  [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].find(existsSync);
test(
  '双尺寸单人练习可选模型、配对、回信、邀请、加入和挂断，不访问网络、设备或存储',
  { timeout: 28000, skip: !executablePath },
  async (t) => {
    const source = await buildRehearsal();
    assert.ok(
      !/JINGYU_(SENDER|PEER)_TOKEN|AGORA_APP_CERTIFICATE|GEMINI_API_KEY|Bearer [\w.-]{18}|navigator.mediaDevices|localStorage|sessionStorage|indexedDB|fetch\(/.test(
        source,
      ),
    );
    const browser = await puppeteer.launch({
      headless: true,
      executablePath,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    t.after(() => browser.close());
    const page = await browser.newPage();
    page.setDefaultTimeout(5200);
    const faults = [],
      requests = [];
    page.on('pageerror', () => faults.push('error'));
    page.on('request', (req) => {
      requests.push(req.resourceType());
    });
    await page.setContent(source);
    const click = async (selector) => page.click(selector);
    const route = (name) => click('[data-target="' + name + '"]');
    const key = (name) => click('[data-key="' + name + '"]');
    const state = (key) =>
      page.waitForFunction((expected) => scene.app.view().phase === expected, {}, key);
    const selected = () => page.evaluate(() => scene.app.view().models.selected);
    const fits = async () =>
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await state('voiceModel');
    assert.equal(await selected(), 'minimax');
    await key('ArrowUp');
    await key('Enter');
    await state('settings');
    await route('voiceModel');
    await state('voiceModel');
    assert.equal(await selected(), 'gemini-live');
    for (const [i, width] of [360, 728].entries()) {
      await page.setViewport({ width, height: 860 });
      if (i === 1) await click('#size');
      assert.equal(await page.$eval('#lens', (el) => el.height), i ? 352 : 168);
      await route('home');
      await state('ready');
      await fits();
      await key('ArrowUp');
      await state('data');
      await key('ArrowUp');
      await state('choose');
      await key('ArrowUp');
      await key('Enter');
      await state('found');
      for (let i = 0; i < 6; i++) {
        await key(i % 2 ? 'ArrowDown' : 'ArrowUp');
        await delay(130);
      }
      await state('interact');
      await page.waitForFunction(() => scene.clock.now() - scene.app.view().at > 220);
      await fits();
      assert.equal(await page.evaluate(() => scene.app.view().score), 76);
      await key('ArrowDown');
      await key('Enter');
      await state('approved');
      assert.equal(await page.evaluate(() => scene.calls.length), 0);
      await key('Enter');
      await state('room');
      await key('Backspace');
      await page.waitForFunction(() => scene.app.view().phase !== 'room');
      await route('reply');
      await state('text');
      await fits();
      assert.equal(await page.evaluate(() => scene.app.view().messages.length), 2);
      await route('settings');
      await state('settings');
      await fits();
      await key('ArrowUp');
      await key('ArrowUp');
      await key('Enter');
      await state('voiceModel');
    }
    assert.deepEqual(faults, []);
    assert.deepEqual(requests, []);
  },
);

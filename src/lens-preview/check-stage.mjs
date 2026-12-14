// Render the packaged, offline controller on a real canvas. Do not request
// media, launch a listener, or write any frames or profile data to disk.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import puppeteer from 'puppeteer-core';
import { buildCandidate } from './candidate.mjs';

const html = await readFile(new URL('./candidate.html', import.meta.url), 'utf8');
assert.equal(html, await buildCandidate(), 'rebuild the candidate from the shipping modules');
assert.doesNotMatch(
  html,
  /\bfetch\(|getUserMedia|createCameraContext|Authorization:|<script[^>]*\bsrc=/i,
);
const browser = await puppeteer.launch({
  channel: 'chrome',
  headless: true,
  pipe: true,
  args: [
    '--mute-audio',
    '--disable-background-networking',
    '--disable-gpu',
    '--host-resolver-rules=MAP * ~NOTFOUND',
    '--no-first-run',
    '--disable-component-update',
    '--disable-sync',
  ],
});
const errors = [];
try {
  const page = await browser.newPage();
  await page.setOfflineMode(true);
  page.on('request', (r) => errors.push(r.resourceType()));
  page.on('pageerror', (e) => errors.push(e.name));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  await page.setContent(html, { waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelector('#layers button'));
  for (const h of [168, 352]) {
    const result = await page.evaluate(async (h) => {
      const surface = document.createElement('canvas');
      surface.width = 480;
      surface.height = h;
      const ctx = surface.getContext('2d', { willReadFrequently: true });
      let frames = 0,
        words = [],
        issues = [];
      const countByPhase = {};
      const put = ctx.fillText.bind(ctx);
      ctx.fillText = (value, x, y) => {
        const m = ctx.measureText(value);
        words.push({
          value,
          l: x - m.actualBoundingBoxLeft,
          r: x + m.actualBoundingBoxRight,
          t: y - m.actualBoundingBoxAscent,
          b: y + m.actualBoundingBoxDescent,
        });
        put(value, x, y);
      };
      function draw(state, now = state.at) {
        words = [];
        lib.hud.drawLens(ctx, 480, h, state, now);
        const phase = state.phase;
        countByPhase[phase] = (countByPhase[phase] || 0) + 1;
        const fail = (why) => issues.push([phase, now - state.at, why]);
        for (const [i, w] of words.entries()) {
          if (w.l < 4 || w.r > 476 || w.t < 3 || w.b > h - 3) fail('edge ' + JSON.stringify(w));
          if (/NaN|undefined|null|模拟|演示|测试|合成|公开样本|\blocal\b/.test(w.value))
            fail('label ' + w.value);
          for (const q of words.slice(0, i)) {
            if (
              Math.min(w.r, q.r) > Math.max(w.l, q.l) + 1 &&
              Math.min(w.b, q.b) > Math.max(w.t, q.t) + 1
            )
              fail('collision ' + q.value + ' / ' + w.value);
          }
        }
        if (phase === 'ending' && words.length) fail('caption during ending');
        const pixels = ctx.getImageData(0, 0, 480, h).data;
        let lit = 0,
          badge = 0;
        for (let k = 0; k < pixels.length; k += 4) {
          const green = pixels[k + 1],
            alpha = pixels[k + 3];
          if (green * alpha < 36 * 255) continue;
          lit++;
          if (green < pixels[k] || green < pixels[k + 2]) {
            fail('non-green pixel');
            break;
          }
          const x = (k / 4) % 480,
            y = Math.floor(k / 4 / 480);
          if (x > 407 && x < 465 && y > (h === 168 ? 7 : 18) && y < (h === 168 ? 53 : 64)) badge++;
        }
        if (lit < 75) fail('blank frame ' + lit);
        if (phase === 'incomingLetter' && state.step === 'badge' && badge < 100)
          fail('missing badge');
        frames++;
      }
      const world = (mode, options = {}) =>
        rehearsal(lib.lens.createLens, {
          wearable: true,
          local: true,
          mode,
          modelState: { selected: 'gemini-live' },
          ...options,
        });
      const start = world('nearby', { firstVisit: true });
      const show = (r) => draw(r.app.view(), r.clock.now());
      await start.jump('home');
      const t = start.clock.now();
      for (const age of [
        0, 260, 620, 920, 1010, 1390, 1720, 1990, 2000, 2010, 2260, 2520, 3200, 3480, 3720, 4820,
        4960, 5000,
      ]) {
        await start.clock.advance(t + age - start.clock.now());
        show(start);
      }
      start.app.press('ArrowUp');
      for (const ms of [12, 64, 90, 80]) {
        await start.clock.advance(ms);
        show(start);
      }
      await start.press('Enter');
      show(start);
      await start.clock.advance(1999);
      show(start);
      await start.clock.advance(1);
      show(start);
      start.app.hide();
      for (const mode of ['personal', 'nearby']) {
        const r = world(mode);
        const { app, clock } = r;
        for (const name of [
          'home',
          'data',
          'frequency',
          'settings',
          'profile',
          'heartSettings',
          'voiceModel',
          'gender',
          'preference',
        ]) {
          await r.jump(name);
          show(r);
          if (name === 'frequency')
            for (const d of [8, 14, 21, 30, 13, 7]) {
              app.zoom(d);
              show(r);
            }
        }
        await r.jump('home');
        await r.press('Enter');
        for (const ms of [0, 600, 640, 201, 402]) {
          await clock.advance(ms);
          show(r);
        }
        if (app.view().phase !== 'found') throw Error(mode + ' not found');
        for (let i = 0; i < 6; i++) {
          await r.press(i % 2 ? 'ArrowDown' : 'ArrowUp', 195);
          show(r);
        }
        for (const ms of [330, 450, 450, 500, 500]) {
          await clock.advance(ms);
          show(r);
        }
        await r.jump('ask');
        show(r);
        await clock.advance(1500);
        show(r);
        draw({ ...app.view(), voiceModel: null, captionsOnly: true }, clock.now());
        r.calls.at(-1).events.caption({
          role: 'assistant',
          text: '海面刚好有一片金色的浪，想听听你的故事，聊聊这一路上的风景。'.repeat(4),
        });
        show(r);
        await r.press('Backspace');
        show(r);
        if (mode === 'nearby') {
          await r.jump('letter');
          show(r);
          for (let i = 0; i < 6; i++) {
            await r.press('Enter');
            show(r);
          }
          await clock.advance(2700);
          show(r);
          await r.jump('invite');
          show(r);
          await clock.advance(2700);
          show(r);
          await r.press('Enter');
          show(r);
          if (app.view().phase !== 'room' || app.view().connected)
            throw Error('invalid local room');
        } else {
          await r.jump('feedback');
          show(r);
          await r.press('Backspace');
          show(r);
          await r.press('Backspace');
          show(r);
        }
        await r.press('Backspace');
        if (app.view().phase !== 'ending') throw Error('missing ending for ' + mode);
        for (const ms of [0, 300, 525, 394, 1]) {
          await clock.advance(ms);
          show(r);
        }
        app.hide();
        if (clock.pending()) throw Error('timers after hide');
      }
      const still = world('personal', { issue: 'still' });
      await still.jump('aim');
      show(still);
      await still.clock.advance(1400);
      if (still.app.view().phase !== 'found' || still.app.view().following)
        throw Error('invalid still');
      show(still);
      const frozen = still.app.view();
      draw(frozen, frozen.match.stillUntil);
      await still.complete();
      if (still.app.view().phase !== 'personal') throw Error('still not confirmed');
      show(still);
      still.app.hide();
      if (still.clock.pending()) throw Error('still timers after hide');
      const peer = { role: 'peer', real: true, at: 0 };
      draw({ ...peer, phase: 'interact', canContact: true }, 1300);
      for (const step of ['incoming', 'badge', 'choice', 'dismiss']) {
        for (const age of [0, 540, 1400, 3550, 4090, 4700])
          draw({ ...peer, phase: 'incomingLetter', step, rating: 'caution' }, age);
      }
      for (const step of ['choice', 'accepted', 'joining', 'local', 'talk', 'end'])
        draw({ ...peer, phase: 'incomingCall', name: '小舟', step }, 1330);
      return { frames, phases: Object.keys(countByPhase), issues };
    }, h);
    assert.deepEqual(
      result.issues,
      [],
      '480 × ' + h + ' ' + JSON.stringify(result.issues.slice(0, 8)),
    );
    for (const name of [
      'intro',
      'story',
      'preference',
      'welcome',
      'ready',
      'data',
      'frequency',
      'settings',
      'locating',
      'search',
      'found',
      'pair',
      'personal',
      'assistant',
      'interact',
      'incomingLetter',
      'incomingCall',
      'ending',
    ])
      assert.ok(result.phases.includes(name), name);
    console.log(
      '480 × ' +
        h +
        ', ' +
        result.frames +
        ' frames, ' +
        result.phases.length +
        ' phases, no text clipping or overlaps',
    );
  }
  assert.deepEqual(errors, []);
  console.log('Offline, 0 requests, 0 script errors.');
} finally {
  await browser.close();
}

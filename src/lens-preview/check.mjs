// Run against the self-contained file in an offline, muted desktop process.
// Never start a listener, open a device, or retain message bodies/screenshots.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import puppeteer from 'puppeteer-core';
import { build } from './build.mjs';
const html = await readFile(new URL('./index.html', import.meta.url), 'utf8');
assert.equal(html, await build(), 'preview must be rebuilt from the current production modules');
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
const diagnostics = [],
  requests = [];
try {
  for (const width of [712, 360]) {
    const page = await browser.newPage();
    await page.setViewport({ width, height: 1000 });
    await page.setOfflineMode(true);
    page.on('pageerror', (e) => diagnostics.push(e.name));
    page.on('request', (r) => requests.push(r.resourceType()));
    page.on('console', (m) => {
      if (m.type() === 'error') diagnostics.push(m.type());
    });
    await page.setContent(html, { waitUntil: 'load' });
    await page.waitForFunction(() => !!document.querySelector('#chapters button'));
    const audit = await page.evaluate(async () => {
      const check = (ok, step) => {
        if (!ok) throw Error('preview ' + step);
      };
      const asyncClick = async (b) => {
        await b.onclick();
        await advance(0);
      };
      const find = (area, text) =>
        [...document.querySelectorAll('#' + area + ' button')].find((x) => x.textContent === text);
      const pause = () => {
        if (!paused) $('pause').click();
      };
      const at = async (name) => {
        await jump(name);
        pause();
      };
      const originalText = ctx.fillText.bind(ctx);
      ctx.fillText = (value, ...args) => {
        check(
          typeof value === 'string' && !/undefined|null|NaN|\[object /.test(value),
          'unresolved label in ' + page?.phase,
        );
        return originalText(value, ...args);
      };
      const expected = {
        limit: 'dictate',
        finalizing: 'dictate',
        emptyTake: 'listenError',
        dive: 'diving',
        strokeLetter: 'letter',
        noGesture: 'letter',
        prefEdit: 'preference',
        wheel: 'preference',
        stale: 'data',
        gesture: 'found',
        moving: 'found',
        single: 'found',
        stalled: 'lost',
        ebb: 'found',
        poem: 'found',
        crest: 'pair',
        splash: 'pair',
        recap: 'found',
        approach: 'found',
        impact: 'found',
        fade: 'found',
        afloat: 'found',
        letterDraft: 'review',
        withVoice: 'review',
        rejected: 'composeError',
        dictated: 'dictate',
        voiceInvite: 'pending',
        warningDraft: 'tone',
        inbox: 'off',
        plain: 'preview',
        warning: 'preview',
        folded: 'badge',
        ring: 'preview',
        stillRing: 'badge',
        callDecision: 'decision',
      };
      let screens = 0;
      for (const h of [168, 352]) {
        document.querySelector('button[data-height="' + h + '"]').click();
        for (const group of scenes) {
          for (const [name] of group) {
            await at(name);
            check(page.phase === (expected[name] || name), 'jump ' + name);
            check(lensCanvas.height === h && lensCanvas.width === 480, 'dimensions');
            check(
              document.documentElement.scrollWidth <= window.innerWidth,
              'horizontal overflow ' + name,
            );
            const raw = ctx.getImageData(0, 0, 480, h).data;
            let green = 0;
            for (let i = 0; i < raw.length; i += 4)
              if (raw[i + 1] > 128 && raw[i + 3] > 120) green++;
            check(green > 100, 'empty drawing ' + name);
            screens++;
          }
        }
        await at('intro');
        await advance(2000);
        check(page.phase === 'story', '2s');
        await advance(3000);
        check(page.phase === 'preference', '5s');
        await input(U);
        check(page.cursor === 0, 'wheel up');
        await input(E);
        check(page.preference === 'masculine', 'wheel commit');
        check(page.phase === 'welcome', 'preference commit');
        await input(E);
        check(page.phase === 'ready' && fixture.shots === 0 && chapter === 1, 'home');
        await input(U);
        check(page.phase === 'data', 'data');
        await asyncClick(find('extras', '28 天'));
        check(page.sample.band.days === 28, 'day selector');
        await asyncClick(find('extras', '模拟断网'));
        check(!page.sample, 'offline');
        await asyncClick(find('extras', '恢复网络'));
        check(!!page.sample, 'recovery');
        await input(B);
        await input(D);
        await input(E);
        await input(E);
        check(page.phase === 'dictate' && chapter === 2, 'ID request');
        await asyncClick(find('extras', '模拟转写完成'));
        check(page.phase === 'review' && page.draft === '小屿 0724', 'ID confirmation');
        await input(E);
        check(page.phase === 'settings' && page.settings.userId === '小屿 0724', 'ID update');
        await input(D);
        await input(D);
        await input(E);
        check(page.phase === 'heartSettings' && page.cursor === 0, 'heart submenu');
        await input(D);
        await input(E);
        const savedStyle = page.value;
        await input(D);
        check(page.value !== savedStyle, 'style change');
        await input(B);
        check(page.settings.impactStyle === savedStyle, 'style cancel');
        await input(E);
        await input(D);
        const newStyle = page.value;
        await input(E);
        check(
          page.phase === 'heartSettings' && page.settings.impactStyle === newStyle,
          'style commit',
        );
        await input(B);
        await input(B);
        await input(B);
        check(page.phase === 'hidden', 'close');
        await asyncClick(find('extras', '重新打开'));
        await input(D);
        check(page.settings.impactStyle === newStyle && fixture.shots === 0, 'reopen saved style');
        await at('empty');
        check(fixture.shots === 1, 'one photo');
        await input(B);
        check(page.phase === 'ready' && fixture.shots === 1 && chapter === 1, 'back from empty');
        await asyncClick($('restart'));
        pause();
        check(page.phase === 'empty' && chapter === 3, 'replay follows original jump');
        await at('gesture');
        const total = chargeRule(page.match.chargeLevel).swipes;
        for (let i = 0; i < total; i++) await input(i % 2 ? D : U, 135);
        await advance(LEAP.end);
        check(page.phase === 'interact' && chapter === 4, 'no invitation after fast swipe');
        await input(E);
        check(page.phase === 'compose' && chapter === 5 && fixture.invites === 0, 'write letter');
        await input(E);
        await input(E);
        await input(E);
        check(page.phase === 'tone' && fixture.deliveries === 0, 'check tone');
        check(!fixture.receiving, 'peer default off');
        await asyncClick(find('extras', '开启模拟接收'));
        await input(D);
        check(page.phase === 'confirmLetter' && page.gesture === 'none', 'skip gesture');
        await input(E, 10);
        check(fixture.deliveries === 0, 'duplicate tap');
        await input(E, 250);
        check(
          page.phase === 'unread' && fixture.deliveries === 1 && !page.messages,
          'delivery is not consent',
        );
        await asyncClick(find('extras', '同意'));
        check(page.phase === 'text', 'accepted');
        await input(E);
        await asyncClick(find('extras', '模拟转写完成'));
        check(page.phase === 'review', 'review');
        await input(E);
        check(page.phase === 'text' && page.messages.length === 2, 'send');
        const field = $('extras').querySelector('input');
        field.value = '我也喜欢👩‍🚀';
        await asyncClick(find('extras', '模拟对方回复'));
        check(page.messages.length === 3 && page.messages[2].from === 'peer', 'peer reply');
        await asyncClick(find('extras', '对方结束'));
        check(page.phase === 'notice' && !page.messages, 'end');
        await at('confirmLetter');
        await advance(0.5);
        check(!fixture.receiving, 'new demo gate');
        await input(E);
        check(
          page.phase === 'notice' && page.title === '暂时无法送达' && fixture.deliveries === 0,
          'off blocks delivery',
        );
        await asyncClick(find('extras', '开启模拟接收'));
        await advance(2800);
        check(page.phase === 'notice' && fixture.deliveries === 0, 'no implicit retry');
        await input(E);
        await input(E);
        check(page.phase === 'compose', 'redraft after closed gate');
        await input(D);
        await input(E);
        await asyncClick(find('extras', '模拟转写完成'));
        await input(E);
        check(page.rating === 'friendly' && page.phase === 'tone', 'explicit transcript');
        await input(E);
        check(page.phase === 'attachment', 'separate gesture screen');
        const travel = async (path) => {
          const track = $('rail'),
            box = track.getBoundingClientRect();
          for (let i = 0; i < path.length; i++) {
            if (i) await advance(132);
            track.dispatchEvent(
              new PointerEvent(
                i === 0 ? 'pointerdown' : i === path.length - 1 ? 'pointerup' : 'pointermove',
                {
                  pointerId: 7,
                  button: 0,
                  clientX: box.left + box.width * path[i],
                  clientY: box.y + 2,
                },
              ),
            );
          }
          pause();
        };
        await travel([0.1, 0.32, 0.1]);
        check(page.phase === 'attachment', 'short stroke ignored');
        await travel([0.1, 0.88, 0.1]);
        check(
          page.phase === 'confirmLetter' && page.gesture === 'stroke' && fixture.deliveries === 0,
          'stroke still needs send',
        );
        await input(E);
        check(page.phase === 'unread' && fixture.deliveries === 1, 'redraft delivered');
        await asyncClick(find('extras', '拒收'));
        check(page.phase === 'notice', 'declined letter');
        await at('withVoice');
        check(page.hasVoice && fixture.uploads === 0, 'synthetic attachment');
        await input(E);
        await input(D);
        await input(U);
        check(!page.hasVoice, 'detach');
        await at('warningDraft');
        check(page.rating === 'caution', 'caution preview');
        await at('limit');
        check(page.inputAt != null && !page.finalizing, 'ready starts sentence clock');
        await advance(1099);
        check(
          clock.now() - page.inputAt === 9999 && $('extras').querySelector('input'),
          'last input millisecond',
        );
        await advance(1);
        check(page.finalizing && !$('extras').querySelector('input'), 'actual input lock');
        fixture.input('上一轮迟到的新句子');
        await advance(519);
        check(page.phase === 'dictate' && page.finalizing, 'only wait after cutoff');
        await advance(1);
        check(
          page.phase === 'review' && page.draft === letters.typed && !page.hasVoice,
          'unchanged final',
        );
        await advance(11000);
        check(
          page.phase === 'review' && fixture.deliveries === 0 && fixture.uploads === 0,
          'no review timeout',
        );
        await input(B);
        check(page.phase === 'compose', 'redraft');
        await input(E);
        check(page.phase === 'dictate', 'restart by choice');
        await asyncClick(find('extras', '全程安静'));
        await asyncClick(find('extras', '等待转写'));
        check(page.phase === 'listenError' && fixture.deliveries === 0, 'silence is not a message');
        await input(E);
        check(page.phase === 'dictate' && !page.finalizing, 'explicit retry only');
        await asyncClick(find('extras', '模拟转写完成'));
        check(
          page.phase === 'review' && page.draft === letters.typed,
          'early result goes to review',
        );
        await at('compose');
        await input(U);
        await input(E);
        await asyncClick(find('extras', '说到时限'));
        check(page.finalizing, 'voice cutoff');
        await asyncClick(find('extras', '等待转写'));
        check(
          page.phase === 'review' && page.hasVoice && !fixture.uploads,
          'clip remains local after cutoff',
        );
        await at('dive');
        check(
          page.phase === 'diving' && fixture.commands.join() === 'decline',
          'decline immediately',
        );
        await input(E, 311);
        await input(D, 83);
        check(page.phase === 'diving' && fixture.commands.length === 1, 'dive ignores press');
        await advance(lib.courier.DECLINE_MS - 394);
        check(
          page.phase === 'idle' && ctx.getImageData(0, 0, 480, h).data.every((b) => !b),
          'no looping art',
        );
        for (const name of ['letter', 'strokeLetter', 'noGesture']) {
          await at(name);
          const take = () =>
            ctx.getImageData(0, h === 168 ? 72 : 156, 480, h === 168 ? 54 : 94).data;
          const stable = take(),
            marks = [];
          let prev = 0;
          for (const ms of [0, 80, 300, 490, 664, 819, 1100, lib.courier.GESTURE_MS, 1550]) {
            await advance(ms - prev);
            prev = ms;
            const body = take();
            check(
              stable.every((v, i) => v === body[i]),
              'motion and words never overlap ' + name,
            );
            const top = ctx.getImageData(118, 0, 241, h === 168 ? 71 : 155).data;
            let key = 0;
            for (let i = 1; i < top.length; i += 4) key = (31 * key + top[i] + top[i + 2]) >>> 0;
            marks.push(key);
          }
          check(new Set(marks).size > 4 === (name !== 'noGesture'), 'one shot or none ' + name);
          check(!page.gesture && fixture.plays === 0, 'no replay or autoplay');
        }
        await at('ring');
        const corner = () => {
          const raw = ctx.getImageData(0, 0, 480, h).data;
          let hash = 0,
            area = 0;
          for (let i = 0; i < raw.length; i += 4) {
            if (!raw[i + 3]) continue;
            const x = (i / 4) % 480,
              y = Math.floor(i / 4 / 480);
            check(x >= 350 && x <= 470 && y >= 10 && y <= 74, 'unopened call stays in the corner');
            area++;
            hash = (hash * 31 + raw[i + 1] + raw[i + 3]) >>> 0;
          }
          check(area > 130, 'visible open headset');
          return hash;
        };
        const blink = corner();
        await advance(630);
        check(corner() !== blink, 'first shimmer');
        await advance(lib.courier.CALL_FLASH_MS - 630);
        const held = corner();
        await advance(4190);
        check(
          page.phase === 'badge' && held === corner() && fixture.commands.length === 0,
          'rest without permission',
        );
        const touch = (x, y) => {
          const b = lensCanvas.getBoundingClientRect();
          lensCanvas.dispatchEvent(
            new MouseEvent('click', {
              clientX: b.left + (b.width * x) / 480,
              clientY: b.top + (b.height * y) / h,
            }),
          );
        };
        touch(133, 90);
        check(page.phase === 'badge', 'main view does not open');
        touch(410, 42);
        check(page.phase === 'decision' && page.cursor === 0, 'invitation explicit view');
        touch(410, 42);
        pause();
        check(fixture.commands.length === 0, 'no automatic response');
        await input(B);
        check(page.phase === 'badge' && held === corner(), 'return to same quiet mark');
        await input(E);
        await input(D);
        await input(E);
        check(page.phase === 'approved', 'approval separate');
        await input(E, 10);
        check(page.phase === 'approved', 'late tap is not join');
        await input(E, 250);
        check(page.phase === 'room' && fixture.plays === 0, 'only local join');
        await input(B);
        check(page.phase === 'hidden', 'call exit');
        await at('inbox');
        check(page.phase === 'off' && !fixture.enabled(), 'peer default');
        await input(E);
        check(page.phase === 'idle' && fixture.enabled(), 'manual switch');
        await asyncClick(find('extras', '模拟警示来信'));
        check(
          page.phase === 'preview' && !page.preview && !page.trustedId && page.rating === 'caution',
          'closed content-free warning',
        );
        await advance(3999);
        check(page.phase === 'preview', 'before collapse');
        await advance(1);
        check(page.phase === 'badge' && page.rating === 'caution', 'warning persists');
        await input(E);
        await input(E, 1);
        check(
          !page.gesture && !page.hasVoice && Object.keys(page.preview).join() === 'rating',
          'no hints before acceptance',
        );
        check(
          page.phase === 'decision' &&
            page.cursor === 0 &&
            page.trustedId === '小鲸07AC' &&
            fixture.commands.length === 0,
          'click never consents',
        );
        await input(B);
        check(page.phase === 'badge', 'close decision');
        await input(E);
        await input(E);
        check(page.phase === 'diving' && fixture.commands.join() === 'decline', 'explicit decline');
        await advance(lib.courier.DECLINE_MS);
        check(page.phase === 'idle', 'dive completes');
        await asyncClick(find('extras', '模拟普通来信'));
        await input(E);
        await input(D);
        await input(E);
        check(page.phase === 'letter' && page.hasVoice && fixture.plays === 0, 'no autoplay');
        await input(E);
        check(fixture.plays === 1, 'manual playback requested');
        await asyncClick(find('extras', '模拟我的回复'));
        await input(D);
        check(
          !page.hasVoice && page.page === 1 && page.pages[1].from === 'peer',
          'no attachment on reply',
        );
        await input(E);
        check(fixture.plays === 1, 'reply never reuses voice');
        await input(B);
        check(page.phase === 'hidden', 'peer leaves');
        await asyncClick(find('extras', '重新打开'));
        check(page.phase === 'idle' && fixture.enabled(), 'peer switch persists');
        await asyncClick(find('extras', '模拟语聊邀请'));
        await input(D);
        await input(E);
        check(page.phase === 'off' && !fixture.enabled(), 'disable while pending');
        await at('plain');
        await asyncClick(find('extras', '模拟到期'));
        check(
          !['letter', 'decision', 'badge', 'preview'].includes(page.phase) &&
            fixture.commands.length === 0,
          'expiry',
        );
        await at('gesture');
        await travel([0.1, 0.28, 0.1, 0.28, 0.1]);
        check(!page.gesture, 'short travel');
        await travel(
          Array.from({ length: chargeRule(page.match.chargeLevel).swipes + 1 }, (_, i) =>
            i % 2 ? 0.92 : 0.08,
          ),
        );
        check(
          page.phase === 'pair' && fixture.invites === 0 && fixture.deliveries === 0,
          'large stroke leap',
        );
        await advance(LEAP.end);
        check(
          page.phase === 'interact' && fixture.invites === 0 && fixture.deliveries === 0,
          'swipes never send',
        );
        await at('voiceInvite');
        await asyncClick(find('extras', '拒绝'));
        check(page.phase === 'notice', 'declined');
        await at('voiceInvite');
        await asyncClick(find('extras', '同意'));
        check(page.phase === 'approved', 'voice accepted');
        await input(E);
        check(page.phase === 'room' && page.mode === 'local', 'local only');
        await input(B);
        check(page.phase === 'notice', 'hang up');
        await at('assistant');
        await advance(480);
        check(!!page.caption, 'assistant preview');
        await input(B);
        check(!page.caption, 'assistant cleanup');
        await at('found');
        for (const [index, style] of lib.model.impactStyles.entries()) {
          await asyncClick(find('extras', lib.model.impactNames[index]));
          pause();
          check(page.match.impactStyle === style, 'compare ' + style);
          const timing = lib.model.impactTiming(style);
          const frames = [],
            counts = [];
          for (const [score, limit] of [
            [96, 95],
            [96, 85],
            [81, 80],
          ]) {
            const selector = $('extras').querySelector('select');
            selector.value = score + '-' + limit;
            await selector.onchange();
            pause();
            check(
              page.match.score === score && page.match.appliedThreshold === limit,
              'true margin',
            );
            await advance(timing.contact + 235 - (clock.now() - page.at));
            const raw = ctx.getImageData(130, 0, 220, h - 44).data;
            let hash = 0;
            for (let i = 0; i < raw.length; i += 4)
              hash = (hash * 31 + raw[i + 1] + raw[i + 3]) >>> 0;
            frames.push(hash);
            // On a one-colour lens a rounded pixel heart can accidentally look
            // identical across margins. Check measured peaks AND average area.
            const region = lib.geometry.viewport(480, h, page.match);
            const b = lib.geometry.mapBox(region, page.match.boxes[0]);
            const cx = b.x + b.w / 2,
              cy = b.y + b.h * (style === 'shy' ? 0.48 : 0.54),
              k = h === 168 ? 0.55 : 1;
            const samples = [];
            for (let age = 120; age < 640; age += 20) {
              lib.hud.drawLens(ctx, 480, h, page, page.at + timing.contact + age);
              const data = ctx.getImageData(
                Math.round(cx - 20 * k),
                Math.round(cy - 67 * k),
                Math.round(44 * k),
                Math.round(38 * k),
              ).data;
              let light = 0;
              for (let i = 0; i < data.length; i += 4)
                if (data[i + 1] * data[i + 3] > 125 * 255) light++;
              samples.push(light);
            }
            counts.push({
              mean: samples.reduce((n, v) => n + v, 0) / samples.length,
              peak: Math.max(...samples),
            });
            draw();
          }
          check(
            frames[0] !== frames[1] && frames[0] === frames[2],
            'same delta, same motion ' + style,
          );
          check(
            counts[1].mean > counts[0].mean * 1.1 && counts[1].peak > counts[0].peak,
            'heart contrast ' + style + ' ' + h + ' ' + JSON.stringify(counts),
          );
          for (const [scene, ms] of [
            ['impact', timing.contact],
            ['fade', timing.midpoint],
            ['afloat', timing.contact + 1800],
          ]) {
            await at(scene);
            check(
              clock.now() - page.at === ms && paused && page.match.impactStyle === style,
              scene,
            );
          }
        }
      }
      await asyncClick($('restart'));
      check(scenario === 'afloat', 'replay');
      return screens;
    });
    await page.click('#mute');
    await page.click('#mute');
    await page.click('#chapters button:nth-child(5)');
    await page.click('#extras button.primary');
    await page.waitForFunction(
      () => document.querySelector('#scene').textContent.includes('鲸遇'),
      { timeout: 5000 },
    );
    await page.close();
    console.log('离线 Chromium · ' + width + ' px · ' + audit + ' 个跳转画面，六级操作与清理通过');
  }
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(requests, []);
  console.log('页面脚本错误 0，网络请求 0。');
} finally {
  await browser.close();
}

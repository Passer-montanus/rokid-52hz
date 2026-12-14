import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formProfile } from '../server/profile.mjs';
import { makeService } from '../server/service.mjs';
import { createWhaleProfile } from '../server/whale-profile.mjs';

test('1-02 / 1-03 / 1-05 / 1-06 / 1-07 / 1-09 HTTP 设置原子更新，在途设置只影响下一拍，诊断脱敏', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'whale-http-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'settings.json');
  let at = Date.UTC(2026, 11, 12, 12);
  const now = () => at;
  const whale = createWhaleProfile({ file, now, seed: 'test-seed' });
  const base = formProfile({ days: [{ sleepHours: 7 }] });
  const { target } = whale.matchingProfile(base);
  const token = randomBytes(24).toString('hex');
  const logs = [],
    buffers = [];
  const jpeg = Buffer.from([255, 216, ...Buffer.from('synthetic-frame-marker')]);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const detector = {
    async analyze(buffer) {
      buffers.push(buffer);
      entered.resolve();
      await resume.promise;
      return {
        w: 960,
        h: 640,
        ms: 5,
        mask: Array.from({ length: 108 }, () => [48, 132]),
        faces: [
          {
            rect: [0.4, 0.16, 0.08, 0.115],
            confidence: 0.98,
            pixels: 90,
            yaw: 0,
            length: target.faceLength + 0.15,
            jaw: target.jaw,
          },
        ],
        poses: [
          [
            [1, 0.34, 0.33],
            [2, 0.54, 0.33],
          ],
        ],
      };
    },
    close() {},
  };
  const app = makeService({
    settings: { token },
    now,
    whale,
    detector,
    profile: () => base,
    stylist: { analyze: () => [[0.05, 0]], close() {} },
    log: (...args) => logs.push(args),
  });
  t.after(() => app.close());
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const url = 'http://127.0.0.1:' + app.server.address().port;
  async function request(path, body, expected = 200) {
    const image = Buffer.isBuffer(body);
    const res = await fetch(url + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': image ? 'image/jpeg' : 'application/json',
      },
      body: image ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(res.status, expected);
    return res.json();
  }
  const settings = (body, code) => request('/api/whale', body, code);
  const photo = (code) => request('/api/match', jpeg, code);
  const first = await settings();
  assert.equal(first.portrait.band.days, 7);
  assert.equal(first.settings.impactStyle, 'shy');
  assert.equal(first.settings.chargeLevel, 'wave');
  rmSync(file);
  mkdirSync(file);
  assert.deepEqual(await settings({ preference: 'any', impactStyle: 'excited' }, 503), {
    error: 'settings_unavailable',
  });
  assert.deepEqual(await settings(), first);
  await photo(409);
  assert.equal(buffers.length, 0);
  rmSync(file, { recursive: true });
  const saved = await settings({ userId: '  Blue   Sea ', preference: 'any', threshold: 0 });
  assert.equal(saved.settings.userId, 'Blue Sea');
  assert.equal(saved.settings.onboarded, true);
  assert.equal(saved.settings.impactStyle, 'shy');
  assert.deepEqual(saved.portrait.band, first.portrait.band);
  assert.deepEqual(await settings({ userId: '海\t风', threshold: 99 }, 400), {
    error: 'invalid_settings',
  });
  assert.deepEqual(await settings({ threshold: 99, impactStyle: 'other' }, 400), {
    error: 'invalid_settings',
  });
  assert.deepEqual(
    await settings({ chargeLevel: 'other', impactStyle: 'excited', threshold: 99 }, 400),
    {
      error: 'invalid_settings',
    },
  );
  assert.deepEqual(await settings(), saved);

  const inFlight = photo();
  try {
    await Promise.race([entered.promise, inFlight.then(() => assert.fail('missing analysis'))]);
    const edited = await settings({
      userId: '小屿 0724',
      threshold: 99,
      impactStyle: 'excited',
      chargeLevel: 'surge',
    });
    assert.equal(edited.settings.impactStyle, 'excited');
    assert.equal(edited.settings.chargeLevel, 'surge');
    assert.equal(edited.settings.threshold, 99);
    assert.deepEqual(await settings(), edited);
  } finally {
    resume.resolve();
  }
  const hit = await inFlight;
  assert.equal(hit.state, 'found');
  assert.ok(hit.score > 0 && hit.score < 99);
  assert.equal(hit.appliedThreshold, 0);
  assert.equal(Object.hasOwn(hit, 'impactStyle'), false);
  assert.equal(Object.hasOwn(hit, 'chargeLevel'), false);
  assert.deepEqual(await photo(), { state: 'empty' });
  assert.equal(buffers.length, 2);
  assert.ok(buffers.every((b) => b.equals(Buffer.alloc(jpeg.length))));
  assert.equal(hit.band, undefined);
  at += 7 * 86_400_000;
  const later = await settings();
  assert.equal(later.portrait.band.days, 14);
  assert.equal(later.settings.impactStyle, 'excited');
  assert.equal(later.settings.chargeLevel, 'surge');
  assert.deepEqual((await settings({ threshold: 90 })).portrait.band, later.portrait.band);
  assert.deepEqual(createWhaleProfile({ file, now }).snapshot(), await settings());
  const diagnostic = JSON.stringify([logs, await request('/api/whale/status')]);
  assert.doesNotMatch(
    diagnostic,
    /score|threshold|impactStyle|excited|shy|chargeLevel|ripple|wave|surge|userId|Blue Sea|小屿|preference|heartRate|frequency|seed|synthetic-frame|mask|boxes|band|lowHz|highHz|startDay/i,
  );
  assert.ok(!diagnostic.includes(token) && !diagnostic.includes(hit.matchId));
});

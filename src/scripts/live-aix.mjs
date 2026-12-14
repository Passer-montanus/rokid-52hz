// Run only the reviewed state machine and HTTP adapter from our own package.
// No configuration, cloud credential, wearer photos, active ports or mic.
// Use a deliberately empty image for the first probes, then a pinned public PNG.
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { crc32, deflateSync } from 'node:zlib';
import { setTimeout as wait } from 'node:timers/promises';
import { startJingyuAgora } from '../server/jingyu-main.mjs';
import { publicSamples } from './live-public.mjs';
import { calibrationImage } from './live-vision.mjs';

function emptyProbe() {
  const chunk = (tag, data) => {
    const block = Buffer.alloc(12 + data.length);
    block.writeUInt32BE(data.length, 0);
    block.write(tag, 4);
    data.copy(block, 8);
    block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4);
    return block;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(640, 0);
  header.writeUInt32BE(360, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.alloc(641 * 360))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export async function loadLens(dir, path, expected) {
  if (!path || !/^[0-9a-f]{64}$/.test(expected || '')) throw Error('expected_own_aix_and_digest');
  const packed = await readFile(resolve(path));
  if (createHash('sha256').update(packed).digest('hex') !== expected) throw Error('wrong_build');
  const archive = join(dir, 'reviewed.aix');
  await writeFile(archive, packed, { mode: 0o600, flag: 'wx' });
  await writeFile(join(dir, 'package.json'), '{"type":"module"}', { mode: 0o600 });
  for (const name of [
    'api',
    'lens',
    'geometry',
    'menus',
    'encounter',
    'location',
    'model',
    'visibility',
  ]) {
    const bytes = execFileSync('/usr/bin/unzip', ['-p', archive, 'pages/meet/' + name + '.js'], {
      maxBuffer: 250000,
    });
    await writeFile(join(dir, name + '.js'), bytes, { mode: 0o600, flag: 'wx' });
  }
  const { createLens } = await import(pathToFileURL(join(dir, 'lens.js')));
  const { createLensApi } = await import(pathToFileURL(join(dir, 'api.js')));
  return { createLens, createLensApi };
}

async function until(check, desc, limit = 9000) {
  const deadline = performance.now() + limit;
  while (performance.now() < deadline) {
    if (await check()) return;
    await wait(25);
  }
  throw Error('timeout_' + desc);
}

async function verify(path, expected, option) {
  const snapshotOnMatch = option === '--snapshot' || option === '--expiry';
  if (process.argv.length > 5 || (option && !snapshotOnMatch)) throw Error('invalid_check');
  const dir = await mkdtemp(join(tmpdir(), 'jingyu-local-aix-'));
  let service, app;
  try {
    const { createLens, createLensApi } = await loadLens(dir, path, expected);
    const image = await calibrationImage(
      new URL('../../.private/calibration-astronaut.png', import.meta.url),
    );
    const env = { JINGYU_SENDER_TOKEN: randomBytes(32).toString('hex') };
    service = await startJingyuAgora({
      env,
      snapshotOnMatch,
      publicReplay: await publicSamples(),
      file: join(dir, 'profile'),
    });
    const authorization = 'Bearer ' + env.JINGYU_SENDER_TOKEN;
    const config = { url: service.origin, authorization, role: 'sender', synthetic: false };
    let captures = 0,
      closed = 0,
      opened = 0,
      mode = 'blank',
      tracks = 0,
      releases = 0,
      published = false,
      liveVoice = false;
    const headers = { authorization, 'Content-Type': 'application/json' };
    const api = createLensApi(config, async (url, options) => {
      assert.equal(new URL(url).origin, service.origin);
      const path = new URL(url).pathname;
      if (
        path === '/api/nearby/match' ||
        (path === '/api/nearby/position' && JSON.parse(options.body).position !== null)
      )
        published = true;
      if (path === '/api/track') tracks++;
      if (path === '/api/track/end') releases++;
      if (path === '/voice/model' && (options.method ?? 'GET') === 'GET')
        return fetch(url, options);
      if (path.startsWith('/voice/')) {
        liveVoice = true;
        throw Error('no_voice');
      }
      return fetch(url, options);
    });
    await until(
      async () => (await api.ready(undefined, true, 'public-replay')).vision,
      'warmup',
      18500,
    );
    assert.equal((await api.profile()).settings.preference, null);
    const syntheticFix = { latitude: 0, longitude: 0, accuracy: 330 };
    const readAreas = api.locate;
    api.locate = (signal) =>
      readAreas(signal, {
        geo: {
          getCurrentPosition(ok) {
            ok({ coords: syntheticFix, timestamp: Date.now() });
          },
        },
        Coder: class {
          async getFromLocation() {
            return { district: '示例区' };
          }
        },
      });
    const empty = emptyProbe();
    const original = api.match;
    const durations = [];
    let inFlight = false,
      probes = 0,
      peak = 0;
    api.match = async (...args) => {
      assert.equal(inFlight, false);
      inFlight = true;
      probes++;
      const start = performance.now();
      try {
        return await original(...args);
      } finally {
        durations.push(Math.round(performance.now() - start));
        inFlight = false;
      }
    };
    api.openFollow = () => {
      let stopped = false,
        seen = 0;
      peak = Math.max(peak, ++opened - closed);
      return {
        async next() {
          assert.equal(stopped, false);
          assert.equal(inFlight, false);
          captures++;
          seen++;
          return Uint8Array.from(mode === 'blank' || seen < 3 ? empty : image).buffer;
        },
        stop() {
          if (!stopped) closed++;
          stopped = true;
        },
      };
    };
    const phases = [];
    const voice = {
      speech() {
        liveVoice = true;
        throw Error('no_mic');
      },
    };
    app = createLens({
      api,
      voice,
      render(state) {
        if (state.phase === 'options' && mode === 'portrait')
          console.error(
            JSON.stringify({ phase: state.phase, reason: state.title, probes, tracks, durations }),
          );
        if (state.phase !== phases.at(-1)) phases.push(state.phase);
      },
    });
    const state = () => app.view();
    const key = async (code) => {
      await wait(235);
      app.press(code);
    };
    api.accountName = async () => '鲸遇验收昵称';
    for (let i = 0; i < 2; i++) {
      app.open();
      await until(() => state().phase === 'preference', 'onboarding');
      if (i === 0) {
        app.hide();
        await wait(60);
      }
    }
    await key('ArrowDown');
    await key('Enter');
    await until(() => state().phase === 'ready', 'boot');
    await until(async () => (await api.profile()).nameSource === 'rokid', 'nickname');
    const identity = await api.profile();
    assert.equal(identity.settings.userId, '鲸遇验收昵称');
    assert.equal(identity.settings.preference, 'feminine');
    assert.equal(identity.settings.gender, 'masculine');
    app.hide();
    await wait(75);
    app.open();
    await until(() => state().phase === 'ready', 'reopen');
    assert.equal(state().replay, true);
    await key('Enter');
    await key('ArrowDown');
    await key('Enter');
    await until(() => state().phase === 'search', 'aim');
    assert.equal(state().title, '个人取景');
    await until(() => state().phase === 'options', 'blank');
    assert.equal(state().rows[state().cursor].id, 'find');
    assert.equal(probes, 7);
    assert.equal(closed, 1);
    const first = probes;
    mode = 'portrait';
    await key('Enter');
    await until(() => state().phase === 'found', 'found');
    assert.equal(state().match.route, 'personal');
    assert.equal(state().match.canContact, false);
    const score = state().match.score;
    assert.ok(score > 75);
    assert.equal(probes - first, 3);
    let heldMs;
    if (snapshotOnMatch) {
      const when = Date.now();
      const initial = state().match;
      const before = captures;
      assert.equal(closed, 2);
      assert.equal(state().following, false);
      assert.equal(state().rows[state().cursor].id, 'ask');
      assert.ok(initial.expiresAt - when > 87000 && initial.expiresAt - when <= 90000);
      // A moving wearer, empty camera, and no further network frames.
      mode = 'blank';
      await wait(option === '--expiry' ? initial.expiresAt - when - 1000 : 5000);
      assert.equal(state().phase, 'found');
      assert.equal(state().match.matchId, initial.matchId);
      const { current } = await api.moment();
      assert.equal(current.matchId, initial.matchId);
      assert.equal(current.saved, false);
      assert.equal(current.hasSnapshot, true);
      assert.equal(captures, before);
      assert.equal(tracks, 0);
      assert.equal(releases, 0);
      assert.equal(liveVoice, false);
      heldMs = Date.now() - when;
      if (option === '--expiry') {
        await until(() => state().phase === 'options', 'expiry', 3000);
        assert.equal((await api.moment()).current, null);
        assert.equal(
          (await (await fetch(service.origin + '/api/memories', { headers })).json()).items.length,
          0,
        );
        return {
          build: expected.slice(0, 8),
          snapshotOnMatch,
          heldMs,
          expiredMs: Date.now() - when,
          released: true,
          noVoice: !liveVoice,
          captures,
          opened,
          closed,
          tracks,
          releases,
          saved: false,
          phases,
        };
      }
    } else await until(() => tracks >= 2, 'track', 2600);
    await key('ArrowDown');
    assert.equal(state().rows[state().cursor].id, 'save');
    await key('Enter');
    await until(() => state().phase === 'personal' && state().saved, 'save', 5600);
    assert.equal(closed, 2);
    assert.equal(peak, 1);
    const { current } = await api.moment();
    assert.equal(current.place, '约·示例区');
    assert.equal(current.score, score);
    assert.equal(current.saved, true);
    assert.equal(current.hasSnapshot, true);
    app.hide();
    await until(async () => !(await api.moment()).current, 'released');
    const url = service.origin + '/api/memories';
    const { items } = await (await fetch(url, { headers })).json();
    assert.equal(items.length, 1);
    const res = await fetch(url, {
      headers,
      method: 'POST',
      body: JSON.stringify({ id: items[0].id, action: 'snapshot' }),
    });
    assert.equal(res.status, 200);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(image));
    assert.equal(liveVoice, false);
    assert.equal(published, false);
    return {
      build: expected.slice(0, 8),
      source: 'public-replay',
      repeatedGuide: true,
      nickname: 'fixture',
      defaultGender: true,
      reopen: true,
      camera: 'controlled-input',
      location: 'coarse-fixture',
      noNearby: !published,
      noVoice: !liveVoice,
      opened,
      closed,
      snapshotOnMatch,
      heldMs,
      releases,
      emptyProbes: first,
      retryProbes: probes - first,
      captures,
      tracks,
      score,
      phases,
      durations,
      byteIdentical: true,
      areaRetained: true,
      released: true,
      savedOnce: true,
    };
  } finally {
    app?.hide();
    try {
      await service?.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  console.log(JSON.stringify(await verify(process.argv[2], process.argv[3], process.argv[4])));

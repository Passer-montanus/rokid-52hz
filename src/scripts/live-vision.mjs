// A reproducible, offline camera-path check. It accepts only the public
// scikit-image calibration PNG and uses a fresh loopback app, never a live port.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { startJingyuAgora } from '../server/jingyu-main.mjs';
import { publicSamples } from './live-public.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const expected = '88431cd9653ccd539741b555fb0a46b61558b301d4110412b5bc28b5e3ea6cb5';

export async function calibrationImage(path) {
  const image = await readFile(path);
  if (digest(image) !== expected) throw Error('not_calibration_png');
  return image;
}

export async function verifyVision(path, { district = false } = {}) {
  const image = await calibrationImage(path);
  const publicReplay = await publicSamples();
  const env = { JINGYU_SENDER_TOKEN: randomBytes(32).toString('hex') };
  const root = await mkdtemp(join(tmpdir(), 'jingyu-local-vision-'));
  const file = join(root, 'proof.json');
  const start = () => startJingyuAgora({ env, publicReplay, file });
  let app;
  async function call(endpoint, data, extra) {
    const picture = Buffer.isBuffer(data);
    const res = await fetch(app.origin + '/api/' + endpoint, {
      method: data === undefined ? 'GET' : 'POST',
      headers: {
        authorization: 'Bearer ' + env.JINGYU_SENDER_TOKEN,
        'Content-Type': picture ? 'image/png' : 'application/json',
        ...extra,
      },
      body: picture ? data : JSON.stringify(data),
      signal: AbortSignal.timeout(12000),
    });
    if (res.status !== 200) throw Error(endpoint + '_http_' + res.status);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    if (res.headers.get('content-type') === 'image/png')
      return Buffer.from(await res.arrayBuffer());
    return res.json();
  }
  try {
    app = await start();
    const end = performance.now() + 19000;
    let ready;
    do {
      ready = await call('ready');
      if (ready.vision) break;
      await wait(120);
    } while (performance.now() < end);
    assert.equal(ready.source, 'public-replay');
    assert.equal(ready.vision, true);
    assert.equal(ready.ready, true);
    assert.equal((await call('whale')).settings.preference, null);
    assert.equal((await call('whale', { preference: 'any' })).settings.onboarded, true);
    const before = Date.now();
    const result = await call('match', image, {
      'X-Jingyu-Follow': '1',
      ...(district && { 'X-Jingyu-Place': encodeURIComponent('示例区') }),
    });
    const { matchId, score, appliedThreshold } = result;
    assert.equal(result.state, 'found');
    assert.equal(result.route, 'personal');
    assert.equal(result.canContact, false);
    assert.equal(result.follow, true);
    assert.equal(appliedThreshold, 75);
    assert.ok(score > appliedThreshold);
    for (let seq = 1; seq <= 3; seq++) {
      const next = await call('track', image, {
        'X-Jingyu-Match': matchId,
        'X-Jingyu-Seq': String(seq),
      });
      assert.equal(next.state, 'tracking');
      assert.equal(next.matchId, matchId);
      assert.equal(next.seq, seq);
    }
    assert.equal((await call('track/end', { matchId, keep: true })).ok, true);
    const { current } = await call('moment');
    assert.equal(current.score, score);
    assert.equal(current.hasSnapshot, true);
    assert.equal(current.place, district ? '约·示例区' : null);
    assert.ok(current.at >= before && current.at <= Date.now());
    assert.equal(current.saved, false);
    assert.equal((await call('memories')).items.length, 0);
    for (let i = 0; i < 2; i++)
      assert.equal((await call('moment', { matchId, action: 'save' })).saved, true);
    await call('moment', { matchId, action: 'discard' });
    assert.equal((await call('moment')).current, null);
    await app.close();
    app = null;
    app = await start();
    assert.equal((await call('moment')).current, null);
    const { items } = await call('memories');
    assert.equal(items.length, 1);
    const [{ id, at, place, hasSnapshot }] = items;
    assert.equal(at, current.at);
    assert.equal(place, current.place);
    assert.equal(hasSnapshot, true);
    assert.equal(items[0].score, score);
    const original = await call('memories', { id, action: 'snapshot' });
    assert.equal(digest(original), expected);
    await call('memories', { id, action: 'delete' });
    assert.equal((await call('memories')).items.length, 0);
    return {
      source: ready.source,
      route: result.route,
      score,
      appliedThreshold,
      onboarded: true,
      trackedFrames: 3,
      districtFixture: district,
      savedOnce: true,
      persisted: true,
      byteIdentical: true,
      deleted: true,
      noCloud: true,
    };
  } finally {
    try {
      await app?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (
    ![3, 4].includes(process.argv.length) ||
    (process.argv[3] && process.argv[3] !== '--district')
  )
    throw Error('expected_png_path');
  console.log(
    JSON.stringify(
      await verifyVision(process.argv[2], { district: process.argv[3] === '--district' }),
    ),
  );
}

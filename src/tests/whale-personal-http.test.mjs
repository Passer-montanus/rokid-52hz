import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fixture,
  jpeg,
  photo,
  current,
  find,
  profile,
  ingest,
  receiving,
  chat,
  history,
} from './jingyu-service-personal-fixture.mjs';

// Contract check against the shared server. Only generated local identities,
// a synthetic detector and random-port loopback are used. No voice adapter.
test('1-01 / 1-02 / 1-04 环回从空档到反馈重排，再核对附近分数与身份隔离', async (t) => {
  const f = await fixture(t, { real: false, persistent: false });
  const { call, peer } = f;
  const shot = () => call(photo, jpeg);
  assert.deepEqual(await call(photo, jpeg, { status: 403 }), { error: 'onboarding_required' });
  assert.equal(f.buffers.length, 0);
  const sender = await call(profile, { preference: 'feminine', threshold: 90 });
  assert.equal(sender.settings.onboarded, true);
  assert.equal(sender.settings.gender, 'masculine');
  assert.deepEqual(await shot(), { state: 'empty', reason: 'profile_not_ready' });
  assert.equal(f.buffers.length, 0);
  assert.deepEqual(await call(ingest, { ...history, source: 'demo' }, { status: 400 }), {
    error: 'invalid_ingest',
  });
  assert.equal((await call(ingest, history)).ready, true);
  assert.equal((await peer(profile)).ready, false);
  const first = await shot();
  assert.equal(first.canContact, false);
  assert.equal(first.route, 'personal');
  assert.equal(first.score, 92);
  const like = { matchId: first.matchId, action: 'like' };
  await call(current, like);
  await call(current, like);
  assert.equal(f.feedback.length, 1);
  f.tick(100);
  const second = await shot();
  assert.equal(second.score, 95);
  assert.equal(second.appliedThreshold, 90);
  await call(profile, { threshold: 95 });
  assert.deepEqual(await shot(), { state: 'empty' });
  const recipient = await peer(profile, { preference: 'masculine', threshold: 97 });
  assert.equal(recipient.settings.gender, 'feminine');
  await peer(ingest, history);
  await f.locate();
  assert.deepEqual(await call(find, {}), { state: 'empty' });
  await peer(receiving, { enabled: true });
  const nearby = await call(find, {});
  assert.equal(nearby.route, 'nearby');
  assert.equal(nearby.canContact, true);
  assert.equal(nearby.score, 100);
  assert.equal(nearby.appliedThreshold, 97);
  assert.deepEqual(f.peerWhale.matchingProfile().votes, { posture: {}, outline: {} });
  assert.doesNotMatch(
    JSON.stringify([first, second, nearby, await call(current), await peer(chat), f.logs]),
    /features|posture|outline|votes|level|medium|restingBpm|frequencyHz|latitude|longitude|private-first-frame/,
  );
  assert.doesNotMatch(JSON.stringify(nearby), /mask|boxes|pixels|heartRate|settings|position/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createLens } from '../agent/pages/meet/lens.js';
import { createLensApi } from '../agent/pages/meet/api.js';
import { readProfile } from '../agent/pages/meet/model.js';
import { liveLabel } from '../agent/pages/meet/realhud.js';
import { rehearsal } from '../lens-preview/rehearsal.mjs';

const config = {
  role: 'sender',
  synthetic: false,
  url: 'https://lens.invalid',
  authorization: 'Bearer offline-fixture',
};
const replay = 'public-replay';

test('R2.0 回放样本只解释历史，忽略错误注入的当前读数，保留真实设置', async () => {
  const r = rehearsal(createLens, { mode: 'personal', replay: true, firstVisit: true });
  const snapshot = await r.api.profile();
  const now = r.clock.now();
  assert.equal(snapshot.source, replay);
  for (const sampledAt of [now, now - 86400000, null]) {
    const raw = { ...snapshot, sampledAt, live: { heartRateBpm: 177, steps: 98765 } };
    const profile = readProfile(raw, now, replay);
    assert.equal(profile.ready, true);
    assert.equal(profile.source, replay);
    assert.equal(profile.sample, null);
    assert.equal(profile.liveStatus, 'replay');
    assert.equal(profile.history.days, 12);
    assert.equal(profile.history.rest, 65);
    assert.equal(profile.settings.gender, null);
    assert.equal(profile.settings.preference, null);
    assert.throws(() => readProfile(raw, now, 'personal'), /profile/);
    assert.throws(() => readProfile(raw, now, 'simulated'), /profile/);
  }
  const empty = readProfile({ ...snapshot, ready: false, portrait: null }, now, replay);
  assert.equal(empty.history, undefined);
  assert.equal(empty.sample, null);
  assert.equal(empty.ready, false);
});

test('R2.0 前台固定 /api/whale 来源，GET、POST、探测或取景预检换源均停止旧界面', async () => {
  for (const start of ['personal', replay])
    for (const action of ['poll', 'save', 'probe', 'find']) {
      const r = rehearsal(createLens, { mode: 'personal', replay: start === replay });
      let source = start;
      const calls = [];
      const initial = await r.api.profile();
      const http = createLensApi(config, async (url, opts) => {
        assert.equal(opts.headers.Authorization, config.authorization);
        assert.ok(!('X-Jingyu-Moment' in opts.headers));
        const path = url.slice(config.url.length);
        const body = opts.body && JSON.parse(opts.body);
        calls.push([path, opts.method, body]);
        const output =
          path === '/api/ready'
            ? { stage: '52hz', ready: true, source, vision: true, voice: true }
            : { ...initial, source, settings: { ...initial.settings, ...body } };
        return { ok: true, json: async () => output };
      });
      const { profile, save, ready } = http;
      Object.assign(r.api, { profile, save, ready });
      assert.equal(http.real, true);
      assert.equal(http.ingest, undefined);
      await r.jump({ poll: 'home', save: 'gender', probe: 'settings', find: 'choose' }[action]);
      const state = r.app.view;
      assert.equal(state().replay, start === replay);
      source = start === replay ? 'personal' : replay;
      if (action === 'poll') await r.clock.advance(5000);
      if (action === 'save') await r.select(2);
      if (action === 'probe') await r.select(3);
      if (action === 'find') await r.select(1);
      assert.equal(state().phase, 'bootError', action);
      assert.match(state().title, /来源/);
      assert.equal(state().history, undefined);
      assert.equal(state().sample, undefined);
      assert.equal(state().settings, undefined);
      if (action === 'save')
        assert.deepEqual(calls.at(-1), ['/api/whale', 'POST', { gender: 'feminine' }]);
      if (action === 'find')
        assert.deepEqual(r.trace, ['locate', 'position', 'nearby', 'withdraw']);
      assert.ok(!r.trace.includes('camera'));
      assert.deepEqual(r.calls, []);
      await r.press('Enter');
      assert.equal(state().phase, 'ready');
      assert.equal(state().replay, source === replay);
      r.app.hide();
      assert.equal(r.clock.pending(), 0);
    }
});

test('R2.0 /api/ready 两种真实来源允许并核对就绪条件，模拟档仍走原接口', async () => {
  let frame;
  const call = async () => ({ ok: true, json: async () => frame });
  const http = createLensApi(config, call);
  for (const source of ['personal', replay]) {
    frame = { stage: '52hz', source, ready: true, vision: true, voice: false };
    assert.equal(await http.ready(), true);
    assert.equal(await http.ready(undefined, false, source), true);
    assert.deepEqual(await http.ready(undefined, true, source), { vision: true, voice: false });
    frame.ready = false;
    await assert.rejects(http.ready(), /profile_not_ready/);
    delete frame.ready;
    await assert.rejects(http.ready(), /service/);
    frame.ready = true;
    frame.vision = false;
    await assert.rejects(http.ready(), /model/);
  }
  for (const source of ['simulated', 'public', 'public_replay', '', undefined]) {
    frame = { stage: '52hz', source, ready: true, vision: true };
    await assert.rejects(http.ready(), /service/);
    await assert.rejects(http.ready(undefined, true), /service/);
  }
  frame = { stage: '52hz', source: 'simulated', vision: true };
  const old = createLensApi({ ...config, synthetic: true }, call);
  assert.equal(await old.ready(), true);
  assert.equal(old.locate, undefined);
  assert.equal(old.command, undefined);
});

test('R2.0 独立、个人和附近不变更真实媒体、主动授权或菜单，回放不生成即时值', async () => {
  for (const mode of ['solo', 'personal', 'nearby']) {
    const r = rehearsal(createLens, { mode, replay: true });
    const state = r.app.view;
    await r.jump('home');
    assert.equal(state().real, true);
    assert.equal(state().replay, true);
    assert.equal(state().sample, null);
    assert.equal(liveLabel(state(), r.clock.now()), '无实时数据');
    await r.press('ArrowDown');
    await r.select(0);
    await r.select(1);
    await r.select(3);
    assert.equal(state().settings.gender, 'other');
    assert.equal(state().replay, true);
    assert.equal(state().settings.preference, 'any');
    await r.jump('choose');
    assert.deepEqual(r.trace, []);
    assert.deepEqual(
      state().rows.map((i) => i.id),
      ['ask', 'find'],
    );
    if (mode === 'solo') {
      await r.select(0);
      assert.deepEqual(r.trace, ['assistant']);
      assert.deepEqual(r.calls[0].options, { moment: 'none' });
    } else {
      await r.select(1);
      assert.equal(state().replay, true);
      const nearby = mode === 'nearby';
      if (!nearby) await r.clock.advance(400);
      assert.equal(state().phase, 'found');
      assert.equal(state().rows, undefined);
      await r.complete();
      assert.deepEqual(
        state().rows.map((i) => i.id),
        nearby ? ['letter', 'invite', 'ask'] : ['ask', 'save'],
      );
      assert.deepEqual(
        r.trace,
        nearby
          ? ['locate', 'position', 'nearby']
          : ['locate', 'position', 'nearby', 'camera', 'match', 'withdraw', 'stopCamera', 'keep'],
      );
      assert.equal(r.calls.length, 0);
      await r.select(nearby ? 2 : 0);
      assert.equal(r.calls[0].options.moment, r.current().matchId);
      assert.equal(state().route, mode);
    }
    assert.equal(state().phase, 'assistant');
    assert.equal(state().replay, true);
    assert.equal(state().real, true);
    assert.equal(r.calls[0].purpose, 'assistant');
    r.app.hide();
    assert.equal(r.calls[0].stopped, true);
    assert.equal(r.clock.pending(), 0);
  }
});

test('R2.0 回放档失联仍保留来源，重新进入才接受普通档，模拟档无法替代两者', async () => {
  const r = rehearsal(createLens, { mode: 'personal', replay: true });
  await r.jump('home');
  const baseline = await r.api.profile();
  r.api.profile = async () => {
    throw Error('offline');
  };
  await r.clock.advance(5000);
  assert.equal(r.app.view().replay, true);
  assert.equal(liveLabel(r.app.view(), r.clock.now()), '刷新失败');
  const newProfile = (source) => async () => ({
    ...baseline,
    source,
    sampledAt: r.clock.now(),
    live: { heartRateBpm: 99, steps: 5 },
  });
  r.api.profile = newProfile('simulated');
  await r.clock.advance(4000);
  assert.equal(r.app.view().phase, 'bootError');
  await r.press('Enter');
  assert.equal(r.app.view().phase, 'bootError');
  r.api.profile = newProfile('personal');
  await r.press('Enter');
  assert.equal(r.app.view().replay, false);
  assert.equal(r.app.view().sample.bpm, 99);
  r.app.hide();
  r.api.profile = newProfile(replay);
  r.app.open();
  await r.clock.advance(0);
  assert.equal(r.app.view().replay, true);
  assert.equal(r.app.view().sample, null);
  r.app.hide();
  assert.equal(r.clock.pending(), 0);
});

test('联调 R2.1 以服务端阈值为准，普通档 90 和回放新档 75 均可修改，不覆盖已有设置', async () => {
  for (const replay of [false, true]) {
    const r = rehearsal(createLens, { mode: 'personal', replay });
    const initial = replay ? 75 : 90;
    const saves = [];
    const write = r.api.save;
    r.api.save = (patch) => {
      saves.push(patch);
      return write(patch);
    };
    await r.jump('heartSettings');
    assert.equal(r.app.view().settings.threshold, initial);
    assert.deepEqual(saves, []);
    await r.select(0);
    await r.press('ArrowUp');
    await r.press('Enter');
    assert.deepEqual(saves, [{ threshold: initial + 1 }]);
    await r.jump('heartSettings');
    assert.equal(r.app.view().settings.threshold, initial + 1);
    await write({ threshold: 82 });
    await r.jump('result');
    assert.equal(r.app.view().match.appliedThreshold, 82);
    assert.equal(r.app.view().match.score, 86);
    assert.equal(saves.length, 1);
    r.app.hide();
    assert.equal(r.clock.pending(), 0);
  }
});

test('R2.1 合成日数据经同版内存档案工厂进入镜片，回放设置与普通档独立', async () => {
  const { createPersonalProfile, createPublicReplayProfile } =
    await import('../server/whale-personal.mjs');
  const r = rehearsal(createLens, { mode: 'solo' });
  // Deliberately gapped, invented days. No files and no external dataset.
  const days = [1, 2, 3, 5, 8, 9, 10, 13].map((d) => ({
    date: '2020-02-' + String(d).padStart(2, '0'),
    restingBpm: 62 + (d % 4),
    sleepHours: 7 + (d % 3) / 2,
    steps: 5000 + d * 100,
  }));
  const fixture = createPublicReplayProfile({ now: r.clock.now, days });
  const wearer = createPersonalProfile({ now: r.clock.now, seed: 'separate-profile' });
  let active = fixture;
  r.api.profile = async () => active.snapshot();
  r.api.save = async (patch) => active.update(patch);
  async function confirmFirstVisit() {
    assert.equal(active.snapshot().settings.preference, null);
    await r.jump('home');
    if (active === fixture) {
      assert.equal(r.app.view().phase, 'intro');
      await r.press('Enter');
    }
    assert.equal(r.app.view().phase, 'preference');
    await r.select(1);
    assert.equal(r.app.view().phase, 'welcome');
    await r.clock.advance(2000);
    assert.equal(r.app.view().phase, 'ready');
    assert.equal(active.snapshot().settings.onboarded, true);
  }
  await confirmFirstVisit();
  await r.jump('data');
  assert.equal(r.app.view().replay, true);
  assert.equal(r.app.view().ready, true);
  assert.equal(r.app.view().history.days, days.length);
  assert.equal(r.app.view().sample, null);
  assert.equal(r.app.view().history.rest, fixture.snapshot().portrait.restingBpm);
  await r.jump('settings');
  const settings = r.app.view().settings;
  assert.equal(settings.gender, null);
  assert.equal(settings.preference, 'any');
  assert.equal(settings.threshold, 75);
  await r.select(1);
  await r.select(0);
  await r.press('ArrowUp');
  await r.press('Enter');
  assert.equal(fixture.snapshot().settings.threshold, 76);
  active = wearer;
  await confirmFirstVisit();
  await r.jump('settings');
  assert.equal(r.app.view().replay, false);
  assert.equal(r.app.view().settings.threshold, 90);
  active = fixture;
  await r.jump('heartSettings');
  assert.equal(r.app.view().settings.threshold, 76);
  assert.equal(r.app.view().replay, true);
  assert.deepEqual(r.trace, []);
  r.app.hide();
  assert.equal(r.clock.pending(), 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createStageDevice } from '../server/jingyu-stage-device.mjs';
import { createStageProfile } from '../server/whale-personal.mjs';
import { createLens, OPENING_MS, WELCOME_MS } from '../agent/pages/meet/lens.js';
import { FRESH_MS, readProfile } from '../agent/pages/meet/model.js';
import { rehearsal, virtualClock } from '../lens-preview/rehearsal.mjs';
import { replay } from './jingyu-service-stage-fixture.mjs';

function setup(clock, role = 'sender', lan = true) {
  const now = clock.now;
  const device = createStageDevice({ role, startAt: now(), now, lan });
  return createStageProfile({ now, days: replay[role], device });
}

// Only timestamps on Mac responses move. Sensor ages, display timers and
// the server's grant lifetimes remain independent of the simulated skew.
function wifi(t, offset = 0, mode = 'personal', modelState) {
  const r = rehearsal(
    (options) => createLens({ ...options, getStorage: () => ({ getItem: () => '1' }) }),
    { mode, wearable: true, local: true, issue: 'still', modelState },
  );
  const { api, app, clock } = r;
  for (const name of [
    'profile',
    'nearby',
    'match',
    'confirmNearby',
    'currentNearby',
    'encounter',
    'compose',
  ]) {
    const original = api[name];
    api[name] = async (...args) => {
      const frame = { ...(await original(...args)) };
      if (name === 'profile') {
        frame.serverAt = clock.now() + offset;
        frame.sampledAt = frame.serverAt - 5000;
      }
      for (const key of ['stillUntil', 'expiresAt'])
        if (Number.isSafeInteger(frame[key])) frame[key] += offset;
      return frame;
    };
  }
  t.after(async () => {
    app.hide();
    await clock.advance(0);
    assert.equal(clock.pending(), 0);
  });
  return r;
}

test('R3.24 眼前命中按 Mac 的绝对截止时间换算，晚到的首帧不延长十秒', async (t) => {
  for (const shift of [1, 1500, -16000, 120000, -120000]) {
    const r = wifi(t, shift);
    const { api, app, clock } = r;
    const gate = Promise.withResolvers();
    const original = api.match;
    let image;
    api.match = async (...args) => {
      image = await original(...args);
      return gate.promise;
    };
    await r.jump('found');
    await clock.advance(1200);
    gate.resolve(image);
    await clock.advance(0);
    assert.equal(app.view().phase, 'found', String(shift));
    assert.equal(app.view().match.stillUntil, clock.now() + 8800);
    await clock.advance(8799);
    assert.equal(app.view().phase, 'found');
    await clock.advance(1);
    assert.equal(app.view().phase, 'options');
    assert.equal(r.current(), null);
    assert.equal(r.trace.filter((x) => x === 'match').length, 1);
  }
});

test('R3.24 时差不会吃掉附近同频、草稿和接听时间，也不会延长邀请', async (t) => {
  for (const offset of [-120000, 120000]) {
    for (const mode of ['letter', 'voice']) {
      const r = wifi(t, offset, 'nearby');
      await r.jump('complete');
      assert.equal(r.app.view().phase, 'interact');
      await r.clock.advance(10000);
      if (mode === 'letter') {
        for (const key of ['Enter', 'Enter', 'Enter', 'Enter', 'ArrowDown', 'Enter'])
          await r.press(key);
      } else {
        await r.press('ArrowDown');
        await r.press('Enter');
      }
      assert.equal(r.app.view().phase, mode === 'letter' ? 'unread' : 'pending');
      assert.equal(r.app.view().until, r.clock.now() + 30000);
      await r.clock.advance(2800);
      assert.equal(r.app.view().phase, mode === 'letter' ? 'text' : 'approved');
    }
  }
});

test('R3.24 每三秒切换首页和数据页仍按原节奏更新，长时间离开返回立即取数', async (t) => {
  const r = wifi(t);
  await r.jump('home');
  const first = r.app.view().sample;
  let polls = 0;
  const get = r.api.profile;
  r.api.profile = (...args) => {
    polls++;
    return get(...args);
  };
  for (let i = 0; i < 4; i++) {
    await r.press('ArrowUp', 3000);
    await r.press('Backspace', 3000);
  }
  assert.equal(polls, 4);
  assert.ok(r.app.view().sample.steps > first.steps);
  await r.press('ArrowDown');
  await r.clock.advance(30000);
  assert.equal(polls, 4);
  await r.press('Backspace');
  assert.equal(r.app.view().phase, 'ready');
  assert.equal(polls, 5);
  assert.equal(r.app.view().liveStatus, 'fresh');
});

test('R3.24 弱网下跨三个读数页面共用尚未完成的读取，离开后立即撤销', async (t) => {
  const r = wifi(t);
  const { api, clock, app } = r;
  await r.jump('home');
  const get = api.profile;
  const requests = [];
  api.profile = (signal) => {
    const task = Promise.withResolvers();
    requests.push({ signal, task });
    return task.promise;
  };
  await clock.advance(5000);
  const snapshot = await get();
  for (const code of ['ArrowUp', 'Enter', 'Backspace', 'Backspace', 'ArrowUp', 'Enter'])
    await r.press(code);
  assert.equal(app.view().phase, 'frequency');
  assert.equal(requests.length, 1);
  assert.ok(!requests[0].signal.aborted);
  requests[0].task.resolve(snapshot);
  await clock.advance(0);
  assert.equal(app.view().sample.steps, snapshot.live.steps);
  await clock.advance(5000);
  assert.equal(requests.length, 2);
  for (const code of ['Backspace', 'Backspace', 'ArrowDown']) await r.press(code);
  assert.equal(app.view().phase, 'settings');
  assert.ok(requests[1].signal.aborted);
  requests[1].task.resolve(snapshot);
  await clock.advance(0);
  assert.equal(app.view().phase, 'settings');
});

test('R3.24 语音模型列表暂时不可用时，返回首页的即时读数和后续轮询不受影响', async (t) => {
  const r = wifi(t, 5000, 'personal', {});
  const { api, app, clock } = r;
  api.voiceModels = async () => {
    throw Error('offline');
  };
  await r.jump('settings');
  await clock.advance(20000);
  await r.press('Backspace');
  assert.equal(app.view().liveStatus, 'fresh');
  const first = app.view().sample.sampledAt;
  await clock.advance(5000);
  assert.ok(app.view().sample.sampledAt > first);
});

test('R3.24 反复报告网络恢复时，只补读一次', async (t) => {
  const { api, app, clock } = wifi(t);
  app.open();
  await clock.advance(0);
  app.offline();
  const get = api.profile;
  let calls = 0;
  api.profile = (...args) => {
    calls++;
    return get(...args);
  };
  for (let i = 0; i < 5; i++) app.online();
  await clock.advance(0);
  assert.equal(calls, 1);
  assert.equal(app.view().liveStatus, 'fresh');
});

test('R3.24 断网撤销旧读取，重连立即刷新，保留 30 天缩放', async (t) => {
  for (const phase of ['home', 'data', 'frequency']) {
    const r = wifi(t);
    const { api, app, clock } = r;
    await r.jump(phase);
    if (phase === 'frequency') app.zoom(30);
    const original = api.profile,
      pending = Promise.withResolvers();
    let signal;
    api.profile = (s) => {
      signal = s;
      return pending.promise;
    };
    await clock.advance(5000);
    const late = await original();
    app.offline();
    pending.resolve(late);
    await clock.advance(0);
    assert.equal(app.view().liveStatus, 'offline', phase);
    assert.equal(app.view().sample, null);
    assert.ok(signal.aborted);
    api.profile = original;
    app.online();
    await clock.advance(0);
    assert.equal(app.view().liveStatus, 'fresh');
    if (phase === 'frequency') assert.equal(app.view().daysShown, 30);
  }
});

test('R3.24 重复返回同一快照不会让心率和步数永久保鲜，恢复后能取新样本', async (t) => {
  const { app, clock, api } = wifi(t, -30000);
  const get = api.profile;
  const frozen = await get();
  api.profile = async () => frozen;
  app.open();
  await clock.advance(0);
  assert.equal(app.view().liveStatus, 'fresh');
  const sampledAt = app.view().sample.sampledAt;
  await clock.advance(9999);
  assert.equal(app.view().sample.sampledAt, sampledAt);
  await clock.advance(1);
  assert.equal(app.view().sample, null);
  assert.equal(app.view().liveStatus, 'expired');
  assert.ok(app.view().history.frequency);
  api.profile = get;
  await clock.advance(5000);
  assert.ok(app.view().sample.sampledAt > sampledAt);
});

test('R3.24 慢回包不能给已过期的样本续期，也不能使未来的样本变成有效读数', async (t) => {
  const { api, clock } = wifi(t, 1500);
  const frame = await api.profile();
  const sentAt = clock.now();
  await clock.advance(1800);
  for (const age of [-1, 13500, 14999]) {
    const result = readProfile(
      { ...frame, sampledAt: frame.serverAt - age },
      clock.now(),
      frame.source,
      { sentAt },
    );
    assert.equal(result.sample, null);
  }
});

test('R3.23 真机读数保留同一秒的心率和步数，只有佩戴者按服务时钟核对时效', async () => {
  const clock = virtualClock();
  const lan = setup(clock);
  const mac = setup(clock, 'sender', false);
  const peer = setup(clock, 'peer');
  const stream = createStageDevice({ role: 'sender', startAt: clock.now(), now: clock.now });
  for (const elapsed of [0, 1, 3100, 15099, 43987, 136000, 604777]) {
    await clock.advance(elapsed);
    const at = clock.now();
    const data = lan.snapshot();
    const age = at - data.sampledAt;
    assert.equal(data.serverAt, at);
    assert.ok(age >= 4500 && age < 5500);
    const tick = stream.read(at).samples.windows.find((p) => p.at === data.sampledAt);
    assert.deepEqual(data.live, { heartRateBpm: tick.heartRateBpm, steps: tick.steps });
    assert.deepEqual(lan.signal(), mac.signal());
    for (const other of [peer, mac]) assert.ok(!('serverAt' in other.snapshot()));
    for (const offset of [-60000, -1500, 0, 16000, 60000]) {
      const now = at + offset;
      const profile = readProfile(data, now);
      assert.equal(profile.liveStatus, 'fresh');
      assert.equal(profile.sample.sampledAt, now - age);
      assert.equal(profile.sample.bpm, tick.heartRateBpm);
      assert.equal(profile.sample.steps, tick.steps);
      assert.equal(profile.history.historyHz.length, 30);
      for (const sampledAt of [at + 1, at - FRESH_MS, null, 0]) {
        assert.equal(readProfile({ ...data, sampledAt }, now).sample, null);
      }
    }
  }
});

test('R3.23 引导只在收到偏好确认后完成，重新安装不抹去已有资料', async () => {
  const clock = virtualClock();
  const person = setup(clock);
  const before = person.update({ preference: 'feminine' }).settings;
  const storage = new Map();
  const getStorage = () => ({
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  });
  const api = {
    real: true,
    profile: async () => person.snapshot(),
    save: async () => {
      throw Error('settings_unavailable');
    },
  };
  async function launch(phase) {
    const app = createLens({ api, clock, getStorage });
    app.open();
    await clock.advance(0);
    assert.equal(app.view().phase, phase);
    return app;
  }
  const first = await launch('intro');
  await clock.advance(OPENING_MS);
  assert.equal(first.view().cursor, 2);
  first.press('Enter');
  await clock.advance(0);
  assert.equal(first.view().phase, 'saveError');
  assert.equal(storage.size, 0);
  first.hide();
  const retry = await launch('intro');
  retry.hide();
  retry.open();
  await clock.advance(0);
  assert.equal(retry.view().phase, 'preference');
  assert.equal(retry.view().cursor, 2);
  api.save = async (patch) => person.update(patch);
  retry.press('Enter');
  await clock.advance(0);
  assert.equal(retry.view().phase, 'welcome');
  assert.deepEqual([...storage.values()], ['1']);
  await clock.advance(WELCOME_MS);
  assert.equal(retry.view().phase, 'ready');
  assert.deepEqual(person.snapshot().settings, before);
  retry.hide();
  (await launch('ready')).hide();
  storage.clear();
  (await launch('intro')).hide();
  assert.equal(clock.pending(), 0);
});

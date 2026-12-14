import test from 'node:test';
import assert from 'node:assert/strict';
import { createLens } from '../agent/pages/meet/lens.js';
import {
  readProfile,
  readRoute,
  readReceipt,
  impactIntensity,
  MAX_FRAME_AGE_MS,
} from '../agent/pages/meet/model.js';
import { liveLabel } from '../agent/pages/meet/realhud.js';
import { rehearsal } from '../lens-preview/rehearsal.mjs';
import { createPersonalProfile } from '../server/whale-personal.mjs';

function suite(t, mode = 'personal', issue = '', margin = 4, wearable = false) {
  const r = rehearsal(createLens, { mode, issue, margin, wearable });
  t.after(async () => {
    r.app.hide();
    await r.clock.advance(0);
    assert.equal(r.clock.pending(), 0, 'all foreground timers cleared');
    assert.ok(
      r.calls.every((c) => c.stopped),
      'all voice ports closed',
    );
    assert.deepEqual(r.app.view(), { phase: 'hidden' });
  });
  return { ...r, state: r.app.view, items: () => r.app.view().rows.map((row) => row.id) };
}

test('2-01 真实个人档接口，缺手环、历史、0 步与采样过期彼此独立', async (t) => {
  const r = suite(t, 'solo');
  const person = createPersonalProfile({ now: r.clock.now, seed: 'lens-personal-test' });
  const at = r.clock.now(),
    day = 86400000;
  const inputs = [];
  r.api.profile = async () => person.snapshot();
  r.api.save = async (patch) => {
    inputs.push(patch);
    return person.update(patch);
  };
  await r.jump('home');
  assert.equal(r.state().phase, 'intro');
  await r.clock.advance(5000);
  assert.equal(r.state().phase, 'preference');
  assert.equal(r.state().first, true);
  await r.select(1);
  assert.equal(r.state().phase, 'welcome');
  await r.press('Enter');
  assert.equal(r.state().phase, 'ready');
  assert.equal(r.state().ready, false);
  assert.equal(r.state().sample, null);
  assert.equal(r.state().history, undefined);
  assert.equal(liveLabel(r.state(), at), '暂无实时数据');
  await r.press('ArrowDown');
  assert.deepEqual(r.items(), ['profile', 'heart', 'voiceModel', 'probe']);
  await r.select(0);
  assert.deepEqual(r.items(), ['id', 'gender', 'preference']);
  await r.select(1);
  await r.select(3);
  assert.equal(r.state().settings.gender, 'other');
  assert.equal(r.state().settings.preference, 'any');
  assert.equal(r.state().settings.onboarded, true);
  await r.select(2);
  await r.select(0);
  assert.equal(r.state().settings.preference, 'masculine');
  assert.equal(r.state().settings.gender, 'other');
  await r.select(1);
  await r.select(0);
  assert.equal(r.state().settings.gender, null);
  assert.deepEqual(inputs, [
    { preference: 'any' },
    { gender: 'other' },
    { preference: 'masculine' },
    { gender: null },
  ]);
  person.ingest({
    source: 'manual',
    days: Array.from({ length: 9 }, (_, i) => ({
      at: at - day * (9 - i),
      sleepHours: 7.3,
      restingBpm: 62,
      steps: 5100 + i * 60,
    })),
  });
  await r.jump('data');
  assert.equal(r.state().sample, null);
  assert.equal(r.state().ready, true);
  assert.equal(r.state().history.days, 9);
  assert.equal(r.state().history.rest, 62);
  const stamp = r.clock.now();
  person.ingest({
    source: 'manual',
    windows: [{ at: stamp, heartRateBpm: 75, steps: 0, active: false }],
  });
  await r.jump('home');
  assert.deepEqual(r.state().sample, { sampledAt: stamp, bpm: 75, steps: 0 });
  assert.equal(liveLabel(r.state(), stamp), '实时 75 次/分');
  await r.clock.advance(14999);
  assert.equal(r.state().sample.bpm, 75);
  await r.clock.advance(1);
  assert.equal(r.state().sample, null);
  assert.equal(r.state().liveStatus, 'expired');
  assert.equal(r.state().history.days, 9);
  assert.equal(liveLabel(r.state(), r.clock.now()), '采样已过期');
  assert.deepEqual(r.trace, []);
});

test('2-01 真实和旧模拟档互不混用，跨来源拒绝且能重连', async (t) => {
  const r = suite(t);
  const data = await r.api.profile(),
    now = r.clock.now();
  assert.throws(() => readProfile(data, now, 'simulated'), /profile/);
  for (const prop of [
    { source: 'simulated' },
    { source: 'unknown' },
    { ready: 1 },
    { settings: { ...data.settings, gender: 'guess' } },
  ]) {
    assert.throws(() => readProfile({ ...data, ...prop }, now, 'personal'), /profile/);
  }
  for (const patch of [
    { sampledAt: now + 1 },
    { sampledAt: null },
    { live: { heartRateBpm: 0, steps: 12 } },
    { live: { heartRateBpm: '78' } },
    { live: null },
  ])
    assert.equal(readProfile({ ...data, ...patch }, now, 'personal').sample, null);
  const profile = r.api.profile;
  r.api.profile = async () => ({ ...data, source: 'simulated' });
  await r.jump('home');
  assert.equal(r.state().phase, 'bootError');
  assert.deepEqual(r.trace, []);
  r.api.profile = profile;
  await r.press('Enter');
  assert.equal(r.state().phase, 'ready');
  r.api.profile = async () => {
    throw Error('offline');
  };
  await r.clock.advance(5000);
  assert.equal(r.state().liveStatus, 'offline');
  assert.equal(r.state().sample, null);
  r.api.profile = profile;
  await r.clock.advance(4000);
  assert.equal(r.state().liveStatus, 'fresh');
});

test('2-01 首页首次轻点和重复事件不开麦，独立确认无定位、图像或前一轮绑定', async (t) => {
  const r = suite(t, 'solo');
  await r.jump('home');
  r.app.press('Enter', 'key');
  r.app.press('Enter', 'tap');
  await r.clock.advance(0);
  assert.equal(r.state().phase, 'options');
  assert.deepEqual(r.trace, ['locate', 'position', 'nearby', 'withdraw']);
  assert.deepEqual(r.calls, []);
  await r.jump('choose');
  assert.equal(r.state().phase, 'choose');
  assert.deepEqual(r.items(), ['ask', 'find']);
  assert.deepEqual(r.trace, []);
  await r.press('Enter');
  assert.equal(r.state().phase, 'assistant');
  assert.equal(r.state().route, undefined);
  assert.deepEqual(r.calls[0].options, { moment: 'none' });
  assert.deepEqual(r.trace, ['assistant']);
  await r.press('Backspace');
  assert.equal(r.state().phase, 'ready');
  assert.ok(r.calls[0].stopped);
  r.calls[0].events.caption({ role: 'assistant', text: 'late' });
  r.calls[0].events.audioStatus('incoming');
  assert.equal(r.state().caption, undefined);
  assert.equal(r.state().audioStatus, undefined);
  await r.jump('result');
  assert.match(r.state().tip, /7 天/);
  assert.deepEqual(r.trace, ['locate', 'position', 'nearby', 'withdraw']);
  await r.select(0);
  assert.deepEqual(r.calls[0].options, { moment: 'none' });
});

test('2-01 / 2-04 拒麦立即释放，主动重试、点按恢复和超时退出', async (t) => {
  const r = suite(t, 'solo', 'mic');
  await r.jump('solo');
  assert.equal(r.state().phase, 'askError');
  assert.ok(r.calls[0].stopped);
  await r.press('Backspace');
  assert.equal(r.state().phase, 'ready');
  await r.jump('solo');
  r.setIssue('');
  await r.press('Enter');
  const call = r.calls[1];
  let resumes = 0;
  call.resume = () => {
    resumes++;
  };
  call.events.state({ lifecycle: 'running', media: 'connected', audio: 'suspended' });
  await r.press('Enter');
  assert.equal(resumes, 1);
  assert.equal(call.stopped, false);
  await r.clock.advance(65000);
  assert.equal(call.stopped, true);
  assert.equal(r.state().phase, 'options');
  assert.deepEqual(r.items(), ['ask', 'find']);
});

test('2-02 拒绝定位走个人取景，视觉未就绪、个人档不足或鉴权失败不取景', async (t) => {
  const r = suite(t, 'personal', 'denied');
  await r.jump('result');
  assert.equal(r.state().phase, 'found');
  assert.deepEqual(r.trace, ['locate', 'withdraw', 'camera', 'match']);
  for (const reason of ['model', 'profile_not_ready', 'offline']) {
    r.api.ready = async () => {
      throw Error(reason);
    };
    await r.jump('result');
    assert.equal(r.state().phase, 'options');
    assert.deepEqual(r.items(), ['ask', 'find']);
    assert.deepEqual(r.trace, ['locate', 'withdraw']);
    await r.select(0);
    assert.equal(r.calls[0].options.moment, 'none');
  }
  r.setIssue('');
  r.api.nearby = async () => {
    throw Error('private');
  };
  r.api.ready = assert.fail;
  await r.jump('result');
  assert.equal(r.state().phase, 'options');
  assert.deepEqual(r.trace, ['locate', 'position', 'withdraw']);
});

test('2-02 位置刷新不会重配或延长 90 秒，附近仅滑动确认，不采集个人图像或显示假框', async (t) => {
  const r = suite(t, 'nearby');
  const nearby = r.api.nearby;
  r.api.nearby = async () => ({ ...(await nearby()), expiresAt: r.clock.now() + 300000 });
  await r.jump('found');
  assert.equal(r.state().phase, 'found');
  const foundAt = r.clock.now();
  assert.equal(r.state().match.boxes, undefined);
  await r.press('Enter');
  assert.equal(r.state().phase, 'found');
  await r.complete();
  assert.equal(r.state().phase, 'interact');
  assert.deepEqual(r.items(), ['letter', 'invite', 'ask']);
  assert.deepEqual(r.trace, ['locate', 'position', 'nearby']);
  assert.equal(r.state().match, undefined);
  const id = r.current().matchId;
  await r.clock.advance(foundAt + 89999 - r.clock.now());
  assert.equal(r.current().matchId, id);
  assert.equal(r.trace.filter((x) => x === 'position').length, 8);
  assert.equal(r.trace.filter((x) => x === 'nearby').length, 1);
  assert.equal(r.state().phase, 'interact');
  await r.clock.advance(1);
  assert.equal(r.state().phase, 'options');
  assert.deepEqual(r.trace.slice(-2), ['withdraw', 'discard']);
  assert.equal(r.current(), null);
  assert.equal(r.clock.pending(), 0);
  assert.deepEqual(r.calls, []);
});

test('2-02 附近授权失效、回执换轮、服务不可达、断网、双击和后台均停止会话与刷新', async (t) => {
  for (const action of ['stale', 'other', 'offline', 'network', 'back', 'hide', 'timeout']) {
    const r = suite(t, 'nearby');
    await r.jump('ask');
    assert.equal(r.calls[0].options.moment, r.current().matchId);
    assert.equal(r.state().route, 'nearby');
    if (action === 'stale') {
      r.setIssue('denied');
      await r.clock.advance(12000);
    } else if (action === 'other') {
      r.current().matchId = 'another';
      await r.clock.advance(900);
    } else if (action === 'offline') {
      r.api.moment = async () => {
        throw Error('offline');
      };
      await r.clock.advance(900);
    } else if (action === 'timeout') {
      r.api.moment = () => new Promise(() => {});
      await r.clock.advance(4300);
    } else if (action === 'network') r.app.offline();
    else if (action === 'back') {
      await r.press('Backspace');
      assert.equal(r.state().phase, 'interact');
      assert.ok(r.calls[0].stopped);
      await r.press('Backspace');
      assert.equal(r.state().phase, 'ending');
      await r.clock.advance(1220);
    } else r.app.hide();
    assert.equal(
      r.state().phase,
      action === 'back' ? 'ready' : action === 'hide' ? 'hidden' : 'options',
      action,
    );
    assert.equal(r.calls[0].stopped, true);
    await r.clock.advance(30000);
    assert.equal(r.trace.filter((x) => x === 'position').length, 1);
    assert.equal(r.trace.filter((x) => x === 'withdraw').length, 1);
    assert.equal(r.trace.filter((x) => x === 'nearby').length, 1);
  }
});

test('2-02 过期、错路由、带画框、可联络标记不符、无效或保留标识一律拒绝', async (t) => {
  const r = suite(t, 'nearby');
  const frame = await r.api.nearby();
  const now = r.clock.now();
  assert.equal(readRoute({ ...frame, canContact: false }, now, 'nearby').canContact, false);
  for (const patch of [
    { route: 'personal' },
    { route: null },
    { state: 'ok' },
    { canContact: null },
    { canContact: 0 },
    { expiresAt: now },
    { appliedThreshold: frame.score },
    { matchId: 'none' },
    { matchId: 'x\r\ny' },
    { matchId: 'old path' },
    { boxes: [] },
    { latitude: 0 },
    { follow: true },
    { mask: [] },
    { features: [1] },
    { score: NaN },
  ])
    assert.throws(() => readRoute({ ...frame, ...patch }, now, 'nearby'), /result|expired/);
  for (const patch of [
    { route: 'personal' },
    { hasSnapshot: true },
    { saved: 1 },
    { score: 3 },
    { matchId: 'replacement' },
  ])
    assert.throws(
      () => readReceipt({ current: { ...r.current(), ...patch } }, frame),
      /result|expired/,
    );
  r.api.nearby = async () => ({ ...frame, mask: [] });
  await r.jump('result');
  assert.equal(r.state().phase, 'options');
  assert.ok(!r.trace.includes('camera'));
  assert.deepEqual(r.calls, []);
});

test('2-03 超阈值增量影响动效，只有往返滑动解锁私人操作，不学习、不联络', async (t) => {
  for (const margin of [1, 6, 7, 16]) {
    const r = suite(t, 'personal', '', margin);
    await r.jump('result');
    assert.equal(r.state().phase, 'found');
    assert.equal(r.state().match.route, 'personal');
    assert.equal(r.state().match.canContact, false);
    const delta = Math.min(10, margin);
    assert.equal(
      impactIntensity(r.state().match.score, r.state().match.appliedThreshold),
      delta / (delta + 6),
    );
    assert.equal(r.state().rows, undefined);
    for (let n = 0; n < 12; n++) await r.press('Enter');
    await r.clock.advance(6500);
    assert.equal(r.state().phase, 'found');
    assert.equal(r.state().cursor, 0);
    assert.deepEqual(r.trace, ['locate', 'position', 'nearby', 'camera', 'match', 'withdraw']);
    assert.deepEqual(r.calls, []);
    await r.complete();
    assert.equal(r.state().phase, 'personal');
    assert.deepEqual(r.items(), ['ask', 'save']);
    await r.press('Enter');
    assert.equal(r.state().phase, 'assistant');
    assert.equal(r.state().route, 'personal');
    assert.equal(r.state().match, undefined);
    assert.deepEqual(r.calls[0].options, { moment: r.current().matchId });
    assert.deepEqual(r.trace.slice(-3), ['stopCamera', 'keep', 'assistant']);
    await r.press('Enter');
    assert.equal(r.state().phase, 'personal');
    assert.equal(r.state().match, undefined);
    assert.ok(r.calls[0].stopped);
    assert.deepEqual(r.items(), ['ask', 'save']);
  }
});

test('2-03 本人点按才保存或标注，单拍、随拍保留和误触标注互相独立', async (t) => {
  for (const kind of ['', 'still'])
    for (const index of [0, 1]) {
      const r = suite(t, 'personal', kind, 4, true);
      await r.jump('complete');
      assert.equal(r.state().phase, 'personal');
      assert.deepEqual(r.items(), ['ask', 'save']);
      assert.equal(r.trace.includes('save'), false);
      assert.equal(r.trace.includes('like'), false);
      // In wearable mode a still is also a candidate until the full gesture.
      assert.equal(r.trace.filter((x) => x === 'keep').length, 1);
      assert.ok(r.trace.indexOf('match') < r.trace.indexOf('keep'));
      assert.equal(r.current().saved, false);
      assert.equal(r.state().saved, false);
      await r.select(1);
      assert.equal(r.state().saved, true);
      assert.match(r.state().tip, /已记录/);
      assert.deepEqual(r.items(), ['ask', 'details']);
      assert.equal(r.trace.filter((x) => x === 'save').length, 1);
      assert.equal(r.trace.filter((x) => x === 'stopCamera').length, kind ? 0 : 1);
      await r.select(1);
      assert.equal(r.state().phase, 'recordDetail');
      await r.press('Enter');
      assert.deepEqual(r.items(), ['like', 'dislike']);
      assert.equal(r.trace.includes('like'), false);
      await r.select(index);
      assert.equal(r.state().phase, 'recordDetail');
      assert.equal(r.state().feedback, index ? 'dislike' : 'like');
      assert.equal(r.current().saved, true);
      assert.equal(r.state().saved, true);
      await r.press('Enter');
      assert.equal(r.state().phase, 'feedback');
      await r.press('Backspace');
      assert.equal(r.state().phase, 'recordDetail');
      await r.press('Backspace');
      assert.equal(r.state().phase, 'personal');
      assert.equal(r.state().saved, true);
      await r.press('Backspace');
      assert.equal(r.state().phase, 'ending');
      await r.clock.advance(1220);
      assert.equal(r.state().phase, 'ready');
      assert.equal(r.trace.at(-1), 'discard');
      assert.deepEqual(r.calls, []);
    }
});

test('2-03 写入失败、假回执与超时只能重试，断网和晚到的成功不改变退出结果', async (t) => {
  for (const failure of ['save', 'malformed', 'timeout', 'offline', 'back']) {
    const r = suite(t, 'personal', failure);
    const command = r.api.command,
      deferred = Promise.withResolvers(),
      ids = [];
    let signal;
    r.api.command = (id, action, active) => {
      if (action !== 'save') return command(id, action, active);
      ids.push(id);
      signal = active;
      if (ids.length > 1 || failure === 'save') return command(id, action, active);
      if (failure === 'malformed') return { ok: true, saved: false };
      return deferred.promise;
    };
    await r.jump('record');
    if (failure === 'timeout') await r.clock.advance(5000);
    if (failure === 'offline') r.app.offline();
    if (failure === 'back') await r.press('Backspace');
    assert.equal(signal.aborted, true);
    assert.ok(!r.state().saved);
    assert.doesNotMatch(r.state().title + r.state().tip, /已记录|已保存/);
    const before = r.state();
    deferred.resolve({ ok: true, saved: true });
    await r.clock.advance(0);
    assert.deepEqual(r.state(), before);
    if (failure === 'offline') {
      assert.equal(r.state().phase, 'options');
      assert.match(r.state().title, /未确认/);
    } else if (failure === 'back') assert.equal(r.state().phase, 'personal');
    else {
      assert.equal(r.state().phase, 'recordError');
      await r.press('Enter');
      assert.equal(r.state().saved, true);
      assert.equal(ids.length, 2);
      assert.equal(ids[0], ids[1]);
    }
  }
});

test('2-03 / 2-04 只有当轮 GET 回执能改变口述保存状态，文字不能发指令或传图', async (t) => {
  const r = suite(t);
  await r.jump('ask');
  const call = r.calls[0];
  for (const [role, text] of [
    ['assistant', '已保存。'],
    ['assistant', '看看这张快照'],
    ['user', '看看这张快照'],
    ['user', '记下这次相遇。'],
    ['receipt', '已记下这次相遇。'],
  ]) {
    call.events.caption({ role, text });
    assert.equal(r.state().answer, role === 'assistant');
    assert.equal(r.state().receipt, role === 'receipt');
    assert.ok(!r.state().saved);
  }
  await r.clock.advance(900);
  assert.equal(r.state().saved, false);
  assert.ok(r.state().receipt);
  assert.deepEqual(r.trace, [
    'locate',
    'position',
    'nearby',
    'camera',
    'match',
    'withdraw',
    'stopCamera',
    'keep',
    'assistant',
  ]);
  const moment = r.api.moment;
  r.api.moment = async () => ({ current: { ...r.current(), hasSnapshot: false, saved: true } });
  await r.clock.advance(1300);
  assert.equal(r.state().receiptError, true);
  assert.equal(r.state().saved, false);
  r.api.moment = moment;
  r.userReceipt();
  assert.equal(r.state().saved, false);
  await r.clock.advance(2200);
  assert.equal(r.state().saved, true);
  assert.equal(r.state().receiptError, false);
  await r.press('Enter');
  assert.deepEqual(r.items(), ['ask', 'details']);
  await r.press('Backspace');
  assert.equal(r.state().phase, 'ending');
  await r.clock.advance(1500);
  assert.equal(r.state().phase, 'ready');
  await r.press('ArrowUp');
  await r.press('ArrowUp');
  await r.press('Enter');
  assert.deepEqual(r.calls[1].options, { moment: 'none' });
  assert.equal(r.state().route, undefined);
  assert.equal(r.state().saved, undefined);
});

test('2-03 回执移除记录项时，焦点不会跳到开麦项', async (t) => {
  const r = suite(t);
  await r.jump('ask');
  const late = Promise.withResolvers();
  r.api.moment = () => late.promise;
  await r.press('Enter');
  await r.press('ArrowDown');
  assert.equal(r.state().rows[r.state().cursor].id, 'save');
  late.resolve({ current: { ...r.current(), saved: true } });
  await r.clock.advance(0);
  assert.equal(r.state().rows[r.state().cursor].id, 'details');
  await r.press('Enter');
  assert.equal(r.state().phase, 'recordDetail');
  await r.press('Enter');
  assert.equal(r.state().phase, 'recordDetail');
  assert.ok(!r.trace.some((x) => x === 'like' || x === 'dislike'));
  assert.equal(r.calls.length, 1);
});

test('2-03 失跟、过期、保留被拒或回执迟到，不继续开麦或保存，不留下几何', async (t) => {
  for (const issue of ['lost', 'stalled', 'rejected', 'hide', 'back', 'wait']) {
    const r = suite(t, 'personal', issue);
    const delayed = Promise.withResolvers();
    const original = r.api.stopFollow;
    if (issue === 'stalled') r.api.track = () => delayed.promise;
    r.api.stopFollow = async (id, keep) => {
      if (!keep || ['lost', 'stalled'].includes(issue)) return original(id, keep);
      if (issue === 'rejected') return { ok: false };
      return delayed.promise;
    };
    await r.jump('result');
    assert.equal(r.state().following, true);
    if (['lost', 'stalled'].includes(issue)) await r.clock.advance(MAX_FRAME_AGE_MS + 500);
    else {
      for (let i = 0; i < 6; i++) await r.press(i % 2 ? 'ArrowDown' : 'ArrowUp');
      if (issue !== 'rejected') assert.equal(r.state().confirming, true);
      if (issue === 'hide') r.app.hide();
      if (issue === 'back') await r.press('Backspace');
      if (issue === 'wait') await r.clock.advance(1800);
    }
    assert.equal(
      r.state().phase,
      issue === 'hide' ? 'hidden' : issue === 'back' ? 'search' : 'options',
      issue,
    );
    assert.equal(r.trace.filter((x) => x === 'stopCamera').length, 1);
    assert.equal(r.trace.filter((x) => x === 'release').length, 1);
    assert.equal(r.state().match, undefined);
    delayed.resolve({ ok: true });
    await r.clock.advance(0);
    assert.equal(r.current(), null);
    assert.deepEqual(r.calls, []);
    assert.ok(!r.trace.includes('save'));
  }
});

test('2-02 / 2-03 退到后台时撤销每个异步阶段，迟到的定位、配对、相机、识别或存档不能开新一轮', async (t) => {
  for (const [step, mode] of [
    ['locate', 'nearby'],
    ['nearby', 'nearby'],
    ['ready', 'personal'],
    ['openFollow', 'personal'],
    ['match', 'personal'],
    ['command', 'personal'],
  ]) {
    const r = suite(t, mode);
    const delayed = Promise.withResolvers(),
      original = r.api[step];
    let output;
    r.api[step] = async (...args) => {
      if (step === 'command' && args[1] === 'discard') return original(...args);
      output = await original(...args);
      return delayed.promise;
    };
    await r.jump(step === 'command' ? 'record' : 'result');
    assert.ok(output, step);
    r.app.hide();
    const before = r.trace.slice();
    delayed.resolve(output);
    await r.clock.advance(20000);
    assert.equal(r.state().phase, 'hidden');
    assert.deepEqual(r.calls, []);
    assert.equal(r.clock.pending(), 0);
    assert.ok(
      r.trace.slice(before.length).every((x) => ['release', 'stopCamera', 'discard'].includes(x)),
    );
    if (['locate', 'nearby', 'ready'].includes(step)) assert.ok(!r.trace.includes('camera'));
    if (step === 'locate') assert.ok(!r.trace.includes('position'));
    if (step === 'openFollow') assert.ok(r.trace.includes('stopCamera'));
    if (step === 'match') assert.ok(r.trace.includes('release'));
    if (step === 'nearby') assert.ok(r.trace.includes('discard'));
  }
});

test('2-02 附近配对发信须先核对，送达只显示未读，接受后再读首条并撤位置', async (t) => {
  const r = suite(t, 'nearby');
  await r.jump('letter');
  assert.equal(r.state().phase, 'compose');
  for (const phase of ['questions', 'review', 'tone', 'confirmLetter']) {
    await r.press(phase === 'confirmLetter' ? 'ArrowDown' : 'Enter');
    assert.equal(r.state().phase, phase);
    assert.ok(!r.trace.includes('deliver'));
  }
  await r.press('Enter');
  assert.equal(r.state().phase, 'unread');
  assert.deepEqual(r.state().preview, { rating: 'friendly' });
  assert.ok(!JSON.stringify(r.state()).includes('今天'));
  assert.equal(r.trace.filter((x) => x === 'deliver').length, 1);
  await r.clock.advance(2699);
  assert.equal(r.state().phase, 'unread');
  assert.ok(!r.trace.includes('withdraw'));
  await r.clock.advance(1);
  assert.equal(r.state().phase, 'text');
  assert.deepEqual(r.state().messages, [{ from: 'sender', text: '今天有什么让你开心的小事吗？' }]);
  assert.deepEqual(r.trace.slice(-2), ['withdraw', 'discard']);
  assert.deepEqual(r.calls, []);
  await r.press('Backspace');
  assert.equal(r.trace.at(-1), 'end');
});

test('2-02 / 2-04 通话获同意后撤销位置，轻点加入才开麦，双击挂断且不重开配对', async (t) => {
  const r = suite(t, 'nearby');
  await r.jump('invite');
  assert.equal(r.state().phase, 'pending');
  assert.deepEqual(r.calls, []);
  await r.clock.advance(2700);
  assert.equal(r.state().phase, 'approved');
  assert.deepEqual(r.trace, ['locate', 'position', 'nearby', 'invite', 'withdraw', 'discard']);
  assert.deepEqual(r.calls, []);
  await r.clock.advance(12000);
  assert.equal(r.state().phase, 'approved');
  await r.press('Enter');
  assert.equal(r.state().phase, 'room');
  assert.equal(r.calls[0].purpose, 'peer');
  assert.deepEqual(r.trace.slice(-2), ['peer', 'join']);
  assert.equal(r.trace.filter((x) => x === 'position').length, 1);
  await r.press('Backspace');
  assert.equal(r.calls[0].stopped, true);
  assert.deepEqual(r.trace.slice(-2), ['stopVoice', 'end']);
  assert.equal(r.state().phase, 'ending');
  assert.equal(r.clock.pending(), 1);
  await r.clock.advance(1220);
  assert.equal(r.state().phase, 'ready');
  assert.ok(!r.trace.includes('camera'));
});

test('2-02 前台取消、对方婉拒或模拟通话响应不会产生媒体连接', async (t) => {
  for (const failure of ['cancel', 'declined', 'local']) {
    const r = suite(t, 'nearby');
    const encounter = r.api.encounter;
    r.api.encounter = async (body) => {
      const reply = await encounter(body);
      if (failure === 'local') reply.mode = 'local';
      if (!body && failure === 'declined') return { ...reply, status: 'declined', revision: 2 };
      return reply;
    };
    await r.jump('invite');
    if (failure === 'cancel') await r.press('Backspace');
    await r.clock.advance(2900);
    assert.equal(r.state().phase, failure === 'cancel' ? 'ready' : 'options');
    assert.ok(r.trace.includes('withdraw'));
    assert.ok(!r.trace.includes('join'));
    assert.deepEqual(r.calls, []);
    if (failure !== 'declined') assert.ok(r.trace.includes('cancel'));
  }
});

test('2-03 损坏的单拍结果不显示，异常授予的快照或跟随要按本轮释放', async (t) => {
  for (const patch of [{ canContact: true }, { mask: [] }, { follow: true }]) {
    const r = suite(t, 'personal', 'still');
    const match = r.api.match;
    r.api.match = async (...args) => ({ ...(await match(...args)), ...patch });
    await r.jump('result');
    assert.equal(r.state().phase, 'options');
    assert.equal(r.state().match, undefined);
    assert.equal(r.current(), null);
    assert.equal(r.trace.at(-1), patch.follow ? 'release' : 'discard');
    assert.deepEqual(r.calls, []);
  }
});

test('2-02 写信未送出时仍检查附近授权，检查不抢占草稿，撤回后迟到问题失效', async (t) => {
  const r = suite(t, 'nearby');
  const deferred = Promise.withResolvers();
  let signal;
  r.api.compose = async (_, active) => {
    signal = active;
    return deferred.promise;
  };
  await r.jump('letter');
  await r.press('Enter');
  assert.equal(r.state().phase, 'suggesting');
  await r.clock.advance(2200);
  assert.equal(signal.aborted, false);
  assert.equal(r.state().phase, 'suggesting');
  r.api.moment = async () => ({ current: null });
  await r.clock.advance(2200);
  assert.equal(signal.aborted, true);
  assert.equal(r.state().phase, 'options');
  assert.deepEqual(r.trace.slice(-2), ['withdraw', 'discard']);
  deferred.resolve({ source: 'model', questions: ['早上好？', '你好？', '还好吗？'] });
  await r.clock.advance(0);
  assert.equal(r.state().phase, 'options');
  assert.equal(r.state().questions, undefined);
  assert.ok(!r.trace.includes('deliver'));
});

test('2-02 首封信听写中收到撤回，立即停麦，不保留迟到的转写与附件', async (t) => {
  const r = suite(t, 'nearby');
  const speech = r.voice.speech;
  r.voice.speech = (...args) => {
    const call = speech(...args);
    call.start = async () => call.events.inputReady();
    return call;
  };
  await r.jump('letter');
  await r.press('ArrowUp');
  await r.press('Enter');
  assert.equal(r.state().phase, 'dictate');
  const call = r.calls[0];
  assert.equal(call.options.attachVoice, true);
  r.api.moment = async () => ({ current: null });
  await r.clock.advance(2200);
  assert.equal(call.stopped, true);
  assert.equal(r.state().phase, 'options');
  const bytes = new Uint8Array(64).fill(7);
  call.events.final('无效草稿', bytes.buffer);
  assert.ok(bytes.every((v) => v === 0));
  assert.ok(!r.trace.includes('deliver'));
  assert.equal(r.clock.pending(), 0);
});

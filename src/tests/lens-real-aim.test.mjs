import test from 'node:test';
import assert from 'node:assert/strict';
import { createLens } from '../agent/pages/meet/lens.js';
import { rehearsal } from '../lens-preview/rehearsal.mjs';
import { createLensApi } from '../agent/pages/meet/api.js';
import { locatePosition } from '../agent/pages/meet/location.js';
import { validAreaName } from '../agent/pages/meet/visibility.js';

function aiming(t, issue = '', replay = true) {
  const states = [];
  const r = rehearsal(createLens, {
    mode: 'personal',
    replay,
    issue,
    render: (s) => states.push(s),
  });
  t.after(async () => {
    r.app.hide();
    await r.clock.advance(0);
    assert.equal(r.clock.pending(), 0);
    assert.ok(r.calls.every((c) => c.stopped));
  });
  return { ...r, states, state: r.app.view };
}
function noMic(r) {
  const s = r.state();
  assert.equal(s.phase, 'options');
  assert.equal(s.rows[s.cursor].id, 'find');
  assert.equal(s.rows[0].id, 'ask');
  assert.equal(s.match, undefined);
  assert.equal(r.calls.length, 0);
}

test('R2.2 确认不限后精度不够，空帧和遮挡后第三帧命中，仍只跟随这一人', async (t) => {
  const r = aiming(t, 'coarse');
  const { api, clock } = r;
  const opened = api.openFollow,
    original = api.match;
  const photos = [],
    shots = [],
    after = [],
    updates = [];
  const update = api.track;
  let cameras = 0;
  api.openFollow = (signal) => {
    cameras++;
    const handle = opened(signal);
    return {
      ...handle,
      async next() {
        if (photos.length) after.push(photos.at(-1).every((x) => x === 0));
        const data = new Uint8Array(20).fill(photos.length + 1);
        photos.push(data);
        return data.buffer;
      },
    };
  };
  api.match = (bytes, signal, follow, place) => {
    shots.push({ time: clock.now(), index: new Uint8Array(bytes)[0], follow, place });
    return original(bytes, signal, follow, place);
  };
  api.track = (bytes, id, seq, signal) => {
    updates.push({ id, seq });
    return update(bytes, id, seq, signal);
  };
  assert.equal((await api.profile()).settings.preference, 'any');
  await r.jump('aim');
  const start = clock.now();
  assert.equal(r.state().phase, 'search');
  assert.equal(r.state().tip, '请对准一人和双肩');
  assert.equal(r.state().title, '个人取景');
  assert.deepEqual(r.trace, ['locate', 'withdraw', 'camera']);
  assert.ok(!JSON.stringify(r.state()).includes('示例区'));
  await clock.advance(399);
  assert.equal(photos.length, 0);
  await clock.advance(1);
  assert.equal(shots.length, 1);
  assert.equal(r.state().phase, 'search');
  assert.ok(photos[0].every((n) => n === 0));
  await clock.advance(1000);
  assert.equal(r.state().obstructed, true);
  assert.equal(r.state().match, undefined);
  await clock.advance(1000);
  assert.equal(r.state().phase, 'found');
  assert.equal(r.state().match.route, 'personal');
  assert.equal(r.current().place, '约·示例区');
  assert.equal(cameras, 1);
  assert.deepEqual(
    shots,
    [1, 2, 3].map((index, i) => ({
      time: start + 400 + i * 1000,
      index,
      follow: true,
      place: '示例区',
    })),
  );
  const id = r.current().matchId;
  await clock.advance(6200);
  assert.equal(shots.length, 3);
  assert.ok(updates.length > 0 && updates.every((v, i) => v.id === id && v.seq === i + 1));
  assert.ok(after.length > 2 && after.every(Boolean));
  assert.equal(r.calls.length, 0);
  assert.equal(r.trace.includes('nearby'), false);
  await r.press('Enter');
  assert.equal(r.calls.length, 0);
  await r.complete();
  assert.equal(r.state().phase, 'personal');
  await r.press('Enter');
  assert.equal(r.calls[0].options.moment, id);
  assert.equal(r.trace.filter((x) => x === 'stopCamera').length, 1);
  assert.ok(photos.every((p) => p.every((n) => n === 0)));
});

test('R2.2 只在当前帧返回并释放后才取下一帧，不补发慢帧漏掉的时隙', async (t) => {
  const r = aiming(t);
  const slots = [];
  let active = 0,
    peak = 0;
  const camera = r.api.openFollow;
  r.api.openFollow = () => {
    const source = camera();
    return {
      ...source,
      async next() {
        const bytes = new Uint8Array(5).fill(42);
        peak = Math.max(peak, ++active);
        slots.push({ bytes, ...Promise.withResolvers() });
        return bytes.buffer;
      },
    };
  };
  r.api.match = async () => {
    const reply = await slots.at(-1).promise;
    active--;
    return reply;
  };
  await r.jump('aim');
  await r.clock.advance(2400);
  assert.equal(slots.length, 1);
  assert.ok(slots[0].bytes.every((x) => x === 42));
  slots[0].resolve({ state: 'empty' });
  await r.clock.advance(99);
  assert.ok(slots[0].bytes.every((x) => x === 0));
  assert.equal(slots.length, 1);
  await r.clock.advance(1);
  assert.equal(slots.length, 2);
  assert.equal(peak, 1);
  await r.clock.advance(5099);
  assert.equal(r.state().phase, 'search');
  await r.clock.advance(1);
  noMic(r);
  assert.ok(slots[1].bytes.every((x) => x === 0));
  slots[1].resolve({ state: 'empty', reason: 'ambiguous' });
  await r.clock.advance(10000);
  assert.equal(slots.length, 2);
  assert.equal(r.trace.filter((x) => x === 'stopCamera').length, 1);
  assert.equal(r.clock.pending(), 0);
});

test('R2.2 7 帧上限、遮挡和低分分别提示，异常后默认重试，滑动才会改选问询', async (t) => {
  for (const fault of ['empty', 'obstructed']) {
    const r = aiming(t, fault);
    await r.jump('aim');
    await r.clock.advance(6399);
    assert.equal(r.state().phase, 'search');
    assert.equal(r.trace.filter((x) => x === 'match').length, 6);
    await r.clock.advance(1);
    noMic(r);
    if (fault === 'obstructed') assert.match(r.state().title, /遮挡/);
    else assert.doesNotMatch(r.state().title, /脸|检测到人|没有人|没人|不到人|遮挡/);
    assert.equal(r.trace.filter((x) => x === 'match').length, 7);
    assert.equal(r.trace.filter((x) => x === 'camera').length, 1);
    assert.equal(r.trace.filter((x) => x === 'withdraw').length, 1);
    assert.equal(r.trace.filter((x) => x === 'stopCamera').length, 1);
    await r.clock.advance(20000);
    assert.equal(r.clock.pending(), 0);
    await r.press('Enter');
    assert.equal(r.state().phase, 'search');
    assert.equal(r.calls.length, 0);
    await r.clock.advance(6400);
    noMic(r);
    await r.press('ArrowUp');
    await r.press('Enter');
    assert.equal(r.state().phase, 'assistant');
    assert.equal(r.calls[0].options.moment, 'none');
  }
});

test('R2.2 单拍先留出对准时间，空结果不重复，定位和相机拒绝也不会误开麦', async (t) => {
  for (const reason of [undefined, 'ambiguous', 'profile_not_ready']) {
    const r = aiming(t, 'still', false);
    let snaps = 0,
      probes = 0;
    r.api.capture = async () => {
      snaps++;
      return new ArrayBuffer(8);
    };
    r.api.match = async () => {
      probes++;
      return { state: 'empty', reason };
    };
    await r.jump('aim');
    assert.equal(r.state().following, false);
    await r.clock.advance(1399);
    assert.equal(snaps, 0);
    await r.clock.advance(1);
    noMic(r);
    await r.clock.advance(12000);
    assert.equal(snaps, 1);
    assert.equal(probes, 1);
  }
  const denied = aiming(t, 'camera');
  await denied.jump('aim');
  noMic(denied);
  const noLocation = aiming(t, 'denied');
  await noLocation.jump('aim');
  assert.equal(noLocation.state().phase, 'search');
  await noLocation.clock.advance(400);
  assert.equal(noLocation.state().phase, 'found');
  assert.equal(noLocation.calls.length, 0);
});

test('R2.2 超龄命中不叠框、不另换目标，迟到的授权按原轮释放', async (t) => {
  for (const stage of ['slow', 'deadline', 'hide', 'back']) {
    const r = aiming(t);
    const deferred = Promise.withResolvers(),
      match = r.api.match;
    let answer, signal;
    r.api.match = async (...args) => {
      signal = args[1];
      answer = await match(...args);
      return deferred.promise;
    };
    await r.jump('aim');
    await r.clock.advance(400);
    assert.ok(answer.follow);
    if (stage === 'slow') await r.clock.advance(1200);
    if (stage === 'deadline') await r.clock.advance(7200);
    if (stage === 'hide') r.app.hide();
    if (stage === 'back') r.app.press('Backspace');
    if (stage !== 'slow') assert.ok(signal.aborted);
    deferred.resolve(answer);
    await r.clock.advance(0);
    assert.ok(!r.states.some((s) => s.phase === 'found' || s.match?.mask));
    assert.equal(r.current(), null);
    assert.equal(r.trace.filter((x) => x === 'match').length, 1);
    assert.equal(r.trace.filter((x) => x === 'release').length, 1);
    assert.equal(r.trace.filter((x) => x === 'stopCamera').length, 1);
    if (stage === 'slow' || stage === 'deadline') noMic(r);
    else assert.equal(r.state().phase, stage === 'hide' ? 'hidden' : 'ready');
  }
});

test('R2.2 预热、帧间等待及单拍倒计时中断，取消不会触发下一帧或自动复拍', async (t) => {
  for (const [issue, delay, expected] of [
    ['empty', 399, 0],
    ['empty', 1010, 1],
    ['still', 1399, 0],
  ]) {
    for (const action of ['hide', 'back', 'offline']) {
      const r = aiming(t, issue);
      await r.jump('aim');
      await r.clock.advance(delay);
      if (action === 'hide') r.app.hide();
      else if (action === 'back') r.app.press('Backspace');
      else r.app.offline();
      await r.clock.advance(8000);
      assert.equal(r.trace.filter((x) => x === 'match').length, expected);
      assert.equal(r.trace.filter((x) => x === 'withdraw').length, 1);
      assert.equal(r.trace.filter((x) => x === 'stopCamera').length, issue === 'still' ? 0 : 1);
      assert.equal(r.calls.length, 0);
      assert.equal(
        r.state().phase,
        action === 'hide' ? 'hidden' : action === 'back' ? 'ready' : 'options',
      );
    }
  }
});

const config = {
  synthetic: false,
  role: 'sender',
  url: 'https://lens.invalid',
  authorization: 'Bearer fixture',
};
function localFix(
  r,
  {
    accuracy = 100,
    age = 0,
    latitude = 0,
    longitude = 0,
    address = { city: '示例市', district: '测试区' },
  } = {},
) {
  let lookups = 0;
  r.api.locate = (signal) =>
    locatePosition(signal, {
      now: r.clock.now,
      schedule: r.clock.setTimeout,
      cancel: r.clock.clearTimeout,
      geo: {
        getCurrentPosition(ok) {
          ok({
            coords: { latitude, longitude, accuracy, altitude: 12 },
            timestamp: r.clock.now() - age,
          });
        },
      },
      Coder: class {
        getFromLocation() {
          lookups++;
          return address;
        }
      },
    });
  return () => lookups;
}
function observeSearch(r, empty = 0) {
  const posts = [],
    positions = [];
  const original = r.api.match;
  r.api.position = async (body) => {
    positions.push(body);
    return { ok: true };
  };
  r.api.match = createLensApi(config, async (url, opts) => {
    posts.push({ url, method: opts.method, headers: opts.headers });
    return {
      ok: true,
      json: async () =>
        posts.length <= empty ? { state: 'empty' } : original(opts.body, opts.signal, true),
    };
  }).match;
  return { posts, positions };
}

test('R2.2 30 米以内照旧发布，超过 30 至 1000 米仅带区名，超限和无效位置都能个人取景', async (t) => {
  for (const input of [
    { accuracy: 30 },
    { accuracy: 30.001 },
    { accuracy: 1000 },
    { accuracy: 1000.01 },
    { accuracy: 0 },
    { accuracy: Infinity },
    { age: 30001 },
    { age: -1 },
    { latitude: 91 },
    { longitude: -181 },
  ]) {
    const r = aiming(t);
    const lookups = localFix(r, input);
    const { posts, positions } = observeSearch(r);
    await r.jump('result');
    assert.equal(r.state().phase, 'found', JSON.stringify(input));
    const fine = input.accuracy === 30;
    const coarse = input.accuracy === 30.001 || input.accuracy === 1000;
    assert.equal(lookups(), fine || coarse ? 1 : 0);
    assert.equal(r.trace.includes('nearby'), fine);
    assert.equal(positions.length, fine ? 2 : 1);
    if (fine) {
      assert.equal(positions[0].place, '示例市测试区');
      assert.equal(positions[0].position.accuracy, 30);
    }
    assert.deepEqual(positions.at(-1), { position: null });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].url, config.url + '/api/match');
    assert.equal(posts[0].method, 'POST');
    assert.equal(
      posts[0].headers['X-Jingyu-Place'],
      coarse ? encodeURIComponent('示例市测试区') : undefined,
    );
    assert.equal(posts[0].headers['X-Jingyu-Follow'], '1');
    assert.equal(posts[0].headers['Content-Type'], 'application/octet-stream');
    assert.ok(!JSON.stringify(r.states).includes('示例市'));
    assert.ok(!JSON.stringify(r.states).includes('latitude'));
    assert.equal(r.calls.length, 0);
  }
});

test('R2.2 逐帧核对原始 30 秒有效期，后续轮次和后台重入不能复用区名', async (t) => {
  const r = aiming(t);
  const lookups = localFix(r, { age: 29600 });
  const { posts, positions } = observeSearch(r, 1);
  await r.jump('aim');
  await r.clock.advance(400);
  assert.equal(posts[0].headers['X-Jingyu-Place'], encodeURIComponent('示例市测试区'));
  await r.clock.advance(1000);
  assert.equal(posts[1].headers['X-Jingyu-Place'], undefined);
  assert.equal(lookups(), 1);
  assert.equal(r.state().phase, 'found');
  r.app.hide();
  r.api.locate = async () => {
    throw Error('geo_denied');
  };
  await r.jump('result');
  assert.equal(posts[2].headers['X-Jingyu-Place'], undefined);
  assert.deepEqual(positions, [{ position: null }, { position: null }]);
  assert.equal(r.state().phase, 'found');
});

test('R2.2 地名仅允许市区字段，门牌、街道、附加文本、数字、控制符和超长字符串均不发出', async (t) => {
  const accepted = [
    '上海市浦东新区',
    'Aix-en-Provence',
    'São Paulo',
    'Cote\u0301 · 测试区',
    '𠮷'.repeat(46),
  ];
  const blocked = [
    '',
    null,
    0,
    {},
    ' ',
    '· -',
    ' 数字区',
    '甲区 ',
    '测试区88号',
    '十字街道',
    '小河路',
    'Test Street',
    '30.1,31.2',
    '0° 15′',
    '芝区（大楼）',
    '甲区/乙区',
    '甲区\u202E',
    '甲区\t',
    'a\r\nb',
    '市\u200b区',
    '市\u00a0区',
    '市#区',
    '区:额外说明',
    '区;更多',
    '🌊',
    '9',
    '０区',
    '四'.repeat(47),
  ];
  for (const name of accepted) {
    assert.ok(validAreaName(name));
    assert.ok(encodeURIComponent(name).length <= 552);
  }
  for (const name of blocked) assert.equal(validAreaName(name), false);
  for (const [address, expected] of [
    [
      {
        city: '示例市',
        district: '示例市',
        street: '不可用路',
        houseNumber: '12',
        address: '附加地址',
      },
      '示例市',
    ],
    [{ city: ' 测试市 ', district: '不公开街道', address: '实际地址' }, '测试市'],
    [{ city: '甲区12号', district: '示例区', street: '隐私路' }, '示例区'],
    [{ city: '𠮷'.repeat(46) }, '𠮷'.repeat(46)],
    [{ city: '甲\r\n乙', district: '三号街', street: '城市区' }, undefined],
    [{ city: '区'.repeat(47), district: '新区·12' }, undefined],
    [{ address: '测试市测试区', street: '大街', neighborhood: '小区' }, undefined],
    [null, undefined],
  ]) {
    const r = aiming(t);
    localFix(r, { address });
    const { posts, positions } = observeSearch(r);
    await r.jump('result');
    assert.equal(r.state().phase, 'found');
    assert.equal(
      posts[0].headers['X-Jingyu-Place'],
      expected ? encodeURIComponent(expected) : undefined,
    );
    assert.deepEqual(positions, [{ position: null }]);
  }
});

test('R2.2 区名只可经真实发起端 match 请求头发送，单拍可带，跟随刷新、问询和模拟路径不带', async () => {
  const logs = [];
  const transport = async (url, opts) => {
    logs.push({ url, headers: opts.headers, body: opts.body });
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const area = '示例市测试区';
  const bytes = new ArrayBuffer(8);
  const api = createLensApi(config, transport);
  await api.match(bytes, undefined, false, area);
  assert.deepEqual(logs[0].headers, {
    Authorization: config.authorization,
    'Content-Type': 'application/octet-stream',
    'X-Jingyu-Place': encodeURIComponent(area),
  });
  assert.equal(logs[0].body, bytes);
  await api.match(bytes, undefined, true, '非法\n区');
  await api.track(bytes, 'round', 1);
  await api.stopFollow('round', false);
  await api.moment();
  await api.command('round', 'discard');
  await api.nearby();
  await api.position({ position: null });
  for (const override of [{ role: 'peer' }, { synthetic: true }, { synthetic: undefined }]) {
    await createLensApi({ ...config, ...override }, transport).match(bytes, undefined, true, area);
  }
  assert.ok(logs.slice(1).every((v) => !Object.hasOwn(v.headers, 'X-Jingyu-Place')));
  assert.ok(
    logs.every(
      (v) => !v.url.includes('?') && !v.url.includes(area) && !String(v.body).includes(area),
    ),
  );
});

test('R2.2 反查超时或撤销，迟到地址不会写入历史；附近刷新降至粗精度立即撤回', async (t) => {
  const r = aiming(t);
  const lookup = Promise.withResolvers();
  localFix(r, { address: lookup.promise });
  const { posts, positions } = observeSearch(r);
  await r.jump('aim');
  assert.equal(r.state().phase, 'locating');
  await r.clock.advance(850);
  assert.equal(r.state().phase, 'search');
  lookup.resolve({ city: '迟到市' });
  await r.clock.advance(400);
  assert.equal(r.state().phase, 'found');
  assert.equal(posts[0].headers['X-Jingyu-Place'], undefined);
  assert.deepEqual(positions, [{ position: null }]);
  const n = rehearsal(createLens, { mode: 'nearby', replay: true });
  await n.jump('ask');
  assert.equal(n.app.view().route, 'nearby');
  const bodies = [];
  localFix(n, { accuracy: 90 });
  n.api.position = async (body) => {
    bodies.push(body);
    return { ok: true };
  };
  await n.clock.advance(12000);
  assert.equal(n.app.view().phase, 'options');
  assert.equal(n.calls[0].stopped, true);
  assert.deepEqual(bodies, [{ position: null }]);
  assert.equal(n.trace.filter((x) => x === 'nearby').length, 1);
  n.app.hide();
  assert.equal(n.clock.pending(), 0);
});

test('R2.2 单拍上传挂起时退到后台或超时立即抹去原帧，不依赖迟到的网络响应', async (t) => {
  for (const reason of ['hide', 'deadline']) {
    const r = aiming(t, 'still');
    const frame = new Uint8Array(64).fill(17);
    const late = Promise.withResolvers();
    let active;
    r.api.capture = async () => frame.buffer;
    r.api.match = async (_, signal) => {
      active = signal;
      return late.promise;
    };
    await r.jump('aim');
    await r.clock.advance(1400);
    assert.ok(frame.every((v) => v === 17));
    if (reason === 'hide') r.app.hide();
    else await r.clock.advance(6200);
    assert.equal(active.aborted, true);
    assert.ok(frame.every((v) => v === 0));
    if (reason === 'deadline') {
      noMic(r);
      assert.match(r.state().title, /超时/);
    }
    late.resolve({ state: 'empty' });
    await r.clock.advance(0);
    assert.equal(r.clock.pending(), 0);
  }
});

test('R2.2 连续取景故障不擅自拍照，重新轻点才会启动单拍倒计时', async (t) => {
  const r = aiming(t);
  const calls = [];
  r.api.openFollow = () => ({
    async next() {
      calls.push('frame');
      throw Error('followUnavailable');
    },
    stop() {
      calls.push('stop');
    },
  });
  r.api.capture = async () => {
    calls.push('still');
    return new ArrayBuffer(8);
  };
  await r.jump('aim');
  await r.clock.advance(8000);
  noMic(r);
  assert.match(r.state().tip, /再次寻找将改用单拍/);
  assert.deepEqual(calls, ['frame', 'stop']);
  await r.press('Enter');
  assert.equal(r.state().phase, 'search');
  assert.equal(r.state().following, false);
  await r.clock.advance(1399);
  assert.deepEqual(calls, ['frame', 'stop']);
  await r.clock.advance(1);
  assert.deepEqual(calls, ['frame', 'stop', 'still']);
  assert.equal(r.state().phase, 'found');
  assert.equal(r.state().following, false);
  await r.clock.advance(8000);
  assert.equal(calls.length, 3);
  assert.equal(r.calls.length, 0);
});

test('R2.2 附近缺偏好返回、个人预检未就绪和本轮样本不足都不越权补取图像', async (t) => {
  const r = aiming(t);
  const nearby = r.api.nearby;
  r.api.nearby = async () => {
    throw Error('onboarding_required');
  };
  await r.jump('aim');
  assert.equal(r.state().phase, 'preference');
  assert.equal(r.state().first, true);
  assert.equal(r.trace.includes('camera'), false);
  assert.ok(r.trace.includes('withdraw'));
  await r.select(0);
  assert.equal(r.state().phase, 'welcome');
  await r.clock.advance(2000);
  assert.equal(r.state().phase, 'ready');
  r.api.nearby = nearby;
  const ready = r.api.ready;
  r.api.ready = async () => {
    throw Error('profile_not_ready');
  };
  await r.jump('result');
  noMic(r);
  assert.ok(!r.trace.includes('camera'));
  r.api.ready = ready;
  let count = 0;
  r.api.match = async () => {
    count++;
    return { state: 'empty', reason: 'profile_not_ready' };
  };
  await r.jump('result');
  await r.clock.advance(8000);
  noMic(r);
  assert.equal(count, 1);
  assert.equal(r.trace.filter((x) => x === 'stopCamera').length, 1);
  assert.match(r.state().tip, /7 天/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { locatePosition } from '../agent/pages/meet/location.js';
import { checkedPosition, createVisibility } from '../agent/pages/meet/visibility.js';
import { virtualClock } from '../lens-preview/rehearsal.mjs';

function fix(clock, patch = {}) {
  return { latitude: 0, longitude: 0, accuracy: 8, timestamp: clock.now(), ...patch };
}
function device(clock, getCurrentPosition, Coder = null) {
  return {
    geo: { getCurrentPosition },
    Coder,
    now: clock.now,
    schedule: clock.setTimeout,
    cancel: clock.clearTimeout,
  };
}
function located(clock, patch) {
  const { timestamp, ...coords } = fix(clock, patch);
  return { timestamp, coords: { ...coords, altitude: 80, heading: 120 }, extra: 'skip' };
}

test('2-02 位置只取当次经纬度、精度、毫秒时间和中文城市区名', async () => {
  const clock = virtualClock();
  let options, query, coordinates;
  class District {
    constructor(input) {
      query = input;
    }
    async getFromLocation(...args) {
      coordinates = args;
      return {
        city: ' 测试市 ',
        district: '测试区',
        address: '某路3号',
        street: '某路',
        houseNumber: '3号',
        postalCode: '000000',
      };
    }
  }
  const reply = await locatePosition(
    undefined,
    device(
      clock,
      (ok, _, opts) => {
        options = opts;
        ok(located(clock));
        ok(located(clock, { latitude: 22 }));
      },
      District,
    ),
  );
  assert.deepEqual(reply, { position: fix(clock), place: '测试市测试区' });
  assert.deepEqual(query, { level: 'district', acceptLanguages: ['zh-CN', 'zh'], timeout: 750 });
  assert.deepEqual(coordinates, [0, 0]);
  assert.deepEqual(options, { enableHighAccuracy: true, maximumAge: 5000, timeout: 4000 });
  assert.equal(clock.pending(), 0);
});

test('2-02 地名不可用、拒绝、超时和不安全地址都不影响有效定位', async () => {
  const clock = virtualClock();
  const get = (ok) => ok(located(clock));
  for (const Coder of [
    null,
    class {
      constructor() {
        throw Error('unsupported');
      }
    },
    class {
      async getFromLocation() {
        throw Error('offline');
      }
    },
    class {
      getFromLocation() {
        return { city: '经纬 0,0', district: '街\n道', street: '可识别地址' };
      }
    },
    class {
      getFromLocation() {
        return { district: '空'.repeat(25), city: '   ' };
      }
    },
  ])
    assert.deepEqual(await locatePosition(undefined, device(clock, get, Coder)), {
      position: fix(clock),
    });
  const deferred = Promise.withResolvers();
  const at = fix(clock);
  const read = locatePosition(
    undefined,
    device(
      clock,
      get,
      class {
        getFromLocation() {
          return deferred.promise;
        }
      },
    ),
  );
  await clock.advance(850);
  assert.deepEqual(await read, { position: at });
  deferred.resolve({ city: '迟到市' });
  await clock.advance(0);
  assert.equal(clock.pending(), 0);
});

test('2-02 拒绝、缺少定位、过期、未来、精度不足和越界坐标均不构造替代值', async () => {
  const clock = virtualClock();
  const now = clock.now();
  for (const patch of [
    { latitude: -91 },
    { longitude: 181 },
    { latitude: '0' },
    { longitude: NaN },
    { timestamp: 0 },
    { timestamp: now + 1 },
    { timestamp: now - 30001 },
    { timestamp: now - 0.5 },
    { accuracy: 0 },
    { accuracy: 30.01 },
    { accuracy: Infinity },
    { accuracy: null },
  ]) {
    assert.throws(() => checkedPosition(fix(clock, patch), now), /geo_/);
    await assert.rejects(
      locatePosition(
        undefined,
        device(clock, (ok) => ok(located(clock, patch))),
      ),
      /geo_/,
    );
  }
  const boundary = fix(clock, {
    latitude: -90,
    longitude: 180,
    timestamp: now - 30000,
    accuracy: 30,
  });
  assert.deepEqual(checkedPosition(boundary, now), boundary);
  for (const [get, code] of [
    [undefined, 'geo_unavailable'],
    [(_, bad) => bad({ code: 1 }), 'geo_denied'],
    [
      () => {
        throw { name: 'NotAllowedError' };
      },
      'geo_denied',
    ],
    [(_, bad) => bad({ code: 3 }), 'geo_timeout'],
    [(_, bad) => bad({ code: 2 }), 'geo_unavailable'],
  ])
    await assert.rejects(locatePosition(undefined, device(clock, get)), { message: code });
  const late = Promise.withResolvers();
  const pending = assert.rejects(
    locatePosition(
      undefined,
      device(clock, (ok) => {
        late.promise.then(ok);
      }),
    ),
    /geo_timeout/,
  );
  await clock.advance(4200);
  await pending;
  late.resolve(located(clock));
  await clock.advance(0);
  assert.equal(clock.pending(), 0);
});

test('2-02 退到后台时取消系统定位和反查，迟到回调没有发布权限', async () => {
  for (const stage of ['before', 'os', 'district']) {
    const clock = virtualClock();
    const control = new AbortController();
    let called = 0,
      visited = 0;
    const deferred = Promise.withResolvers();
    const platform = device(
      clock,
      (ok) => {
        called++;
        if (stage === 'district') ok(located(clock));
        else deferred.promise.then(ok);
      },
      class {
        getFromLocation() {
          visited++;
          return deferred.promise;
        }
      },
    );
    if (stage === 'before') control.abort();
    const result = assert.rejects(locatePosition(control.signal, platform), /cancelled/);
    control.abort();
    await result;
    deferred.resolve(stage === 'os' ? located(clock) : { city: '迟到市' });
    await clock.advance(5000);
    assert.equal(called, Number(stage !== 'before'));
    assert.equal(visited, Number(stage === 'district'));
    assert.equal(clock.pending(), 0);
  }
});

test('2-02 同一轮只刷新定位，旧定位的本地截止能打断挂起的刷新', async () => {
  for (const stage of ['locate', 'upload', 'reply']) {
    const clock = virtualClock();
    const deferred = Promise.withResolvers(),
      events = [];
    let query = 0,
      signal;
    const api = {
      async locate(active) {
        signal = active;
        if (++query > 1 && stage === 'locate') return deferred.promise;
        return { position: fix(clock), place: '测试区' };
      },
      async position(body, active) {
        if (body.position === null) {
          assert.equal(active, undefined);
          events.push('withdraw');
          return { ok: true };
        }
        assert.equal(body.place, '测试区');
        events.push('upload');
        if (query > 1) return stage === 'reply' ? { ok: false } : deferred.promise;
        return { ok: true };
      },
    };
    const visibility = createVisibility({ api, clock, onExpire: (e) => events.push(e.message) });
    await visibility.publish();
    visibility.maintain({ expiresAt: clock.now() + 90000 });
    assert.ok(visibility.valid());
    await clock.advance(11999);
    assert.equal(query, 1);
    await clock.advance(1);
    assert.equal(query, 2);
    if (stage !== 'reply') {
      await clock.advance(18000);
      assert.ok(visibility.valid());
      await clock.advance(1);
    }
    assert.equal(visibility.valid(), false);
    assert.equal(signal.aborted, true);
    assert.deepEqual(events.slice(-2), ['withdraw', stage === 'reply' ? 'service' : 'geo_stale']);
    visibility.close();
    deferred.resolve(stage === 'locate' ? { position: fix(clock) } : { ok: true });
    await clock.advance(90000);
    assert.equal(events.filter((x) => x === 'withdraw').length, 1);
    assert.equal(events.filter((x) => x === 'upload').length, stage === 'locate' ? 1 : 2);
    assert.equal(clock.pending(), 0);
  }
});

test('2-02 位置上传期间过期，不能带着已失效的位置继续配对', async () => {
  const clock = virtualClock();
  const api = {
    async locate() {
      return { position: fix(clock, { timestamp: clock.now() - 28500 }) };
    },
    async position(body) {
      if (body.position) await clock.advance(1700);
      return { ok: true };
    },
  };
  const visibility = createVisibility({ api, clock, onExpire: assert.fail });
  await assert.rejects(visibility.publish(), /geo_stale/);
  assert.equal(visibility.valid(), false);
  visibility.close();
  assert.equal(clock.pending(), 0);
});

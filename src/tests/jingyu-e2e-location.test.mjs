import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as settle } from 'node:timers/promises';
import { locationSession } from '../mac/web/location.mjs';

function kit({ api } = {}) {
  let at = 1700000000000,
    foreground = true,
    index = 0;
  const jobs = new Map(),
    states = [],
    fixes = [],
    calls = [];
  const permission = new EventTarget();
  permission.state = 'granted';
  const timers = {
    setTimeout(fn, delay) {
      jobs.set(++index, { fn, when: at + delay });
      return index;
    },
    clearTimeout(id) {
      jobs.delete(id);
    },
  };
  const session = locationSession({
    geo: {
      getCurrentPosition(ok, fail, options) {
        calls.push({ ok, fail, options });
      },
    },
    permissions: { query: async () => permission },
    visible: () => foreground,
    now: () => at,
    timers,
    change: (state) => states.push(state),
    async api(path, data, options) {
      assert.equal(path, '/api/nearby/position');
      assert.deepEqual(Object.keys(data), ['position']);
      if (data.position) {
        assert.deepEqual(Object.keys(data.position).sort(), [
          'accuracy',
          'latitude',
          'longitude',
          'timestamp',
        ]);
        fixes.push(data.position.timestamp);
      } else {
        assert.ok(options.keepalive);
        fixes.push(null);
      }
      return api ? api(data, options) : { ok: true };
    },
  });
  return {
    ...session,
    calls,
    states,
    fixes,
    jobs,
    permission,
    hide() {
      foreground = false;
    },
    async advance(delta) {
      const to = at + delta;
      for (;;) {
        const next = [...jobs.entries()].sort(([, a], [, b]) => a.when - b.when)[0];
        if (!next || next[1].when > to) break;
        at = next[1].when;
        jobs.delete(next[0]);
        next[1].fn();
        await settle();
      }
      at = to;
    },
    fix({ age = 0, accuracy = 6, ...coords } = {}) {
      return {
        coords: { latitude: 0, longitude: 0, accuracy, altitude: 999, ...coords },
        timestamp: at - age,
      };
    },
  };
}

test('v0.2.4 4-02 前台点击才定位，12 秒刷新不重叠，撤回中迟到授权无效', async () => {
  const k = kit();
  assert.equal(k.calls.length, 0);
  k.start();
  k.start();
  assert.equal(k.calls.length, 1);
  assert.deepEqual(k.calls[0].options, { maximumAge: 0, timeout: 8000, enableHighAccuracy: true });
  await k.calls[0].ok(k.fix());
  assert.equal(k.states.at(-1), 'sharing');
  await k.advance(11999);
  assert.equal(k.calls.length, 1);
  await k.advance(1);
  assert.equal(k.calls.length, 2);
  await k.calls[1].ok(k.fix());
  await k.advance(12000);
  assert.equal(k.calls.length, 3);
  await k.stop();
  await k.calls[2].ok(k.fix());
  await k.advance(90000);
  assert.deepEqual(k.fixes, [1700000000000, 1700000012000, null]);
  assert.equal(k.states.at(-1), 'withdrawn');
  assert.equal(k.jobs.size, 0);
  k.start();
  await k.close();
  await k.calls[3].ok(k.fix());
  assert.equal(k.fixes.length, 3);
  assert.equal(k.jobs.size, 0);
});

test('v0.2.4 4-02 过期、误差、拒绝、超时及不合法时间均不补模拟位置，支持本人重试', async () => {
  for (const [input, code] of [
    [{ age: 30001 }, 'stale'],
    [{ age: -1 }, 'unavailable'],
    [{ accuracy: 31 }, 'imprecise'],
    [{ accuracy: 0 }, 'unavailable'],
    [{ latitude: 91 }, 'unavailable'],
    [{ longitude: NaN }, 'unavailable'],
    [1, 'denied'],
    [2, 'unavailable'],
    [3, 'timeout'],
    [null, 'timeout'],
  ]) {
    const k = kit();
    k.start();
    if (input === null) await k.advance(8100);
    else if (typeof input === 'number') k.calls[0].fail({ code: input });
    else await k.calls[0].ok(k.fix(input));
    await k.calls[0].ok(k.fix());
    assert.deepEqual(k.fixes, []);
    assert.equal(k.states.at(-1), code);
    assert.equal(k.jobs.size, 0);
    k.start();
    await k.calls[1].ok(k.fix({ age: 30000, accuracy: 30 }));
    assert.equal(k.states.at(-1), 'sharing');
    await k.advance(1);
    assert.equal(k.states.at(-1), 'stale');
    assert.equal(k.fixes.at(-1), null);
    assert.equal(k.jobs.size, 0);
  }
});

test('v0.2.4 4-02 页面隐藏、权限撤销、过期、迟到和刷新失败会清除有效定位', async () => {
  for (const reason of ['hidden', 'denied', 'revoked', 'timeout', 'imprecise', 'stale', 'close']) {
    const k = kit();
    k.start();
    await k.calls[0].ok(k.fix({ age: reason === 'stale' ? 20000 : 0 }));
    await settle();
    if (reason === 'hidden') k.hide();
    if (reason === 'denied' || reason === 'revoked') {
      k.permission.state = reason === 'denied' ? 'denied' : 'prompt';
      k.permission.dispatchEvent(new Event('change'));
    }
    if (reason === 'close') await k.close();
    await k.advance(12000);
    if (reason === 'imprecise') await k.calls[1].ok(k.fix({ accuracy: 50 }));
    await k.advance(90000);
    if (reason !== 'close') assert.equal(k.states.at(-1), reason);
    assert.equal(k.fixes.length, 2);
    assert.equal(k.fixes[1], null);
    assert.equal(k.jobs.size, 0);
  }
});

test('v0.2.4 4-02 撤回和上传并发，失败不报成功，必须先重试撤回才能重新定位', async () => {
  const slow = Promise.withResolvers();
  let tries = 0;
  const k = kit({
    api(data) {
      if (data.position) return slow.promise;
      if (!tries++) throw Error('offline');
      return { ok: true };
    },
  });
  k.start();
  const pending = k.calls[0].ok(k.fix());
  await k.stop();
  assert.equal(k.states.at(-1), 'uncertain');
  k.start();
  assert.equal(k.calls.length, 1);
  slow.resolve({ ok: true });
  await pending;
  assert.equal(k.states.at(-1), 'uncertain');
  await k.stop();
  assert.equal(k.states.at(-1), 'withdrawn');
  k.start();
  await k.calls[1].ok(k.fix());
  assert.equal(k.states.at(-1), 'sharing');
  await k.close();
  assert.deepEqual(k.fixes, [1700000000000, null, null, 1700000000000, null]);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createLensApi } from '../agent/pages/meet/api.js';

const adapter = (await readFile(new URL('../agent/pages/meet/capture.js', import.meta.url), 'utf8'))
  .replace(/import wx from 'wx';/, '')
  .replace(/\bexport /g, '');
const flush = async () => {
  for (let n = 0; n < 9; n++) await Promise.resolve();
};
function rig({ missing, delay, denied, audio, unsupported, globals = false } = {}) {
  const log = {
    requests: [],
    stills: [],
    captures: 0,
    grabs: 0,
    closes: [],
    encodes: [],
    videoStops: 0,
    audioStops: 0,
  };
  const control = new AbortController();
  const gate = Promise.withResolvers();
  const frame = Uint8Array.from([6, 7]).buffer;
  const video = Object.assign(new EventTarget(), {
    readyState: 'live',
    stop() {
      this.readyState = 'ended';
      log.videoStops++;
    },
  });
  const mic = { stop: () => log.audioStops++ };
  const stream = {
    getTracks: () => (audio ? [video, mic] : [video]),
    getVideoTracks: () => [video],
    getAudioTracks: () => (audio ? [mic] : []),
  };
  const ports = {
    navigator: {
      mediaDevices: {
        getUserMedia(opts) {
          log.requests.push(opts);
          if (denied) return Promise.reject({ name: 'NotAllowedError' });
          if (unsupported === 'constraint') return Promise.reject({ name: 'OverconstrainedError' });
          if (delay === 'permission') return gate.promise.then(() => stream);
          return Promise.resolve(stream);
        },
      },
    },
    ImageCapture: class {
      constructor(track) {
        assert.equal(track, video);
        log.captures++;
        if (unsupported === 'constructor') throw { name: 'NotSupportedError' };
      }
      async grabFrame() {
        const n = ++log.grabs;
        if (delay === 'grab') await gate.promise;
        if (unsupported === 'grab') throw { name: 'NotSupportedError' };
        return { n, close: () => log.closes.push(n) };
      }
    },
    async createImageBlob(bitmap, opts) {
      assert.ok(!log.closes.includes(bitmap.n));
      log.encodes.push({ n: bitmap.n, ...opts });
      if (delay === 'encode') await gate.promise;
      if (unsupported === 'encode') throw { name: 'NotSupportedError' };
      return {
        size: unsupported === 'empty' ? 0 : unsupported === 'large' ? 9 * 1024 * 1024 : 2,
        async arrayBuffer() {
          if (delay === 'bytes') await gate.promise;
          return frame;
        },
      };
    },
  };
  if (missing === 'media') delete ports.navigator.mediaDevices;
  if (missing === 'capture') delete ports.ImageCapture;
  if (missing === 'grab') delete ports.ImageCapture.prototype.grabFrame;
  if (missing === 'encode') delete ports.createImageBlob;
  const host = {
    ...(globals ? { globalThis: ports } : ports),
    wx: {
      media: {
        createCameraContext: () => ({
          async takePhoto(settings) {
            log.stills.push(settings);
            return { data: new Uint8Array([9, 6, 7, 5]).subarray(1, 3) };
          },
        }),
      },
    },
    Uint8Array,
    ArrayBuffer,
  };
  vm.runInNewContext(adapter, host);
  return { host, log, control, gate, video, frame, open: () => host.openFollow(control.signal) };
}

test('2-12 缺任何动态能力不请求媒体，单拍只读有效字节且由单独操作调用', async () => {
  for (const missing of ['media', 'capture', 'grab', 'encode']) {
    const { host, control, open, log } = rig({ missing });
    assert.equal(open(), null);
    assert.equal(log.requests.length, 0);
    assert.equal(log.stills.length, 0);
    const result = await host.captureStill(control.signal);
    assert.deepEqual([...new Uint8Array(result)], [6, 7]);
    assert.equal(log.stills.length, 1);
    assert.equal(log.stills[0].mode, 'default');
    control.abort();
    await assert.rejects(host.captureStill(control.signal), /cancelled/);
    assert.equal(log.stills.length, 1);
  }
});
test('2-12 原始轻点同步请求同一条视频，不采音；连续编码逐帧关闭，停止可重入', async () => {
  for (const globals of [true, false]) {
    const { open, log, control } = rig({ globals });
    const opening = open();
    assert.equal(log.requests.length, 1);
    assert.equal(log.requests[0].audio, false);
    assert.deepEqual({ ...log.requests[0].video }, { width: 960, height: 540, frameRate: 5 });
    const source = await opening;
    for (let i = 0; i < 12; i++) assert.equal((await source.next(control.signal)).byteLength, 2);
    assert.equal(log.captures, 1);
    assert.equal(log.stills.length, 0);
    assert.equal(log.encodes.length, 12);
    assert.ok(log.encodes.every((e) => e.type === 'image/jpeg' && e.quality === 0.76));
    assert.deepEqual(
      log.closes,
      Array.from({ length: 12 }, (_, i) => i + 1),
    );
    source.stop();
    source.stop();
    control.abort();
    assert.equal(log.videoStops, 1);
    await assert.rejects(source.next(), /cancelled/);
  }
});
test('2-12 迟到权限、抓帧、编码及取字节均释放，不积压并发帧，不误开单拍', async () => {
  for (const delay of ['permission', 'grab', 'encode', 'bytes']) {
    const { open, log, control, gate, frame } = rig({ delay });
    const opening = open(),
      child = new AbortController();
    let task;
    if (delay === 'permission') {
      task = opening;
      control.abort();
      assert.equal(log.videoStops, 0);
    } else {
      const source = await opening;
      task = source.next(child.signal);
      await flush();
      await assert.rejects(source.next(), /busy/);
      assert.equal(log.grabs, 1);
      child.abort();
      assert.equal(log.videoStops, 1);
      if (delay === 'encode' || delay === 'bytes') assert.deepEqual(log.closes, [1]);
    }
    gate.resolve();
    await assert.rejects(task, /cancelled/);
    assert.equal(log.videoStops, 1);
    assert.deepEqual(log.closes, delay === 'permission' ? [] : [1]);
    assert.equal(log.stills.length, 0);
    if (delay === 'bytes') assert.deepEqual([...new Uint8Array(frame)], [0, 0]);
  }
});
test('2-12 拒权、轨道中断、错误音轨和各类编码失败无重试，无位图或轨道泄漏', async () => {
  const denied = rig({ denied: true });
  await assert.rejects(denied.open(), /permission/);
  assert.equal(denied.log.requests.length, 1);
  assert.equal(denied.log.stills.length, 0);
  const odd = rig({ audio: true });
  await assert.rejects(odd.open(), /camera/);
  assert.equal(odd.log.videoStops, 1);
  assert.equal(odd.log.audioStops, 1);
  const ended = rig(),
    source = await ended.open();
  ended.video.dispatchEvent(new Event('ended'));
  await assert.rejects(source.next(), /cancelled/);
  assert.equal(ended.log.videoStops, 1);
  assert.equal(await rig({ unsupported: 'constraint' }).open(), null);
  for (const unsupported of ['constructor', 'grab', 'encode', 'empty', 'large']) {
    const { open, log } = rig({ unsupported });
    if (unsupported === 'constructor') await assert.rejects(open(), /followUnavailable/);
    else {
      const live = await open();
      await assert.rejects(
        live.next(),
        unsupported === 'empty' ? /image/ : unsupported === 'large' ? /large/ : /followUnavailable/,
      );
    }
    assert.equal(log.videoStops, 1);
    assert.equal(log.stills.length, 0);
    assert.deepEqual(log.closes, ['grab', 'constructor'].includes(unsupported) ? [] : [1]);
  }
});
test('2-12 使用替身逐项检查首拍、更新、停摄及保留许可请求，单拍不带跟随头', async () => {
  const requests = [];
  const api = createLensApi(
    { url: 'https://example.invalid/', authorization: 'offline' },
    async (path, options) => {
      requests.push({ path, ...options });
      return { ok: true, json: async () => ({ ok: true }) };
    },
  );
  const bytes = Uint8Array.of(6, 7).buffer;
  const controller = new AbortController(),
    signal = controller.signal;
  await api.match(bytes, signal);
  await api.match(bytes, signal, true);
  await api.track(bytes, 'synthetic', 1, signal);
  for (const keep of [true, false]) await api.stopFollow('synthetic', keep);
  assert.deepEqual(
    requests.map((r) => r.path.replace('https://example.invalid', '')),
    ['/api/match', '/api/match', '/api/track', '/api/track/end', '/api/track/end'],
  );
  for (const r of requests) {
    assert.equal(r.method, 'POST');
    assert.equal(r.redirect, 'error');
    assert.equal(r.cache, 'no-store');
    assert.equal(r.credentials, 'omit');
    assert.ok(!/score|threshold|impactStyle|chargeLevel|userId/.test(JSON.stringify(r)));
  }
  for (const r of requests.slice(0, 3)) {
    assert.equal(r.body, bytes);
    assert.equal(r.signal, signal);
    assert.equal(r.headers['Content-Type'], 'application/octet-stream');
  }
  assert.equal(requests[0].headers['X-Jingyu-Follow'], undefined);
  assert.equal(requests[1].headers['X-Jingyu-Follow'], '1');
  assert.equal(requests[2].headers['X-Jingyu-Match'], 'synthetic');
  assert.equal(requests[2].headers['X-Jingyu-Seq'], '1');
  assert.deepEqual(JSON.parse(requests[3].body), { matchId: 'synthetic', keep: true });
  assert.deepEqual(JSON.parse(requests[4].body), { matchId: 'synthetic', keep: false });
  controller.abort();
  await assert.rejects(api.track(bytes, 'synthetic', 2, signal), /cancelled/);
});

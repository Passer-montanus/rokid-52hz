import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { setImmediate as settle } from 'node:timers/promises';
import { startAiPeerPanel } from '../mac/ai-peer-panel.mjs';

const snapshot = (changes = {}) => ({
  enabled: true,
  phase: 'idle',
  messages: [],
  captions: [],
  incoming: false,
  outgoing: false,
  expiresAt: null,
  ...changes,
});

async function local(t, options = {}) {
  const changes = [];
  const fixture = { reads: 0, value: snapshot() };
  const panel = await startAiPeerPanel({
    read() {
      fixture.reads++;
      if (fixture.failed) throw Error('private_read_message');
      return fixture.value;
    },
    async setEnabled(enabled) {
      changes.push(enabled);
      if (fixture.toggle) await fixture.toggle(enabled);
      else fixture.value = snapshot({ enabled });
    },
    ...options,
  });
  t.after(() => panel.close());
  const { url } = panel;
  const page = await fetch(url);
  const html = await page.text();
  const view = html.match(/name="jingyu-panel"\s+content="([a-f0-9]+)"/)?.[1];
  assert.ok(view);
  const headers = { 'x-jingyu-panel': view, origin: url, 'content-type': 'application/json' };
  const read = (patch = {}) => fetch(url + '/api/state', { headers: { ...headers, ...patch } });
  const write = (body, patch = {}) =>
    fetch(url + '/api/enabled', {
      method: 'POST',
      headers: { ...headers, ...patch },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return Object.assign(fixture, panel, { headers, changes, page, html, read, write });
}

async function raw(url, options, parts = []) {
  const req = request(url, options);
  const result = once(req, 'response');
  for (const part of parts) req.write(part);
  req.end();
  const [res] = await result;
  res.resume();
  return res.statusCode;
}

test('R2.4 AI 小屿仅绑定随机环回，限定静态资源，拒绝跨源、错误 Host 和跨实例伪造', async (t) => {
  const a = await local(t),
    b = await local(t);
  const url = new URL(a.url);
  assert.equal(url.hostname, '127.0.0.1');
  assert.ok(Number(url.port) > 1023 && ![8792, 8793].includes(Number(url.port)));
  assert.notEqual(a.url, b.url);
  assert.ok(a.headers['x-jingyu-panel'] !== b.headers['x-jingyu-panel']);
  for (const port of [-1, 443, 8792, 8793, 65536, 45000.2, '45000', null])
    await assert.rejects(
      startAiPeerPanel({ read: snapshot, setEnabled: () => {}, port }),
      /invalid_panel_settings/,
    );
  await assert.rejects(startAiPeerPanel({ read: snapshot }), /invalid_panel_settings/);
  await assert.rejects(startAiPeerPanel({ setEnabled: () => {} }), /invalid_panel_settings/);
  await assert.rejects(startAiPeerPanel({ read: snapshot, setEnabled: () => {}, port: Number(url.port) }), {
    code: 'EADDRINUSE',
  });
  assert.ok(a.html.includes('鲸遇 · AI 小屿') && a.html.includes('公开样本 · 模拟附近'));
  assert.ok(!a.html.includes('private_read_message'));
  for (const file of ['/', '/ai-peer.css', '/ai-peer.mjs']) {
    const response = await fetch(a.url + file);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(response.headers.get('content-security-policy'), /connect-src 'self'/);
    assert.match(
      response.headers.get('permissions-policy'),
      /camera=\(\), microphone=\(\), geolocation=\(\)/,
    );
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
    await response.body.cancel();
  }
  assert.equal(a.reads, 0);
  for (const path of [
    '/ai-peer-panel.mjs',
    '/panel.html',
    '/.private',
    '/api/state?role=sender',
    '/api/whale',
    '/api/nearby/position',
    '/api/encounter/media',
    '/api/memories',
    '/voice/sessions',
    '/api/state/',
  ])
    assert.equal((await fetch(a.url + path, { headers: a.headers })).status, 404);
  for (const extra of [
    { origin: b.url },
    { origin: 'null' },
    { 'x-jingyu-panel': b.headers['x-jingyu-panel'] },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' },
    { 'x-forwarded-host': 'localhost' },
    { 'x-forwarded-for': '127.0.0.1' },
    { 'x-forwarded-proto': 'http' },
    { forwarded: 'for=127.0.0.1' },
    { authorization: 'unused' },
  ]) {
    assert.equal((await a.read(extra)).status, 403);
    assert.equal((await a.write({ enabled: true }, extra)).status, 403);
  }
  for (const host of ['localhost:' + url.port, '127.0.0.1:1234', '127.0.0.1', 'example.invalid']) {
    assert.equal(await raw(a.url + '/', { headers: { host } }), 403);
    assert.equal(await raw(a.url + '/api/state', { headers: { ...a.headers, host } }), 403);
  }
  assert.equal((await fetch(a.url + '/api/state')).status, 403);
  assert.equal(
    (
      await fetch(a.url + '/api/enabled', {
        method: 'POST',
        headers: { 'x-jingyu-panel': a.headers['x-jingyu-panel'] },
        body: '{}',
      })
    ).status,
    403,
  );
  assert.equal((await fetch(a.url + '/api/state', { method: 'POST', headers: a.headers })).status, 405);
  assert.equal((await fetch(a.url + '/api/enabled', { headers: a.headers })).status, 405);
  assert.equal((await fetch(a.url + '/api/enabled', { method: 'OPTIONS', headers: a.headers })).status, 405);
  assert.equal(a.reads, 0);
  assert.deepEqual(a.changes, []);
  assert.deepEqual(b.changes, []);
});

test('R2.4 重复 Host、不同正文类型或重复来源均不允许触发开关', async (t) => {
  const f = await local(t);
  const headers = ['Host', new URL(f.url).host, ...Object.entries(f.headers).flat()];
  for (const [name, value, expected] of [
    ['Host', 'example.invalid', 403],
    ['Origin', f.url, 403],
    ['Content-Type', 'text/plain', 415],
    ['X-Jingyu-Panel', f.headers['x-jingyu-panel'], 403],
  ]) {
    const status = await raw(f.url + '/api/enabled', { method: 'POST', headers: [...headers, name, value] }, [
      '{"enabled":false}',
    ]);
    assert.equal(status, expected, name);
  }
  assert.deepEqual(f.changes, []);
  assert.equal(f.reads, 0);
});

test('R2.4 AI 小屿严格限制开关正文，拒绝额外字段、重复键、超限和分块输入越界', async (t) => {
  const f = await local(t);
  for (const bad of [
    '',
    'true',
    'null',
    '{}',
    '[]',
    '{"enabled":false,"enabled":true}',
    '{"enabled":\u00a0true}',
    '\ufeff{"enabled":false}',
    '{"en\\u0061bled":true}',
    { enabled: 'false' },
    { enabled: 1 },
    { enabled: null },
    { enabled: true, role: 'sender' },
    { enabled: true, place: 'test' },
    { enabled: false, photo: 1 },
  ])
    assert.equal((await f.write(bad)).status, 400);
  for (const type of ['text/plain', 'image/jpeg', 'application/json;charset=gbk', 'multipart/form-data'])
    assert.equal((await f.write({ enabled: true }, { 'content-type': type })).status, 415);
  assert.equal((await f.write({ enabled: false }, { 'content-encoding': 'gzip' })).status, 415);
  assert.equal((await f.write(' '.repeat(65))).status, 413);
  assert.equal(
    await raw(f.url + '/api/enabled', { method: 'POST', headers: f.headers }, [
      ' '.repeat(44),
      ' '.repeat(40),
    ]),
    413,
  );
  assert.deepEqual(f.changes, []);
  assert.equal(f.reads, 0);
  const ok = await f.write(' { "enabled" : false }\n', { 'content-type': 'application/json; charset=UTF-8' });
  assert.equal(ok.status, 200);
  assert.deepEqual(f.changes, [false]);
  assert.deepEqual(await ok.json(), snapshot({ enabled: false }));
});

test('R2.4 AI 小屿只投影当前阶段的已同意内容，丢弃额外字段、过期内容和错误详情', async (t) => {
  const f = await local(t);
  const time = Date.now() + 90000;
  const text = [
    { role: 'sender', text: '一句合成文字' },
    { role: 'peer', text: '另一句合成文字' },
  ];
  const voice = [
    { role: 'sender', text: '练习字幕一' },
    { role: 'peer', text: '练习字幕二' },
  ];
  const fixture = {
    enabled: true,
    expiresAt: time,
    messages: text.map((row) => ({ ...row, internal: 'never_serialize' })),
    captions: voice.map((row) => ({ ...row, origin: 'never_serialize' })),
    incoming: true,
    outgoing: true,
    extra: 'never_serialize',
    location: 'never_serialize',
  };
  for (const phase of [
    'idle',
    'unread',
    'writing',
    'text',
    'invited',
    'joining',
    'voice',
    'ended',
    'error',
  ]) {
    f.value = { ...fixture, phase };
    const res = await f.read();
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const data = await res.json();
    assert.deepEqual(
      data,
      snapshot({
        phase,
        expiresAt: ['idle', 'ended', 'error'].includes(phase) ? null : time,
        messages: ['writing', 'text'].includes(phase) ? text : [],
        captions: phase === 'voice' ? voice : [],
        incoming: phase === 'voice',
        outgoing: phase === 'voice',
      }),
    );
  }
  for (const phase of ['text', 'voice', 'unread', 'joining']) {
    f.value = { ...fixture, phase, expiresAt: Date.now() - 1 };
    assert.deepEqual(await (await f.read()).json(), snapshot({ phase: 'ended' }));
    f.value = { ...fixture, phase, enabled: false };
    assert.deepEqual(await (await f.read()).json(), snapshot({ enabled: false }));
  }
  f.value = { ...fixture, phase: 'error', enabled: false };
  assert.deepEqual(await (await f.read()).json(), snapshot({ phase: 'error', enabled: false }));
  for (const invalid of [
    { phase: 'unknown' },
    { enabled: 1 },
    { expiresAt: '90' },
    { incoming: null },
    { captions: {} },
    { phase: 'text', messages: Array(1) },
    { phase: 'text', messages: [{ role: 'system', text: 'forbidden' }] },
    { phase: 'voice', captions: [{ role: 'peer', text: 22 }] },
  ]) {
    f.value = snapshot(invalid);
    const result = await f.read();
    assert.equal(result.status, 503);
    assert.deepEqual(await result.json(), { error: 'unavailable' });
  }
  f.failed = true;
  const failed = await f.read();
  assert.deepEqual(await failed.json(), { error: 'unavailable' });
  f.failed = false;
  f.value = snapshot();
  assert.equal((await f.read()).status, 200);
  assert.deepEqual(f.changes, []);
});

test('R2.4 AI 小屿只在显式切换后等待确认，失败可重试、乱序不覆盖、关闭不代按', async (t) => {
  const f = await local(t);
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  f.toggle = async (enabled) => {
    entered.resolve();
    await release.promise;
    f.value = snapshot({ enabled });
  };
  const first = f.write({ enabled: false });
  await entered.promise;
  assert.equal(f.reads, 0);
  assert.equal((await f.write({ enabled: true })).status, 409);
  assert.deepEqual(f.changes, [false]);
  release.resolve();
  assert.deepEqual(await (await first).json(), snapshot({ enabled: false }));
  assert.equal(f.reads, 1);
  f.toggle = async () => {
    throw Object.assign(Error('private_toggle_message'), { status: 422 });
  };
  const failed = await f.write({ enabled: true });
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: 'unavailable' });
  f.toggle = async () => {};
  assert.equal((await f.write({ enabled: true })).status, 409);
  f.toggle = undefined;
  const slow = request(f.url + '/api/enabled', {
    method: 'POST',
    headers: { ...f.headers, expect: '100-continue' },
  });
  const answer = once(slow, 'response');
  const admitted = once(slow, 'continue');
  slow.flushHeaders();
  await admitted;
  slow.write('{"enabled":');
  const confirmed = await f.write({ enabled: true });
  assert.equal(confirmed.status, 200);
  slow.end('false}');
  const [rejected] = await answer;
  rejected.resume();
  assert.equal(rejected.statusCode, 409);
  assert.deepEqual(f.changes, [false, true, true, true]);
  await Promise.all([f.close(), f.close()]);
  await assert.rejects(f.read());
  assert.deepEqual(f.changes, [false, true, true, true]);
});

test('R2.4 AI 小屿关闭时释放未完成的 HTTP 请求，迟到设置完成也不会再读取对话', async (t) => {
  const f = await local(t);
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  f.toggle = async () => {
    entered.resolve();
    await release.promise;
  };
  const response = f.write({ enabled: false }).catch(() => null);
  await entered.promise;
  await f.close();
  release.resolve();
  await settle();
  assert.equal(await response, null);
  assert.equal(f.reads, 0);
  assert.deepEqual(f.changes, [false]);
});

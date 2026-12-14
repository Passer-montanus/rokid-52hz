import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startJingyuAgora } from '../server/jingyu-main.mjs';
import { makeService } from '../server/service.mjs';
import { createPersonalProfile } from '../server/whale-personal.mjs';

export const at = Date.UTC(2026, 11, 12, 12);
export const jpeg = Buffer.from([255, 216, ...Buffer.from('private-first-frame')]);
export const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, ...Buffer.from('second-frame')]);
export const webp = Buffer.from('RIFF0000WEBPsynthetic-next-frame');
export const token = () => randomBytes(16).toString('hex');
export const history = {
  source: 'provided',
  days: Array.from({ length: 7 }, (_, i) => ({
    at: at - (i + 1) * 86_400_000,
    restingBpm: 64,
    sleepHours: 7,
    steps: 8100,
  })),
};
export const position = (timestamp, patch) => ({
  latitude: 25.052,
  longitude: 121.031,
  accuracy: 5,
  timestamp,
  ...patch,
});
export function frame() {
  return {
    w: 960,
    h: 640,
    mask: Array.from({ length: 108 }, () => [58, 110]),
    faces: [{ rect: [0.4, 0.16, 0.08, 0.115], confidence: 0.98, pixels: 90 }],
    boxes: [[0.3, 0.11, 0.28, 0.84, 0.9]],
    poses: [
      [
        [1, 0.34, 0.33, 0.97],
        [2, 0.54, 0.33, 0.97],
      ],
    ],
  };
}
export const profile = '/api/whale',
  ingest = profile + '/ingest',
  location = '/api/nearby/position',
  find = '/api/nearby/match',
  photo = '/api/match',
  current = '/api/moment',
  memories = '/api/memories',
  chat = '/api/encounter',
  receiving = chat + '/receiving';

export function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'jingyu-service-personal-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// The real entry only sees generated identities, inert detector fixtures and
// loopback HTTP. Never initiate an exchange on its Agora transport in a test.
export async function fixture(
  t,
  {
    real = false,
    bound = true,
    persistent = true,
    root = sandbox(t),
    detector,
    transport,
    notifications,
    radiusMeters,
    voiceAdapters,
    voiceEnv,
    publicReplay,
    demoPeer,
    stageWearable,
    stageLocal,
    offlinePair = false,
    snapshotOnMatch,
    profileFactory = createPersonalProfile,
  } = {},
) {
  let time = at;
  const now = () => time;
  const roles = { sender: token(), peer: token(), other: token() };
  const buffers = [],
    feedback = [],
    logs = [];
  const model = {
    frame,
    analyze(bytes, mode) {
      buffers.push(bytes);
      return this.frame(mode);
    },
    close() {},
  };
  if (detector === undefined) detector = model;
  const file = persistent ? join(root, 'isolated.json') : undefined;
  const memoriesDir = persistent ? join(root, 'memories') : undefined;
  let app, whale, peerWhale;
  if (real) {
    const env = { JINGYU_SENDER_TOKEN: roles.sender };
    if (stageLocal) env.JINGYU_BIND_LAN = '0';
    if (bound) env.JINGYU_PEER_TOKEN = roles.peer;
    if (bound && !offlinePair)
      Object.assign(env, {
        AGORA_RTC_APP_ID: token(),
        AGORA_RTC_APP_CERTIFICATE: token(),
        AGORA_RTM_APP_ID: token(),
        AGORA_RTM_APP_CERTIFICATE: token(),
        AGORA_WHIP_BASE_URL: 'https://offline.invalid/',
      });
    app = await startJingyuAgora({
      now,
      file,
      detector,
      env: Object.freeze(env),
      radiusMeters,
      publicReplay,
      demoPeer,
      stageWearable,
      stageLocal,
      snapshotOnMatch,
    });
  } else {
    whale = profileFactory({ now }, 'sender');
    peerWhale = bound ? profileFactory({ now }, 'peer') : undefined;
    const mark = whale.feedback;
    whale.feedback = (data) => {
      feedback.push(structuredClone(data));
      return mark(data);
    };
    app = makeService({
      settings: { token: roles.sender },
      peerToken: bound ? roles.peer : undefined,
      whale,
      peerWhale,
      demoPeer,
      stageWearable,
      stageLocal,
      snapshotOnMatch,
      now,
      memoriesDir,
      detector,
      transport,
      notifications,
      radiusMeters,
      voiceAdapters,
      voiceEnv,
      voiceModelFile: stageWearable && persistent ? join(root, 'voice-model.json') : undefined,
      log: (...args) => logs.push(args),
      profile: () => assert.fail('must not evaluate the legacy profile'),
      stylist: { analyze: () => assert.fail('must not classify style') },
    });
    app.server.listen(0, '127.0.0.1');
    await once(app.server, 'listening');
  }
  let closing;
  const close = () => (closing ??= app.close());
  t.after(close);
  const url = 'http://127.0.0.1:' + app.server.address().port;
  const auth = (role) => ({ Authorization: 'Bearer ' + roles[role] });
  async function call(path, body, { role = 'sender', status = 200, headers = {}, method } = {}) {
    const image = Buffer.isBuffer(body);
    const response = await fetch(url + path, {
      method: method || (body === undefined ? 'GET' : 'POST'),
      headers: {
        ...auth(role),
        'Content-Type': image ? 'application/octet-stream' : 'application/json',
        ...headers,
      },
      body: image ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(
      response.status,
      status,
      path + ' expected ' + status + ', got ' + response.status,
    );
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    const type = response.headers.get('content-type');
    if (type.startsWith('image/') || type === 'audio/wav')
      return { type, bytes: Buffer.from(await response.arrayBuffer()) };
    const data = await response.json();
    if (status >= 400) assert.deepEqual(Object.keys(data), ['error']);
    return data;
  }
  const peer = (path, body, options) => call(path, body, { ...options, role: 'peer' });
  async function begin(path, body, role = 'sender', headers = {}) {
    const binary = Buffer.isBuffer(body);
    const bytes = binary ? body : Buffer.from(JSON.stringify(body));
    const signal = AbortSignal.timeout(4_000);
    const received = once(app.server, 'request', { signal });
    const req = request(url + path, {
      method: 'POST',
      signal,
      headers: {
        ...auth(role),
        ...headers,
        'Content-Length': bytes.length,
        'Content-Type': binary ? 'application/octet-stream' : 'application/json',
      },
    });
    const answer = once(req, 'response', { signal });
    req.write(bytes.subarray(0, 1));
    await received;
    return async (status) => {
      req.end(bytes.subarray(1));
      const [res] = await answer;
      const chunks = [];
      for await (const part of res) chunks.push(part);
      assert.equal(res.statusCode, status);
      return JSON.parse(Buffer.concat(chunks).toString());
    };
  }
  async function setup(role = 'sender', patch) {
    await call(profile, { threshold: 60, preference: 'any', ...patch }, { role });
    return call(ingest, history, { role });
  }
  async function locate() {
    await call(location, { position: position(time), place: '南门' });
    await peer(location, { position: position(time, { latitude: 25.0521 }), place: '对端私有' });
  }
  async function pair() {
    await setup();
    await setup('peer', { threshold: 70 });
    await locate();
    await peer(receiving, { enabled: true });
    return call(find, {});
  }
  return {
    call,
    peer,
    setup,
    locate,
    pair,
    begin,
    url,
    auth,
    now,
    tick: (ms) => (time += ms),
    close,
    file,
    root,
    memoriesDir,
    whale,
    peerWhale,
    model,
    logs,
    feedback,
    buffers,
  };
}

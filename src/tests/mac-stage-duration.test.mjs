import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate as flush } from 'node:timers/promises';
import { stageGateway } from '../mac/stage-gateway.mjs';
import { stageSession } from '../mac/web/stage-session.mjs';
import { createStageProfile } from '../server/whale-personal.mjs';
import { createStageDevice } from '../server/jingyu-stage-device.mjs';
import { replay } from './jingyu-service-stage-fixture.mjs';

// Drive the actual window, gateway and receiver together, including the
// gateway's contact deadline. Only the upstream replies and time are virtual.
async function visit(t, kind, { renew = true } = {}) {
  const start = Date.UTC(2026, 11, 12, 10);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: start });
  const now = () => Date.now();
  const person = createStageProfile({
    now,
    days: replay.peer,
    device: createStageDevice({ role: 'peer', now, startAt: start }),
  });
  person.update({ preference: 'any' });
  const id = randomUUID(),
    matchId = randomUUID();
  const page = { ended: 0 };
  let scene,
    accepts = 0,
    heartbeats = 0,
    joins = 0,
    stopped = false;
  const mode = 'local';
  const origin = 'http://127.0.0.1:43210';
  const gateway = stageGateway({ origin, peerToken: randomUUID(), mode });
  const mac = (path, data) => {
    if (path === '/api/whale') return person.snapshot();
    if (path === '/api/nearby/presence') return { ok: true };
    if (path === '/api/encounter/receiving') return { enabled: true };
    const age = now() - start;
    const deadline = start + 90000 + (renew ? Math.floor(age / 30000) * 30000 : 0);
    if (path === '/api/nearby/current') {
      heartbeats++;
      return {
        state: 'found',
        matchId,
        route: 'nearby',
        score: 91,
        appliedThreshold: 75,
        canContact: true,
        expiresAt: deadline,
      };
    }
    if (path === '/api/encounter/media') {
      joins++;
      return { mode };
    }
    assert.equal(path, '/api/encounter');
    if (data?.action === 'accept') accepts++;
    if (data?.action === 'end') stopped = true;
    const mail = kind === 'text';
    return {
      id,
      kind,
      mode,
      from: '小鲸1234',
      revision: stopped ? 3 : accepts ? 2 : 1,
      status: stopped ? 'ended' : accepts ? 'accepted' : mail ? 'unread' : 'pending',
      expiresAt:
        !mail && !accepts
          ? Math.min(deadline, start + 30000 + Math.floor(age / 10000) * 10000)
          : deadline,
      ...(!accepts && mail && !stopped ? { preview: { rating: 'friendly' } } : {}),
      messages:
        accepts && mail && !stopped
          ? [{ from: 'sender', clientId: 'first', text: '你好', gesture: 'none' }]
          : [],
    };
  };
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    assert.equal(new URL(url).origin, origin);
    const result = mac(new URL(url).pathname, body && JSON.parse(body));
    return { ok: true, json: async () => result };
  });
  const session = stageSession({
    mode,
    request: async (visit, path, data) =>
      gateway.request(
        page,
        visit,
        path,
        data,
        data ? gateway.admission(page, visit, path) : undefined,
      ),
    render: (state) => {
      scene = state;
    },
    sound: { stop() {}, play() {} },
    exit: assert.fail,
  });
  t.after(async () => {
    session.stop();
    await flush();
    await gateway.close();
  });
  async function advance(ms) {
    for (let left = ms; left > 0; left -= 500) {
      t.mock.timers.tick(Math.min(500, left));
      await flush();
    }
  }
  session.open();
  await flush();
  assert.equal(session.status(), 'online');
  assert.equal(scene.phase, kind === 'text' ? 'incomingLetter' : 'incomingCall');
  async function enter() {
    await advance(300);
    session.press('Enter');
    await flush();
  }
  return {
    session,
    advance,
    enter,
    view: () => scene,
    stop: () => {
      stopped = true;
    },
    counts: () => ({ accepts, heartbeats, joins }),
  };
}

for (const kind of ['text', 'voice']) {
  test('R3.24 Mac 对方窗口超过原 90 秒仍可自行决定并继续互动 ' + kind, async (t) => {
    const r = await visit(t, kind);
    await r.advance(107000);
    assert.equal(r.session.status(), 'online', r.view()?.title);
    assert.equal(r.counts().accepts, 0);
    assert.equal(r.counts().joins, 0);
    if (kind === 'text') await r.enter();
    await r.enter();
    assert.equal(r.counts().accepts, 1);
    assert.equal(r.counts().joins, 0);
    assert.equal(r.view().phase, kind === 'text' ? 'peerLetter' : 'incomingCall');
    if (kind === 'voice') {
      assert.equal(r.view().step, 'accepted');
      await r.enter();
      assert.equal(r.view().step, 'local');
    }
    await r.advance(121000);
    assert.equal(r.session.status(), 'online', r.view()?.title);
    assert.equal(r.counts().accepts, 1);
    assert.equal(r.counts().joins, Number(kind === 'voice'));
    assert.ok(r.counts().heartbeats >= 3);
    r.stop();
    await r.advance(1100);
    assert.equal(r.session.status(), 'ending');
  });
}

test('R3.24 Mac 对方没有续期回执时仍按原期限释放', async (t) => {
  const r = await visit(t, 'text', { renew: false });
  await r.advance(89500);
  assert.equal(r.session.status(), 'online');
  await r.advance(500);
  assert.equal(r.session.status(), 'failed');
  assert.equal(r.counts().accepts, 0);
});

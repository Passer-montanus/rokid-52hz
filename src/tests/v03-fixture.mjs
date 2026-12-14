import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startStage } from '../scripts/stage-v03.mjs';
import { wearerAPI } from '../scripts/stage/ports.mjs';

export const whale = '/api/whale',
  current = '/api/nearby/current',
  presence = '/api/nearby/presence',
  inbox = '/api/encounter/receiving',
  chat = '/api/encounter',
  media = chat + '/media';
export const empty = { state: 'empty' };
export const online = { online: true, visible: true, frequencyHz: null };
export const offline = { online: false, visible: false, frequencyHz: null };
export async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'jingyu-03-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
export async function stage(t, root) {
  const s = await startStage(root ? { root } : { fresh: true });
  t.after(s.close);
  const readPage = async (url) => {
    const response = await fetch(url);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
    assert.match(response.headers.get('permissions-policy'), /microphone=\(\)/);
    const html = await response.text();
    assert.doesNotMatch(html, /Bearer |APP_CERTIFICATE|JINGYU_(SENDER|PEER)_TOKEN/);
    return html;
  };
  const myPage = await readPage(s.wearer);
  const session = myPage.match(/name="view-session" content="(\w+)"/)[1];
  const peerPage = await readPage(s.peer);
  const ticket = peerPage.match(/data-window="(\w+)"/)[1];
  const requested = [];
  const api = wearerAPI(s.wearer, session, (url, init) => {
    init.headers.set('Origin', s.wearer);
    assert.equal(init.headers.has('Authorization'), false);
    requested.push([init.method, new URL(url).pathname]);
    return fetch(url, init);
  });
  const request = async (visit, path, data, { signal, ok = true } = {}) => {
    const response = await fetch(s.peer + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: {
        'X-Jingyu-Window': ticket,
        'X-Jingyu-Visit': String(visit),
        Origin: s.peer,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
      signal,
    });
    const json = await response.json();
    if (ok) assert.equal(response.status, 200, path + ' ' + JSON.stringify(json.error));
    else assert.ok(response.status >= 400, path + ' must be rejected');
    return json;
  };
  let visit = 1;
  const peer = (...args) => request(visit, ...args);
  const reopen = () => {
    visit++;
    return peer(presence, online);
  };
  async function setup(enabled = true) {
    await api.save({ preference: 'any' });
    await peer(presence, online);
    await peer(whale, { preference: 'any' });
    await peer(inbox, { enabled });
  }
  async function pair(enabled = true) {
    await setup(enabled);
    const grant = await api.nearby();
    assert.equal(grant.state, 'found');
    assert.equal(grant.canContact, false);
    assert.deepEqual(await peer(current), empty);
    const round = await api.confirmNearby(grant.matchId);
    assert.equal(round.canContact, enabled);
    assert.deepEqual(await api.currentNearby(), round);
    assert.deepEqual(await peer(current), round);
    return round.matchId;
  }
  return {
    ...s,
    session,
    ticket,
    myPage,
    peerPage,
    api,
    requested,
    request,
    other: peer,
    reopen,
    setup,
    pair,
  };
}

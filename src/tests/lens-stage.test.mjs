import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createLens, SEARCH_MS, ENDING_MS } from '../agent/pages/meet/lens.js';
import { createLensApi } from '../agent/pages/meet/api.js';
import { drawLens } from '../agent/pages/meet/hud.js';
import { LEAP } from '../agent/pages/meet/model.js';
import { virtualClock } from '../lens-preview/rehearsal.mjs';
import { stage, entry, shared, media, confirm, empty } from './jingyu-service-stage-fixture.mjs';
import {
  chat,
  receiving,
  find,
  memories,
  profile,
  jpeg,
  current,
} from './jingyu-service-personal-fixture.mjs';

// Wire the shipped sender transport to a dedicated loopback service. Only the
// detector and hardware are fixtures. The other role explicitly accepts via its
// own authorization. Never use a real profile, model, device or host token.
async function localPair(t, { enabled = true, peerVisible = true, still = false } = {}) {
  const root = await mkdtemp(fileURLToPath(new URL('../lens-preview/.pair-', import.meta.url)));
  let f, cleanup;
  // Run the lens's final withdrawal while its temporary server is still up.
  t.after(async () => {
    try {
      await cleanup?.();
    } finally {
      await f?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  f = await stage(t, { ...entry, root, stageLocal: true });
  assert.equal(new URL(f.url).hostname, '127.0.0.1');
  await f.setupPair(enabled);
  if (!peerVisible) await f.register({ online: false, visible: false });
  const clock = virtualClock();
  await clock.advance(f.now() - clock.now());
  const timeline = [],
    wire = [],
    pending = new Set(),
    faults = [];
  const sync = () => f.tick(clock.now() - f.now());
  const auth = f.auth('sender').Authorization;
  function fetcher(url, options) {
    const request = (async () => {
      sync();
      const parsed = new URL(url);
      assert.equal(parsed.origin, f.url);
      assert.equal(options.headers.Authorization, auth);
      assert.equal(options.credentials, 'omit');
      assert.equal(options.redirect, 'error');
      assert.equal(parsed.search, '');
      const body = typeof options.body === 'string' ? JSON.parse(options.body) : undefined;
      const path = parsed.pathname;
      wire.push({
        path,
        method: options.method,
        body,
        ...(path === '/api/match'
          ? { follow: options.headers['X-Jingyu-Follow'], place: options.headers['X-Jingyu-Place'] }
          : {}),
      });
      assert.doesNotMatch(path, /position|\/presence|\/voice\/sessions|\/dictate/);
      const response = await fetch(url, options);
      const value = await response.json();
      if (!response.ok) faults.push([path, response.status, value.error]);
      return { ok: response.ok, status: response.status, json: async () => value };
    })();
    pending.add(request);
    request.then(
      () => pending.delete(request),
      (e) => {
        pending.delete(request);
        if (!options.signal?.aborted) faults.push([e.message]);
      },
    );
    return request;
  }
  let stops = 0;
  const api = {
    ...createLensApi(
      { url: f.url, role: 'sender', authorization: auth, synthetic: false },
      fetcher,
    ),
    async accountName() {
      return null;
    },
    async locate() {
      faults.push('location');
      throw Error('private');
    },
    openFollow() {
      if (still) return null;
      timeline.push('camera');
      return {
        async next() {
          return Uint8Array.from(jpeg).buffer;
        },
        stop() {
          stops++;
          timeline.push('camera:stop');
        },
      };
    },
    async capture() {
      assert.equal(still, true);
      timeline.push('single');
      return Uint8Array.from(jpeg).buffer;
    },
  };
  const mediaAccess = () => {
    faults.push('unexpected media');
    throw Error('voice_unavailable');
  };
  const sounds = {
    play: (name) => timeline.push('play:' + name),
    stop: () => timeline.push('quiet'),
  };
  const app = createLens({
    api,
    voice: { speech: mediaAccess, chat: mediaAccess },
    clock,
    sound: sounds,
    render: (s) => timeline.push(s.phase),
  });
  async function settle() {
    // Flush only work that the current input already started.
    await clock.advance(0);
    while (pending.size) {
      await Promise.allSettled([...pending]);
      await clock.advance(0);
    }
    sync();
  }
  async function advance(ms) {
    await clock.advance(ms);
    await settle();
  }
  async function press(code, ms = 230) {
    await advance(ms);
    app.press(code);
    if (code === 'Enter') app.press(code, 'tap');
    await settle();
  }
  function phase(expected) {
    assert.equal(
      app.view().phase,
      expected,
      JSON.stringify({
        actual: app.view().phase,
        title: app.view().title,
        expected,
        faults,
        timeline: timeline.slice(-8),
      }),
    );
  }
  cleanup = async () => {
    app.hide();
    await settle();
    assert.equal(clock.pending(), 0);
    assert.deepEqual(faults, []);
    assert.deepEqual(app.view(), { phase: 'hidden' });
  };
  app.open();
  await settle();
  phase('ready');
  const ids = () => app.view().rows?.map((r) => r.id);
  const calls = (path) => wire.filter((r) => r.path === path);
  async function candidate(nearby = true) {
    await press('Enter');
    phase('locating');
    assert.equal(calls(find).at(-1).method, 'POST');
    assert.deepEqual(calls(find).at(-1).body, {});
    await advance(SEARCH_MS);
    if (!nearby) {
      phase('search');
      await advance(still ? 1400 : 400);
    }
    phase('found');
    assert.equal(app.view().match.route, nearby ? 'nearby' : 'personal');
    assert.deepEqual(await f.peer(shared), empty);
    return app.view().match.matchId;
  }
  async function charge(nearby = true) {
    for (let i = 0; i < 6; i++) await press(i % 2 ? 'ArrowDown' : 'ArrowUp', 190);
    phase('pair');
    assert.equal(app.view().confirming, false);
    await advance(LEAP.end + 180);
    phase(nearby ? 'interact' : 'personal');
  }
  return {
    ...f,
    transport: api,
    wire,
    timeline,
    advance,
    press,
    phase,
    ids,
    calls,
    view: app.view,
    clock,
    app,
    settle,
    candidate,
    charge,
    stops: () => stops,
    faults,
  };
}

function labels(state, now, h) {
  const words = [];
  const ctx = new Proxy(
    {
      measureText: (v) => ({ width: [...v].length * 14 }),
      fillText: (v) => words.push(v),
    },
    { get: (o, k) => (k in o ? o[k] : () => {}) },
  );
  drawLens(ctx, 480, h, state, now);
  const result = words.join(' ');
  assert.doesNotMatch(result, /公开样本|测试|模拟|演示|合成|undefined|NaN|local|agora/);
  return result;
}

test('R3.22 佩戴者等待和进入写信都跨过 90 秒，未滑满不暴露同频，关窗立即退出', async (t) => {
  const p = await localPair(t);
  const id = await p.candidate();
  for (let i = 0; i < 21; i++) {
    await p.register();
    await p.advance(5000);
    p.phase('found');
    assert.deepEqual(await p.peer(shared), empty);
  }
  assert.equal(p.view().match.matchId, id);
  await p.register();
  await p.charge();
  await p.press('Enter');
  p.phase('compose');
  for (let i = 0; i < 105; i++) {
    if (!(i % 5)) await p.register();
    await p.advance(1000);
    p.phase('compose');
  }
  assert.equal((await p.peer(shared)).matchId, id);
  assert.equal(p.calls('/api/match').length, 0);
  await p.register({ online: false });
  await p.advance(1000);
  p.phase('options');
});

test('R3.20 P03/P06/P07/P09 双端真实 HTTP，收信关闭仍同频，候选不得投递，收回后不续发', async (t) => {
  const p = await localPair(t, { enabled: false });
  const home = p.view();
  assert.equal(home.wearable, true);
  assert.ok(home.sample.bpm > 0 && home.sample.steps >= 0);
  assert.equal(home.history.historyHz.length, 30);
  assert.deepEqual(
    home.history.historyHz.slice(-1).map((d) => [d.lowHz, d.frequencyHz, d.highHz]),
    [[51.2, 51.6, 52.6]],
  );
  const id = await p.candidate();
  for (let n = 0; n < 5; n++) await p.press('Enter');
  p.phase('found');
  assert.equal(p.calls(confirm).length, 0);
  assert.equal(p.calls(chat).length, 0);
  await p.charge();
  assert.deepEqual(p.calls(confirm), [{ path: confirm, method: 'POST', body: { matchId: id } }]);
  assert.ok(
    p.calls(shared).length >= 1 &&
      p.calls(shared).every((x) => x.method === 'GET' && x.body === undefined),
  );
  assert.equal(p.timeline.includes('camera'), false);
  assert.equal(p.timeline.filter((x) => x === 'play:find').length, 1);
  assert.equal(p.timeline.filter((x) => x === 'play:leap').length, 1);
  assert.deepEqual(p.ids(), ['ask']);
  assert.equal((await p.peer(shared)).canContact, false);
  await p.peer(receiving, { enabled: true });
  await p.advance(1000);
  assert.deepEqual(p.ids(), ['letter', 'invite', 'ask']);
  assert.equal(p.ids()[p.view().cursor], 'ask');
  await p.press('ArrowDown');
  await p.press('Enter');
  p.phase('compose');
  await p.press('Enter');
  p.phase('questions');
  await p.peer(receiving, { enabled: false });
  await p.advance(1000);
  p.phase('interact');
  assert.deepEqual(p.ids(), ['ask']);
  assert.equal(p.view().cursor, 0);
  assert.equal((await p.peer(shared)).matchId, id);
  await p.peer(receiving, { enabled: true });
  await p.advance(1000);
  assert.equal(p.view().questions, undefined);
  assert.equal(p.calls(chat).length, 0);
  assert.equal((await p.peer(chat)).status, 'idle');
  await p.press('Backspace');
  p.phase('ending');
  assert.deepEqual(await p.peer(shared), empty);
  await p.advance(ENDING_MS);
  p.phase('ready');
});

test('R3.20 P10 真实投递逐步核对，收下前只有提醒，收下才见正文，结束取消本轮', async (t) => {
  const p = await localPair(t);
  await p.candidate();
  await p.charge();
  for (const step of ['compose', 'questions', 'review', 'tone', 'attachment', 'confirmLetter']) {
    await p.press('Enter');
    p.phase(step);
    assert.equal(p.calls(chat).length, 0);
    assert.equal((await p.peer(chat)).status, 'idle');
  }
  await p.press('Enter');
  p.phase('unread');
  assert.equal(p.view().mode, 'local');
  const unopened = await p.peer(chat);
  assert.equal(unopened.status, 'unread');
  assert.deepEqual(unopened.messages, []);
  assert.deepEqual(Object.keys(unopened.preview), ['rating']);
  const sent = p.calls(chat).filter((r) => r.body?.action === 'deliver');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.gesture, 'pat');
  assert.equal(sent[0].body.text, undefined);
  const accepted = await p.peer(chat, { action: 'accept', id: unopened.id });
  await p.advance(900);
  p.phase('text');
  assert.equal(p.view().messages[0].text, accepted.messages[0].text);
  assert.equal(p.calls(media).length, 0);
  assert.equal((await p.peer(shared)).state, 'found');
  await p.press('Backspace');
  p.phase('ending');
  assert.deepEqual(await p.peer(shared), empty);
  await p.advance(ENDING_MS);
  p.phase('ready');
});

test('R3.20 P11/P12 双端分别主动申请本地许可，始终关麦，挂断立即撤销', async (t) => {
  const p = await localPair(t);
  await p.candidate();
  await p.charge();
  await p.press('ArrowDown');
  await p.press('Enter');
  p.phase('pending');
  const invitation = await p.peer(chat);
  assert.equal(invitation.status, 'pending');
  assert.equal(invitation.mode, 'local');
  const id = invitation.id;
  assert.equal(p.calls(media).length, 0);
  await p.peer(chat, { action: 'accept', id });
  await p.advance(900);
  p.phase('approved');
  assert.equal(p.calls(media).length, 0);
  assert.equal((await p.peer(shared)).state, 'found');
  await p.press('Enter');
  p.phase('room');
  assert.deepEqual(p.calls(media), [{ path: media, method: 'POST', body: { id } }]);
  assert.equal(p.view().connected, false);
  assert.equal(p.view().listening, false);
  for (const h of [168, 352])
    assert.match(labels(p.view(), p.clock.now(), h), /语聊未接通.*麦克风已关/);
  const evidence = async () => (await p.call(profile + '/status')).fields;
  assert.equal((await evidence()).peerMedia.value, 'unknown');
  assert.deepEqual(await p.peer(media, { id }), { mode: 'local' });
  await p.advance(1100);
  p.phase('room');
  await p.press('Backspace');
  p.phase('ending');
  assert.equal(p.calls(current).filter((x) => x.body?.action === 'discard').length, 1);
  assert.equal(p.calls(chat).filter((x) => ['cancel', 'end'].includes(x.body?.action)).length, 0);
  assert.deepEqual(await p.peer(shared), empty);
  assert.equal((await evidence()).senderMedia.value, 'unknown');
  assert.equal((await evidence()).peerMedia.value, 'unknown');
  assert.equal(p.calls(media).length, 1);
  await p.advance(ENDING_MS);
  p.phase('ready');
});

test('R3.22 P06/P07/P08 没有对方窗口才取景，首次命中即停摄，已存记录只作个人备案', async (t) => {
  const p = await localPair(t, { peerVisible: false });
  const id = await p.candidate(false);
  assert.equal(p.view().following, false);
  assert.equal(p.calls('/api/match')[0].follow, 'still');
  assert.equal(p.view().match.stillUntil, p.clock.now() + 10000);
  assert.equal(p.stops(), 1);
  const hit = structuredClone(p.view().match.boxes);
  await p.advance(2600);
  assert.deepEqual(p.view().match.boxes, hit);
  assert.equal(p.calls('/api/track').length, 0);
  assert.equal(p.calls('/api/match').length, 1);
  await p.charge(false);
  assert.equal(p.stops(), 1);
  assert.ok(p.timeline.indexOf('camera:stop') < p.timeline.indexOf('play:leap'));
  assert.equal(p.calls(confirm).length, 0);
  assert.deepEqual(p.ids(), ['ask', 'save']);
  assert.deepEqual((await p.call(memories)).items, []);
  await p.press('ArrowDown');
  await p.press('Enter');
  p.phase('personal');
  assert.equal(p.view().saved, true);
  assert.deepEqual(p.ids(), ['ask', 'details']);
  await p.press('Enter');
  p.phase('recordDetail');
  await p.press('Enter');
  p.phase('feedback');
  await p.press('Enter');
  p.phase('recordDetail');
  const saved = await p.call(memories);
  assert.equal(saved.items.length, 1);
  assert.equal(saved.items[0].id, id);
  assert.equal(saved.items[0].feedback, 'like');
  assert.deepEqual(await p.peer(shared), empty);
  assert.equal(p.calls(chat).length, 0);
  assert.equal(p.calls(media).length, 0);
});

async function invitation(t, to = 'pending') {
  const p = await localPair(t);
  const matchId = await p.candidate();
  await p.charge();
  if (to === 'unread') {
    for (let i = 0; i < 7; i++) await p.press('Enter');
  } else {
    await p.press('ArrowDown');
    await p.press('Enter');
    p.phase('pending');
  }
  const { id } = await p.peer(chat);
  if (to === 'approved' || to === 'room') {
    await p.peer(chat, { id, action: 'accept' });
    await p.advance(900);
    if (to === 'room') await p.press('Enter');
  }
  p.phase(to);
  return { p, id, matchId };
}

for (const phase of ['pending', 'unread', 'approved', 'room']) {
  test(
    'R3.20 P09 收信关闭撤销 ' + phase + '，保留同频和私人入口，不恢复草稿、邀请或入房许可',
    async (t) => {
      const { p, id, matchId } = await invitation(t, phase);
      // Exercise both ordering possibilities between the two heartbeats.
      if (phase === 'pending' || phase === 'approved') await p.advance(800);
      const posted = p.calls(chat).filter((x) => x.method === 'POST').length;
      await p.peer(receiving, { enabled: false });
      await p.advance(1000);
      p.phase('interact');
      assert.equal(p.view().mode, undefined);
      assert.equal(p.view().messages, undefined);
      assert.deepEqual(p.ids(), ['ask']);
      const snapshot = await p.peer(shared);
      assert.equal(snapshot.matchId, matchId);
      assert.equal(snapshot.canContact, false);
      assert.equal((await p.peer(chat)).status, 'ended');
      assert.deepEqual(p.calls(current), []);
      await p.peer(receiving, { enabled: true });
      await p.advance(1000);
      p.phase('interact');
      assert.deepEqual(p.ids(), ['letter', 'invite', 'ask']);
      assert.equal(p.view().cursor, 2);
      assert.equal(p.calls(chat).filter((x) => x.method === 'POST').length, posted);
      assert.equal(p.calls(media).length, phase === 'room' ? 1 : 0);
      assert.equal((await p.peer(media, { id }, { status: 403 })).error, 'voice_not_allowed');
    },
  );
}

test('R3.20 P09 快速关开收信也撤销旧邀请，心跳早于下一次同频查询', async (t) => {
  const { p, matchId } = await invitation(t);
  await p.advance(720);
  await p.peer(receiving, { enabled: false });
  await p.peer(receiving, { enabled: true });
  await p.advance(200);
  p.phase('interact');
  assert.equal((await p.peer(shared)).matchId, matchId);
  assert.deepEqual(p.ids(), ['letter', 'invite', 'ask']);
  assert.equal(p.view().cursor, 2);
  assert.equal(p.calls(chat).filter((x) => x.body?.action === 'invite').length, 1);
  assert.equal(p.calls(media).length, 0);
});

for (const phase of ['unread', 'pending', 'room']) {
  test(
    'R3.20 P10/P11 对方' +
      (phase === 'room' ? '结束' : '婉拒') +
      ' ' +
      phase +
      '，先到的同频空回执不吞掉真实结果',
    async (t) => {
      const { p, id } = await invitation(t, phase);
      await p.peer(chat, { id, action: phase === 'room' ? 'end' : 'decline' });
      await p.advance(700);
      await p.advance(300);
      if (phase === 'room') {
        p.phase('ending');
        for (const h of [168, 352]) assert.equal(labels(p.view(), p.clock.now(), h), '');
        p.app.press('Backspace');
        p.app.press('Enter');
        await p.advance(p.view().at + ENDING_MS - p.clock.now());
        p.phase('ready');
        p.app.press('Backspace');
        p.app.press('Enter');
        p.phase('ready');
      } else {
        p.phase('options');
        assert.match(p.view().title, phase === 'pending' ? /婉拒/ : /没有收下/);
        await p.press('Backspace');
        p.phase('ready');
      }
      assert.deepEqual(await p.peer(shared), empty);
      assert.equal(p.calls(current).length, 0);
      assert.equal(p.calls(find).length, 1);
      assert.equal(p.timeline.includes('camera'), false);
    },
  );
}

test('R3.20 P09 关闭收信与按下邀请操作相撞，403 只撤联系，不丢本轮同频', async (t) => {
  const p = await localPair(t);
  const matchId = await p.candidate();
  await p.charge();
  await p.press('ArrowDown');
  await p.peer(receiving, { enabled: false });
  await p.press('Enter');
  assert.deepEqual(p.faults.splice(0), [[chat, 403, 'contact_not_allowed']]);
  p.phase('interact');
  assert.deepEqual(p.ids(), ['ask']);
  assert.equal((await p.peer(shared)).matchId, matchId);
  assert.equal((await p.peer(chat)).status, 'idle');
  assert.equal(p.calls(media).length, 0);
});

test('R3.20 P11 对方撤销时佩戴者刚主动申请加入，403 不可转成通话或重试许可', async (t) => {
  const { p, matchId } = await invitation(t, 'approved');
  await p.peer(receiving, { enabled: false });
  await p.press('Enter');
  assert.deepEqual(p.faults.splice(0), [[media, 403, 'voice_not_allowed']]);
  p.phase('interact');
  assert.deepEqual(p.ids(), ['ask']);
  assert.equal((await p.peer(shared)).matchId, matchId);
  assert.equal(p.calls(media).length, 1);
  assert.equal(p.timeline.includes('room'), false);
});

test('R3.20 P09 对方窗口退出撤销相遇，不能当作单独关闭收信', async (t) => {
  const p = await localPair(t);
  await p.candidate();
  await p.charge();
  await p.register({ online: false, visible: false });
  await p.advance(1000);
  p.phase('options');
  assert.equal(p.calls(current).length, 0);
  assert.equal(p.calls(chat).length, 0);
  assert.deepEqual(await p.peer(shared), empty);
  await p.press('Backspace');
  p.phase('ready');
});

const photo = '/api/match',
  endTrack = '/api/track/end';
test('R3.20 P06–P08 穿戴单拍走真实 still 协议，滑满才可保留，另行记录仅本人可见', async (t) => {
  const p = await localPair(t, { peerVisible: false, still: true });
  const matchId = await p.candidate(false);
  const { match, following } = p.view();
  assert.equal(following, false);
  assert.equal(match.follow, false);
  assert.equal(match.stillUntil, p.clock.now() + 10000);
  assert.equal(match.boxes.length, 1);
  assert.equal(match.lock, 0);
  assert.deepEqual(p.calls(photo), [
    { path: photo, method: 'POST', follow: 'still', place: undefined, body: undefined },
  ]);
  assert.equal(p.timeline.filter((x) => x === 'single').length, 1);
  assert.ok(!p.timeline.includes('camera'));
  assert.equal(p.calls(endTrack).length, 0);
  assert.deepEqual(await p.call(current), { current: null });
  for (const h of [168, 352]) {
    const view = labels(p.view(), p.clock.now(), h);
    assert.doesNotMatch(view, /单拍结果/);
    assert.doesNotMatch(view, /跟随|取景中|记录此刻|问问鲸遇|邀请|剩余/);
    assert.match(labels(p.view(), match.stillUntil, h), /已过期/);
  }
  await p.advance(4800);
  for (let k = 0; k < 3; k++) await p.press('Enter');
  p.phase('found');
  for (let i = 0; i < 5; i++) await p.press(i % 2 ? 'ArrowDown' : 'ArrowUp', 175);
  assert.equal(p.calls(endTrack).length, 0);
  assert.deepEqual(await p.call(current), { current: null });
  assert.deepEqual(await p.peer(shared), empty);
  await p.press('ArrowDown', 175);
  p.phase('pair');
  assert.equal(p.view().confirming, false);
  assert.ok(
    p.timeline.includes('retaining') &&
      p.timeline.indexOf('retaining') < p.timeline.indexOf('play:leap'),
  );
  assert.deepEqual(
    p.calls(endTrack).map((x) => x.body),
    [{ matchId, keep: true }],
  );
  assert.equal(p.calls('/api/track').length, 0);
  assert.equal(p.calls(current).length, 0);
  assert.equal((await p.call(current)).current.matchId, matchId);
  await p.advance(LEAP.end + 180);
  p.phase('personal');
  // The acknowledged permission outlives the one-time confirmation window.
  await p.advance(2000);
  assert.ok(p.clock.now() > match.stillUntil);
  p.phase('personal');
  assert.deepEqual(p.ids(), ['ask', 'save']);
  assert.deepEqual(await p.call(memories), { items: [] });
  await p.press('ArrowDown');
  await p.press('Enter');
  assert.equal(p.view().saved, true);
  assert.deepEqual(
    (await p.call(memories)).items.map((x) => x.id),
    [matchId],
  );
  await p.press('Backspace');
  p.phase('ending');
  assert.deepEqual(
    p.calls(current).map((x) => x.body),
    [
      { matchId, action: 'save' },
      { matchId, action: 'discard' },
    ],
  );
  assert.deepEqual(await p.call(current), { current: null });
  assert.deepEqual(await p.peer(shared), empty);
  assert.equal(p.calls(chat).length + p.calls(media).length, 0);
  assert.equal(p.calls(photo).length, 1);
  assert.equal(p.calls('/api/track').length, 0);
});

test('R3.20 P07 单拍保留已落在服务端时退出，迟到成功不得影响新一轮', async (t) => {
  const p = await localPair(t, { peerVisible: false, still: true });
  const first = await p.candidate(false);
  const release = Promise.withResolvers();
  const stop = p.transport.stopFollow;
  p.transport.stopFollow = async (id, keep) => {
    const receipt = await stop(id, keep);
    if (id === first && keep) await release.promise;
    return receipt;
  };
  for (let i = 0; i < 6; i++) await p.press(i % 2 ? 'ArrowDown' : 'ArrowUp', 180);
  p.phase('retaining');
  assert.equal((await p.call(current)).current.matchId, first);
  assert.equal(p.view().match, undefined);
  await p.press('Backspace');
  p.phase('search');
  assert.deepEqual(
    p.calls(endTrack).map((x) => x.body),
    [
      { matchId: first, keep: true },
      { matchId: first, keep: false },
    ],
  );
  assert.deepEqual(await p.call(current), { current: null });
  const next = await p.candidate(false);
  assert.notEqual(next, first);
  release.resolve();
  await p.settle();
  p.phase('found');
  assert.equal(p.view().match.matchId, next);
  assert.equal(p.timeline.includes('play:leap'), false);
  assert.deepEqual(p.calls(current), []);
  assert.deepEqual(await p.call(current), { current: null });
  await p.charge(false);
  assert.equal((await p.call(current)).current.matchId, next);
  assert.deepEqual(await p.call(memories), { items: [] });
  assert.deepEqual(await p.peer(shared), empty);
  assert.equal(p.calls('/api/track').length, 0);
});

test('R3.20 P07 保留后撤销断线，迟到的成功回执只补清原轮', async (t) => {
  const p = await localPair(t, { peerVisible: false, still: true });
  const id = await p.candidate(false);
  const release = Promise.withResolvers();
  const stop = p.transport.stopFollow;
  p.transport.stopFollow = async (target, keep) => {
    if (!keep) throw Error('network');
    const receipt = await stop(target, keep);
    await release.promise;
    return receipt;
  };
  for (let i = 0; i < 6; i++) await p.press(i % 2 ? 'ArrowDown' : 'ArrowUp', 180);
  p.phase('retaining');
  p.app.hide();
  await p.settle();
  assert.equal((await p.call(current)).current.matchId, id);
  release.resolve();
  await p.settle();
  p.phase('hidden');
  assert.deepEqual(
    p.calls(current).map((x) => x.body),
    [{ matchId: id, action: 'discard' }],
  );
  assert.deepEqual(await p.call(current), { current: null });
  assert.deepEqual(await p.call(memories), { items: [] });
  assert.equal(p.timeline.includes('play:leap'), false);
  assert.equal(p.timeline.includes('personal'), false);
});

for (const exit of ['back', 'hide', 'expired']) {
  test('R3.20 P06–P08 真实单拍 ' + exit + ' 及时撤销，无续帧、无保存、无额外授权', async (t) => {
    const p = await localPair(t, { peerVisible: false, still: true });
    const matchId = await p.candidate(false);
    await p.advance(9999);
    p.phase('found');
    assert.equal(p.calls(endTrack).length, 0);
    if (exit === 'expired') {
      await p.advance(1);
      p.phase('options');
      assert.match(p.view().title, /过期/);
      // The service sweeps at the same absolute deadline. A best-effort
      // release at that instant sees an already expired, ungrantable id.
      assert.deepEqual(p.faults.splice(0), [[endTrack, 410, 'match_expired']]);
    } else {
      if (exit === 'back') p.app.press('Backspace');
      else p.app.hide();
      await p.settle();
      p.phase(exit === 'back' ? 'search' : 'hidden');
    }
    assert.equal(p.view().match, undefined);
    await p.advance(500);
    assert.equal(p.calls('/api/track').length, 0);
    assert.equal(p.calls(photo).length, 1);
    assert.deepEqual(
      p.calls(endTrack).map((x) => x.body),
      [{ matchId, keep: false }],
    );
    assert.equal(p.timeline.includes('play:leap'), false);
    assert.equal(p.timeline.includes('pair'), false);
    assert.deepEqual(await p.call(current), { current: null });
    assert.deepEqual(await p.call(memories), { items: [] });
    assert.deepEqual(await p.peer(shared), empty);
    await p.call(endTrack, { matchId, keep: true }, { status: 410 });
  });
}

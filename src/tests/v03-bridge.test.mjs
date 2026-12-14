import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  stage,
  tempRoot,
  whale,
  current,
  presence,
  inbox,
  chat,
  media,
  empty,
  online,
  offline,
} from './v03-fixture.mjs';
import { syntheticShot } from '../mac/web/scenes.mjs';
import { readProfile } from '../agent/pages/meet/model.js';

test('P01–03 两副镜片独立保存偏好，服务重开和名称更新不重放首次设置', async (t) => {
  const root = await tempRoot(t);
  const s = await stage(t, root);
  assert.notEqual(s.wearer, s.peer);
  const guide = await (await fetch(s.origin + '/check')).text();
  assert.match(guide, /「打开鲸遇」.*轻点一次/);
  assert.doesNotMatch(guide, /开发版|菜单/);
  assert.match(s.myPage, /我的眼镜/);
  assert.ok(s.myPage.includes(s.peer));
  assert.match(s.peerPage, /对方眼镜/);
  assert.equal((await s.api.profile()).settings.onboarded, false);
  await s.other(presence, online);
  const first = await s.api.save({ preference: 'any' });
  assert.ok(first.settings.onboarded);
  assert.equal((await s.other(whale)).settings.onboarded, false);
  await s.other(whale, { preference: 'masculine' });
  await s.api.save({ userId: '听潮' });
  await s.close();
  const next = await stage(t, root);
  const value = await next.api.profile();
  assert.equal(value.settings.preference, 'any');
  assert.equal(value.settings.userId, '听潮');
  assert.ok(value.settings.onboarded);
  assert.deepEqual(await next.api.nearby(), empty);
  await next.other(presence, online);
  assert.equal((await next.other(whale)).settings.preference, 'masculine');
  assert.equal(next.requested.filter(([verb, url]) => verb === 'POST' && url === whale).length, 0);
});

test('P04 两端 30 日、末项与首页一致，调频只改对端，区间独立于估值', async (t) => {
  const s = await stage(t);
  await s.setup();
  const mine = await s.api.profile();
  const theirs = await s.other(whale);
  for (const p of [mine, theirs]) {
    assert.equal(p.wearable, true);
    assert.equal(p.portrait.historyHz.length, 30);
    assert.ok(p.live.heartRateBpm > 0);
    assert.ok(Number.isInteger(p.live.steps));
    assert.ok(readProfile(p, Date.now(), 'public-replay'));
    const { lowHz, frequencyHz, highHz } = p.portrait.historyHz.at(-1);
    assert.equal(frequencyHz, p.portrait.frequencyHz);
    assert.equal(lowHz, p.portrait.band.lowHz);
    assert.equal(highHz, p.portrait.band.highHz);
    assert.ok(
      p.portrait.historyHz.some((h) => Math.abs(h.lowHz + h.highHz - 2 * h.frequencyHz) > 0.1),
    );
    assert.equal('windows' in p, false);
  }
  assert.deepEqual(
    [mine.portrait.band.lowHz, mine.portrait.frequencyHz, mine.portrait.band.highHz],
    [51.2, 51.6, 52.6],
  );
  assert.equal(theirs.portrait.frequencyHz, mine.portrait.band.highHz);
  await s.other(presence, { ...online, frequencyHz: 57 });
  assert.equal((await s.other(whale)).portrait.frequencyHz, 57);
  assert.deepEqual((await s.api.profile()).portrait, mine.portrait);
  assert.deepEqual(await s.api.nearby(), empty);
  await s.other(presence, { ...online, frequencyHz: 51.6 });
  assert.equal((await s.api.nearby()).state, 'found');
});

test('P06–07 未开对方窗口时走本人取景，窗口存在与单独取景不自动生成同频', async (t) => {
  const s = await stage(t);
  const { api, other } = s;
  await api.save({ preference: 'any' });
  assert.deepEqual(await api.nearby(), empty);
  assert.equal(await api.ready(undefined, false, 'public-replay'), true);
  const shot = await api.match(syntheticShot('moving').buffer, undefined, true);
  assert.equal(shot.route, 'personal');
  assert.equal(shot.state, 'found');
  await other(presence, online);
  await other(whale, { preference: 'any' });
  await other(inbox, { enabled: true });
  assert.deepEqual(await other(current), empty);
  await api.stopFollow(shot.matchId, true);
  await assert.rejects(api.encounter({ action: 'invite', kind: 'voice', matchId: shot.matchId }));
  await api.command(shot.matchId, 'discard');
  await other(presence, { ...online, visible: false });
  assert.deepEqual(await api.nearby(), empty);
  await other(presence, online);
  const grant = await api.nearby();
  assert.equal(grant.state, 'found');
  assert.equal(grant.canContact, false);
  await assert.rejects(api.encounter({ action: 'invite', kind: 'voice', matchId: grant.matchId }));
  assert.deepEqual(await other(current), empty);
});

test('P09 关闭接收仍可同频，双端无联系方式，窗口退出、重开、重复回执不串轮', async (t) => {
  const s = await stage(t);
  const { other, api } = s;
  const matchId = await s.pair(false);
  const denied = async () => {
    await assert.rejects(api.encounter({ action: 'invite', kind: 'voice', matchId }));
    await assert.rejects(api.compose({ action: 'prepare', matchId, text: '今天也去书展吗？' }));
  };
  await denied();
  await other(inbox, { enabled: true });
  assert.equal((await api.currentNearby()).canContact, true);
  await other(inbox, { enabled: false });
  assert.equal((await api.currentNearby()).canContact, false);
  assert.equal((await other(current)).matchId, matchId);
  await denied();
  await other(presence, offline);
  assert.deepEqual(await api.currentNearby(), empty);
  assert.deepEqual(await api.nearby(), empty);
  await s.reopen();
  await s.request(1, presence, online, { ok: false });
  assert.deepEqual(await other(current), empty);
  await assert.rejects(api.confirmNearby(matchId));
  const second = await api.nearby();
  assert.notEqual(second.matchId, matchId);
  await api.confirmNearby(second.matchId);
  await api.command(second.matchId, 'discard');
  assert.deepEqual(await other(current), empty);
});

test('P10 私信先确认发送，收下前正文保密，收下后可回复，退出撤销权限', async (t) => {
  const s = await stage(t);
  const { other, api } = s;
  const matchId = await s.pair();
  const text = '嗨，你手里那本书好看吗？';
  const draft = await api.compose({ matchId, action: 'prepare', text });
  const before = await other(chat);
  assert.ok(!before.id);
  const letter = await api.encounter({
    action: 'deliver',
    matchId,
    draftId: draft.draftId,
    clientId: randomUUID(),
    gesture: 'none',
  });
  const incoming = await other(chat);
  assert.equal(incoming.status, 'unread');
  assert.equal(incoming.id, letter.id);
  assert.equal(incoming.mode, 'local');
  assert.ok(!JSON.stringify(incoming).includes(text));
  const response = await other(chat, { action: 'accept', id: letter.id });
  assert.equal(response.messages[0].text, text);
  const reply = '我很喜欢，要一起看看吗？';
  await other(chat, { action: 'send', id: letter.id, text: reply, clientId: randomUUID() });
  assert.equal((await api.encounter()).messages.at(-1).text, reply);
  await other(chat, { action: 'end', id: letter.id });
  await other(
    chat,
    { action: 'send', id: letter.id, text: reply, clientId: randomUUID() },
    { ok: false },
  );
});

test('P11 同意和加入分别授权，双方只各领一次本机许可，挂断后不再有效', async (t) => {
  const s = await stage(t);
  const { other, api } = s;
  const matchId = await s.pair();
  const sent = await api.encounter({ action: 'invite', kind: 'voice', matchId });
  const { id } = sent;
  assert.equal((await other(chat)).status, 'pending');
  await assert.rejects(api.media(id));
  await other(media, { id }, { ok: false });
  assert.equal((await other(chat, { action: 'accept', id })).status, 'accepted');
  assert.deepEqual(await other(media, { id }), { mode: 'local' });
  assert.deepEqual(await api.media(id), { mode: 'local' });
  await assert.rejects(api.media(id));
  await other(media, { id }, { ok: false });
  await api.encounter({ action: 'end', id });
  await assert.rejects(api.media(id));
  await other(media, { id }, { ok: false });
});

test('P11–12 婉拒、撤销接收和终止轮次不会替另一端发信、加入或重连', async (t) => {
  const s = await stage(t);
  const { other, api } = s;
  const matchId = await s.pair();
  const { id } = await api.encounter({ action: 'invite', kind: 'voice', matchId });
  await other(chat);
  await other(chat, { action: 'decline', id });
  await assert.rejects(api.media(id));
  await other(media, { id }, { ok: false });
  assert.deepEqual(await api.currentNearby(), empty);
  await assert.rejects(api.command(matchId, 'discard'), /expired/);
  assert.deepEqual(await other(current), empty);
  const round = await api.nearby();
  const next = await api.confirmNearby(round.matchId);
  assert.equal(next.canContact, true);
  assert.deepEqual(await other(current), next);
  const pending = await api.encounter({ action: 'invite', kind: 'voice', matchId: next.matchId });
  await other(chat);
  await other(inbox, { enabled: false });
  await other(chat, { action: 'accept', id: pending.id }, { ok: false });
  assert.equal((await api.currentNearby()).canContact, false);
  await other(inbox, { enabled: true });
  assert.equal((await other(current)).matchId, next.matchId);
  const retired = await other(chat);
  assert.equal(retired.status, 'ended');
  assert.deepEqual(retired.messages, []);
  await other(chat, { action: 'accept', id: pending.id }, { ok: false });
  await assert.rejects(api.media(pending.id));
});

test('两副眼镜的本机入口拒绝越权和未知资源，普通镜片不接收文件或真实照片', async (t) => {
  const s = await stage(t);
  for (const base of [s.wearer, s.peer]) {
    for (const url of [
      '/.private/v03/',
      '/agent/configuration.js',
      '/scripts/stage/device.mjs',
      whale,
    ]) {
      const r = await fetch(base + url);
      assert.ok(r.status >= 400);
      await r.body?.cancel();
    }
    const foreign = await fetch(base + whale, { headers: { Origin: 'http://localhost:12345' } });
    assert.equal(foreign.status, 403);
    await foreign.body?.cancel();
  }
  for (const path of [
    presence,
    inbox,
    '/api/whale/ingest',
    '/api/nearby/position',
    '/voice/sessions',
  ]) {
    const r = await fetch(s.wearer + path, {
      method: 'POST',
      headers: { Origin: s.wearer, 'X-View': s.session, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(r.status, 404);
    await r.body?.cancel();
  }
  await assert.rejects(s.api.match(Uint8Array.of(255, 216, 0, 255, 217).buffer));
});

test('两端入口限制浏览器来源、嵌套页面、代转请求与本机模式外的操作', async (t) => {
  const s = await stage(t);
  for (const base of [s.wearer, s.peer]) {
    for (const headers of [
      { 'Sec-Fetch-Dest': 'iframe' },
      { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Dest': 'document' },
      { 'X-Forwarded-For': '127.0.0.1' },
      { Authorization: 'invalid' },
    ]) {
      const r = await fetch(base, { headers });
      assert.equal(r.status, 403);
      await r.body?.cancel();
    }
  }
  const post = async (path, body) => {
    const r = await fetch(s.wearer + path, {
      method: 'POST',
      headers: {
        Origin: s.wearer,
        'X-View': s.session,
        'Content-Type': 'application/json',
      },
      body,
    });
    await r.body?.cancel();
    return r.status;
  };
  assert.equal(await post(whale, 'null'), 400);
  assert.equal(await post(whale, '[]'), 400);
  assert.equal(await post(whale, JSON.stringify({ userId: 'x'.repeat(4100) })), 400);
  assert.equal(await post('/api/nearby/match', JSON.stringify({ demoPeer: 'ai' })), 400);
  assert.equal(await post('/api/encounter/clip', '{}'), 404);
  assert.equal((await s.api.profile()).settings.onboarded, false);
});

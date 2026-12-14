import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { startJingyuAgora } from '../server/jingyu-main.mjs';
import { createStageWearable, readStageSignal } from '../server/whale-stage-wearable.mjs';
import { createPublicReplayProfile } from '../server/whale-personal.mjs';
import { makeService } from '../server/service.mjs';
import {
  at,
  chat,
  current,
  find,
  fixture,
  ingest,
  jpeg,
  location,
  photo,
  position,
  profile,
  receiving,
  sandbox,
  token,
} from './jingyu-service-personal-fixture.mjs';
import {
  entry,
  replay,
  windowState,
  presence,
  shared,
  confirm,
  on,
  off,
  stage,
  status,
  invite,
  compose,
  prepare,
  voice,
  empty,
} from './jingyu-service-stage-fixture.mjs';

const account = profile + '/account';
const unavailable = { error: 'settings_unavailable' };
const access = () => ({
  JINGYU_SENDER_TOKEN: token(),
  JINGYU_PEER_TOKEN: token(),
  JINGYU_BIND_LAN: '0',
});
const options = () => ({
  env: access(),
  detector: null,
  now: () => at,
  publicReplay: replay,
  stageWearable: true,
});
const pathFor = (f, role) => join(f.file + '.stage-wearable', role + '.json');

test('R3.20 B01/B06 两个显式开关、独立档案和本机凭据边界，旧模式没有窗口入口', async (t) => {
  for (const patch of [
    { stageWearable: 'true' },
    { stageWearable: 1 },
    { stageWearable: null },
    { publicReplay: undefined },
    { demoPeer: true },
    { env: { JINGYU_SENDER_TOKEN: token() } },
  ])
    await assert.rejects(startJingyuAgora({ ...options(), ...patch }), /invalid_stage_wearable/);
  for (const input of [null, {}, { sender: replay.sender }, { ...replay, peer: [] }])
    await assert.rejects(
      startJingyuAgora({ ...options(), publicReplay: input }),
      /invalid_public_replay/,
    );
  for (const patch of [
    { stageLocal: null },
    { stageLocal: 1 },
    { stageLocal: 'true' },
    { stageWearable: false },
    ...['1', undefined, 'false', ''].map((value) => ({
      env: { ...access(), JINGYU_BIND_LAN: value },
    })),
    ...[
      'AGORA_APP_ID',
      'AGORA_RTM_APP_CERTIFICATE',
      'AGORA_RTC_APP_ID',
      'AGORA_WHIP_BASE_URL',
      'MINIMAX_LLM_API_KEY',
      'GEMINI_API_KEY',
      'OTHER_MODEL_SECRET',
    ].map((key) => ({ env: { ...access(), [key]: token() } })),
  ])
    await assert.rejects(
      startJingyuAgora({ ...options(), stageLocal: true, ...patch }),
      /invalid_stage_local/,
    );

  const build = (patch) =>
    makeService({
      settings: { token: token() },
      peerToken: token(),
      now: () => at,
      whale: createPublicReplayProfile({ now: () => at, days: replay.sender }),
      peerWhale: createPublicReplayProfile({ now: () => at, days: replay.peer }),
      ...patch,
    });
  assert.throws(() => build({ stageWearable: true }), /invalid_stage_wearable/);
  assert.throws(() => build({ stageLocal: true }), /invalid_stage_local/);
  const root = sandbox(t);
  const original = await fixture(t, { real: true, root, publicReplay: replay });
  const old = await original.call(profile, { preference: 'masculine' });
  assert.equal(old.live, null);
  assert.equal('wearable' in old, false);
  await original.call(presence, windowState(), status(404));
  await original.call(confirm, {}, status(404));
  await original.call(shared, undefined, status(405));
  await original.close();
  const next = await stage(t, { ...entry, root });
  assert.equal((await next.call(profile)).settings.onboarded, false);
  await next.setupPair();
  for (const fn of [next.call, next.peer]) {
    assert.deepEqual(await fn(ingest, {}, status(403)), { error: 'ingest_not_allowed' });
    assert.deepEqual(
      await fn(location, { position: position(at), place: '不应记录' }, status(403)),
      { error: 'position_not_allowed' },
    );
    assert.deepEqual(await fn(location, { position: null }), { ok: true });
  }
  await next.close();
  const reopened = await fixture(t, { real: true, root, publicReplay: replay });
  assert.deepEqual(await reopened.call(profile), old);
  assert.equal((await reopened.peer(profile)).settings.onboarded, false);
});

test('R3.20 B03/B05 未开 stageLocal 缺少云端配置时，不能取得建议、发信或伪造通话', async (t) => {
  const f = await stage(t, { ...entry, detector: null });
  const { matchId } = await f.pair();
  assert.equal((await f.call(chat)).mode, 'agora');
  assert.deepEqual(await f.call('/voice/model'), { selected: null, available: [] });
  const ready = await f.call('/api/ready');
  assert.equal(ready.voice, false);
  assert.equal(ready.vision, false);
  assert.equal((await f.call(compose, prepare(matchId))).rating, 'unrated');
  await f.call(compose, { action: 'suggest', matchId }, status(503));
  assert.deepEqual(await f.call(chat, invite(matchId), status(503)), { error: 'rtm_unavailable' });
  assert.equal((await f.peer(chat)).status, 'idle');
  const local = await stage(t, { ...entry, stageLocal: true, detector: null });
  const match = await local.pair();
  assert.equal((await local.call(chat)).mode, 'local');
  assert.equal((await local.call('/api/ready')).voice, false);
  await local.call(voice, {}, { status: 503, headers: { 'X-Jingyu-Moment': match.matchId } });
  await local.call('/dictate/text' + voice, {}, status(503));
});

test('R3.20 B01/B05 首次偏好按值确认，丢回执复读、重复提交、重开及独立手改', async (t) => {
  for (const preference of ['masculine', 'any', 'feminine']) {
    const settings = { ...entry, root: sandbox(t) };
    const f = await stage(t, settings);
    const { call, peer } = f;
    const file = pathFor(f, 'sender');
    const fresh = await call(profile);
    const peerFirst = await peer(profile);
    const stamp = () => statSync(file, { bigint: true }).mtimeNs;
    const start = stamp();
    assert.ok(fresh.wearable && fresh.ready && !fresh.settings.onboarded);
    assert.equal(fresh.settings.preference, null);
    assert.deepEqual(await call(profile), fresh);
    await call(account, { userName: '不应读取' }, status(403));
    await call(profile, { preference: 1 }, status(400));
    await call(profile, { preference: 'any', onboarded: true }, status(400));
    await call(find, {}, status(403));
    await call(voice, {}, status(403));
    await call(photo, jpeg, status(403));
    await peer(receiving, on, status(403));
    await peer(receiving, off);
    assert.equal(stamp(), start);
    const saved = await call(profile, { preference });
    const written = stamp();
    assert.equal(saved.settings.preference, preference);
    assert.equal(saved.settings.onboarded, true);
    assert.equal(
      saved.settings.gender,
      { masculine: 'feminine', feminine: 'masculine', any: null }[preference],
    );
    assert.deepEqual(await call(profile), saved);
    assert.deepEqual(await call(profile, { preference }), saved);
    assert.equal(stamp(), written);
    assert.deepEqual(await peer(profile), peerFirst);
    await f.close();

    const second = await stage(t, settings);
    assert.equal(stamp(), written);
    assert.deepEqual(await second.call(profile), saved);
    assert.equal(
      (await second.call(account, { userName: '关联鲸名' })).settings.userId,
      '关联鲸名',
    );
    const manual = await second.call(profile, {
      userId: '独立鲸名',
      gender: 'other',
      threshold: 70,
      chargeLevel: 'wave',
      impactStyle: 'shy',
    });
    assert.deepEqual(await second.call(account, { userName: '不覆盖' }), manual);
    await second.peer(account, { userName: '不覆盖' }, status(403));
    assert.equal((await second.call(profile, { preference: 'feminine' })).settings.gender, 'other');
    assert.deepEqual(await second.peer(profile), peerFirst);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(file))).sort(), ['settings', 'version']);
    assert.equal(statSync(file).mode & 0o077, 0);
    await second.close();
  }
});

test('R3.20 B01 两个角色写盘中断后保持原值，分角色拒绝迟到请求，损坏或串档不重置', async (t) => {
  const opts = { ...entry, root: sandbox(t) };
  const f = await stage(t, opts);
  for (const [who, other] of [
    ['sender', 'peer'],
    ['peer', 'sender'],
  ]) {
    const file = pathFor(f, who);
    const saved = file + '.prior';
    const call = (body, expected = 200) => f.call(profile, body, { role: who, status: expected });
    const initial = await call();
    const otherProfile = await f.call(profile, undefined, { role: other });
    renameSync(file, saved);
    mkdirSync(file);
    try {
      assert.deepEqual(await call({ preference: 'masculine' }, 503), unavailable);
      assert.deepEqual(await call(), initial);
    } finally {
      rmdirSync(file);
      renameSync(saved, file);
    }
    const late = await f.begin(profile, { preference: 'masculine' }, who);
    const actual = await call({ preference: 'any' });
    assert.deepEqual(await late(409), { error: 'stale_operation' });
    assert.deepEqual(await call(), actual);
    assert.deepEqual(await f.call(profile, undefined, { role: other }), otherProfile);
  }
  const before = await f.begin(profile, { preference: 'masculine' }, 'peer');
  await f.call(profile, { preference: 'feminine' });
  assert.equal((await before(200)).settings.preference, 'masculine');
  await f.close();
  const sender = pathFor(f, 'sender');
  const peer = pathFor(f, 'peer');
  const bytes = readFileSync(sender);
  for (const bad of [readFileSync(peer), Buffer.from('{invalid')]) {
    writeFileSync(sender, bad);
    await assert.rejects(stage(t, opts), /settings_unavailable/);
    assert.deepEqual(readFileSync(sender), bad);
  }
  writeFileSync(sender, bytes);
  const restart = await stage(t, opts);
  assert.equal((await restart.call(profile)).settings.preference, 'feminine');
  assert.equal((await restart.peer(profile)).settings.preference, 'masculine');
  assert.deepEqual(readdirSync(f.file + '.stage-wearable').sort(), ['peer.json', 'sender.json']);
});

test('R3.20 B01 首次成功回执后直接结束隔离进程，下一次启动沿用本人的选择', async (t) => {
  const root = sandbox(t);
  const file = join(root, 'isolated.json');
  const moduleUrl = new URL('../server/jingyu-main.mjs', import.meta.url).href;
  const args = { ...options(), file };
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { startJingyuAgora } from ${JSON.stringify(moduleUrl)};
    const opts = ${JSON.stringify(args)};
    const app = await startJingyuAgora({ ...opts, now: () => ${at} });
    const reply = await fetch(app.origin + '/api/whale', {
      method: 'POST', body: JSON.stringify({ preference: 'any' }),
      headers: { Authorization: 'Bearer ' + opts.env.JINGYU_SENDER_TOKEN, 'Content-Type': 'application/json' }
    });
    process.exit(reply.ok && (await reply.json()).settings.onboarded ? 0 : 1);
  `,
    ],
    { timeout: 10000, env: {} },
  );
  const restarted = await stage(t, { ...entry, root });
  assert.equal((await restarted.call(profile)).settings.preference, 'any');
  assert.equal((await restarted.peer(profile)).settings.preference, null);
  assert.deepEqual(await restarted.peer(shared), empty);
});

test('R3.20 B02/B06 主入口首次读数沿用设备估值，调频复位回到本人区间的上界', async (t) => {
  const f = await stage(t, { ...entry, stageLocal: true });
  const range = ({ portrait: p }) => [p.band.lowHz, p.frequencyHz, p.band.highHz];
  const original = await f.peer(profile);
  assert.deepEqual(range(await f.call(profile)), [51.2, 51.6, 52.6]);
  assert.deepEqual(range(original), [51.2, 52.6, 53.5]);
  await f.setupPair();
  assert.deepEqual(range(await f.peer(profile)), range(original));
  await f.register({ frequencyHz: 51.8 });
  assert.equal((await f.peer(profile)).portrait.frequencyHz, 51.8);
  await f.register({ frequencyHz: null });
  assert.deepEqual((await f.peer(profile)).portrait, original.portrait);
  assert.equal((await f.call(find, {})).state, 'found');
});

test('R3.20 B02 首页、详情和计分直接使用各自设备流，运动时显示脉搏但不作为静息响应', async (t) => {
  const f = await stage(t);
  const streams = ['sender', 'peer'].map((role) => createStageWearable({ role, startAt: at }));
  await f.setupPair();
  for (const delta of [0, 30_000, 70_000, 110_000, 50_000, 86_400_000]) {
    f.tick(delta);
    for (const [i, person] of [f.whale, f.peerWhale].entries()) {
      const stream = streams[i].read(f.now());
      const res = await (i ? f.peer : f.call)(profile);
      assert.equal(res.source, 'public-replay');
      assert.ok(res.wearable && res.ready);
      assert.equal(
        'demoPeer' in res || 'days' in res || 'windows' in res || 'signal' in res,
        false,
      );
      assert.equal(res.portrait.historyHz.length, 30);
      assert.deepEqual(res.portrait, stream.portrait);
      assert.deepEqual(res.live, stream.live);
      assert.equal(res.sampledAt, stream.sampledAt);
      assert.deepEqual(person.signal(), readStageSignal(stream, f.now()));
      assert.deepEqual(person.matchingProfile().signal, person.signal());
      if (delta === 30_000 && i === 0) {
        assert.ok(res.live.steps > 4386);
        assert.equal(person.signal().response, null);
      }
    }
  }
});

test('R3.20 B02 缺任一频率项、过期、乱序、断开与恢复不填值，不撤销已完成偏好', async (t) => {
  let fault;
  const f = await stage(t, {
    transform(sample, role) {
      if (role === 'sender') fault?.(sample);
      return sample;
    },
  });
  await f.setupPair();
  const baseline = await f.call(profile);
  for (const mutate of [
    (s) => {
      delete s.portrait.frequencyHz;
    },
    (s) => {
      delete s.portrait.band.highHz;
    },
    (s) => {
      s.portrait.historyHz.at(-1).lowHz = null;
    },
    (s) => {
      s.portrait.historyHz.at(-1).frequencyHz += 0.5;
    },
    (s) => {
      s.portrait.historyHz.reverse();
    },
    (s) => {
      s.portrait.historyHz.pop();
    },
    (s) => {
      s.days.reverse();
    },
    (s) => {
      s.days.at(-1).at += 86_400_000;
    },
    (s) => {
      s.days.at(-1).steps = -1;
    },
    () => {
      throw Error('device_disconnected');
    },
  ]) {
    fault = mutate;
    const broken = await f.call(profile);
    assert.equal(broken.portrait, null);
    assert.equal(broken.ready, false);
    assert.equal(broken.settings.onboarded, true);
    assert.equal(f.whale.signal(), null);
    assert.deepEqual(await f.call(find, {}), empty);
    assert.equal((await f.call(photo, jpeg)).reason, 'profile_not_ready');
    fault = null;
    assert.deepEqual(await f.call(profile), baseline);
  }
  for (const mutate of [
    (s) => {
      s.sampledAt -= 15_000;
    },
    (s) => {
      s.sampledAt++;
    },
    (s) => {
      s.windows.reverse();
    },
    (s) => {
      s.live.heartRateBpm = 0;
    },
    (s) => {
      s.live.steps = -1;
    },
  ]) {
    fault = mutate;
    const broken = await f.call(profile);
    assert.equal(broken.live, null);
    assert.equal(f.whale.signal().response, null);
    assert.deepEqual(broken.portrait, baseline.portrait);
    assert.equal(broken.ready, true);
    assert.equal(broken.settings.onboarded, true);
  }
  fault = (sample) => {
    sample.windows = sample.windows.slice(-2);
  };
  assert.deepEqual((await f.call(profile)).live, baseline.live);
  assert.equal(f.whale.signal().response, null);
  fault = null;
  assert.deepEqual(await f.call(profile), baseline);
  assert.notEqual(f.whale.signal().response, null);
  assert.deepEqual(await f.call(current), { current: null });
});

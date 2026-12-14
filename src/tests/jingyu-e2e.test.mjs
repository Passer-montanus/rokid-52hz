import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { get } from 'node:http';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { startLocal, startAgoraPeer } from '../mac/host.mjs';
import { createSimulation } from '../mac/simulation.mjs';
import { syntheticShot, syntheticSource } from '../mac/web/scenes.mjs';
import { readBand, readMatch, readProfile, impactIntensity } from '../agent/pages/meet/model.js';
import { photoSize } from '../agent/pages/meet/geometry.js';
import { makeService } from '../server/service.mjs';
import { snapshot, validBody } from '../mac/web/conversation.mjs';

const whale = '/api/whale',
  encounter = '/api/encounter',
  media = encounter + '/media',
  match = '/api/match';
const response = async (origin, path, body, extra = {}) => {
  const binary = body instanceof Uint8Array;
  const result = await fetch(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    body: binary ? body : JSON.stringify(body),
    headers: {
      'x-jingyu-view': '1',
      'content-type': binary ? 'application/octet-stream' : 'application/json',
      ...extra,
    },
    signal: AbortSignal.timeout(4000),
    redirect: 'error',
  });
  assert.equal(result.headers.get('cache-control'), 'no-store');
  return { status: result.status, data: await result.json() };
};
function client(origin) {
  return async (path, body, status = 200, extra) => {
    const res = await response(origin, path, body, extra);
    assert.equal(res.status, status, path);
    return res.data;
  };
}
async function fixture(t, opts = {}) {
  let time = Date.now();
  const now = () => time;
  const app = await startLocal({ now, seed: 'jingyu-demo', recognitionMs: 0, ...opts });
  t.after(async () => {
    await app.close();
    assert.equal(app.listening(), false);
  });
  const sender = client(app.sender),
    peer = client(app.peer);
  assert.deepEqual(await peer(encounter + '/receiving'), { enabled: false });
  assert.deepEqual(await peer(encounter + '/receiving', { enabled: true }), { enabled: true });
  const scan = (scene = 'group', status = 200) => sender(match, syntheticShot(scene), status);
  const invite = async (kind = 'text', round) =>
    sender(encounter, { action: 'invite', kind, matchId: (round ?? (await scan())).matchId });
  return {
    app,
    sender,
    peer,
    scan,
    invite,
    now,
    tick: (n) => {
      time += n;
    },
  };
}

test('4-01 三个随机环回页面固定角色，拒绝跨端来源、伪造角色、探测配置和非合成输入', async (t) => {
  const { app, sender, peer } = await fixture(t);
  assert.equal(new Set([app.url, app.sender, app.peer]).size, 3);
  for (const url of [app.url, app.sender, app.peer]) {
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(![8792, 8793].includes(Number(new URL(url).port)));
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('permissions-policy'), /microphone=\(\)/);
    assert.doesNotMatch(await page.text(), /Bearer|authorization|certificate|@@/i);
    assert.equal((await fetch(url + '/.private/profile.json')).ok, false);
    assert.equal((await fetch(url + '/agora-sdk.js')).ok, false);
  }
  await peer(whale, undefined, 403);
  await peer(encounter, undefined, 403, { origin: app.sender });
  await peer(encounter, undefined, 403, { 'sec-fetch-site': 'same-site' });
  // Browser-compatible fetch owns its Host header. Exercise the server guard
  // through a loopback-only Node request with an explicitly mismatched host.
  const [wrongHost] = await once(
    get(app.sender + whale, { headers: { host: 'not-local.invalid', 'x-jingyu-view': '1' } }),
    'response',
  );
  assert.equal(wrongHost.statusCode, 403);
  wrongHost.resume();
  await sender(encounter + '?role=peer', undefined, 403);
  await sender(match, Uint8Array.from([255, 216, ...Array(20).fill(0)]), 422);
  assert.equal((await sender('/api/ready')).voice, false);
  await peer('/lens-bundle', undefined, 403);
});
test('4-01 首开先保存，三人合成输入仅一框，90 分边界与空景不补位，504 后重试', async (t) => {
  const { sender, scan, now } = await fixture(t);
  const profile = await sender(whale);
  assert.equal(profile.settings.onboarded, false);
  await scan('group', 409);
  assert.deepEqual(photoSize(syntheticShot('group').buffer), { w: 960, h: 540 });
  for (const preference of ['masculine', 'feminine', 'any']) {
    await sender(whale, { preference });
    const found = readMatch(await scan(), now());
    assert.ok(found.boxes.length === 1 && found.score === 96 && found.expiresAt - now() === 90000);
    assert.equal(found.mask.length, 108);
    assert.deepEqual(await scan('empty'), { state: 'empty' });
    assert.equal((await scan('timeout', 504)).error, 'model_timeout');
  }
  assert.deepEqual(await scan('threshold'), { state: 'empty' });
  await sender(whale, { threshold: 89 });
  assert.ok((await scan('threshold')).score === 90);
  await sender(whale, { threshold: 96 });
  assert.deepEqual(await scan(), { state: 'empty' });
  await sender(whale, { threshold: 90 });
  assert.equal((await scan()).state, 'found');
});
test('4-02 文字先拒后收，双方发回可见，重发去重，终态清空，旧轮不能投递', async (t) => {
  const { sender, peer, invite } = await fixture(t);
  await sender(whale, { preference: 'any' });
  const first = await invite();
  const send = { action: 'send', id: first.id, clientId: 'local-1', text: '合成测试文字' };
  const offer = await peer(encounter);
  assert.deepEqual(Object.keys(offer).sort(), [
    'expiresAt',
    'from',
    'id',
    'kind',
    'messages',
    'mode',
    'revision',
    'status',
  ]);
  assert.ok(!offer.messages.length && offer.from === (await sender(whale)).settings.userId);
  await sender(encounter, { action: 'accept', id: first.id }, 403);
  await sender(encounter, send, 403);
  await peer(media, { id: first.id }, 403);
  assert.equal((await peer(encounter, { action: 'decline', id: first.id })).status, 'declined');
  await peer(encounter, { action: 'accept', id: first.id }, 410);
  const { id } = await invite();
  await peer(encounter, { action: 'accept', id });
  await sender(encounter, send, 409);
  await peer(media, { id }, 403);
  await sender(encounter, { ...send, id });
  await sender(encounter, { ...send, id });
  assert.ok((await peer(encounter)).messages.length === 1);
  await peer(encounter, { ...send, id, text: '合成测试回复' });
  const result = await sender(encounter);
  assert.deepEqual(
    result.messages.map((m) => m.from),
    ['sender', 'peer'],
  );
  assert.ok(result.messages[0].text === send.text && result.messages[1].text === '合成测试回复');
  await peer(encounter, { action: 'end', id });
  assert.equal((await sender(encounter)).messages.length, 0);
  await sender(encounter, { ...send, id }, 410);
  const last = await invite();
  await sender(encounter, { action: 'cancel', id: last.id });
  await peer(encounter, { action: 'accept', id: last.id }, 410);
});
test('4-03 拒绝和撤销后不可入房，分别主动获取本机许可，两端挂断均撤销双方权限', async (t) => {
  const { sender, peer, invite } = await fixture(t);
  await sender(whale, { preference: 'feminine' });
  const first = await invite('voice');
  await sender(media, { id: first.id }, 403);
  await peer(media, { id: first.id }, 403);
  await peer(encounter, { action: 'decline', id: first.id });
  await peer(media, { id: first.id }, 403);
  for (const who of [sender, peer]) {
    const { id } = await invite('voice');
    await peer(encounter, { action: 'accept', id });
    await peer(encounter, { action: 'send', id, clientId: 'c', text: '合成' }, 403);
    for (const client of [sender, peer])
      assert.deepEqual(await client(media, { id }), { mode: 'local' });
    const { fields } = await sender(whale + '/status');
    assert.equal(fields.peerMedia.value, 'simulated');
    assert.equal(fields.senderMedia.value, 'simulated');
    assert.equal(fields.heardByWearer.value, 'unknown');
    await who(encounter, { action: 'end', id });
    for (const client of [sender, peer]) {
      await client(media, { id }, 403);
      assert.equal((await client(encounter)).status, 'ended');
    }
  }
});
test('4-04 问答和两种听写无凭据明确不可用，不改变接收端，不绕过文字许可', async (t) => {
  const { sender, peer, scan, invite } = await fixture(t);
  const speak = '/voice/sessions',
    body = { captionMode: 'relay' };
  await sender(speak, body, 403);
  await sender('/dictate/id' + speak, body, 503);
  await sender('/dictate/text' + speak, body, 403);
  await sender(whale, { preference: 'any' });
  const round = await scan();
  const before = await peer(encounter);
  assert.equal((await sender(speak, body, 503)).error, 'voice_unavailable');
  const after = await peer(encounter);
  assert.equal(before.revision, after.revision);
  assert.equal(after.status, 'idle');
  const { id } = await invite('text', round);
  await sender('/dictate/text' + speak, body, 403);
  await peer(encounter, { action: 'accept', id });
  await sender('/dictate/text' + speak, body, 503);
  assert.equal((await peer(encounter)).messages.length, 0);
});
test('4-05 复拍、空景、失败使旧许可失效，30 秒迟到、15 秒静默和 90 秒上限相互独立', async (t) => {
  const { sender, peer, scan, invite, tick } = await fixture(t);
  await sender(whale, { preference: 'any' });
  for (const scenario of ['group', 'empty', 'timeout']) {
    const old = await scan();
    await scan(scenario, scenario === 'timeout' ? 504 : 200);
    await sender(encounter, { action: 'invite', matchId: old.matchId, kind: 'text' }, 410);
  }
  const round = await scan();
  tick(90000);
  await sender(encounter, { action: 'invite', matchId: round.matchId, kind: 'voice' }, 410);
  const late = await invite();
  tick(30000);
  await peer(encounter, { action: 'accept', id: late.id }, 410);
  const absent = await invite('voice');
  await peer(encounter, { action: 'accept', id: absent.id });
  for (let i = 0; i < 3; i++) {
    tick(5000);
    await sender(encounter);
  }
  assert.equal((await peer(encounter)).status, 'expired');
  await peer(media, { id: absent.id }, 403);
  const { id } = await invite('voice');
  await peer(encounter, { action: 'accept', id });
  for (let i = 0; i < 17; i++) {
    tick(5000);
    for (const who of [sender, peer]) assert.equal((await who(encounter)).status, 'accepted');
  }
  tick(5000);
  assert.equal((await peer(encounter)).status, 'expired');
  await sender(media, { id }, 403);
});
test('4-05 关闭幂等、端口释放，未显式配置的声网入口和现场地址均被拒绝', async (t) => {
  const { app } = await fixture(t);
  for (const origin of [
    'http://127.0.0.1:8792',
    'http://127.0.0.1:8793',
    'http://localhost:9988',
    'http://127.0.0.1:8792/',
    'https://invalid.invalid',
    'http://127.0.0.1:8888?secret',
  ]) {
    assert.throws(() => startAgoraPeer({ origin, peerToken: randomBytes(20).toString('hex') }));
  }
  assert.throws(() => startAgoraPeer({ origin: app.peer }));
  await Promise.all([app.close(), app.close()]);
  assert.equal(app.listening(), false);
  for (const url of [app.url, app.sender, app.peer])
    await assert.rejects(fetch(url, { signal: AbortSignal.timeout(750) }));
});
test('4-05 不传 whale 的旧配置仍按原接口响应，无新版分值、匹配许可或邀请', async (t) => {
  const settings = { token: randomBytes(24).toString('hex') };
  const { whale: profile, detector, stylist, profile: base } = createSimulation();
  profile.update({ preference: 'any' });
  const service = makeService({
    settings,
    profile: () => ({ ...profile.matchingProfile(base()), whale: false }),
    detector,
    stylist,
    speechFactory: () => ({ close() {}, sweep() {} }),
  });
  t.after(() => service.close());
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  const old = client('http://127.0.0.1:' + service.server.address().port);
  const auth = { authorization: 'Bearer ' + settings.token };
  const found = await old(match, syntheticShot('group'), 200, auth);
  assert.equal(found.state, 'found');
  assert.ok(!('score' in found || 'matchId' in found || 'expiresAt' in found));
  await old(encounter, undefined, 405, auth);
});
test('4-06 持久档跨日重开保留阈值与偏好，临时 7、14、28 日演示不改原档或邀请时钟', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'jingyu-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'profile.json');
  const date = Date.UTC(2026, 11, 12, 12);
  const day = 86400000;
  const first = await fixture(t, { now: () => date, file });
  const before = await first.sender(whale);
  assert.ok(!before.settings.onboarded && before.portrait.band.days === 7);
  const saved = await first.sender(whale, {
    threshold: 94,
    preference: 'any',
    userId: '模拟长昵称一二三四五六七',
    impactStyle: 'excited',
    chargeLevel: 'surge',
  });
  assert.equal(saved.portrait.band.days, 7);
  await first.app.close();
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const bytes = await readFile(file);
  for (const initialBandDays of [7, 14, 28]) {
    const tmp = await fixture(t, { initialBandDays, now: () => date });
    const raw = await tmp.sender(whale);
    assert.ok(!raw.settings.onboarded);
    const { sample } = readProfile(raw, date);
    assert.ok(sample.band.days === initialBandDays && sample.band.label.includes('–'));
    const updated = await tmp.sender(whale, { preference: 'any' });
    assert.ok(updated.portrait.band.days === initialBandDays);
    assert.equal((await tmp.invite()).expiresAt - date, 30000);
    await tmp.app.close();
  }
  assert.ok(bytes.equals(await readFile(file)));
  for (const days of [0, 1, 7, 21, 30]) {
    const reopened = await fixture(t, { file, now: () => date + days * day });
    const raw = await reopened.sender(whale);
    assert.ok(
      raw.settings.userId === saved.settings.userId &&
        raw.settings.preference === 'any' &&
        raw.settings.threshold === 94 &&
        raw.settings.onboarded &&
        raw.settings.impactStyle === 'excited' &&
        raw.settings.chargeLevel === 'surge',
    );
    assert.equal(readBand(raw.portrait.band).days, Math.min(7 + days, 28));
    await reopened.app.close();
  }
});
test(
  '4-01 / 4-05 一条命令启用临时演示，SIGTERM 退出且只打印本机入口和状态',
  { timeout: 12000 },
  async (t) => {
    const child = spawn(
      process.execPath,
      ['scripts/jingyu.mjs', '--fresh', '--days', '14', '--no-open'],
      { cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    t.after(() => {
      if (child.exitCode === null) child.kill('SIGTERM');
    });
    let out = '',
      err = '';
    child.stderr.setEncoding('utf8').on('data', (line) => {
      err += line;
    });
    const done = once(child, 'close');
    const ready = Promise.withResolvers();
    child.stdout.setEncoding('utf8').on('data', (line) => {
      out += line;
      const url = out.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (url) ready.resolve(url);
    });
    const url = await Promise.race([ready.promise, done.then(() => undefined)]);
    assert.ok(url);
    assert.equal((await fetch(url)).status, 200);
    child.kill('SIGTERM');
    const [code] = await done;
    assert.equal(code, 0);
    assert.ok(out.includes('已关闭') && out.includes('14 天'));
    assert.ok(!/Bearer|token|certificate|authorization|昵称|[a-z0-9_-]{30,}/i.test(out + err));
    await assert.rejects(fetch(url, { signal: AbortSignal.timeout(700) }));
  },
);

test('4-02 双端正文按码点校验，组合表情与整 200 码点可往返，单条无效内容不撤销许可', async (t) => {
  const { sender, peer, invite } = await fixture(t);
  await sender(whale, { preference: 'any' });
  const { id } = await invite();
  await peer(encounter, { action: 'accept', id });
  const valid = ['你好🐳', '我也喜欢👩‍🚀', '鲸'.repeat(197) + '👩‍🚀', '🐳'.repeat(200)];
  for (const [i, text] of valid.entries()) {
    assert.ok(validBody(text));
    const actor = i === 2 ? sender : peer;
    await actor(encounter, { id, action: 'send', text, clientId: 'ok-' + i });
  }
  const original = await sender(encounter);
  const projected = snapshot(original, 'local');
  assert.ok(
    projected.messages.every((m, i) => valid[i] === m.text) && projected.messages.length === 4,
  );
  const invalid = [
    '',
    ' ',
    '\u200d',
    ' \u0301\ufe0f',
    '\u2800\u3164',
    '🐳'.repeat(201),
    '鲸\ud800',
    '\udc00鲸',
    ...[
      0,
      9,
      10,
      13,
      127,
      133,
      0x200b,
      0x200c,
      0x200e,
      0x200f,
      0xfeff,
      ...Array.from({ length: 7 }, (_, i) => 0x2028 + i),
      ...Array.from({ length: 16 }, (_, i) => 0x2060 + i),
    ].map((n) => '测' + String.fromCodePoint(n) + '试'),
  ];
  for (const [i, text] of invalid.entries()) {
    assert.equal(validBody(text), false);
    const rejection = await peer(
      encounter,
      { id, action: 'send', text, clientId: 'bad-' + i },
      400,
    );
    assert.equal(rejection.error, 'invalid_message');
    const frame = snapshot(
      { ...original, messages: [...original.messages, { from: 'sender', clientId: 'bad', text }] },
      'local',
    );
    assert.ok(frame.status === 'accepted' && frame.messages.length === valid.length);
  }
  assert.equal((await peer(encounter)).revision, original.revision);
  await sender(whale, { userId: '鲸👩‍🚀' }, 400);
  await peer(encounter, { action: 'end', id });
});

test(
  '4-01 / 4-06 Finder 在含空格目录独立定位，正常档重开保留，缺依赖或声网参数不执行',
  {
    skip: process.platform !== 'darwin' && 'Finder 入口需 macOS',
    timeout: 18000,
  },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), '鲸遇 临时演示 '));
    const launcher = join(root, 'scripts', '打开鲸遇双端演示.command');
    const profile = join(root, 'mac', '.private', 'profile.json');
    const env = { PATH: process.env.PATH, HOME: root };
    const children = new Set();
    t.after(async () => {
      for (const child of children) if (child.exitCode === null) child.kill('SIGTERM');
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(join(root, 'scripts'));
    await mkdir(join(root, 'mac'));
    // This compatibility check exercises the old two-pane host. The public
    // v0.3 Finder entry and the two independent windows have their own checks.
    await copyFile(
      new URL('../scripts/jingyu.mjs', import.meta.url),
      join(root, 'scripts', 'jingyu.mjs'),
    );
    await copyFile(new URL('./fixtures/打开鲸遇双端演示.command', import.meta.url), launcher);
    // Redirect only the program import. No symlink may alias the test profile.
    await symlink(new URL('../mac/host.mjs', import.meta.url), join(root, 'mac', 'host.mjs'));
    function run(args) {
      const child = spawn(launcher, args, {
        cwd: tmpdir(),
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.add(child);
      let stdout = '',
        stderr = '';
      const done = once(child, 'close').then(([code]) => {
        children.delete(child);
        return code;
      });
      const ready = Promise.withResolvers();
      child.stdout.setEncoding('utf8').on('data', (line) => {
        stdout += line;
        const url = stdout.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
        if (url) ready.resolve(url);
      });
      child.stderr.setEncoding('utf8').on('data', (line) => {
        stderr += line;
      });
      return {
        child,
        done,
        address: Promise.race([ready.promise, done.then(() => null)]),
        missing: () => !stdout && stderr.includes('依赖'),
      };
    }
    const absent = run(['--no-open']);
    assert.equal(await absent.done, 1);
    assert.ok(absent.missing());
    await symlink(new URL('../node_modules/', import.meta.url), join(root, 'node_modules'));
    const disallowed = run(['--agora-peer']);
    assert.equal(await disallowed.done, 1);
    for (const attempt of [1, 2]) {
      const running = run(['--no-open']);
      const url = await running.address;
      assert.ok(url);
      const html = await (await fetch(url)).text();
      const origin = html.match(/id="sender"\s+src="(http:\/\/127\.0\.0\.1:\d+)\/"/)?.[1];
      assert.ok(origin);
      const api = client(origin);
      const state = await api(whale);
      if (attempt === 1) {
        assert.equal(state.settings.onboarded, false);
        await api(whale, { preference: 'any', threshold: 92 });
      } else {
        assert.ok(
          state.settings.onboarded &&
            state.settings.preference === 'any' &&
            state.settings.threshold === 92,
        );
      }
      running.child.kill(attempt === 1 ? 'SIGINT' : 'SIGHUP');
      assert.equal(await running.done, 0);
      assert.equal((await stat(profile)).mode & 0o777, 0o600);
      await assert.rejects(fetch(url, { signal: AbortSignal.timeout(700) }));
    }
  },
);

test('4-10 人群合成连拍各自独立，交叉后旧框可能覆盖别人，换位与低置信度均不自动发邀请', async (t) => {
  const { sender, peer, scan, invite } = await fixture(t);
  await sender(whale, { preference: 'any', threshold: 90 });
  const original = await peer(encounter);
  const left = await scan('near');
  const crossing = await scan('crossing');
  const right = await scan('swapped');
  const contains = ([x, , w], column) => x <= column / 192 && column / 192 < x + w;
  for (const item of [left, crossing, right]) {
    assert.ok(item.score === 96 && item.boxes.length === 1);
    assert.equal(item.lock, 0);
  }
  assert.ok(contains(left.boxes[0], 69) && !contains(left.boxes[0], 123));
  assert.ok(contains(crossing.boxes[0], 86) && !contains(crossing.boxes[0], 106));
  assert.ok(contains(right.boxes[0], 123) && !contains(right.boxes[0], 69));
  // The person who scored 81 now occupies the old winner's column. Measurements
  // from that first still cannot be used as an identity or a routing address.
  const other = (
    await createSimulation({ seed: 'jingyu-demo' }).detector.analyze(syntheticShot('swapped'))
  ).faces[1];
  assert.ok(contains(left.boxes[0], (other.rect[0] + other.rect[2] / 2) * 192));
  assert.ok(new Set([left.matchId, crossing.matchId, right.matchId]).size === 3);
  for (const scene of ['covered', 'departed', 'turned'])
    assert.deepEqual(await scan(scene), { state: 'empty' });
  assert.equal((await peer(encounter)).status, 'idle');
  for (const item of [left, crossing, right])
    await sender(encounter, { action: 'invite', kind: 'text', matchId: item.matchId }, 410);
  const latest = await scan('swapped');
  const illicit = await sender(
    encounter,
    { action: 'invite', matchId: latest.matchId, kind: 'text', target: 'arbitrary' },
    400,
  );
  assert.ok(illicit.error);
  assert.ok(original.status === 'idle' && (await peer(encounter)).status === 'idle');
  const request = await invite('text', latest);
  const received = await peer(encounter);
  assert.equal(received.status, 'pending');
  assert.ok(received.id === request.id && !received.messages.length);
  assert.ok(
    !Object.keys(received).some((key) =>
      /box|score|style|threshold|image|photo|position|mask|matchId/i.test(key),
    ),
  );
});

test('4-09 实际匹配回包的阈值与风格，96/95 和 81/80 同强度，96/85 更强，等分不命中', async (t) => {
  const { sender, peer, scan, invite, now } = await fixture(t);
  const fresh = await sender(whale);
  assert.equal(fresh.settings.impactStyle, 'shy');
  assert.equal((await sender(whale, { impactStyle: 'excited' })).settings.onboarded, false);
  await sender(whale, { impactStyle: 'unknown' }, 400);
  for (const style of ['shy', 'excited']) {
    const strengths = [];
    for (const [scene, threshold, score] of [
      ['group', 95, 96],
      ['margin', 80, 81],
      ['group', 85, 96],
    ]) {
      const { settings } = await sender(whale, {
        preference: 'any',
        threshold,
        impactStyle: style,
      });
      const result = await scan(scene);
      assert.ok(result.score === score && result.appliedThreshold === threshold);
      const lens = readMatch(result, now(), settings);
      assert.ok(lens.score === score && lens.impactStyle === style);
      strengths.push(impactIntensity(lens.score, lens.appliedThreshold));
      const { id } = await invite('text', result);
      const other = await peer(encounter);
      assert.ok(
        !/score|appliedThreshold|impactStyle|intensity|portrait|matchId|shy|excited/i.test(
          JSON.stringify(other),
        ),
      );
      await peer(encounter, { action: 'decline', id });
      await sender(whale, { threshold: score });
      assert.equal((await scan(scene)).state, 'empty');
    }
    assert.ok(strengths[0] === strengths[1] && strengths[0] < strengths[2]);
  }
});
test('4-09 处理期间改设置不会覆盖已冻结的本拍阈值，诊断无分数、阈值和动效', async (t) => {
  const sim = createSimulation({ seed: 'jingyu-demo' });
  const settings = { token: randomBytes(32).toString('hex') };
  const auth = { authorization: 'Bearer ' + settings.token };
  const started = Promise.withResolvers(),
    release = Promise.withResolvers();
  const detector = {
    ...sim.detector,
    async analyze(bytes) {
      started.resolve();
      await release.promise;
      return sim.detector.analyze(bytes);
    },
  };
  const keys = new Set();
  const service = makeService({
    ...sim,
    settings,
    detector,
    peerToken: randomBytes(32).toString('hex'),
    log(_event, detail) {
      for (const key of Object.keys(detail ?? {})) keys.add(key);
    },
  });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  t.after(async () => {
    release.resolve();
    await service.close();
  });
  const request = client('http://127.0.0.1:' + service.server.address().port);
  await request(whale, { preference: 'any', threshold: 95, impactStyle: 'shy' }, 200, auth);
  const waiting = request(match, syntheticShot('group'), 200, auth);
  await Promise.race([started.promise, waiting]);
  await request(whale, { threshold: 97, impactStyle: 'excited' }, 200, auth);
  release.resolve();
  const first = await waiting;
  assert.ok(first.score === 96 && first.appliedThreshold === 95);
  assert.equal((await request(match, syntheticShot('group'), 200, auth)).state, 'empty');
  assert.ok(
    keys.has('detected') &&
      ![...keys].some((key) => /score|threshold|impact|style|text|id|mask|location/i.test(key)),
  );
});

const follow = { 'x-jingyu-follow': '1' };
const track = '/api/track',
  stop = track + '/end';
const position = (matchId, seq) => ({ 'x-jingyu-match': matchId, 'x-jingyu-seq': String(seq) });
test('4-11 合成源只给本轮独立帧。拒权无降级或自动重试，单拍不取动态轨，停后无帧', async () => {
  const control = new AbortController();
  assert.equal(syntheticSource('group', control.signal), null);
  assert.throws(() => syntheticSource('denied', control.signal), /permission/);
  let released = 0;
  const source = syntheticSource('moving', control.signal, { onStop: () => released++ });
  const a = await source.next(control.signal);
  const b = await source.next(control.signal);
  assert.notEqual(a, b);
  assert.notDeepEqual(new Uint8Array(a), new Uint8Array(b));
  assert.deepEqual(photoSize(a), photoSize(b));
  new Uint8Array(a).fill(0);
  assert.deepEqual(new Uint8Array(b), syntheticShot('moving', 1));
  control.abort();
  source.stop();
  await assert.rejects(source.next(control.signal), /cancelled/);
  assert.equal(released, 1);
});

test('4-11 环回代理只准发起方发固定二进制标记，拒绝错序、伪帧和过期许可；正常停摄才能邀请', async (t) => {
  const { sender, peer, tick } = await fixture(t);
  await sender(whale, { preference: 'any' });
  const first = syntheticShot('moving'),
    bytes = syntheticShot('moving', 1);
  await sender(match, first, 400, { 'x-jingyu-follow': 'false' });
  await sender(match, bytes, 422, follow);
  await peer(match, first, 403, follow);
  const result = await sender(match, first, 200, follow);
  assert.equal(result.follow, true);
  const id = result.matchId,
    headers = position(id, 1),
    command = { action: 'invite', kind: 'text', matchId: id };
  await peer(track, bytes, 403, headers);
  await peer(stop, { matchId: id, keep: true }, 403);
  await sender(encounter, command, 410);
  await sender(track, first, 422, headers);
  await sender(track, bytes, 422, position(id, 2));
  await sender(track, syntheticShot('moving', 2), 409, position(id, 2));
  await sender(track, bytes, 400, position('bad/id', 1));
  for (const offset of [0, 12, 16, 30]) {
    const forged = bytes.slice();
    forged[offset] ^= 1;
    await sender(track, forged, 422, headers);
  }
  await sender(track, new Uint8Array(4097), 413, headers);
  tick(200);
  const next = await sender(track, bytes, 200, headers);
  assert.ok(next.state === 'tracking' && next.seq === 1 && next.matchId === id);
  assert.deepEqual(Object.keys(next).sort(), [
    'boxes',
    'h',
    'lock',
    'mask',
    'matchId',
    'seq',
    'state',
    'w',
  ]);
  assert.ok(next.lock === 0 && next.boxes.length === 1 && next.boxes[0][0] !== result.boxes[0][0]);
  await sender(track, bytes, 409, headers);
  assert.deepEqual(await sender(stop, { matchId: id, keep: true }), { ok: true });
  await sender(track, syntheticShot('moving', 2), 410, position(id, 2));
  assert.equal((await peer(encounter)).status, 'idle');
  const pending = await sender(encounter, command);
  await peer(media, { id: pending.id }, 403);
  await peer(encounter, { action: 'accept', id: pending.id });
  assert.equal((await sender(encounter)).status, 'accepted');
  await peer(encounter, { action: 'end', id: pending.id });
  const fresh = await sender(match, first, 200, follow);
  await sender(stop, { matchId: id, keep: false }, 410);
  tick(200);
  assert.equal((await sender(track, bytes, 200, position(fresh.matchId, 1))).state, 'tracking');
  await sender(stop, { matchId: fresh.matchId, keep: false });
  await sender(encounter, { ...command, matchId: fresh.matchId }, 410);
  const abandoned = await sender(match, first, 200, follow);
  tick(90001);
  await sender(stop, { matchId: abandoned.matchId, keep: true }, 410);
  await sender(encounter, { ...command, matchId: abandoned.matchId }, 410);
});

test('4-10 / 4-11 单拍可分离、首帧无标记遮挡和动态失跟分别处理，无补位、续邀或误投送', async (t) => {
  const { sender, peer, tick, scan } = await fixture(t);
  await sender(whale, { preference: 'any' });
  const separate = await scan('crossing');
  assert.ok(separate.state === 'found' && separate.score === 96 && separate.boxes.length === 1);
  const blocked = await sender(match, syntheticShot('ambiguous'), 200, follow);
  assert.deepEqual(blocked, { state: 'empty', reason: 'ambiguous' });
  await sender(encounter, { action: 'invite', kind: 'text', matchId: separate.matchId }, 410);
  assert.deepEqual(await scan('empty'), { state: 'empty' });
  for (const [scene, until] of [
    ['approaching', 7],
    ['obscured', 10],
    ['leaving', 10],
    ['turning', 10],
  ]) {
    const first = await sender(match, syntheticShot(scene), 200, follow);
    assert.ok(first.score === 96 && first.appliedThreshold === 90 && first.follow === true);
    const { matchId } = first;
    for (let seq = 1; seq <= until; seq++) {
      tick(200);
      const result = await sender(track, syntheticShot(scene, seq), 200, position(matchId, seq));
      if (seq < until) {
        assert.ok(result.state === 'tracking' && result.lock === 0 && result.boxes.length === 1);
        assert.ok(!('score' in result || 'appliedThreshold' in result || 'expiresAt' in result));
      } else {
        assert.ok(result.state === 'lost' && result.matchId === matchId && result.seq === seq);
        assert.deepEqual(Object.keys(result).sort(), ['matchId', 'seq', 'state']);
      }
    }
    await sender(stop, { matchId, keep: true }, 410);
    for (const kind of ['text', 'voice'])
      await sender(encounter, { action: 'invite', kind, matchId }, 410);
    assert.equal((await peer(encounter)).status, 'idle');
  }
});

test('4-11 / 4-13 真实服务只给首帧评分，后续 32 帧只用检测模式 2，档位对许可和评分无影响', async (t) => {
  let time = Date.now(),
    grades = 0;
  const now = () => time;
  const sim = createSimulation({ seed: 'jingyu-demo', now });
  const modes = [],
    buffers = [];
  const settings = { token: randomBytes(32).toString('hex') };
  const service = makeService({
    ...sim,
    settings,
    now,
    peerToken: randomBytes(32).toString('hex'),
    detector: {
      ...sim.detector,
      async analyze(bytes, mode) {
        modes.push(mode);
        buffers.push(bytes);
        const frame = await sim.detector.analyze(bytes, mode);
        if (mode === 2) assert.ok(!frame.faces.length && !frame.poses.length);
        return frame;
      },
    },
    stylist: {
      ...sim.stylist,
      analyze(...args) {
        grades++;
        return sim.stylist.analyze(...args);
      },
    },
  });
  service.server.listen(0, '127.0.0.1');
  await once(service.server, 'listening');
  t.after(() => service.close());
  const local = client('http://127.0.0.1:' + service.server.address().port);
  const post = (url, body, headers = {}) =>
    local(url, body, 200, { authorization: 'Bearer ' + settings.token, ...headers });
  await post(whale, { preference: 'any', chargeLevel: 'ripple', threshold: 95 });
  const first = await post(match, syntheticShot('moving'), follow);
  assert.ok(first.score === 96 && first.appliedThreshold === 95 && first.follow === true);
  await post(whale, { threshold: 99, impactStyle: 'excited', chargeLevel: 'surge' });
  const xs = [];
  for (let i = 1; i <= 32; i++) {
    time += 200;
    const result = await post(track, syntheticShot('moving', i), position(first.matchId, i));
    assert.equal(result.state, 'tracking');
    xs.push(result.boxes[0][0]);
  }
  assert.ok(xs[0] < xs[12] && xs[12] > xs[31]);
  assert.equal(grades, 1);
  assert.deepEqual(modes, [undefined, ...Array(32).fill(2)]);
  assert.ok(buffers.every((b) => b.every((x) => !x)));
  await post(stop, { matchId: first.matchId, keep: false });
});

test('4-13 三级心动节奏仅本人可调，非法组合整次拒绝，匹配、许可与同意独立', async (t) => {
  const { sender, peer, scan, invite } = await fixture(t);
  const initial = await sender(whale);
  assert.ok(initial.settings.chargeLevel === 'wave' && !initial.settings.onboarded);
  for (const level of ['ripple', 'wave', 'surge']) {
    const setting = await sender(whale, { chargeLevel: level });
    assert.ok(setting.settings.chargeLevel === level && !setting.settings.onboarded);
  }
  await sender(whale, { threshold: 75, chargeLevel: 'unknown' }, 400);
  const { settings } = await sender(whale);
  assert.ok(settings.chargeLevel === 'surge' && settings.threshold === 90);
  await sender(whale, { preference: 'any', threshold: 95, impactStyle: 'shy' });
  for (const chargeLevel of ['surge', 'ripple', 'wave']) {
    await sender(whale, { chargeLevel });
    const first = await scan();
    assert.ok(first.score === 96 && first.appliedThreshold === 95 && !('chargeLevel' in first));
    const { id } = await invite('voice', first);
    await peer(media, { id }, 403);
    for (const safe of [await peer(encounter), await sender('/api/whale/status')])
      assert.ok(
        !/chargeLevel|ripple|wave|surge|impactStyle|score|threshold/i.test(JSON.stringify(safe)),
      );
    await peer(encounter, { action: 'decline', id });
  }
});

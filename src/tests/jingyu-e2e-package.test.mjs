import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { prepareSender, packSender, senderAgentId } from '../scripts/jingyu-sender.mjs';
import { lensBundle, inboxBundle } from '../mac/ink-source.mjs';

const run = promisify(execFile);
const random = () => randomBytes(24).toString('hex');
const stem = 'http://127.0.0.1:';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), '鲸遇 隔离-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'jingyu.env');
  const sender = random();
  const peer = random();
  const certificate = random();
  const write = (values = {}) =>
    writeFile(
      config,
      Object.entries({
        JINGYU_SENDER_TOKEN: sender,
        JINGYU_PORT: 42568,
        ...values,
      })
        .map(([k, v]) => k + '=' + v)
        .join('\n'),
      { mode: 0o600 },
    );
  await write();
  return { root, config, write, sender, peer, certificate };
}

test('v0.2.4 4-01 USB 接受独立端口和单身份，拒绝现场端口、别名、公网、混合绑定和宽权限', async (t) => {
  const { root, config, sender, write } = await fixture(t);
  const prepare = (origin = stem + 42568) => prepareSender({ root, origin });
  for (const port of [1024, 45678, 65535]) {
    await write({ JINGYU_PORT: port, JINGYU_BIND_LAN: 0 });
    const path = await prepare(stem + port);
    const text = await readFile(join(path, 'configuration.js'), 'utf8');
    const data = JSON.parse(text.trim().slice('export default '.length, -1));
    assert.equal(data.role, 'sender');
    assert.equal(data.synthetic, false);
    assert.ok(data.url === stem + port && data.authorization === 'Bearer ' + sender);
    assert.equal((await stat(join(path, 'configuration.js'))).mode & 0o777, 0o600);
    await rm(path, { recursive: true });
  }
  await write({ JINGYU_PORT: 0 });
  for (const origin of [
    ...[0, 80, 1023, 65536, 8792, 8793, '042568', '42568/', '42568?x', '42568#x'].map(
      (p) => stem + p,
    ),
    'http://localhost:42568',
    'http://127.1:42568',
    'http://127.0.0.2:42568',
    'http://localhost@127.0.0.1:42568',
    'http://[::1]:42568',
    'http://0.0.0.0:42568',
    'http://172.32.0.1:42568',
    'http://192.168.0.1:42568',
    'https://127.0.0.1:42568',
  ])
    await assert.rejects(prepare(origin));
  for (const patch of [
    { JINGYU_PORT: 42569 },
    { JINGYU_PORT: '4.2568e4' },
    { JINGYU_BIND_LAN: 1 },
    { JINGYU_BIND_LAN: 2 },
    { JINGYU_PEER_TOKEN: sender },
    { JINGYU_PEER_TOKEN: 'invalid' },
    { JINGYU_SENDER_TOKEN: 'short' },
    { AGORA_APP_CERTIFICATE: sender },
  ]) {
    await write(patch);
    await assert.rejects(prepare());
  }
  await write();
  await chmod(root, 0o755);
  await assert.rejects(prepare());
  await chmod(root, 0o700);
  await chmod(config, 0o644);
  await assert.rejects(prepare());
  await rm(config);
  await symlink('missing', config);
  await assert.rejects(prepare());
  assert.deepEqual(await readdir(root), ['jingyu.env']);
});

test(
  'v0.2.4 4-01 两次独立 AIX 保持开发身份，核对归档和 CLI 输出，无安装、无旧源码残留',
  { timeout: 60000 },
  async (t) => {
    const { root, write, sender, peer, certificate } = await fixture(t);
    const origin = stem + 42568;
    const built = await packSender({ root, origin });
    const expected = ['CAMERA', 'GEOLOCATION', 'INTERNET', 'RECORD_AUDIO'];
    assert.equal(built.agentId, 'develop.rokid.agent.ce8b1187-083d-471e-988d-9ec9271dd032');
    assert.equal(built.agentName, '鲸遇开发版');
    assert.deepEqual(built.permissions.toSorted(), expected);
    assert.equal((await stat(dirname(built.path))).mode & 0o777, 0o700);
    assert.equal((await stat(built.path)).mode & 0o777, 0o600);
    assert.equal(
      built.sha256,
      createHash('sha256')
        .update(await readFile(built.path))
        .digest('hex'),
    );
    await write({ JINGYU_PEER_TOKEN: peer, AGORA_APP_CERTIFICATE: certificate });
    const { stdout, stderr } = await run(
      process.execPath,
      ['scripts/jingyu-sender.mjs', '--pack', origin, '--root', root],
      { cwd: new URL('../', import.meta.url), env: { HOME: root, TMPDIR: root } },
    );
    assert.ok(stdout.includes(senderAgentId) && !stderr);
    assert.ok([root, sender, peer, certificate].every((s) => !stdout.includes(s)));
    const second = join(root, stdout.match(/jingyu-build-[a-zA-Z0-9]+\/jingyu-v02-sender\.aix/)[0]);
    assert.notEqual(second, built.path);
    const unzip = async (flag, ...names) =>
      (await run('/usr/bin/unzip', [flag, second, ...names], { maxBuffer: 16 * 1024 * 1024 }))
        .stdout;
    const names = await unzip('-Z1');
    for (const path of [
      'pages/meet/index.ink',
      'pages/meet/api.js',
      'workers/transcripts.js',
      'lib/agora-aiui/rtm-vendor.js',
      'configuration.js',
    ])
      assert.ok(names.includes(path));
    assert.doesNotMatch(
      names,
      /inbox|\.env|\.private|\.aix\/|\.log|simulated|demo-speech|server\/|fixtures/i,
    );
    const app = JSON.parse(await unzip('-p', 'app.json'));
    assert.deepEqual(app.permissions.toSorted(), expected);
    assert.deepEqual(app.pages, ['pages/meet/index']);
    assert.equal(app.agentName, built.agentName);
    const manifest = JSON.parse(await unzip('-p', 'META-INF/aix/manifest.json'));
    assert.equal('develop.rokid.agent.' + manifest.agent_id, built.agentId);
    const bytes = await unzip('-p');
    assert.ok(!bytes.includes(peer) && !bytes.includes(certificate));
    assert.ok(bytes.split(sender).length === 2 && bytes.includes('Bearer ' + sender));
    assert.equal(
      (await readdir(root)).filter((name) => name.startsWith('jingyu-sender-')).length,
      0,
    );
    await write({ JINGYU_PORT: 8793 });
    await assert.rejects(packSender({ root, origin }));
    assert.equal((await readdir(root)).length, 3);
  },
);

test('v0.2.4 4-01 模拟收件仅联网，预览隔离真实定位及设备授权', async () => {
  const origin = stem + 42568;
  const inbox = await inboxBundle(origin);
  const preview = await lensBundle(origin, { preview: true });
  const recipient = JSON.parse(inbox['app.json']);
  assert.deepEqual(recipient.permissions, ['INTERNET']);
  assert.deepEqual(recipient.pages, ['pages/inbox/index']);
  assert.ok(
    !Object.keys(inbox).some((p) => /workers|agora|meet\/index|configuration\.env/.test(p)),
  );
  assert.ok(!JSON.parse(preview['app.json']).permissions.includes('GEOLOCATION'));
  for (const files of [inbox, preview]) {
    assert.match(files['configuration.js'], /synthetic["']?:\s*true/);
    assert.doesNotMatch(files['configuration.js'], /Bearer/);
  }
});

test(
  'v0.2.4 R1.3 Studio Wi-Fi 私网 --prepare 与 --pack 都启用本人真实路径，拒绝环回混绑',
  { timeout: 60000 },
  async (t) => {
    const { root, sender, peer, write, certificate } = await fixture(t);
    await write({
      JINGYU_BIND_LAN: 1,
      JINGYU_PEER_TOKEN: peer,
      AGORA_APP_CERTIFICATE: certificate,
      JINGYU_PUBLIC_REPLAY: 1,
    });
    const origin = 'http://192.168.50.20:42568';
    await assert.rejects(packSender({ origin: stem + 42568, root }));
    for (const action of ['--prepare', '--pack']) {
      const { stdout, stderr } = await run(
        process.execPath,
        ['scripts/jingyu-sender.mjs', action, origin, '--root', root],
        { cwd: new URL('../', import.meta.url), env: { HOME: root, TMPDIR: root } },
      );
      assert.ok(
        !stderr && [root, sender, peer, certificate, origin].every((s) => !stdout.includes(s)),
      );
      let directory;
      if (action === '--prepare')
        directory = join(root, stdout.match(/jingyu-sender-[a-zA-Z0-9]+/)[0]);
      else {
        const packed = join(
          root,
          stdout.match(/jingyu-build-[a-zA-Z0-9]+\/jingyu-v02-sender\.aix/)[0],
        );
        directory = join(root, 'verify');
        await run('/usr/bin/unzip', ['-q', packed, '-d', directory]);
      }
      const load = (name) => import(pathToFileURL(join(directory, name)));
      const { default: config } = await load('configuration.js');
      assert.deepEqual(Object.keys(config).sort(), ['authorization', 'role', 'synthetic', 'url']);
      assert.ok(
        config.role === 'sender' &&
          config.synthetic === false &&
          config.url === origin &&
          config.authorization === 'Bearer ' + sender,
      );
      const { createLensApi } = await load('pages/meet/api.js');
      const { createLens } = await load('pages/meet/lens.js');
      const { drawLens } = await load('pages/meet/hud.js');
      assert.ok(typeof createLens === 'function' && typeof drawLens === 'function');
      // AIX may minify quoted strings to template literals. The SDK must
      // remain lazy, without making the simulator resolve a native module.
      const source = await readFile(join(directory, 'pages/meet/api.js'), 'utf8');
      assert.ok(/\bimport\s*\(\s*['"`]open['"`]\s*\)/.test(source));
      assert.ok(source.includes('createOpenAPI') && source.includes('getProfile'));
      for (const partial of [{ synthetic: true }, { role: 'peer' }]) {
        const isolated = createLensApi({ ...config, ...partial });
        assert.equal(isolated.accountName, undefined);
        assert.equal(isolated.syncAccount, undefined);
      }
      const seen = [];
      const fullName = action === '--prepare' ? '甲'.repeat(13) : '甲'.repeat(11) + '👍🏽乙';
      const api = createLensApi(config, async (url, options) => {
        assert.ok(
          options.headers.Authorization === 'Bearer ' + sender && url.startsWith(origin + '/api/'),
        );
        seen.push(new URL(url).pathname);
        if (url.endsWith('/api/whale/account')) {
          assert.equal(options.method, 'POST');
          assert.deepEqual(JSON.parse(options.body), { userName: fullName });
          assert.equal(options.redirect, 'error');
          assert.equal(options.cache, 'no-store');
        }
        return Response.json({ ok: true });
      });
      assert.equal(api.real, true);
      assert.equal(
        await api.accountName(undefined, async () => {
          throw Error('missing_sdk');
        }),
        null,
      );
      const name = await api.accountName(undefined, async () => ({
        createOpenAPI: () => ({
          account: { getProfile: async () => ({ userName: fullName, extra: 'never_forward' }) },
        }),
      }));
      assert.equal(name, fullName);
      await api.syncAccount(name);
      await api.position({ position: null });
      await api.nearby();
      assert.deepEqual(seen, ['/api/whale/account', '/api/nearby/position', '/api/nearby/match']);
    }
  },
);

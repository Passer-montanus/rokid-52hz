import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat, readdir, writeFile, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { tempRoot } from './v03-fixture.mjs';
import { archive, digest, sourceFiles } from '../scripts/archive.mjs';
import { buildDevice, prepareDevice, usbOrigin, token } from '../scripts/stage/device.mjs';
import { stageRelease } from '../scripts/jingyu-sender.mjs';
import { startStage } from '../scripts/stage-v03.mjs';
import { createDetector } from '../server/vision.mjs';

test('AIX 只含一副镜片的授权，应用标识和三项权限稳定，版本与说明一致', async (t) => {
  const root = await tempRoot(t);
  const a = await prepareDevice({ root });
  const secrets = [token(), token()];
  const serviceConfig = join(root, 'services.env');
  await writeFile(
    serviceConfig,
    'AGORA_APP_ID=' + secrets[0] + '\nAGORA_APP_CERTIFICATE=' + secrets[1] + '\n',
    { mode: 0o600 },
  );
  const built = await buildDevice({ root });
  assert.equal(built.agentId, 'develop.rokid.agent.' + stageRelease.identity);
  assert.equal(built.agentName, '鲸遇');
  assert.equal(built.sha256, digest(await readFile(built.path)));
  assert.equal((await stat(built.path)).mode & 0o777, 0o600);
  assert.deepEqual(built.permissions.toSorted(), ['CAMERA', 'INTERNET', 'RECORD_AUDIO']);
  const unzip = (...args) =>
    execFileSync('/usr/bin/unzip', ['-p', built.path, ...args], {
      encoding: 'utf8',
      maxBuffer: 12 * 1024 * 1024,
    });
  const app = JSON.parse(unzip('app.json'));
  assert.deepEqual(app.pages, ['pages/meet/index']);
  assert.equal(JSON.parse(unzip('package.json')).version, '0.3.0');
  assert.match(unzip('AGENTS.md'), /向海|小鲸/);
  assert.doesNotMatch(unzip('AGENTS.md'), /模拟|开发版|公开样本|不限需再确认/);
  const data = unzip();
  for (const key of [...secrets, a.env.JINGYU_PEER_TOKEN]) assert.ok(!data.includes(key));
  const config = unzip('configuration.js');
  assert.ok(config.includes(a.env.JINGYU_SENDER_TOKEN) && config.includes(usbOrigin));
  const lan = await prepareDevice({ root, origin: 'http://192.168.1.20:53203' });
  assert.notEqual(lan.env.JINGYU_SENDER_TOKEN, a.env.JINGYU_SENDER_TOKEN);
  assert.equal(lan.env.JINGYU_BIND_LAN, '1');
  assert.equal((await prepareDevice({ root })).env.JINGYU_BIND_LAN, '0');
  assert.ok(!('AGORA_APP_ID' in (await prepareDevice({ root })).env));
  await chmod(serviceConfig, 0o644);
  await assert.rejects(prepareDevice({ root, cloud: true }), /private_config_required/);
});

test('本机启动不接受公网或混合配置，旧端口、其他角色和云端配置保持隔离', async (t) => {
  const root = await tempRoot(t);
  for (const origin of [
    'http://127.0.0.1:50004',
    'http://127.0.0.1:50005',
    'http://127.0.0.1:8792',
    'http://example.com:53203',
    'http://192.168.1.2:53203/path',
    'http://0.0.0.0:53203',
  ])
    await assert.rejects(prepareDevice({ root, origin }));
  await assert.rejects(startStage({ root, cloud: true }), /usage/);
  await assert.rejects(startStage({ root, device: true, fresh: true }), /usage/);
  await assert.rejects(startStage({ root, origin: usbOrigin }), /usage/);
  assert.deepEqual(await readdir(root), []);
});

test('提交清单能脱离现场配置重建，不收录个人凭据、旧界面、私有授权与外部会话', async (t) => {
  const root = await tempRoot(t);
  const files = await sourceFiles();
  for (const name of [
    '打开鲸遇.command',
    'mac/web/stage-peer.css',
    'agent/pages/meet/index.ink',
    'scripts/stage/ports.mjs',
    'server/whale-stage-wearable.mjs',
    'server/voice/caption-browser.js',
    'native/People.swift',
    'services.example',
    'tests/v03-ink.test.mjs',
  ])
    assert.ok(files.has(name), name);
  for (const name of files.keys())
    assert.doesNotMatch(
      name,
      /\.private|^node_modules|\.aix$|\.env$|\.tap$|^handoff|^review|^baseline|agent\/configuration\.js|agent\/lib\/agora-aiui\/rtm-vendor\.js|pages\/inbox|\.zip$/,
    );
  const pkg = JSON.parse(files.get('package.json'));
  assert.equal(pkg.version, '0.3.0');
  for (const cmd of Object.values(pkg.scripts)) {
    for (const [, name] of cmd.matchAll(/((?:scripts|tests)\/[a-z0-9-]+(?:\.test)?\.mjs)\b/g))
      assert.ok(files.has(name), name);
  }
  assert.deepEqual(JSON.parse(files.get('agent/app.json')).permissions, stageRelease.permissions);
  assert.equal(files.get('agent/AGENTS.md'), files.get('scripts/stage/guide.md'));
  const first = await archive(join(root, 'one.zip'));
  const second = await archive(join(root, 'two.zip'));
  assert.equal(first.sha256, second.sha256);
  assert.equal(first.entries, files.size + 1);
});

test(
  'Mac 设备服务离线预热与重复读字，使用本地字样和空白图，无相机、麦克风或安装操作',
  { timeout: 125000, skip: process.platform !== 'darwin' || !existsSync('/usr/bin/swiftc') },
  async (t) => {
    const root = await tempRoot(t);
    const probe = createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const origin = 'http://127.0.0.1:' + probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    const grant = await prepareDevice({ root, origin });
    const app = await startStage({ device: true, origin, root });
    try {
      assert.equal(app.origin, origin);
      assert.equal(app.wearer, undefined);
      const headers = { Authorization: 'Bearer ' + grant.env.JINGYU_SENDER_TOKEN };
      const ready = async () => (await fetch(origin + '/api/ready', { headers })).json();
      const stop = Date.now() + 23500;
      let result = await ready();
      while (!result.vision && Date.now() < stop) {
        await delay(200);
        result = await ready();
      }
      assert.equal(result.vision, true);
      assert.equal(result.voice, false);
      assert.equal(result.source, 'public-replay');
      const response = await fetch(app.peer);
      assert.ok((await response.text()).includes('data-mode="agora"'));
    } finally {
      await app.close();
    }
    const vision = createDetector(join(grant.folder, 'people'));
    try {
      assert.equal(await vision.warmupText(), true);
      assert.equal((await vision.warmup()).people, 0);
      const blank = Buffer.concat([
        Buffer.from('P6\n640 480\n255\n'),
        Buffer.alloc(640 * 480 * 3, 54),
      ]);
      assert.equal(await vision.readText(blank), '');
      const probe = await vision.analyze(Buffer.from([1]), 33);
      assert.match(probe.lines.join(' '), /2026/);
      assert.equal(await vision.readText(blank), '');
    } finally {
      vision.close();
    }
  },
);

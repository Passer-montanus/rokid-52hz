// Run only the Mac service for the approved private AIX. The user can relaunch
// it without guessing a port or opening a second simulated wearer.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStage } from '../src/scripts/stage-v03.mjs';
import { privateRoot, prepareDevice } from '../src/scripts/stage/device.mjs';
import { readPrivateFile } from '../src/mac/development.mjs';

process.umask(0o077);
const root = await privateRoot();
const path = join(root, 'wifi-session.json');
const build = JSON.parse(await readPrivateFile(join(root, 'studio-release.json'), 1024));
const { ip, port, sha256, file } = build;
const origin = 'http://' + ip + ':' + port;
const command = process.argv[2] ?? '--status';
const message = '鲸遇 v0.3 · ';
const timeout = () => AbortSignal.timeout(3500);
function check(ok, note) {
  if (!ok) throw Error(message + note);
}
async function preflight() {
  const addr = execFileSync('/usr/sbin/ipconfig', ['getifaddr', 'en0'], {
    stdio: ['ignore', 'pipe', 'ignore'],
  })
    .toString()
    .trim();
  check(addr === ip, '当前 Wi-Fi 地址有变，需重打眼镜包。');
  check(
    port === 53203 && /^device-[\d.]+-53203\/jingyu-build-[\w-]+\/Jingyu-[\w.-]+\.aix$/.test(file),
    '构建清单有误。',
  );
  check(
    createHash('sha256')
      .update(await readFile(join(root, file)))
      .digest('hex') === sha256,
    '设备包校验失败。',
  );
  await readPrivateFile(join(root, 'device-' + ip + '-' + port, 'jingyu.env'), 1024);
  const { env } = await prepareDevice({ root, origin, cloud: true });
  const packed = execFileSync('/usr/bin/unzip', ['-p', join(root, file), 'configuration.js'], {
    stdio: ['ignore', 'pipe', 'ignore'],
  }).toString();
  check(
    packed.includes(origin) && packed.includes('Bearer ' + env.JINGYU_SENDER_TOKEN),
    '授权或设备地址已变化，请重新构建并上传专用调试包。',
  );
  return env;
}
function owns(state) {
  if (
    !state ||
    state.origin !== origin ||
    !Number.isSafeInteger(state.pid) ||
    state.pid <= 1 ||
    !/^http:\/\/127\.0\.0\.1:\d{4,5}$/.test(state.peer)
  )
    return false;
  try {
    return [port, Number(new URL(state.peer).port)].every(
      (n) =>
        execFileSync(
          '/usr/sbin/lsof',
          ['-nP', '-a', '-p', String(state.pid), '-iTCP:' + n, '-sTCP:LISTEN', '-t'],
          { stdio: ['ignore', 'pipe', 'ignore'] },
        )
          .toString()
          .trim() === String(state.pid),
    );
  } catch {
    return false;
  }
}
async function info() {
  try {
    return JSON.parse(await readPrivateFile(path, 1024));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
}
async function ready(env, peer) {
  const headers = { Authorization: 'Bearer ' + env.JINGYU_SENDER_TOKEN };
  const visit = async (route) =>
    (await fetch(origin + route, { headers, redirect: 'error', signal: timeout() })).json();
  const health = await visit('/api/ready'),
    models = await visit('/voice/model');
  const target = await fetch(peer, { redirect: 'error', signal: timeout() });
  check(target.ok && (await target.text()).includes('data-mode="agora"'), '对方镜片未就绪。');
  check(
    health.stage === '52hz' &&
      health.ready &&
      health.voice &&
      models.available?.includes('gemini-live') &&
      models.available.includes('minimax') &&
      models.selected,
    '请检查本版服务与语音配置。',
  );
  return { vision: health.vision === true, voice: health.voice, selected: models.selected };
}
async function serve() {
  const env = await preflight();
  const peerPort = Number(process.env.JINGYU_V03_PEER_PORT || 0);
  const stage = await startStage({ root, device: true, cloud: true, origin, peerPort });
  let stopping;
  const stop = () =>
    (stopping ??= (async () => {
      await stage.close();
      if ((await info())?.pid === process.pid) await unlink(path);
    })());
  for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(event, () => void stop());
  try {
    for (let tries = 0; tries < 60; tries++) {
      if ((await ready(env, stage.peer)).vision) {
        await writeFile(
          path,
          JSON.stringify({
            origin,
            pid: process.pid,
            peer: stage.peer,
            textReady: stage.textReady,
          }),
          {
            mode: 0o600,
            flag: 'wx',
          },
        );
        return;
      }
      await delay(200);
    }
    throw Error(message + '识别引擎未能启动。');
  } catch (e) {
    await stop();
    throw e;
  }
}
async function run() {
  if (command === '--serve') return serve();
  check(['--start', '--status', '--stop', '--link'].includes(command), '运行参数无效。');
  let state = await info();
  if (command === '--stop') {
    check(owns(state), '没有找到本版本的运行实例。');
    process.kill(state.pid, 'SIGTERM');
    for (let n = 0; n < 65 && (await info()); n++) await delay(150);
    check(!owns(state), '服务仍在结束通话，请稍后再试。');
    console.log(message + '已停止真机服务。');
    return;
  }
  const env = await preflight();
  if (!owns(state) && command === '--start') {
    // Refuse to displace another listener. Losing this address never binds a fallback.
    const probe = createServer();
    await new Promise((resolve, reject) =>
      probe.once('error', reject).listen(port, '0.0.0.0', () => probe.close(resolve)),
    );
    if (state) await unlink(path);
    const { HOME, PATH, TMPDIR, LANG, USER, JINGYU_V03_PEER_PORT } = process.env;
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--serve'], {
      cwd: fileURLToPath(new URL('../src/', import.meta.url)),
      detached: true,
      stdio: 'ignore',
      env: { HOME, PATH, TMPDIR, LANG, USER, JINGYU_V03_PEER_PORT },
    });
    child.unref();
    for (let n = 0; n < 340; n++) {
      await delay(250);
      state = await info();
      if (state?.pid === child.pid || child.exitCode !== null) break;
    }
  }
  check(owns(state), '请启动配套的真机服务。');
  const health = await ready(env, state.peer);
  check(health.vision, '识别引擎未就绪。');
  if (command === '--link') return console.log(state.peer);
  console.log(message + '真机服务已就绪', origin);
  console.log('对方眼镜', state.peer);
  console.log('取景识别已就绪，语音已配置', health.selected);
  if (state.textReady !== undefined)
    console.log(state.textReady ? '画面读字预热已通过' : '画面读字尚未通过预热');
}
run().catch((e) => {
  console.error(
    e.message?.startsWith(message)
      ? e.message
      : message + '请检查 Wi-Fi、端口、设备包和本版私有配置。',
  );
  process.exitCode = 1;
});

// Independent development entry. Never import the stage launcher or resolve its
// settings. The peer UI may proxy localhost even when LAN access is enabled.
import { readFileSync, lstatSync, mkdirSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { createAgoraTransport } from './encounter-agora.mjs';
import { makeService } from './service.mjs';
import * as profiles from './whale-personal.mjs';
import { createDetector } from './vision.mjs';

const privatePath = (name) => fileURLToPath(new URL('../.private/' + name, import.meta.url));
const localKeys = new Set([
  'JINGYU_SENDER_TOKEN',
  'JINGYU_PEER_TOKEN',
  'JINGYU_PORT',
  'JINGYU_BIND_LAN',
  'JINGYU_NEARBY_RADIUS_METERS',
]);

function profileDirectory(file, source) {
  if (file === undefined) return;
  if (typeof file !== 'string' || !file) throw Error('invalid_development_settings');
  const root = file + '.' + source;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const info = lstatSync(root);
  if (!info.isDirectory() || info.mode & 0o077) throw Error('private_directory_required');
  return root;
}

export async function startJingyuAgora({
  env,
  file,
  publicReplay,
  demoPeer = false,
  stageWearable = false,
  stageLocal = false,
  snapshotOnMatch = false,
  notifications,
  log,
  detector = stageLocal ? null : createDetector(),
  stylist,
  now = Date.now,
  radiusMeters = Number(env?.JINGYU_NEARBY_RADIUS_METERS ?? 100),
} = {}) {
  const token = env?.JINGYU_SENDER_TOKEN,
    peerToken = env?.JINGYU_PEER_TOKEN;
  const port = Number(env?.JINGYU_PORT ?? 0);
  const host = env?.JINGYU_BIND_LAN === '1' ? '0.0.0.0' : '127.0.0.1';
  if (
    typeof token !== 'string' ||
    (peerToken != null && typeof peerToken !== 'string') ||
    token === peerToken ||
    ![token, peerToken].every((v) => v == null || /^[A-Za-z0-9._~-]{24,256}$/.test(v)) ||
    !Number.isFinite(radiusMeters) ||
    radiusMeters <= 0 ||
    !Number.isSafeInteger(port) ||
    (port !== 0 && (port < 1024 || port > 65535)) ||
    [8792, 8793].includes(port)
  )
    throw new Error('invalid_development_settings');
  // Only this explicit option selects replay. A missing optional export must
  // never keep a regular personal service from loading or starting.
  const replay = publicReplay !== undefined;
  // An explicit, minimal loopback configuration is the only way to select
  // the two-operator local transport. Never infer it from absent credentials.
  if (
    typeof stageLocal !== 'boolean' ||
    (stageLocal &&
      (stageWearable !== true ||
        host !== '127.0.0.1' ||
        env.JINGYU_BIND_LAN !== '0' ||
        ![null, Object.prototype].includes(Object.getPrototypeOf(env)) ||
        Reflect.ownKeys(env).some((key) => !localKeys.has(key))))
  )
    throw new TypeError('invalid_stage_local');
  if (stageWearable !== false && (stageWearable !== true || !replay || !peerToken || demoPeer))
    throw new TypeError('invalid_stage_wearable');
  if (demoPeer !== false && (demoPeer !== true || !replay || !peerToken))
    throw new TypeError('invalid_demo_peer');
  const source = replay ? 'public-replay' : 'personal';
  if (replay) {
    if (
      !publicReplay ||
      typeof publicReplay !== 'object' ||
      Array.isArray(publicReplay) ||
      !Object.keys(publicReplay).every((key) => key === 'sender' || key === 'peer') ||
      !Object.hasOwn(publicReplay, 'sender') ||
      !Array.isArray(publicReplay.sender) ||
      (peerToken && !Object.hasOwn(publicReplay, 'peer')) ||
      (Object.hasOwn(publicReplay, 'peer') && !Array.isArray(publicReplay.peer))
    )
      throw new Error('invalid_public_replay');
    if (typeof profiles.createPublicReplayProfile !== 'function')
      throw new Error('public_replay_unavailable');
  }
  // The local lens pair can compare frequencies without an Agora project.
  // A missing transport must never count as a delivery receipt. A partial
  // project configuration still goes through the normal validation.
  const configured = Object.keys(env).some((key) => /^AGORA_(?:(?:RTC|RTM)_)?APP_/.test(key));
  const transport = stageLocal
    ? undefined
    : peerToken && (!stageWearable || configured)
      ? createAgoraTransport({ env, now })
      : null;
  const stage = stageWearable ? await import('./jingyu-stage-device.mjs') : null;
  const startAt = stage && now();
  const directory = profileDirectory(file, stage ? 'stage-wearable' : source);
  const loadProfile = (role) => {
    // The dedicated AI receiver must not even inspect the regular peer file.
    const path =
      demoPeer && role === 'peer' ? undefined : directory && join(directory, role + '.json');
    // A role file must never redirect to another profile or a legacy file.
    const info = path && lstatSync(path, { throwIfNoEntry: false });
    if (info && (!info.isFile() || info.nlink !== 1)) throw Error('settings_unavailable');
    const person = stage
      ? profiles.createStageProfile({
          now,
          file: path,
          days: publicReplay[role],
          device: stage.createStageDevice({ role, now, startAt, lan: host === '0.0.0.0' }),
        })
      : replay
        ? profiles.createPublicReplayProfile({ now, file: path, days: publicReplay[role] })
        : profiles.createPersonalProfile({ now, file: path });
    if (person.snapshot().source !== source) throw Error('profile_source_mismatch');
    return person;
  };
  const whale = loadProfile('sender');
  const peerWhale = peerToken ? loadProfile('peer') : undefined;
  // Cold Vision startup can exceed its first worker deadline. Keep the HTTP
  // listener independent, retry once serially, and never restart after close.
  const hasDetector = typeof detector?.analyze === 'function';
  let ready = hasDetector && !detector.warmup;
  let closed = false;
  async function prime() {
    if (!detector?.warmup) return;
    for (let attempt = 0; attempt < 2 && !closed; attempt++) {
      try {
        await detector.warmup();
        ready = hasDetector && !closed;
        return;
      } catch {
        ready = false;
      }
    }
  }
  const app = makeService({
    settings: { token },
    now,
    log,
    peerToken,
    notifications,
    whale,
    peerWhale,
    demoPeer,
    stageWearable,
    stageLocal,
    snapshotOnMatch,
    radiusMeters,
    memoriesDir: directory && join(directory, 'memories'),
    voiceModelFile: directory && join(directory, 'voice-model.json'),
    visionReady: () => ready,
    transport,
    voiceEnv: stageLocal ? undefined : env,
    detector,
    stylist,
  });
  try {
    app.server.listen(port, host);
    await once(app.server, 'listening');
    void prime();
    // Only supplied by compatibility callers. The personal matcher needs no
    // style classifier and its readiness never gates personal functions.
    if (stylist?.warmup)
      void Promise.resolve()
        .then(() => stylist.warmup())
        .catch(() => {});
    return {
      ...app,
      origin: 'http://127.0.0.1:' + app.server.address().port,
      close() {
        closed = true;
        return app.close();
      },
    };
  } catch {
    await app.close();
    throw new Error('development_start_failed');
  }
}

async function main() {
  if (process.argv.length !== 3 || process.argv[2] !== '--agora')
    throw new Error('explicit_agora_mode_required');
  const config = privatePath('jingyu.env');
  const info = lstatSync(config);
  if (!info.isFile() || info.mode & 0o077) throw new Error('private_config_required');
  const env = parseEnv(readFileSync(config, 'utf8'));
  const app = await startJingyuAgora({ env, file: privatePath('jingyu-profile.json') });
  console.log('鲸遇开发服务已监听', app.origin, '· 声网模式，尚未验证云端连接');
  if (env.JINGYU_BIND_LAN === '1') console.log('已开放局域网监听，仅限隔离测试网络。');
  let closing;
  function stop() {
    closing ??= app.close().catch(() => {
      console.error('未能确认所有声网会话已停止。');
      process.exitCode = 1;
    });
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, stop);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(() => {
    console.error(
      '鲸遇开发服务未启动。请检查 --agora、独立私有配置、档案目录和端口。未切换为模拟。',
    );
    process.exitCode = 1;
  });
}

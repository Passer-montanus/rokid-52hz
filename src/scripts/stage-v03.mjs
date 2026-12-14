import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { startJingyuAgora } from '../server/jingyu-main.mjs';
import { createDetector } from '../server/vision.mjs';
import { createSimulation } from '../mac/simulation.mjs';
import { startStagePeer } from '../mac/stage-peer.mjs';
import { publicSamples } from './live-public.mjs';
import { startWearer } from './stage/view-host.mjs';
import {
  buildDevice,
  compileVision,
  prepareDevice,
  roleDirectory,
  token,
  usbOrigin,
} from './stage/device.mjs';

// There is no automatic cloud fallback. On Mac, a separate top-level peer
// window, its own choices and its current presence are required for pairing.
export async function startStage({
  root,
  fresh = false,
  device = false,
  origin,
  cloud = false,
  peerPort = 0,
} = {}) {
  if ((!device && (origin || cloud)) || (device && fresh)) throw Error('usage');
  const temporary = fresh ? await mkdtemp(join(tmpdir(), 'jingyu-v03-')) : null;
  let service, peer, wearer, detector, closing;
  function close() {
    return (closing ??= (async () => {
      const failed = [];
      for (const item of [wearer, peer, service]) {
        try {
          await item?.close();
        } catch (e) {
          failed.push(e);
        }
      }
      if (!service) detector?.close?.();
      if (temporary) await rm(temporary, { recursive: true, force: true });
      if (failed.length) throw Error('shutdown_failed');
    })());
  }
  try {
    const config = device
      ? await prepareDevice({ root, origin, cloud })
      : {
          folder: temporary ?? (await roleDirectory(root, 'local')),
          env: {
            JINGYU_PORT: '0',
            JINGYU_BIND_LAN: '0',
            JINGYU_SENDER_TOKEN: token(),
            JINGYU_PEER_TOKEN: token(),
          },
        };
    const { env, folder } = config;
    detector = device
      ? createDetector(await compileVision(folder))
      : createSimulation({ recognitionMs: 95 }).detector;
    // Vision may compile its text model on first use. Run it before the
    // camera warmup on the same serial worker, without taking a picture.
    const textReady = device && cloud && (await detector.warmupText());
    service = await startJingyuAgora({
      env,
      detector,
      file: join(folder, 'profile.json'),
      publicReplay: await publicSamples(),
      stageWearable: true,
      stageLocal: !device,
    });
    peer = await startStagePeer({
      origin: service.origin,
      port: peerPort,
      peerToken: env.JINGYU_PEER_TOKEN,
      mode: device ? 'agora' : 'local',
    });
    if (!device)
      wearer = await startWearer({
        origin: service.origin,
        senderToken: env.JINGYU_SENDER_TOKEN,
        peerURL: peer.url,
      });
    return {
      wearer: wearer?.url,
      peer: peer.url,
      origin: config.origin ?? service.origin,
      textReady,
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function main() {
  process.umask(0o077);
  const { values: args } = parseArgs({
    options: {
      fresh: { type: 'boolean' },
      open: { type: 'boolean' },
      origin: { type: 'string' },
      device: { type: 'boolean' },
      pack: { type: 'boolean' },
      cloud: { type: 'boolean' },
      help: { type: 'boolean' },
    },
  });
  if (args.help) {
    console.log(
      'npm start [-- --open] [-- --fresh]\nnpm run pack [-- --origin http://127.0.0.1:53203]\nnpm run device [-- --origin http://127.0.0.1:53203 --cloud]',
    );
    return;
  }
  if (args.pack) {
    if (args.open || args.device || args.fresh || args.cloud) throw Error('usage');
    const built = await buildDevice({ origin: args.origin });
    console.log('鲸遇 0.3.0 · 已通过 AIX 检查', built.path);
    console.log('服务地址', args.origin ?? usbOrigin);
    console.log('SHA-256', built.sha256);
    console.log('仅供本机安装，内含佩戴者授权。请勿上传或转发。');
    return;
  }
  const stage = await startStage(args);
  let stopping;
  function stop() {
    stopping ??= stage.close().catch(() => {
      console.error('未能确认所有服务已停止。');
      process.exitCode = 1;
    });
  }
  for (const event of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(event, stop);
  console.log('鲸遇 52Hz · v0.3.0');
  if (stage.wearer) {
    console.log('我的眼镜', stage.wearer);
    console.log('可从我的眼镜打开对方窗口。两端在本机交互，不采集相机或麦克风。');
  } else {
    console.log('眼镜连接地址', stage.origin);
    if (!stage.origin.startsWith('http://127.0.0.1:'))
      console.log('仅在受信专用网络使用。眼镜服务已监听局域网。');
    console.log(
      args.cloud
        ? '已读取本版服务配置，是否接通以实际回执为准。'
        : '未启用云端服务，无法使用语音或跨设备投递。',
    );
  }
  console.log('对方眼镜', stage.peer);
  console.log('按 Control + C 停止本次运行。');
  if (args.open) {
    const child = spawn('/usr/bin/open', [stage.wearer ?? stage.peer], { stdio: 'ignore' });
    child.on('error', () => console.error('请手动打开上面的眼镜地址。'));
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    const reason = error.message;
    console.error(
      reason === 'sender_check_failed'
        ? '构建未通过，请检查 AIX 依赖、镜片源码和权限清单。'
        : reason === 'usage' || error.code?.startsWith('ERR_PARSE_ARGS')
          ? '参数有误。使用 npm start -- --help 查看命令。'
          : reason === 'development_start_failed'
            ? '端口不可用，请检查本版服务是否已启动。'
            : reason === 'private_config_required'
              ? '私有配置权限不正确。目录应为 700，文件应为 600。'
              : reason === 'services_required' ||
                  (error.code === 'ENOENT' && process.argv.includes('--cloud'))
                ? '启用云端需要单独配置 .private/v03/services.env。'
                : reason === 'isolated_origin_required' || reason === 'legacy_port'
                  ? '请提供独立的本机或内网 HTTP 地址和端口。'
                  : '未能启动鲸遇。请检查 Node.js 版本、依赖、私有配置与本机运行环境。',
    );
    process.exitCode = 1;
  });
}

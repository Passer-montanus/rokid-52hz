import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

async function main() {
  const { values: args } = parseArgs({
    options: {
      'no-open': { type: 'boolean' },
      'agora-peer': { type: 'boolean' },
      fresh: { type: 'boolean' },
      days: { type: 'string' },
    },
  });
  const real = args['agora-peer'];
  if (
    (args.days !== undefined && (!args.fresh || !['7', '14', '28'].includes(args.days))) ||
    (args.fresh && real)
  )
    throw Error('flags');
  const simulation = args.fresh
    ? { initialBandDays: Number(args.days || 7), seed: 'jingyu-demo' }
    : { file: fileURLToPath(new URL('../mac/.private/profile.json', import.meta.url)) };
  const { startLocal, startAgoraPeer } = await import('../mac/host.mjs');
  const app = real
    ? await startAgoraPeer({
        origin: process.env.JINGYU_API_ORIGIN ?? 'http://127.0.0.1:' + process.env.JINGYU_PORT,
        peerToken: process.env.JINGYU_PEER_TOKEN,
      })
    : await startLocal({ ...simulation, inkRoot: process.env.INK_WEB_DIST });
  console.log(real ? '鲸遇 · 声网接收端（需独立授权）' : '鲸遇 · 本机双端模拟（合成取景，不采音）');
  if (!real)
    console.log(
      args.fresh
        ? '临时新档 · 模拟起始 ' + simulation.initialBandDays + ' 天'
        : '独立本机档案 · 设置与积累进度将保留',
    );
  console.log(app.url);
  console.log('Ctrl+C 关闭本次演示。两小时后自动停止。');
  if (!args['no-open'] && process.platform === 'darwin') {
    const child = spawn('/usr/bin/open', [app.url], { stdio: 'ignore' });
    const fallback = () => console.log('请在浏览器打开上方本机地址。');
    child.once('error', fallback);
    child.once('exit', (code) => {
      if (code !== 0) fallback();
    });
  }
  const timer = setTimeout(stop, 2 * 60 * 60 * 1000);
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    try {
      await app.close();
      if (app.listening()) throw Error('close');
      console.log('鲸遇 · 本次演示监听已关闭');
    } catch {
      console.error('演示关闭未确认，请检查本次进程。');
      process.exitCode = 1;
    }
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, stop);
}

main().catch((error) => {
  const missing = ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(error?.code);
  console.error(
    missing
      ? '鲸遇缺少本机依赖。请在本项目 src 中准备依赖后再打开。'
      : process.argv.includes('--agora-peer')
        ? '声网接收端未启动。请检查独立服务、端口和接收端授权。未切换到模拟。'
        : '本机演示未启动。请检查启动参数和独立档案的读写权限。',
  );
  process.exitCode = 1;
});

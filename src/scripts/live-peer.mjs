// Launch only the Mac receiver. Exchange authorization inside the child,
// without giving the receiver the sender token, API keys or app certificate.
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { senderEnvironment, validGrant } from '../mac/development.mjs';
import { personalRoot, replayRoot } from './live-public.mjs';

export function peerEnvironment(env, inherited = process.env) {
  const { JINGYU_PEER_TOKEN, JINGYU_PORT } = env;
  if (
    !validGrant(JINGYU_PEER_TOKEN) ||
    JINGYU_PEER_TOKEN === env.JINGYU_SENDER_TOKEN ||
    !/^[1-9][0-9]{3,4}$/.test(JINGYU_PORT) ||
    Number(JINGYU_PORT) < 1024 ||
    Number(JINGYU_PORT) > 65535 ||
    ['8792', '8793'].includes(JINGYU_PORT)
  )
    throw Error('invalid_peer');
  const { PATH, HOME, TMPDIR } = inherited;
  return { PATH, HOME, TMPDIR, JINGYU_PEER_TOKEN, JINGYU_PORT };
}

async function main() {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !['--personal', '--public-replay'].includes(mode))
    throw Error('flags');
  const cfg = await senderEnvironment(mode === '--public-replay' ? replayRoot : personalRoot);
  const peer = spawn(
    process.execPath,
    [fileURLToPath(new URL('./jingyu.mjs', import.meta.url)), '--agora-peer', '--no-open'],
    { stdio: 'inherit', env: peerEnvironment(cfg) },
  );
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'])
    process.once(signal, () => peer.kill(signal));
  peer.once('error', () => {
    process.exitCode = 1;
  });
  peer.once('exit', (code) => {
    process.exitCode = code ?? 1;
  });
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  main().catch(() => {
    console.error('请检查接收授权，并选择 --personal 或 --public-replay。');
    process.exitCode = 1;
  });

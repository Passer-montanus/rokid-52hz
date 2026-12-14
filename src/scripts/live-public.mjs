// Only the public replay can select these two day series. The two development
// modes use different ports, different grants and independent private roots.
import { createHash, randomBytes } from 'node:crypto';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { privateDirectory, senderEnvironment, validGrant } from '../mac/development.mjs';

export const personalRoot = fileURLToPath(new URL('../.private/', import.meta.url));
export const replayRoot = join(personalRoot, 'public-replay');
const integrity = 'bcd63f9ac28d1f52e5780d1ed6b1ee3d65c2e4e474c9b38c727fde0ab97eae50';

export async function publicSamples() {
  const bytes = await readFile(new URL('../samples/pmdata-public.json', import.meta.url));
  if (createHash('sha256').update(bytes).digest('hex') !== integrity)
    throw Error('public_replay_integrity');
  const { sender, peer } = JSON.parse(bytes);
  return { sender, peer };
}

const selected = ['JINGYU_PORT', 'JINGYU_BIND_LAN', 'JINGYU_SENDER_TOKEN', 'JINGYU_PEER_TOKEN'];
export function replayEnvironment(original, replay) {
  if (
    !Object.keys(replay).every((key) => selected.includes(key)) ||
    !selected.every((key) => !!replay[key]) ||
    !/^[1-9][0-9]{3,4}$/.test(replay.JINGYU_PORT) ||
    Number(replay.JINGYU_PORT) < 1024 ||
    Number(replay.JINGYU_PORT) > 65535 ||
    ['8792', '8793', original.JINGYU_PORT].includes(replay.JINGYU_PORT) ||
    replay.JINGYU_BIND_LAN !== '1' ||
    ![replay.JINGYU_SENDER_TOKEN, replay.JINGYU_PEER_TOKEN].every(validGrant) ||
    new Set([
      original.JINGYU_SENDER_TOKEN,
      original.JINGYU_PEER_TOKEN,
      replay.JINGYU_SENDER_TOKEN,
      replay.JINGYU_PEER_TOKEN,
    ]).size !== 4
  )
    throw Error('replay_isolation_required');
  const env = { ...original, ...replay };
  delete env.JINGYU_API_ORIGIN;
  return env;
}

async function setup() {
  const [option, port] = process.argv.slice(2);
  if (option !== '--init' || process.argv.length !== 4) throw Error('usage');
  const original = await senderEnvironment(personalRoot);
  const grant = () => randomBytes(32).toString('base64url');
  const settings = {
    JINGYU_PORT: port,
    JINGYU_BIND_LAN: '1',
    JINGYU_SENDER_TOKEN: grant(),
    JINGYU_PEER_TOKEN: grant(),
  };
  replayEnvironment(original, settings);
  await publicSamples();
  await mkdir(replayRoot, { mode: 0o700, recursive: true });
  await privateDirectory(replayRoot);
  await writeFile(
    join(replayRoot, 'jingyu.env'),
    selected.map((k) => k + '=' + settings[k] + '\n').join(''),
    { mode: 0o600, flag: 'wx' },
  );
  console.log('公开样本调试授权已建立。未修改本人档案或原有授权。');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  setup().catch(() => {
    console.error('未初始化。请指定 --init 和独立端口。已有授权不会被覆盖。');
    process.exitCode = 1;
  });

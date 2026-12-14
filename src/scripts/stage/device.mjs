// Private, per-origin development grants. The resulting AIX belongs on the
// owner's Mac, never in the source archive. Packing does not start a service.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, writeFile, rm, rename, chmod } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify, parseEnv } from 'node:util';
import {
  developmentOrigin,
  privateDirectory,
  readPrivateFile,
  senderEnvironment,
  validGrant,
} from '../../mac/development.mjs';
import { packSender } from '../jingyu-sender.mjs';

const exec = promisify(execFile);
export const base = fileURLToPath(new URL('../../.private/', import.meta.url));
export const usbOrigin = 'http://127.0.0.1:53203';
export const token = () => randomBytes(32).toString('base64url');

async function directory(path) {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  await privateDirectory(path);
  return path;
}
export async function privateRoot(root) {
  if (root !== undefined) {
    await privateDirectory(resolve(root));
    return resolve(root);
  }
  return directory(join(await directory(base), 'v03'));
}
export async function roleDirectory(root, name) {
  return directory(join(await privateRoot(root), name));
}
export async function prepareDevice({ root, origin = usbOrigin, cloud = false } = {}) {
  const { usb, port } = developmentOrigin(origin, { allowLan: true });
  if ([50004, 50005].includes(port)) throw Error('legacy_port');
  const home = await privateRoot(root);
  const folder = await roleDirectory(home, 'device-' + new URL(origin).hostname + '-' + port);
  const binding = usb ? '0' : '1';
  const path = join(folder, 'jingyu.env');
  try {
    await writeFile(
      path,
      [
        'JINGYU_PORT=' + port,
        'JINGYU_BIND_LAN=' + binding,
        'JINGYU_SENDER_TOKEN=' + token(),
        'JINGYU_PEER_TOKEN=' + token(),
        '',
      ].join('\n'),
      { flag: 'wx', mode: 0o600 },
    );
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const role = await senderEnvironment(folder);
  if (
    Object.keys(role).length !== 4 ||
    role.JINGYU_PORT !== String(port) ||
    role.JINGYU_BIND_LAN !== binding ||
    !validGrant(role.JINGYU_SENDER_TOKEN) ||
    !validGrant(role.JINGYU_PEER_TOKEN) ||
    role.JINGYU_SENDER_TOKEN === role.JINGYU_PEER_TOKEN
  )
    throw Error('invalid_role_config');
  if (!cloud) return { env: role, folder, origin };
  // No credentials are inherited from the shell, a previous release or the
  // local rehearsal. Only the explicit device command can read this file.
  const values = parseEnv(await readPrivateFile(join(home, 'services.env'), 65536));
  if (
    Object.keys(values).some((key) => key.startsWith('JINGYU_')) ||
    (!values.AGORA_APP_ID && !(values.AGORA_RTM_APP_ID && values.AGORA_RTC_APP_ID))
  )
    throw Error('services_required');
  const env = { ...Object.fromEntries(Object.entries(values).filter(([, v]) => v)), ...role };
  return { env, folder, origin };
}
export async function buildDevice(options = {}) {
  const { folder, origin } = await prepareDevice({ ...options, cloud: false });
  return packSender({ root: folder, origin, release: true });
}
export async function compileVision(folder) {
  await privateDirectory(folder);
  const build = await mkdtemp(join(folder, 'swift-'));
  try {
    const path = join(build, 'people');
    const source = fileURLToPath(new URL('../../native/People.swift', import.meta.url));
    await exec('/usr/bin/swiftc', ['-O', source, '-o', path], { timeout: 180000 });
    await chmod(path, 0o700);
    const binary = join(folder, 'people');
    await rename(path, binary);
    return binary;
  } finally {
    await rm(build, { recursive: true, force: true });
  }
}

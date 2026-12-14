import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { join } from 'node:path';
import { parseEnv } from 'node:util';

export function developmentOrigin(value, { allowLan = false } = {}) {
  const url = new URL(value);
  const [a, b] = url.hostname.split('.').map(Number);
  const lan = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  const usb = url.hostname === '127.0.0.1';
  const port = Number(url.port);
  if (
    url.origin !== value ||
    url.protocol !== 'http:' ||
    !isIPv4(url.hostname) ||
    !(usb || (allowLan && lan)) ||
    port < 1024 ||
    [8792, 8793].includes(port)
  )
    throw Error('isolated_origin_required');
  return { usb, port };
}

export function validGrant(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._~-]{24,256}$/.test(value);
}

export function localSender(env) {
  const token = env.JINGYU_SENDER_TOKEN;
  const origin = env.JINGYU_API_ORIGIN ?? 'http://127.0.0.1:' + env.JINGYU_PORT;
  const { port } = developmentOrigin(origin);
  if (
    !validGrant(token) ||
    env.JINGYU_PEER_TOKEN === env.JINGYU_SENDER_TOKEN ||
    (env.JINGYU_PORT && env.JINGYU_PORT !== '0' && String(port) !== env.JINGYU_PORT)
  )
    throw Error('isolated_role_required');
  return { origin, token };
}

function requirePrivate(attr, directory) {
  if (
    !(directory ? attr.isDirectory() : attr.isFile() && attr.nlink === 1) ||
    attr.mode & 0o077 ||
    (process.getuid && attr.uid !== process.getuid())
  )
    throw Error('private_config_required');
}

export async function privateDirectory(path) {
  requirePrivate(await lstat(path), true);
}

export async function readPrivateFile(file, limit) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const attr = await handle.stat();
    requirePrivate(attr, false);
    if (attr.size > limit) throw Error('file_too_large');
    const bytes = Buffer.alloc(attr.size + 1);
    try {
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
        if (!bytesRead) {
          if (offset !== attr.size) throw Error('file_changed');
          return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, offset));
        }
        offset += bytesRead;
      }
      throw Error('file_changed');
    } finally {
      bytes.fill(0);
    }
  } finally {
    await handle.close();
  }
}

export async function senderEnvironment(root) {
  await privateDirectory(root);
  return parseEnv(await readPrivateFile(join(root, 'jingyu.env'), 65536));
}

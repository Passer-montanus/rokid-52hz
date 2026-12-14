// Offline preparation only. This script cannot start a service, install an
// agent, connect to a device, or write to the shared agent source tree.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { developmentOrigin, senderEnvironment, validGrant } from '../mac/development.mjs';
import { lensBundle, senderName, senderPermissions } from '../mac/ink-source.mjs';
import { rtmVendorSource } from './rtm-vendor.js';

const privateRoot = fileURLToPath(new URL('../.private/', import.meta.url));
const aix = fileURLToPath(new URL('../node_modules/.bin/aix', import.meta.url));
const execute = promisify(execFile);
const identity = 'ce8b1187-083d-471e-988d-9ec9271dd032';
export const senderAgentId = 'develop.rokid.agent.' + identity;
// Keep the legacy development identity available to its regression suite.
// The submission uses its own stable identity so both builds can coexist.
const legacy = {
  identity,
  name: senderName,
  permissions: senderPermissions,
  archive: 'jingyu-v02-sender.aix',
};
export const stageRelease = Object.freeze({
  identity: 'b4711fc1-d669-4c33-be98-14038c02ca45',
  name: '鲸遇',
  version: '0.3.0',
  archive: 'jingyu-v03-sender.aix',
  permissions: Object.freeze(['CAMERA', 'INTERNET', 'RECORD_AUDIO']),
});

// Only follow relative imports inside the reviewed directories. A stray file
// (e.g. a local debug configuration) must never join a device package.
function runtime(files) {
  const paths = new Set([
    'AGENTS.md',
    'app.js',
    'app.json',
    'package.json',
    'configuration.js',
    'pages/meet/index.ink',
    'workers/transcripts.js',
    'lib/agora-aiui/LICENSE',
  ]);
  for (const name of paths) {
    const source = files[name];
    if (!source) throw Error('missing_sender_source');
    if (!/\.(?:js|ink)$/.test(name)) continue;
    const imports = /\b(?:from\s*|import\s*(?:\(\s*)?)['"](\.{1,2}\/[^'"]+)['"]/g;
    for (const [, specifier] of source.matchAll(imports)) {
      const path = posix.join(posix.dirname(name), specifier);
      paths.add(posix.extname(path) ? path : path + '.js');
    }
  }
  return Object.fromEntries([...paths].map((path) => [path, files[path]]));
}

async function stage({ origin, root, release = false }) {
  const edition = release === true ? stageRelease : legacy;
  const { usb, port } = developmentOrigin(origin, { allowLan: true });
  const env = await senderEnvironment(root);
  const token = env.JINGYU_SENDER_TOKEN;
  const peer = env.JINGYU_PEER_TOKEN;
  if (
    !(usb ? [undefined, '0'].includes(env.JINGYU_BIND_LAN) : env.JINGYU_BIND_LAN === '1') ||
    ![undefined, '0', String(port)].includes(env.JINGYU_PORT) ||
    !validGrant(token) ||
    ((!usb || peer !== undefined) && !validGrant(peer)) ||
    token === peer
  )
    throw Error('isolated_sender_required');

  const sources = await lensBundle(origin, { device: true });
  if (edition === stageRelease) {
    const app = JSON.parse(sources['app.json']);
    Object.assign(app, {
      agentName: edition.name,
      agentDesc: '鲸遇，向海而歌，寻找同频。',
      agentPrompt: '当用户说“打开鲸遇”或“打开五十二赫兹”时，启动鲸遇。',
      permissions: edition.permissions,
    });
    sources['app.json'] = JSON.stringify(app);
    sources['package.json'] = JSON.stringify({
      name: 'jingyu-v03-sender',
      version: edition.version,
      private: true,
      type: 'module',
    });
    sources['AGENTS.md'] = await readFile(new URL('./stage/guide.md', import.meta.url), 'utf8');
  }
  // Both routes must enter the real lens path. Only Ink Web uses synthetic input.
  const config = {
    url: origin,
    authorization: 'Bearer ' + token,
    role: 'sender',
    synthetic: false,
  };
  sources['configuration.js'] = 'export default ' + JSON.stringify(config) + ';\n';
  sources['lib/agora-aiui/rtm-vendor.js'] = await rtmVendorSource();
  sources['lib/agora-aiui/LICENSE'] = await readFile(
    new URL('../agent/lib/agora-aiui/LICENSE', import.meta.url),
    'utf8',
  );
  const files = runtime(sources);
  const forbidden = Object.entries(env)
    .filter(
      ([name, value]) =>
        name !== 'JINGYU_SENDER_TOKEN' &&
        /TOKEN|KEY|CERTIFICATE|SECRET|APP_ID/.test(name) &&
        value.length >= 12,
    )
    .map(([, value]) => value);
  const output = await mkdtemp(join(root, 'jingyu-sender-'));
  try {
    for (const [path, source] of Object.entries({
      ...files,
      '.aix/agent-id': edition.identity + '\n',
    })) {
      if (
        forbidden.some((value) => source.includes(value)) ||
        (path !== 'configuration.js' && source.includes(token))
      )
        throw Error('unsafe_sender_source');
      const dest = join(output, path);
      await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      await writeFile(dest, source, { flag: 'wx', mode: 0o600 });
    }
    return { output, files: Object.keys(files), token, forbidden, edition };
  } catch (error) {
    await rm(output, { recursive: true, force: true });
    throw error;
  }
}

export async function prepareSender({ origin, root = privateRoot }) {
  return (await stage({ origin, root: resolve(root) })).output;
}

async function checkArchive({ origin, output, files, token, forbidden, directory, edition }) {
  const { archive, identity, name, permissions: expectedPermissions } = edition;
  // AIX and unzip inherit no credentials, service environment, or user HOME.
  const run = async (command, args) => {
    const { stdout } = await execute(command, args, {
      cwd: directory,
      env: { HOME: directory, TMPDIR: directory, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 60000,
      maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  };
  const cli = (...args) => run(process.execPath, [aix, ...args]);
  const unzip = (...args) => run('/usr/bin/unzip', args);
  await cli('check', output, '--format', 'json');
  await cli('pack', output, '-o', archive, '-O');
  const path = join(directory, archive);
  await chmod(path, 0o600);
  const show = JSON.parse(await cli('show', archive, '--compact'));
  const names = (await unzip('-Z1', archive)).trim().split('\n');
  const expected = new Set([...files, 'VERSION', 'META-INF/aix/manifest.json']);
  if (expected.size !== names.length || names.some((name) => !expected.delete(name)))
    throw Error('unexpected_sender_files');
  const manifest = JSON.parse(await unzip('-p', archive, 'META-INF/aix/manifest.json'));
  const app = JSON.parse(await unzip('-p', archive, 'app.json'));
  const configuration = await unzip('-p', archive, 'configuration.js');
  const all = await unzip('-p', archive);
  const permissions = (values) =>
    Array.isArray(values) && [...values].sort().join() === [...expectedPermissions].sort().join();
  if (
    show.agentId !== 'develop.rokid.agent.' + identity ||
    show.agentName !== name ||
    manifest.agent_id !== identity ||
    app.agentName !== name ||
    !permissions(show.permissions) ||
    !permissions(app.permissions) ||
    app.pages?.length !== 1 ||
    app.pages[0] !== 'pages/meet/index' ||
    !configuration.includes('Bearer ' + token) ||
    !configuration.includes(origin) ||
    all.split(token).length !== 2 ||
    forbidden.some((value) => all.includes(value))
  )
    throw Error('invalid_sender_archive');
  return {
    path,
    agentId: show.agentId,
    agentName: show.agentName,
    permissions: show.permissions,
    sha256: createHash('sha256')
      .update(await readFile(path))
      .digest('hex'),
    entries: names.length,
  };
}

export async function packSender({ origin, root, release = false }) {
  if (!root) throw Error('private_directory_required');
  root = resolve(root);
  const staging = await stage({ origin, root, release });
  let directory;
  try {
    directory = await mkdtemp(join(root, 'jingyu-build-'));
    return await checkArchive({ ...staging, origin, directory });
  } catch {
    if (directory) await rm(directory, { recursive: true, force: true });
    throw Error('sender_check_failed');
  } finally {
    await rm(staging.output, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.umask(0o077);
  try {
    const { values } = parseArgs({
      options: { prepare: { type: 'string' }, pack: { type: 'string' }, root: { type: 'string' } },
    });
    if (!!values.prepare === !!values.pack) throw Error('explicit_mode_required');
    if (values.pack) {
      const result = await packSender({ origin: values.pack, root: values.root });
      console.log('已通过 AIX 检查。私有目录内生成', relative(values.root, result.path));
      console.log(result.agentName, result.agentId, result.permissions.join(' / '));
      console.log('SHA-256', result.sha256);
    } else {
      const output = await prepareSender({ origin: values.prepare, root: values.root });
      console.log('私有目录内已准备发起端源码', basename(output));
    }
    console.log('未安装或连接设备。测试结束后请撤销本次授权并移除私有副本。');
  } catch (error) {
    console.error(
      error.message === 'sender_check_failed'
        ? '构建未通过。请核对本机 AIX 依赖、镜片源码和包清单。'
        : '未构建发起端。请检查 --pack 或 --prepare、地址、--root 私有目录和 jingyu.env。',
    );
    process.exitCode = 1;
  }
}

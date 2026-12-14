// Build a redistributable source tree from the v0.3 entry points. Do not
// traverse .private, user home directories, the ancestor release, or caches.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstat, readFile, readdir, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, extname, join, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stageRelease } from './jingyu-sender.mjs';
const root = fileURLToPath(new URL('../', import.meta.url));
const fixed = [
  '.gitignore',
  '.prettierrc.json',
  'README.md',
  '鲸遇使用说明.md',
  'LICENSE',
  'package.json',
  'package-lock.json',
  'services.example',
  '打开鲸遇.command',
  'tests/lens-r320.test.mjs',
  'agent/AGENTS.md',
  'agent/app.json',
  'agent/app.js',
  'agent/package.json',
  'agent/lib/agora-aiui/LICENSE',
  'agent/pages/meet/index.ink',
  'agent/workers/transcripts.js',
  'native/People.swift',
  'native/transcribe.py',
  'samples/pmdata-public.json',
  'scripts/archive.mjs',
  'scripts/stage-v03.mjs',
  'scripts/stage/guide.md',
  'scripts/stage/view.mjs',
  'scripts/stage/view.css',
  'scripts/stage/view.html',
  'scripts/live-install-asr.sh',
  'mac/web/stage-peer.mjs',
  'mac/web/stage-peer.css',
  'mac/web/stage-peer.html',
];
const reject =
  /Bearer [a-zA-Z0-9._~-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|\/Users\/[^/\n]+\/|^\s*(?:\w+_(?:API_KEY|APP_ID|APP_CERTIFICATE|SECRET|TOKEN))=[a-zA-Z0-9_\-]{12,}|t3-thread:\/\//m;
const names = /^(?:[a-zA-Z0-9._-]+|鲸遇使用说明\.md|打开鲸遇\.command)$/;
const invalid = /^(?:node_modules|\.private|\.git|\.env.*|\.aix|configuration\.js|rtm-vendor\.js)$/;
const json = (data) => JSON.stringify(data, null, 2) + '\n';
export const digest = (data) => createHash('sha256').update(data).digest('hex');
export async function sourceFiles() {
  const selection = new Set(fixed);
  // The caption adapter reads these modules dynamically by name.
  const providers = [
    'agora',
    'errors',
    'http-backend',
    'index',
    'local-tools',
    'rtm-environment',
    'rtm-transcripts',
    'session',
    'tool-schema',
    'transcript-channel',
    'transcripts',
    'voice',
    'worker',
  ];
  for (const module of providers) selection.add('agent/lib/agora-aiui/' + module + '.js');
  for (const file of await readdir(join(root, 'tests')))
    if (
      /^(?:v03-[a-z0-9-]+|(?:lens|mac|jingyu-service|whale)-stage(?:-[a-z0-9-]+)?)(?:\.test)?\.mjs$/.test(
        file,
      )
    )
      selection.add('tests/' + file);
  const result = new Map();
  const verified = new Set();
  async function checked(name) {
    if (
      name
        .split('/')
        .some(
          (part) =>
            !names.test(part) ||
            (invalid.test(part) && name !== 'scripts/rtm-vendor.js') ||
            part === '.' ||
            part === '..',
        )
    )
      throw Error('未允许的归档路径 ' + name);
    let folder = root;
    for (const part of name.split('/').slice(0, -1)) {
      folder = join(folder, part);
      if (verified.has(folder)) continue;
      if (!(await lstat(folder)).isDirectory()) throw Error('归档目录包含链接');
      verified.add(folder);
    }
    const path = join(root, name),
      info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || info.size > 3 * 1024 * 1024)
      throw Error('异常源文件 ' + name);
    return new TextDecoder('utf-8', { fatal: true }).decode(await readFile(path));
  }
  for (const name of selection) {
    let source = await checked(name === 'agent/AGENTS.md' ? 'scripts/stage/guide.md' : name);
    if (name === 'package.json') {
      const pkg = JSON.parse(source);
      const scripts = Object.fromEntries(
        ['start', 'v03', 'device', 'pack', 'archive', 'test:v03', 'test:ink', 'check'].map((k) => [
          k,
          pkg.scripts[k],
        ]),
      );
      scripts.test = 'node --test --test-concurrency=3 tests/*.test.mjs';
      scripts['test:v03'] = scripts.test;
      pkg.scripts = scripts;
      source = json(pkg);
    }
    if (name === 'agent/app.json')
      source = json({
        agentName: stageRelease.name,
        agentDesc: '鲸遇，向海而歌，寻找同频。',
        agentPrompt: '当用户说“打开鲸遇”或“打开五十二赫兹”时，启动鲸遇。',
        pages: ['pages/meet/index'],
        permissions: stageRelease.permissions,
        lifetime: 'scene',
      });
    if (name === 'agent/package.json')
      source = json({
        name: 'jingyu-v03-sender',
        version: stageRelease.version,
        private: true,
        type: 'module',
      });
    if (reject.test(source) || source.includes('\0')) throw Error('需检查源文件的隐私内容 ' + name);
    if (['.js', '.mjs', '.ink'].includes(extname(name))) {
      const imports = /\b(?:from\s*|import\s*(?:\(\s*)?)['"](\.{1,2}\/[^'"]+\.(?:js|mjs|ink))['"]/g;
      for (const [, spec] of source.matchAll(imports)) {
        // The packer contains a literal import inside the generated SDK wrapper.
        const path =
          name === 'scripts/rtm-vendor.js' && spec === './rtm-environment.js'
            ? 'agent/lib/agora-aiui/rtm-environment.js'
            : posix.join(posix.dirname(name), spec);
        if (path === 'agent/configuration.js' || path === 'agent/lib/agora-aiui/rtm-vendor.js')
          continue;
        if (!/^(?:agent|mac|native|server|scripts|tests|lens-preview)\//.test(path))
          throw Error('外部依赖 ' + name);
        selection.add(path);
      }
    }
    result.set(name, source);
  }
  const list = [...result.keys()].sort();
  if (
    list.some(
      (name) =>
        name.endsWith('.aix') ||
        name.includes('handoff/') ||
        name.match(/(?:^|\/)\.private\/|\.env$/),
    )
  )
    throw Error('禁止归档私有文件');
  return new Map(list.map((name) => [name, result.get(name)]));
}
export async function archive(output) {
  if (!output.endsWith('.zip')) throw Error('输出文件必须为 zip');
  output = resolve(output);
  const files = await sourceFiles();
  const manifest =
    [...files].map(([name, source]) => digest(source) + '  ' + name).join('\n') + '\n';
  files.set('SHA256SUMS', manifest);
  await mkdir(dirname(output), { recursive: true, mode: 0o700 });
  const scratch = await mkdtemp(join(dirname(output), '.jingyu-'));
  try {
    for (const [name, source] of files) {
      const path = join(scratch, name);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, source, { flag: 'wx', mode: 0o600 });
    }
    // zipfile sets the UTF-8 flag on Chinese filenames on both macOS and
    // Linux. Fixed metadata makes independently rebuilt packages comparable.
    execFileSync(
      'python3',
      [
        '-I',
        '-c',
        `
import hashlib, pathlib, zipfile
manifest = pathlib.Path("SHA256SUMS").read_text(encoding="utf8")
hashes = dict((line[66:],line[:64]) for line in manifest.splitlines())
names = sorted([*hashes,"SHA256SUMS"])
with zipfile.ZipFile("product.zip","x") as bundle:
 for name in names:
  info = zipfile.ZipInfo(name,(2026,12,12,0,0,0))
  info.create_system = 3
  info.external_attr = (0o100755 if name.endswith((".command",".sh")) else 0o100644) << 16
  bundle.writestr(info,pathlib.Path(name).read_bytes(),compress_type=zipfile.ZIP_DEFLATED,compresslevel=9)
with zipfile.ZipFile("product.zip") as bundle:
 if bundle.testzip() is not None or bundle.namelist()!=names: raise ValueError("archive verification failed")
 if any(hashlib.sha256(bundle.read(k)).hexdigest()!=v for k,v in hashes.items()): raise ValueError("digest mismatch")
`,
      ],
      { cwd: scratch, timeout: 60000 },
    );
    const target = join(scratch, 'product.zip');
    const sha256 = digest(await readFile(target));
    try {
      const existing = await lstat(output);
      if (!existing.isFile() || existing.nlink !== 1) throw Error('输出路径必须是普通文件');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    await rename(target, output);
    return { output, sha256, entries: files.size };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.umask(0o077);
  const result = await archive(process.argv[2] ?? '鲸遇-v0.3.0-源码.zip');
  console.log('鲸遇 v0.3.0 ·', result.entries, '个文件，逐项校验通过。');
  console.log(result.output);
  console.log('SHA-256', result.sha256);
}

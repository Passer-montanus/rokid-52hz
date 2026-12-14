import { readFile, readdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const agent = fileURLToPath(new URL('../agent/', import.meta.url));
const require = createRequire(import.meta.url);

// Only the published Ink Web runtime is read. Never open an AIX, a private
// configuration, the old test harness, or a package from the field demo.
export async function findInk(explicit) {
  const candidates = [];
  if (explicit) candidates.push(resolve(explicit));
  else {
    try {
      candidates.push(dirname(require.resolve('@yodaos-pkg/ink')));
    } catch {}
  }
  for (const dir of candidates) {
    try {
      const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
      if (manifest.name === '@yodaos-pkg/ink') {
        await Promise.all(
          ['index.js', 'pkg/ink_web_bg.wasm'].map((name) => realpath(join(dir, name))),
        );
        return await realpath(dir);
      }
    } catch {}
  }
}

export async function inkAsset(dir, name) {
  if (
    !dir ||
    !/^(?:(?:audio|pkg)\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.(?:wasm|js)|(?:env|index)\.js)$/i.test(name)
  )
    return;
  const file = await realpath(join(dir, name));
  if (!file.startsWith(dir + sep)) return;
  return readFile(file);
}

export const senderName = '鲸遇开发版';
export const senderPermissions = Object.freeze([
  'CAMERA',
  'INTERNET',
  'RECORD_AUDIO',
  'GEOLOCATION',
]);

export async function lensBundle(origin, { preview = false, device = false } = {}) {
  if (preview && device) throw Error('mixed_lens_sources');
  const files = {};
  for (const folder of ['', 'pages/meet', 'lib/agora-aiui', 'workers']) {
    for (const item of await readdir(join(agent, folder), { withFileTypes: true })) {
      if (!item.isFile()) continue;
      const name = item.name;
      if (!folder && !['app.json', 'app.js', 'package.json'].includes(name)) continue;
      if (!/^[a-z0-9_-]+\.(?:js|json|ink)$/i.test(name) || name === 'rtm-vendor.js') continue;
      const path = join(folder, name);
      files[path] = await readFile(join(agent, path), 'utf8');
    }
  }
  const manifest = JSON.parse(files['app.json']);
  manifest.pages = ['pages/meet/index'];
  if (device) {
    manifest.agentName = senderName;
    manifest.agentDesc = '鲸遇开发版，使用本人资料的独立发起端。';
    manifest.agentPrompt = '仅当用户明确说“打开鲸遇开发版”时，启动鲸遇开发版。';
    manifest.permissions = senderPermissions;
    files['package.json'] = JSON.stringify({
      name: 'jingyu-v02-sender',
      private: true,
      type: 'module',
    });
    files['AGENTS.md'] = await readFile(join(agent, 'AGENTS.md'), 'utf8');
  } else {
    manifest.permissions = ['CAMERA', 'INTERNET', 'RECORD_AUDIO'];
  }
  files['app.json'] = JSON.stringify(manifest);
  // The device builder injects a role-specific grant after it validates the
  // private directory. Ink Web never receives any actual authorization value.
  if (device) return files;
  files['configuration.js'] =
    'export default {role:"sender",synthetic:true,url:' +
    JSON.stringify(origin) +
    ',authorization:"simulator",openFollow:()=>null};';
  if (preview) {
    files['simulated-source.js'] = await readFile(
      new URL('web/scenes.mjs', import.meta.url),
      'utf8',
    );
    files['demo-speech.js'] = await readFile(
      new URL('web/demo-speech.mjs', import.meta.url),
      'utf8',
    );
    const previewConfig = await readFile(new URL('ink-config.js', import.meta.url), 'utf8');
    files['configuration.js'] = previewConfig.replace('@@ORIGIN@@', origin);
  }
  return files;
}

// The simulated recipient has a different origin and a deliberately smaller
// virtual filesystem. It cannot load the sending page, workers or media SDK.
export async function inboxBundle(origin) {
  const files = {};
  const folder = 'pages/inbox';
  const inbox = await readdir(join(agent, folder), { withFileTypes: true });
  const paths = [
    'app.js',
    'app.json',
    'package.json',
    ...['model', 'pixel', 'painter', 'courier'].map((name) => 'pages/meet/' + name + '.js'),
    ...inbox
      .filter((item) => item.isFile() && /^[a-z0-9_-]+\.(?:js|json|ink)$/i.test(item.name))
      .map((item) => join(folder, item.name)),
  ];
  for (const path of paths) files[path] = await readFile(join(agent, path), 'utf8');
  if (!files['pages/inbox/index.ink']) throw Error('inbox_unavailable');
  const manifest = JSON.parse(files['app.json']);
  manifest.pages = ['pages/inbox/index'];
  manifest.permissions = ['INTERNET'];
  delete manifest.agentWorkers;
  delete manifest.widgets;
  files['app.json'] = JSON.stringify(manifest);
  files['configuration.js'] =
    'export default ' +
    JSON.stringify({ role: 'peer', url: origin, authorization: 'simulator', synthetic: true }) +
    ';';
  return files;
}

// Assemble only the pure lens modules plus offline fixtures. No runtime imports,
// device configuration, network adapter, credential, raw image or cloud SDK.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createComposer } from '../server/jingyu-compose.mjs';
import { playClip } from '../agent/pages/inbox/api.js';
import { exampleClip } from './sample.mjs';
import { createWhaleProfile } from '../server/whale-profile.mjs';

const folder = new URL('./', import.meta.url);
const modules = [
  'model',
  'menus',
  'visibility',
  'geometry',
  'encounter',
  'lens',
  'pixel',
  'courier',
  'painter',
  'paint',
  'realhud',
  'hud',
  'sound',
  'inbox',
  'inboxPaint',
];
export async function drawingBundle({ senderOnly = false } = {}) {
  const lines = [];
  for (const name of modules) {
    if (senderOnly && ['inbox', 'inboxPaint', 'sound'].includes(name)) continue;
    const modulePath =
      name === 'inbox' ? 'inbox/inbox' : name === 'inboxPaint' ? 'inbox/paint' : 'meet/' + name;
    const url = new URL('../agent/pages/' + modulePath + '.js', folder);
    let src = await readFile(url, 'utf8');
    if (name === 'lens') {
      // Offline pages have no installation or device storage. Each rehearsal
      // keeps its own completion flag in the controller for its lifetime.
      src = src.replace(
        'getStorage = () => localStorage,',
        'getStorage = () => ({ getItem: () => null, setItem: () => {} }),',
      );
      if (/\b(?:localStorage|sessionStorage|indexedDB)\b/.test(src))
        throw Error('Offline lens must not access browser storage');
    }
    const items = Array.from(src.matchAll(/export (?:function|const) (\w+)/g), (m) => m[1]);
    const body = src
      .replace(
        /import\s*\{([^}]+)\}\s*from\s*['"](?:\.\/|\.\.\/meet\/)(\w+)\.js['"];?/g,
        (_, names, mod) => 'const {' + names + '} = lib.' + mod + ';',
      )
      .replace(/\bexport /g, '');
    if (/\b(?:import|export)\s+[{*]/.test(body)) throw Error('Unsupported lens import ' + name);
    lines.push('lib.' + name + '=(()=>{\n' + body + '\nreturn {' + items.join(',') + '};})();');
  }
  return 'const lib={};\n' + lines.join('\n');
}
function wearables() {
  const time = Date.UTC(2026, 11, 12, 8, 23, 27);
  return Object.fromEntries(
    [7, 14, 28].map((days) => {
      const p = createWhaleProfile({
        now: () => time,
        seed: '鲸遇-镜片',
        initialBandDays: days,
      }).snapshot();
      return [days, { portrait: p.portrait, live: p.live, defaultName: p.settings.userId }];
    }),
  );
}
// Explicit synthetic fixtures only. Free-form user input never receives a
// guessed rating, and neither an evaluator nor a service is contacted.
async function letters() {
  const compose = createComposer();
  const { questions } = await compose({ action: 'suggest' });
  const typed = '你好，很高兴认识你！',
    caution = '你怎么这么安静？';
  const ratings = {};
  for (const text of [...questions, typed, caution]) {
    const result = await compose({ action: 'prepare', text });
    if (result.source !== 'local' || result.rating !== (text === caution ? 'caution' : 'friendly'))
      throw Error('Invalid letter fixture');
    ratings[text] = result.rating;
  }
  return { questions, typed, caution, ratings };
}
export async function build({ start = 'intro', height = 352 } = {}) {
  if (!/^[a-zA-Z0-9-]+$/.test(start) || ![168, 352].includes(height))
    throw Error('Invalid preview options');
  const [shell, bundle, inbox, controller] = await Promise.all([
    readFile(new URL('shell.html', folder), 'utf8'),
    drawingBundle(),
    readFile(new URL('inbox.js', folder), 'utf8'),
    readFile(new URL('demo.js', folder), 'utf8'),
  ]);
  const script =
    bundle +
    '\nconst profiles=' +
    JSON.stringify(wearables()) +
    ';\nconst letters=' +
    JSON.stringify(await letters()) +
    ';\n' +
    exampleClip.toString() +
    '\n' +
    playClip.toString() +
    '\n' +
    inbox +
    '\n' +
    controller;
  return shell
    .replace('data-start="intro"', 'data-start="' + start + '"')
    .replace('data-height="352"', 'data-height="' + height + '"')
    .replace('/* INLINE */', () => script.replace(/<\/script/gi, '<\\/script'));
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , start = 'intro', height = '352', target = 'index.html'] = process.argv;
  const html = await build({ start, height: Number(height) });
  if (target === '-') process.stdout.write(html);
  else {
    if (!/^[a-zA-Z0-9-]+\.html$/.test(target) || target === 'shell.html')
      throw Error('Use a local preview filename');
    const output = new URL(target, folder);
    await writeFile(output, html);
    console.log(fileURLToPath(output));
  }
}

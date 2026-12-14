// A read-only shortcut to the newest saved, public-replay encounter.
// All access passes through the sender CLI, never a raw memory file.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { privateDirectory, readPrivateFile } from '../mac/development.mjs';
import { IMAGE_LIMIT, imageType } from '../server/jingyu-frames.mjs';
import { replayRoot } from './live-public.mjs';

const execute = promisify(execFile);
const cli = fileURLToPath(new URL('./jingyu-personal.mjs', import.meta.url));
const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };
const escapeText = (text) =>
  text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
export function memoryCard(item, format) {
  const { at, place, score, route } = item;
  const name = ext[format];
  if (
    !Number.isSafeInteger(at) ||
    !Number.isInteger(score) ||
    score < 0 ||
    score > 100 ||
    !['personal', 'nearby'].includes(route) ||
    (route === 'personal' ? !Object.hasOwn(ext, format) : format !== undefined)
  )
    throw Error('invalid_record');
  const time = (timeZone) =>
    new Intl.DateTimeFormat('zh-CN', {
      dateStyle: 'long',
      timeStyle: 'medium',
      hourCycle: 'h23',
      timeZone,
    }).format(new Date(at));
  const filename = name ? '相遇快照.' + name : null;
  const area = place ? escapeText(place.replace(/^约·/u, '约在 ')) : '当时没有可用地名';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' file:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer">
  <title>鲸遇 · 我的相遇</title>
  <style>
  *{box-sizing:border-box}body{margin:0;background:#f1f3ee;color:#133530;font:16px/1.55 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}
  main{margin:auto;width:min(1024px,100%);padding:clamp(18px,5vw,60px)}header,footer,.meta{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap}
  header{padding-bottom:20px}header b{letter-spacing:.14em;font-size:20px}small,footer{font-size:13px;color:#50675f}section{background:#fafbf8;border:1px solid #dae3da;border-radius:22px;display:grid;grid-template-columns:${filename ? 'minmax(0,1fr) minmax(0,1fr)' : '1fr'};overflow:hidden}
  .shot{display:grid;place-items:center;background:#10231f}img{display:block;max-width:100%;max-height:660px;object-fit:contain}
  article{padding:clamp(24px,4vw,46px);align-self:center}h1{font-size:clamp(25px,3.4vw,39px);font-weight:550;line-height:1.25;overflow-wrap:anywhere;margin:8px 0 24px}
  .score{font-variant-numeric:tabular-nums;font-weight:500;color:#05785f;font-size:54px;line-height:1}.score span{font-size:17px;margin-left:3px}
  .meta{padding:18px 0;border-bottom:1px solid #d8e2da}p{margin:20px 0 0}a{color:#00644d;text-underline-offset:4px}footer{margin-top:20px}
  @media(max-width:675px){section{grid-template-columns:1fr}img{max-height:470px}.meta{gap:5px}article{padding:20px}}
  </style></head><body><main><header><b>鲸遇</b><small>我的相遇　/　公开样本演示</small></header><section>
  ${filename ? '<a class="shot" href="' + filename + '"><img alt="眼镜命中时的原始快照" src="' + filename + '"></a>' : ''}
  <article><small>${filename ? '个人心动 · 首次命中' : '同频相遇 · 没有拍摄照片'}</small><h1>${area}</h1>
  <div class="meta"><span>心动分</span><strong class="score">${score}<span>分</span></strong></div>
  <div class="meta"><small>北京时间</small><time datetime="${new Date(at).toISOString()}">${time('Asia/Shanghai')}</time></div>
  <div class="meta"><small>Mac 本地时间</small><time>${time(undefined)}</time></div>
  ${filename ? '<p><a href="' + filename + '">查看原始快照 ↗</a></p>' : ''}</article></section>
  <footer><span>本机回看副本 · 时间取自命中瞬间</span><span>分数来自公开样本，不代表对方意愿</span></footer></main></body></html>`;
}
async function directory(path) {
  try {
    await mkdir(path, { mode: 0o700 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  await privateDirectory(path);
}
async function sameFile(file, bytes) {
  let f;
  try {
    f = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const attr = await f.stat();
    if (
      !attr.isFile() ||
      attr.nlink !== 1 ||
      attr.uid !== process.getuid() ||
      attr.mode & 0o077 ||
      attr.size !== bytes.length
    )
      throw Error('conflict');
    const existing = await f.readFile();
    try {
      if (!existing.equals(bytes)) throw Error('conflict');
    } finally {
      existing.fill(0);
    }
    return true;
  } catch (e) {
    if (e.code === 'ENOENT') return false;
    throw e;
  } finally {
    await f?.close();
  }
}
export async function recallLatest(root = replayRoot) {
  await privateDirectory(root);
  const album = join(root, '我的相遇');
  await directory(album);
  const scratch = await mkdtemp(join(album, '.view-'));
  const list = join(scratch, 'list.json');
  const call = (args) =>
    execute(process.execPath, [cli, ...args, '--root', root], { timeout: 15000, maxBuffer: 1024 });
  let image;
  try {
    await call(['list', '--out', list]);
    const catalog = JSON.parse(await readPrivateFile(list, 4 * 1024 * 1024));
    if (catalog.source !== 'public-replay') throw Error('wrong_profile');
    const item = catalog.items.reduce((a, b) => (!a || b.at > a.at ? b : a), null);
    if (!item) return null;
    const stamp =
      new Date(item.at)
        .toISOString()
        .replaceAll('-', '')
        .replaceAll(':', '')
        .replace('T', '-')
        .slice(0, 15) + 'Z';
    const folder = join(album, stamp);
    await directory(folder);
    let format;
    if (item.hasSnapshot) {
      const temp = join(scratch, 'frame');
      await call(['snapshot', '--list', list, '--item', String(item.item), '--out', temp]);
      image = await readFile(temp);
      format = imageType(image);
      if (!Object.hasOwn(ext, format) || image.length > IMAGE_LIMIT) throw Error('bad_snapshot');
      const target = join(folder, '相遇快照.' + ext[format]);
      if (!(await sameFile(target, image)))
        await writeFile(target, image, { mode: 0o600, flag: 'wx' });
    }
    const card = join(folder, '相遇回看.html');
    const draft = join(scratch, 'card');
    await writeFile(draft, memoryCard(item, format), { flag: 'wx', mode: 0o600 });
    await rename(draft, card);
    return card;
  } finally {
    image?.fill(0);
    await rm(scratch, { recursive: true, force: true });
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.umask(0o077);
  try {
    if (process.argv.length !== 3 || !['--open', '--prepare'].includes(process.argv[2]))
      throw Error('usage');
    const card = await recallLatest();
    if (!card) console.log('暂时没有记录，先在眼镜上选择「记录此刻」。');
    else if (process.argv[2] === '--open') await execute('/usr/bin/open', [card]);
    else console.log('已核对最新记录，回看页只保存在本机私有目录。');
  } catch {
    console.error('未能打开回看页。请确认本机公开样本服务正在运行，且回看目录仅本人可读写。');
    process.exitCode = 1;
  }
}

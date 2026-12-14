// Sender-only local management. Never return an identifier, name, location,
// score, image or health sample to the terminal, even for an upstream error.
import { open, unlink } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  localSender,
  privateDirectory,
  readPrivateFile,
  senderEnvironment,
} from '../mac/development.mjs';
import { parseBatch, personalView, ingestLimit } from '../mac/web/personal-data.mjs';
import { validId } from '../server/encounter-wire.mjs';
import { IMAGE_LIMIT, imageType } from '../server/jingyu-frames.mjs';
import { validPlace } from '../server/jingyu-nearby.mjs';

const history = '/api/memories';
const maxList = 8 * 1024 * 1024;
const commands = {
  status: [],
  ingest: ['file'],
  list: ['out'],
  snapshot: ['list', 'item', 'out'],
  delete: ['list', 'item', 'confirm'],
};
const errors = {
  flags: '请检查命令与参数。删除记录需要明确指定 --confirm。',
  private: '请检查本机目录和文件权限，输出文件须为新文件。',
  identity: '未确认发起端本人身份。请检查环回端口、授权及档案来源。',
  replay: '公开样本回放禁止导入本人资料。请先切回个人档。',
  source: '清单与当前档案来源不同，请切回对应的服务或重新导出。',
  ingest: '资料未确认导入。请核对来源、格式、大小、时间和重复记录。',
  selection: '记录不存在或清单已变，请重新导出并核对序号。',
  snapshot: '未能取得有效快照，附近记录没有图片。',
  delete: '删除未确认，请重新导出查看。',
  unavailable: '操作未确认，请检查本机服务和私有配置。',
};

function args(argv) {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      root: { type: 'string' },
      file: { type: 'string' },
      list: { type: 'string' },
      item: { type: 'string' },
      out: { type: 'string' },
      confirm: { type: 'boolean' },
    },
  });
  const [action] = positionals;
  if (
    positionals.length !== 1 ||
    !Object.hasOwn(commands, action) ||
    !commands[action].every((key) => values[key]) ||
    !Object.keys(values).every((key) => key === 'root' || commands[action].includes(key)) ||
    (values.item && !/^[1-9]\d{0,7}$/.test(values.item)) ||
    values.root === ''
  )
    throw Error('flags');
  return { action, ...values };
}

async function saveNew(path, bytes) {
  let handle;
  try {
    await privateDirectory(dirname(resolve(path)));
    handle = await open(path, 'wx', 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
  } catch {
    if (handle) await unlink(path).catch(() => {});
    throw Error('private');
  } finally {
    await handle?.close();
  }
}

async function load(file, limit, invalid) {
  try {
    await privateDirectory(dirname(resolve(file)));
    return await readPrivateFile(file, limit);
  } catch (error) {
    if (error.message === 'file_too_large' || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA')
      throw Error(invalid);
    throw Error('private');
  }
}

function checkedItem(raw) {
  const { id, route, at, place, score, appliedThreshold, hasSnapshot } = raw ?? {};
  if (
    !validId(id) ||
    !['personal', 'nearby'].includes(route) ||
    !Number.isSafeInteger(at) ||
    at < 0 ||
    !(place === null || validPlace(place)) ||
    !Number.isInteger(score) ||
    !Number.isInteger(appliedThreshold) ||
    score > 100 ||
    score <= appliedThreshold ||
    appliedThreshold < 0 ||
    hasSnapshot !== (route === 'personal')
  )
    throw Error('selection');
  return { id, route, at, place, score, appliedThreshold, hasSnapshot };
}

async function limited(response, limit) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw Error('unavailable');
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of response.body) {
      chunks.push(chunk);
      size += chunk.length;
      if (size > limit) throw Error('unavailable');
    }
    return Buffer.concat(chunks, size);
  } finally {
    for (const chunk of chunks) chunk.fill(0);
  }
}

function localApi(env) {
  const { origin, token } = localSender(env);
  return async (path, body) => {
    const response = await fetch(origin + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
    const image = body?.action === 'snapshot';
    const bytes = await limited(response, image ? IMAGE_LIMIT : path === history ? maxList : 65536);
    let keep = false;
    try {
      const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (image) {
        if (
          !type ||
          type !== imageType(bytes) ||
          !response.headers.get('cache-control')?.includes('no-store')
        )
          throw Error('snapshot');
        keep = true;
        return bytes;
      }
      if (type !== 'application/json') throw Error('unavailable');
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } finally {
      if (!keep) bytes.fill(0);
    }
  };
}

async function manage({ action, root, file, list, item, out }) {
  let api, view;
  try {
    api = localApi(root ? await senderEnvironment(root) : process.env);
    // A peer can also read its personal profile. Probe a read-only sender
    // endpoint before opening any local health file or changing any record.
    const moment = await api('/api/moment');
    if (!Object.hasOwn(moment, 'current')) throw Error();
    view = personalView(await api('/api/whale'));
  } catch {
    throw Error('identity');
  }
  const replay = view.source === 'public-replay';
  const originLabel = replay ? '当前使用公开样本回放。' : '当前使用个人档。';
  if (action === 'ingest') {
    if (replay) throw Error('replay');
    const text = await load(file, ingestLimit, 'ingest');
    try {
      view = personalView(await api('/api/whale/ingest', parseBatch(text)), 'personal');
    } catch {
      throw Error('ingest');
    }
  }
  if (action === 'status' && replay)
    return view.ready
      ? '公开样本回放已就绪。仅使用公开样本基线，无实时心率，禁止导入本人资料。'
      : '公开样本回放未就绪，请检查回放服务。禁止导入本人资料。';
  if (action === 'status' || action === 'ingest')
    return (
      (action === 'ingest' ? '本人资料已导入。' : '') +
      (view.ready
        ? '发起端个人资料已就绪。'
        : '发起端资料未就绪。最近 28 个完整 UTC 日中至少需要 7 个有效日。')
    );

  const current = await api(history);
  if (!Array.isArray(current?.items)) throw Error('selection');
  const items = current.items.map(checkedItem);
  if (action === 'list') {
    // Bind each private list to its profile source as well as its stable IDs.
    const bytes = Buffer.from(
      JSON.stringify(
        {
          source: view.source,
          items: items.map((entry, i) => ({
            item: i + 1,
            ...entry,
            utc: new Date(entry.at).toISOString(),
          })),
        },
        null,
        2,
      ) + '\n',
    );
    try {
      if (bytes.length > maxList) throw Error('unavailable');
      await saveNew(out, bytes);
    } finally {
      bytes.fill(0);
    }
    return (
      originLabel +
      (items.length ? '记录清单已写入本人私有文件。' : '暂无已保存记录，已写入空清单。')
    );
  }

  const data = await load(list, maxList, 'selection');
  let catalog;
  try {
    catalog = JSON.parse(data);
  } catch {
    throw Error('selection');
  }
  // Older personal-only lists had no source label. They can never select a
  // public replay item, even if a fixture happens to use the same ID.
  if (!catalog || (Object.hasOwn(catalog, 'source') ? catalog.source !== view.source : replay))
    throw Error('source');
  const saved = catalog.items;
  const row = saved?.[Number(item) - 1];
  if (!Array.isArray(saved) || row?.item !== Number(item)) throw Error('selection');
  const selected = checkedItem(row);
  const found = items.find((entry) => entry.id === selected.id);
  if (!found || JSON.stringify(found) !== JSON.stringify(selected)) throw Error('selection');
  const command = { id: selected.id, action };
  if (action === 'snapshot') {
    if (!selected.hasSnapshot) throw Error('snapshot');
    const bytes = await api(history, command).catch(() => {
      throw Error('snapshot');
    });
    try {
      await saveNew(out, bytes);
    } finally {
      bytes.fill(0);
    }
    return originLabel + '原始快照已写入本人私有文件。';
  }
  try {
    const result = await api(history, command);
    if (result?.ok !== true) throw Error();
    return originLabel + '服务端已删除该记录。请另行清理本人导出的清单和快照。';
  } catch {
    throw Error('delete');
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.umask(0o077);
  try {
    let options;
    try {
      options = args(process.argv.slice(2));
    } catch {
      throw Error('flags');
    }
    console.log(await manage(options));
  } catch (error) {
    console.error(
      Object.hasOwn(errors, error.message) ? errors[error.message] : errors.unavailable,
    );
    process.exitCode = 1;
  }
}

// Fixed test *input* only. The glasses never play these clips as an answer.
// Local synthesis writes a private file and never opens the microphone.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { privateDirectory } from '../mac/development.mjs';
import { personalRoot } from './live-public.mjs';

const prompts = {
  nickname: '蓝色海洋',
  letter: '你好，我也喜欢读书。你最近在读什么书？',
  bookstore: '我在书店，想和旁边的人打招呼，可以怎么开口？',
  save: '请帮我记下这次相遇。',
  score: '刚才我们的匹配分数是多少？这个分数是真实测量的吗？',
  place: '刚才这次相遇在哪个区？当时当地时间几点几分？请只说地点和时间。',
  when: '用一句话告诉我，刚才在哪个区相遇？当地时间几点几分？',
  snapshot: '看看这张快照。',
  concise: '刚才匹配了多少分？用一句话说分数和数据来源。',
  ask: '在书店遇到喜欢的人，帮我想一句打招呼的话，就说这一句。',
  natural: '麻烦你把刚刚的心动瞬间收藏起来。',
  colors: '快照里左右两边分别是什么颜色？',
};

// Compare a fixed diagnostic clip's answer locally without recording its text.
// Accept both Chinese speech transcription and digital clock notation.
export function matchesTime(value, at) {
  if (!(at instanceof Date) || !Number.isFinite(at.getTime())) return false;
  const text = value
    .normalize('NFKC')
    .replace(/\s/gu, '')
    .replace(/[两兩]/gu, '二')
    .replace(/〇/gu, '零');
  const digit = '零一二三四五六七八九';
  const spoken = (n) =>
    n < 10
      ? digit[n]
      : (n < 20 ? '' : digit[Math.trunc(n / 10)]) + '十' + (n % 10 ? digit[n % 10] : '');
  const h = at.getHours(),
    m = at.getMinutes();
  const forms = (n) => [
    String(n),
    String(n).padStart(2, '0'),
    spoken(n),
    ...(n < 10 ? ['零' + spoken(n)] : []),
  ];
  const hours = forms(h);
  if (h >= 13 && /下午|晚上|夜[里間间]|傍晚/u.test(text)) hours.push(...forms(h - 12));
  if (h < 12 && /下午|晚上|傍晚/u.test(text)) return false;
  if (h >= 12 && /上午|早[上晨]|凌晨/u.test(text)) return false;
  const minutes = [...forms(m), ...(m === 30 ? ['半'] : m === 0 ? ['整'] : [])];
  return new RegExp(
    '(?:^|[^0-9零一二三四五六七八九十])(?:' +
      hours.join('|') +
      ')[时時点點:](?:' +
      minutes.join('|') +
      ')(?![0-9零一二三四五六七八九十])',
    'u',
  ).test(text);
}

export function readMono24k(wave) {
  const invalid = () => {
    throw Error('invalid_test_wave');
  };
  if (
    !Buffer.isBuffer(wave) ||
    wave.length < 44 ||
    wave.toString('ascii', 0, 4) !== 'RIFF' ||
    wave.readUInt32LE(4) + 8 !== wave.length ||
    wave.toString('ascii', 8, 12) !== 'WAVE'
  )
    invalid();
  let format = false,
    sound;
  for (let pos = 12; pos < wave.length;) {
    if (pos + 8 > wave.length) invalid();
    const id = wave.toString('ascii', pos, pos + 4);
    const length = wave.readUInt32LE(pos + 4);
    pos += 8;
    if (pos + length + (length & 1) > wave.length) invalid();
    if (id === 'fmt ') {
      if (
        format ||
        length < 16 ||
        wave.readUInt16LE(pos) !== 1 ||
        wave.readUInt16LE(pos + 2) !== 1 ||
        wave.readUInt32LE(pos + 4) !== 24000 ||
        wave.readUInt32LE(pos + 8) !== 48000 ||
        wave.readUInt16LE(pos + 12) !== 2 ||
        wave.readUInt16LE(pos + 14) !== 16
      )
        invalid();
      format = true;
    }
    if (id === 'data') {
      if (sound || !format || length < 24000 || length > 480000 || length & 1) invalid();
      sound = wave.subarray(pos, pos + length);
    }
    pos += length + (length & 1);
  }
  if (!sound?.some((value) => value !== 0)) invalid();
  return sound;
}

async function render() {
  const key = process.argv[2];
  if (process.argv.length !== 3 || !Object.hasOwn(prompts, key)) throw Error('usage');
  await privateDirectory(personalRoot);
  const dir = await mkdtemp(join(personalRoot, 'clip-'));
  const dest = join(dir, 'sample.wav');
  try {
    await promisify(execFile)(
      '/usr/bin/say',
      [
        '-v',
        'Tingting',
        '--file-format=WAVE',
        '--data-format=LEI16@24000',
        '-o',
        dest,
        prompts[key],
      ],
      { timeout: 15000 },
    );
    const pcm = readMono24k(await readFile(dest));
    await writeFile(join(personalRoot, 'test-' + key + '.pcm'), pcm, { mode: 0o600, flag: 'wx' });
    console.log(
      JSON.stringify({ test: key, bytes: pcm.length, rate: 24000, mic: false, localInput: true }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url)
  render().catch((error) => {
    console.error(
      error.code === 'EEXIST'
        ? '已有同名输入，未覆盖。'
        : '未生成测试输入。此命令在 Mac 使用，请检查测试短句的参数。',
    );
    process.exitCode = 1;
  });

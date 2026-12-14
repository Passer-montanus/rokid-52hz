import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, readdir, lstat, unlink, symlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { memoryCard, recallLatest } from '../scripts/live-recall.mjs';
import {
  fixture,
  photo,
  current,
  profile,
  jpeg,
  png,
  memories,
} from './jingyu-service-personal-fixture.mjs';
const sender = [1, 3, 4, 5, 8, 9, 11].map((day) => ({
  date: '2024-01-' + String(day).padStart(2, '0'),
  restingBpm: 62,
  steps: 8200,
  sleepHours: 7,
}));
async function setup(t, options = {}) {
  const f = await fixture(t, {
    real: true,
    bound: false,
    publicReplay: { sender },
    snapshotOnMatch: true,
    ...options,
  });
  await writeFile(
    join(f.root, 'jingyu.env'),
    'JINGYU_PORT=' +
      new URL(f.url).port +
      '\nJINGYU_SENDER_TOKEN=' +
      f.auth('sender').Authorization.slice(7) +
      '\n',
    { mode: 0o600 },
  );
  return f;
}
test('回看仅选最新已存记录，无记录时无页面，不复制旧记录，重复打开只校验原图', async (t) => {
  const f = await setup(t);
  assert.equal(await recallLatest(f.root), null);
  await f.call(profile, { preference: 'any', threshold: 60 });
  const a = await f.call(photo, jpeg);
  await f.call(current, { action: 'save', matchId: a.matchId });
  await f.call(current, { action: 'discard', matchId: a.matchId });
  f.tick(5000);
  const b = await f.call(photo, png);
  await f.call(current, { action: 'save', matchId: b.matchId });
  const before = await f.call(memories);
  const path = await recallLatest(f.root);
  const bytes = join(dirname(path), '相遇快照.png');
  assert.deepEqual(await readFile(bytes), png);
  assert.equal((await lstat(bytes)).mode & 0o777, 0o600);
  assert.equal((await lstat(path)).mode & 0o777, 0o600);
  assert.equal((await lstat(dirname(path))).mode & 0o777, 0o700);
  assert.equal((await readdir(join(f.root, '我的相遇'))).length, 1);
  const html = await readFile(path, 'utf8');
  assert.ok(html.includes('当时没有可用地名'));
  assert.ok(html.includes('相遇快照.png'));
  assert.ok(!html.includes(f.auth('sender').Authorization.slice(7)));
  assert.ok(!html.includes(b.matchId));
  const stamp = (await lstat(bytes)).ino;
  assert.equal(await recallLatest(f.root), path);
  assert.equal((await lstat(bytes)).ino, stamp);
  assert.deepEqual(await f.call(memories), before);
  await unlink(bytes);
  await symlink(join(f.root, 'jingyu.env'), bytes);
  await assert.rejects(recallLatest(f.root));
  assert.equal((await readdir(join(f.root, '我的相遇'))).length, 1);
  assert.deepEqual(await f.call(memories), before);
});
test('本人档不被公开演示捷径读取，目录没有残留清单', async (t) => {
  const f = await setup(t, { publicReplay: undefined });
  await assert.rejects(recallLatest(f.root), /wrong_profile/);
  assert.deepEqual(await readdir(join(f.root, '我的相遇')), []);
});
test('回看区分附近无图和个人首拍，使用相遇时刻与地名纯文本，拒绝任意图片路径', () => {
  const item = {
    at: Date.UTC(2026, 11, 12, 21, 57, 47),
    place: '约·<script>alert(0)</script>',
    score: 86,
    route: 'nearby',
  };
  const html = memoryCard(item);
  assert.ok(html.includes('05:57:47'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('https://'));
  assert.throws(() => memoryCard(item, 'image/png'));
  assert.throws(() => memoryCard({ ...item, route: 'personal' }, '../../photo'));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  statSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  chmodSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createPersonalProfile } from '../server/whale-personal.mjs';
import { parseBatch } from '../mac/web/personal-data.mjs';

const tool = fileURLToPath(new URL('../scripts/live-health.py', import.meta.url));
const date = (days) => new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
const daily = 'at,restingBpm,sleepHours,steps\n';
function local(t) {
  const temp = mkdtempSync(join(tmpdir(), 'whale-export-test-'));
  chmodSync(temp, 0o700);
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  function write(file, data) {
    const path = join(temp, file);
    writeFileSync(path, data, { mode: 0o600 });
    return path;
  }
  function run(input, ...flags) {
    const r = spawnSync('python3', [tool, input, ...flags], { encoding: 'utf8', timeout: 9000 });
    assert.ifError(r.error);
    assert.doesNotMatch(
      r.stdout + r.stderr,
      /Traceback|秘密来源|步数备注|手表甲|导出档案|secret-window/,
    );
    return r;
  }
  const target = join(temp, 'out.json');
  const load = () => parseBatch(readFileSync(target, 'utf8'));
  return { temp, write, run, target, load };
}

function records(day, source = '手表甲') {
  const d = date(day);
  const sample = (type, unit, value, begin, end = begin) =>
    `<Record type="${type}" sourceName="${source}" unit="${unit}" value="${value}" startDate="${d} ${begin}:00 +0800" endDate="${d} ${end}:00 +0800"/>`;
  const bpm = 'HKQuantityTypeIdentifierRestingHeartRate';
  const steps = 'HKQuantityTypeIdentifierStepCount';
  const asleep = (stage, start, end) =>
    sample(
      'HKCategoryTypeIdentifierSleepAnalysis',
      '',
      'HKCategoryValueSleepAnalysis' + stage,
      start,
      end,
    );
  return (
    sample(bpm, 'count/min', 62, '11:01') +
    sample(bpm, 'count/min', 58.3, '15:02') +
    sample(steps, 'count', 211, '08:00', '08:01').repeat(2) +
    sample(steps, 'count', 46, '08:02', '08:03') +
    asleep('Asleep', '08:00', '14:00') +
    asleep('AsleepCore', '08:20', '11:45') +
    asleep('AsleepREM', '13:00', '15:30') +
    asleep('InBed', '15:30', '17:20') +
    asleep('Awake', '15:30', '17:51')
  );
}
const xml = (body) =>
  '<?xml version="1.0"?><!DOCTYPE HealthData [<!ELEMENT HealthData ANY>]><HealthData>' +
  body +
  '</HealthData>';

test('健康 XML 合并重叠睡眠，取同一来源最后的静息值与去重步数，能被个人算法直接读取', (t) => {
  const { run, write, target, load } = local(t);
  const body =
    Array.from({ length: 7 }, (_, i) => records(i + 2)).join('') +
    records(37) +
    records(4, '秘密来源') +
    '<Record type="HKQuantityTypeIdentifierHeartRate" sourceName="秘密来源" value="unexpected"/>';
  const file = write('导出档案.xml', xml(body));
  const dry = run(file);
  assert.equal(dry.status, 0);
  assert.match(dry.stdout, /有效日 7/);
  assert.equal(existsSync(target), false);
  assert.equal(run(file, '--out', target).status, 0);
  assert.equal(statSync(target).mode & 0o777, 0o600);
  const batch = load();
  assert.equal(batch.source, 'provided');
  assert.equal(batch.days.length, 7);
  assert.deepEqual(batch.days.at(-1), {
    at: Date.parse(date(2) + 'T07:02:00Z'),
    restingBpm: 58.3,
    sleepHours: 7.5,
    steps: 257,
  });
  assert.doesNotMatch(JSON.stringify(batch), /手表甲|秘密来源|步数备注|HKQuantity/);
  const profile = createPersonalProfile();
  assert.ok(profile.ingest(batch).ready);
  assert.equal(profile.snapshot().live, null);
  assert.equal(run(file, '--out', target).status, 2);
  assert.deepEqual(load(), batch);
});

test('Apple 健康 ZIP 流式读取中文文件，不提取其他成员，两个完整来源并列时要求选择', (t) => {
  const { temp, run, target, load } = local(t);
  const file = join(temp, '导出档案.zip');
  const pack = spawnSync(
    'python3',
    [
      '-c',
      'import sys,zipfile\nwith zipfile.ZipFile(sys.argv[1],"w",zipfile.ZIP_DEFLATED) as z:\n z.writestr("apple_health_export/导出.xml",sys.stdin.buffer.read())\n z.writestr("unwanted.gpx","secret-window")',
      file,
    ],
    { input: xml(records(2) + records(2, '秘密来源')) },
  );
  assert.equal(pack.status, 0);
  const tied = run(file, '--out', target);
  assert.equal(tied.status, 2);
  assert.match(tied.stderr, /--source/);
  assert.ok(!existsSync(target));
  assert.equal(run(file, '--source', '手表甲', '--out', target).status, 0);
  assert.equal(load().days.length, 1);
  assert.ok(!existsSync(join(temp, 'unwanted.gpx')));
});

test('日汇总 CSV 拒绝矛盾重复、今日、无效字段和扩展备注，旧记录淘汰', (t) => {
  const { write, run, load, target } = local(t);
  for (const content of [
    daily,
    daily + date(0) + ',64,7,888',
    daily + date(33) + ',64,7,321',
    daily + date(2) + ',64,7,888\n' + date(2) + ',64,7,889',
    daily + date(2) + ',64,25,888',
    daily + date(2) + ',64,7,1.5',
    daily + date(2) + ',unknown,7,888',
    daily + date(2) + ',64,7,888,步数备注',
    'at,restingBpm,sleepHours,steps,note\n' + date(2) + ',65,8,111,步数备注',
  ]) {
    assert.equal(run(write('invalid.csv', content), '--out', target).status, 2);
    assert.ok(!existsSync(target));
  }
  const same = date(2) + ',64.5,7.25,7311\n';
  assert.equal(
    run(
      write('valid.csv', '\uFEFF' + daily + date(33) + ',60,7,222\n' + same.repeat(2)),
      '--out',
      target,
    ).status,
    0,
  );
  assert.deepEqual(load().days, [
    { at: Date.parse(date(2)), restingBpm: 64.5, sleepHours: 7.25, steps: 7311 },
  ]);
});

test('心率窗口必须有活动标记与明确时区，不根据瞬时心率猜测动静', (t) => {
  const { run, write, target, load } = local(t);
  const header = 'at,heartRateBpm,active,steps\n';
  for (const content of [
    header + date(1) + 'T10:00:00,69,true,70',
    header + date(1) + 'T10:00:00Z,69,unknown,70',
  ]) {
    assert.equal(run(write('bad.csv', content), '--out', target).status, 2);
  }
  const csv = header + date(1) + 'T10:00:00+08:00,66,false,60\n' + date(1) + 'T02:00:10Z,67,1,70';
  assert.equal(run(write('windows.csv', csv), '--out', target).status, 0);
  const { windows } = load();
  assert.equal(windows[0].active, false);
  assert.equal(windows[1].active, true);
  assert.equal(windows[1].at - windows[0].at, 10000);
});

test('导出拒绝实体、缺字段、不同来源拼凑、符号链接和开放输出目录', (t) => {
  const { temp, run, write, target } = local(t);
  for (const content of [
    '<!DOCTYPE HealthData [<!ENTITY x "secret-window">]><HealthData>' +
      records(2) +
      '</HealthData>',
    xml(records(2).replaceAll('unit="count/min"', 'unit="count"')),
    xml(
      records(2).replaceAll(
        'type="HKQuantityTypeIdentifierStepCount" sourceName="手表甲"',
        'type="HKQuantityTypeIdentifierStepCount" sourceName="秘密来源"',
      ),
    ),
    xml(records(2).replace('startDate=', 'omitted=')),
  ]) {
    assert.equal(run(write('bad.xml', content), '--out', target).status, 2);
    assert.ok(!existsSync(target));
  }
  const regular = write('source.xml', xml(records(2)));
  const link = join(temp, 'alias.xml');
  symlinkSync(regular, link);
  assert.equal(run(link, '--out', target).status, 2);
  chmodSync(temp, 0o755);
  assert.equal(run(regular, '--out', target).status, 2);
  assert.ok(!existsSync(target));
});

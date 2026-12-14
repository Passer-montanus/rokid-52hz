// Validate the real launcher in an isolated directory. No browser or device access.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import test from 'node:test';
import assert from 'node:assert/strict';

const root = process.env.JINGYU_TEST_ROOT
  ? resolve(process.env.JINGYU_TEST_ROOT)
  : fileURLToPath(new URL('../src/', import.meta.url));
test('启动命令显示本机双端，Control + C 关停监听并清除临时档', { timeout: 18000 }, async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'jingyu-start-'));
  const env = { PATH: process.env.PATH, TMPDIR: sandbox, HOME: sandbox };
  const help = execFileSync(join(root, '打开鲸遇.command'), ['--help'], {
    cwd: sandbox,
    env,
    encoding: 'utf8',
    timeout: 4000,
  });
  assert.match(help, /npm start/);
  const proc = spawn(process.execPath, ['scripts/stage-v03.mjs', '--fresh'], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(proc, 'exit');
  const timer = setTimeout(() => proc.kill('SIGTERM'), 11000);
  t.after(async () => {
    clearTimeout(timer);
    if (proc.exitCode == null && proc.signalCode == null) proc.kill('SIGTERM');
    await exited;
    await rm(sandbox, { recursive: true, force: true });
  });
  const screens = [];
  const lines = createInterface({ input: proc.stdout });
  for await (const line of lines) {
    assert.doesNotMatch(line, /Bearer |TOKEN|\.env|JINGYU_(PEER|SENDER)/);
    if (/^(我的眼镜|对方眼镜) /.test(line)) {
      const [name, origin] = line.split(' ');
      assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
      const r = await fetch(origin, { redirect: 'error' });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('cache-control'), 'no-store');
      const text = await r.text();
      assert.ok(text.includes(name));
      assert.doesNotMatch(text, /Bearer |JINGYU_(PEER|SENDER)/);
      screens.push(origin);
    }
    if (line.includes('Control + C')) break;
  }
  assert.equal(new Set(screens).size, 2);
  assert.ok((await readdir(sandbox)).some((name) => name.startsWith('jingyu-v03-')));
  proc.kill('SIGINT');
  assert.deepEqual(await exited, [0, null]);
  for (const origin of screens)
    await assert.rejects(fetch(origin, { signal: AbortSignal.timeout(700) }));
  assert.equal((await readdir(sandbox)).filter((name) => name.startsWith('jingyu-v03-')).length, 0);
});

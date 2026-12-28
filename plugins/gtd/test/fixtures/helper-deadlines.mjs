import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import timers from 'node:timers';
import { setImmediate } from 'node:timers/promises';

// In this fresh Node process, let execFile capture timers that follow the
// test clock. The test runner would otherwise load execFile with real timers.
const { setTimeout, clearTimeout } = timers;
timers.setTimeout = (...args) => globalThis.setTimeout(...args);
timers.clearTimeout = (...args) => globalThis.clearTimeout(...args);
const { ChildProcess } = await import('node:child_process');
Object.assign(timers, { setTimeout, clearTimeout });

const { default: test } = await import('node:test');
const { tsImport } = await import('tsx/esm/api');
const { askGtdHelper, chooseProjectEmoji, GtdHelperTimeout } = await tsImport('../../core/project-emoji.ts', import.meta.url);

test('both helper paths enforce the same deadline', async t => {
  const bin = await mkdtemp(join(tmpdir(), 'gtd-test-helper-'));
  t.after(() => rm(bin, { recursive: true, force: true }));
  process.env.PATH = bin;
  const claude = join(bin, 'claude');
  const signal = AbortSignal.timeout(5_000);
  await writeFile(claude, '#!/bin/sh\n/bin/cat >/dev/null\nkill -KILL $$\n', { mode: 0o700 });
  await assert.rejects(askGtdHelper('Choose.', {}, signal, { distinguishTimeout: true }),
    { code: null, signal: 'SIGKILL', killed: false });

  await writeFile(claude, '#!/bin/sh\nexec /bin/sleep 60\n', { mode: 0o700 });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const kills = t.mock.method(ChildProcess.prototype, 'kill').mock;
  let settled = 0;
  const results = Promise.allSettled([
    chooseProjectEmoji('Garden', signal),
    askGtdHelper('Choose.', {}, signal, { distinguishTimeout: true }),
  ].map(result => result.finally(() => { settled++; })));

  t.mock.timers.tick(11_999);
  await setImmediate();
  assert.equal(settled, 0);
  assert.equal(kills.callCount(), 0);

  t.mock.timers.tick(1);
  assert.deepEqual(kills.calls.map(call => call.result), [true, true]);
  const [emoji, title] = await results;
  assert.equal(emoji.status, 'rejected');
  assert.equal(emoji.reason.signal, 'SIGKILL');
  assert.equal(title.status, 'rejected');
  assert.ok(title.reason instanceof GtdHelperTimeout);
  const pids = kills.calls.map(call => call.this.pid);
  assert.equal(new Set(pids).size, 2);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

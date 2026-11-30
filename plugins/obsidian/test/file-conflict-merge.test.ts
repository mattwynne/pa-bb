import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileMerge } from '../adapters/file-conflict-merge.ts';
import { ConflictSweeper, resolveNoteConflict } from '../adapters/conflict-sweeper.ts';
import { MAX_NOTE_BYTES } from '../core/ports.ts';
import { receiptsFixture } from './receipt-fixture.ts';

const target = { mirrorId: 'one', revision: 1 };
const path = 'Private synthetic example.md';
const localCopy = `${path}.bb-conflict1`, incomingCopy = `${path}.icloud-conflict1`;
const filler = Array.from({ length: 1500 }, (_, index) => `Unchanged synthetic paragraph ${index} is filler for the shared section.\n`).join('');
const note = (first: string, last: string) => `# First\n${first}\n${filler}\n# Last\n${last}\n`;
const local = note('first local change', 'last original');
const incoming = note('first original', 'last incoming change');
const merged = note('first local change', 'last incoming change');
const signal = new AbortController().signal;

async function vault(t: test.TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'obsidian-long-merge-test-'));
  const root = join(folder, 'vault');
  await mkdir(root);
  const applied: string[] = [];
  const { fs, db } = receiptsFixture(root, join(folder, 'receipts.db'), undefined, row => applied.push(row.operationId));
  t.after(async () => { db.close(); await rm(folder, { recursive: true, force: true }); });
  await writeFile(join(root, localCopy), local);
  await writeFile(join(root, incomingCopy), incoming);
  return { fs, root, applied };
}

test('automatic sweep keeps the long-pair ceiling and explicit merge applies one guarded result', async t => {
  const { fs, root, applied } = await vault(t);
  const { agentMerge } = await import('../adapters/conflict-merge.ts');
  const reports: string[] = [];
  const sweeper = new ConflictSweeper(fs, () => [target], agentMerge(null!), outcome => reports.push(outcome));
  await sweeper.sweep(signal);
  assert.deepEqual(reports, ['capacity']);
  assert.deepEqual((await readdir(root)).sort(), [localCopy, incomingCopy]);

  let workspace = '';
  const merge = fileMerge(async (args, cwd, _, filesystem) => {
    workspace = dirname(cwd);
    assert.ok(args.includes('approval_policy="never"'));
    assert.ok(args.includes('permissions.obsidian_merge.network.enabled=false'));
    assert.ok(!args.join('\n').includes(path));
    assert.ok(!args.join('\n').includes('Unchanged synthetic paragraph'));
    assert.deepEqual(filesystem, {
      ':minimal': 'read', [join(workspace, 'local.md')]: 'read', [join(workspace, 'incoming.md')]: 'read', [cwd]: 'write',
    });
    assert.equal(await readFile(join(workspace, 'local.md'), 'utf8'), local);
    assert.equal(await readFile(join(workspace, 'incoming.md'), 'utf8'), incoming);
    await writeFile(join(cwd, 'result.md'), merged);
  });
  const operationId = randomUUID();
  assert.equal(await resolveNoteConflict(fs, target, path, merge, signal, operationId, true), 'merged');
  await assert.rejects(access(workspace), { code: 'ENOENT' });
  assert.deepEqual(await readdir(root), [path]);
  assert.equal(await readFile(join(root, path), 'utf8'), merged);
  assert.deepEqual(applied, [operationId]);
});

test('publication refuses a changed incoming copy after the worker finishes', async t => {
  const { fs, root, applied } = await vault(t);
  let workspace = '';
  const newer = incoming.replace('last incoming change', 'last revised');
  const merge = fileMerge(async (_, cwd) => {
    workspace = dirname(cwd);
    await writeFile(join(root, incomingCopy), newer);
    await writeFile(join(cwd, 'result.md'), merged);
  });
  await assert.rejects(resolveNoteConflict(fs, target, path, merge, signal, 'stale', true), { category: 'conflict' });
  await assert.rejects(access(workspace), { code: 'ENOENT' });
  assert.equal(await readFile(join(root, localCopy), 'utf8'), local);
  assert.equal(await readFile(join(root, incomingCopy), 'utf8'), newer);
  assert.deepEqual(applied, []);
});

test('invalid results and failed workers keep both copies and remove temporary files', async t => {
  const cases = [
    ['absent', async () => {}, 'invalid_result'],
    ['empty', (file: string) => writeFile(file, '  \n'), 'invalid_result'],
    ['bad UTF-8', (file: string) => writeFile(file, Buffer.of(255)), 'invalid_result'],
    ['NUL', (file: string) => writeFile(file, 'a\0b'), 'invalid_result'],
    ['marker', (file: string) => writeFile(file, `${merged}\n<<<<<<< local\r\n`), 'invalid_result'],
    ['oversized', (file: string) => writeFile(file, Buffer.alloc(MAX_NOTE_BYTES + 1)), 'invalid_result'],
    ['link', (file: string, workspace: string) => symlink(join(workspace, 'local.md'), file), 'invalid_result'],
    ['shared lines lost', (file: string) => writeFile(file, '# First\nDropped the shared section\n'), 'rejected'],
    ['worker throws', async () => { throw new Error('synthetic private diagnostic'); }, 'worker_unavailable'],
  ] as const;
  for (const [name, produce, outcome] of cases) await t.test(name, async child => {
    const { fs, root, applied } = await vault(child);
    let workspace = '';
    const merge = fileMerge(async (_, cwd) => {
      workspace = dirname(cwd);
      await produce(join(cwd, 'result.md'), workspace);
    });
    const operation = resolveNoteConflict(fs, target, path, merge, signal, 'invalid', true);
    if (outcome === 'rejected') assert.equal(await operation, outcome);
    else await assert.rejects(operation, { category: outcome, message: outcome });
    await assert.rejects(access(workspace), { code: 'ENOENT' });
    assert.deepEqual((await readdir(root)).sort(), [localCopy, incomingCopy]);
    assert.deepEqual(applied, []);
  });
});

test('cancellation while merging removes the workspace and leaves the conflict open', async t => {
  const { fs, root, applied } = await vault(t);
  const stop = new AbortController();
  let workspace = '';
  const merge = fileMerge(async (_, cwd) => {
    workspace = dirname(cwd);
    await writeFile(join(cwd, 'result.md'), merged);
    stop.abort();
  });
  await assert.rejects(resolveNoteConflict(fs, target, path, merge, stop.signal, 'cancelled', true), { category: 'cancelled' });
  await assert.rejects(access(workspace), { code: 'ENOENT' });
  assert.deepEqual((await readdir(root)).sort(), [localCopy, incomingCopy]);
  assert.deepEqual(applied, []);
});

test('the exact-path command returns a receipt ID and redacts diagnostics on refusal', async () => {
  const { createFakePluginHost } = await import('@get-bb/plugin-sdk/testing');
  const { plugin } = await import('../server.ts');
  const { CatalogFake, FilesFake, MemoryState } = await import('./fakes.ts');
  const host = createFakePluginHost({ pluginId: 'obsidian' });
  await plugin(host.bb, { catalog: new CatalogFake(), files: new FilesFake(), repository: new MemoryState() });
  try {
    const refused = await host.harness.behavior.runCli(['merge-conflict', '--vault-id', 'private-vault', '--path', '../private-note.md']);
    assert.equal(refused.exitCode, 1);
    const { operationId, outcome } = JSON.parse(refused.stdout ?? '');
    assert.match(operationId, /^[0-9a-f-]{36}$/);
    assert.equal(outcome, 'invalid_path');
    const diagnostics = JSON.stringify({ refused, logs: host.harness.inspection.logEntries });
    assert.match(diagnostics, /Obsidian conflict_merge invalid_path/);
    assert.doesNotMatch(diagnostics, /private-vault|private-note/);
  } finally { await host.harness.lifecycle.dispose(); }
});

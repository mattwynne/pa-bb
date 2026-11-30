import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, unlink, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type Database from 'better-sqlite3';
import { OrphanedCopies } from '../adapters/orphaned-copy.ts';
import { FileStore } from '../adapters/file-store.ts';
import { RcloneProcess } from '../adapters/rclone-process.ts';
import { MirrorRuntime } from '../adapters/mirror-runtime.ts';
import { syncArguments } from '../adapters/rclone-cloud-provider.ts';
import { plugin } from '../server.ts';
import { plugin as obsidian } from '../../obsidian/server.ts';
import { MemoryState } from './fakes.ts';

const text = Buffer.from('# Synthetic note\r\nCafé\r\n');
const path = 'Notes/Example.md';
const duplicate = path + '.bb-conflict1';
const target = { mirrorId: 'one', revision: 7, path };
const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'obsidian' } };

test('orphan evidence is exact, live, bounded in time, and rejects changes before mirror removal', async t => {
  const directory = await mkdtemp('/tmp/orphaned-copy-');
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = join(directory, 'mirror');
  await mkdir(join(root, 'Notes'), { recursive: true });
  const original = join(root, path), copy = join(root, duplicate);
  await writeFile(original, text);
  await writeFile(copy, text);
  let now = 0;
  let cloud = '[]';
  let fail = false;
  const diagnostic: string[] = [];
  const cleanup = new OrphanedCopies(directory, new FileStore(join(directory, 'legacy')), async () => {
    if (fail) throw new Error('PRIVATE_CONTENT_AND_CREDENTIALS');
    return cloud;
  }, () => now);
  const inspect = () => cleanup.inspect(root, target, () => {});
  const apply = (token: string, selected = target) => cleanup.cleanup(root, selected, token, 'fake:remote', directory, () => {}, failure => diagnostic.push(failure));
  const token = (await inspect())!.token;
  assert.equal((await inspect())!.duplicatePath, duplicate);
  await assert.rejects(apply(token, { ...target, revision: 8 }), /conflict/);
  await assert.rejects(apply(token, { ...target, path: 'Notes/Other.md' }), /conflict/);
  await writeFile(copy, 'Differing copy');
  assert.equal(await inspect(), null);
  await assert.rejects(apply(token), /conflict/);
  await writeFile(copy, text);
  await assert.rejects(apply(token), /conflict/);
  const second = (await inspect())!.token;
  await writeFile(original, 'Differing canonical');
  await assert.rejects(apply(second), /conflict/);
  await writeFile(original, text);
  const third = (await inspect())!.token;
  await writeFile(join(root, path + '.icloud-conflict2'), text);
  assert.equal(await inspect(), null);
  await assert.rejects(apply(third), /conflict/);
  await unlink(join(root, path + '.icloud-conflict2'));
  now += 300001;
  await assert.rejects(apply(third), /conflict/);
  const fourth = (await inspect())!.token;
  cloud = JSON.stringify([{ Name: 'Example.md.icloud-conflict2', IsDir: false, Size: text.length, ModTime: new Date().toISOString() }]);
  assert.deepEqual(await apply(fourth), { status: 'blocked', dependency: 'cloud_versions_changed' });
  fail = true;
  assert.deepEqual(await apply(fourth), { status: 'blocked', dependency: 'cloud_evidence_unavailable' });
  assert.deepEqual(diagnostic, ['unavailable']);
  assert.deepEqual(await readFile(original), text);
  assert.deepEqual(await readFile(copy), text);
  fail = false;
  cloud = '[]';
  const cleaned = await apply(fourth);
  assert.equal(cleaned.status, 'cloud_absence_verified');
  await assert.rejects(readFile(copy), { code: 'ENOENT' });
  await assert.rejects(apply(fourth), /conflict/);
  const recovery = new OrphanedCopies(directory, new FileStore(join(directory, 'legacy')), async () => '[]');
  assert.deepEqual(await recovery.verify(root, target, fourth, 'fake:remote', () => {}, () => {}), cleaned);
  assert.deepEqual(await recovery.verify(root, { ...target, path: 'Other.md' }, fourth, 'fake:remote', () => {}, () => {}), { status: 'unknown_recovery_id' });
});

test('BB agent cleanup archives a duplicate, then native bisync propagates its removal on a synthetic alias', {
  skip: process.platform !== 'linux' || !process.env.RCLONE_TEST_BINARY, timeout: 40_000,
}, async t => {
  const host = createFakePluginHost({ pluginId: 'icloud' });
  const root = join(dirname(host.bb.storage.database().name), 'sync');
  const archive = join(root, 'orphaned-conflict-recovery');
  const local = join(root, 'mirrors', 'one');
  const baseline = join(root, 'baselines', 'one');
  const generated = await mkdtemp('/tmp/orphaned-native-');
  const remote = join(generated, 'generated');
  const worker = new RcloneProcess(root, process.env.RCLONE_TEST_BINARY!);
  t.after(async () => { await host.harness.lifecycle.dispose(); await worker.stop(); await rm(generated, { recursive: true, force: true }); });
  await mkdir(join(remote, 'Notes'), { recursive: true });
  await writeFile(join(remote, path), text);
  await mkdir(local, { recursive: true });
  await mkdir(baseline, { recursive: true });
  await worker.ensure();
  await worker.call('config/create', { name: 'icloud', type: 'alias', parameters: { remote: generated }, opt: { nonInteractive: true } });
  await worker.run(syncArguments('icloud:generated', local, baseline, true));
  await writeFile(join(baseline, 'initialized'), '1', { mode: 0o600 });
  const repository = new MemoryState();
  repository.value.connected = true;
  repository.value.mirrors = [{ id: 'one', folder: { id: Buffer.from('generated').toString('base64url'), name: 'Generated', ancestors: [] },
    initialized: true, enabled: true, phase: 'ready', lastSuccess: null, failure: null, blocker: null }];
  const runtime = new MirrorRuntime(root, host.bb.storage.database() as Database.Database, worker,
    new FileStore(join(root, 'note-operations')), () => repository.value);
  await plugin(host.bb, { repository, worker, runtime });
  const rpc = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input, caller);
  const consumer = createFakePluginHost({ pluginId: 'obsidian' });
  t.after(() => consumer.harness.lifecycle.dispose());
  await consumer.bb.storage.kv.set('connected-vaults', { revision: 7, vaultIds: ['one'], names: { one: 'Generated' }, pending: [] });
  const sdk = { ...consumer.bb.sdk, plugins: {
    async list() { return { plugins: [{ id: 'icloud', enabled: true, status: 'running' }] }; },
    async callRpc({ method, input, outputSchema }: { method: string; input: unknown; outputSchema: { parse(value: unknown): unknown } }) {
      return outputSchema.parse(await rpc(method, input));
    },
  } } as unknown as BbPluginApi['sdk'];
  await obsidian({ ...consumer.bb, sdk } as unknown as Parameters<typeof obsidian>[0]);
  const settings = await consumer.harness.behavior.callRpc('status', null);
  assert.equal((settings as { setup: string }).setup, 'ready');
  const note = { vaultId: 'one', path };
  const tool = async (name: string, input: unknown) => {
    const response = await consumer.harness.behavior.callAgentTool(name, input);
    assert.ok(typeof response !== 'string');
    const content = response.content[0];
    assert.equal(content?.type, 'text');
    assert.equal(response.isError, undefined, content?.text);
    return JSON.parse(content.text);
  };
  await writeFile(join(local, duplicate), text);
  await writeFile(join(remote, duplicate), text);
  await assert.rejects(host.harness.behavior.callRpc('fileInspectOrphan', { ...target, version: 1 }), /Only.*Obsidian/);
  const inspect = () => tool('obsidian_status', note);
  const initial = await inspect();
  assert.equal(initial.conflictFailure, 'incoming_missing');
  assert.equal(initial.orphanedDuplicate.duplicatePath, duplicate);
  assert.equal(initial.orphanedConflictAccessVersion, 1);
  const act = async (token: string, action: string) => (await tool('obsidian_orphaned_conflict', { ...note, token, action })).result;
  assert.deepEqual(await act(initial.orphanedDuplicate.token, 'cleanup'), { status: 'blocked', dependency: 'baseline_required' });
  assert.deepEqual(await readFile(join(local, duplicate)), text);

  const scan = () => runtime.run(syncArguments('icloud:generated', local, baseline, false));
  await scan();
  const { orphanedDuplicate: inspected } = await inspect();
  const old = await stat(join(remote, duplicate));
  // Same size and original mtime cannot stand in for remote bytes.
  await writeFile(join(remote, duplicate), Buffer.alloc(text.length, 65));
  const { utimes } = await import('node:fs/promises');
  await utimes(join(remote, duplicate), old.atime, old.mtime);
  assert.deepEqual(await act(inspected.token, 'cleanup'), { status: 'blocked', dependency: 'cloud_versions_changed' });
  await writeFile(join(remote, duplicate), text);
  // Normalize the synthetic remote version into the native baseline.
  await scan();
  const { orphanedDuplicate: ready } = await inspect();
  const pending = await act(ready.token, 'cleanup');
  assert.equal(pending.status, 'mirror_removed');
  assert.equal(pending.dependency, 'native_bisync_pending');
  assert.equal(pending.recoveryId, ready.token);
  assert.deepEqual(await readFile(join(local, path)), text);
  assert.deepEqual(await readFile(join(remote, duplicate)), text);
  await assert.rejects(readFile(join(local, duplicate)), { code: 'ENOENT' });
  const saved = JSON.parse(await readFile(join(archive, ready.token + '.json'), 'utf8'));
  assert.deepEqual(Buffer.from(saved.bytes, 'base64'), text);
  assert.equal(saved.duplicatePath, duplicate);
  assert.deepEqual(await act(ready.token, 'verify'), pending);
  await scan();
  assert.equal((await act(ready.token, 'verify')).status, 'cloud_absence_verified');
  await scan();
  assert.equal((await act(ready.token, 'verify')).status, 'cloud_absence_verified');
  for (const side of [local, remote]) {
    assert.deepEqual(await readFile(join(side, path)), text);
    await assert.rejects(readFile(join(side, duplicate)), { code: 'ENOENT' });
  }
});

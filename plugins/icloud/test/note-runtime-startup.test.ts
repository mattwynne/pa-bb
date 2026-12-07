// Generated local Linux fixtures. The real plugin entry point must acquire
// ownership before sync-state writes as well as before overlay migrations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { lstat, mkdir, rename, writeFile } from 'node:fs/promises';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { RcloneProcess } from '../adapters/rclone-process.ts';
import { MemoryState } from './fakes.ts';
import { FileStore } from '../adapters/file-store.ts';
import { MirrorRuntime } from '../adapters/mirror-runtime.ts';
import { emptyState } from '../core/ports.ts';
const enabled = process.platform === 'linux' && !!process.env.RCLONE_TEST_BINARY && process.env.ICLOUD_RUNTIME_NATIVE === '1';

test('plugin startup cannot write sync state or migrate history before owning the native generation', { skip: !enabled, timeout: 20000 }, async () => {
  const host = createFakePluginHost({ pluginId: 'icloud' });
  const db = host.bb.storage.database();
  const root = join(dirname(db.name), 'sync');
  const owner = new RcloneProcess(root, process.env.RCLONE_TEST_BINARY!);
  const candidate = new RcloneProcess(root, process.env.RCLONE_TEST_BINARY!);
  const repository = new MemoryState();
  let saves = 0;
  const save = repository.save.bind(repository);
  repository.save = async state => { saves++; await save(state); };
  try {
    await owner.ensure();
    await assert.rejects(plugin(host.bb, { repository, worker: candidate }), (error: any) => error.category === 'busy');
    assert.equal(saves, 0, 'a rejected replacement must not rewrite the predecessor sync state');
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'icloud_%'").all(), [], 'history and note migrations both require ownership');
    assert.match(JSON.stringify(host.harness.inspection.logEntries), /iCloud mirror_owner busy/);
  } finally {
    await candidate.stop(); await owner.stop(); await host.harness.lifecycle.dispose();
  }
});

test('failed plugin initialization releases acquired ownership without leaking raw storage errors', { skip: !enabled, timeout: 20000 }, async () => {
  const host = createFakePluginHost({ pluginId: 'icloud' });
  const root = join(dirname(host.bb.storage.database().name), 'sync');
  const candidate = new RcloneProcess(root, process.env.RCLONE_TEST_BINARY!);
  const replacement = new RcloneProcess(root, process.env.RCLONE_TEST_BINARY!);
  const repository = new MemoryState();
  repository.save = async () => { throw new Error('sentinel-private-storage-content'); };
  try {
    await assert.rejects(plugin(host.bb, { repository, worker: candidate }), (error: any) => error.category === 'unavailable' && !String(error).includes('sentinel'));
    await replacement.ensure();
    assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /sentinel-private-storage-content/);
    assert.match(JSON.stringify(host.harness.inspection.logEntries), /iCloud startup unknown/);
  } finally {
    await candidate.stop(); await replacement.stop(); await host.harness.lifecycle.dispose();
  }
});

test('lockless startup serves only the existing direct grant and observes current revocation and maintenance', { skip: !enabled, timeout: 20000 }, async () => {
  const host = createFakePluginHost({ pluginId: 'icloud' });
  const db = host.bb.storage.database();
  const root = join(dirname(db.name), 'sync');
  const directory = join(root, 'mirrors/one');
  const baseline = join(root, 'baselines/one');
  const owner = new RcloneProcess(root, process.env.RCLONE_TEST_BINARY!);
  const candidate = new RcloneProcess(root, process.env.RCLONE_TEST_BINARY!);
  const state = emptyState();
  state.mirrors.push({ id: 'one', folder: { id: 'b25l', name: 'Generated', ancestors: [] }, initialized: true,
    enabled: false, phase: 'paused', failure: null, blocker: null, lastSuccess: null });
  const runtime = new MirrorRuntime(root, db, owner, new FileStore(join(root, 'note-operations')), () => state);
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'obsidian' } };
  const rpc = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input, caller);
  const request = { mirrorId: 'one', revision: 7 };
  const repository = { load: async () => structuredClone(state), save: async () => assert.fail('lockless sync state write') };
  try {
    await owner.ensure();
    await owner.call('config/create', { name: 'icloud', type: 'alias', parameters: { remote: root }, opt: { nonInteractive: true } });
    await mkdir(directory); await mkdir(baseline);
    await writeFile(join(baseline, 'initialized'), '1', { mode: 0o600 });
    await runtime.start(); runtime.configure(7, ['one']);
    const grant = await runtime.mirrorDirectoryGrant('one', 7);

    await plugin(host.bb, { repository, worker: candidate });
    assert.deepEqual(await rpc('mirrorDirectoryGrant', request), grant);
    assert.deepEqual(await rpc('mirrorConfigure', { version: 1, revision: 7, mirrorIds: ['one'] }), { ok: true, value: { revision: 7 } });
    assert.equal((await rpc('mirrorConfigure', { version: 1, revision: 8, mirrorIds: ['one'] }) as { ok: boolean }).ok, false);
    assert.equal(db.prepare('SELECT revision FROM icloud_note_admission').pluck().get(), 7);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='icloud_sync_runs'").get(), undefined);
    await assert.rejects(host.harness.behavior.callRpc('mirrorDirectoryGrant', request), { code: 'forbidden' });
    await assert.rejects(host.harness.behavior.callRpc('pause', { id: 'one' }));

    const info = await lstat(directory);
    await rename(directory, directory + '-retained'); await mkdir(directory);
    await assert.rejects(rpc('mirrorDirectoryGrant', request), { code: 'conflict' });
    await rename(directory, directory + '-replacement'); await rename(directory + '-retained', directory);
    assert.equal((await lstat(directory)).ino, info.ino);
    state.mirrors[0].phase = 'retained';
    await assert.rejects(rpc('mirrorDirectoryGrant', request), { code: 'conflict' });
    state.mirrors[0].phase = 'paused';
    state.maintenance = { hold: { runId: '528161ae-1ed1-4cbc-99cd-8e8354155310', enabledIds: [] }, lastRestore: null };
    await assert.rejects(rpc('mirrorDirectoryGrant', request), /maintenance/);
    const held = await rpc('status', null) as { maintenance: { admissionPaused: boolean; ready: boolean } };
    assert.equal(held.maintenance.admissionPaused, true);
    assert.equal(held.maintenance.ready, false, 'a generation without ownership cannot attest a drained hold');
    delete state.maintenance;

    runtime.configure(8, []);
    await assert.rejects(rpc('mirrorDirectoryGrant', request), { code: 'forbidden' });
    await assert.rejects(rpc('mirrorDirectoryGrant', { ...request, revision: 8 }), { code: 'forbidden' });
  } finally {
    await host.harness.lifecycle.dispose(); await candidate.stop(); await runtime.stop();
  }
});

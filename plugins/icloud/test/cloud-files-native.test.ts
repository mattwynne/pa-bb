import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { MirrorRuntime, accountFingerprint } from '../adapters/mirror-runtime.ts';
import { RcloneProcess } from '../adapters/rclone-process.ts';
import { RcloneCloudFiles } from '../adapters/rclone-cloud-files.ts';
import { FileStore } from '../adapters/file-store.ts';
import { threadFileSaver } from '../adapters/thread-file.ts';
import { CloudFiles, CloudFileError } from '../core/cloud-files.ts';
import { emptyState } from '../core/ports.ts';
import type { Mirror } from '../core/ports.ts';

const version = spawnSync('rclone', ['version'], { encoding: 'utf8' });
const native = process.platform === 'linux' && /^rclone v1\.(?:75\.2|76\.[01])\r?\n/.test(version.stdout ?? '');

test('native daemon reads list and stream one exact file without touching mirror state', { skip: !native, timeout: 60_000 }, async () => {
  const temp = await mkdtemp('/tmp/icloud-cloud-files-native-');
  const root = join(temp, 'worker'), remote = join(temp, 'remote'), storage = join(temp, 'thread');
  const { bb, harness } = createFakePluginHost({ pluginId: 'icloud' });
  const db = bb.storage.database() as Database.Database;
  const worker = new RcloneProcess(root);
  const runtime = new MirrorRuntime(root, db, worker, new FileStore(join(temp, 'notes')), emptyState);
  const bytes = Buffer.from('%PDF-1.7 generated synthetic receipt\n');
  const folder = 'Inbox Files';
  const mirror: Mirror = { id: 'inbox', folder: { id: Buffer.from(folder).toString('base64url'), name: folder, ancestors: [] },
    initialized: true, enabled: false, phase: 'paused', failure: 'sync_failed', blocker: null, lastSuccess: null };
  try {
    await mkdir(join(remote, folder, 'Scans'), { recursive: true }); await mkdir(storage);
    await writeFile(join(remote, folder, 'receipt-1234 café.pdf'), bytes);
    await writeFile(join(remote, folder, 'other.txt'), 'other');
    await worker.call('config/create', { name: 'icloud', type: 'alias', parameters: { remote }, opt: { nonInteractive: true } });
    await runtime.start();
    const files = new CloudFiles(new RcloneCloudFiles(worker, runtime));
    const signal = AbortSignal.timeout(30_000);
    const save = threadFileSaver(async () => storage);

    // Never bind an account from a read: an unbound install refuses.
    await assert.rejects(files.list(mirror, { folderId: 'inbox' }, signal), (error: Error) => (error as { category?: string }).category === 'source_changed');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM icloud_note_account').get() as { n: number }).n, 0);
    db.prepare('INSERT INTO icloud_note_account(id, fingerprint) VALUES (1, ?)').run(accountFingerprint({ type: 'alias', remote })!);

    const listed = await files.list(mirror, { folderId: 'inbox', nameFilter: 'RECEIPT' }, signal);
    assert.equal(listed.matched, 1);
    assert.equal(listed.entries[0].path, 'receipt-1234 café.pdf');
    assert.equal(listed.entries[0].size, bytes.length);
    const fetched = await files.fetch(mirror, { folderId: 'inbox', path: listed.entries[0].path, expectedSize: listed.entries[0].size, expectedModTime: listed.entries[0].modTime }, save, signal);
    assert.equal(fetched.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.deepEqual(await readFile(join(storage, fetched.path)), bytes);

    await assert.rejects(files.fetch(mirror, { folderId: 'inbox', path: 'Scans' }, save, signal), (error: Error) => error instanceof CloudFileError && error.code === 'not_a_file');
    await assert.rejects(files.fetch(mirror, { folderId: 'inbox', path: 'missing.pdf' }, save, signal), (error: Error) => error instanceof CloudFileError && error.code === 'not_found');

    // Exclusive mirror file access refuses cloud reads.
    let release!: () => void;
    const held = worker.withFiles(() => new Promise<void>(resolve => { release = resolve; }));
    await new Promise(resolve => setImmediate(resolve));
    await assert.rejects(files.list(mirror, { folderId: 'inbox' }, signal), (error: Error) => (error as { category?: string }).category === 'busy');
    release(); await held;

    // A different bound account refuses before any listing.
    db.prepare('UPDATE icloud_note_account SET fingerprint=? WHERE id=1').run('0'.repeat(64));
    await assert.rejects(files.list(mirror, { folderId: 'inbox' }, signal), (error: Error) => (error as { category?: string }).category === 'source_changed');

    // Reads create nothing under the mirror or baseline roots.
    assert.deepEqual(await readdir(join(root, 'mirrors')), []);
    assert.deepEqual(await readdir(join(root, 'baselines')), []);
    assert.deepEqual((await readdir(storage, { recursive: true })).length, 3);
  } finally { await runtime.stop(); await harness.lifecycle.dispose(); await rm(temp, { recursive: true, force: true }); }
});

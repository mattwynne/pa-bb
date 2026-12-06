import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat, utimes } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { RcloneProcess } from '../adapters/rclone-process.ts';
import { RcloneCloudProvider } from '../adapters/rclone-cloud-provider.ts';
import { CloudError } from '../core/ports.ts';
import type { Mirror } from '../core/ports.ts';
import { MemoryState } from './fakes.ts';
import { statusSchema } from '../contract.ts';
import { diagnosticsSchema } from '../core/diagnostics.ts';

const binary = process.env.RCLONE_TEST_BINARY;
const mirror: Mirror = { id: 'mirror-1', folder: { id: Buffer.from('Test Vault').toString('base64url'), name: 'Test Vault', ancestors: [] }, initialized: false, enabled: false, phase: 'paused', lastSuccess: null, failure: null, blocker: null };

// Startup deliberately restores the remote connection in the background. Wait
// for that read-only boundary rather than race a consent action against it.
async function loadAfterRestore(host: ReturnType<typeof createFakePluginHost>, provider: RcloneCloudProvider, repository: MemoryState) {
  const verify = provider.verifyConnection.bind(provider); let completed!: () => void;
  const restored = new Promise<void>(resolve => { completed = resolve; });
  provider.verifyConnection = async () => { try { await verify(); } finally { completed(); } };
  await plugin(host.bb, { provider, repository });
  await restored; await new Promise<void>(resolve => setImmediate(resolve));
}

test('native deletion guard stops scheduling and Retry recovers the same mirror after missing entries return', { skip: !binary, timeout: 30_000 }, async () => {
  const root = await mkdtemp('/tmp/icloud-delete-guard-');
  const cloud = root + '/cloud/Test Vault';
  await mkdir(cloud, { recursive: true });
  const host = createFakePluginHost({ pluginId: 'icloud' });
  const { behavior, inspection, lifecycle } = host.harness;
  const workerRoot = join(dirname(host.bb.storage.database().name), 'sync');
  const worker = new RcloneProcess(workerRoot, binary), repository = new MemoryState();
  repository.value.connected = true;
  const commands: string[][] = [];
  const run = worker.run.bind(worker);
  worker.run = (args, capture, report) => { commands.push(args); return run(args, capture, report); };
  const absent = ['sentinel-private-1', 'sentinel-private-2', 'sentinel-private-3', 'sentinel-private-4'];
  const conflicts = ['note.bb-conflict1', 'note.icloud-conflict1'];
  const status = async () => statusSchema.parse(await behavior.callRpc('status', null));
  try {
    for (const name of [...absent, ...conflicts]) await writeFile(cloud + '/' + name, name);
    await worker.call('config/create', { name: 'icloud', type: 'alias', parameters: { remote: root + '/cloud' }, opt: { nonInteractive: true } });
    await plugin(host.bb, { worker, repository });
    for (let i = 0; i < 100 && (await status()).connectionCheck === 'unknown'; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal((await status()).connectionCheck, 'verified');
    await behavior.callRpc('browse', { parent: null });
    const selected = statusSchema.parse(await behavior.callRpc('select', { folderId: mirror.folder.id })).mirrors[0];
    const initial = statusSchema.parse(await behavior.callRpc('enable', { id: selected.id })).mirrors[0];
    assert.equal(initial.phase, 'ready');
    const local = join(workerRoot, 'mirrors', selected.id);
    commands.length = 0;
    const saved = await Promise.all(absent.map(async name => ({ name, time: (await stat(cloud + '/' + name)).mtime })));
    for (const name of absent) await rm(cloud + '/' + name);

    await behavior.runSchedule('selected-folder-sync');
    const blocked = (await status()).mirrors[0];
    const proof = { kind: 'command_exit', exitCode: 1, deletionGuard: { side: 'cloud', missing: 4, previous: 6 } };
    assert.equal(blocked.phase, 'failed');
    assert.equal(blocked.failure, 'deletion_guard');
    assert.equal(blocked.blocker, 'deletion_guard');
    assert.equal(blocked.retryPending, false);
    assert.equal(blocked.lastSuccess, initial.lastSuccess);
    assert.equal(blocked.local.available, true);
    assert.deepEqual(blocked.lastFault?.evidence, proof);
    assert.deepEqual((await readdir(local)).sort(), [...absent, ...conflicts].sort());
    assert.deepEqual(await Promise.all(conflicts.map(name => readFile(local + '/' + name, 'utf8'))), conflicts);
    await behavior.runSchedule('selected-folder-sync');
    assert.equal(commands.length, 1);

    const history = diagnosticsSchema.parse(await behavior.callRpc('diagnostics', null));
    assert.deepEqual(history.runs.at(-1)?.evidence, proof);
    const logs = JSON.stringify(inspection.logEntries);
    assert.match(logs, /sync\/checking deletion_guard .*exit=1 side=cloud missing=4 previous=6/);
    assert.doesNotMatch(JSON.stringify(history) + logs, /sentinel-private|icloud-delete-guard-/);

    const runId = randomUUID();
    const pause = await behavior.runCli(['maintenance', 'pause', '--run-id', runId, '--json']);
    assert.equal(pause.exitCode, 0);
    for (let i = 0; i < 100 && !(await status()).maintenance?.ready; i++) await new Promise(resolve => setTimeout(resolve, 20));
    const restore = await behavior.runCli(['maintenance', 'restore', '--run-id', runId, '--json']);
    assert.deepEqual(JSON.parse(restore.stdout!).lastRestore, { runId, restored: 0, leftPaused: 1 });
    const paused = (await status()).mirrors[0];
    assert.equal(paused.enabled, false);
    assert.equal(paused.blocker, 'deletion_guard');
    assert.equal(paused.local.available, true);
    assert.deepEqual(paused.lastFault?.evidence, proof);

    for (const { name, time } of saved) {
      const path = cloud + '/' + name;
      await writeFile(path, name); await utimes(path, time, time);
    }
    const result = await behavior.runCli(['folder', 'retry', '--folder-id', selected.id, '--json']);
    assert.equal(result.exitCode, 0);
    assert.equal(JSON.parse(result.stdout!).folder.phase, 'ready');
    const recovered = (await status()).mirrors[0];
    assert.equal(recovered.id, selected.id);
    assert.equal(recovered.initialized, true);
    assert.equal(recovered.blocker, null);
    assert.notEqual(recovered.lastSuccess, initial.lastSuccess);
    assert.equal(await readFile(join(workerRoot, 'baselines', selected.id, 'initialized'), 'utf8'), '1');
    assert.deepEqual(await Promise.all(conflicts.map(name => readFile(local + '/' + name, 'utf8'))), conflicts);
    assert.equal(commands.length, 2);
    assert.ok(commands.every(args => !args.includes('--resync') && !args.includes('--force')));
  } finally { await lifecycle.dispose().catch(() => {}); await worker.stop(); await rm(root, { recursive: true }); }
});

test('fresh mirror recovery keeps old bytes and baselines after a native cloud-side deletion stop', { skip: !binary, timeout: 60_000 }, async () => {
  const root = await mkdtemp('/tmp/icloud-fresh-after-delete-');
  const cloud = join(root, 'cloud', 'Test Vault');
  await mkdir(cloud, { recursive: true });
  const host = createFakePluginHost({ pluginId: 'icloud' });
  const { behavior, inspection, lifecycle } = host.harness;
  const workerRoot = join(dirname(host.bb.storage.database().name), 'sync');
  const worker = new RcloneProcess(workerRoot, binary);
  const repository = new MemoryState();
  repository.value.connected = true;
  const originalRun = worker.run.bind(worker);
  const commands: string[][] = [];
  worker.run = (args, capture, report) => { commands.push(args); return originalRun(args, capture, report); };
  const readFiles = async (path: string) => Object.fromEntries(await Promise.all(
    (await readdir(path)).sort().map(async name => [name, await readFile(join(path, name), 'utf8')]),
  ));
  const status = async () => statusSchema.parse(await behavior.callRpc('status', null));
  const absent = ['removed-one', 'removed-two', 'removed-three', 'removed-four'];
  try {
    for (const name of [...absent, 'keep-one', 'keep-two']) await writeFile(join(cloud, name), `cloud ${name}`);
    await worker.call('config/create', { name: 'icloud', type: 'alias', parameters: { remote: join(root, 'cloud') }, opt: { nonInteractive: true } });
    const originalCall = worker.call.bind(worker);
    let remoteIdentity = 'selected-drive-id#earlier-etag';
    worker.call = async (method, input) => {
      const result = await originalCall(method, input);
      if (method === 'operations/list' && input.remote === '' && Array.isArray(result.list))
        for (const item of result.list) if (item.IsDir && item.Name === 'Test Vault') item.ID = remoteIdentity;
      if (method === 'operations/stat' && input.remote === 'Test Vault' && result.item?.IsDir) result.item.ID = remoteIdentity;
      return result;
    };
    await plugin(host.bb, { worker, repository });
    for (let i = 0; i < 100 && (await status()).connectionCheck === 'unknown'; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal((await status()).connectionCheck, 'verified');
    await behavior.callRpc('browse', { parent: null });
    const old = statusSchema.parse(await behavior.callRpc('select', { folderId: mirror.folder.id })).mirrors[0];
    await behavior.callRpc('enable', { id: old.id });
    const oldPath = join(workerRoot, 'mirrors', old.id);
    const oldBaseline = join(workerRoot, 'baselines', old.id);
    for (const name of absent) await rm(join(cloud, name));
    await writeFile(join(oldPath, 'keep-one'), 'unuploaded local edit');
    await writeFile(join(oldPath, 'local-only'), 'local-only bytes');
    const retainedFiles = await readFiles(oldPath);
    const currentCloud = await readFiles(cloud);
    await behavior.runSchedule('selected-folder-sync');
    const blocked = (await status()).mirrors[0];
    assert.deepEqual(blocked.lastFault?.evidence, {
      kind: 'command_exit', exitCode: 1, deletionGuard: { side: 'cloud', missing: 4, previous: 6 },
    });
    const retainedBaseline = await readFiles(oldBaseline);

    remoteIdentity = 'replacement-at-same-path#etag';
    const refused = await behavior.runCli(['folder', 'create-fresh-mirror', '--folder-id', old.id, '--json']);
    assert.equal(refused.exitCode, 1);
    assert.equal(JSON.parse(refused.stdout!).error.code, 'source_changed');
    assert.equal(commands.length, 2);
    assert.deepEqual((await status()).mirrors, [blocked]);
    assert.match(JSON.stringify(inspection.logEntries), /iCloud folder_control\/create_fresh_mirror source_changed/);
    remoteIdentity = 'selected-drive-id#later-etag';

    // Drop the Settings response after the real command finishes and recover
    // the two exact identities using the read-only CLI.
    await behavior.callRpc('rebuild', { id: old.id, afterCloudDeletion: true });
    const readBack = await behavior.runCli(['folder', 'status', '--folder-id', old.id, '--json']);
    assert.equal(readBack.exitCode, 0);
    const { folder, replacement } = JSON.parse(readBack.stdout!);
    assert.equal(folder.id, old.id);
    assert.equal(folder.phase, 'retained');
    assert.equal(folder.enabled, false);
    assert.equal(replacement.id, folder.replacementId);
    assert.notEqual(replacement.id, old.id);
    assert.equal(replacement.initialized, true);
    assert.equal(replacement.phase, 'ready');
    assert.ok(replacement.lastSuccess);
    assert.equal(replacement.available, true);
    const freshPath = join(workerRoot, 'mirrors', replacement.id);
    const freshBaseline = join(workerRoot, 'baselines', replacement.id);
    assert.deepEqual(await readFiles(freshPath), currentCloud);
    assert.deepEqual(await readFiles(oldPath), retainedFiles);
    assert.deepEqual(await readFiles(oldBaseline), retainedBaseline);
    assert.deepEqual(await readFiles(cloud), currentCloud);
    assert.equal(await readFile(join(freshBaseline, 'initialized'), 'utf8'), '1');
    assert.deepEqual(commands.map(args => [args[2], args.includes('--resync')]), [[oldPath, true], [oldPath, false], [freshPath, true]]);
    await behavior.runSchedule('selected-folder-sync');
    assert.equal(commands.length, 4);
    assert.equal(commands[3][2], freshPath);
    assert.equal(commands[3].includes('--resync'), false);
    assert.equal(commands[3][commands[3].indexOf('--max-delete') + 1], '50');
    assert.ok(commands.every(args => !args.includes('--force')));
    assert.deepEqual(await readFiles(oldPath), retainedFiles);
    assert.deepEqual(await readFiles(cloud), currentCloud);
  } finally { await lifecycle.dispose().catch(() => {}); await worker.stop(); await rm(root, { recursive: true }); }
});

test('ordinary Retry uses only native bisync, preserves opaque legacy copies and never replaces an initialized mirror', { skip: !binary, timeout: 90_000 }, async () => {
  const root = await mkdtemp('/tmp/icloud-native-retry-'); const cloud = root + '/cloud/Test Vault'; const workerRoot = root + '/worker';
  await mkdir(cloud, { recursive: true }); await writeFile(cloud + '/note.md', 'kept cloud version');
  const process = new RcloneProcess(workerRoot, binary); const repository = new MemoryState(); const host = createFakePluginHost({ pluginId: 'icloud' });
  let failNext = false; const commands: string[][] = [];
  const provider = new RcloneCloudProvider(workerRoot, (method, body) => process.call(method, body), async (args, capture, report) => {
    assert.equal(args[0], 'bisync'); commands.push(args);
    if (failNext) { failNext = false; throw new CloudError('sync_failed', { kind: 'command_exit', exitCode: 1 }); }
    return process.run(args, capture, report);
  }, () => process.checkAvailability(), () => process.stop());
  try {
    await process.call('config/create', { name: 'icloud', type: 'alias', parameters: { remote: root + '/cloud' }, opt: { nonInteractive: true } });
    await provider.prepareMirror(mirror);
    repository.value = { connected: true, challenge: null, mirrors: [{ ...mirror, initialized: true, enabled: true, phase: 'ready', lastSuccess: '2026-01-01T00:00:00.000Z' }] };
    await loadAfterRestore(host, provider, repository);
    failNext = true; await host.harness.behavior.runSchedule('selected-folder-sync');
    await host.harness.behavior.callRpc('pause', { id: mirror.id });
    const stage = workerRoot + '/backups/staging-unknown'; await mkdir(stage, { recursive: true }); await writeFile(stage + '/unique.partial', 'old recovery evidence');
    commands.length = 0;
    const status = statusSchema.parse(await host.harness.behavior.callRpc('retry', { id: mirror.id }));
    assert.equal(status.mirrors.length, 1); assert.equal(status.mirrors[0].id, mirror.id); assert.equal(status.mirrors[0].phase, 'ready');
    assert.equal(status.mirrors[0].enabled, true); assert.equal(status.mirrors[0].failure, null);
    assert.equal(await readFile(workerRoot + '/mirrors/' + mirror.id + '/note.md', 'utf8'), 'kept cloud version');
    assert.equal(await readFile(workerRoot + '/baselines/' + mirror.id + '/initialized', 'utf8'), '1');
    assert.equal(await readFile(stage + '/unique.partial', 'utf8'), 'old recovery evidence');
    assert.deepEqual(await readdir(workerRoot + '/backups'), ['staging-unknown']);
    assert.equal(commands.length, 1); assert.ok(commands.every(args => !args.includes('--resync')));
    const history = diagnosticsSchema.parse(await host.harness.behavior.callRpc('diagnostics', null));
    assert.deepEqual(history.runs.map(run => run.outcome), ['failed', 'succeeded']); assert.equal(history.runs[0].failure, 'sync_failed');
    assert.deepEqual(history.runs[0].evidence, { kind: 'command_exit', exitCode: 1 });
    assert.ok(history.runs.every(run => run.stages.every(stage => ['checking', 'transferring', 'verifying'].includes(stage.stage))));
  } finally { await host.harness.lifecycle.dispose().catch(() => {}); await process.stop(); await rm(root, { recursive: true }); }
});

test('scheduler retries native interruption, respects Pause across reload, and preserves stronger critical blockers', { skip: !binary, timeout: 90_000 }, async () => {
  const root = await mkdtemp('/tmp/icloud-native-scheduler-'); const cloud = root + '/cloud/Test Vault'; const workerRoot = root + '/worker'; await mkdir(cloud, { recursive: true });
  const repository = new MemoryState(); let process = new RcloneProcess(workerRoot, binary); let failure: CloudError | null = null; const commands: string[][] = [];
  const provider = () => new RcloneCloudProvider(workerRoot, (method, body) => process.call(method, body), async (args, capture, report) => {
    assert.equal(args[0], 'bisync'); commands.push(args);
    if (failure) { const error = failure; failure = null; throw error; }
    return process.run(args, capture, report);
  }, () => process.checkAvailability(), () => process.stop());
  const put = async (text: string, offset = 0) => { const path = cloud + '/note.md'; await writeFile(path, text); const time = new Date(Date.now() + 5_000 + offset); await utimes(path, time, time); };
  let host = createFakePluginHost({ pluginId: 'icloud' });
  try {
    await process.call('config/create', { name: 'icloud', type: 'alias', parameters: { remote: root + '/cloud' }, opt: { nonInteractive: true } });
    await put('original'); for (let i = 0; i < 4; i++) await writeFile(`${cloud}/stable-${i}.md`, `stable-${i}`);
    const first = provider(); await first.prepareMirror(mirror);
    repository.value = { connected: true, challenge: null, mirrors: [{ ...mirror, initialized: true, enabled: true, phase: 'ready', lastSuccess: '2026-01-01T00:00:00.000Z' }] };
    await loadAfterRestore(host, first, repository); commands.length = 0;
    await put('retry succeeds', 1); failure = new CloudError('interrupted', { kind: 'command_timeout' });
    await host.harness.behavior.runSchedule('selected-folder-sync');
    let state = statusSchema.parse(await host.harness.behavior.callRpc('status', null)); assert.equal(state.mirrors[0].retryPending, true);
    assert.equal(state.mirrors[0].lastSuccess, '2026-01-01T00:00:00.000Z');
    await host.harness.behavior.runSchedule('selected-folder-sync');
    assert.equal(await readFile(workerRoot + '/mirrors/mirror-1/note.md', 'utf8'), 'retry succeeds');

    failure = new CloudError('sync_failed', { kind: 'command_exit', exitCode: 5 }); await host.harness.behavior.runSchedule('selected-folder-sync');
    await host.harness.behavior.callRpc('pause', { id: mirror.id }); await host.harness.lifecycle.dispose();
    process = new RcloneProcess(workerRoot, binary); host = createFakePluginHost({ pluginId: 'icloud' }); await loadAfterRestore(host, provider(), repository);
    const stopped = commands.length; await host.harness.behavior.runSchedule('selected-folder-sync'); assert.equal(commands.length, stopped);
    state = statusSchema.parse(await host.harness.behavior.callRpc('status', null)); assert.equal(state.mirrors[0].enabled, false); assert.equal(state.mirrors[0].failure, 'sync_failed');
    await host.harness.behavior.callRpc('retry', { id: mirror.id });

    await host.harness.lifecycle.dispose(); repository.value.mirrors[0].phase = 'running'; repository.value.mirrors[0].enabled = true;
    process = new RcloneProcess(workerRoot, binary); host = createFakePluginHost({ pluginId: 'icloud' }); await loadAfterRestore(host, provider(), repository);
    state = statusSchema.parse(await host.harness.behavior.callRpc('status', null)); assert.equal(state.mirrors[0].retryPending, true); assert.equal(state.mirrors[0].failure, 'interrupted');
    await host.harness.behavior.runSchedule('selected-folder-sync');
    state = statusSchema.parse(await host.harness.behavior.callRpc('status', null)); assert.equal(state.mirrors[0].phase, 'ready'); assert.equal(state.mirrors[0].failure, null);
    failure = new CloudError('recovery_required', { kind: 'command_exit', exitCode: 7 }); await host.harness.behavior.runSchedule('selected-folder-sync');
    const blocked = commands.length; await host.harness.behavior.runSchedule('selected-folder-sync'); assert.equal(commands.length, blocked);
    await host.harness.lifecycle.dispose(); process = new RcloneProcess(workerRoot, binary); host = createFakePluginHost({ pluginId: 'icloud' }); await loadAfterRestore(host, provider(), repository);
    await host.harness.behavior.runSchedule('selected-folder-sync'); assert.equal(commands.length, blocked);
    state = statusSchema.parse(await host.harness.behavior.callRpc('status', null)); assert.equal(state.mirrors[0].blocker, 'rebuild');
    assert.ok(commands.every(args => !args.includes('--resync'))); assert.ok(!(await readdir(workerRoot)).includes('backups'));
  } finally { await host.harness.lifecycle.dispose().catch(() => {}); await process.stop(); await rm(root, { recursive: true }); }
});

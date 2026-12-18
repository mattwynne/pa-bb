import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { CloudError, emptyState } from '../core/ports.ts';
import { MirrorRuntime } from '../adapters/mirror-runtime.ts';
import { FileStore } from '../adapters/file-store.ts';
import { RcloneProcess } from '../adapters/rclone-process.ts';
import { syncArguments } from '../adapters/rclone-cloud-provider.ts';
import { ICloud } from '../../obsidian/adapters/icloud.ts';
import { MarkdownNotes } from '../../obsidian/adapters/markdown-notes.ts';
import type { Merge } from '../../obsidian/adapters/conflict-sweeper.ts';
import { plugin as obsidianPlugin } from '../../obsidian/server.ts';
import { Obsidian } from '../../obsidian/core/service.ts';
import type { Configuration } from '../../obsidian/core/ports.ts';
import { receiptsFixture } from '../../obsidian/test/receipt-fixture.ts';

const path = 'Agenda.md', target = { vaultId: 'one', path };
const base = 'Review on Tuesday\n- [ ] Send outline\n';
const checked = base.replace('[ ]', '[x]'), incoming = base.replace('Tuesday', 'Wednesday');
const merged = incoming.replace('[ ]', '[x]');
const hash = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
function barrier() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

async function fixture() {
  const dir = await mkdtemp('/tmp/pa-note-sync-');
  const root = join(dir, 'sync'), local = join(root, 'mirrors/one'), baseline = join(root, 'baselines/one');
  const remote = join(dir, 'cloud/Vault');
  for (const folder of [local, baseline, remote]) await mkdir(folder, { recursive: true });
  const native = () => new RcloneProcess(root, process.env.RCLONE_TEST_BINARY ?? 'rclone');
  const initial = native();
  const args = syncArguments('icloud:Vault', local, baseline, false);
  try {
    await initial.ensure();
    await initial.call('config/create', { name: 'icloud', type: 'alias', parameters: { remote: join(dir, 'cloud') }, opt: { nonInteractive: true } });
    await writeFile(join(remote, path), base);
    await writeFile(join(remote, 'Unchanged.md'), 'Keep');
    await initial.run([...args, '--resync']);
    await writeFile(join(baseline, 'initialized'), '1', { mode: 0o600 });
  } finally { await initial.stop(); }
  async function boot() {
    const db = new Database(join(dir, 'icloud.db'));
    db.exec('CREATE TABLE IF NOT EXISTS test_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    // Reopen each plugin's persisted selection and sync state on every boot.
    function settings<T>(key: string, initial: T) {
      db.prepare('INSERT OR IGNORE INTO test_settings VALUES (?, ?)').run(key, JSON.stringify(initial));
      const get = () => JSON.parse(db.prepare('SELECT value FROM test_settings WHERE key=?').pluck().get(key) as string) as T;
      return { get, async load() { return get(); }, async save(value: T) {
        db.prepare('UPDATE test_settings SET value=? WHERE key=?').run(JSON.stringify(value), key);
      } };
    }
    const initialState = emptyState();
    initialState.connected = true;
    initialState.mirrors = [{ id: 'one', folder: { id: 'VmF1bHQ', name: 'Vault', ancestors: [] }, enabled: true,
      initialized: true, phase: 'ready', failure: null, blocker: null, lastSuccess: null }];
    const repository = settings('cloud', initialState);
    const state = settings<Configuration>('vault', { revision: 1, vaultIds: ['one'], names: { one: 'Vault' } });
    const vault = receiptsFixture(local, join(dir, 'obsidian.db'));
    const worker = native();
    const runtime = new MirrorRuntime(root, db, worker, new FileStore(join(root, 'note-operations')), repository.get,
      Date.now, undefined, async () => vault.ledger.run(async () => !vault.ledger.outstanding(['one'], 1).length));
    const obsidianHost = createFakePluginHost({ pluginId: 'obsidian', agentSkillIds: ['obsidian-links'], settings: { desktopBinary: '/unused' } });
    const host = createFakePluginHost({ pluginId: 'icloud', sdk: { plugins: {
      callRpc: async req => req.outputSchema.parse(await obsidianHost.harness.behavior.callRpc(req.method, req.input,
        { experimental_caller: { kind: 'plugin', pluginId: 'icloud' } })),
    } } });
    await plugin({ ...host.bb, storage: { ...host.bb.storage, database: () => db } }, { repository, worker, runtime });
    for (let i = 0; i < 150; i++) {
      const status = await host.harness.behavior.callRpc('status', null) as { connectionCheck: string };
      if (status.connectionCheck === 'verified') break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const sdk = { plugins: { list: async () => ({ plugins: [{ id: 'icloud', enabled: true, status: 'running' }] }),
      callRpc: async (req: { method: string; input: unknown; outputSchema: { parse(data: unknown): unknown } }) =>
        req.outputSchema.parse(await host.harness.behavior.callRpc(req.method, req.input, { experimental_caller: { kind: 'plugin', pluginId: 'obsidian' } })) } };
    const adapter = new ICloud(sdk as unknown as ConstructorParameters<typeof ICloud>[0], () => {}, vault.ledger);
    // Stand in for Desktop, leaving this mirror outside direct mode so these
    // cases continue to exercise the guarded overlay and its retained receipts.
    adapter.desktopNote = async () => readFile(join(local, path), 'utf8');
    adapter.desktopCommit = input => adapter.commit(input);
    const service = new Obsidian(adapter, adapter, new MarkdownNotes(), state, randomUUID, Date.now, () => {});
    await service.start();
    await adapter.configure(state.get());
    let merge: Merge = async () => { throw new Error('unexpected merge'); };
    const completed = barrier(), outcomes: string[] = [];
    const observe = (message: string) => {
      const match = /^Obsidian conflict_sweep ([a-z_]+) kind=note$/.exec(message);
      if (match) { outcomes.push(match[1]); completed.open(); }
    };
    await obsidianPlugin({ ...obsidianHost.bb, sdk: sdk as unknown as typeof obsidianHost.bb.sdk,
      log: { ...obsidianHost.bb.log, info: observe, warn: observe } } as unknown as Parameters<typeof obsidianPlugin>[0], { repository: state, merge: (...args) => merge(...args) });
    return { adapter, service, runtime, worker, outcomes, completed, resolver: (value: Merge) => { merge = value; },
      control: (method: 'retry' | 'pause') => host.harness.behavior.callRpc(method, { id: 'one' }),
      scheduledScan: () => host.harness.behavior.runSchedule('selected-folder-sync'), scan: () => host.harness.behavior.runSchedule('selected-folder-sync'),
      async stop() { await service.stop(); await adapter.stop(); await obsidianHost.harness.lifecycle.dispose(); await host.harness.lifecycle.dispose(); db.close(); vault.db.close(); } };
  }
  return { local, remote, boot, close: () => rm(dir, { recursive: true, force: true }) };
}

for (const scenario of ['restart', 'merge', 'binary incoming', 'resolver failure', 'unusable result', 'local changes again', 'incoming changes again'] as const)
  test('legacy overlay edit during bisync: ' + scenario, { skip: process.platform !== 'linux', timeout: 60_000 }, async () => {
    const f = await fixture();
    let app = await f.boot();
    const started = barrier(), release = barrier();
    const nativeRun = app.worker.run.bind(app.worker);
    let cancel = false;
    app.worker.run = async (...args) => {
      if (args[0][0] === 'bisync') {
        started.open(); await release.wait;
        if (cancel) throw new CloudError('interrupted');
      }
      return nativeRun(...args);
    };
    const run = app.scheduledScan();
    try {
      await Promise.race([started.wait, run.then(() => { throw Error('sync exited before barrier'); })]);
      const before = await app.service.read(target);
      const edit = await app.service.edit({ ...target, expectedHash: before.hash!, task: { line: 2, marker: 'x' } });
      assert.equal(edit.receipt.outcome, 'saved_locally_pending_sync');
      assert.equal(await readFile(join(f.remote, path), 'utf8'), base);
      if (scenario === 'restart') {
        assert.equal(await readFile(join(f.local, path), 'utf8'), base);
        await app.control('pause');
        app.runtime.requestStop(); cancel = true; release.open(); await run;
        await app.stop();
        app = await f.boot();
        assert.equal((await app.adapter.snapshot()).sources[0].enabled, false);
        assert.equal((await app.service.read(target)).text, checked);
        assert.equal(await readFile(join(f.remote, path), 'utf8'), base);
        await app.control('retry');
        assert.equal(await readFile(join(f.remote, path), 'utf8'), checked);
        assert.equal(await readFile(join(f.local, path), 'utf8'), checked);
        return;
      }
      const remoteBytes = scenario === 'binary incoming' ? Buffer.from([0xff, 0, 0xfe]) : Buffer.from(incoming);
      await writeFile(join(f.remote, path), remoteBytes);
      const later = new Date(Date.now() + 4000);
      await utimes(join(f.remote, path), later, later);
      const inputs: Array<[string, string]> = [];
      app.resolver(async versions => {
        inputs.push([versions.local.text, versions.icloud.text]);
        if (scenario === 'resolver failure') throw new Error('synthetic failure');
        if (scenario === 'incoming changes again') {
          await writeFile(join(f.remote, path), incoming + 'Additional remote edit\n');
          await app.scan();
        }
        if (scenario === 'unusable result') return '';
        if (scenario === 'local changes again') {
          const proof = await app.service.read(target);
          await app.service.edit({ ...target, expectedHash: proof.hash!, append: 'Additional local edit\n' });
        }
        return merged;
      });
      release.open(); await run;
      await app.completed.wait;
      assert.deepEqual(inputs, scenario === 'binary incoming' ? [] : [[checked, incoming]]);
      const receipts = await app.adapter.receipts({ mirrorId: 'one', revision: 1, path, limit: 10 });
      if (scenario === 'merge') {
        assert.deepEqual(app.outcomes, ['merged']);
        assert.ok(receipts.some(r => r.kind === 'resolution'));
        for (let i = 0; i < 2; i++) {
          await app.scan();
          for (const directory of [f.local, f.remote]) assert.equal(await readFile(join(directory, path), 'utf8'), merged);
        }
      } else {
        assert.deepEqual(app.outcomes, [scenario === 'resolver failure' ? 'unavailable' : scenario === 'unusable result' ? 'rejected' : scenario === 'binary incoming' ? 'unsupported' : 'conflict']);
        assert.equal(receipts.some(r => r.kind === 'resolution'), false);
        assert.equal((await app.service.read(target)).text, scenario === 'local changes again' ? checked + 'Additional local edit\n' : checked);
        const conflict = await app.adapter.inspect('one', 1, path);
        assert.equal(conflict?.incomingHash, hash(scenario === 'incoming changes again' ? incoming + 'Additional remote edit\n' : remoteBytes));
        for (const content of [Buffer.from(checked), remoteBytes]) {
          const file = join(app.runtime.root, 'overlay', 'blobs', hash(content));
          assert.deepEqual(await readFile(file), content);
        }
      }
    } finally { release.open(); await run.catch(() => {}); await app.stop(); await f.close(); }
  });

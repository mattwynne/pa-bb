import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, truncate, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { FileStore } from '../adapters/file-store.ts';
import { MirrorRuntime } from '../adapters/mirror-runtime.ts';
import { RcloneCloudProvider, syncArguments } from '../adapters/rclone-cloud-provider.ts';
import { RcloneProcess } from '../adapters/rclone-process.ts';
import { ICloudSync } from '../core/service.ts';
import { MemoryState } from './fakes.ts';

const binary = process.env.RCLONE_TEST_BINARY;
const enabled = process.platform === 'linux' && !!binary;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };
const op = () => {
  const time = Date.now().toString(16).padStart(12, '0');
  return `${time.slice(0, 8)}-${time.slice(8)}-7${randomUUID().slice(15)}`;
};

async function fixture() {
  const root = await mkdtemp('/tmp/icloud-checkpoint-');
  const cloud = join(root, 'cloud'), source = join(cloud, 'Vault');
  const local = join(root, 'mirrors/one'), baseline = join(root, 'baselines/one');
  for (const dir of [source, local, baseline]) await mkdir(dir, { recursive: true, mode: 0o700 });
  const seed = new RcloneProcess(root, binary);
  const args = syncArguments('icloud:Vault', local, baseline, false);
  await seed.call('config/create', { name: 'icloud', type: 'alias', parameters: { remote: cloud }, opt: { nonInteractive: true } });
  for (const name of ['Local', 'Remote', 'Both', 'Keep-1', 'Keep-2', 'Keep-3']) await writeFile(join(local, name + '.md'), 'base');
  await seed.run([...args, '--resync']);
  await seed.run(args);
  await writeFile(join(baseline, 'initialized'), '1', { mode: 0o600 });
  await seed.stop();
  const state = new MemoryState();
  state.value = { connected: true, challenge: null, mirrors: [{
    id: 'one', folder: { id: Buffer.from('Vault').toString('base64url'), name: 'Vault', ancestors: [] },
    initialized: true, enabled: true, phase: 'ready', failure: null, blocker: null, lastSuccess: null,
  }] };
  const db = new Database(join(root, 'test.db'));
  const commands: string[][] = [];
  let worker: RcloneProcess, runtime: MirrorRuntime, sync: ICloudSync;
  let beforeCommand: (args: string[]) => Promise<void> = async () => {};
  const start = async () => {
    worker = new RcloneProcess(root, binary);
    const execute = worker.run.bind(worker);
    worker.run = async (args, capture, report) => {
      commands.push([...args]);
      await beforeCommand(args);
      return execute(args, capture, report);
    };
    runtime = new MirrorRuntime(root, db, worker, new FileStore(join(root, 'legacy')), () => sync.status());
    const provider = new RcloneCloudProvider(root, runtime.call.bind(runtime), runtime.run.bind(runtime), async () => {}, runtime.stop.bind(runtime),
      undefined, undefined, undefined, undefined, runtime.requestStop.bind(runtime), undefined, undefined, runtime.recoverCheckpoint.bind(runtime));
    sync = new ICloudSync(provider, state, () => new Date().toISOString(), randomUUID, () => {});
    await sync.start(); await runtime.start(); runtime.configure(1, ['one']);
  };
  await start();
  const put = async (dir: string, name: string, text: string) => {
    const path = join(dir, name); await writeFile(path, text);
    const now = new Date(Date.now() + 10_000); await utimes(path, now, now);
  };
  const loseListings = async () => {
    for (const name of await readdir(baseline)) if (name.endsWith('.lst')) await rename(join(baseline, name), join(baseline, name + '-err'));
  };
  return {
    root, source, local, baseline, state, db, commands, put, loseListings,
    get runtime() { return runtime; }, get sync() { return sync; },
    intercept(action: typeof beforeCommand) { beforeCommand = action; },
    async restart() { await sync.stop(); await start(); },
    async close() { await sync.stop(); db.close(); await rm(root, { recursive: true, force: true }); },
  };
}

test('initialized mirror receives a large installer and PDF, syncs cleanly and passes checkpoint verification', { skip: !enabled, timeout: 300_000 }, async () => {
  const f = await fixture();
  try {
    const installer = 'Synthetic Installer.dmg', size = 293 * 1024 * 1024;
    await writeFile(join(f.source, installer), 'synthetic installer');
    await truncate(join(f.source, installer), size);
    const pdf = '%PDF-1.4\n% synthetic fixture\n%%EOF\n';
    await writeFile(join(f.source, 'Guide.pdf'), pdf);
    for (let pass = 0; pass < 2; pass++) {
      await f.sync.tick();
      assert.equal(f.sync.status().mirrors[0]!.phase, 'ready');
      assert.equal((await stat(join(f.local, installer))).size, size);
      assert.equal(await readFile(join(f.local, 'Guide.pdf'), 'utf8'), pdf);
    }
    assert.deepEqual(f.commands.map(args => args[0]), ['bisync', 'bisync']);
    await f.loseListings();
    await f.sync.tick();
    await f.sync.tick();
    const check = f.commands.find(args => args[0] === 'check');
    assert.ok(check && check.includes('--download'));
    assert.equal(check[check.indexOf('--max-transfer') + 1], '2G');
    assert.equal(f.sync.status().mirrors[0]!.phase, 'ready');
  } finally { await f.close(); }
});

test('native checkpoint recovery retains mirror identity, both conflict versions and staged saves across restart', { skip: !enabled, timeout: 60_000 }, async () => {
  const f = await fixture(); const transfer = deferred(), resume = deferred();
  try {
    await f.loseListings();
    await f.put(f.local, 'Local.md', 'local edit');
    await f.put(f.source, 'Remote.md', 'remote edit');
    await f.put(f.local, 'Both.md', 'local conflict');
    await f.put(f.source, 'Both.md', 'remote conflict');
    await f.sync.tick();
    assert.equal(f.sync.status().mirrors[0]!.blocker, 'rebuild');
    assert.equal(f.commands.length, 0, 'a lost listing must not reach the ordinary transfer path');
    assert.equal((await f.runtime.readAvailability('one')).available, true);
    await assert.rejects(f.runtime.mirrorDirectoryGrant('one', 1));

    f.intercept(async args => {
      if (args[0] === 'bisync' && args.includes(f.baseline) && args.includes('--check-sync=true')) {
        transfer.resolve(); await resume.promise;
      }
    });
    const save = f.state.save.bind(f.state);
    f.state.save = async value => {
      if (value.mirrors[0]!.preserveConflicts) throw new Error('generated interruption before resuming');
      await save(value);
    };
    const running = assert.rejects(f.sync.tick(), /generated interruption/);
    await Promise.race([running.then(() => assert.fail('recovery did not dispatch')), transfer.promise]);
    const operationId = op();
    const receipt = await f.runtime.commit(1, { operationId, mirrorId: 'one', path: 'Staged.md', kind: 'create', expectedHash: null, bytes: Buffer.from('saved locally') });
    assert.equal(receipt.outcome, 'saved_locally_pending_sync');
    assert.equal((await f.runtime.read('one', 1, 'Staged.md') as { hash: string }).hash, hash('saved locally'));
    assert.ok((await f.runtime.children({ mirrorId: 'one', revision: 1, folder: '' })).entries.some(entry => entry.name === 'Staged.md'));
    resume.resolve(); await running;
    assert.equal(f.state.value.mirrors[0]!.phase, 'running');
    assert.equal(f.sync.status().mirrors[0]!.blocker, 'rebuild');
    f.state.save = save;
    const commandIndex = f.commands.length;
    await f.restart(); await f.sync.tick();
    assert.deepEqual(f.commands.slice(commandIndex).map(args => args[0]), ['bisync', 'check']);
    assert.ok(f.commands[commandIndex]!.includes('--check-sync=only'));
    assert.equal(f.sync.status().mirrors[0]!.id, 'one');
    assert.equal(f.sync.status().mirrors[0]!.phase, 'ready');
    assert.equal(f.sync.status().mirrors[0]!.preserveConflicts, true);
    for (const side of [f.local, f.source]) {
      assert.equal(await readFile(join(side, 'Local.md'), 'utf8'), 'local edit');
      assert.equal(await readFile(join(side, 'Remote.md'), 'utf8'), 'remote edit');
      assert.equal(await readFile(join(side, 'Both.md.bb-conflict1'), 'utf8'), 'local conflict');
      assert.equal(await readFile(join(side, 'Both.md.icloud-conflict1'), 'utf8'), 'remote conflict');
    }
    assert.deepEqual(await f.runtime.overlay.receipt(operationId), receipt);
    await f.sync.tick();
    assert.equal(await readFile(join(f.source, 'Staged.md'), 'utf8'), 'saved locally');
  } finally { resume.resolve(); await f.close(); }
});

for (const failure of ['untrusted_listing', 'verification_mismatch'] as const) {
  test(`native checkpoint recovery holds delivery on ${failure}`, { skip: !enabled, timeout: 60_000 }, async () => {
    const f = await fixture();
    try {
      await f.loseListings();
      await f.put(f.local, 'Local.md', 'changed locally');
      if (failure === 'untrusted_listing') {
        const name = (await readdir(f.baseline)).find(name => name.endsWith('.path1.lst-old'))!;
        await writeFile(join(f.baseline, name), 'private fixture content, not a listing');
      } else {
        f.intercept(async args => {
          if (args[0] === 'check') await f.put(f.source, 'Local.md', 'changed after transfer');
        });
      }
      await f.sync.tick();
      await f.sync.tick();
      const held = f.sync.status().mirrors[0]!.recoveryHold;
      assert.equal(held?.stage, failure === 'untrusted_listing' ? 'preview' : 'final_verification');
      assert.equal(held.dispatched, failure === 'verification_mismatch');
      assert.equal(f.sync.status().mirrors[0]!.lastSuccess, null);
      const count = f.commands.length; await f.restart(); await f.sync.tick();
      assert.equal(f.commands.length, count);
      assert.equal((await f.runtime.readAvailability('one')).available, true);
      assert.equal(await readFile(join(f.local, 'Local.md'), 'utf8'), 'changed locally');
      assert.doesNotMatch(JSON.stringify(await f.sync.diagnostics()), /private fixture content|changed after transfer/);
    } finally { await f.close(); }
  });
}

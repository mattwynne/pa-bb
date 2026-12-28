import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { experimental_PluginRpcCallError, type BbPluginApi } from '@get-bb/plugin-sdk';
import { plugin } from '../server.ts';
import { rpcContract } from '../contract.ts';
import { LocalNotes } from '../adapters/local-notes.ts';
import { DesktopLinks } from '../adapters/desktop-links.ts';
import { VaultError } from '../core/ports.ts';
import { noteOperationId } from '../core/operation-id.ts';
import { hash } from './fakes.ts';

const mockedDesktop = { desktopBinary: '/fixture/desktop', desktopCli: '/fixture/cli', desktopVaultId: 'one' };
// These fixtures run their own native probe. Leave the fake host's Desktop selection disconnected.
const standaloneDesktop = { desktopVaultId: 'standalone' };

async function fixture(t: TestContext, initialMode = 'ready', prepare?: (root: string) => Promise<void>, indexLookup?: (signal: AbortSignal) => Promise<void>, grantVersion: 1 | null = 1, reactivationClock?: () => number, desktop?: typeof standaloneDesktop) {
  const owner = await mkdtemp(join(tmpdir(), 'sentinel-private-mirror-'));
  const directory = join(owner, 'vault');
  await mkdir(directory);
  await prepare?.(directory);
  const host = createFakePluginHost({ pluginId: 'obsidian', settings: desktop });
  const { bb, harness } = host;
  let active = harness;
  t.after(async () => { await active.lifecycle.dispose(); await rm(owner, { recursive: true, force: true }); });
  const state = {
    mirrorFileAccessVersion: 1, mirrorAccessVersion: 3, available: true, connected: false, challenge: null,
    mirrors: [{ id: 'one', folder: { name: 'Selected vault' }, initialized: true, enabled: false, phase: 'paused',
      lastSuccess: '2026-01-01T00:00:00Z', failure: null, filesystem: initialMode,
      local: { available: true, reason: null, pendingAgeMs: null, applicationBlocker: null } }],
  };
  const calls: Array<{ method: string; input: unknown }> = [];
  const controls: { fallbackDirectory?: string; onGrant?: () => Promise<void>; lockless?: boolean; deny?: boolean; denyGrant?: boolean; directoryFailure?: unknown; malformedGrant?: boolean; capabilityError?: unknown; capabilityReply?: unknown; afterAreaConfigure?: () => void; beforeStatus?: () => Promise<void>; failFinish?: boolean; writeCheckBusy?: boolean } = {};
  const legacyReceipts = [{
    kind: 'save', path: 'Old.md', mirrorId: 'one', operationId: '019b76da-a800-7000-8000-000000000001', at: '2026-01-01T00:00:00Z',
    hash: hash('saved previously'), previousHash: null, outcome: 'saved_locally_pending_sync',
  }];
  const sdk = { ...bb.sdk, plugins: {
    async list() { return { plugins: [{ id: 'icloud', enabled: true, status: 'running' }] }; },
    async callRpc({ method, input, outputSchema, signal }: { method: string; input: any; outputSchema: { parse(value: unknown): unknown }; signal?: AbortSignal }) {
      calls.push({ method, input });
      switch (method) {
        case 'status':
          await controls.beforeStatus?.();
          return outputSchema.parse({ ...state, localFolder: directory });
        case 'mirrorConfigure':
          if (signal) controls.afterAreaConfigure?.();
          if (controls.lockless && input.revision !== 7)
            return outputSchema.parse({ ok: false, category: 'not_connected', nextAction: 'Wait for native ownership.' });
          return outputSchema.parse({ ok: true, value: { revision: input.revision } });
        case 'mirrorWriteCheck':
          assert.deepEqual(input, { version: 1, mirrorId: 'one', revision: 7 });
          return outputSchema.parse(controls.writeCheckBusy ? { ok: false, category: 'busy', nextAction: 'Synthetic private details' }
            : { ok: true, value: null });
        case 'mirrorFindDirectories':
          return outputSchema.parse({ ok: true, value: { directories: [''], incomplete: false } });
        case 'mirrorChildren':
          return outputSchema.parse({ ok: true, value: { entries: [{ name: 'Example.md', kind: 'file' }], incomplete: false } });
        case 'mirrorDirectoryCapabilities':
          assert.equal(input, null);
          if (controls.capabilityError) throw controls.capabilityError;
          if (controls.capabilityReply !== undefined) return outputSchema.parse(controls.capabilityReply);
          if (grantVersion === null) throw new experimental_PluginRpcCallError({ code: 'unknown_method', message: 'Synthetic older producer' });
          return outputSchema.parse({ mirrorDirectoryGrantVersion: grantVersion });
        case 'mirrorDirectory':
          assert.deepEqual(input, { mirrorId: 'one', revision: 7 });
          if (controls.directoryFailure) throw controls.directoryFailure;
          if (controls.deny) throw new Error(`sentinel-private-failure ${directory}`);
          return outputSchema.parse({ directory: controls.fallbackDirectory ?? directory });
        case 'mirrorDirectoryGrant': {
          assert.deepEqual(input, { mirrorId: 'one', revision: 7 });
          if (controls.directoryFailure) throw controls.directoryFailure;
          if (controls.deny || controls.denyGrant) throw new Error(`sentinel-private-grant ${directory}`);
          const info = await stat(directory, { bigint: true });
          await controls.onGrant?.();
          if (signal) await indexLookup?.(signal);
          return outputSchema.parse({ directory, rootDev: controls.malformedGrant ? '01' : info.dev.toString(), rootIno: info.ino.toString() });
        }
        case 'fileReceipts': return outputSchema.parse(input.operationId && input.operationId[14] !== '7'
          ? { ok: false, category: 'invalid_path', nextAction: 'Synthetic legacy write ID refusal' }
          : { ok: true, value: legacyReceipts.filter(row => (!input.path || row.path === input.path) && (!input.operationId || row.operationId === input.operationId)) });
        case 'fileMoveReceipts': return outputSchema.parse({ ok: true, value: [] });
        case 'fileRead': return outputSchema.parse({ ok: true, value: { base64: Buffer.from('legacy').toString('base64'), hash: hash('legacy'), complete: true, readAt: new Date().toISOString() } });
        default: throw new Error(`Unexpected iCloud RPC: ${method}`);
      }
    },
  } } as unknown as BbPluginApi['sdk'];
  const storage = bb.storage;
  const db = storage.database();
  if (!desktop) {
    // Share only the managed installer cache. The fake host still owns its database and Desktop profile.
    const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'pa-bb', 'obsidian-desktop');
    await mkdir(cache, { recursive: true, mode: 0o700 });
    await symlink(cache, join(dirname(db.name), 'desktop'), 'dir');
  }
  db.function('synthetic_receipt_failure', () => {
    if (controls.failFinish) throw new Error(`sentinel-private-receipt ${directory}`);
    return null;
  });
  await storage.kv.set('connected-vaults', { revision: 7, vaultIds: ['one'], pending: [] });
  const start = (hostApi: BbPluginApi) => plugin({ ...hostApi, sdk });
  const restart = async () => {
    active = (await active.lifecycle.reload(start)).harness;
    return active;
  };
  await start(bb);
  db.exec(`CREATE TEMP TRIGGER synthetic_fail_terminal BEFORE INSERT ON obsidian_receipt_events
    WHEN NEW.event = 'terminal' BEGIN SELECT synthetic_receipt_failure(); END`);
  const tool = async (name: string, input: unknown, expectedError?: string) => {
    const r = await harness.behavior.callAgentTool(`obsidian_${name}`, input, { threadId: 'reader' });
    assert.ok(typeof r !== 'string');
    const result = JSON.parse((r.content[0] as { text: string }).text);
    if (expectedError) {
      assert.equal(r.isError, true);
      assert.equal(result.category, expectedError);
      assert.doesNotMatch(JSON.stringify(result), /sentinel-private/);
    } else assert.equal(r.isError, undefined, JSON.stringify(result));
    return result;
  };
  return { ...host, tool, calls, controls, state, owner, directory, legacyReceipts, restart };
}
const target = { vaultId: 'one', path: 'Notes/Agenda: July.md' };

test('GTD scope distinguishes verified directory changes and revocation from transient faults', async t => {
  const f = await fixture(t, 'ready', root => mkdir(join(root, 'Life', '.obsidian'), { recursive: true }).then(() => {}));
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const input = { vaultId: 'one', root: 'Life' };
  const scope = () => f.harness.behavior.callRpc('gtdOwnershipScope', input, caller);
  await assert.rejects(f.harness.behavior.callRpc('gtdOwnershipScope', input), { code: 'forbidden' });
  const vault = join(f.directory, 'Life');
  const info = await stat(vault, { bigint: true });
  const grant = { state: 'granted', fingerprint: hash(JSON.stringify(['one', 'Life', String(info.dev), String(info.ino)])) };
  assert.deepEqual(await scope(), grant);

  const refusal = (reason: string) => new experimental_PluginRpcCallError({ code: 'conflict', message: 'sentinel-private-scope',
    issues: [{ path: ['mirrorAccess'], message: reason }] });
  for (const reason of ['maintenance', 'unavailable', 'invalid_selection']) {
    f.controls.directoryFailure = refusal(reason);
    await assert.rejects(scope, error => error instanceof Error && !error.message.includes('sentinel-private'));
  }
  f.controls.directoryFailure = undefined;
  if (process.getuid?.() !== 0) {
    await chmod(vault, 0);
    try { await assert.rejects(scope, /Check source status/); }
    finally { await chmod(vault, 0o700); }
  }
  assert.deepEqual(await scope(), grant);

  await rename(join(vault, '.obsidian'), join(vault, '.saved-settings'));
  assert.deepEqual(await scope(), { state: 'denied' });
  await rename(join(vault, '.saved-settings'), join(vault, '.obsidian'));
  assert.deepEqual(await scope(), grant);
  f.controls.directoryFailure = refusal('source_changed');
  assert.deepEqual(await scope(), { state: 'denied' });
  f.controls.directoryFailure = undefined;
  await f.harness.behavior.callRpc('remove', { vaultId: 'one' });
  assert.deepEqual(await scope(), { state: 'denied' });
  assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /sentinel-private|Life/);
});

test('GTD Area exclusion capability is opt-in and requires checked vault evidence', async t => {
  const f = await fixture(t, 'ready', root => mkdir(join(root, '.obsidian')));
  const rpc = f.harness.behavior.callRpc;
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const input = { vaultId: 'one', root: '', path: 'Areas/Synthetic.md' };
  const optedIn = { ...input, requireAreaIdentityExclusions: true };
  const info = await stat(f.directory, { bigint: true });
  const evidence = { fingerprint: hash(JSON.stringify(['one', '', String(info.dev), String(info.ino)])), pending: false };

  assert.deepEqual(await rpc('gtdOwnershipEvidence', input, gtd), evidence);
  assert.deepEqual(await rpc('gtdOwnershipEvidence', optedIn, gtd), { ...evidence, areaIdentityExclusions: true });
  await assert.rejects(rpc('gtdOwnershipEvidence', optedIn), { code: 'forbidden' });
  await rename(join(f.directory, '.obsidian'), join(f.directory, '.settings-backup'));
  await assert.rejects(rpc('gtdOwnershipEvidence', optedIn, gtd));
});

test('the checked TODO write fences Area identities at their current paths and settles historical requests first', async t => {
  const f = await fixture(t, 'ready', root => mkdir(join(root, 'Areas')));
  const rpc = f.harness.behavior.callRpc;
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const path = 'Areas/Synthetic.md';
  const file = join(f.directory, path);
  const area = `area-${randomUUID()}`;
  const oldArea = `area_${randomUUID()}`;
  const project = `project-${randomUUID()}`;
  const body = '## TODO\n\n- [ ] Check plan\n';
  const note = (id: string) => `---\nid: ${id}\n---\n\n${body}`;
  const request = (before: string) => ({
    requestId: randomUUID(), excludedAreaIds: [area.toUpperCase(), oldArea], excludedProjectIds: [project],
    change: { kind: 'section', vaultId: 'one', path, heading: 'TODO', expectedHash: hash(before), text: '- [x] Check plan' },
  });
  const apply = (input: ReturnType<typeof request>) => rpc('applyNoteChange', input, gtd);

  await writeFile(file, body);
  const original = request(body);
  assert.equal(await apply(original), 'accepted');
  assert.match(await readFile(file, 'utf8'), /\[x\] Check plan/);
  const movedArea = join(f.directory, 'Areas/Previous.md');
  await writeFile(movedArea, note(area));
  await rename(movedArea, file);

  assert.equal(await apply(original), 'accepted');
  // Recover the interruption between a durable save receipt and the request outcome.
  f.bb.storage.database().prepare('UPDATE note_change_requests SET outcome = NULL WHERE request_id = ?').run(original.requestId);
  assert.equal(await apply(original), 'accepted');
  assert.equal(await readFile(file, 'utf8'), note(area));

  for (const id of [area, oldArea, project]) {
    const before = note(id);
    await writeFile(file, before);
    assert.equal(await apply(request(before)), 'rejected');
    assert.equal(await readFile(file, 'utf8'), before);
  }
  const oldCaller = request(note(project));
  assert.equal(await rpc('applyNoteChange', { requestId: oldCaller.requestId, change: oldCaller.change }, gtd), 'accepted');
  const logs = JSON.stringify(f.harness.inspection.logEntries);
  assert.match(logs, /area_identity_bound/);
  assert.match(logs, /project_identity_bound/);
  assert.doesNotMatch(logs, /Synthetic\.md|Check plan|sentinel-private/);

  const schema = rpcContract.applyNoteChange.input;
  assert.equal(schema.safeParse({ ...original, excludedAreaIds: Array(2000).fill(area) }).success, true);
  assert.equal(schema.safeParse({ ...original, excludedAreaIds: Array(2001).fill(area) }).success, false);
  assert.equal(schema.safeParse({ ...original, excludedAreaIds: [project] }).success, false);
  assert.equal(schema.safeParse({ ...original, change: { ...original.change, heading: 'Notes' } }).success, false);
  assert.equal(schema.safeParse({ ...original, change: { ...original.change, kind: 'create' } }).success, false);
});

test('a verified read-only vault keeps its ID, supports guarded search and refuses save proof', async t => {
  const f = await fixture(t, 'read_only');
  const read = await f.tool('read_note', { vaultId: 'one', path: 'Example.md' });
  assert.equal(read.text, 'legacy');
  assert.equal(read.complete, true);
  assert.equal(read.editReady, false);
  const found = await f.tool('search_notes', { vaultId: 'one', text: 'legacy' });
  assert.deepEqual(found.results.map((row: { vaultId: string; path: string }) => [row.vaultId, row.path]), [['one', 'Example.md']]);
  assert.equal(found.coverage.state, 'partial');
  await f.tool('create_note', { vaultId: 'one', path: 'New.md', text: 'synthetic' }, 'source_unavailable');
  assert.ok(f.calls.every(call => !['fileCommit', 'mirrorWriteCheck', 'mirrorDirectory', 'mirrorDirectoryGrant'].includes(call.method)));
});

test('warm inventory checks one fresh catalog per request and grants on both sides of Desktop', async t => {
  const f = await fixture(t, 'ready', async root => { await mkdir(join(root, '.obsidian')); }, undefined, 1, undefined, mockedDesktop);
  const events: string[] = [];
  t.mock.method(DesktopLinks.prototype, 'run', async (...[_target, operation, check, signal, assertSelected]: Parameters<DesktopLinks['run']>) => {
    if (operation.kind === 'start') return { kind: 'start' };
    assert.equal(operation.kind, 'eval');
    await check('before_command', signal!);
    assertSelected?.();
    events.push('desktop');
    await check('after_close', signal!);
    assertSelected?.();
    return { kind: 'eval', value: { notes: [], folders: ['Fixture'], incomplete: false } };
  });
  const read = (root = '') => f.harness.behavior.callRpc('vaultInventory', { vaultId: 'one', root, fields: [] },
    { experimental_caller: { kind: 'plugin', pluginId: 'gtd' } });
  await read();
  f.calls.length = 0;
  events.length = 0;
  f.controls.beforeStatus = async () => { events.push('status'); };
  f.controls.onGrant = async () => { events.push('grant'); };
  for (let request = 0; request < 2; request++) await read();
  assert.deepEqual(events, ['status', 'grant', 'desktop', 'grant', 'status', 'grant', 'desktop', 'grant']);

  f.state.mirrors[0].filesystem = 'read_only';
  events.length = 0;
  const guarded = await read('Fixture') as { incomplete: boolean };
  assert.equal(guarded.incomplete, true);
  assert.ok(f.calls.some(({ method }) => method === 'mirrorFindDirectories'));
  assert.ok(events.includes('status'));
  assert.ok(!events.includes('grant') && !events.includes('desktop'));
});

for (const form of ['NFC', 'NFD'] as const) {
  test(`versioned tools save an NFC Desktop path backed by a unique ${form} filename`, async t => {
    const path = 'Café/Résumé.md';
    const physical = path.normalize(form);
    const [folder, filename] = physical.split('/') as [string, string];
    const original = '---\r\nstatus: ready # retain\r\n---\r\n\r\nOld text\r\nKeep café 🌲\r\n';
    const f = await fixture(t, 'ready', async root => {
      await mkdir(join(root, '.obsidian'));
      await mkdir(join(root, folder));
      await writeFile(join(root, physical), original);
    }, undefined, 1, undefined, mockedDesktop);
    const file = join(f.directory, physical);
    const note = { vaultId: 'one', path };
    const app = { vault: {
      getAbstractFileByPath: (lookup: string) => lookup === path ? { path, extension: 'md' } : null,
      read: () => readFile(file, 'utf8'),
      process: async (entry: { path: string }, edit: (text: string) => string) => {
        // Desktop can read the decomposed file through its index. Its indexed
        // spelling must never be passed to a writer targeting the physical path.
        assert.equal(form, 'NFC');
        await writeFile(join(f.directory, entry.path), edit(await readFile(file, 'utf8')));
      },
    } };
    t.mock.method(DesktopLinks.prototype, 'run', async (...[_target, operation, check, signal, assertSelected]: Parameters<DesktopLinks['run']>) => {
      if (operation.kind === 'start') return { kind: 'start' };
      assert.ok(operation.kind === 'eval' || operation.kind === 'write');
      await check('before_command', signal ?? new AbortController().signal);
      assertSelected?.();
      const value = await new Function('app', 'require', 'return ' + operation.code)(app, (id: string) => {
        assert.equal(id, 'node:crypto');
        return { createHash };
      });
      return { kind: operation.kind, value: operation.kind === 'eval' ? JSON.parse(value) : value };
    });

    const before = await f.tool('read_note', note);
    assert.equal(before.editReady, true);
    assert.equal(before.hash, hash(original));
    const edit = await f.tool('edit_note', { ...note, expectedHash: before.hash, replacements: [{ oldText: 'Old text', newText: 'New text' }] });
    const edited = original.replace('Old text', 'New text');
    assert.equal(edit.receipt.outcome, 'saved_locally_pending_sync');
    assert.deepEqual(await readFile(file), Buffer.from(edited));
    const next = await f.tool('read_note', note);
    assert.equal(next.text, edited);
    const final = edited.replace('status: ready', 'status: "done"');
    const properties = { ...note, expectedHash: next.hash, set: { status: 'done' } };
    if (form === 'NFD') f.controls.failFinish = true;
    const saved = await f.tool('update_properties', properties, form === 'NFD' ? 'uncertain' : undefined);
    if (form === 'NFD') {
      f.controls.failFinish = false;
      const status = await f.tool('status', note);
      const operationId = status.uncertainOperations[0].operationId;
      const confirmed = await f.tool('status', { ...note, operationId });
      assert.equal(confirmed.receipts[0].outcome, 'saved_locally_pending_sync');
      assert.equal(confirmed.receipts[0].path, path);
    } else assert.equal(saved.receipt.outcome, 'saved_locally_pending_sync');
    assert.deepEqual(await readFile(file), Buffer.from(final));
    const after = await f.tool('read_note', note);
    assert.equal(after.text, final);
    assert.equal(after.hash, hash(final));
    assert.deepEqual((await readdir(f.directory)).sort(), ['.obsidian', folder].sort());
    assert.deepEqual(await readdir(join(f.directory, folder)), [filename]);
    assert.ok(f.calls.some(call => call.method === 'pushChange' &&
      (call.input as { change: { path: string } }).change.path === physical));

    // A second spelling introduced after a complete Desktop read must not be
    // chosen even if it has exactly the same content and hash.
    const alternate = filename.normalize(form === 'NFC' ? 'NFD' : 'NFC');
    const duplicate = join(f.directory, folder, alternate);
    const created = await writeFile(duplicate, final, { flag: 'wx' }).then(() => true, error => {
      if (error.code === 'EEXIST') return false;
      throw error;
    });
    if (!created) return;
    await f.tool('edit_note', { ...note, expectedHash: after.hash, append: 'Blocked' }, 'conflict');
    await f.tool('update_properties', { ...note, expectedHash: after.hash, set: { status: 'blocked' } }, 'conflict');
    assert.deepEqual(await readFile(file), Buffer.from(final));
    assert.deepEqual(await readFile(duplicate), Buffer.from(final));
    assert.deepEqual((await readdir(join(f.directory, folder))).sort(), [filename, alternate].sort());
    await unlink(duplicate);
    const alternateFolder = join(f.directory, folder.normalize(form === 'NFC' ? 'NFD' : 'NFC'));
    await mkdir(alternateFolder);
    await f.tool('edit_note', { ...note, expectedHash: after.hash, append: 'Blocked' }, 'conflict');
    await rm(alternateFolder, { recursive: true });
    const outside = join(f.owner, 'Outside.md');
    await rename(file, outside);
    await symlink(outside, file);
    await f.tool('edit_note', { ...note, expectedHash: after.hash, append: 'Blocked' }, 'unavailable');
    assert.deepEqual(await readFile(outside), Buffer.from(final));
    assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /Résumé|Keep café|sentinel-private/);
  });
}

test('conflict discovery observes exact copies on disk and rejects a stale token', async t => {
  const f = await fixture(t);
  const note = { vaultId: 'one', path: 'Conflict.md' };
  await writeFile(join(f.directory, 'Conflict.md.bb-conflict1'), 'Local');
  const incoming = join(f.directory, 'Conflict.md.icloud-conflict1');
  await writeFile(incoming, 'Incoming');
  const inspect = () => f.tool('status', note).then(status => status.conflict.inspection);
  const first = await inspect();
  assert.equal(first.logicalHash, hash('Local'));
  assert.equal(first.incomingAbsent, false);
  assert.equal(first.logicalVersion.source, 'bb_conflict_copy');
  const logical = await f.tool('read_note', { ...note, selector: { version: 'logical', token: first.token } });
  assert.equal(logical.text, 'Local');
  assert.equal(logical.editReady, false);
  assert.equal((await f.tool('read_note', { ...note, selector: { version: 'incoming', token: first.token } })).text, 'Incoming');
  await writeFile(incoming, 'New incoming');
  await f.tool('read_note', { ...note, selector: { version: 'incoming', token: first.token } }, 'conflict');
  await f.tool('create_note', { ...note, text: 'Cannot bypass copies' }, 'conflict');
  const duplicate = join(f.directory, 'Conflict.md.icloud-conflict2');
  await writeFile(duplicate, 'Ambiguous');
  assert.equal((await f.tool('status', note)).conflictFailure, 'conflict');
  assert.equal(await readFile(duplicate, 'utf8'), 'Ambiguous');
  await rm(duplicate);
  const current = await inspect();
  const result = await f.tool('edit_note', { ...note, resolution: {
    token: current.token, expectedLogicalHash: current.logicalHash, expectedIncomingHash: current.incomingHash, choice: 'accept_incoming',
  } });
  assert.equal(result.receipt.outcome, 'adopted_content');
  assert.equal(await readFile(join(f.directory, note.path), 'utf8'), 'New incoming');
  assert.deepEqual(await readdir(f.directory), [note.path]);
  assert.equal(await inspect(), null);
});

for (const choice of ['keep_local', 'replace'] as const) {
  test(`exact inspection after two confirmed saves supports ${choice}`, async t => {
    const f = await fixture(t);
    const note = { vaultId: 'one', path: 'Synthetic.md' };
    const canonical = join(f.directory, note.path);
    const bbCopy = canonical + '.bb-conflict1';
    const icloudCopy = canonical + '.icloud-conflict1';
    const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
    const rpc = (method: string, input: object) => f.harness.behavior.callRpc(method, { ...note, ...input }, caller) as Promise<any>;
    const first = '# Synthetic\n\n## Section\n\nFirst save.\n';
    const second = first.replace('First save.\n', 'Second save.\n\n');
    const remote = '# Synthetic\n\nIndependent incoming edit.\n' + 'Long line.\n'.repeat(6000);
    assert.equal((await f.tool('create_note', { ...note, text: first })).receipt.outcome, 'saved_locally_pending_sync');
    assert.equal((await rpc('writeNoteSection', {
      heading: 'Section', expectedHash: hash(first), operationId: randomUUID(), text: 'Second save.',
    })).outcome, 'saved_locally_pending_sync');
    assert.equal((await rpc('noteEvidence', {})).hash, hash(second));
    await writeFile(bbCopy, first);
    const missing = await f.tool('status', note);
    assert.equal(missing.conflict, null);
    assert.equal(missing.conflictFailure, 'incoming_missing');
    assert.match(missing.conflictNextAction, /run exact-path status/i);
    await writeFile(icloudCopy, Buffer.from([0xff]));
    const unreadable = await f.tool('status', note);
    assert.equal(unreadable.conflict, null);
    assert.equal(unreadable.conflictFailure, 'incoming_unreadable');
    assert.deepEqual(await readFile(icloudCopy), Buffer.from([0xff]));

    await writeFile(icloudCopy, first);
    const inspect = async () => {
      const result = await f.tool('status', note);
      assert.equal(result.conflictFailure, null);
      assert.ok(!JSON.stringify(result).includes('Second save.'));
      return result.conflict.inspection;
    };
    const earlier = await inspect();
    assert.equal(earlier.logicalHash, hash(second));
    assert.equal(earlier.incomingHash, hash(first));
    assert.equal(earlier.logicalVersion.source, 'canonical');
    assert.ok(earlier.logicalVersion.matchingSaveAt);
    assert.ok(earlier.incomingVersion.matchingSaveAt);
    assert.equal(earlier.incomingVersion.modifiedMs, (await stat(icloudCopy)).mtimeMs);
    const readVersion = (version: string, token: string, cursor?: string) =>
      f.tool('read_note', { ...note, selector: { version, token }, ...(cursor ? { cursor } : {}) });
    assert.equal((await readVersion('logical', earlier.token)).text, second);
    assert.equal((await readVersion('incoming', earlier.token)).text, first);

    const resolve = (inspection: { token: string; logicalHash: string; incomingHash: string }, error?: string) =>
      f.tool('edit_note', { ...note, resolution: { token: inspection.token, expectedLogicalHash: inspection.logicalHash,
        expectedIncomingHash: inspection.incomingHash, choice, ...(choice === 'replace' ? { text: 'Merged version.\n' } : {}) } }, error);
    await writeFile(icloudCopy, remote);
    // An independent incoming edit is not an echo of our saves; the sweep leaves it for review.
    await f.harness.behavior.runSchedule('conflict-sweep');
    assert.equal(await readFile(canonical, 'utf8'), second);
    assert.equal(await readFile(icloudCopy, 'utf8'), remote);
    await resolve(earlier, 'conflict');
    const current = await inspect();
    assert.equal(current.incomingVersion.matchingSaveAt, undefined);
    assert.equal(current.incomingHash, hash(remote));
    let cursor: string | undefined;
    let incoming = '';
    do {
      const page = await readVersion('incoming', current.token, cursor);
      assert.equal(page.hash, current.incomingHash);
      assert.equal(page.editReady, false);
      incoming += page.text;
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(incoming, remote);
    await resolve({ ...current, logicalHash: hash(first) }, 'conflict');
    assert.equal(await readFile(canonical, 'utf8'), second);
    assert.equal(await readFile(bbCopy, 'utf8'), first);
    assert.equal(await readFile(icloudCopy, 'utf8'), remote);
    assert.equal((await resolve(current)).receipt.outcome, 'saved_locally_pending_sync');
    assert.equal(await readFile(canonical, 'utf8'), choice === 'replace' ? 'Merged version.\n' : second);
    assert.deepEqual(await readdir(f.directory), [note.path]);
    const logs = JSON.stringify(f.harness.inspection.logEntries);
    assert.match(logs, /Obsidian filesystem incoming_missing/);
    assert.match(logs, /Obsidian filesystem incoming_unreadable/);
    assert.doesNotMatch(logs, /Synthetic\.md|First save|Second save|Incoming edit/i);
  });
}

test('inspection refuses a differing BB copy with no confirmed predecessor relationship', async t => {
  const f = await fixture(t);
  const note = { vaultId: 'one', path: 'Unproven.md' };
  const canonical = join(f.directory, note.path);
  await writeFile(canonical, 'Canonical');
  await writeFile(canonical + '.bb-conflict1', 'Other local');
  await writeFile(canonical + '.icloud-conflict1', 'Incoming');
  const status = await f.tool('status', note);
  assert.equal(status.conflict, null);
  assert.equal(status.conflictFailure, 'conflict');
  assert.match(status.conflictNextAction, /confirmed predecessor/);
  assert.equal(await readFile(canonical + '.bb-conflict1', 'utf8'), 'Other local');
});

// Ordinary reads need the vault's settings folder to find its root.
const vaultMarker = (root: string) => mkdir(join(root, '.obsidian'));
const notes = async (directory: string) => (await readdir(directory)).filter(name => name !== '.obsidian');
// Three saves on one note: create, then two GTD section writes that each
// replace a line, so the incoming copy is never a plain subset of a later one.
async function savedChain(f: Awaited<ReturnType<typeof fixture>>, note: { vaultId: string; path: string }, between?: () => Promise<void>) {
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const canonical = join(f.directory, note.path);
  const created = await f.tool('create_note', { ...note, text: '# Synthetic\n\n## Section\n\nFirst save.\n' });
  assert.equal(created.receipt.outcome, 'saved_locally_pending_sync');
  const texts = [await readFile(canonical, 'utf8')];
  await between?.();
  for (const line of ['Second save.', 'Third save.']) {
    const reply = await f.harness.behavior.callRpc('writeNoteSection', { ...note, heading: 'Section', text: line,
      expectedHash: hash(await readFile(canonical, 'utf8')), operationId: randomUUID() }, caller) as { outcome: string };
    assert.equal(reply.outcome, 'saved_locally_pending_sync');
    texts.push(await readFile(canonical, 'utf8'));
  }
  return { canonical, texts, firstOperationId: created.receipt.operationId as string, caller };
}

test('an incoming copy of our own earlier save is resolved as keep_local by the sweep', async t => {
  const f = await fixture(t, 'ready', vaultMarker);
  const note = { vaultId: 'one', path: 'Echo.md' };
  const { canonical, texts, firstOperationId, caller } = await savedChain(f, note);
  // iCloud moves our latest save aside and brings back the first one.
  await rename(canonical, canonical + '.bb-conflict1');
  await writeFile(canonical + '.icloud-conflict1', texts[0]);
  const inspection = (await f.tool('status', note)).conflict.inspection;
  assert.equal(inspection.logicalVersion.source, 'bb_conflict_copy');
  assert.ok(inspection.logicalVersion.matchingSaveAt);
  assert.ok(inspection.incomingVersion.matchingSaveAt);

  await f.harness.behavior.runSchedule('conflict-sweep');
  assert.equal(await readFile(canonical, 'utf8'), texts[2]);
  assert.deepEqual(await notes(f.directory), [note.path]);
  const status = await f.tool('status', note);
  assert.equal(status.conflict.inspection, null);
  const resolution = status.receipts.find((row: { kind: string }) => row.kind === 'resolution');
  assert.equal(resolution.outcome, 'saved_locally_pending_sync');
  assert.equal(resolution.hash, hash(texts[2]));
  assert.deepEqual(resolution.automatic, { reason: 'own_earlier_save', incomingOperationId: firstOperationId });
  const read = await f.tool('read_note', note);
  assert.equal(read.text, texts[2]);
  assert.equal(read.editReady, true);
  // GTD's next projection write goes through.
  const next = await f.harness.behavior.callRpc('writeNoteSection', { ...note, heading: 'Section', text: 'Fourth save.',
    expectedHash: hash(texts[2]), operationId: randomUUID() }, caller) as { outcome: string };
  assert.equal(next.outcome, 'saved_locally_pending_sync');
  const logs = JSON.stringify(f.harness.inspection.logEntries);
  assert.match(logs, /Obsidian conflict_sweep echo_kept_local kind=note/);
  assert.doesNotMatch(logs, /Echo\.md|First save|Third save/);
});

test('GTD meeting an echo conflict sees a conflict, then reads the note once it settles', async t => {
  const f = await fixture(t, 'ready', vaultMarker);
  const note = { vaultId: 'one', path: 'Echo.md' };
  const { canonical, texts, caller } = await savedChain(f, note);
  await rename(canonical, canonical + '.bb-conflict1');
  await writeFile(canonical + '.icloud-conflict1', texts[1]);
  const evidence = () => f.harness.behavior.callRpc('noteEvidence', { ...note, requireUnconflicted: true, reportMissing: true }, caller) as Promise<any>;
  await assert.rejects(evidence, { code: 'conflict' });
  let settled: any;
  for (let attempt = 0; attempt < 100 && !settled; attempt++) {
    await delay(20);
    settled = await evidence().catch(() => undefined);
  }
  assert.equal(settled?.hash, hash(texts[2]));
  assert.deepEqual(await notes(f.directory), [note.path]);
  assert.match(JSON.stringify(f.harness.inspection.logEntries), /Obsidian conflict_echo echo_kept_local kind=note/);
});

for (const scenario of ['an unrelated incoming edit', 'an external edit between our saves'] as const) {
  test(`a conflict with ${scenario} stays for review`, async t => {
    const f = await fixture(t, 'ready', vaultMarker);
    const note = { vaultId: 'one', path: 'Review.md' };
    const external = scenario === 'an external edit between our saves';
    const { canonical, texts } = await savedChain(f, note, external ? async () => {
      await writeFile(join(f.directory, note.path), '# Synthetic\n\n## Section\n\nFirst save, edited elsewhere.\n');
    } : undefined);
    const incoming = external ? texts[0] : '# Synthetic\n\nIndependent incoming edit.\n';
    await writeFile(canonical + '.bb-conflict1', texts[1]);
    await writeFile(canonical + '.icloud-conflict1', incoming);
    const inspection = (await f.tool('status', note)).conflict.inspection;
    assert.equal(!!inspection.incomingVersion.matchingSaveAt, external);
    await f.harness.behavior.runSchedule('conflict-sweep');
    const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
    await assert.rejects(f.harness.behavior.callRpc('noteEvidence', { ...note, requireUnconflicted: true, reportMissing: true }, gtd), { code: 'conflict' });
    await delay(50);
    assert.equal(await readFile(canonical, 'utf8'), texts[2]);
    assert.equal(await readFile(canonical + '.bb-conflict1', 'utf8'), texts[1]);
    assert.equal(await readFile(canonical + '.icloud-conflict1', 'utf8'), incoming);
    assert.ok(!(await f.tool('status', note)).receipts.some((row: { kind: string }) => row.kind === 'resolution'));
  });
}

test('reads, GTD evidence and search report a moved-aside conflicted note as a conflict, not missing', async t => {
  const f = await fixture(t, 'ready', vaultMarker);
  const note = { vaultId: 'one', path: 'Folder/Conflicted.md' };
  await mkdir(join(f.directory, 'Folder'));
  await writeFile(join(f.directory, 'Folder/Other.md'), '# Other\n');
  const canonical = join(f.directory, note.path);
  await writeFile(canonical + '.bb-conflict1', 'Sentinel local');
  await writeFile(canonical + '.icloud-conflict1', 'Sentinel incoming');
  const failure = await f.tool('read_note', note, 'sync_conflict');
  assert.match(failure.nextAction, /obsidian_status/);
  await f.tool('read_note', { vaultId: 'one', path: 'Folder/Absent.md' }, 'missing');
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  await assert.rejects(f.harness.behavior.callRpc('noteEvidence', { ...note, requireUnconflicted: true, reportMissing: true }, gtd), { code: 'conflict' });
  await assert.rejects(f.harness.behavior.callRpc('noteEvidence', { ...note, reportMissing: true }, gtd), /sync conflict/);
  assert.equal(await f.harness.behavior.callRpc('noteEvidence', { vaultId: 'one', path: 'Folder/Absent.md', reportMissing: true }, gtd), null);
  const search = await f.tool('search_notes', { vaultId: 'one', pathGlob: 'Folder/*.md' });
  assert.deepEqual(search.results.map((row: { path: string }) => row.path), ['Folder/Other.md']);
  assert.deepEqual(search.syncConflicts, [{ vaultId: 'one', path: note.path }]);
  assert.match(search.syncConflictNextAction, /obsidian_status/);
  assert.equal(search.coverage.state, 'partial');
  assert.equal((await f.tool('search_notes', { vaultId: 'one', pathGlob: 'Elsewhere/*.md' })).syncConflicts, undefined);
  // The logical version stays readable through exact-path status, without edit proof.
  const { token } = (await f.tool('status', note)).conflict.inspection;
  const logical = await f.tool('read_note', { ...note, selector: { version: 'logical', token } });
  assert.equal(logical.text, 'Sentinel local');
  assert.equal(logical.editReady, false);
  await delay(50);
  assert.equal(await readFile(canonical + '.bb-conflict1', 'utf8'), 'Sentinel local');
  assert.ok(!f.calls.some(call => call.method === 'mirrorWriteCheck'));
  assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /Conflicted\.md|Sentinel/);
});

test('no-follow paths, exclusive create and commit-time authorization protect surrounding files', async t => {
  const f = await fixture(t);
  await writeFile(join(f.owner, 'Secret.md'), 'Private');
  await symlink(f.owner, join(f.directory, 'Escape'));
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'verifier' } };
  const evidence = (input: { vaultId: string; path: string }) => f.harness.behavior.callRpc('noteEvidence', input, caller) as Promise<{ hash: string }>;
  await assert.rejects(evidence({ ...target, path: 'Escape/Secret.md' }));
  await f.tool('create_note', { ...target, path: 'Escape/Secret.md', text: 'Bad' }, 'invalid_path');
  assert.equal(await readFile(join(f.owner, 'Secret.md'), 'utf8'), 'Private');
  const loose = { vaultId: 'one', path: 'Single.md' };
  await f.tool('create_note', { ...loose, text: 'Exact' });
  await f.tool('create_note', { ...loose, text: 'Overwrite' }, 'conflict');
  const note = await evidence(loose);
  let count = 0;
  f.controls.onGrant = async () => { if (++count === 2) throw new Error('authorization revoked'); };
  const checked = (value: string) => f.harness.behavior.callRpc('writeProperties',
    { ...loose, expectedHash: note.hash, set: { value, other: true } }, caller);
  const refused = await checked('Unauthorized') as { outcome: string };
  assert.equal(refused.outcome, 'uncertain');
  assert.equal(await readFile(join(f.directory, loose.path), 'utf8'), 'Exact');
  count = 0;
  f.controls.onGrant = async () => { if (++count === 2) await writeFile(join(f.directory, loose.path), 'Disk wins'); };
  const stale = await checked('Stale') as { outcome: string };
  assert.equal(stale.outcome, 'not_saved');
  assert.equal(await readFile(join(f.directory, loose.path), 'utf8'), 'Disk wins');
  assert.deepEqual((await readdir(f.directory)).sort(), ['Escape', 'Single.md']);
});

test('uncertain receipt persistence is inspected from disk without replaying the atomic save', async t => {
  const f = await fixture(t);
  const note = { vaultId: 'one', path: 'After crash.md' };
  f.controls.failFinish = true;
  await f.tool('create_note', { ...note, text: 'One version' }, 'uncertain');
  const status = await f.tool('status', note);
  assert.equal(status.uncertainOperations.length, 1);
  const { operationId } = status.uncertainOperations[0];
  f.controls.failFinish = false;
  const confirmed = await f.tool('status', { ...note, operationId });
  assert.equal(confirmed.receipts[0].outcome, 'saved_locally_pending_sync');
  assert.equal(confirmed.uncertainOperations.length, 0);
  assert.equal(await readFile(join(f.directory, note.path), 'utf8'), 'One version');
  assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /sentinel-private/);
});

test('GTD reads only the first open task in a top-level section, even when the section is large', async t => {
  const f = await fixture(t);
  const target = { vaultId: 'one', path: 'Bench.md', heading: 'TODO' };
  const file = join(f.directory, target.path);
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const next = () => f.harness.behavior.callRpc('readSectionTask', target, gtd);
  const before = [
    '## Earlier notes', '### TODO', '- [ ] Outside the project list', '', '## TODO', '',
    'Long background '.repeat(1050), '', '- [x] Finished', '- [-] Cancelled', '  - [ ] Nested under cancelled', '',
    '````md', '```', '- [ ] Code example', '````', '',
    '<!--', '- [ ] Hidden HTML draft', '-->', '', '%%', '- [ ] Hidden Obsidian draft', '%%', '',
    '- [/] Measure boards  ', '  Supporting detail', '- [ ] Cut boards', '', '## Waiting For', '- [ ] Delivery', '',
  ].join('\r\n');
  await writeFile(file, before);
  await assert.rejects(f.harness.behavior.callRpc('readSectionTask', target, { experimental_caller: { kind: 'client' } }), /Only GTD/);
  await assert.rejects(f.harness.behavior.callRpc('readNoteSection', target, gtd), /Keep one matching heading/);
  assert.deepEqual(await next(), { text: 'Measure boards' });
  assert.equal(await readFile(file, 'utf8'), before);
  await writeFile(file, '## TODO\n' + 'Long background '.repeat(1050) + '\n\n- [ ] Measure boards\n');
  await assert.rejects(f.harness.behavior.callRpc('readNoteSection', target, gtd), /Open the section/);
  assert.deepEqual(await next(), { text: 'Measure boards' });
  await writeFile(file, '## TODO\n- [x] Finished\n\n## Waiting For\n- [ ] Delivery\n');
  assert.deepEqual(await next(), { text: null });
  await writeFile(file, '## Notes\n### TODO\n- [ ] Note to self\n');
  assert.deepEqual(await next(), { text: null });
  await writeFile(file, '## TODO\n- [ ] One\n\n## TODO\n- [ ] Two\n');
  await assert.rejects(next(), /Keep one matching heading/);
});

for (const scenario of ['healthy scan', 'cancelled', 'note changes', 'receipt uncertain'] as const) {
  test('a direct correspondence save uses the local grant during ' + scenario, async t => {
    const f = await fixture(t);
    const controller = new AbortController();
    const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' }, signal: controller.signal };
    const target = { vaultId: 'one', path: 'Synthetic project.md' };
    const note = '# Synthetic project\n\n## TODO\n\n- [ ] Check the plan\n';
    const heading = 'Active conversations';
    const input = { ...target, heading, title: 'Synthetic plan', url: 'https://app.fastmail.com/mail/Archive/T_example.M_example?u=1234abcd',
      expectedHash: hash(note), operationId: randomUUID() };
    const file = join(f.directory, target.path);
    const rpc = f.harness.behavior.callRpc;
    await writeFile(file, note);

    f.controls.writeCheckBusy = true;
    let grants = 0;
    f.controls.onGrant = async () => {
      if (++grants !== 2) return;
      if (scenario === 'cancelled') controller.abort();
      if (scenario === 'note changes') await writeFile(file, 'New version');
      if (scenario === 'receipt uncertain') f.controls.failFinish = true;
    };
    const saved = await rpc('addSectionLink', input, caller);
    assert.equal(f.calls.filter(call => call.method === 'mirrorWriteCheck').length, 0);
    f.controls.failFinish = false;
    const status = await f.tool('status', { ...target, operationId: input.operationId });
    if (scenario === 'healthy scan' || scenario === 'receipt uncertain') {
      assert.deepEqual(saved, { operationId: input.operationId,
        outcome: scenario === 'healthy scan' ? 'saved_locally_pending_sync' : 'uncertain' });
      assert.equal(status.receipts[0].outcome, 'saved_locally_pending_sync');
      const section = await rpc('readSectionLinks', { ...target, heading }, caller);
      assert.deepEqual(section, { hash: hash(await readFile(file, 'utf8')), links: [{ title: input.title, url: input.url }], incomplete: false });
    } else {
      assert.deepEqual(saved, { operationId: input.operationId, outcome: 'not_saved',
        ...(scenario === 'note changes' ? { reason: 'changed' } : {}) });
      assert.equal(await readFile(file, 'utf8'), scenario === 'note changes' ? 'New version' : note);
      assert.equal(status.receipts[0].outcome, 'not_saved');
    }
    assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /Synthetic private details|T_example|Synthetic project|sentinel-private/);
  });
}

test('removal while iCloud cannot confirm revocation fences an entered create and a queued create', async t => {
  const f = await fixture(t);
  f.controls.lockless = true;
  let enter!: () => void, resume!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const release = new Promise<void>(resolve => { resume = resolve; });
  let grants = 0;
  f.controls.onGrant = async () => {
    if (++grants === 2) { enter(); await release; }
  };
  const first = f.tool('create_note', { vaultId: 'one', path: 'Entered.md', text: 'Entered' }, 'not_connected');
  await entered;
  const second = f.tool('create_note', { vaultId: 'one', path: 'Queued.md', text: 'Queued' }, 'not_connected');
  try {
    await assert.rejects(f.harness.behavior.callRpc('remove', { vaultId: 'one' }), /Removal was not confirmed/);
    const saved = await f.bb.storage.kv.get<{ revision: number; vaultIds: string[]; unconfirmedRevision: number }>('connected-vaults');
    assert.deepEqual([saved?.revision, saved?.vaultIds, saved?.unconfirmedRevision], [8, [], 8]);
  } finally { resume(); await Promise.all([first, second]); }
  assert.deepEqual(await readdir(f.directory), []);
});

test('ordinary reads and saves distinguish temporary refusals from changed bindings', async t => {
  const f = await fixture(t, 'ready', async root => {
    await mkdir(join(root, '.obsidian'));
    await writeFile(join(root, 'Exact.md'), 'Original text\n');
    await writeFile(join(root, 'Long.md'), 'Generated lines\n'.repeat(4200));
  }, undefined, 1, undefined, mockedDesktop);
  t.mock.method(DesktopLinks.prototype, 'run', async (...[_target, operation, check, signal, assertSelected]: Parameters<DesktopLinks['run']>) => {
    await check('before_command', signal!);
    assertSelected?.();
    if (operation.kind === 'start') return { kind: 'start' };
    assert.equal(operation.kind, 'eval');
    const app = { vault: {
      getAbstractFileByPath: (path: string) => ({ path, extension: 'md' }),
      read: (entry: { path: string }) => readFile(join(f.directory, entry.path), 'utf8'),
    } };
    const value = await new Function('app', 'require', 'return ' + operation.code)(app, () => ({ createHash }));
    await check('after_close', signal!);
    return { kind: 'eval', value: JSON.parse(value) };
  });
  const target = { vaultId: 'one', path: 'Exact.md' }, long = { ...target, path: 'Long.md' };
  const edit = { ...target, expectedHash: (await f.tool('read_note', target)).hash, append: 'Retained proof' };
  const { nextCursor } = await f.tool('read_note', long);
  const refusal = (reason: string) => new experimental_PluginRpcCallError({ code: 'conflict', message: 'synthetic private context',
    issues: [{ path: ['mirrorAccess'], message: reason }] });
  for (const [error, category, message] of [
    [refusal('maintenance'), 'busy', /maintenance/],
    [refusal('recovery_required'), 'source_unavailable', /requires recovery/],
    [new experimental_PluginRpcCallError({ code: 'transport_error', message: 'sentinel-private-transport' }), 'source_unavailable', /could not authorize/],
  ] as const) {
    f.controls.directoryFailure = error;
    assert.match((await f.tool('read_note', { ...long, cursor: nextCursor }, category)).nextAction, message);
    assert.match((await f.tool('edit_note', edit, category)).nextAction, message);
    assert.equal(await readFile(join(f.directory, target.path), 'utf8'), 'Original text\n');
  }
  f.controls.directoryFailure = undefined;
  const second = await f.tool('read_note', { ...long, cursor: nextCursor });
  assert.ok(second.offset > 0 && second.nextCursor);
  assert.equal((await f.tool('edit_note', edit)).receipt.outcome, 'saved_locally_pending_sync');

  const reread = await f.tool('read_note', target);
  f.controls.directoryFailure = refusal('source_changed');
  assert.match((await f.tool('read_note', target, 'source_unavailable')).nextAction, /identity changed/);
  f.controls.directoryFailure = undefined;
  await f.tool('read_note', { ...long, cursor: second.nextCursor }, 'cursor_expired');
  await f.tool('edit_note', { ...edit, expectedHash: reread.hash }, 'complete_read_required');
});

for (const [code, category] of [['ENOSPC', 'capacity'], ['EACCES', 'source_unavailable']] as const) {
  test(`direct publication reports ${code} without a receipt or partially created note`, async t => {
    const f = await fixture(t);
    t.mock.method(LocalNotes.prototype, 'publish', async () => {
      throw Object.assign(new Error('sentinel-private-disk-error'), { code });
    });
    const target = { vaultId: 'one', path: 'Storage.md' };
    await f.tool('create_note', { ...target, text: 'Generated bytes' }, category);
    const status = await f.tool('status', target);
    assert.deepEqual(status.receipts, []);
    assert.deepEqual(status.uncertainOperations, []);
    assert.deepEqual(await readdir(f.directory), []);
    assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /sentinel-private-disk-error/);
  });
}

test('a section save preserves the rest of the Area note and checks the displayed version', async t => {
  const f = await fixture(t);
  const target = { vaultId: 'one', path: 'Learning.md', heading: 'Standard' };
  const file = join(f.directory, target.path);
  const client = { experimental_caller: { kind: 'client' as const } };
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const call = (method: string, input: unknown = target) => f.harness.behavior.callRpc(method, input, gtd);
  const read = () => call('readNoteSection') as Promise<{ hash: string; text: string }>;
  const save = (expectedHash: string, text: string, operationId = randomUUID()) =>
    call('writeNoteSection', { ...target, expectedHash, text, operationId }) as Promise<{ outcome: string; reason?: string }>;
  const before = '---\r\ntags: [learning]\r\n---\r\n# Learning\r\n\r\n> ## Standard\r\n\r\n## Standard\r\n\r\nPractice weekly.\r\n\r\n### Notes\r\nUse scrap.\r\n\r\n## Projects\r\nKeep this.\r\n';
  const after = before.replace('Practice weekly.\r\n\r\n### Notes\r\nUse scrap.', 'Practice daily.\r\n\r\n- Use scrap.');
  await writeFile(file, before);
  await assert.rejects(f.harness.behavior.callRpc('readNoteSection', target, client), /Only BB plugins/);
  const version = await read();
  assert.equal(version.text, 'Practice weekly.\r\n\r\n### Notes\r\nUse scrap.');
  const operationId = randomUUID();
  assert.equal((await save(version.hash, 'Practice daily.\n\n- Use scrap.', operationId)).outcome, 'saved_locally_pending_sync');
  assert.equal(await readFile(file, 'utf8'), after);
  const receipt = await call('noteEvidence', { vaultId: target.vaultId, path: target.path, operationId }) as { receipt: string };
  assert.equal(receipt.receipt, 'saved_locally_pending_sync');
  const stale = await save(version.hash, 'Stale draft');
  assert.equal(stale.outcome, 'not_saved');
  assert.equal(stale.reason, 'changed');
  const latest = await read();
  const invalid = await save(latest.hash, 'Practice hard.\n\n## An outside heading');
  assert.equal(invalid.outcome, 'not_saved');
  assert.equal(invalid.reason, 'invalid_section');
  assert.equal(await readFile(file, 'utf8'), after);

  const noSection = '# Learning\n\nPrivate sentinel prose.\n';
  await writeFile(file, noSection);
  const empty = await read();
  assert.equal(empty.text, '');
  assert.equal((await save(empty.hash, 'Ask better questions.')).outcome, 'saved_locally_pending_sync');
  const added = await readFile(file, 'utf8');
  assert.equal(added, noSection + '\n## Standard\n\nAsk better questions.\n');
  await writeFile(file, added + '\n## Standard\nPrivate sentinel duplicate.\n');
  await assert.rejects(read(), /Keep one matching heading/);
  const logs = JSON.stringify(f.harness.inspection.logEntries);
  assert.match(logs, /Obsidian rpc invalid_section/);
  assert.match(logs, /Obsidian rpc ambiguous_link/);
  assert.doesNotMatch(logs, /sentinel|Learning\.md|Ask better/);
});

test('a protected Standard save preserves the exact TODO and all other Area text', async t => {
  const f = await fixture(t);
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const other = { experimental_caller: { kind: 'plugin' as const, pluginId: 'verifier' } };
  const target = { vaultId: 'one', path: 'Learning.md', heading: 'Standard' };
  const file = join(f.directory, target.path);
  const before = '# Learning\r\n\r\n## Standard\r\n\r\nPractice.\r\n\r\n' +
    '## **TODO** ##\r\n\r\n- [ ] Pick a topic.  \r\n\r\n### Later\r\n- [ ] Read.\r\n\r\n\r\n## Projects\r\nKeep this.\r\n';
  await writeFile(file, before);
  const input = { ...target, expectedHash: hash(before), operationId: noteOperationId(),
    text: 'Practice every week.', preserveTodo: true };

  assert.equal(rpcContract.replayLocalMutation.input.safeParse({ ...input, type: 'section' }).success, false);
  assert.equal(rpcContract.writeNoteSection.input.safeParse({ ...input, heading: 'todo' }).success, false);
  await assert.rejects(() => f.harness.behavior.callRpc('writeNoteSection', input, other), /Only GTD/);
  assert.deepEqual(await f.harness.behavior.callRpc('writeNoteSection', input, gtd),
    { operationId: input.operationId, outcome: 'saved_locally_pending_sync' });
  assert.equal(await readFile(file, 'utf8'), before.replace('Practice.', input.text));

  const withoutTodo = '## Standard\n\nPractice.\n';
  await writeFile(file, withoutTodo);
  const operationId = noteOperationId();
  assert.deepEqual(await f.harness.behavior.callRpc('writeNoteSection', {
    ...input, expectedHash: hash(withoutTodo), operationId,
  }, gtd), { operationId, outcome: 'saved_locally_pending_sync' });
  assert.equal(await readFile(file, 'utf8'), withoutTodo.replace('Practice.', input.text) + '\n');

  const todoAtEnd = '## TODO\r\n\r\n- [ ] Pick a topic.  ';
  for (const ending of ['', '\r\n']) {
    const withoutStandard = todoAtEnd + ending;
    await writeFile(file, withoutStandard);
    const operationId = noteOperationId();
    assert.deepEqual(await f.harness.behavior.callRpc('writeNoteSection', {
      ...input, expectedHash: hash(withoutStandard), operationId,
    }, gtd), { operationId, outcome: 'saved_locally_pending_sync' });
    assert.equal(await readFile(file, 'utf8'), todoAtEnd + '\r\n## Standard\r\n\r\n' + input.text + '\r\n');
  }
});

test('a protected Standard save refuses a changed or ambiguous TODO before recording any save', async t => {
  const f = await fixture(t);
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const target = { vaultId: 'one', path: 'Learning.md', heading: 'Standard' };
  const file = join(f.directory, target.path);
  const standard = '## Standard\n\nPractice.\n\n';
  const todo = '## TODO\n\n- [ ] sentinel-private-task\n';
  const nested = '# Standard\n\nPractice.\n\n' + todo + '\n# Projects\n';
  for (const [scenario, before, text] of [
    ['TODO absorbed by an H1 Standard', nested, 'Practice weekly.'],
    ['TODO copied into a replacement H1 Standard', nested, 'Practice weekly.\n\n' + todo],
    ['TODO content changed by an H1 Standard draft', nested, 'Practice weekly.\n\n' + todo.replace('[ ]', '[x]')],
    ['TODO made ambiguous by the draft', standard + todo, 'Practice weekly.\n\n### tOdO\nNew task.'],
    ['TODO introduced inside a quote', standard, 'Practice weekly.\n\n> ## TODO\n> New task.'],
    ['existing TODO inside a quote', standard + '> ## TODO\n> Existing task.\n', 'Practice weekly.'],
    ['existing ambiguous TODO', standard + todo + '\n> ## TODO\n> Duplicate.\n', 'Practice weekly.'],
    ['adjacent heading hidden by the draft', standard + todo, 'Practice weekly.\n\n```'],
    ['unclosed Obsidian comment', standard + todo, 'Practice weekly.\n\n%%'],
  ]) {
    await writeFile(file, before);
    f.calls.length = 0;
    const operationId = noteOperationId();
    assert.deepEqual(await f.harness.behavior.callRpc('writeNoteSection', {
      ...target, expectedHash: hash(before), operationId, text, preserveTodo: true,
    }, gtd), { operationId, outcome: 'not_saved', reason: 'invalid_section' }, scenario);
    assert.equal(await readFile(file, 'utf8'), before, scenario);
    assert.equal(await f.harness.behavior.callRpc('noteSaveReceipt', { vaultId: target.vaultId, path: target.path, operationId }, gtd), null, scenario);
    assert.ok(!f.calls.some(call => call.method === 'mirrorWriteCheck'), scenario);
  }
  const logs = JSON.stringify(f.harness.inspection.logEntries);
  assert.match(logs, /Obsidian rpc invalid_section/);
  assert.match(logs, /Obsidian rpc ambiguous_link/);
  assert.doesNotMatch(logs, /sentinel-private|Learning\.md|Practice weekly/);
});

test('checked replay refuses in-flight and recorded operations even with the original hash back on disk', async t => {
  const f = await fixture(t);
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const before = '## TODO\n\n- [ ] sentinel-private-replay\n';
  const path = 'Replay.md';
  const file = join(f.directory, path);
  const input = { vaultId: 'one', path, heading: 'TODO', expectedHash: hash(before),
    text: '- [x] sentinel-private-replay', operationId: noteOperationId() };
  const replay = (operationId = input.operationId) => f.harness.behavior.callRpc('replayLocalMutation',
    { ...input, operationId, type: 'section' }, gtd);
  await writeFile(file, before);
  let entered!: () => void, release!: () => void;
  const entering = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const publish = LocalNotes.prototype.publish;
  t.mock.method(LocalNotes.prototype, 'publish', async function (this: LocalNotes, ...args: Parameters<LocalNotes['publish']>) {
    entered();
    await blocked;
    return publish.apply(this, args);
  });
  const original = f.harness.behavior.callRpc('writeNoteSection', input, gtd);
  try {
    await Promise.race([entering, original.then(() => assert.fail('The save returned before entering direct publication'))]);
    await assert.rejects(replay(), /Check source status and reread the note/);
    assert.equal(await readFile(file, 'utf8'), before);
  } finally { release(); }
  assert.deepEqual(await original, { operationId: input.operationId, outcome: 'saved_locally_pending_sync' });
  await writeFile(file, before);
  await assert.rejects(replay());

  const unresolvedId = noteOperationId();
  f.controls.failFinish = true;
  assert.deepEqual(await f.harness.behavior.callRpc('writeNoteSection', { ...input, operationId: unresolvedId }, gtd),
    { operationId: unresolvedId, outcome: 'uncertain' });
  f.controls.failFinish = false;
  await writeFile(file, before);
  await assert.rejects(replay(unresolvedId));

  const legacyId = noteOperationId();
  f.legacyReceipts.push({ ...f.legacyReceipts[0], operationId: legacyId });
  await assert.rejects(replay(legacyId));
  await assert.rejects(replay(noteOperationId(Date.now() - 31 * 86_400_000)));
  await assert.rejects(f.harness.behavior.callRpc('replayLocalMutation', { ...input, type: 'section' }), /Only GTD/);
  assert.equal(await readFile(file, 'utf8'), before);
  assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /sentinel-private/);
});

test('a paired date save and replay reject a byte-identical replacement at direct admission', async t => {
  const f = await fixture(t);
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const path = 'Paint.md', file = join(f.directory, path), original = join(f.owner, 'reviewed.md');
  const before = '---\nstatus: active\n---\n\n# Paint\n';
  await writeFile(file, before);
  const { dev, ino, birthtimeNs } = await stat(file, { bigint: true });
  const input = { vaultId: 'one', path, expectedHash: hash(before), deferUntil: '2099-07-10',
    operationId: noteOperationId(), expectedNoteIdentity: hash([dev, ino, birthtimeNs].join(':')) };
  const replay = () => f.harness.behavior.callRpc('replayLocalMutation', { ...input, type: 'project_fields' }, gtd);
  const receipt = () => f.harness.behavior.callRpc('noteSaveReceipt', { vaultId: 'one', path, operationId: input.operationId }, gtd);
  const observe = LocalNotes.prototype.observe;
  let replaceBeforeIdentityCheck = true;
  t.mock.method(LocalNotes.prototype, 'observe', async function (this: LocalNotes, ...args: Parameters<LocalNotes['observe']>) {
    if (replaceBeforeIdentityCheck && args[1] === path && args[2] === input.expectedNoteIdentity) {
      await rename(file, original);
      await writeFile(file, before);
    }
    return observe.apply(this, args);
  });
  for (const save of [() => f.harness.behavior.callRpc('writeOwnedProjectFields', input, gtd), replay]) {
    assert.deepEqual(await save(), { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' });
    assert.equal(await readFile(file, 'utf8'), before);
    assert.equal(await receipt(), null);
    await rename(original, file);
  }
  replaceBeforeIdentityCheck = false;
  assert.deepEqual(await replay(), { operationId: input.operationId, outcome: 'saved_locally_pending_sync' });
  const saved = await readFile(file, 'utf8');
  assert.match(saved, /^defer-until: "2099-07-10"$/m);
  assert.deepEqual(await receipt(), { outcome: 'saved_locally_pending_sync', hash: hash(saved), previousHash: hash(before) });
  await assert.rejects(replay());
  assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /sentinel-private/);
});

test('GTD avatar publication preserves existing notes and binaries, supports exact retries and detects partial writes', async t => {
  const f = await fixture(t, 'ready', undefined, undefined, 1, undefined, standaloneDesktop);
  const person = { vaultId: 'one', root: 'Synthetic', path: 'Synthetic/People/Avery Chen.md' };
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const call = (method: string, input: unknown) => f.harness.behavior.callRpc(method, input, gtd) as Promise<any>;
  const folder = join(f.directory, 'Synthetic/People');
  await mkdir(join(folder, 'Pictures'), { recursive: true });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEtgAAAAASUVORK5CYII=', 'base64');
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const original = '---\r\norganization: Example Robotics\r\nprivate: synthetic sentinel\r\n---\r\n\r\n# Avery\r\n\r\n![Portrait](Pictures/previous.png)\r\n\r\n## Bio\r\n\r\nAvery works in robotics.\r\n';
  const note = join(f.directory, person.path);
  await writeFile(note, original);
  await writeFile(join(folder, 'Pictures/previous.png'), png);
  const read = () => call('readPerson', person);
  const before = await read();
  assert.equal(before.avatar.path, 'Synthetic/People/Pictures/previous.png');
  assert.equal(before.avatar.base64, png.toString('base64'));
  assert.deepEqual(before.properties, { organization: 'Example Robotics', bio: 'Avery works in robotics.' });
  await assert.rejects(call('readPerson', { ...person, path: 'Different/People/Avery Chen.md' }));
  await assert.rejects(f.harness.behavior.callRpc('readPerson', person, { experimental_caller: { kind: 'client' } }), /Only GTD/);

  const change = { ...person, expectedHash: before.hash, base64: gif.toString('base64'),
    source: 'https://example.org/staff/avery?source=directory&profile=avery', operationId: randomUUID(), attachmentOperationId: randomUUID() };
  const save = () => call('savePersonAvatar', change);
  // The attachment reaches disk but its receipt cannot be confirmed. The
  // checked note edit stays pending until the user can establish that outcome.
  f.controls.failFinish = true;
  const interrupted = await save();
  assert.equal(interrupted.outcome, 'uncertain');
  assert.equal(await readFile(note, 'utf8'), original);
  const fullPath = join(f.directory, interrupted.attachmentPath);
  assert.deepEqual(await readFile(fullPath), gif);
  const receipts = await f.tool('status', { vaultId: 'one', operationId: change.attachmentOperationId });
  assert.equal(receipts.uncertainOperations[0].operationId, change.attachmentOperationId);
  const settled = await f.tool('recover_receipts', { request: { action: 'check', operationId: change.attachmentOperationId, check: 'publication' } });
  assert.equal(settled.status, 'proven');
  f.controls.failFinish = false;
  const confirmed = await f.tool('status', { vaultId: 'one', operationId: change.attachmentOperationId });
  assert.equal(confirmed.receipts[0].outcome, 'saved_locally_pending_sync');

  const saved = await save();
  assert.equal(saved.outcome, 'saved_locally_pending_sync');
  const rendered = await read();
  assert.equal(rendered.avatar.base64, gif.toString('base64'));
  assert.equal(rendered.avatar.path, saved.attachmentPath);
  assert.equal(rendered.avatar.source, change.source);
  const text = await readFile(note, 'utf8');
  assert.ok(text.startsWith(original));
  assert.equal(rendered.properties.bio, 'Avery works in robotics.');
  assert.match(text, /## Photo\r\n\r\n<!-- GTD person avatar -->/);
  assert.match(text, /!\[Avatar\]\(<\.\/avatar-\w+\.gif>\)/);
  assert.match(text, /\[Photo source\]\(<https:\/\/example.org/);
  assert.deepEqual(await readFile(join(folder, 'Pictures/previous.png')), png);
  assert.deepEqual(await save(), saved);
  assert.equal(await readFile(note, 'utf8'), text);
  assert.equal((await call('savePersonAvatar', { ...change, base64: png.toString('base64'), operationId: randomUUID(),
    attachmentOperationId: randomUUID() })).reason, 'changed');

  // A conflicting pre-existing file with the digest-derived name cannot be
  // overwritten even when a fresh note version permits the edit.
  const { avatarFilename } = await import('../core/person-avatar.ts');
  await writeFile(join(folder, avatarFilename(png)!), gif);
  const collision = await call('savePersonAvatar', { ...change, base64: png.toString('base64'),
    expectedHash: rendered.hash, operationId: randomUUID(), attachmentOperationId: randomUUID() });
  assert.equal(collision.reason, 'attachment_conflict');
  assert.deepEqual(await readFile(join(folder, avatarFilename(png)!)), gif);
  assert.equal(await readFile(note, 'utf8'), text);
  if (process.env.PA_OBSIDIAN_TEST_DESKTOP && process.env.PA_OBSIDIAN_TEST_CLI) {
    const root = join(f.directory, person.root);
    await mkdir(join(root, '.obsidian'));
    const runner = new DesktopLinks({ desktop: process.env.PA_OBSIDIAN_TEST_DESKTOP,
      cli: process.env.PA_OBSIDIAN_TEST_CLI }, () => {});
    t.after(() => runner.stop());
    const target = { id: 'fixture', directory: root, identity: 'fixture' };
    const run = (code: string) => runner.run(target, { kind: 'eval', code }, async () => {});
    await runner.run(target, { kind: 'start' }, async () => {});
    // Navigate to the photo so the small headless Reading view renders that section.
    await run(`(async () => {
      await app.workspace.openLinkText("People/Avery Chen.md#Photo", "", true, { state: { mode: "preview" } });
      return true;
    })()`);
    let nativeRendered = false;
    for (let attempt = 0; attempt < 20; attempt++) {
      const reply = await run(`[...document.querySelectorAll(".markdown-preview-view img")].some(image =>
        image.src.includes(${JSON.stringify(saved.attachmentPath.split('/').at(-1))}) && image.complete && image.naturalWidth === 1)`) as { value: boolean };
      if (reply.value) { nativeRendered = true; break; }
      await delay(150);
    }
    assert.equal(nativeRendered, true, 'Obsidian reading view loaded the stored image');
  }
  assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /synthetic sentinel|sentinel-private/);
});

test('invalid avatar roots preserve an unrelated note edit proof', async t => {
  const f = await fixture(t);
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const call = (method: string, input: unknown) => f.harness.behavior.callRpc(method, input, caller) as Promise<any>;
  const unrelated = { vaultId: 'one', path: 'Valid/Unrelated.md' };
  await mkdir(join(f.directory, 'Valid/.obsidian'), { recursive: true });
  await mkdir(join(f.directory, 'NoMarker/People'), { recursive: true });
  await writeFile(join(f.directory, unrelated.path), '# Unrelated\n');
  const before = '# Avery\n';
  await writeFile(join(f.directory, 'NoMarker/People/Avery.md'), before);
  const { hash: expectedHash, editReady } = await f.tool('read_note', unrelated);
  assert.equal(editReady, true);
  const avatar = { vaultId: 'one', expectedHash: hash(before),
    base64: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
    operationId: noteOperationId(), attachmentOperationId: noteOperationId() };
  for (const root of ['Missing', 'NoMarker']) {
    const path = root + '/People/Avery.md';
    const input = { ...avatar, root, path };
    assert.deepEqual(await call('gtdOwnershipScope', { vaultId: input.vaultId, root }), { state: 'denied' });
    await assert.rejects(call('personAvatarEvidence', input), /Check source status/);
    await assert.rejects(call('resumePersonAvatarNote', { ...input, savedRevision: hash('projected'),
      fingerprint: hash('scope'), noteIdentity: hash('identity'), notePhysicalPath: path }), /Check source status/);
  }
  const root = 'NoMarker';
  const path = root + '/People/Avery.md';
  const input = { ...avatar, root, path };
  const settings = join(f.directory, root, '.obsidian');
  await mkdir(settings);
  const preview = await call('personAvatarEvidence', input);
  await writeFile(join(f.directory, preview.attachment.path), Buffer.from(avatar.base64, 'base64'));
  const { attachment, note, fingerprint } = await call('personAvatarEvidence', input);
  const resume = { ...input, fingerprint, savedRevision: note.projectedRevision, noteIdentity: note.identity,
    notePhysicalPath: note.physicalPath, preexistingAttachmentIdentity: attachment.identity };
  // Withdraw only the caller's root after staging and recording the intent.
  f.controls.onGrant = async () => {
    const files = await readdir(join(f.directory, root, 'People'));
    if (!files.some(name => name.startsWith('.bb-mirror-'))) return;
    await rename(settings, settings + '-held');
    f.controls.onGrant = undefined;
  };
  assert.equal((await call('resumePersonAvatarNote', resume)).outcome, 'uncertain');
  await rename(settings + '-held', settings);
  const checked = await call('personAvatarEvidence', { ...input, savedRevision: resume.savedRevision });
  assert.equal(checked.note.proof.receipt.outcome, 'not_saved');
  assert.equal(checked.note.proof.receipt.operationId, input.operationId);
  assert.equal((await call('resumePersonAvatarNote', resume)).outcome, 'not_saved');
  assert.equal(await readFile(join(f.directory, path), 'utf8'), before);
  assert.equal((await f.tool('edit_note', { ...unrelated, expectedHash, append: 'Retained proof' })).receipt.outcome,
    'saved_locally_pending_sync');
});

test('checked avatar evidence recovers exact operations across reload and resumes only the unfinished note', async t => {
  const f = await fixture(t, 'ready', undefined, undefined, 1, undefined, standaloneDesktop);
  const person = { vaultId: 'one', root: 'Synthetic', path: 'Synthetic/People/Avery.md' };
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  let host = f.harness;
  const call = (method: string, input: unknown) => host.behavior.callRpc(method, input, caller) as Promise<any>;
  const path = join(f.directory, person.path);
  await mkdir(join(f.directory, 'Synthetic/.obsidian'), { recursive: true });
  await mkdir(join(f.directory, 'Synthetic/People'));
  const before = '# Avery\n\n## Bio\n\nSynthetic bio\n';
  await writeFile(path, before);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aEtgAAAAASUVORK5CYII=', 'base64');
  const change = { ...person, expectedHash: hash(before), base64: png.toString('base64'),
    source: 'https://example.org/sentinel-private-avatar', operationId: noteOperationId(), attachmentOperationId: noteOperationId() };
  await assert.rejects(host.behavior.callRpc('personAvatarEvidence', change), { code: 'forbidden' });
  const preview = await call('personAvatarEvidence', change);
  const { fingerprint, note, attachment } = preview;
  const savedRevision = note.projectedRevision;
  const checked = { ...change, savedRevision };
  const resume = { ...checked, fingerprint, noteIdentity: note.identity, notePhysicalPath: note.physicalPath };
  const evidence = () => call('personAvatarEvidence', checked);
  const attachmentFile = join(f.directory, attachment.path);
  const digest = createHash('sha256').update(png).digest('hex');
  assert.equal(preview.provider, 'obsidian_local_ledger');
  assert.equal(preview.root, person.root);
  const scope = await stat(join(f.directory, person.root), { bigint: true });
  assert.equal(fingerprint, hash(JSON.stringify([person.vaultId, person.root, String(scope.dev), String(scope.ino)])));
  assert.equal((await call('gtdOwnershipScope', { vaultId: person.vaultId, root: person.root })).fingerprint, fingerprint);
  assert.deepEqual(attachment, { operationId: change.attachmentOperationId, path: `Synthetic/People/avatar-${digest}.png`,
    filename: `avatar-${digest}.png`, digest, byteLength: png.length, mime: 'image/png', observation: 'missing', proof: { state: 'absent' } });
  assert.equal(note.path, person.path);
  assert.equal(note.physicalPath, person.path);
  assert.equal(note.currentRevision, change.expectedHash);
  assert.deepEqual(note.proof, { state: 'absent' });
  assert.match(savedRevision, /^[a-f0-9]{64}$/);
  assert.equal((await call('resumePersonAvatarNote', resume)).outcome, 'uncertain');

  f.controls.failFinish = true;
  assert.equal((await call('savePersonAvatar', change)).outcome, 'uncertain');
  assert.equal((await evidence()).attachment.proof.receipt.outcome, 'uncertain');
  assert.equal((await call('resumePersonAvatarNote', resume)).outcome, 'uncertain');
  assert.equal(await readFile(path, 'utf8'), before);
  f.controls.failFinish = false;
  host = await f.restart();
  const partial = await evidence();
  assert.deepEqual(partial.attachment.proof, { state: 'recorded', liveVersion: true, receipt: {
    operationId: change.attachmentOperationId, mirrorId: 'one', path: attachment.path, previousHash: null, hash: digest,
    at: partial.attachment.proof.receipt.at, outcome: 'saved_locally_pending_sync',
  } });
  assert.deepEqual(partial.note.proof, { state: 'absent' });
  assert.equal((await call('resumePersonAvatarNote', { ...resume, fingerprint: hash('different scope') })).outcome, 'uncertain');
  assert.equal((await call('resumePersonAvatarNote', { ...resume, noteIdentity: hash('different file identity') })).outcome, 'uncertain');
  assert.equal((await call('resumePersonAvatarNote', { ...resume, notePhysicalPath: 'Synthetic/People/Other.md' })).outcome, 'uncertain');
  assert.deepEqual(await call('personAvatarEvidence', { ...checked, operationId: change.attachmentOperationId,
    attachmentOperationId: change.operationId }).then(({ note, attachment }) => [note.proof, attachment.proof]),
  [{ state: 'contradictory' }, { state: 'absent' }]);

  // A legacy receipt for the proposed note ID, even at a different path, blocks replay.
  f.legacyReceipts.push({ ...f.legacyReceipts[0]!, operationId: change.operationId });
  assert.equal((await call('resumePersonAvatarNote', resume)).outcome, 'uncertain');
  f.legacyReceipts.pop();
  await rename(attachmentFile, attachmentFile + '.moved');
  assert.equal((await evidence()).attachment.observation, 'missing');
  assert.equal((await call('resumePersonAvatarNote', resume)).outcome, 'uncertain');
  await writeFile(attachmentFile, png);
  assert.equal((await evidence()).attachment.proof.liveVersion, false);
  assert.equal((await call('resumePersonAvatarNote', resume)).outcome, 'uncertain');
  await rename(attachmentFile + '.moved', attachmentFile);
  assert.equal(await readFile(path, 'utf8'), before);

  // Discard the reply and edit the note before checking the original save.
  await call('resumePersonAvatarNote', resume);
  const saved = await readFile(path, 'utf8');
  assert.equal(hash(saved), savedRevision);
  if (process.env.PA_OBSIDIAN_TEST_DESKTOP && process.env.PA_OBSIDIAN_TEST_CLI) {
    const original = { ...change, path: 'Synthetic/People/Jules.md', expectedHash: hash('# Jules\n'),
      operationId: randomUUID(), attachmentOperationId: randomUUID(),
      base64: 'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7' };
    await writeFile(join(f.directory, original.path), '# Jules\n');
    const originalSave = await call('savePersonAvatar', original);
    assert.equal(originalSave.outcome, 'saved_locally_pending_sync');
    const originalEvidence = await call('personAvatarEvidence', original);
    assert.equal(originalEvidence.note.proof.receipt.operationId, original.operationId);
    assert.equal(originalEvidence.attachment.proof.receipt.operationId, original.attachmentOperationId);
    const runner = new DesktopLinks({ desktop: process.env.PA_OBSIDIAN_TEST_DESKTOP,
      cli: process.env.PA_OBSIDIAN_TEST_CLI }, () => {});
    t.after(() => runner.stop());
    const target = { id: 'avatar-evidence', directory: join(f.directory, person.root), identity: 'avatar-evidence' };
    await runner.run(target, { kind: 'start' }, async () => {});
    for (const [notePath, filename, bytes] of [
      ['People/Jules.md', originalEvidence.attachment.filename, Buffer.from(original.base64, 'base64')],
      ['People/Avery.md', attachment.filename, png],
    ] as const) {
      const reply = await runner.run(target, { kind: 'eval', code: `(async () => {
        const note = app.vault.getAbstractFileByPath(${JSON.stringify(notePath)});
        const image = app.vault.getAbstractFileByPath(${JSON.stringify('People/' + filename)});
        const text = await app.vault.read(note);
        const bytes = new Uint8Array(await app.vault.readBinary(image));
        return { embed: text.includes(${JSON.stringify(`![Avatar](<./${filename}>)`)}), bytes: Array.from(bytes) };
      })()` }, async () => {}) as { value: { embed: boolean; bytes: number[] } };
      assert.equal(reply.value.embed, true);
      assert.deepEqual(Buffer.from(reply.value.bytes), bytes);
    }
  }
  const edited = saved + '\nHuman edit\n';
  await writeFile(path, edited);
  host = await f.restart();
  const recovered = await evidence();
  assert.equal(recovered.note.currentRevision, hash(edited));
  assert.equal(recovered.note.projectedRevision, undefined);
  assert.deepEqual(recovered.note.proof, { state: 'recorded', liveVersion: false, receipt: {
    operationId: change.operationId, mirrorId: 'one', path: person.path, previousHash: change.expectedHash, hash: savedRevision,
    at: recovered.note.proof.receipt.at, outcome: 'saved_locally_pending_sync',
  } });
  assert.equal((await call('resumePersonAvatarNote', resume)).outcome, 'saved_locally_pending_sync');
  assert.equal(await readFile(path, 'utf8'), edited);
  assert.equal((await call('personAvatarEvidence', { ...checked, savedRevision: hash('other save') })).note.proof.state, 'contradictory');

  await writeFile(attachmentFile, 'sentinel-private-changed-bytes');
  const changed = await evidence();
  assert.equal(changed.attachment.observation, 'changed');
  assert.deepEqual(changed.note.proof, recovered.note.proof);
  assert.equal((await call('resumePersonAvatarNote', resume)).outcome, 'uncertain');
  assert.equal(await readFile(path, 'utf8'), edited);
  assert.doesNotMatch(JSON.stringify(host.inspection.logEntries), /sentinel-private/);
});

test('checked avatar evidence separates a reviewed existing file from a receipt and holds a sealed note failure', async t => {
  const f = await fixture(t);
  const person = { vaultId: 'one', root: '', path: 'People/Avery.md' };
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const call = (method: string, input: unknown) => f.harness.behavior.callRpc(method, input, caller) as Promise<any>;
  await mkdir(join(f.directory, '.obsidian'));
  await mkdir(join(f.directory, 'People'));
  const path = join(f.directory, person.path);
  const before = '# Avery\n';
  await writeFile(path, before);
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const change = { ...person, expectedHash: hash(before), base64: gif.toString('base64'),
    operationId: noteOperationId(), attachmentOperationId: noteOperationId() };
  const read = () => call('personAvatarEvidence', change);
  const { attachment } = await read();
  const file = join(f.directory, attachment.path);
  await writeFile(file, 'collision');
  assert.equal((await read()).attachment.observation, 'changed');
  assert.equal((await call('savePersonAvatar', change)).reason, 'attachment_conflict');
  await writeFile(file, gif);
  const preview = await read();
  const resume = { ...change, savedRevision: preview.note.projectedRevision, fingerprint: preview.fingerprint,
    noteIdentity: preview.note.identity, notePhysicalPath: preview.note.physicalPath };
  assert.equal(preview.attachment.observation, 'matching');
  assert.deepEqual(preview.attachment.proof, { state: 'absent' });
  assert.equal((await call('resumePersonAvatarNote', resume)).outcome, 'uncertain');
  assert.equal((await call('resumePersonAvatarNote', { ...resume, preexistingAttachmentIdentity: hash('other file') })).outcome, 'uncertain');

  const db = f.bb.storage.database();
  // Fail before dispatch and retain the terminal nonpublication receipt.
  db.exec(`CREATE TEMP TRIGGER synthetic_fail_dispatch BEFORE INSERT ON obsidian_receipt_events
    WHEN NEW.event = 'dispatch' BEGIN SELECT RAISE(ABORT, 'sentinel-private-dispatch'); END`);
  const reviewed = { ...resume, preexistingAttachmentIdentity: preview.attachment.identity };
  assert.equal((await call('resumePersonAvatarNote', reviewed)).outcome, 'uncertain');
  db.exec('DROP TRIGGER synthetic_fail_dispatch');
  const failed = await read();
  assert.equal(failed.note.proof.receipt.operationId, change.operationId);
  assert.equal(failed.note.proof.receipt.outcome, 'not_saved');
  assert.deepEqual(failed.attachment.proof, { state: 'absent' });
  assert.equal((await call('resumePersonAvatarNote', reviewed)).outcome, 'not_saved');
  assert.equal(await readFile(path, 'utf8'), before);
  assert.deepEqual(await readFile(file), gif);

  // When the note reached disk without a terminal receipt, a later edit
  // prevents reconstructing publication from current bytes.
  const fresh = { ...reviewed, operationId: noteOperationId(), attachmentOperationId: noteOperationId() };
  f.controls.failFinish = true;
  assert.equal((await call('resumePersonAvatarNote', fresh)).outcome, 'uncertain');
  const published = await readFile(path, 'utf8');
  assert.equal(hash(published), fresh.savedRevision);
  const human = published + '\nIndependent change\n';
  await writeFile(path, human);
  f.controls.failFinish = false;
  const unsettled = await call('personAvatarEvidence', { ...change, operationId: fresh.operationId,
    attachmentOperationId: fresh.attachmentOperationId });
  assert.equal(unsettled.note.proof.receipt.outcome, 'uncertain');
  assert.equal(unsettled.note.proof.receipt.operationId, fresh.operationId);
  assert.deepEqual(unsettled.attachment.proof, { state: 'absent' });
  assert.equal((await call('resumePersonAvatarNote', fresh)).outcome, 'uncertain');
  assert.equal(await readFile(path, 'utf8'), human);
  assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /sentinel-private/);
});

test('GTD can read the People bio and public reference fields and update just the bio', async t => {
  const f = await fixture(t);
  const person = { vaultId: 'one', root: 'Synthetic', path: 'Synthetic/People/Avery Chen.md' };
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const call = (method: string, input: unknown) => f.harness.behavior.callRpc(method, input, gtd) as Promise<any>;
  await mkdir(join(f.directory, 'Synthetic/People'), { recursive: true });
  const note = join(f.directory, person.path);
  const body = '# Avery Chen\r\n\r\n[Board](https://example.org/board/avery)\r\n\r\n![](https://example.org/unrelated.png)\r\n';
  const original = '---\r\nbio: Former director.\r\nprivate: synthetic sentinel # keep\r\nwebsite: https://example.org/avery\r\n---\r\n\r\n' + body;
  await writeFile(note, original);
  const before = await call('readPerson', { ...person, references: true });
  assert.deepEqual(before.properties, { bio: 'Former director.' });
  assert.deepEqual(before.references, ['https://example.org/avery', 'https://example.org/board/avery']);
  assert.equal((await call('readPerson', person)).references, undefined);
  const bio = 'Avery Chen serves on the North Shore Arts Council.';
  const change = { ...person, expectedHash: before.hash, operationId: randomUUID(), bio };
  await assert.rejects(f.harness.behavior.callRpc('savePersonBio', change, { experimental_caller: { kind: 'client' } }), /Only GTD/);
  const saved = await call('savePersonBio', change);
  assert.equal(saved.outcome, 'saved_locally_pending_sync');
  assert.equal((await call('readPerson', person)).properties.bio, bio);
  assert.match(await readFile(note, 'utf8'), /private: synthetic sentinel # keep\r\nwebsite: https:\/\/example.org\/avery\r\n/);
  const migrated = await readFile(note, 'utf8');
  assert.doesNotMatch(migrated, /^bio:/m);
  assert.ok(migrated.includes(body + '\r\n## Bio\r\n\r\n' + bio));

  const managed = '<!-- GTD person avatar -->\r\n![Avatar](<./avatar-' + 'a'.repeat(64) + '.png>)\r\n';
  await writeFile(note, migrated.replace('---\r\n', '---\r\nbio: Stale metadata.\r\n') + '\r\n' + managed);
  const bodyFirst = await call('readPerson', person);
  assert.equal(bodyFirst.properties.bio, bio);
  const revised = 'Avery Chen directs the North Shore Arts Council.';
  const updated = await call('savePersonBio', { ...change, expectedHash: bodyFirst.hash, operationId: randomUUID(), bio: revised });
  assert.equal(updated.outcome, 'saved_locally_pending_sync');
  const updatedNote = await readFile(note, 'utf8');
  assert.doesNotMatch(updatedNote, /^bio:/m);
  assert.ok(updatedNote.includes(body + '\r\n## Bio\r\n\r\n' + revised + '\r\n\r\n## Photo\r\n\r\n' + managed));
  assert.equal((await call('savePersonBio', { ...change, operationId: randomUUID() })).reason, 'changed');
});

test('Inbox Zero reads complete rule evidence and appends decisions only against the exact note version', async t => {
  const f = await fixture(t);
  const target = { vaultId: 'one', path: 'Synthetic journal.md' };
  const approved = { experimental_caller: { kind: 'plugin' as const, pluginId: 'inbox-zero' } };
  const client = { experimental_caller: { kind: 'client' as const } };
  const call = (method: string, input: object) => f.harness.behavior.callRpc(method, { ...target, ...input }, approved);
  await assert.rejects(f.harness.behavior.callRpc('inboxZeroReadNote', target, client), /Only Inbox Zero/);
  await assert.rejects(call('inboxZeroReadNote', {}), /reread the note/);
  const before = '---\ninbox-zero-rule: true\n---\n## When it matches\nSynthetic match.\n## What to do\nArchive.\n';
  await writeFile(join(f.directory, target.path), before);
  const read = await call('inboxZeroReadNote', {}) as { hash: string; text: string; properties: Record<string, unknown>; headings: { title: string }[] };
  assert.equal(read.text, before);
  assert.equal(read.properties['inbox-zero-rule'], true);
  assert.deepEqual(read.headings.map(row => row.title), ['When it matches', 'What to do']);
  const operationId = randomUUID();
  const append = { expectedHash: read.hash, operationId, text: '- Synthetic decision pending' };
  assert.deepEqual(await call('inboxZeroAppendDecision', append), { operationId, outcome: 'saved_locally_pending_sync' });
  const stale = randomUUID();
  assert.deepEqual(await call('inboxZeroAppendDecision', { ...append, operationId: stale }), { operationId: stale, outcome: 'not_saved' });
  assert.equal(await readFile(join(f.directory, target.path), 'utf8'), before + '\n' + append.text + '\n');
});

test('GTD can inspect durable action save stages without reading or settling the note', async t => {
  const f = await fixture(t);
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const target = { vaultId: 'one', path: 'sentinel-private-action.md', heading: 'TODO' };
  const path = join(f.directory, target.path);
  const original = '## TODO\n\n- [ ] sentinel-private-text\n';
  await writeFile(path, original);
  const edit = (operationId: string, expectedHash: string, marker: string) => f.harness.behavior.callRpc('writeNoteSection', {
    ...target, operationId, expectedHash, text: `- [${marker}] sentinel-private-text\n`,
  }, gtd);
  const inspect = (operationId: string) => f.harness.behavior.callRpc('actionSaveReceipt', { operationId }, gtd);
  const rejectedId = randomUUID();
  assert.deepEqual(await edit(rejectedId, 'f'.repeat(64), '/'),
    { operationId: rejectedId, outcome: 'not_saved', reason: 'changed' });
  assert.equal(await readFile(path, 'utf8'), original);
  assert.deepEqual(await inspect(rejectedId), { receipt: null, coverage: 'available' });
  const savedId = randomUUID();
  assert.deepEqual(await edit(savedId, hash(original), '/'), { operationId: savedId, outcome: 'saved_locally_pending_sync' });
  const saved = await inspect(savedId);
  assert.deepEqual(saved, { receipt: { source: 'obsidian_ledger', stage: 'terminal_receipt',
    outcome: 'saved_locally_pending_sync', at: (saved as any).receipt.at }, coverage: 'available' });

  const interruptedId = randomUUID();
  const current = await readFile(path, 'utf8');
  f.controls.failFinish = true;
  assert.deepEqual(await edit(interruptedId, hash(current), 'x'), { operationId: interruptedId, outcome: 'uncertain' });
  assert.match(await readFile(path, 'utf8'), /- \[x\] sentinel-private-text/);
  f.controls.failFinish = false;
  f.calls.length = 0;
  const interrupted = await inspect(interruptedId);
  assert.deepEqual(interrupted, { receipt: { source: 'obsidian_ledger', stage: 'publication_dispatched',
    outcome: 'uncertain', at: (interrupted as any).receipt.at }, coverage: 'available' });
  assert.deepEqual(f.calls, []);
  assert.deepEqual(await inspect(interruptedId), interrupted);
  const recovery = await f.tool('recover_receipts', { request: { action: 'inspect', operationId: interruptedId } });
  assert.equal(recovery.status, 'unresolved');
  assert.deepEqual(recovery.checks, ['publication']);
  const proof = await f.tool('recover_receipts', { request: { action: 'check', operationId: interruptedId, check: 'publication' } });
  assert.equal(proof.status, 'proven');
  assert.equal(proof.outcome, 'applied');
  assert.deepEqual(await inspect(interruptedId), interrupted);
  const legacy = await inspect(f.legacyReceipts[0].operationId) as any;
  assert.equal(legacy.receipt.source, 'icloud_receipt');
  assert.equal(legacy.receipt.outcome, 'saved_locally_pending_sync');
  await assert.rejects(() => f.harness.behavior.callRpc('actionSaveReceipt', { operationId: savedId }), /Only GTD/);
  const logs = JSON.stringify(f.harness.inspection.logEntries);
  assert.match(logs, new RegExp(`Obsidian action_save prepare conflict operationId=${rejectedId}`));
  assert.match(logs, new RegExp(`Obsidian action_save commit uncertain operationId=${interruptedId}`));
  assert.doesNotMatch(JSON.stringify([saved, interrupted, legacy, logs]), /sentinel-private/);
});

test('GTD can read an exact terminal save receipt without a destination note', async t => {
  const f = await fixture(t);
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const receipt = { ...f.legacyReceipts[0], path: 'sentinel-private-absent.md', outcome: 'not_saved' };
  f.legacyReceipts[0] = receipt;
  const input = { vaultId: 'one', path: receipt.path, operationId: receipt.operationId };
  const inspect = (lookup = input) => f.harness.behavior.callRpc('noteSaveReceipt', lookup, gtd);
  await assert.rejects(readFile(join(f.directory, receipt.path)), { code: 'ENOENT' });
  assert.deepEqual(await inspect(), { outcome: 'not_saved', hash: receipt.hash, previousHash: null });
  assert.equal(await inspect({ ...input, path: 'Other.md' }), null);
  assert.equal(await inspect({ ...input, operationId: randomUUID() }), null);
  await assert.rejects(() => f.harness.behavior.callRpc('noteSaveReceipt', input), /Only GTD/);
  assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /sentinel-private/);
});

test('GTD checked note evidence refuses a conflict without changing either copy', async t => {
  const f = await fixture(t);
  const input = { vaultId: 'one', path: 'Synthetic.md', requireUnconflicted: true };
  const canonical = join(f.directory, input.path);
  const incoming = canonical + '.icloud-conflict1';
  const text = '---\nid: synthetic\n---\n## TODO\n- [ ] Paint\n';
  await writeFile(canonical, text);
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const other = { experimental_caller: { kind: 'plugin' as const, pluginId: 'verifier' } };
  const evidence = () => f.harness.behavior.callRpc('noteEvidence', input, gtd);
  assert.deepEqual(await evidence(), { hash: hash(text), properties: { id: 'synthetic' }, receipt: null });
  await assert.rejects(() => f.harness.behavior.callRpc('noteEvidence', input, other), /Only GTD/);
  await writeFile(incoming, 'Sentinel incoming edit');
  await assert.rejects(evidence, { code: 'conflict', message: /conflict/i });
  assert.equal(await readFile(canonical, 'utf8'), text);
  assert.equal(await readFile(incoming, 'utf8'), 'Sentinel incoming edit');
  assert.ok(!f.calls.some(call => call.method === 'mirrorWriteCheck'));
  const logs = JSON.stringify(f.harness.inspection.logEntries);
  assert.match(logs, /Obsidian rpc conflict/);
  assert.doesNotMatch(logs, /Synthetic\.md|Sentinel incoming edit/);
});

test('GTD can opt into evidence of a genuinely absent section and the writer newline', async t => {
  const f = await fixture(t);
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const path = 'Synthetic.md';
  const file = join(f.directory, path);
  const input = { vaultId: 'one', path, requiredSection: 'TODO', requireUnconflicted: true };
  const read = (extra: object = { allowMissingSection: true }) =>
    f.harness.behavior.callRpc('noteEvidence', { ...input, ...extra }, gtd);
  const absent = '# Synthetic\r\n\r\n```md\r\n## TODO\r\n```\r\n';
  await writeFile(file, absent);
  await assert.rejects(() => read({}));
  await assert.rejects(() => read({ allowMissingSection: true, requireUnconflicted: undefined }));
  await assert.rejects(() => read({ allowMissingSection: true, requiredSection: undefined }));
  await assert.rejects(() => f.harness.behavior.callRpc('noteEvidence', { ...input, allowMissingSection: true }), /Only GTD/);
  assert.deepEqual(await read(), { hash: hash(absent), properties: {}, receipt: null, section: '', sectionMissing: true, sectionNewline: '\r\n' });
  for (const text of ['### **todo**\n', '> ## TODO\n', '## TODO\n\n### todo\n', '## TODO\n\n## TODO\n',
    '```md\n## TODO\n', '---\ninvalid: [yaml\n---\n']) {
    await writeFile(file, text);
    await assert.rejects(() => read(), JSON.stringify(text));
  }
  const present = '# Synthetic\n\n## TODO\r\n\r\nFirst\r\nsecond\r\n';
  await writeFile(file, present);
  const former = { hash: hash(present), properties: {}, receipt: null, section: 'First\r\nsecond' };
  assert.deepEqual(await read({}), former);
  assert.deepEqual(await read(), { ...former, sectionNewline: '\n' });
  await writeFile(file, absent);
  await writeFile(file + '.icloud-conflict1', 'Incoming');
  await assert.rejects(() => read(), { code: 'conflict' });
});

test('GTD makes one empty folder in an existing folder, never over anything, and logs no name or path', async t => {
  const f = await fixture(t, 'ready', async root => {
    await mkdir(join(root, 'Areas'));
    await writeFile(join(root, 'Areas', 'Garden.md'), 'Area note');
    await writeFile(join(root, 'Areas', 'Shed'), 'A file with the name');
    await mkdir(join(root, 'Areas', 'beds'));
    await writeFile(join(root, 'Areas', 'beds', 'Kept.md'), 'Owner content');
    // A folder with the exact name beside a file whose name differs only in letter case, as a case-sensitive disk allows.
    await mkdir(join(root, 'Areas', 'Pond'));
    await writeFile(join(root, 'Areas', 'pond'), 'Another entry with the name');
  });
  await writeFile(join(f.owner, 'Outside.md'), 'Private');
  await symlink(f.owner, join(f.directory, 'Escape'));
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const create = (path: string, caller: unknown = gtd) =>
    f.harness.behavior.callRpc('createFolder', { vaultId: 'one', path, operationId: randomUUID() }, caller as typeof gtd) as Promise<{ outcome: string }>;
  await assert.rejects(create('Areas/Garden', { experimental_caller: { kind: 'plugin', pluginId: 'verifier' } }), { code: 'forbidden' });
  await assert.rejects(create('Areas/Garden', { experimental_caller: { kind: 'client' } }), { code: 'forbidden' });
  assert.equal((await create('Areas/Garden')).outcome, 'created');
  assert.ok((await stat(join(f.directory, 'Areas', 'Garden'))).isDirectory());
  assert.deepEqual(await readdir(join(f.directory, 'Areas', 'Garden')), []);
  assert.equal((await create('Areas/Garden')).outcome, 'exists');
  // A file with the name, or a folder whose name differs only in letter case, is left as it is.
  assert.equal((await create('Areas/Shed')).outcome, 'occupied');
  assert.equal(await readFile(join(f.directory, 'Areas', 'Shed'), 'utf8'), 'A file with the name');
  assert.equal((await create('Areas/Beds')).outcome, 'occupied');
  assert.equal((await create('Areas/GARDEN')).outcome, 'occupied');
  assert.equal((await create('Areas/Pond')).outcome, 'occupied');
  // Only one folder, in a folder that exists, inside the vault.
  assert.equal((await create('Missing/Garden')).outcome, 'not_created');
  assert.equal((await create('Escape/Made')).outcome, 'not_created');
  assert.equal((await create('Areas/Note.md')).outcome, 'not_created');
  assert.deepEqual((await readdir(join(f.directory, 'Areas'))).sort(), ['Garden', 'Garden.md', 'Pond', 'Shed', 'beds', 'pond']);
  assert.deepEqual((await readdir(join(f.directory, 'Areas', 'beds'))), ['Kept.md']);
  assert.deepEqual((await readdir(f.owner)).sort(), ['Outside.md', 'vault']);
  assert.ok(!f.calls.some(call => call.method === 'mirrorWriteCheck'));
  const logs = JSON.stringify(f.harness.inspection.logEntries);
  assert.match(logs, /Obsidian folder_create outcome=created/);
  assert.doesNotMatch(logs, /Garden|Areas|Shed|Beds|Pond|Escape|Missing|sentinel-private/);
});

test('a folder is not made in a vault whose local changes are paused', async t => {
  const f = await fixture(t, 'read_only', async root => { await mkdir(join(root, 'Areas')); });
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const reply = await f.harness.behavior.callRpc('createFolder', { vaultId: 'one', path: 'Areas/Garden', operationId: randomUUID() }, gtd) as { outcome: string };
  assert.equal(reply.outcome, 'not_created');
  assert.deepEqual(await readdir(join(f.directory, 'Areas')), []);
});

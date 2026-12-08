import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { DesktopLinks } from '../adapters/desktop-links.ts';
import { diagnosticLogger } from '../adapters/diagnostic-log.ts';
import { InventoryTrace } from '../core/inventory-trace.ts';
import { plugin } from '../server.ts';
import { MarkdownNotes } from '../adapters/markdown-notes.ts';
import { projectMoveEvidence } from '../adapters/project-move-evidence.ts';
import { VaultError } from '../core/ports.ts';
import { noteOperationId } from '../core/operation-id.ts';

test('paired evidence correlates Desktop occurrences and checks nested mirror-prefixed targets', async () => {
  const parser = new MarkdownNotes();
  const path = 'Projects/Paint.md';
  const source = 'Reference.md';
  const original = '[[Projects/Paint|paint project]]';
  const text = '🌲 ' + original;
  const tree = { revision: 'tree', revisionAfterSave: () => 'tree',
    rows: [{ path, kind: 'file' as const, identity: 'note', saveVersion: 'note', hash: 'note hash', text: '# Paint' },
      { path: source, kind: 'file' as const, identity: 'referrer', text }] };
  const resolve = async () => [{ status: 'resolved' as const, target: 'Life/' + path }];
  const position = [text.indexOf(original), text.length];
  const verify = (startEnd: number[], raw: string, name = 'Projects/Paint', copies = 1) =>
    projectMoveEvidence(tree, path, [], parser, async () =>
      Array.from({ length: copies }, () => [source, 'link', 'Projects/Paint', startEnd, raw, name, path]), 'Life', resolve);
  await verify(position, original);
  const conflict = (error: unknown) => error instanceof VaultError && error.category === 'conflict';
  await assert.rejects(verify(position.map(offset => offset + 1), original), conflict);
  await assert.rejects(verify(position, '[[Projects/Paint|other project]]'), conflict);
  await assert.rejects(verify(position, original, 'Paint'), conflict);
  await assert.rejects(verify(position, original, 'Projects/Paint', 2), conflict);
  const prefixed = original.replace('Projects/', 'Life/Projects/');
  tree.rows[1].text = prefixed;
  await assert.rejects(projectMoveEvidence(tree, path, [], parser, async () =>
    [[source, 'link', 'Life/Projects/Paint', [0, prefixed.length], prefixed, 'Life/Projects/Paint', null]],
  'Life', resolve), error => error instanceof VaultError && error.category === 'ambiguous_link');
});

test('paired evidence bounds mirror-prefixed resolver arguments without dropping occurrences', async () => {
  const parser = new MarkdownNotes();
  const path = 'Project.md', source = 'Referrer.md';
  const names = Array.from({ length: 54 }, (_, i) => 'Life/' + 'folder/'.repeat(140) + 'Target ' + i);
  let text = '';
  const indexed = [...names, names[0]].map(name => {
    const original = '[[' + name + ']]';
    const span = [text.length, text.length + original.length];
    text += original + '\n';
    return [source, 'link', name, span, original, name, null];
  });
  const tree = { revision: 'tree', revisionAfterSave: () => 'tree',
    rows: [{ path, kind: 'file' as const, identity: 'note', saveVersion: 'note', hash: 'note hash', text: '# Project' },
      { path: source, kind: 'file' as const, identity: 'referrer', text }] };
  const batches: string[][] = [];
  await projectMoveEvidence(tree, path, [], parser, async () => indexed, 'Life', async (from, batch) => {
    assert.equal(from, source);
    assert.ok(Buffer.byteLength(JSON.stringify(batch)) <= 40_000);
    batches.push(batch);
    return batch.map(() => ({ status: 'missing' }));
  });
  assert.equal(batches.length, 2);
  assert.deepEqual(batches.flat(), names);
});

test('Desktop shares one private process, cleans it up, and redacts transport failures', async t => {
  const owner = await mkdtemp('/tmp/pa-desktop-test-');
  t.after(() => rm(owner, { recursive: true, force: true }));
  const trace = join(owner, 'trace');
  const desktop = join(owner, 'desktop'), cli = join(owner, 'cli');
  const shared = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const profile = path.join(process.env.XDG_CONFIG_HOME, 'obsidian');
const config = JSON.parse(fs.readFileSync(path.join(profile, 'obsidian.json')));
const trace = ${JSON.stringify(trace)};
assert.deepEqual(Object.keys(config.vaults), ['fixture']);
assert.equal(fs.statSync(process.cwd()).mode & 0o777, 0o700);
assert.equal(process.env.ELECTRON_DISABLE_SANDBOX, undefined);
`;
  await writeFile(desktop, shared + `
assert.ok(!process.argv.some(arg => arg.includes('no-sandbox')));
fs.appendFileSync(trace, JSON.stringify({ pid: process.pid, cwd: process.cwd() }) + '\\n');
require('node:net').createServer().listen(path.join(process.env.XDG_RUNTIME_DIR, '.obsidian-cli.sock'));
`, { mode: 0o700 });
  await writeFile(cli, shared + `
const [selector, command, ...args] = process.argv.slice(2);
assert.equal(selector, 'vault=fixture');
if (command === 'eval' && args[0].includes('window.close')) {
  const row = fs.readFileSync(trace, 'utf8').trim().split('\\n').map(JSON.parse).at(-1);
  process.kill(row.pid, 'SIGTERM');
  console.log('=> closing');
} else if (command === 'eval') {
  console.log('=> ' + JSON.stringify({ directory: config.vaults.fixture.path, restricted: true, updateLinks: true }));
} else if (args.includes('path=Lost.md')) {
  console.error('sentinel-private path/token'); process.exitCode = 1;
} else console.log(JSON.stringify([{ file: 'Source.md' }]));
`, { mode: 0o700 });
  const logs: string[] = [];
  const runner = new DesktopLinks({ desktop, cli }, diagnosticLogger(message => logs.push(message)));
  t.after(() => runner.stop());
  const target = { id: 'fixture', directory: owner, identity: 'fixture-directory' };
  const check = async () => {};
  const start = runner.run(target, { kind: 'start' }, async phase => {
    if (phase === 'before_command') await delay(510);
  });
  const inventory = new InventoryTrace();
  inventory.path = 'desktop';
  await runner.run(target, { kind: 'eval', code: 'true' }, check, undefined, undefined, inventory);
  await start;
  const summary = inventory.summary('complete')!;
  assert.match(summary, /outcome=slow path=desktop .*inventory_ms=\d+/);
  assert.ok(Number(/desktop_queue_ms=(\d+)/.exec(summary)?.[1]) >= 500);
  assert.deepEqual(await runner.run(target, { kind: 'backlinks', path: 'Target.md' }, check),
    { kind: 'backlinks', value: [{ file: 'Source.md' }] });
  await assert.rejects(runner.run(target, { kind: 'backlinks', path: 'Lost.md' }, check), /unavailable/);
  assert.deepEqual(logs, ['Obsidian desktop_command unavailable']);
  assert.doesNotMatch(JSON.stringify(logs), /sentinel|token/);
  const first = JSON.parse((await readFile(trace, 'utf8')).trim());
  process.kill(first.pid, 'SIGTERM');
  for (let i = 0; runner.running && i < 50; i++) await delay(20);
  await runner.run(target, { kind: 'start' }, check);
  const rows = (await readFile(trace, 'utf8')).trim().split('\n').map(row => JSON.parse(row));
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0].cwd, rows[1].cwd);
  await assert.rejects(lstat(rows[0].cwd), /ENOENT/);
  const replacement = new DesktopLinks({ desktop, cli }, () => {});
  t.after(() => replacement.stop());
  const activating = replacement.run(target, { kind: 'start' }, check);
  await delay(50);
  assert.equal(replacement.running, false);
  assert.equal((await readFile(trace, 'utf8')).trim().split('\n').length, 2);
  await runner.stop();
  await assert.rejects(lstat(rows[1].cwd), /ENOENT/);
  await activating;
  assert.equal((await readFile(trace, 'utf8')).trim().split('\n').length, 3);
});

const managed = process.env.PA_OBSIDIAN_TEST_MANAGED === '1';
const binaries = { desktop: process.env.PA_OBSIDIAN_TEST_DESKTOP, cli: process.env.PA_OBSIDIAN_TEST_CLI };
test('normal tools use native Desktop against a disposable vault', {
  skip: !managed && (!binaries.desktop || !binaries.cli), timeout: managed ? 220_000 : 40_000,
}, async t => {
  const owner = await mkdtemp('/tmp/pa-native-desktop-');
  const root = join(owner, 'vault');
  await Promise.all(['.obsidian', 'Active', 'Done', 'OldFolder', 'Elsewhere', 'Active/Support/Nested'].map(folder => mkdir(join(root, folder), { recursive: true })));
  await writeFile(join(root, '.obsidian/app.json'), '{"alwaysUpdateLinks":true}');
  const original = '\r\n# Target\r\n\r\n- [ ] item\r\n';
  await writeFile(join(root, 'Active/Target.md'), original);
  const accentPath = 'Café.md';
  const accentFilename = accentPath.normalize('NFD');
  const accentOriginal = '---\r\nstatus: ready # keep\r\n---\r\n\r\nOriginal café\r\n';
  await writeFile(join(root, accentFilename), accentOriginal);
  const longPath = 'Active/Long.md';
  const longFile = join(root, longPath);
  const longNote = '---\r\nstatus: ready # keep this\r\nlabel: \'café\'\r\n---\r\n\r\n' +
    'sentinel-unchanged 🌲 ' + 'a'.repeat(61_000) + '\r\n\r\n- [ ] long task\r\n';
  assert.ok(2 * Buffer.byteLength(JSON.stringify(longNote)) > 100_000);
  await writeFile(longFile, longNote);
  await writeFile(join(root, 'Elsewhere/Target.md'), '# Separate namesake');
  await writeFile(join(root, 'Occupied.md'), 'sentinel-occupied');
  await writeFile(join(root, 'OldFolder/Child.md'), '# Child\n');
  await writeFile(join(root, 'Active/Support/Visible.md'), '# Visible');
  await writeFile(join(root, 'Active/Support/Nested/Deep.md'), '---\nstatus: [invalid\n---\n# Deep');
  await writeFile(join(root, 'Malformed.md'), '---\nstatus: [invalid\n---\n# Malformed');
  await writeFile(join(root, 'Reference.md'), '[[Active/Target]] and [[OldFolder/Child]]\n');
  const id = 'fixture';
  const cli = join(owner, 'observe-cli');
  const fault = join(owner, 'next-write-fault');
  if (!managed) await writeFile(cli, `#!${process.execPath}
const { spawnSync } = require('node:child_process');
const { existsSync, readFileSync, unlinkSync, appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
let loseReply = false;
if (args[2]?.includes('app.vault.process(file') && args[2].includes(${JSON.stringify(longPath)})) {
  if (Buffer.byteLength(args[2]) > 4096 || args[2].includes('sentinel-unchanged')) process.exit(2);
  const fault = ${JSON.stringify(fault)};
  if (existsSync(fault)) {
    const mode = readFileSync(fault, 'utf8');
    unlinkSync(fault);
    if (mode === 'stale') appendFileSync(${JSON.stringify(longFile)}, 'Concurrent change.\\r\\n');
    loseReply = mode === 'lost-reply';
  }
}
const result = spawnSync(${JSON.stringify(binaries.cli)}, args);
if (loseReply && result.status === 0) {
  console.error('sentinel-private transport output');
  process.exit(1);
}
if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exitCode = result.status ?? 1;
`, { mode: 0o700 });
  const { bb, harness } = createFakePluginHost({ pluginId: 'obsidian', settings: managed ? {} : {
    desktopBinary: binaries.desktop!, desktopCli: cli, desktopVaultId: id,
  } });
  let denyGrant = false, bindingChanged = false, denyAfter = Infinity, configureCount = 0, grantCount = 0;
  const sdk = { ...bb.sdk, plugins: {
    async list() { return { plugins: [{ id: 'icloud', enabled: true, status: 'running' }] }; },
    async callRpc({ method, input, outputSchema }: { method: string; input: { revision: number }; outputSchema: { parse(value: unknown): unknown } }) {
      const info = await lstat(root, { bigint: true });
      if (method === 'mirrorConfigure') configureCount++;
      if (method === 'mirrorDirectoryGrant') {
        grantCount++;
        if (bindingChanged) throw new experimental_PluginRpcCallError({ code: 'conflict', message: 'Synthetic changed binding',
          issues: [{ path: ['mirrorAccess'], message: 'source_changed' }] });
        if (denyGrant || grantCount >= denyAfter) throw new Error('sentinel denied grant');
      }
      const replies: Record<string, unknown> = {
        status: { mirrorFileAccessVersion: 1, mirrorAccessVersion: 3, available: true, connected: false, challenge: null, mirrors: [
          { id, folder: { name: 'Fixture' }, initialized: true, enabled: false, phase: 'paused', lastSuccess: null, failure: null, filesystem: 'ready',
            local: { available: true, reason: null, pendingAgeMs: null, applicationBlocker: null } },
        ] },
        mirrorConfigure: { ok: true, value: { revision: input?.revision } },
        mirrorWriteCheck: { ok: true, value: null },
        pushChange: null,
        mirrorDirectory: { directory: root },
        mirrorDirectoryGrant: { directory: root, rootDev: String(info.dev), rootIno: String(info.ino) },
        fileReceipts: { ok: true, value: [] },
        fileMoveReceipts: { ok: true, value: [] },
      };
      return outputSchema.parse(replies[method]);
    },
  } } as unknown as BbPluginApi['sdk'];
  await plugin({ ...bb, sdk });
  t.after(async () => { await harness.lifecycle.dispose(); await rm(owner, { recursive: true, force: true }); });
  const connected = await harness.behavior.callRpc('connect', { vaultId: id }) as any;
  assert.equal(connected.desktop.mode, managed ? 'managed' : 'manual');
  const tool = async (name: string, input: object, category?: string) => {
    if (name === 'move_note' || name === 'move_folder') input = { operationId: randomUUID(), ...input };
    const result = await harness.behavior.callAgentTool('obsidian_' + name,
      name === 'recover_receipts' ? input : { vaultId: id, ...input }, { threadId: 'test' });
    assert.notEqual(typeof result, 'string');
    if (typeof result === 'string') throw new Error('bad test reply');
    const row = JSON.parse((result.content[0] as { text: string }).text);
    if (category) assert.equal(row.category, category);
    else assert.equal(result.isError, undefined, JSON.stringify(row));
    return row;
  };
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'inventory-test' } };
  const vaultInventory = async () => harness.behavior.callRpc('vaultInventory', { vaultId: id, root: '', fields: ['status', 'title'] }, caller) as Promise<any>;
  const first = await tool('read_note', { path: 'Active/Target.md' });
  assert.equal(first.text, original);
  assert.equal(first.hash, createHash('sha256').update(original).digest('hex'));
  const admitted = await vaultInventory();
  const accent = admitted.notes.find((row: { path: string }) => row.path === accentPath);
  assert.ok(accent);
  const accentBefore = await tool('read_note', { path: accent.path });
  assert.equal(accentBefore.editReady, true);
  assert.equal(accentBefore.text, accentOriginal);
  const accentEdit = await tool('edit_note', { path: accent.path, expectedHash: accentBefore.hash,
    replacements: [{ oldText: 'Original café', newText: 'Updated café' }] });
  assert.equal(accentEdit.receipt.outcome, 'saved_locally_pending_sync');
  const accentIntermediate = await tool('read_note', { path: accent.path });
  const accentProperties = await tool('update_properties', { path: accent.path, expectedHash: accentIntermediate.hash, set: { status: 'done' } });
  assert.equal(accentProperties.receipt.outcome, 'saved_locally_pending_sync');
  const accentFinal = accentOriginal.replace('Original café', 'Updated café').replace('status: ready', 'status: "done"');
  assert.equal((await tool('read_note', { path: accent.path })).text, accentFinal);
  assert.deepEqual(await readFile(join(root, accentFilename)), Buffer.from(accentFinal));
  assert.deepEqual((await readdir(root)).filter(name => name.normalize('NFC') === accentPath), [accentFilename]);
  assert.equal(admitted.notes.find((row: any) => row.path === 'Malformed.md').malformed, true);
  assert.deepEqual(admitted.source, { vaultId: id, name: 'Fixture', lastSuccess: null, cloudConnected: false, enabled: false, phase: 'paused', failure: null });
  const grantsBefore = grantCount;
  const scoped = await harness.behavior.callRpc('vaultInventory',
    { vaultId: id, root: '', metadataFolders: ['Active'], metadataDepth: 2, fields: ['status'] }, caller) as typeof admitted;
  assert.ok(grantCount >= grantsBefore + 2, 'the metadata query reauthorized the exact directory before and after the read');
  assert.equal(configureCount, 1, 'unchanged configuration is already confirmed');
  assert.equal(scoped.notes.find((row: any) => row.path === 'Active/Support/Nested/Deep.md').malformed, false);
  assert.equal(scoped.incomplete, false);
  const watchInput = { vaultId: id, folders: ['Active', 'Done'] };
  await assert.rejects(harness.behavior.callRpc('inventoryRevision', watchInput, caller), /Only GTD/);
  const probe = () => harness.behavior.callRpc('inventoryRevision', watchInput, {
    experimental_caller: { kind: 'plugin', pluginId: 'gtd' },
  }) as Promise<string | null>;
  let revision = await probe();
  assert.match(revision ?? '', /^[a-f0-9-]{36}:0$/);
  const observed = async () => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const next = await probe();
      if (next && next !== revision) { revision = next; return; }
      await delay(100);
    }
    assert.fail('Desktop did not publish an indexed inventory change');
  };
  const added = join(root, 'Active/Watched.md');
  const draft = '---\nstatus: active\ntitle: Before\n---\n# Watched\n\n## TODO\n\n- [ ] Check inventory\n\n## Notes\n\nPreserve this paragraph.\n';
  await writeFile(added, draft);
  await observed();
  const indexed = (await vaultInventory()).notes.find((note: any) => note.path === 'Active/Watched.md');
  assert.equal(indexed?.properties.status, 'active');
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const target = { vaultId: id, path: 'Active/Watched.md' };
  const taskSection = { ...target, heading: 'TODO' };
  const readSection = () => harness.behavior.callRpc('readNoteSection', taskSection, gtd) as Promise<{ text: string; hash: string }>;
  const initialSection = await readSection();
  const marked = draft.replace('[ ]', '[/]');
  await writeFile(added, marked);
  await observed();
  assert.deepEqual((await vaultInventory()).notes.find((note: any) => note.path === target.path), indexed);
  const changedSection = await readSection();
  assert.notEqual(changedSection.hash, initialSection.hash);
  assert.match(changedSection.text, /\[\/\] Check inventory/);

  const operationId = randomUUID();
  const write = { ...taskSection, expectedHash: changedSection.hash, operationId, text: '- [x] Check inventory\n' };
  const saved = await harness.behavior.callRpc('writeNoteSection', write, gtd);
  assert.deepEqual(saved, { operationId, outcome: 'saved_locally_pending_sync' });
  const savedBody = await readFile(added, 'utf8');
  assert.equal(savedBody, marked.replace('[/]', '[x]'));
  const laterBody = savedBody.replace('[x]', '[ ]').replace('title: Before', 'title: After');
  await writeFile(added, laterBody);
  const receipt = await harness.behavior.callRpc('noteEvidence', { ...target, operationId, includeReceiptHash: true }, gtd);
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  assert.deepEqual(receipt, {
    hash: digest(laterBody), properties: { status: 'active', title: 'After' }, receipt: 'saved_locally_pending_sync',
    receiptHash: digest(savedBody), receiptPreviousHash: changedSection.hash,
  });
  const staleId = randomUUID();
  assert.deepEqual(await harness.behavior.callRpc('writeNoteSection', { ...write, operationId: staleId }, gtd),
    { operationId: staleId, outcome: 'not_saved', reason: 'changed' });
  const replayId = noteOperationId();
  const replayInput = { ...write, operationId: replayId, type: 'section' };
  const exactReceipt = (operationId: string) => harness.behavior.callRpc('noteSaveReceipt', { ...target, operationId }, gtd);
  assert.equal(await exactReceipt(replayId), null);
  assert.deepEqual(await harness.behavior.callRpc('replayLocalMutation', replayInput, gtd),
    { operationId: replayId, outcome: 'not_saved', reason: 'changed' });
  assert.equal(await exactReceipt(replayId), null, 'Pre-write refusal records no save receipt');
  assert.equal(await readFile(added, 'utf8'), laterBody);
  const guardedId = 'project-' + randomUUID();
  const change = { ...taskSection, kind: 'section', expectedHash: digest(laterBody), text: '- [/] Check inventory' };
  const guarded = { requestId: randomUUID(), excludedProjectId: guardedId, change };
  assert.equal(await harness.behavior.callRpc('applyNoteChange', guarded, gtd), 'accepted');
  const unrelatedSave = await readFile(added, 'utf8');
  const becameOwned = unrelatedSave.replace('status: active\n', `status: active\nid: ${guardedId}\n`);
  await writeFile(added, becameOwned);
  const fresh = { ...guarded, requestId: randomUUID(), change: { ...change, expectedHash: digest(becameOwned) } };
  assert.equal(await harness.behavior.callRpc('applyNoteChange', fresh, gtd), 'rejected');
  // Emulate interruption after the receipt is durable, before the ticket recorded its outcome.
  bb.storage.database().prepare('UPDATE note_change_requests SET outcome = NULL WHERE request_id = ?').run(guarded.requestId);
  assert.equal(await harness.behavior.callRpc('applyNoteChange', guarded, gtd), 'accepted');
  assert.equal(await readFile(added, 'utf8'), becameOwned);
  await observed();
  assert.equal((await vaultInventory()).notes.find((note: any) => note.path === 'Active/Watched.md')?.properties.title, 'After');
  await rename(added, join(root, 'Elsewhere/Watched.md'));
  await observed();
  assert.equal((await vaultInventory()).notes.some((note: any) => note.path === 'Active/Watched.md'), false);
  assert.equal(await harness.behavior.callRpc('noteEvidence', { ...target, requiredSection: 'TODO', reportMissing: true }, gtd), null);
  const returned = join(root, 'Done/Renamed.md');
  await rename(join(root, 'Elsewhere/Watched.md'), returned);
  await observed();
  assert.equal((await vaultInventory()).notes.find((note: any) => note.path === 'Done/Renamed.md')?.properties.title, 'After');
  await unlink(returned);
  await observed();
  assert.equal((await vaultInventory()).notes.some((note: any) => note.path === 'Done/Renamed.md'), false);
  await rename(join(root, 'Active/Support/Visible.md'), join(root, 'Active/Support/Arrived.md'));
  const refreshed = await harness.behavior.callRpc('vaultInventory',
    { vaultId: id, root: '', metadataFolders: ['Active'], metadataDepth: 2, fields: ['status'] }, caller) as typeof admitted;
  const paths = refreshed.notes.map((row: any) => row.path);
  assert.ok(refreshed.incomplete || paths.includes('Active/Support/Arrived.md'));
  assert.ok(refreshed.incomplete || !(paths.includes('Active/Support/Visible.md') && paths.includes('Active/Support/Arrived.md')));
  assert.equal((await tool('resolve_link', { path: 'Reference.md', link: '[[Target]]' })).status, 'ambiguous');
  assert.deepEqual((await tool('get_note_metadata', { path: 'Active/Target.md', backlinks: true })).backlinkSources, ['Reference.md']);
  assert.deepEqual((await tool('search_notes', { text: 'missing-unique-native-search-query' })).results, []);
  assert.equal((await tool('search_notes', { text: 'item' })).results.find((row: any) => row.path === 'Active/Target.md').lineStart, 4);
  assert.equal((await tool('list_tasks', { path: 'Active/Target.md' })).results[0].marker, ' ');
  const task = await tool('edit_note', { path: 'Active/Target.md', expectedHash: first.hash, task: { line: 4, marker: 'x' } });
  assert.equal(task.receipt.outcome, 'saved_locally_pending_sync');
  const updated = await tool('read_note', { path: 'Active/Target.md' });
  await tool('update_properties', { path: 'Active/Target.md', expectedHash: updated.hash,
    set: { status: Array(7).fill('\\'.repeat(4000)) } }, 'capacity');
  assert.deepEqual(await readFile(join(root, 'Active/Target.md')), Buffer.from(original.replace('[ ]', '[x]')));
  const properties = await tool('update_properties', { path: 'Active/Target.md', expectedHash: updated.hash, set: { status: 'active' } });
  assert.equal(properties.receipt.outcome, 'saved_locally_pending_sync');
  assert.equal((await tool('search_notes', { pathGlob: 'Active/Target.md', properties: [{ key: 'status', equals: 'active' }], mode: 'count' })).totalMatches, 1);
  assert.equal((await tool('move_note', { path: 'Active/Target.md', destination: 'Occupied.md' })).outcome, 'not_moved');
  assert.equal(await readFile(join(root, 'Occupied.md'), 'utf8'), 'sentinel-occupied');
  const moved = await tool('move_note', { path: 'Active/Target.md', destination: 'Done/Target.md' });
  assert.equal(moved.outcome, 'moved_locally_pending_sync');
  const folder = await tool('move_folder', { path: 'OldFolder', destination: 'Done/NewFolder' });
  assert.equal(folder.outcome, 'moved_locally_pending_sync');
  assert.match(await readFile(join(root, 'Reference.md'), 'utf8'), /\[\[Done\/Target\]\].*\[\[(?:Done\/NewFolder\/)?Child\]\]/);
  assert.equal((await tool('resolve_link', { path: 'Reference.md', link: '[[Child]]' })).target, 'Done/NewFolder/Child.md');
  const before = await tool('read_note', { path: 'Done/Target.md' });
  const checkedSave = await tool('update_properties', { path: 'Done/Target.md', expectedHash: before.hash, set: { status: 'done', done: true } });
  assert.equal(checkedSave.receipt.outcome, 'saved_locally_pending_sync');
  assert.equal((await tool('move_status', { operationId: moved.operationId })).outcome, 'moved_locally_pending_sync');
  await rename(join(root, 'Done/Target.md'), join(root, 'Done/Substituted.md'));
  await writeFile(join(root, 'Done/Target.md'), original);
  assert.equal((await tool('move_status', { operationId: moved.operationId })).outcome, 'uncertain');
  const page = await tool('search_notes', { pathGlob: '**/*.md', limit: 1 });
  assert.ok(page.nextCursor);
  denyGrant = true;
  await tool('search_notes', { cursor: page.nextCursor }, 'source_unavailable');
  denyGrant = false;
  const resumedPage = await tool('search_notes', { cursor: page.nextCursor, limit: 1 });
  assert.ok(resumedPage.nextCursor);
  bindingChanged = true;
  await tool('search_notes', { cursor: resumedPage.nextCursor }, 'cursor_expired');
  bindingChanged = false;
  await tool('search_notes', { cursor: resumedPage.nextCursor }, 'cursor_expired');
  denyAfter = grantCount + 2;
  await tool('read_note', { path: 'Reference.md' }, 'source_unavailable');
  denyAfter = Infinity;
  assert.equal((await tool('read_note', { path: 'Reference.md' })).complete, true);

  const readLong = async (expected: string) => {
    let page = await tool('read_note', { path: longPath });
    assert.equal(page.editReady, false);
    assert.ok(page.nextCursor);
    let text = page.text;
    while (page.nextCursor) {
      page = await tool('read_note', { path: longPath, cursor: page.nextCursor });
      text += page.text;
    }
    assert.equal(page.text, '');
    assert.equal(page.editReady, true);
    assert.equal(text, expected);
    return page.hash as string;
  };
  const firstPage = await tool('read_note', { path: longPath });
  await tool('update_properties', { path: longPath, expectedHash: firstPage.hash,
    set: { status: 'active' } }, 'complete_read_required');
  const longHash = await readLong(longNote);
  await tool('update_properties', { path: longPath, expectedHash: longHash,
    set: { extra: Array(2).fill('b'.repeat(4000)) } }, 'parser_limit');
  const longProperties = await tool('update_properties', { path: longPath, expectedHash: longHash, set: { status: 'active' } });
  const changed = longNote.replace('status: ready', 'status: "active"');
  assert.equal(longProperties.receipt.outcome, 'saved_locally_pending_sync');
  assert.deepEqual(await readFile(longFile), Buffer.from(changed));
  const changedHash = await readLong(changed);
  const longTask = await tool('edit_note', { path: longPath, expectedHash: changedHash, task: { line: 8, marker: 'x' } });
  const finished = changed.replace('[ ]', '[x]');
  assert.equal(longTask.receipt.outcome, 'saved_locally_pending_sync');
  assert.deepEqual(await readFile(longFile), Buffer.from(finished));

  if (!managed) {
    const patch = (expectedHash: string, status: string) => harness.behavior.callRpc('writeProperties', {
      vaultId: id, path: longPath, expectedHash, set: { status }, operationId: randomUUID(),
    }, { experimental_caller: { kind: 'plugin', pluginId: 'gtd' } }) as Promise<{ operationId: string; outcome: string }>;
    await writeFile(fault, 'stale');
    const stale = await patch(longTask.receipt.hash, 'stale edit');
    assert.equal(stale.outcome, 'not_saved');
    const current = finished + 'Concurrent change.\r\n';
    assert.deepEqual(await readFile(longFile), Buffer.from(current));
    assert.equal((await tool('recover_receipts', { request: { action: 'inspect', operationId: stale.operationId } })).status, 'not_applied');

    await writeFile(fault, 'lost-reply');
    const interrupted = await patch(await readLong(current), 'lost reply');
    assert.equal(interrupted.outcome, 'uncertain');
    await assert.rejects(lstat(fault), { code: 'ENOENT' });
    const applied = current.replace('status: "active"', 'status: "lost reply"');
    assert.deepEqual(await readFile(longFile), Buffer.from(applied));
    assert.deepEqual(await tool('recover_receipts', { request: { action: 'inspect', operationId: interrupted.operationId } }), {
      operationId: interrupted.operationId, kind: 'save', status: 'unresolved', checks: [], blocker: 'missing_operation_specific_evidence',
    });
    await tool('update_properties', { path: longPath, expectedHash: await readLong(applied), set: { status: 'retry' } }, 'busy');
    assert.deepEqual(await readFile(longFile), Buffer.from(applied));
  }
  if (process.env.PA_GTD_TEST_NATIVE === '1') {
    const life = root;
    await Promise.all(['Projects/Deferred', 'Areas', 'Contexts', 'People'].map(folder => mkdir(join(life, folder), { recursive: true })));
    const projectId = 'project-' + randomUUID();
    const areaId = 'area-' + randomUUID();
    const generation = randomUUID();
    const personId = randomUUID();
    const projectPath = 'Projects/Paint.md';
    const destination = 'Projects/Paint the studio.md';
    const fixtures: Record<string, string> = {
      [projectPath]: `---\nid: ${projectId}\narea: ${areaId}\n---\n\n## TODO\n\n- [ ] Buy paint [[Contexts/Errands]]\n\n## Notes\n\nKeep this paragraph.\n`,
      'Areas/Studio.md': `---\nid: ${areaId}\n---\n\n## TODO\n\n- [ ] Sweep the studio\n`,
      'Contexts/Errands.md': '# Errands\n',
      'People/Cat.md': `---\nid: ${personId}\nname: Cat Example\n---\n`,
      'GTD disposable cohort.md': `---\ngtd-cohort-generation: ${generation}\n---\n`,
      'Referring note.md': '[[Projects/Paint]]\n',
    };
    await Promise.all(Object.entries(fixtures).map(([path, text]) => writeFile(join(root, path), text)));
    await assert.rejects(harness.behavior.callRpc('gtdCohortIdentity', { vaultId: id, root: '' }, caller), /Only GTD/);
    const { fingerprint, legacyPending } = await harness.behavior.callRpc('vaultDirectoryEvidence', { vaultId: id, root: '' }, gtd) as
      { fingerprint: string; legacyPending: boolean };
    assert.equal(legacyPending, false);
    const bind = (path: string) => ({ path, hash: digest(fixtures[path]) });
    const gtdModule = '../../gtd/server.ts';
    const { plugin: gtdPlugin } = await import(gtdModule);
    const calls: string[] = [];
    const dropped = new Map<string, object>();
    const replays: object[] = [];
    const moveProofs: unknown[] = [];
    let holdCatalogFields = false;
    let losePairedNoteReply = false;
    const checkedMoves: Array<{ operationId: string; kind: string }> = [];
    const cohortHost = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: id }, sdk: {
      threads: { async list() { return []; } },
      plugins: { async callRpc({ pluginId, method, input }: any) {
        if (pluginId === 'fastmail' && method === 'fastmailConversationStatus')
          return { status: 'ok', unread: 0, latestAt: null, sender: null };
        assert.equal(pluginId, 'obsidian');
        calls.push(method);
        if (method === 'projectMoveEvidence') {
          const proof = await harness.behavior.callRpc(method, input, gtd);
          moveProofs.push(proof);
          return proof;
        }
        if (method === 'movePath' && input.expectedTree) {
          checkedMoves.push(input);
          const reply = await harness.behavior.callRpc(method, input, gtd);
          if (input.kind === 'note' && losePairedNoteReply) {
            losePairedNoteReply = false;
            throw new Error('sentinel-private paired note reply');
          }
          return reply;
        }
        if (method === 'writeNoteSection' || method === 'movePath' && !dropped.has(method) || method === 'addSectionLink' ||
            method === 'writeOwnedProjectFields' && holdCatalogFields) {
          const key = method === 'writeNoteSection' ? input.path + ':' + input.heading : method;
          assert.equal(dropped.has(key), false, 'Recovery must use the checked provider RPC');
          dropped.set(key, input);
          throw new Error('sentinel-private failure before provider dispatch');
        }
        if (method === 'replayLocalMutation') {
          replays.push(input);
          const key = input.type === 'move' ? 'movePath' : input.type === 'add_link' ? 'addSectionLink' : input.type === 'project_fields' ? 'writeOwnedProjectFields' : input.path + ':' + input.heading;
          assert.deepEqual(input, { ...dropped.get(key), type: input.type });
        }
        return harness.behavior.callRpc(method, input, gtd);
      } },
    } });
    try {
      await gtdPlugin(cohortHost.bb, { cohortManifest: JSON.stringify({
        vaultId: id, root: '', generation, projectsFolder: 'Projects', areasFolder: 'Areas', fingerprint,
        project: { ...bind(projectPath), id: projectId, renameTo: destination },
        area: { ...bind('Areas/Studio.md'), id: areaId },
        context: { ...bind('Contexts/Errands.md'), name: 'Errands' },
        areaActions: true, people: [{ ...bind('People/Cat.md'), id: personId }], correspondence: true, ownedInventory: true,
        marker: bind('GTD disposable cohort.md'),
      }), researchBio: async () => ({
        outcome: 'draft', text: 'A generated bio.', sources: [{ title: 'Example', url: 'https://example.com/artist' }],
      }) });
      const cli = (...args: string[]) => cohortHost.harness.behavior.runCli(args);
      let sync = await cli('cohort', 'sync');
      for (let attempt = 0; sync.exitCode && attempt < 20; attempt++) {
        await delay(100);
        sync = await cli('cohort', 'sync');
      }
      assert.equal(sync.exitCode, 0, sync.stdout);
      calls.length = 0;
      const reference = { source: id, id: projectId };
      assert.deepEqual(await cohortHost.harness.behavior.callRpc('readNextAction', reference), { text: 'Buy paint [[Contexts/Errands]]' });
      assert.ok(!calls.includes('vaultInventory'));
      const added = await cli('actions', 'add', '--kind', 'project', '--source', id, '--id', projectId, '--text', 'Wash brushes', '--json');
      const physical = join(root, projectPath);
      assert.equal(JSON.parse(added.stdout!).outcome, 'uncertain');
      assert.equal(await readFile(physical, 'utf8'), fixtures[projectPath]);
      assert.equal((await cli('cohort', 'sync')).exitCode, 0);
      const wrote = await readFile(physical, 'utf8');
      assert.match(wrote, /- \[ \] Wash brushes/);
      assert.match(wrote, /Keep this paragraph/);
      await writeFile(physical, wrote.replace('- [ ] Wash brushes', '- [x] Wash brushes'));
      assert.equal((await cli('cohort', 'sync')).exitCode, 0);
      assert.deepEqual(await cohortHost.harness.behavior.callRpc('readNextAction', reference), { text: 'Buy paint [[Contexts/Errands]]' });
      const getRole = await cohortHost.harness.behavior.callRpc('readRelationships', { ...reference, kind: 'project' }) as { version: string };
      const roleUpdate = { ...reference, kind: 'project', version: getRole.version, operationId: randomUUID(),
        changes: [{ operation: 'set', person: 'People/Cat.md', role: 'Painter' }] };
      const changeRole = await cohortHost.harness.behavior.callAgentTool('gtd_update_relationships', roleUpdate);
      assert.match(JSON.stringify(changeRole), /uncertain/);
      const inbox = { experimental_caller: { kind: 'plugin' as const, pluginId: 'inbox-zero' } };
      assert.equal((await cli('cohort', 'sync')).exitCode, 0);
      const gtdOperationId = await import('../../gtd/core/operation-id.ts');
      const url = 'https://app.fastmail.com/mail/synthetic';
      const link = { ...reference, title: 'Generated mail', url, operationId: gtdOperationId.noteOperationId() };
      assert.equal((await cohortHost.harness.behavior.callRpc('addCorrespondence', link, inbox) as { state: string }).state, 'uncertain');
      const inspect = () => cohortHost.harness.behavior.callRpc('inspectReviewCorrespondence',
        { ...reference, url, operationId: link.operationId }, inbox);
      assert.equal(await inspect(), 'receipt_missing');
      assert.equal((await cohortHost.harness.behavior.callRpc('addCorrespondence', link, inbox) as { state: string }).state, 'uncertain');
      assert.equal((await cli('cohort', 'sync')).exitCode, 0);
      assert.equal(await inspect(), 'linked');
      assert.equal((await cohortHost.harness.behavior.callRpc('addCorrespondence', link, inbox) as { state: string }).state, 'added');
      assert.ok(calls.includes('previewCorrespondencePatch'));
      const beforeMove = await readFile(physical, 'utf8');
      assert.match(beforeMove, /Painter/);
      assert.match(beforeMove, /Generated mail/);
      assert.equal((await cli('cohort', 'rename')).exitCode, 2);
      assert.equal(await readFile(physical, 'utf8'), beforeMove);
      const moved = await cli('cohort', 'rename');
      assert.equal(moved.exitCode, 0, moved.stdout);
      assert.equal(replays.length, 4);
      assert.match(await readFile(join(root, destination), 'utf8'), /\[x\] Wash brushes/);
      const inbound = await readFile(join(life, 'Referring note.md'), 'utf8');
      assert.match(inbound, /Paint the studio/);
      const behavior = cohortHost.harness.behavior;
      holdCatalogFields = true;
      const assignment = await behavior.callRpc('changeProject', { source: id, id: destination,
        change: { kind: 'area', areaPaths: [] } }) as { state: string };
      assert.equal(assignment.state, 'unconfirmed');
      assert.match(await readFile(join(root, destination), 'utf8'), new RegExp(areaId));
      holdCatalogFields = false;
      assert.equal((await cli('cohort', 'sync')).exitCode, 0);
      assert.doesNotMatch(await readFile(join(root, destination), 'utf8'), /^area:/m);

      const personRef = { source: id, id: 'People/Cat.md' };
      const draft = await behavior.callRpc('draftPersonBio', personRef) as { draftId: string };
      const bio = await behavior.callRpc('savePersonBio', { ...personRef, draftId: draft.draftId,
        operationId: gtdOperationId.noteOperationId(), text: 'The generated studio painter.' }) as { outcome: string };
      assert.equal(bio.outcome, 'saved_locally_pending_sync');
      assert.match(await readFile(join(root, personRef.id), 'utf8'), /The generated studio painter/);
      assert.equal((await behavior.callRpc('readPerson', personRef) as { bio: string }).bio, 'The generated studio painter.');

      const defer = await behavior.callAgentTool('gtd_defer_project', { id: destination, deferUntil: '2099-04-05' });
      assert.match(JSON.stringify(defer), /"deferred"|deferred/);
      const deferredPath = 'Projects/Deferred/Paint the studio.md';
      assert.match(await readFile(join(root, deferredPath), 'utf8'), /^defer-until: .*2099-04-05/m);
      const backlink = (await readFile(join(root, 'Referring note.md'), 'utf8')).trim();
      assert.equal((await tool('resolve_link', { path: 'Referring note.md', link: backlink })).target, deferredPath);

      await Promise.all(['Malformed.md', 'Active/Support/Nested/Deep.md'].map(path => unlink(join(root, path))));
      const support = deferredPath.slice(0, -3);
      const done = 'Projects/Done/Paint the studio.md';
      const doneSupport = done.slice(0, -3);
      await mkdir(join(root, support, 'Nested'), { recursive: true });
      await mkdir(join(root, 'Projects/Done'), { recursive: true });
      await writeFile(join(root, support, 'Nested/Details.md'), `# Scope\n\n[[${deferredPath.slice(0, -3)}|Landing note]]\n`);
      const supportLink = `---\nrelated: "[[${support}/Nested/Details]]"\nadditional:\n  - "[[${support}/Nested/Details|scope]]"\n---\n\n🌲 Read [[${support}/Nested/Details#Scope|details]].\n\nKeep this paragraph.\n`;
      const supportRef = join(root, 'Support reference.md');
      await writeFile(supportRef, supportLink);
      const memo = join(root, 'Memo.md');
      await writeFile(memo, '# Independent note\n');
      const landingFile = join(root, deferredPath);
      await writeFile(landingFile, (await readFile(landingFile, 'utf8')).replace('Keep this paragraph.',
        `Keep this paragraph.\n\n![[${support}/Nested/Details#Scope|project details]]`));
      const lookup = { source: id, id: deferredPath };
      const steps = [{ path: deferredPath, destination: done, kind: 'note' },
        { path: support, destination: doneSupport, kind: 'folder' }];
      await assert.rejects(harness.behavior.callRpc('projectMoveEvidence', { vaultId: id, path: deferredPath, steps }, caller), /Only GTD/);
      const preview = () => harness.behavior.callRpc('projectMoveEvidence', { vaultId: id, path: deferredPath, steps }, gtd) as Promise<{ noteHash: string }>;
      const collision = join(root, doneSupport.toUpperCase().replace('PROJECTS/DONE', 'Projects/Done'));
      await mkdir(collision);
      await assert.rejects(preview());
      await rm(collision, { recursive: true });
      const hidden = join(root, '.Hidden.md');
      await writeFile(hidden, `[[${support}/Nested/Details]]\n`);
      await assert.rejects(preview());
      await unlink(hidden);
      const dangling = join(root, 'Dangling.md');
      await writeFile(dangling, `[[${doneSupport}/Nested/Details]]\n`);
      await assert.rejects(preview());
      await unlink(dangling);
      const proof = await preview();
      assert.equal((await cli('cohort', 'sync')).exitCode, 0);
      const agent = async (name: string, input: object) => {
        const reply = await behavior.callAgentTool(name, input);
        assert.ok(typeof reply !== 'string');
        return JSON.parse((reply.content[0] as { text: string }).text);
      };
      const plan = await agent('gtd_prepare_project_change', { ...lookup, status: 'done', expectedHash: proof.noteHash });
      assert.equal(plan.state, 'prepared');
      const apply = () => agent('gtd_apply_project_change', { planId: plan.planId });
      const originalSupport = join(owner, 'original-support');
      await rename(join(root, support), originalSupport);
      await mkdir(join(root, support, 'Nested'), { recursive: true });
      await writeFile(join(root, support, 'Nested/Details.md'), await readFile(join(originalSupport, 'Nested/Details.md')));
      assert.equal((await apply()).state, 'blocked');
      assert.equal(checkedMoves.length, 0);
      await rm(join(root, support), { recursive: true });
      await rename(originalSupport, join(root, support));
      losePairedNoteReply = true;
      assert.equal((await apply()).state, 'pending');
      assert.equal(await lstat(join(root, done)).then(file => file.isFile()), true);
      assert.equal(await lstat(join(root, support)).then(file => file.isDirectory()), true);
      assert.equal(checkedMoves.length, 1);
      const resume = () => agent('gtd_check_project_change', { planId: plan.planId, finishLinks: true });
      await writeFile(memo, '# An unrelated edit after the landing note moved\n');
      const addedReferrer = join(root, 'New reference.md');
      await writeFile(addedReferrer, `[[${support}/Nested/Details]]\n`);
      assert.equal((await resume()).state, 'pending');
      assert.equal(checkedMoves.length, 1);
      await unlink(addedReferrer);
      await writeFile(hidden, `[[${support}/Nested/Details]]\n`);
      assert.equal((await resume()).state, 'pending');
      await unlink(hidden);
      const missingLanding = join(owner, 'moved-landing.md');
      await rename(join(root, done), missingLanding);
      assert.equal((await resume()).state, 'pending');
      await rename(missingLanding, join(root, done));
      await writeFile(supportRef, supportLink.replace(support, 'Unrelated'));
      const held = await resume();
      assert.equal(held.state, 'pending');
      assert.equal(held.moveProgress.reason, 'affected_evidence_changed');
      assert.equal(held.moveProgress.note.operationId, checkedMoves[0].operationId);
      assert.equal(held.moveProgress.note.state, 'confirmed');
      assert.equal(held.moveProgress.folder.state, 'not_started');
      assert.equal(checkedMoves.length, 1);
      await writeFile(supportRef, supportLink);
      const checked = await resume();
      assert.equal(checked.state, 'applied', JSON.stringify({
        checkedMoves, calls: calls.slice(-20), logs: cohortHost.harness.inspection.logEntries.slice(-8),
        provider: harness.inspection.logEntries.slice(-8),
      }));
      assert.deepEqual(checkedMoves.map(move => move.kind), ['note', 'folder']);
      assert.equal(await readFile(memo, 'utf8'), '# An unrelated edit after the landing note moved\n');
      assert.notEqual(checkedMoves[0].operationId, checkedMoves[1].operationId);
      assert.equal((await apply()).state, 'applied');
      assert.equal(checkedMoves.length, 2);
      await assert.rejects(lstat(join(root, support)), /ENOENT/);
      const details = `${doneSupport}/Nested/Details.md`;
      const referrer = await readFile(supportRef, 'utf8');
      assert.match(referrer, /#Scope\|details\]\]/);
      assert.match(referrer, /Keep this paragraph\./);
      assert.equal((await tool('resolve_link', { path: 'Support reference.md', link: referrer.match(/\[\[.*?\]\]/)![0] })).target, details);
      const landing = (await readFile(join(root, details), 'utf8')).match(/\[\[.*?\]\]/)![0];
      assert.equal((await tool('resolve_link', { path: details, link: landing })).target, done);
      const embedded = (await readFile(join(root, done), 'utf8')).match(/!\[\[([^\]]+\|project details)\]\]/)?.[1];
      assert.ok(embedded);
      assert.equal((await tool('resolve_link', { path: done, link: `[[${embedded}]]` })).target, details);

      dropped.delete('writeOwnedProjectFields');
      holdCatalogFields = true;
      const pairedDeferral = await agent('gtd_defer_project', { id: done, deferUntil: '2099-07-10' });
      assert.equal(pairedDeferral.state, 'pending');
      assert.match((dropped.get('writeOwnedProjectFields') as { expectedNoteIdentity: string }).expectedNoteIdentity, /^[0-9a-f]{64}$/u);
      holdCatalogFields = false;
      const deferredPair = await agent('gtd_check_project_change', { planId: pairedDeferral.planId, finishLinks: true });
      assert.equal(deferredPair.state, 'applied', JSON.stringify({
        pairedDeferral, checkedMoves, moveProofs: moveProofs.slice(-3), calls: calls.slice(-30), logs: cohortHost.harness.inspection.logEntries.slice(-8),
        provider: harness.inspection.logEntries.slice(-8),
      }));
      assert.deepEqual(checkedMoves.map(move => move.kind), ['note', 'folder', 'note', 'folder']);
      assert.match(await readFile(join(root, deferredPath), 'utf8'), /^defer-until: .*2099-07-10/m);
      assert.match(await readFile(join(root, support, 'Nested/Details.md'), 'utf8'), /Landing note/);

      const creation = await behavior.callRpc('createProject', { source: id, id: 'Areas/Studio.md',
        name: 'Build shelves', operationId: gtdOperationId.noteOperationId() });
      assert.deepEqual(creation, { state: 'created', id: 'Projects/Build shelves.md' });
      assert.match(await readFile(join(root, 'Projects/Build shelves.md'), 'utf8'), /^id: project-[a-f0-9-]{36}$/m);
      await writeFile(physical, fixtures[projectPath].replace(projectId, 'project-' + randomUUID()).replace('Buy paint', 'Replacement task'));
      assert.deepEqual(await cohortHost.harness.behavior.callRpc('readNextAction', { source: id, id: projectPath }),
        { text: 'Buy paint [[Contexts/Errands]]' });
      assert.match(await readFile(physical, 'utf8'), /Replacement task/);
    } finally {
      await cohortHost.harness.lifecycle.dispose();
    }

    const productionPath = 'Projects/Active/Recover.md';
    const productionFile = join(root, productionPath);
    const originalTodo = `---\nid: project-${randomUUID()}\n---\n\n## TODO\n\n- [ ] Original action\n\n## Notes\n\nOriginal note.\n`;
    await mkdir(join(root, 'Projects/Active'), { recursive: true });
    await writeFile(productionFile, originalTodo);
    const writes: Array<{ operationId: string; expectedHash: string; text: string }> = [];
    const productionHost = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: id }, sdk: {
      plugins: { async callRpc({ method, input }: any) {
        if (method === 'writeNoteSection') {
          writes.push(input);
          if (writes.length === 1) throw new Error('sentinel lost before provider dispatch');
        }
        const result = await harness.behavior.callRpc(method, input, gtd);
        if (method === 'replayLocalMutation') {
          assert.deepEqual(input, { ...writes[0], type: 'section' });
          assert.deepEqual(result, { operationId: writes[0].operationId, outcome: 'not_saved', reason: 'changed' });
        }
        return result;
      } },
    } });
    try {
      await gtdPlugin(productionHost.bb);
      const run = async (...args: string[]) => JSON.parse((await productionHost.harness.behavior.runCli(args)).stdout!);
      const preview = () => run('ownership', 'preview', '--project', productionPath);
      let reviewed = await preview();
      for (let attempt = 0; reviewed.state !== 'reviewed' && attempt < 20; attempt++) {
        await delay(100);
        reviewed = await preview();
      }
      assert.equal(reviewed.state, 'reviewed', JSON.stringify(reviewed));
      assert.equal((await run('ownership', 'activate', '--project', productionPath, '--revision', reviewed.reviewRevision)).state, 'owned');
      assert.equal((await run('actions', 'add', '--kind', 'project', '--source', id, '--id', productionPath,
        '--text', 'Recover on current bytes', '--json')).outcome, 'uncertain');
      const originalSave = writes[0].operationId;
      const readReceipt = (operationId: string) => harness.behavior.callRpc('noteSaveReceipt', { vaultId: id, path: productionPath, operationId }, gtd);
      assert.equal(await readReceipt(originalSave), null);
      const independent = originalTodo.replace('Original note.', 'Independent note edit.');
      await writeFile(productionFile, independent);
      assert.equal((await run('ownership', 'sync')).state, 'owned');
      assert.equal((await run('ownership', 'status')).pending, null);
      assert.equal(writes.length, 2);
      assert.notEqual(writes[1].operationId, originalSave);
      assert.equal(writes[1].expectedHash, digest(independent));
      assert.equal(await readReceipt(originalSave), null);
      assert.deepEqual(await readReceipt(writes[1].operationId), { outcome: 'saved_locally_pending_sync',
        previousHash: digest(independent), hash: digest(await readFile(productionFile, 'utf8')) });
      assert.match(await readFile(productionFile, 'utf8'), /Recover on current bytes[\s\S]+Independent note edit\./);
      assert.doesNotMatch(JSON.stringify(productionHost.harness.inspection.logEntries), /sentinel|Independent note edit/);
    } finally {
      await productionHost.harness.lifecycle.dispose();
    }
  }
  assert.doesNotMatch(JSON.stringify(harness.inspection.logEntries), /sentinel/);
});

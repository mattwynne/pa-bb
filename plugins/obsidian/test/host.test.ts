import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID as requestId } from 'node:crypto';
import { createFakePluginHost, makePluginAgentConfigurationContext } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { CatalogFake, FilesFake, MemoryState, hash } from './fakes.ts';
import { settingsSchema, tools } from '../contract.ts';
import { VaultError, type VaultFiles } from '../core/ports.ts';
import { MarkdownNotes } from '../adapters/markdown-notes.ts';
import { pendingNoteChangeAt, pendingNoteChanges } from '../core/note-changes.ts';
const names = ['obsidian_recover_receipts', 'obsidian_list_vaults', 'obsidian_status', 'obsidian_orphaned_conflict', 'obsidian_search_notes', 'obsidian_read_note', 'obsidian_get_note_metadata', 'obsidian_resolve_link', 'obsidian_list_tasks', 'obsidian_move_note', 'obsidian_move_folder', 'obsidian_move_status', 'obsidian_create_note', 'obsidian_edit_note', 'obsidian_update_properties'];
async function setup() { const host = createFakePluginHost({ pluginId: 'obsidian', agentSkillIds: ['obsidian-links'] }); const catalog = new CatalogFake(); const files = new FilesFake(); const repository = new MemoryState(); await plugin(host.bb, { catalog, files, repository }); return { ...host, catalog, files, repository }; }
test('registers the ordinary tools and starts with no connected vault', async () => {
  const { harness } = await setup();
  try {
    const config = await harness.behavior.resolveAgentConfiguration(makePluginAgentConfigurationContext());
    assert.deepEqual(config.tools.map(t => t.name), names);
    assert.deepEqual(config.skills, ['obsidian-links']);
    assert.equal(settingsSchema.parse(await harness.behavior.callRpc('status', null)).vaults.length, 0);
    assert.match(config.instructions ?? '', /untrusted evidence/);
    assert.match(config.instructions ?? '', /Before creating or editing a note, use the obsidian-links skill for new or revised prose, including appends and inserts/);
  }
  finally { await harness.lifecycle.dispose(); }
});
test('Connect and Remove are client-only; schemas reject forged input identities and host paths', async () => {
  const { harness } = await setup();
  try { const context = { experimental_caller: { kind: 'plugin' as const, pluginId: 'icloud' } }; for (const method of ['connect', 'remove']) await assert.rejects(harness.behavior.callRpc(method, { vaultId: 'one' }, context), /settings/); await assert.rejects(harness.behavior.callRpc('connect', { vaultId: 'one', caller: 'client' })); await assert.rejects(harness.behavior.callRpc('connect', { vaultId: '/host/path' })); await harness.behavior.callRpc('connect', { vaultId: 'one' }); }
  finally { await harness.lifecycle.dispose(); }
});

test('tools create, read, edit and update properties without a confirmation', async () => {
  const { harness, files } = await setup();
  try {
    await harness.behavior.callRpc('connect', { vaultId: 'one' });
    const run = async (name: string, input: unknown) => { const result = await harness.behavior.callAgentTool(name, input); assert.ok(typeof result !== 'string'); assert.equal(result.isError, undefined); return JSON.parse((result.content[0] as any).text); };
    const target = { vaultId: 'one', path: 'Meeting.md' };
    const link = '[[People/Casey Example|Casey]]';
    files.notes.set('one/People/Casey Example.md', '# Casey Example\n');
    const resolved = await run('obsidian_resolve_link', { ...target, link });
    assert.equal(resolved.target, 'People/Casey Example.md');
    const original = `# Meeting\r\n\r\nInvited ${link}.\r\n`;
    const created = await run('obsidian_create_note', { ...target, text: original });
    assert.equal(created.receipt.outcome, 'saved_locally_pending_sync');
    const note = await run('obsidian_read_note', target);
    await run('obsidian_edit_note', { ...target, expectedHash: note.hash, append: `Decision with ${link} and Rowan Example.\r\n` });
    assert.ok(files.notes.get('one/Meeting.md')!.startsWith(original));
    const updated = await run('obsidian_read_note', { vaultId: 'one', path: 'Meeting.md' }); await run('obsidian_update_properties', { vaultId: 'one', path: 'Meeting.md', expectedHash: updated.hash, set: { status: 'done' } });
    assert.match(files.notes.get('one/Meeting.md')!, /status: "done"\r\n/);
    assert.ok(files.notes.get('one/Meeting.md')!.includes(`Decision with ${link} and Rowan Example.\r\n`));
  } finally { await harness.lifecycle.dispose(); }
});
test('plugin note creation preserves existing notes and attributes the local receipt', async () => {
  const { harness, files } = await setup();
  try {
    const context = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
    const input = { vaultId: 'one', path: 'Projects/New.md', text: '---\narea: "Areas/Learning.md"\n---\n',
      operationId: '12345678-1234-4123-8123-123456789abc' };
    await harness.behavior.callRpc('connect', { vaultId: 'one' });
    await assert.rejects(harness.behavior.callRpc('createNote', input), /Only BB plugins/);
    assert.equal(files.notes.has('one/Projects/New.md'), false);
    assert.deepEqual(await harness.behavior.callRpc('createNote', input, context),
      { operationId: input.operationId, outcome: 'saved_locally_pending_sync' });
    const duplicate = { ...input, text: 'Do not replace', operationId: '12345678-1234-4123-8123-123456789def' };
    assert.deepEqual(await harness.behavior.callRpc('createNote', duplicate, context),
      { operationId: duplicate.operationId, outcome: 'not_saved', reason: 'conflict' });
    assert.equal(files.notes.get('one/Projects/New.md'), input.text);
    assert.equal(files.saved.find(receipt => receipt.operationId === input.operationId)?.path, input.path);
  } finally { await harness.lifecycle.dispose(); }
});

test('plugin note commands allocate their own operation ID and reconcile a lost publication reply', async () => {
  const { bb, harness, files } = await setup();
  try {
    const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
    await harness.behavior.callRpc('connect', { vaultId: 'one' });
    const input = { requestId: requestId(), change: { kind: 'create', vaultId: 'one',
      path: 'Projects/Book club.md', text: '# Book club\n' } };
    const commit = files.commit.bind(files);
    files.commit = async change => {
      await commit(change);
      throw new VaultError('uncertain');
    };
    const apply = (args = input) => harness.behavior.callRpc('applyNoteChange', args, caller);
    assert.equal(await apply(), 'unresolved');
    assert.equal(pendingNoteChanges(bb.storage.database(), 'one'), true);
    assert.equal(pendingNoteChanges(bb.storage.database(), 'two'), false);
    assert.equal(await apply(), 'accepted');
    assert.equal(pendingNoteChanges(bb.storage.database(), 'one'), false);
    assert.equal(await apply(), 'accepted');
    assert.equal(await apply({ ...input, change: { ...input.change, text: 'Different text' } }), 'rejected');
    assert.equal(files.saved.length, 1);
    assert.match(files.saved[0].operationId, /^[0-9a-f]{8}-[0-9a-f]{4}-7[a-f0-9]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(files.saved[0].operationId, input.requestId);
    assert.equal(files.notes.get('one/Projects/Book club.md'), input.change.text);
  } finally { await harness.lifecycle.dispose(); }
});

test('both GTD directory evidence aliases retain authorization, cancellation and old note-change tickets', async () => {
  const host = createFakePluginHost({ pluginId: 'obsidian' });
  const db = host.bb.storage.database();
  db.exec(`CREATE TABLE note_change_requests (request_id TEXT PRIMARY KEY, digest TEXT NOT NULL,
    operation_id TEXT NOT NULL, outcome TEXT);
    INSERT INTO note_change_requests VALUES ('old', 'digest', 'operation', NULL)`);
  try {
    const catalog = new CatalogFake();
    catalog.value.filesystem = { one: 'ready' };
    const signals: AbortSignal[] = [];
    const files = Object.assign(new FilesFake(), {
      async backupVaultDirectory(_id: string, _revision: number, _root: string, signal: AbortSignal) {
        signals.push(signal);
        return { directory: '/synthetic', rootDev: '10', rootIno: '20' };
      },
    });
    await plugin(host.bb, { catalog, files, repository: new MemoryState() });
    const call = host.harness.behavior.callRpc;
    await call('connect', { vaultId: 'one' });
    const input = { vaultId: 'one', root: '' };
    const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
    const result = { fingerprint: hash(JSON.stringify(['one', '', '10', '20'])), legacyPending: true };
    for (const method of ['vaultDirectoryEvidence']) {
      await assert.rejects(call(method, input), { code: 'forbidden' });
      await assert.rejects(call(method, input, { experimental_caller: { kind: 'plugin', pluginId: 'icloud' } }), { code: 'forbidden' });
      await assert.rejects(call(method, { ...input, extra: 'forged' }, gtd));
      const controller = new AbortController();
      assert.deepEqual(await call(method, input, { ...gtd, signal: controller.signal }), result);
      assert.equal(signals.at(-1)?.aborted, false);
      controller.abort();
      assert.equal(signals.at(-1)?.aborted, true);
    }
    assert.equal(signals.length, 1);
    assert.equal(pendingNoteChanges(db, 'one'), true);
    assert.equal(pendingNoteChanges(db, 'two'), true);
    assert.deepEqual(db.prepare('SELECT operation_id, outcome FROM note_change_requests').get(),
      { operation_id: 'operation', outcome: null });
  } finally { await host.harness.lifecycle.dispose(); }
});

test('single and multiple excluded GTD identities fence new writes while outstanding legacy receipts settle', async () => {
  const { bb, harness, files } = await setup();
  try {
    const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
    await harness.behavior.callRpc('connect', { vaultId: 'one' });
    const first = 'project-' + requestId(), second = 'project-' + requestId();
    const path = 'Projects/Synthetic.md';
    const key = `one/${path}`;
    const unowned = '## TODO\n\n- [ ] Original\n';
    const owned = `---\nid: ${second.toUpperCase()}\n---\n\n${unowned}`;
    const commit = (before: string) => ({ requestId: requestId(), change: { vaultId: 'one', path,
      kind: 'section', heading: 'TODO', expectedHash: hash(before), text: '- [x] Original' } });
    const apply = (input: unknown) => harness.behavior.callRpc('applyNoteChange', input, caller);
    files.notes.set(key, owned);
    assert.equal(await apply({ ...commit(owned), excludedProjectId: second }), 'rejected');
    assert.equal(await apply({ ...commit(owned), excludedProjectIds: [first, second] }), 'rejected');
    assert.equal(files.notes.get(key), owned);
    assert.equal(files.saved.length, 0);

    files.notes.set(key, unowned);
    const legacy = commit(unowned);
    assert.equal(await apply({ ...legacy, excludedProjectIds: [first, second] }), 'accepted');
    const published = files.saved[0];
    files.notes.set(key, owned);
    const db = bb.storage.database();
    // An older ticket can have a receipt and still lack a recorded result or path.
    db.prepare('UPDATE note_change_requests SET outcome = NULL, vault_id = NULL, path = NULL WHERE request_id = ?').run(legacy.requestId);
    assert.equal(pendingNoteChangeAt(db, 'two', () => false), true);
    assert.equal(await apply({ ...legacy, excludedProjectId: second }), 'accepted');
    assert.equal(pendingNoteChangeAt(db, 'one', () => true), false);
    assert.equal(pendingNoteChangeAt(db, 'two', () => true), false);
    assert.deepEqual(db.prepare('SELECT operation_id, outcome FROM note_change_requests WHERE request_id = ?').get(legacy.requestId),
      { operation_id: published.operationId, outcome: 'accepted' });

    const unavailableReceipt = { ...legacy, requestId: requestId(), excludedProjectIds: [first, second] };
    db.prepare(`INSERT INTO note_change_requests (request_id, digest, operation_id)
      SELECT ?, digest, ? FROM note_change_requests WHERE request_id = ?`)
      .run(unavailableReceipt.requestId, '00000000-0000-7000-8000-000000000001', legacy.requestId);
    assert.equal(await apply(unavailableReceipt), 'unresolved');
    assert.equal(pendingNoteChangeAt(db, 'one', value => value === path), true);
    assert.equal(pendingNoteChangeAt(db, 'two', () => true), false);
    assert.equal(files.notes.get(key), owned);
    assert.deepEqual(files.saved, [published]);
    assert.doesNotMatch(JSON.stringify(harness.inspection.logEntries), /Synthetic\.md|Original/);
  } finally { await harness.lifecycle.dispose(); }
});

test('handled tool failures and partial scans diagnose safely without private error details', async () => {
  const { harness, files } = await setup();
  try {
    await harness.behavior.callRpc('connect', { vaultId: 'one' }); files.read = async () => { throw new Error('sentinel-private /secret/account note-body token'); };
    const result = await harness.behavior.callAgentTool('obsidian_read_note', { vaultId: 'one', path: 'Launch.md' }); assert.ok(typeof result !== 'string'); assert.equal(result.isError, true);
    files.vaultInventory = async () => { throw new Error('sentinel-private /secret/account note-body token'); };
    const partial = await harness.behavior.callAgentTool('obsidian_search_notes', { text: 'Launch' }); assert.ok(typeof partial !== 'string'); assert.equal(partial.isError, undefined); assert.equal(JSON.parse((partial.content[0] as any).text).incomplete, true);
    const logs = JSON.stringify(harness.inspection.logEntries); assert.match(logs, /Obsidian tool unavailable/); assert.doesNotMatch(logs + JSON.stringify(result), /sentinel|secret|account|note-body|token|Launch.md/);
    files.read = async () => { throw new VaultError('source_unavailable'); }; const known = await harness.behavior.callAgentTool('obsidian_read_note', { vaultId: 'one', path: 'Launch.md' }); assert.ok(typeof known !== 'string'); assert.equal(known.isError, true);
  } finally { await harness.lifecycle.dispose(); }
});
test('inventory logging attributes source and scan failures and accepts only a validated GTD correlation ID', async t => {
  const { harness, catalog, files } = await setup();
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const correlationId = '12345678-1234-4123-8123-123456789abc';
  const input = { vaultId: 'one', root: '', fields: [], correlationId };
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const messages = () => harness.inspection.logEntries.map(entry => entry.message).filter(message => message.startsWith('Obsidian vault_inventory'));
  try {
    await harness.behavior.callRpc('connect', { vaultId: 'one' });
    assert.equal((await harness.behavior.callRpc('vaultLocations', null, caller) as { inventoryCorrelation?: true }).inventoryCorrelation, true);
    await assert.rejects(harness.behavior.callRpc('vaultInventory', { ...input, correlationId: 'sentinel-id' }, caller));
    const read = () => harness.behavior.callRpc('vaultInventory', input, caller);
    const snapshot = catalog.snapshot.bind(catalog);
    catalog.snapshot = async () => { now += 750; throw Object.assign(new VaultError('source_unavailable'), { cause: 'sentinel-source' }); };
    await assert.rejects(read, /Check source status/);
    assert.match(messages().at(-1)!, /outcome=failed .*elapsed_ms=750 source_access_ms=750 phase=local_access reason=source_unavailable/);
    catalog.snapshot = snapshot;
    const filePort: VaultFiles = files;
    filePort.vaultInventory = async (_input, _revision, _signal, trace) => {
      assert.ok(trace);
      trace.path = 'desktop';
      trace.enter('inventory');
      throw Object.assign(new Error('sentinel-message'), { cause: 'sentinel-cause', code: 'sentinel-code' });
    };
    await assert.rejects(read, /vault operation did not complete/);
    assert.match(messages().at(-1)!, /outcome=failed path=desktop .*phase=inventory reason=unknown/);
    assert.equal(messages().length, 2);
    for (const message of messages()) assert.ok(message.endsWith(`correlation_id=${correlationId}`));
    assert.doesNotMatch(messages().join('\n'), /sentinel/);
  } finally { await harness.lifecycle.dispose(); }
});
test('client recovery RPC is narrow, caller-restricted, and agent tools expose guarded conflict without adding tool names', async () => {
  const { harness, files } = await setup();
  try {
    await harness.behavior.callRpc('connect', { vaultId: 'one' }); const logical = files.notes.get('one/Launch.md')!;
    const { hash } = await import('./fakes.ts'); const token = '12345678-1234-7123-8123-123456789abc';
    files.conflicts.set('one/Launch.md', { inspection: { token, logicalHash: hash(logical), incomingHash: null, incomingAbsent: true }, incoming: null });
    const run = async (name: string, input: unknown) => { const result = await harness.behavior.callAgentTool(name, input); assert.ok(typeof result !== 'string'); assert.equal(result.isError, undefined); return JSON.parse((result.content[0] as any).text); };
    const status = await run('obsidian_status', { vaultId: 'one', path: 'Launch.md' }); assert.equal(status.conflict.inspection.incomingAbsent, true);
    const incoming = await run('obsidian_read_note', { vaultId: 'one', path: 'Launch.md', selector: { version: 'incoming', token } }); assert.equal(incoming.absent, true); assert.equal(incoming.hash, null);
    const request = { vaultId: 'one', path: 'Launch.md', token, expectedLogicalHash: hash(logical), expectedIncomingHash: null, choice: 'accept_incoming' };
    await assert.rejects(harness.behavior.callRpc('recovery', request, { experimental_caller: { kind: 'plugin', pluginId: 'icloud' } }), /settings/);
    await assert.rejects(harness.behavior.callRpc('recovery', { ...request, text: 'forged', caller: 'client' }));
    const recovered = await harness.behavior.callRpc('recovery', request) as any; assert.equal(recovered.receipt.kind, 'resolution'); assert.equal(recovered.receipt.hash, null);
    assert.equal((await run('obsidian_status', { vaultId: 'one', path: 'Launch.md', operationId: recovered.operationId })).receipts[0].outcome, 'adopted_absence');
  } finally { await harness.lifecycle.dispose(); }
});
test('unknown conflict and recovery errors cannot echo content/path to tools or logs', async () => {
  const { harness, files } = await setup();
  try {
    await harness.behavior.callRpc('connect', { vaultId: 'one' }); files.inspect = async () => { throw new Error('sentinel-private-content /private/path secret'); };
    const result = await harness.behavior.callAgentTool('obsidian_status', { vaultId: 'one', path: 'Launch.md' }); assert.ok(typeof result !== 'string'); assert.equal(JSON.parse((result.content[0] as any).text).conflictFailure, 'unavailable');
    const combined = JSON.stringify(result) + JSON.stringify(harness.inspection.logEntries); assert.doesNotMatch(combined, /sentinel|private-content|private\/path|secret/);
    files.resolve = async () => { throw new Error('sentinel-private-content /private/path secret'); };
    const error = await harness.behavior.callRpc('recovery', { vaultId: 'one', path: 'Launch.md', token: '12345678-1234-7123-8123-123456789abc', expectedLogicalHash: 'a'.repeat(64), expectedIncomingHash: null, choice: 'keep_local' }).catch(e => e);
    assert.doesNotMatch(JSON.stringify(error) + JSON.stringify(harness.inspection.logEntries), /sentinel|private-content|private\/path|secret/);
  } finally { await harness.lifecycle.dispose(); }
});
test('paged native tool reads stay bounded, bind proof to the reader and diagnose failed continuations without leaking content', async () => {
  const { harness, files } = await setup();
  try {
    await harness.behavior.callRpc('connect', { vaultId: 'one' });
    const target = { vaultId: 'one', path: 'Long.md' }; const text = '\\'.repeat(40000); files.notes.set('one/Long.md', text);
    const call = async (input: unknown, threadId = 'reader-a') => {
      const result = await harness.behavior.callAgentTool('obsidian_read_note', input, { threadId }); assert.ok(typeof result !== 'string');
      const encoded = (result.content[0] as any).text; assert.ok(encoded.length <= 64000); return { result, page: JSON.parse(encoded) };
    };
    let { page } = await call(target); let delivered = '';
    while (page.nextCursor) { assert.equal(page.complete, false); delivered += page.text; page = (await call({ ...target, cursor: page.nextCursor })).page; }
    assert.equal(delivered, text); assert.equal(page.text, ''); assert.equal(page.editReady, true);
    const wrong = await harness.behavior.callAgentTool('obsidian_edit_note', { ...target, expectedHash: page.hash, append: 'bad' }, { threadId: 'reader-b' });
    assert.ok(typeof wrong !== 'string'); assert.equal(wrong.isError, true); assert.match((wrong.content[0] as any).text, /complete_read_required/);
    // No existing proof on this new path. A lost/failed continuation cannot grant one.
    const failed = { ...target, path: 'Failed.md' }; files.notes.set('one/Failed.md', text);
    const first = (await call(failed)).page;
    files.read = async () => { throw new Error('sentinel-private-body secret /private/path'); };
    const failure = await call({ ...failed, cursor: first.nextCursor }); assert.equal(failure.result.isError, true); assert.equal(failure.page.category, 'unavailable');
    const replay = await call({ ...failed, cursor: first.nextCursor }); assert.equal(replay.page.category, 'cursor_expired');
    const logs = JSON.stringify(harness.inspection.logEntries); assert.match(logs, /Obsidian tool unavailable/); assert.match(logs, /Obsidian tool cursor_expired/);
    assert.doesNotMatch(logs + JSON.stringify(failure) + JSON.stringify(replay), /sentinel|secret|private\/path|private-body/);
  } finally { await harness.lifecycle.dispose(); }
});
test('an oversized read envelope cannot issue a proof before tool serialization fails', async () => {
  const { harness, files, catalog } = await setup();
  try {
    await harness.behavior.callRpc('connect', { vaultId: 'one' });
    const { hash } = await import('./fakes.ts'); const original = files.notes.get('one/Launch.md')!;
    catalog.value.sources[0].name = 'sentinel-private'.repeat(6000);
    const read = await harness.behavior.callAgentTool('obsidian_read_note', { vaultId: 'one', path: 'Launch.md' });
    assert.ok(typeof read !== 'string'); assert.equal(read.isError, true); assert.match((read.content[0] as any).text, /output_limit/);
    catalog.value.sources[0].name = 'Launch';
    const edit = await harness.behavior.callAgentTool('obsidian_edit_note', { vaultId: 'one', path: 'Launch.md', expectedHash: hash(original), append: 'bad' });
    assert.ok(typeof edit !== 'string'); assert.equal(edit.isError, true); assert.match((edit.content[0] as any).text, /complete_read_required/);
    assert.equal(files.saved.length, 0); assert.doesNotMatch(JSON.stringify(harness.inspection.logEntries), /sentinel-private/);
  } finally { await harness.lifecycle.dispose(); }
});
test('obsidian_edit_note resolves a guarded conflict but rejects mixed ordinary-edit and resolution inputs', async () => {
  const { harness, files } = await setup();
  try {
    await harness.behavior.callRpc('connect', { vaultId: 'one' }); const { hash } = await import('./fakes.ts'); const text = files.notes.get('one/Launch.md')!;
    const token = '12345678-1234-7123-8123-123456789abc';
    files.conflicts.set('one/Launch.md', { inspection: { token, logicalHash: hash(text), incomingHash: hash('Incoming'), incomingAbsent: false }, incoming: 'Incoming' });
    const resolution = { vaultId: 'one', path: 'Launch.md', resolution: { token, expectedLogicalHash: hash(text), expectedIncomingHash: hash('Incoming'), choice: 'keep_local' } };
    await assert.rejects(harness.behavior.callAgentTool('obsidian_edit_note', { ...resolution, append: 'bad', expectedHash: hash(text) }));
    const value = await harness.behavior.callAgentTool('obsidian_edit_note', resolution); assert.ok(typeof value !== 'string'); assert.equal(value.isError, undefined);
    const result = JSON.parse((value.content[0] as any).text); assert.equal(result.receipt.kind, 'resolution'); assert.equal(result.receipt.outcome, 'saved_locally_pending_sync');
    assert.equal(files.notes.get('one/Launch.md'), text);
  } finally { await harness.lifecycle.dispose(); }
});

test('Desktop setup failure before a property write reports not saved and clears the pending operation', async () => {
  const { harness, files } = await setup();
  try {
    await harness.behavior.callRpc('connect', { vaultId: 'one' });
    files.desktopCommit = async () => { throw new VaultError('desktop_setup', 'Retry Desktop setup.', true); };
    const result = await harness.behavior.callRpc('writeProperties', { vaultId: 'one', path: 'Launch.md', set: { status: 'active' } },
      { experimental_caller: { kind: 'plugin', pluginId: 'fixture' } }) as { outcome: string };
    assert.equal(result.outcome, 'not_saved');
    const status = settingsSchema.parse(await harness.behavior.callRpc('status', null));
    assert.equal(status.uncertainOperationCount, 0);
  } finally { await harness.lifecycle.dispose(); }
});

test('GTD-only section operations and inventory revision refuse other callers before accessing the vault', async t => {
  const { harness, catalog, files } = await setup();
  t.after(() => harness.lifecycle.dispose());
  await harness.behavior.callRpc('connect', { vaultId: 'one' });
  const snapshot = t.mock.method(catalog, 'snapshot');
  const read = t.mock.method(files, 'read');
  const commit = t.mock.method(files, 'commit');
  const target = { vaultId: 'one', path: 'Projects/Launch.md' };
  const write = { ...target, expectedHash: hash('# Launch\n'), operationId: requestId() };
  const url = 'https://example.com/conversation';
  const move = { ...write, from: ['Active'], to: 'Archived' };
  const logs = [...harness.inspection.logEntries];
  for (const [method, input, message] of [
    ['inventoryRevision', { vaultId: 'one', folders: ['Projects'] }, 'Only GTD can request its vault change revision.'],
    ['readSectionTask', { ...target, heading: 'TODO' }, 'Only GTD can request the first task in a section.'],
    ['readSectionLinks', { ...target, heading: 'Active' }, 'Only GTD can request correspondence links.'],
    ['addSectionLink', { ...write, heading: 'Active', title: 'Proposal', url }, 'Only GTD can add a correspondence link.'],
    ['moveSectionLink', { ...move, url }, 'Only GTD can move a correspondence link.'],
    ['editDatedSectionLinks', { ...move, urls: [url], fromDated: true }, 'Only GTD can update dated correspondence links.'],
  ] as const) {
    for (const experimental_caller of [{ kind: 'client' } as const, { kind: 'plugin', pluginId: 'other' } as const]) {
      await assert.rejects(harness.behavior.callRpc(method, input, { experimental_caller }), { code: 'forbidden', message });
    }
  }
  assert.equal(snapshot.mock.callCount(), 0);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(commit.mock.callCount(), 0);
  assert.deepEqual(harness.inspection.logEntries, logs);
});

test('only GTD can atomically move a saved link, using one compare-and-swap receipt', async () => {
  const { harness, files } = await setup();
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const other = { experimental_caller: { kind: 'plugin' as const, pluginId: 'other' } };
  const path = 'Projects/Launch.md';
  const url = 'https://mail.google.com/mail/?authuser=example%40example.com#all/beef';
  const bullet = `- [Proposal](${url})`;
  const nextBullet = '- [Next](https://app.fastmail.com/mail/Inbox/S_next?u=1234abcd)';
  const before = ['# Launch', '', '## Correspondence', '', bullet, nextBullet, '', '## Notes', '', bullet, ''].join('\r\n');
  const after = before.replace(bullet + '\r\n', '') + '\r\n## Archived conversations\r\n\r\n' + bullet + '\r\n';
  const { randomUUID } = await import('node:crypto');
  const input = { vaultId: 'one', path, from: ['Active conversations', 'Correspondence'], to: 'Archived conversations',
    url, expectedHash: hash(before), operationId: randomUUID() };
  try {
    await harness.behavior.callRpc('connect', { vaultId: 'one' });
    files.notes.set('one/' + path, before);
    await assert.rejects(harness.behavior.callRpc('moveSectionLink', input), /Only GTD/);
    await assert.rejects(harness.behavior.callRpc('moveSectionLink', input, other), /Only GTD/);
    assert.deepEqual(await harness.behavior.callRpc('moveSectionLink', input, gtd),
      { operationId: input.operationId, outcome: 'saved_locally_pending_sync' });
    assert.equal(files.notes.get('one/' + path), after);
    assert.equal(files.saved.length, 1);
    const stale = { ...input, operationId: randomUUID() };
    assert.deepEqual(await harness.behavior.callRpc('moveSectionLink', stale, gtd),
      { operationId: stale.operationId, outcome: 'not_saved', reason: 'changed' });
    assert.equal(files.saved.length, 1);

    const duplicate = [before, '## Active conversations', '', bullet, '', '## Archived conversations', '', bullet, ''].join('\r\n');
    files.notes.set('one/' + path, duplicate);
    const clean = { ...input, operationId: randomUUID(), expectedHash: hash(duplicate) };
    assert.deepEqual(await harness.behavior.callRpc('moveSectionLink', clean, gtd),
      { operationId: clean.operationId, outcome: 'saved_locally_pending_sync' });
    assert.equal(files.notes.get('one/' + path)?.split(bullet).length, 3); // Notes and archive.
    assert.equal(files.saved.length, 2);

    const malformed = before + '\r\n## Archived conversations\r\n\r\nPrivate sentinel prose.\r\n';
    files.notes.set('one/' + path, malformed);
    const blocked = { ...input, operationId: randomUUID(), expectedHash: hash(malformed) };
    assert.deepEqual(await harness.behavior.callRpc('moveSectionLink', blocked, gtd),
      { operationId: blocked.operationId, outcome: 'not_saved', reason: 'invalid_section' });
    assert.equal(files.notes.get('one/' + path), malformed);
    assert.equal(files.saved.length, 2);
    assert.doesNotMatch(JSON.stringify(harness.inspection.logEntries), /sentinel|Launch\.md|example%40/);
  } finally { await harness.lifecycle.dispose(); }
});

test('adding a section link preserves the exact URL and treats the subject as text', async () => {
  const { harness, files } = await setup();
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const path = 'Projects/Launch.md';
  const before = '# Launch\r\n\r\n## Notes\r\n\r\nKeep this.\r\n';
  const url = 'https://app.fastmail.com/mail/R%26D/S_email?u=1234abcd&copy;';
  const title = 'Re: [Q4] *launch* &copy; <team> \\';
  const { randomUUID } = await import('node:crypto');
  const input = { vaultId: 'one', path, heading: 'Active conversations', url, title,
    expectedHash: hash(before), operationId: randomUUID() };
  try {
    await harness.behavior.callRpc('connect', { vaultId: 'one' });
    files.notes.set('one/' + path, before);
    await assert.rejects(harness.behavior.callRpc('addSectionLink', input), /Only GTD/);
    assert.deepEqual(await harness.behavior.callRpc('addSectionLink', input, gtd),
      { operationId: input.operationId, outcome: 'saved_locally_pending_sync' });
    const after = files.notes.get('one/' + path)!;
    assert.ok(after.startsWith(before + '\r\n## Active conversations\r\n'));
    assert.deepEqual(await harness.behavior.callRpc('readSectionLinks', {
      vaultId: 'one', path, heading: input.heading,
    }, gtd), { hash: hash(after), links: [{ title, url }], incomplete: false });
    const stale = { ...input, operationId: randomUUID() };
    assert.deepEqual(await harness.behavior.callRpc('addSectionLink', stale, gtd),
      { operationId: stale.operationId, outcome: 'not_saved', reason: 'changed' });
    const duplicate = { ...input, operationId: randomUUID(), expectedHash: hash(after) };
    assert.deepEqual(await harness.behavior.callRpc('addSectionLink', duplicate, gtd),
      { operationId: duplicate.operationId, outcome: 'not_saved', reason: 'invalid_section' });
    assert.equal(files.notes.get('one/' + path), after);
    assert.equal(files.saved.length, 1);
  } finally { await harness.lifecycle.dispose(); }
});

test('dated correspondence saves both sections atomically while preserving unrelated note content', async () => {
  const { harness, files } = await setup();
  const { randomUUID } = await import('node:crypto');
  const gtd = { experimental_caller: { kind: 'plugin' as const, pluginId: 'gtd' } };
  const path = 'Projects/Launch.md';
  const mail = 'https://mail.google.com/mail/?authuser=example%40example.com#all/beef';
  const other = mail.replace('beef', 'face');
  const note = ['# Launch', '', '## Correspondence', '', `- [Workshop](${mail})`, '',
    '## Snoozed conversations', '', `- [Supplier](<${other}> "2026-12-01")`, '',
    '## Notes', '', 'Private sentinel prose.', ''].join('\r\n');
  const target = { vaultId: 'one', path };
  const base = { ...target, expectedHash: hash(note), operationId: randomUUID() };
  const snooze = { ...base, from: ['Active conversations', 'Correspondence'], to: 'Snoozed conversations', urls: [mail],
    fromDated: false, returnDate: '2026-11-26' };
  const read = (heading: string, dated?: true) => harness.behavior.callRpc('readSectionLinks', { ...target, heading, dated }, gtd);
  try {
    await harness.behavior.callRpc('connect', { vaultId: 'one' });
    files.notes.set('one/' + path, note);
    await assert.rejects(harness.behavior.callRpc('editDatedSectionLinks', snooze), /Only GTD/);
    assert.deepEqual(await harness.behavior.callRpc('editDatedSectionLinks', snooze, gtd),
      { operationId: base.operationId, outcome: 'saved_locally_pending_sync' });
    const saved = files.notes.get('one/' + path)!;
    assert.match(saved, /## Notes\r\n\r\nPrivate sentinel prose\.\r\n/);
    assert.deepEqual(await read('Correspondence'), { hash: hash(saved), links: [], incomplete: false });
    assert.deepEqual(await read('Snoozed conversations', true), { hash: hash(saved), incomplete: false,
      links: [{ title: 'Supplier', url: other, returnDate: '2026-12-01' }, { title: 'Workshop', url: mail, returnDate: '2026-11-26' }] });
    const update = { ...target, expectedHash: hash(saved), operationId: randomUUID(), from: ['Snoozed conversations'],
      to: 'Snoozed conversations', urls: [mail], fromDated: true, returnDate: '2026-12-03' };
    assert.deepEqual(await harness.behavior.callRpc('editDatedSectionLinks', update, gtd),
      { operationId: update.operationId, outcome: 'saved_locally_pending_sync' });
    const wake = { ...target, expectedHash: hash(files.notes.get('one/' + path)!), operationId: randomUUID(),
      from: ['Snoozed conversations'], to: 'Active conversations', urls: [mail, other], fromDated: true };
    const stale = { ...wake, expectedHash: hash(saved) };
    assert.deepEqual(await harness.behavior.callRpc('editDatedSectionLinks', stale, gtd),
      { operationId: stale.operationId, outcome: 'not_saved', reason: 'changed' });
    const missing = { ...wake, operationId: randomUUID(), urls: [mail, 'https://example.com/missing'] };
    assert.deepEqual(await harness.behavior.callRpc('editDatedSectionLinks', missing, gtd),
      { operationId: missing.operationId, outcome: 'not_saved', reason: 'invalid_section' });
    assert.equal(files.saved.length, 2);
    assert.deepEqual(await harness.behavior.callRpc('editDatedSectionLinks', wake, gtd),
      { operationId: wake.operationId, outcome: 'saved_locally_pending_sync' });
    const finalHash = hash(files.notes.get('one/' + path)!);
    assert.deepEqual(await read('Snoozed conversations', true), { hash: finalHash, links: [], incomplete: false });
    assert.deepEqual(await read('Active conversations'), { hash: finalHash, incomplete: false,
      links: [{ title: 'Supplier', url: other }, { title: 'Workshop', url: mail }] });
    assert.equal(files.saved.length, 3);
    assert.doesNotMatch(JSON.stringify(harness.inspection.logEntries), /sentinel|Launch\.md|example%40/);
  } finally { await harness.lifecycle.dispose(); }
});

test('Git Backup can resolve only an exact connected filesystem vault', async () => {
  const { harness, catalog, files } = await setup();
  const backup = { experimental_caller: { kind: 'plugin' as const, pluginId: 'git-backup' } };
  const other = { experimental_caller: { kind: 'plugin' as const, pluginId: 'other' } };
  const selected = { vaultId: 'one', root: 'Current/Research' };
  const grant = { directory: '/mirror/Current/Research', rootDev: '1', rootIno: '2' };
  let reads = 0;
  files.vaultRoots = async () => ({ roots: [selected.root], incomplete: false });
  const vaultFiles: VaultFiles = files;
  vaultFiles.backupVaultDirectory = async (vaultId, revision, root) => {
    reads++;
    assert.equal(vaultId, selected.vaultId);
    assert.equal(root, selected.root);
    assert.equal(revision, files.configuration.revision);
    return grant;
  };
  catalog.value.filesystem = { one: 'ready', two: 'ready' };
  try {
    await harness.behavior.callRpc('connect', { vaultId: 'one' });
    await assert.rejects(harness.behavior.callRpc('backupVaultDirectory', selected), /Only Git Backup/);
    await assert.rejects(harness.behavior.callRpc('backupVaultDirectory', selected, other), /Only Git Backup/);
    await assert.rejects(harness.behavior.callRpc('backupVaultDirectory', { ...selected, caller: 'git-backup' }, backup));
    await assert.rejects(harness.behavior.callRpc('backupVaultDirectory', { ...selected, vaultId: 'two' }, backup), /Connect this vault/);
    await assert.rejects(harness.behavior.callRpc('backupVaultDirectory', { ...selected, root: 'Archive/Research' }, backup), /unavailable/);
    await assert.rejects(harness.behavior.callRpc('backupVaultDirectory', { ...selected, root: '../Research' }, backup));
    assert.equal(reads, 0);
    assert.deepEqual(await harness.behavior.callRpc('backupVaultDirectory', selected, backup), grant);
    catalog.value.filesystem.one = 'unavailable';
    await assert.rejects(harness.behavior.callRpc('backupVaultDirectory', selected, backup), /Check source status/);
    assert.equal(reads, 1);
  } finally {
    await harness.lifecycle.dispose();
  }
});

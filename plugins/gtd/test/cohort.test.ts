import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';
import { plugin } from '../server.ts';
import { noteOperationId } from '../core/operation-id.ts';

const project = 'Life/Projects/Paint.md';
const renamed = 'Life/Projects/Paint the studio.md';
const area = 'Life/Areas/Studio.md';
const context = 'Life/Contexts/Errands.md';
const marker = 'Life/GTD disposable cohort.md';
const projectId = 'project-00000000-0000-4000-8000-000000000001';
const areaId = 'area-00000000-0000-4000-8000-000000000002';
const generation = '00000000-0000-4000-8000-000000000003';
const next = 'Buy paint [[Contexts/Errands]]';
const extra = '## Notes\n\nPreserve this paragraph.\n\n## Correspondence\n\nA legacy section.\n';
const initial = `---\nid: ${projectId}\narea: ${areaId}\n---\n\n## TODO\n\n- [ ] ${next}\n\n${extra}`;
const target = { kind: 'project', source: 'fixture', id: projectId } as const;
function properties(text: string) {
  const frontmatter = text.match(/^---\n([\s\S]*?)\n---\n/)?.[1];
  return Object.fromEntries((frontmatter ?? '').split('\n').filter(Boolean).map(line => line.split(': ', 2)));
}
function section(text: string, heading: string) {
  const header = '## ' + heading + '\n';
  const start = text.indexOf(header);
  if (start < 0) return undefined;
  const from = start + header.length;
  const next = text.indexOf('\n## ', from);
  const to = next < 0 ? text.length : next + 1;
  return { text: text.slice(from, to).trim(), replace: (next: string) =>
    text.slice(0, from) + '\n' + (next ? next + '\n\n' : '') + text.slice(to) };
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

async function fixture(t: TestContext, options: { oldPending?: true; disabled?: true } = {}) {
  const temp = await mkdtemp(join(tmpdir(), 'gtd-cohort-'));
  const file = join(temp, 'state.db');
  let db = new Database(file);
  const notes = new Map([[project, initial], [area, `---\nid: ${areaId}\n---\n\n## Standard\n\nKeep clean.\n`],
    [context, '# Errands\n'], [marker, `---\ngtd-cohort-generation: ${generation}\n---\n`]]);
  const binding = (path: string) => ({ path, hash: hash(notes.get(path)!) });
  const fingerprints = { expected: hash('physical vault root'), actual: hash('physical vault root') };
  const manifest = {
    generation, vaultId: target.source, root: 'Life', projectsFolder: 'Projects', areasFolder: 'Areas',
    fingerprint: fingerprints.expected, marker: binding(marker), project: { ...binding(project), id: projectId, renameTo: renamed },
    area: { ...binding(area), id: areaId }, context: { ...binding(context), name: 'Errands' },
  };
  const calls: string[] = [];
  const controls = { partial: false, conflict: false, legacyPending: false, stopAfterCommit: false, loseSaveReply: false,
    beforeSave: undefined as (() => void) | undefined, afterSave: undefined as (() => void) | undefined };
  const receipts = new Map<string, { receiptHash: string; receiptPreviousHash: string; path: string }>();
  const moves = new Map();
  const inbox = { experimental_caller: { kind: 'plugin' as const, pluginId: 'inbox-zero' } };
  const makeHost = async (selected: boolean) => {
    const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'fixture/Life' }, sdk: {
      threads: {
        async experimental_listPluginMetadata() {
          return { threads: [
            { threadId: 'thr_archived', metadata: { project: { source: target.source, id: project } } },
            { threadId: 'thr_active', metadata: { project: { source: target.source, id: projectId }, area: { source: target.source, id: area } } },
            { threadId: 'thr_wrong_kind', metadata: { area: { source: target.source, id: project } } },
          ] };
        },
      },
      plugins: { async callRpc({ pluginId, input, method }: any) {
        calls.push(method);
        assert.equal(pluginId, 'obsidian');
        if (method === 'vaultLocations') return { vaults: [{ id: 'fixture', root: 'Life', name: 'Generated' }], incomplete: false };
        if (method === 'inventoryRevision') return null;
        assert.equal(input.vaultId, 'fixture');
        if (method === 'gtdCohortIdentity') {
          if (controls.stopAfterCommit && db.prepare("SELECT 1 FROM gtd_cohort_requests WHERE state = 'pending'").get())
            throw new Error('sentinel-private dataset');
          return { fingerprint: fingerprints.actual, legacyPending: controls.legacyPending };
        }
        if (method === 'vaultInventory') return {
          source: { vaultId: 'fixture', name: 'Generated', lastSuccess: null, cloudConnected: false, enabled: false,
            phase: 'paused', failure: null },
          notes: [...notes].filter(([path]) => !input.folders || input.folders.some((root: string) => path.startsWith(root + '/')))
            .map(([path, text]) => ({ path, properties: properties(text), malformed: false })),
          folders: ['Life', 'Life/Projects', 'Life/Areas', 'Life/Contexts'], incomplete: controls.partial,
        };
        if (method === 'moveReceipt') return moves.get(input.operationId) ?? null;
        const text = notes.get(input.path);
        if (text === undefined) throw new Error('missing fixture note');
        const previousHash = hash(text);
        if (method === 'noteEvidence') {
          if (controls.conflict && input.requireUnconflicted && [project, renamed].includes(input.path))
            throw new experimental_PluginRpcCallError({ code: 'conflict', message: 'sentinel-private conflict' });
          const receipt = receipts.get(input.operationId);
          const required = input.requiredSection && section(text, input.requiredSection);
          if (input.requiredSection && !required) throw new Error('missing section');
          return { hash: previousHash, properties: properties(text),
            receipt: receipt && receipt.path === input.path ? 'saved_locally_pending_sync' : null,
            ...(receipt && receipt.path === input.path && { receiptHash: receipt.receiptHash, receiptPreviousHash: receipt.receiptPreviousHash }),
            ...(required && { section: required.text }) };
        }
        if (method === 'readNoteSection') return { hash: previousHash, text: section(text, input.heading)?.text ?? '' };
        if (method === 'readSectionTask') return { text: next };
        if (method === 'writeNoteSection') {
          controls.beforeSave?.();
          if (input.expectedHash !== hash(notes.get(input.path)!))
            return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
          const updated = section(text, input.heading)!.replace(input.text);
          notes.set(input.path, updated);
          receipts.set(input.operationId, { receiptHash: hash(updated), receiptPreviousHash: previousHash, path: input.path });
          controls.afterSave?.();
          if (controls.loseSaveReply) throw new Error('sentinel-private reply');
          return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
        }
        if (method === 'movePath') {
          assert.equal(previousHash, input.expectedHash);
          assert.equal(notes.has(input.destination), false);
          notes.set(input.destination, text);
          notes.delete(input.path);
          const { expectedHash, ...move } = input;
          const result = { ...move, outcome: 'moved_locally_pending_sync' };
          moves.set(input.operationId, result);
          return result;
        }
        assert.fail(method);
      } },
    } });
    await plugin({ ...host.bb, storage: { ...host.bb.storage, database: () => db } },
      selected ? { cohortManifest: JSON.stringify(manifest) } : undefined);
    return host;
  };
  let host = await makeHost(!options.oldPending && !options.disabled);
  const open = async (selected = true) => {
    await host.harness.lifecycle.dispose();
    db.close();
    db = new Database(file);
    host = await makeHost(selected);
  };
  t.after(async () => { await host.harness.lifecycle.dispose(); db.close(); await rm(temp, { recursive: true, force: true }); });
  const rpc = (method: string, input: unknown, caller?: typeof inbox) => host.harness.behavior.callRpc(method, input, caller);
  const cli = async (...args: string[]) => {
    const result = await host.harness.behavior.runCli(args);
    return { code: result.exitCode, value: result.stdout ? JSON.parse(result.stdout) : undefined };
  };
  const count = (table: string) => (db.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n;
  const drain = async () => {
    db.exec("UPDATE gtd_mutations SET retry_at = 0 WHERE state = 'pending'");
    await host.harness.behavior.runSchedule('deliver-mutations');
  };
  const tool = async (name: string, args: object) => {
    const response = await host.harness.behavior.callAgentTool(name, args, { threadId: 'fixture' });
    assert.ok(typeof response !== 'string');
    return JSON.parse((response.content[0] as { text: string }).text);
  };
  const listed = () => cli('actions', 'list', '--kind', 'project', '--source', target.source, '--id', target.id, '--json')
    .then(row => row.value as { version: string; actions: { status: string; text: string; line: number }[] });
  return { cli, rpc, tool, listed, notes, calls, controls, count, open, drain, receipts, fingerprints, inbox,
    get host() { return host; }, get db() { return db; } };
}

test('cohort routes normal action reads and writes through SQLite and preserves surrounding Markdown', async t => {
  const f = await fixture(t);
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const versions = await f.listed();
  assert.equal(versions.actions[0].text, next);
  f.calls.length = 0;
  assert.deepEqual(await f.rpc('readNextAction', { source: target.source, id: project }), { text: next });
  assert.equal((await f.tool('gtd_list_actions', target)).version, versions.version);
  assert.equal(f.calls.includes('vaultInventory'), false);
  assert.equal(f.calls.includes('readNoteSection'), false);

  const operationId = noteOperationId();
  const change = { ...target, operationId, change: { operation: 'edit', line: 1, version: versions.version, status: 'done' } };
  const completed = await f.rpc('changeNoteAction', change) as { outcome: string; completionVersion: string };
  assert.equal(completed.outcome, 'saved_locally_pending_sync');
  assert.equal(f.notes.get(project), initial.replace('[ ]', '[x]'));
  assert.equal((await f.tool('gtd_inspect_action_save', { operationId })).status, 'confirmed_local_save');
  assert.deepEqual(await f.rpc('readNextAction', { source: target.source, id: projectId }), { text: null });
  assert.equal((await f.rpc('changeNoteAction', { ...target, operationId: noteOperationId(), change: {
    operation: 'undoCompletion', sectionVersion: completed.completionVersion, line: 1,
  } }) as any).outcome, 'saved_locally_pending_sync');
  assert.equal((await f.tool('gtd_add_action', { ...target, text: 'Clean brushes', contexts: ['Errands'] })).outcome, 'saved_locally_pending_sync');
  const list = await f.listed();
  assert.equal((await f.tool('gtd_delete_action', { ...target, line: 1, version: list.version })).outcome, 'saved_locally_pending_sync');
  assert.equal(f.notes.get(project), initial);
  assert.equal(f.count('gtd_action_publications'), 0);
  const requests = f.count('gtd_action_requests');
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal(f.count('gtd_action_requests'), requests);
  const browse = await f.rpc('browseActions', null) as { actions: { id: string; text: string; areas: { id: string; title: string }[] }[] };
  assert.deepEqual(browse.actions.find(row => row.id === project)?.areas, [{ id: area, title: 'Studio' }]);
});

test('durable baseline admits a return to identical bytes and holds ambiguous and partial observations', async t => {
  const f = await fixture(t);
  const sync = () => f.cli('cohort', 'sync');
  await sync();
  const action = () => f.db.prepare('SELECT * FROM gtd_action_rows WHERE present = 1').get() as { id: string; title: string };
  const id = action().id;
  const changed = initial.replace('Buy paint', 'Buy a roller');
  f.notes.set(project, changed);
  assert.equal((await sync()).code, 0);
  assert.equal(action().title, 'Buy a roller');
  assert.equal(action().id, id);
  const after = f.count('gtd_action_requests');
  await f.open();
  await sync();
  assert.equal(f.count('gtd_action_requests'), after);
  f.notes.set(project, initial);
  await sync();
  assert.equal(action().title, 'Buy paint');
  assert.equal(f.count('gtd_action_requests'), after + 1);

  const ambiguous = changed.replace('\n\n## Notes', '\n- [ ] Clean brushes\n\n## Notes');
  f.notes.set(project, ambiguous);
  assert.equal((await sync()).value.state, 'observation');
  const held = f.count('gtd_action_requests');
  await sync();
  assert.equal(f.count('gtd_action_requests'), held);
  assert.equal(action().title, 'Buy paint');
  f.controls.conflict = true;
  assert.equal((await sync()).value.state, 'conflict');
  assert.equal(f.notes.get(project), ambiguous);
  f.controls.conflict = false;
  f.controls.partial = true;
  assert.equal((await sync()).value.state, 'partial');
  f.controls.partial = false;
  f.fingerprints.actual = hash('different root');
  assert.equal((await sync()).value.state, 'scope');
  assert.equal(f.receipts.size, 0);
  assert.ok(!JSON.stringify(f.host.harness.inspection.logEntries).includes('sentinel-private'));
});

test('recovers a commit and a lost save reply, then accepts the later human edit', async t => {
  const f = await fixture(t);
  await f.cli('cohort', 'sync');
  const id = noteOperationId();
  const version = (await f.listed()).version;
  f.controls.stopAfterCommit = true;
  const result = await f.tool('gtd_edit_action', { ...target, operationId: id, line: 1, version, status: 'done' });
  assert.equal(result.outcome, 'uncertain');
  assert.equal(f.count('gtd_action_publications'), 1);
  assert.equal(f.receipts.size, 0);
  f.controls.stopAfterCommit = false;
  await f.open();
  assert.equal((await f.listed()).actions[0].status, 'done');
  f.controls.loseSaveReply = true;
  f.controls.afterSave = () => f.notes.set(project, f.notes.get(project)!.replace('[x] Buy paint', '[/] Buy paint'));
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'unavailable');
  assert.equal(f.receipts.size, 1);
  await f.open();
  f.controls.loseSaveReply = false;
  f.controls.afterSave = undefined;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal((await f.listed()).actions[0].status, 'in_progress');
  assert.equal((await f.tool('gtd_inspect_action_save', { operationId: id })).status, 'confirmed_local_save');
  assert.equal(f.receipts.size, 1);
  assert.match(f.notes.get(project)!, /Preserve this paragraph/);
});

test('checked save reconciles a concurrent addition and fences a conflict without publishing over it', async t => {
  const f = await fixture(t);
  await f.cli('cohort', 'sync');
  f.controls.beforeSave = () => {
    f.controls.beforeSave = undefined;
    f.notes.set(project, initial.replace('\n\n## Notes', '\n- [ ] Wash brushes\n\n## Notes'));
  };
  const version = (await f.listed()).version;
  const result = await f.tool('gtd_edit_action', { ...target, line: 1, version, status: 'done' });
  assert.equal(result.outcome, 'uncertain');
  f.controls.conflict = true;
  const competing = f.notes.get(project);
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'conflict');
  assert.equal(f.notes.get(project), competing);
  assert.equal(f.receipts.size, 0);
  f.controls.conflict = false;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.deepEqual((await f.listed()).actions.map(row => [row.status, row.text]), [['done', next], ['todo', 'Wash brushes']]);
  assert.match(f.notes.get(project)!, /\[x\] Buy paint/);
  assert.match(f.notes.get(project)!, /\[ \] Wash brushes/);
  assert.equal((await f.tool('gtd_edit_action', { ...target, line: 1, version, status: 'todo' })).reason, 'changed');
});

test('reviewed rename keeps aliases kind-scoped and does not adopt the replacement note', async t => {
  const f = await fixture(t);
  const { value } = await f.cli('cohort', 'sync');
  assert.equal(value.areaId, areaId);
  assert.equal((await f.cli('cohort', 'rename')).code, 0);
  const replacement = initial.replace(projectId, 'project-00000000-0000-4000-8000-000000000004').replace('Buy paint', 'Different owner');
  f.notes.set(project, replacement);
  await f.open();
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  assert.equal((await f.cli('cohort', 'review')).value.path, renamed);
  assert.deepEqual(await f.rpc('readNextAction', { source: target.source, id: project }), { text: next });
  const add = await f.tool('gtd_add_action', { ...target, text: 'Protect trim' });
  assert.equal(add.outcome, 'saved_locally_pending_sync');
  assert.equal(f.notes.get(project), replacement);
  assert.match(f.notes.get(renamed)!, /Protect trim/);
  await assert.rejects(f.rpc('listActions', { ...target, kind: 'area' }));
  const detail = await f.tool('gtd_resolve_detail_link', { kind: 'area', source: target.source, id: areaId });
  assert.equal(detail.title, 'Studio');
  assert.deepEqual(await f.rpc('readThreadLinks', { threadIds: ['thr_archived', 'thr_active', 'thr_wrong_kind'] }), {
    thr_archived: { project: { source: target.source, id: renamed } },
    thr_active: { project: { source: target.source, id: renamed }, area: { source: target.source, id: area } },
    thr_wrong_kind: { area: { source: target.source, id: project } },
  });
});

test('Inbox Zero sees domain commit while its existing archive gate holds and then sees applied on retry', async t => {
  const f = await fixture(t);
  await f.cli('cohort', 'sync');
  const gate = (requestId: string) => f.rpc('mutationOutcome', { requestId }, f.inbox);
  const requestId = randomUUID();
  const command = { requestId, target, text: 'Reply to the supplier', contexts: ['Errands'] };
  f.controls.stopAfterCommit = true;
  assert.equal(await f.rpc('addAction', command, f.inbox), 'accepted');
  await f.drain();
  assert.equal(await f.rpc('mutationCommitState', { requestId }, f.inbox), 'committed');
  assert.equal(await gate(requestId), 'pending');
  assert.equal(await f.rpc('addAction', command, f.inbox), 'accepted');
  assert.equal(await f.rpc('addAction', { ...command, text: 'Other text' }, f.inbox), 'rejected');
  assert.equal(f.receipts.size, 0);
  await f.open();
  f.controls.stopAfterCommit = false;
  await f.drain();
  assert.equal(await gate(requestId), 'applied');
  assert.equal(f.receipts.size, 1);
  const update = { requestId: randomUUID(), action: { addedBy: requestId }, status: 'in_progress' };
  assert.equal(await f.rpc('changeAction', update, f.inbox), 'accepted');
  await f.drain();
  assert.equal(await gate(update.requestId), 'applied');
  assert.equal(f.receipts.size, 2);
  assert.equal(await f.rpc('changeAction', update, f.inbox), 'accepted');
  await f.drain();
  assert.equal(f.receipts.size, 2);
});

test('default legacy mode leaves authority untouched and cutover fences an old admitted request', async t => {
  const f = await fixture(t, { oldPending: true });
  assert.deepEqual(await f.rpc('readNextAction', { source: target.source, id: project }), { text: next });
  assert.equal(f.count('sqlite_master WHERE name = \'gtd_cohort_scope\''), 0);
  const requestId = randomUUID();
  const command = { requestId, target: { source: target.source, id: project, kind: target.kind }, text: 'Old pending work' };
  f.db.prepare(`INSERT INTO gtd_mutations (request_id, caller, command, scope, target, state)
    VALUES (?, 'inbox-zero', ?, ?, ?, 'pending')`).run(requestId, JSON.stringify({ ...command, kind: 'add_action' }),
    JSON.stringify(['obsidian', 'fixture/Life', 'Projects', 'Areas', false]), JSON.stringify(['fixture', project]));
  await f.open();
  f.controls.legacyPending = true;
  assert.equal((await f.cli('cohort', 'sync')).value.state, 'legacy_pending');
  f.controls.legacyPending = false;
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  await f.drain();
  assert.equal(await f.rpc('mutationOutcome', { requestId }, f.inbox), 'needs_attention');
  assert.equal(await f.rpc('addAction', command, f.inbox), 'accepted');
  assert.equal(f.receipts.size, 0);
  assert.equal(f.notes.get(project), initial);
});

test('fences legacy sections on the cohort while an unrelated project keeps its ordinary action writer', async t => {
  const f = await fixture(t);
  assert.equal((await f.cli('cohort', 'sync')).code, 0);
  const p = { ...target, id: project };
  const reply = await f.rpc('saveAreaStandard', { source: target.source, id: area, text: 'Replace Standard',
    expectedHash: hash(f.notes.get(area)!), operationId: randomUUID() });
  assert.equal((reply as { outcome: string }).outcome, 'not_saved');
  const status = await f.rpc('changeProject', { source: p.source, id: p.id, change: { kind: 'done' } });
  assert.equal((status as { state: string }).state, 'blocked');
  const converted = await f.rpc('createProjectFromAction', { ...p, line: 1, version: (await f.listed()).version, name: 'Conversion' });
  assert.equal((converted as { state: string }).state, 'blocked');
  assert.equal(f.receipts.size, 0);
  const path = 'Life/Projects/Unrelated.md';
  f.notes.set(path, initial.replace(projectId, 'project-00000000-0000-4000-8000-000000000004'));
  const outside = await f.tool('gtd_add_action', { ...target, id: path, text: 'Ordinary legacy action' });
  assert.equal(outside.outcome, 'saved_locally_pending_sync');
  assert.match(f.notes.get(path)!, /Ordinary legacy action/);
  assert.equal(f.notes.get(project), initial);
  assert.equal((await f.listed()).actions.length, 1);
});

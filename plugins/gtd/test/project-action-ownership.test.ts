import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';

const source = 'fixture';
const selected = { source, id: 'Life/Projects/Active/Paint.md', kind: 'project' as const };
const legacy = { source, id: 'Life/Projects/Legacy.md', kind: 'project' as const };
const projectId = 'project-7502585e-65a4-4cf6-93d0-61af616d9336';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'inbox-zero' } };
const projectRoot = 'Life/Projects';
const folders = [projectRoot, projectRoot + '/Active', projectRoot + '/Done', projectRoot + '/Deferred', 'Life/Areas',
  'Life/Areas/Workshop', 'Life/Areas/Workshop/Stores', selected.id.slice(0, -3)];
const windows = (note: string) => {
  const start = note.indexOf('## TODO\n') + '## TODO\n'.length;
  const end = note.indexOf('\n## ', start);
  return { section: note.slice(start, end < 0 ? note.length : end).trim(),
    put: (text: string) => note.slice(0, start) + '\n' + text + '\n' + (end < 0 ? '' : note.slice(end)) };
};

test('production ownership drains legacy work, keeps exact receipts across reload, and releases checked parity', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'gtd-production-ownership-'));
  const file = join(temp, 'gtd.db');
  let db = new Database(file);
  const notes = new Map<string, string>([
    [selected.id, `---\nid: ${projectId}\narea: Life/Areas/Workshop.md\n---\n\n## TODO\n\n- [ ] Sand boards\n\n- [ ] Buy paint\n\n## Journal\n\nSynthetic diary.\n`],
    [legacy.id, '## TODO\n\n- [ ] Wash brushes\n'],
    ['Life/Areas/Workshop.md', '## TODO\n\n- [ ] Lock up\n'],
    ['Life/Areas/Workshop/Stores/Index.md', '# Supplies'],
    [projectRoot + '/Deferred/Paint.md', '## TODO\n\n- [ ] Legacy namesake\n'],
    ...Array.from({ length: 152 }, (_, i): [string, string] => [projectRoot + '/Example ' + i + '.md', '## TODO\n\n- [ ] Example\n']),
    ...Array.from({ length: 320 }, (_, i): [string, string] => [selected.id.slice(0, -3) + '/Support ' + i + '.md', '# Generated support\n']),
  ]);
  const props = (text: string) => Object.fromEntries([...text.matchAll(/^(id|area): (.+)$/gm)].map(m => [m[1], m[2]]));
  const receipts = new Map<string, { path: string; outcome: string; previousHash: string; hash: string }>();
  const dispatched: { path: string; id: string; method: string; expectedHash: string }[] = [];
  let fingerprint = sha('fixture directory'), providerPending = false;
  let fault: 'changed' | 'lose_before' | 'lose_after' | undefined;
  let replayFault: 'unproved' | 'uncertain' | 'wrong_id' | 'wrong_receipt' | undefined;
  let alternateObservation: string | undefined;
  let heldLegacy: Promise<void> | undefined;
  let legacyStarted: (() => void) | undefined;
  let fingerprintsRead = 0, inventoryReads = 0, noteReads = 0, scopeReads = 0;
  let access: 'online' | 'temporary' | 'denied' = 'online';
  const makeHost = async () => {
    const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: source + '/Life' },
      sdk: { plugins: { async callRpc({ method, input }: any) {
        if (method === 'vaultLocations') return { vaults: [{ id: source, root: 'Life', name: 'Generated' }], incomplete: false };
        if (method === 'vaultDirectoryEvidence') { fingerprintsRead++; return { fingerprint, legacyPending: false }; }
        if (method === 'gtdOwnershipScope') {
          scopeReads++;
          if (access === 'temporary') throw new Error('synthetic private outage');
          return access === 'denied' ? { state: 'denied' } : { state: 'granted', fingerprint };
        }
        if (method === 'gtdOwnershipEvidence') return { fingerprint, pending: providerPending };
        if (method === 'inventoryRevision') return null;
        if (method === 'vaultInventory') {
          inventoryReads++;
          const keep = (path: string) => !input.folders || input.folders.some((folder: string) => path === folder || path.startsWith(folder + '/'));
          return { source: { vaultId: source, name: 'Generated', cloudConnected: false, enabled: true, phase: 'idle', lastSuccess: null, failure: null },
            folders: folders.filter(keep), notes: [...notes].filter(([path]) => keep(path))
              .map(([path, text]) => ({ path, malformed: false, properties: props(text) })), incomplete: false };
        }
        if (method === 'applyNoteChange') {
          const change = input.change;
          legacyStarted?.();
          await heldLegacy;
          const before = notes.get(change.path)!;
          assert.equal(sha(before), change.expectedHash);
          const excluded = input.excludedProjectIds ?? (input.excludedProjectId ? [input.excludedProjectId] : []);
          if (excluded.includes(props(before).id?.toLowerCase())) return 'rejected';
          notes.set(change.path, windows(before).put(change.text));
          return 'accepted';
        }
        const before = notes.get(input.path);
        if (method === 'noteEvidence' || method === 'readNoteSection') noteReads++;
        if (method === 'noteSaveReceipt') {
          const receipt = receipts.get(input.operationId);
          if (!receipt || receipt.path !== input.path) return null;
          const { path: _, ...value } = receipt;
          return value;
        }
        if (before === undefined && method === 'noteEvidence' && input.reportMissing) return null;
        assert.notEqual(before, undefined, method + ' ' + input.path);
        if (method === 'noteEvidence' && alternateObservation && input.path === legacy.id) {
          return { hash: sha(alternateObservation), properties: props(alternateObservation), receipt: null };
        }
        if (method === 'noteEvidence') return { hash: sha(before!), properties: props(before!), receipt: null,
          ...(input.requiredSection && { section: windows(before!).section }) };
        if (method === 'readNoteSection') return { hash: sha(before!), text: windows(before!).section };
        if (method === 'writeNoteSection' || method === 'replayLocalMutation') {
          dispatched.push({ path: input.path, id: input.operationId, method, expectedHash: input.expectedHash });
          if (input.path === selected.id) {
            if (method === 'replayLocalMutation' && replayFault === 'unproved') throw new Error('synthetic private replay refusal');
            const failure = fault;
            if (failure === 'lose_before') throw new Error('synthetic private failed transport');
            fault = undefined;
            if (failure === 'changed') {
              notes.set(input.path, before + 'Independent Obsidian edit.\n');
              return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
            }
            if (method === 'replayLocalMutation' && sha(before!) !== input.expectedHash) {
              if (replayFault === 'uncertain') return { operationId: input.operationId, outcome: 'uncertain' };
              if (replayFault === 'wrong_receipt') receipts.set(input.operationId, { path: selected.id,
                outcome: 'not_saved', previousHash: sha('unrelated attempt'), hash: sha(before!) });
              return { operationId: replayFault === 'wrong_id' ? randomUUID() : input.operationId, outcome: 'not_saved', reason: 'changed' };
            }
            assert.equal(sha(before!), input.expectedHash);
            const saved = windows(before!).put(input.text);
            notes.set(input.path, saved);
            receipts.set(input.operationId, { path: input.path, outcome: 'saved_locally_pending_sync',
              previousHash: input.expectedHash, hash: sha(saved) });
            if (failure === 'lose_after') throw new Error('synthetic private lost reply');
          } else {
            const saved = windows(before!).put(input.text);
            notes.set(input.path, saved);
            receipts.set(input.operationId, { path: input.path, outcome: 'saved_locally_pending_sync',
              previousHash: input.expectedHash, hash: sha(saved) });
          }
          return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
        }
        throw new Error('Unexpected synthetic method ' + method);
      } } },
    });
    await plugin({ ...host.bb, storage: { ...host.bb.storage, database: () => db } });
    return host;
  };
  let host = await makeHost();
  t.after(async () => { await host.harness.lifecycle.dispose(); db.close(); await rm(temp, { recursive: true, force: true }); });
  const cli = async (...args: string[]) => {
    const reply = await host.harness.behavior.runCli(args);
    assert.ok(reply.stdout, JSON.stringify(reply));
    return JSON.parse(reply.stdout);
  };
  const control = (verb: string, revision?: string) => cli('ownership', verb, '--project', selected.id,
    ...(revision ? ['--revision', revision] : []));
  let upgraded = false;
  const status = () => upgraded ? cli('ownership', 'status', '--project', selected.id) : cli('ownership', 'status');
  const sync = (project = selected.id) => cli('ownership', 'sync', '--project', project);
  const rpc = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input);
  const inbox = (method: string, input: unknown) => host.harness.behavior.callRpc(method, input, caller);
  const outcome = (requestId: string) => inbox('mutationOutcome', { requestId });
  const drain = async () => {
    db.exec('UPDATE gtd_mutations SET retry_at = 0');
    await host.harness.behavior.runSchedule('deliver-mutations');
  };
  const inspect = (operationId: string) => cli('actions', 'inspect-save', '--operation-id', operationId);
  const list = () => cli('actions', 'list', '--kind', 'project', '--source', source, '--id', selected.id, '--json');

  assert.equal((await status()).state, 'legacy');
  assert.equal(fingerprintsRead, 0);
  const duplicated = projectRoot + '/Duplicate.md';
  notes.set(duplicated, `id: ${projectId}`);
  assert.equal((await control('preview')).reason, 'binding');
  notes.delete(duplicated);
  providerPending = true;
  assert.equal((await control('preview')).reason, 'legacy_pending');
  providerPending = false;

  const reviewed = await control('preview');
  assert.equal(reviewed.projectId, projectId);
  const oldAdd = { requestId: randomUUID(), target: selected, text: 'Legacy handoff' };
  let finish!: () => void;
  const entered = new Promise<void>(resolve => { legacyStarted = resolve; });
  heldLegacy = new Promise<void>(resolve => { finish = resolve; });
  assert.equal(await inbox('addAction', oldAdd), 'accepted');
  const runningDrain = drain();
  await entered;
  const transition = control('activate', reviewed.reviewRevision);
  await setImmediate();
  assert.equal((await status()).state, 'legacy');
  finish();
  await runningDrain;
  assert.equal((await transition).reason, 'revision_changed');
  assert.equal(await outcome(oldAdd.requestId), 'applied');
  const confirmed = await control('preview');
  assert.equal((await control('activate', confirmed.reviewRevision)).state, 'owned');
  assert.equal((await control('activate', confirmed.reviewRevision)).reason, 'active_owner_exists');
  assert.equal((await rpc('readNextAction', { source, id: selected.id }) as { text: string }).text, 'Legacy handoff');

  const crossed = randomUUID();
  assert.equal(await inbox('changeAction', { requestId: crossed, action: { addedBy: oldAdd.requestId }, status: 'in_progress' }), 'accepted');
  await drain();
  assert.equal(await outcome(crossed), 'needs_attention');
  assert.equal(await inbox('addAction', oldAdd), 'accepted');
  assert.equal(await outcome(oldAdd.requestId), 'applied');

  const newAdd = { requestId: randomUUID(), target: selected, text: 'Owned handoff', contexts: ['Errands'] };
  const editId = randomUUID();
  fault = 'lose_before';
  assert.equal(await inbox('addAction', newAdd), 'accepted');
  assert.equal(await inbox('changeAction', { requestId: editId, action: { addedBy: newAdd.requestId }, status: 'in_progress' }), 'accepted');
  await drain();
  assert.equal(await outcome(newAdd.requestId), 'pending');
  assert.equal(await outcome(editId), 'pending');
  assert.equal(await inbox('mutationCommitState', { requestId: newAdd.requestId }), 'committed');
  assert.equal((await list()).actions[0].text, 'Owned handoff [[Contexts/Errands]]');
  await host.harness.behavior.runSchedule('flow-history');
  const flow = await rpc('readFlow', {});
  assert.equal((flow as { samples: { counts: { todo: number } }[] }).samples.at(-1)?.counts.todo, 159,
    'History counts the committed action while its Obsidian save is pending');
  assert.equal((await control('release-preview')).reason, 'pending');
  const pilot = await status();
  const attempt = pilot.pending.saveOperationId;
  const actionRows = () => db.prepare('SELECT * FROM gtd_production_action_rows WHERE owner_id = ? ORDER BY id').all(pilot.generation);
  const originalActions = actionRows();
  await host.harness.lifecycle.dispose();
  // Recreate the exact pilot schema for the pending fixture. The stock smoke
  // also upgrades a database initialized by the historical installed build.
  db.exec(`CREATE TABLE gtd_production_owner (slot INTEGER PRIMARY KEY CHECK(slot = 1), checkpoint TEXT NOT NULL) STRICT;
    INSERT INTO gtd_production_owner SELECT 1, checkpoint FROM gtd_production_owners;
    DROP TABLE gtd_production_owners;
    DROP TABLE gtd_production_scope_access;`);
  const oldCheckpoint = db.prepare('SELECT checkpoint FROM gtd_production_owner').get();
  db.close();
  db = new Database(file, { fileMustExist: true });
  host = await makeHost();
  upgraded = true;
  assert.deepEqual(await status(), pilot);
  assert.deepEqual(actionRows(), originalActions);
  assert.deepEqual(db.prepare('SELECT checkpoint FROM gtd_production_owner').get(), oldCheckpoint);
  assert.equal(await outcome(newAdd.requestId), 'pending');
  assert.equal(await inbox('mutationCommitState', { requestId: newAdd.requestId }), 'committed');

  const second = { ...selected, id: projectRoot + '/Active/Measure.md' };
  const third = { ...selected, id: projectRoot + '/Active/Prime.md' };
  const collision = { ...selected, id: projectRoot + '/Active/Collision.md' };
  const secondId = 'project-' + randomUUID();
  const thirdId = 'project-' + randomUUID();
  notes.set(second.id, `---
id: ${secondId}
---
## TODO

- [ ] Measure shelves
`);
  notes.set(third.id, `---
id: ${thirdId}
---
## TODO

- [ ] Prime shelves
`);
  notes.set(collision.id, `---
id: ${projectId.toUpperCase()}
---
## TODO

- [ ] Copy
`);
  const inventoryBefore = inventoryReads;
  const preview = await cli('ownership', 'preview', '--project', second.id, '--project', collision.id, '--project', third.id);
  assert.equal(inventoryReads - inventoryBefore, 2);
  assert.deepEqual(preview.results.map((row: { state: string; reason?: string }) => [row.state, row.reason]),
    [['reviewed', undefined], ['held', 'binding'], ['reviewed', undefined]]);
  const [measure, , prime] = preview.results;
  const batch = await cli('ownership', 'activate', '--project', second.id, '--project', third.id,
    '--revision', measure.reviewRevision, '--revision', prime.reviewRevision);
  assert.deepEqual(batch.results.map((row: { state: string }) => row.state), ['owned', 'owned']);
  assert.equal((await cli('ownership', 'status')).owners.length, 3);
  assert.deepEqual(await status(), pilot);
  const readsBefore = [inventoryReads, noteReads, fingerprintsRead];
  const scopeBefore = scopeReads;
  const local = await Promise.all([selected, second, third].map(target => rpc('readNoteActions', target)));
  assert.deepEqual([inventoryReads, noteReads, fingerprintsRead], readsBefore);
  assert.equal(scopeReads - scopeBefore, 1, 'One exact scope check serves the three owned reads');
  assert.deepEqual(local.map((result: any) => result.actions[0].text), ['Owned handoff [[Contexts/Errands]]', 'Measure shelves', 'Prime shelves']);

  assert.equal((await sync()).reason, 'binding');
  const heldRequest = (await status()).pending;
  assert.equal(heldRequest.saveOperationId, attempt);
  assert.equal((await sync(second.id)).state, 'owned');
  const independent = { requestId: randomUUID(), target: third, text: 'Prime a second coat' };
  assert.equal(await inbox('addAction', independent), 'accepted');
  await drain();
  assert.equal(await outcome(independent.requestId), 'applied');
  assert.equal(await outcome(newAdd.requestId), 'pending');
  assert.match(notes.get(third.id)!, /Prime a second coat/);
  assert.deepEqual((await status()).pending, heldRequest);
  notes.delete(collision.id);
  fault = undefined;
  assert.equal((await sync()).state, 'owned');
  await drain();
  assert.equal(await outcome(newAdd.requestId), 'applied');
  assert.equal(await outcome(editId), 'applied');
  const replayed = dispatched.filter(row => row.id === attempt);
  assert.deepEqual(replayed.map(row => row.method), ['writeNoteSection', 'replayLocalMutation']);
  assert.equal(replayed[0].expectedHash, replayed[1].expectedHash);
  assert.equal(notes.get(selected.id)!.match(/Owned handoff/g)?.length, 1);
  assert.match(notes.get(selected.id)!, /- \[\/\] Owned handoff/);
  assert.match(notes.get(selected.id)!, /Synthetic diary/);

  const directId = randomUUID();
  const listed = await list();
  const paint = listed.actions.find((row: { text: string }) => row.text === 'Buy paint');
  const directInput = { ...selected, operationId: directId, change: { operation: 'edit', version: listed.version, line: paint.line, status: 'done' } };
  fault = 'lose_after';
  assert.deepEqual(await rpc('changeNoteAction', directInput), { outcome: 'uncertain' });
  const directSave = (await status()).pending.saveOperationId;
  notes.set(selected.id, notes.get(selected.id)! + 'After the exact save.\n');
  const exactReceipt = receipts.get(directSave)!;
  receipts.set(directSave, { ...exactReceipt, previousHash: sha('different attempt') });
  assert.equal((await sync()).reason, 'receipt');
  assert.equal((await inspect(directId)).status, 'unresolved');
  assert.equal((await control('release-preview')).reason, 'pending');
  receipts.set(directSave, exactReceipt);
  assert.equal((await sync()).state, 'owned');
  assert.equal((await inspect(directId)).localSaveOperationId, directSave);
  assert.equal((await inspect(directId)).status, 'confirmed_local_save');
  assert.equal(dispatched.filter(row => row.id === directSave).length, 1);
  assert.match(notes.get(selected.id)!, /After the exact save/);

  const noOp = await status();
  const noteWrites = dispatched.length;
  assert.deepEqual(await sync(), noOp);
  assert.equal(dispatched.length, noteWrites);
  assert.equal((await rpc('createProjectFromAction', { ...selected, name: 'Fenced conversion', line: 1,
    version: (await list()).version, operationId: randomUUID() }) as { state: string }).state, 'blocked');
  const blockedMove = await host.harness.behavior.callAgentTool('gtd_change_project',
    { source, id: selected.id, status: 'done' }, { threadId: 'test' });
  assert.notEqual(typeof blockedMove, 'string');
  if (typeof blockedMove !== 'string') assert.match(JSON.stringify(blockedMove.content), /Release GTD TODO ownership/);

  fault = 'changed';
  const beforeRace = await list();
  const concurrent = { ...selected, operationId: randomUUID(), change: {
    operation: 'edit', version: beforeRace.version, line: beforeRace.actions.at(-1).line, status: 'in_progress',
  } };
  assert.deepEqual(await rpc('changeNoteAction', concurrent), { outcome: 'uncertain' });
  assert.equal((await sync()).state, 'owned');
  assert.equal((await inspect(concurrent.operationId)).status, 'confirmed_local_save');
  assert.match(notes.get(selected.id)!, /Independent Obsidian edit/);
  assert.match(notes.get(selected.id)!, /- \[\/\] Buy paint/);

  const edited = { ...selected, operationId: randomUUID(), change: { operation: 'add', text: 'Recover interrupted add' } };
  fault = 'lose_before';
  assert.deepEqual(await rpc('changeNoteAction', edited), { outcome: 'uncertain' });
  const interrupted = (await status()).pending.saveOperationId;
  const beforeIndependentEdit = notes.get(selected.id)!;
  const afterIndependentEdit = beforeIndependentEdit.replace('Synthetic diary.', 'Independently edited diary.');
  notes.set(selected.id, afterIndependentEdit);
  fault = undefined;
  for (const failure of ['unproved', 'uncertain', 'wrong_id', 'wrong_receipt'] as const) {
    replayFault = failure;
    assert.equal((await sync()).state, 'held');
    assert.equal((await status()).pending.saveOperationId, interrupted);
    assert.equal(notes.get(selected.id), afterIndependentEdit);
  }
  assert.equal((await sync()).reason, 'receipt');
  receipts.delete(interrupted);
  replayFault = undefined;
  assert.equal((await sync()).state, 'owned');
  assert.equal((await inspect(edited.operationId)).status, 'confirmed_local_save');
  assert.notEqual((await inspect(edited.operationId)).localSaveOperationId, interrupted);
  assert.ok(dispatched.filter(row => row.id === interrupted).every(row => row.expectedHash === sha(beforeIndependentEdit)));
  assert.match(notes.get(selected.id)!, /Independently edited diary/);
  assert.equal(notes.get(selected.id)!.match(/Recover interrupted add/g)?.length, 1);

  const moved = { ...selected, id: projectRoot + '/Done/Moved paint.md' };
  const original = notes.get(selected.id)!;
  notes.set(moved.id, original.replace(projectId, projectId.toUpperCase()));
  const directAlternate = () => rpc('changeNoteAction', { ...moved, operationId: randomUUID(),
    change: { operation: 'add', text: 'Fence alternate direct add' } });
  const alternate = notes.get(moved.id);
  assert.deepEqual(await directAlternate(), { outcome: 'not_saved', reason: 'unavailable' });
  const queuedAlternate = { requestId: randomUUID(), target: moved, text: 'Fence alternate queued add' };
  assert.equal(await inbox('addAction', queuedAlternate), 'accepted');
  notes.delete(selected.id);
  await drain();
  assert.equal(await outcome(queuedAlternate.requestId), 'needs_attention');
  const noOpAlternate = { requestId: randomUUID(), action: { target: moved, text: 'Buy paint' }, status: 'in_progress' };
  assert.equal(await inbox('changeAction', noOpAlternate), 'accepted');
  await drain();
  assert.equal(await outcome(noOpAlternate.requestId), 'needs_attention');
  assert.equal((await sync()).reason, 'binding');
  assert.equal(notes.get(moved.id), alternate);

  const adjacent = notes.get(legacy.id);
  alternateObservation = '## TODO\n\n- [ ] Different note during identity check\n';
  assert.deepEqual(await rpc('changeNoteAction', { ...legacy, operationId: randomUUID(),
    change: { operation: 'add', text: 'Protect against path replacement' } }), { outcome: 'not_saved', reason: 'changed' });
  assert.equal(notes.get(legacy.id), adjacent);
  alternateObservation = undefined;

  const unrelated = { requestId: randomUUID(), target: legacy, text: 'Legacy work continues' };
  assert.equal(await inbox('addAction', unrelated), 'accepted');
  await drain();
  assert.equal(await outcome(unrelated.requestId), 'applied');
  assert.match(notes.get(legacy.id)!, /Legacy work continues/);
  notes.delete(moved.id);
  notes.set(selected.id, original);
  assert.equal((await sync()).state, 'owned');
  const saved = fingerprint;
  fingerprint = sha('other directory');
  assert.equal((await sync()).reason, 'scope');
  await assert.rejects(rpc('readNoteActions', selected), /Could not load actions/);
  assert.equal((await rpc('listActions', legacy) as unknown[]).length, 2);
  fingerprint = saved;
  assert.equal((await sync()).state, 'owned');

  const release = await control('release-preview');
  assert.equal(release.state, 'reviewed');
  const selectedBeforeRelease = notes.get(selected.id);
  assert.equal((await control('release', release.reviewRevision)).state, 'released');
  assert.equal(notes.get(selected.id), selectedBeforeRelease);
  assert.equal(await outcome(oldAdd.requestId), 'applied');
  assert.equal(await outcome(newAdd.requestId), 'applied');
  assert.equal(await inbox('addAction', newAdd), 'accepted');
  assert.equal((await inspect(directId)).localSaveOperationId, directSave);
  assert.equal((await rpc('changeNoteAction', directInput) as { outcome: string }).outcome, 'saved_locally_pending_sync');
  assert.equal(notes.get(selected.id), selectedBeforeRelease);
  const crossedBack = randomUUID();
  assert.equal(await inbox('changeAction', { requestId: crossedBack, action: { addedBy: newAdd.requestId }, status: 'done' }), 'accepted');
  await drain();
  assert.equal(await outcome(crossedBack), 'needs_attention');
  assert.match(notes.get(selected.id)!, /- \[\/\] Owned handoff/);
  assert.equal((await cli('ownership', 'status', '--project', second.id)).generation, batch.results[0].generation);
  assert.equal((await cli('ownership', 'status', '--project', third.id)).state, 'owned');
  notes.set(third.id, notes.get(third.id)!.replace('Prime shelves', 'Prime cabinet'));
  assert.equal((await rpc('readNextAction', { source, id: third.id }) as { text: string }).text, 'Prime a second coat');
  assert.ok(JSON.stringify(await rpc('readNoteActions', third)).includes('Prime shelves'));
  await host.harness.behavior.runSchedule('production-action-delivery');
  assert.ok(JSON.stringify(await rpc('readNoteActions', third)).includes('Prime cabinet'));
  access = 'temporary';
  assert.equal((await sync(second.id)).reason, 'unavailable');
  assert.ok(JSON.stringify(await rpc('readNoteActions', second)).includes('Measure shelves'));
  access = 'denied';
  assert.equal((await sync(second.id)).reason, 'scope');
  await assert.rejects(rpc('readNoteActions', third), /Could not load actions/);
  const beforeRestartLogs = host.harness.inspection.logEntries;
  await host.harness.lifecycle.dispose();
  db.close();
  db = new Database(file, { fileMustExist: true });
  access = 'temporary';
  host = await makeHost();
  await assert.rejects(rpc('readNoteActions', third), /Could not load actions/);
  access = 'online';
  assert.equal((await sync(second.id)).state, 'owned');
  assert.ok(JSON.stringify(await rpc('readNoteActions', third)).includes('Prime cabinet'));
  assert.deepEqual(db.prepare('SELECT checkpoint FROM gtd_production_owner').get(), oldCheckpoint);
  const logs = JSON.stringify([...beforeRestartLogs, ...host.harness.inspection.logEntries]);
  assert.match(logs, /stage=legacy_todo outcome=blocked reason=binding/);
  assert.match(logs, /stage=sync outcome=held reason=binding/);
  assert.doesNotMatch(logs, /synthetic private|Paint\.md|Fence alternate|Independently edited diary/);
});

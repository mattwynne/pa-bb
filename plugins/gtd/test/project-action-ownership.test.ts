import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { productionActionRegistry } from '../adapters/project-action-registry.ts';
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
  const newline = note.match(/\r?\n/)?.[0] ?? '\n';
  const headings = [...note.matchAll(/^#{1,6} TODO(?=\r?$)/gim)];
  const range = headings.length === 1 && headings[0][0].startsWith('## ') ? headings[0] : undefined;
  const start = range ? range.index + range[0].length + newline.length : note.length;
  const end = /^(?:#|##) /m.exec(note.slice(start))?.index ?? note.length - start;
  const trim = (text: string) => text.replace(/^(?:[ \t]*\r?\n)+|(?:\r?\n[ \t]*)+$/g, '');
  return { section: range ? trim(note.slice(start, start + end)) : '', newline, headings: headings.length, valid: !!range,
    put: (draft: string) => {
      const text = trim(draft.replace(/\r\n?/g, '\n')).replace(/\n/g, newline);
      return range ? note.slice(0, start) + newline + (text ? text + newline + newline : '') + note.slice(start + end)
        : note + (note.endsWith('\n') ? '' : newline) + newline + '## TODO' + newline + newline + text + newline;
    } };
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
  const props = (text: string) => Object.fromEntries([...text.matchAll(/^(id|area|defer-until): (.+)$/gm)].map(m => [m[1], m[2]]));
  const receipts = new Map<string, { path: string; outcome: string; previousHash: string; hash: string }>();
  const dispatched: { path: string; id: string; method: string; expectedHash: string }[] = [];
  let fingerprint = sha('fixture directory'), providerPending = false;
  let fault: 'changed' | 'lose_before' | 'lose_after' | undefined;
  let faultPath = selected.id;
  let replayFault: 'unproved' | 'uncertain' | 'wrong_id' | 'wrong_receipt' | undefined;
  let withheldPath: string | undefined;
  let olderSectionProof = false;
  let alternateObservation: string | undefined;
  let heldLegacy: Promise<void> | undefined;
  let legacyStarted: (() => void) | undefined;
  let fingerprintsRead = 0, inventoryReads = 0, noteReads = 0, scopeReads = 0;
  let access: 'online' | 'temporary' | 'denied' | 'older' = 'online';
  let scopeFingerprint: string | undefined, inventoryIncomplete = false;
  let onScopeGrant: (() => void) | undefined;
  let moveFailure: Error | undefined;
  const moveCalls: unknown[] = [];
  const moveReceipts = new Map<string, {
    vaultId: string; path: string; destination: string; operationId: string; outcome: string; localExpectedHash?: string;
  }>();
  const moveDispatches: { operationId: string; kind: string; path: string; destination: string }[] = [];
  let beforeMoveReceipt: ((id: string) => void) | undefined;
  let duringMove: ((kind: string) => Promise<'lose_before' | 'lose_after' | 'refuse' | undefined>) | undefined;
  let linkedProject: string | undefined;
  let linkedArchived = true;
  let reactivationTime = Date.parse('2026-11-24T20:00:00Z');
  const makeHost = async () => {
    const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: source + '/Life' },
      sdk: { threads: {
        async list({ archived, offset } = {}) { return archived === linkedArchived && !offset && linkedProject ? [{ id: 'linked' } as never] : []; },
        async experimental_listPluginMetadata() {
          return { threads: [{ threadId: 'linked', metadata: { project: { source, id: linkedProject } } }] };
        },
        async getPluginMetadata() { return { project: { source, id: linkedProject! } }; },
        async updatePluginMetadata({ set }) {
          linkedProject = (set?.project as { id: string }).id;
          return { project: { source, id: linkedProject } };
        },
        async archive({ threadId }) {
          assert.equal(threadId, 'linked');
          assert.match(linkedProject!, /\/Done\//);
          linkedArchived = true;
          return { ok: true, archivedThreadIds: [threadId] };
        },
      }, plugins: { async callRpc({ method, input }: any) {
        if (method === 'vaultLocations') return { vaults: [{ id: source, root: 'Life', name: 'Generated' }], incomplete: false };
        if (method === 'vaultDirectoryEvidence') { fingerprintsRead++; return { fingerprint, legacyPending: false }; }
        if (method === 'gtdOwnershipScope') {
          scopeReads++;
          if (access === 'temporary') throw new Error('synthetic private outage');
          if (access === 'older') throw new experimental_PluginRpcCallError({ code: 'unknown_method', message: 'Synthetic older Obsidian' });
          onScopeGrant?.();
          return access === 'denied' ? { state: 'denied' } : { state: 'granted', fingerprint: scopeFingerprint ?? fingerprint };
        }
        if (method === 'gtdOwnershipEvidence') {
          if (moveFailure) throw moveFailure;
          return { fingerprint, pending: providerPending };
        }
        if (method === 'projectMoveEvidence') {
          moveCalls.push(input);
          return { revision: sha('tree'), noteHash: sha(notes.get(input.path)!), noteIdentity: sha('identity'),
            current: sha('current'), projected: input.steps.map((step: unknown) => sha(JSON.stringify(step))),
            ...(input.pair && { affected: true }) };
        }
        if (method === 'moveReceipt') {
          beforeMoveReceipt?.(input.operationId);
          return moveReceipts.get(input.operationId) ?? null;
        }
        if (method === 'movePath' || method === 'replayLocalMutation' && input.type === 'move') {
          const { path, destination, operationId, kind, expectedHash } = input;
          moveDispatches.push({ operationId, kind, path, destination });
          const fault = await duringMove?.(kind);
          if (fault === 'lose_before') throw new Error('synthetic private withheld move dispatch');
          const endpoints = { vaultId: source, path, destination, operationId };
          if (fault === 'refuse') return { ...endpoints, outcome: 'not_moved' };
          assert.equal(moveReceipts.has(operationId), false);
          assert.ok(!notes.has(destination) && !folders.includes(destination));
          if (kind === 'note') {
            assert.equal(sha(notes.get(path)!), expectedHash);
            notes.set(destination, notes.get(path)!);
            notes.delete(path);
          } else {
            const index = folders.indexOf(path);
            assert.notEqual(index, -1);
            folders[index] = destination;
            for (const [child, text] of [...notes]) {
              if (!child.startsWith(path + '/')) continue;
              notes.delete(child);
              notes.set(destination + child.slice(path.length), text);
            }
          }
          const receipt = { ...endpoints, outcome: 'moved_locally_pending_sync',
            ...(expectedHash && { localExpectedHash: expectedHash }) };
          moveReceipts.set(operationId, receipt);
          if (fault === 'lose_after') throw new Error('synthetic private lost move reply');
          return receipt;
        }
        if (method === 'inventoryRevision') return null;
        if (method === 'vaultInventory') {
          inventoryReads++;
          const keep = (path: string) => !input.folders || input.folders.some((folder: string) => path === folder || path.startsWith(folder + '/'));
          return { source: { vaultId: source, name: 'Generated', cloudConnected: false, enabled: true, phase: 'idle', lastSuccess: null, failure: null },
            folders: folders.filter(keep), notes: [...notes].filter(([path]) => keep(path))
              .map(([path, text]) => ({ path, malformed: false, properties: props(text) })), incomplete: inventoryIncomplete };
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
        if (method === 'noteEvidence') {
          const record = receipts.get(input.operationId);
          const proof = { hash: sha(before!), properties: props(before!), receipt: record?.path === input.path ? record?.outcome : null };
          if (!input.requiredSection) return proof;
          if (olderSectionProof && input.allowMissingSection)
            throw new experimental_PluginRpcCallError({ code: 'invalid_input', message: 'Unsupported opt-in' });
          const { section, valid, headings, newline } = windows(before!);
          if (!valid && (!input.allowMissingSection || headings) || section.length > 16000)
            throw new Error('synthetic invalid section');
          return { ...proof, section, ...(input.allowMissingSection && { sectionNewline: newline, ...(!valid && { sectionMissing: true }) }) };
        }
        if (method === 'readNoteSection') return { hash: sha(before!), text: windows(before!).section };
        if (method === 'readSectionTask') {
          const { section } = windows(before!);
          const match = /^(?:[-+*]|\d{1,9}[.)])[ \t]+\[[ /]\][ \t]+(\S[^\r\n]*)/m.exec(section);
          return { text: match?.[1].trimEnd() ?? null };
        }
        if (method === 'writeProperties') {
          assert.equal(sha(before!), input.expectedHash);
          const saved = before!.replace(/^defer-until: .+\n/m, '')
            .replace(/^---\n/, '---\n' + (input.set ? 'defer-until: ' + input.set['defer-until'] + '\n' : ''));
          notes.set(input.path, saved);
          receipts.set(input.operationId, { path: input.path, outcome: 'saved_locally_pending_sync',
            previousHash: input.expectedHash, hash: sha(saved) });
          return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
        }
        if (method === 'writeNoteSection' || method === 'replayLocalMutation') {
          dispatched.push({ path: input.path, id: input.operationId, method, expectedHash: input.expectedHash });
          if (input.path === withheldPath) throw new Error('synthetic private withheld dispatch');
          const replay = input.path === faultPath ? replayFault : undefined;
          if (method === 'replayLocalMutation' && replay === 'unproved') throw new Error('synthetic private replay refusal');
          const failure = input.path === faultPath ? fault : undefined;
          if (failure === 'lose_before') throw new Error('synthetic private failed transport');
          if (failure) fault = undefined;
          if (failure === 'changed') {
            notes.set(input.path, before + 'Independent Obsidian edit.\n');
            return { operationId: input.operationId, outcome: 'not_saved', reason: 'changed' };
          }
          if (method === 'replayLocalMutation' && sha(before!) !== input.expectedHash) {
            if (replay === 'uncertain') return { operationId: input.operationId, outcome: 'uncertain' };
            if (replay === 'wrong_receipt') receipts.set(input.operationId, { path: input.path,
              outcome: 'not_saved', previousHash: sha('unrelated attempt'), hash: sha(before!) });
            return { operationId: replay === 'wrong_id' ? randomUUID() : input.operationId, outcome: 'not_saved', reason: 'changed' };
          }
          assert.equal(sha(before!), input.expectedHash);
          const saved = windows(before!).put(input.text);
          notes.set(input.path, saved);
          receipts.set(input.operationId, { path: input.path, outcome: 'saved_locally_pending_sync',
            previousHash: input.expectedHash, hash: sha(saved) });
          if (failure === 'lose_after') throw new Error('synthetic private lost reply');
          return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
        }
        throw new Error('Unexpected synthetic method ' + method);
      } } },
    });
    await plugin({ ...host.bb, storage: { ...host.bb.storage, database: () => db } }, undefined, () => reactivationTime);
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
  access = 'older';
  assert.equal((await control('activate', confirmed.reviewRevision)).reason, 'unavailable');
  access = 'denied';
  assert.equal((await control('activate', confirmed.reviewRevision)).reason, 'scope');
  access = 'online';
  scopeFingerprint = sha('replacement grant');
  assert.equal((await control('activate', confirmed.reviewRevision)).reason, 'scope');
  assert.equal((await status()).state, 'legacy');
  scopeFingerprint = undefined;
  const beforeGrant = notes.get(selected.id)!;
  onScopeGrant = () => notes.set(selected.id, beforeGrant + '\nEdited during access check.\n');
  assert.equal((await control('activate', confirmed.reviewRevision)).reason, 'revision_changed');
  onScopeGrant = undefined;
  notes.set(selected.id, beforeGrant);
  assert.equal((await control('activate', confirmed.reviewRevision)).state, 'owned');
  const savedAccess = () => db.prepare('SELECT fingerprint FROM gtd_production_scope_access WHERE source = ? AND root = ?').get(source, 'Life');
  assert.deepEqual(savedAccess(), { fingerprint });
  assert.equal((await control('activate', confirmed.reviewRevision)).reason, 'active_owner_exists');
  assert.equal((await rpc('readNextAction', { source, id: selected.id }) as { text: string }).text, 'Legacy handoff');

  await t.test('move readiness reads one exact candidate and sanitizes provider refusals', async () => {
    const check = (path = selected.id, status = 'done') => cli('ownership', 'move-readiness', '--project', path, '--status', status);
    const totalChanges = () => db.prepare('SELECT total_changes() AS writes').get();
    const before = totalChanges();
    const dispatchedBefore = dispatched.length;
    const notesBefore = [...notes];
    const destination = projectRoot + '/Done/Paint.md';
    assert.deepEqual(await check(), { state: 'ready', provider: 'ok', companion: 'present' });
    const companion = folders.pop()!;
    assert.equal(companion, selected.id.slice(0, -3));
    assert.deepEqual(await check(), { state: 'ready', provider: 'ok', companion: 'absent' });
    folders.push(companion);
    assert.deepEqual(await check(selected.id, 'active'), { state: 'held', reason: 'already_at_destination' });
    assert.deepEqual(await check(legacy.id), { state: 'held', reason: 'not_owned' });
    assert.deepEqual(await check(selected.id.toLowerCase()), { state: 'held', reason: 'not_owned' });
    assert.equal((await check(selected.id, 'deferred')).reason, 'destination_occupied');
    folders.push(projectRoot + '/Completed');
    assert.equal((await check()).reason, 'status_folder_ambiguous');
    folders.pop();
    folders[2] = projectRoot + '/Completed';
    assert.equal((await check()).state, 'ready');
    folders[2] = projectRoot + '/Done';
    notes.set(projectRoot + '/Done/paint.md', '# Synthetic case variant');
    assert.equal((await check()).reason, 'destination_occupied');
    notes.delete(projectRoot + '/Done/paint.md');
    linkedProject = destination.toLowerCase();
    assert.equal((await check()).reason, 'destination_referenced');
    linkedProject = undefined;
    providerPending = true;
    assert.equal((await check()).reason, 'legacy_pending');
    providerPending = false;
    assert.equal(moveCalls.length, 0);
    moveFailure = new experimental_PluginRpcCallError({ code: 'conflict',
      message: 'GENERATED_PRIVATE_MOVE_EVIDENCE' });
    assert.deepEqual(await check(), { state: 'held', reason: 'conflict' });
    moveFailure = Object.assign(new Error('GENERATED_PRIVATE_MOVE_EVIDENCE'), {
      body: { ok: false, error: { code: 'handler_error', message: 'GENERATED_PRIVATE_MOVE_EVIDENCE' } },
    });
    assert.deepEqual(await check(), { state: 'held', reason: 'unavailable' });
    moveFailure = undefined;
    assert.deepEqual(totalChanges(), before);
    assert.deepEqual([...notes], notesBefore);
    assert.equal(dispatched.length, dispatchedBefore);
    assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /GENERATED_PRIVATE_MOVE_EVIDENCE/);
  });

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
  db.exec(`DROP INDEX gtd_production_owner;
    ALTER TABLE gtd_production_v1_checkpoint RENAME TO gtd_production_owner;
    INSERT INTO gtd_production_owner SELECT 1, checkpoint FROM gtd_production_owners;
    DROP TABLE gtd_production_owners;
    DROP TABLE gtd_production_scope_access;`);
  const oldCheckpoint = db.prepare('SELECT checkpoint FROM gtd_production_owner').get();
  db.close();
  db = new Database(file, { fileMustExist: true });
  access = 'temporary';
  host = await makeHost();
  upgraded = true;
  assert.deepEqual(await status(), pilot);
  assert.deepEqual(actionRows(), originalActions);
  const archivedPilot = () => db.prepare('SELECT checkpoint FROM gtd_production_v1_checkpoint').get();
  assert.deepEqual(archivedPilot(), oldCheckpoint);
  assert.deepEqual(savedAccess(), { fingerprint });
  assert.equal((await list()).actions[0].text, 'Owned handoff [[Contexts/Errands]]');
  access = 'online';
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
  assert.equal(scopeReads - scopeBefore, 0, 'The recent activation grant serves ordinary owned reads');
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
  fault = undefined;
  notes.delete(collision.id);
  inventoryIncomplete = true;
  const beforeHeldAudit = dispatched.length;
  assert.equal((await sync()).reason, 'binding');
  assert.equal(dispatched.length, beforeHeldAudit);
  assert.deepEqual((await status()).pending, heldRequest);
  inventoryIncomplete = false;
  assert.equal((await sync(second.id)).state, 'owned');
  await host.harness.behavior.runSchedule('production-action-delivery');
  assert.equal((await status()).state, 'owned', 'A later page can use a complete audit newer than the confirmed hold');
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
  inventoryIncomplete = true;
  assert.equal((await sync()).reason, 'receipt');
  inventoryIncomplete = false;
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
  providerPending = true;
  const blockedMove = await host.harness.behavior.callAgentTool('gtd_change_project',
    { source, id: selected.id, status: 'done' }, { threadId: 'test' });
  assert.notEqual(typeof blockedMove, 'string');
  if (typeof blockedMove !== 'string') assert.match(JSON.stringify(blockedMove.content), /could not verify settled TODOs/);
  providerPending = false;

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
  inventoryIncomplete = true;
  const beforeReplacement = [inventoryReads, noteReads, dispatched.length];
  assert.equal((await sync()).reason, 'scope');
  assert.deepEqual([inventoryReads, noteReads, dispatched.length], beforeReplacement);
  await assert.rejects(rpc('readNoteActions', selected), /Could not load actions/);
  assert.equal((await rpc('listActions', legacy) as unknown[]).length, 2);
  fingerprint = saved;
  inventoryIncomplete = false;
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
  const schedule = () => host.harness.behavior.runSchedule('production-action-delivery');
  const scheduledInventory = inventoryReads;
  notes.set(third.id, notes.get(third.id)!.replace('Prime shelves', 'Prime cabinet'));
  assert.equal((await rpc('readNextAction', { source, id: third.id }) as { text: string }).text, 'Prime a second coat');
  assert.ok(JSON.stringify(await rpc('readNoteActions', third)).includes('Prime shelves'));
  await schedule();
  assert.ok(JSON.stringify(await rpc('readNoteActions', third)).includes('Prime cabinet'));
  await schedule();
  assert.equal(inventoryReads, scheduledInventory, 'Scheduled pages reuse a recent complete audit');
  const now = performance.now.bind(performance);
  const later = t.mock.method(performance, 'now', () => now() + 5 * 60_000 + 1);
  try { await schedule(); }
  finally { later.mock.restore(); }
  assert.equal(inventoryReads, scheduledInventory + 1, 'Scheduled audits refresh after the freshness window');
  inventoryIncomplete = true;
  const beforeIncompleteAudit = inventoryReads;
  assert.equal((await sync(second.id)).reason, 'inventory');
  const queued = { requestId: randomUUID(), target: third, text: 'Resume while catalog is incomplete' };
  withheldPath = third.id;
  assert.equal(await inbox('addAction', queued), 'accepted');
  await drain();
  const queuedStatus = () => cli('ownership', 'status', '--project', third.id);
  const queuedAttempt = (await queuedStatus()).pending.saveOperationId;
  withheldPath = undefined;
  notes.set(second.id, notes.get(second.id)!.replace('Measure shelves', 'Measure cabinet'));
  await schedule();
  assert.equal(inventoryReads - beforeIncompleteAudit, 2, 'Explicit sync and the next scheduled page both try an incomplete audit');
  assert.equal(await outcome(queued.requestId), 'pending', 'Delivery completion is still reflected through the Inbox Zero queue');
  assert.equal((await queuedStatus()).pending, null);
  assert.equal((await queuedStatus()).reason, 'inventory');
  assert.ok(receipts.has(queuedAttempt));
  assert.ok(JSON.stringify(await rpc('readNoteActions', second)).includes('Measure cabinet'));
  await drain();
  assert.equal(await outcome(queued.requestId), 'applied');
  inventoryIncomplete = false;
  assert.equal((await sync(second.id)).state, 'owned');
  access = 'temporary';
  assert.equal((await sync(second.id)).reason, 'unavailable');
  assert.ok(JSON.stringify(await rpc('readNoteActions', second)).includes('Measure cabinet'));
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
  assert.deepEqual(archivedPilot(), oldCheckpoint);
  const logs = JSON.stringify([...beforeRestartLogs, ...host.harness.inspection.logEntries]);
  assert.match(logs, /stage=legacy_todo outcome=blocked reason=binding/);
  assert.match(logs, /stage=sync outcome=held reason=binding/);
  assert.doesNotMatch(logs, /synthetic private|Paint\.md|Fence alternate|Independently edited diary/);

  await t.test('the ordinary move plan fences both endpoints through a lost reply and cold reopen', async t => {
    const original = { ...selected, id: projectRoot + '/Active/Move checkpoint.md' };
    const destination = { ...original, id: projectRoot + '/Done/Move checkpoint.md' };
    const originalStem = original.id.slice(0, -3);
    const destinationStem = destination.id.slice(0, -3);
    const originalText = `---
id: project-${randomUUID()}
---

## TODO

- [ ] Keep the action
`;
    notes.set(original.id, originalText);
    folders.push(originalStem);
    notes.set(originalStem + '/Support.md', '# Generated companion');
    const legacyAddition = { requestId: randomUUID(), target: original, text: 'Legacy path-only dependency' };
    assert.equal(await inbox('addAction', legacyAddition), 'accepted');
    await drain();
    assert.equal(await outcome(legacyAddition.requestId), 'applied');
    const ownership = (verb: string, path = original.id, revision?: string) =>
      cli('ownership', verb, '--project', path, ...(revision ? ['--revision', revision] : []));
    const preview = await ownership('preview');
    const activated = await ownership('activate', original.id, preview.reviewRevision);
    assert.equal(activated.state, 'owned');
    const tool = async (name: string, input: Record<string, unknown>) => {
      const reply = await host.harness.behavior.callAgentTool(name, input, { threadId: 'test' });
      assert.notEqual(typeof reply, 'string');
      if (typeof reply === 'string') throw new Error(reply);
      assert.notEqual(reply.isError, true, JSON.stringify(reply));
      return JSON.parse((reply.content[0] as { text: string }).text);
    };
    const write = (target = original, operationId = randomUUID()) =>
      rpc('changeNoteAction', { ...target, operationId, change: { operation: 'add', text: 'Preserve original request' } });
    const added = randomUUID();
    const ready = () => cli('ownership', 'move-readiness', '--project', original.id, '--status', 'done');
    withheldPath = original.id;
    try {
      assert.equal((await write(original, added) as { outcome: string }).outcome, 'uncertain');
      assert.equal((await ready()).reason, 'pending');
      assert.equal(moveDispatches.length, 0);
    } finally { withheldPath = undefined; }
    assert.equal((await sync(original.id)).state, 'owned');
    const addition = { requestId: randomUUID(), target: original, text: 'Approved generated follow-up' };
    assert.equal(await inbox('addAction', addition), 'accepted');
    await drain();
    assert.equal(await outcome(addition.requestId), 'applied');
    const follow = { requestId: randomUUID(), action: { addedBy: addition.requestId }, status: 'done' };
    const commitState = () => inbox('mutationCommitState', { requestId: follow.requestId });
    const followAdmission = () => db.prepare('SELECT scope, waiting_for_move, prepared FROM gtd_mutations WHERE request_id = ?')
      .get(follow.requestId);
    const rows = () => db.prepare('SELECT id, title, status FROM gtd_production_action_rows WHERE owner_id = ? ORDER BY id')
      .all(activated.generation);
    const before = rows();
    const note = notes.get(original.id)!;
    const requests = () => db.prepare('SELECT * FROM gtd_production_requests WHERE generation = ? ORDER BY id')
      .all(activated.generation);
    const savedRequests = requests();
    const checkpoint = () => productionActionRegistry(db).generation(activated.generation);
    const retired = { ...checkpoint()!, active: false, path: destination.id, projectId: 'project-' + randomUUID(), generation: randomUUID() };
    productionActionRegistry(db).put({ ...retired, generation: randomUUID() });
    productionActionRegistry(db).put(retired);
    assert.equal((await ownership('status', destination.id)).generation, retired.generation);
    assert.equal((await ready()).state, 'ready');
    const prepared = await tool('gtd_prepare_project_change', { source, id: original.id, status: 'done', expectedHash: sha(note) });

    let dispatchEntered!: () => void;
    const entered = new Promise<void>(resolve => { dispatchEntered = resolve; });
    let releaseDispatch!: () => void;
    const release = new Promise<void>(resolve => { releaseDispatch = resolve; });
    duringMove = async kind => {
      assert.equal(kind, 'note');
      const plan = JSON.parse((db.prepare('SELECT plan FROM project_change_plans WHERE id = ?')
        .get(prepared.planId) as { plan: string }).plan);
      assert.equal(plan.ownedGeneration, activated.generation);
      assert.equal(plan.noteAttempted, true);
      assert.equal(checkpoint()?.move?.planId, prepared.planId);
      assert.equal(checkpoint()?.move?.destination, destination.id);
      dispatchEntered();
      await release;
      return 'lose_after';
    };
    const moving = tool('gtd_apply_project_change', { planId: prepared.planId });
    await entered;
    const todoDispatches = dispatched.length;
    try {
      assert.equal((await write() as { outcome: string }).outcome, 'not_saved');
      assert.equal((await write(destination) as { outcome: string }).outcome, 'not_saved');
      assert.equal(await inbox('addAction', { requestId: randomUUID(), target: destination, text: 'Blocked during move' }), 'rejected');
      assert.equal(await inbox('changeAction', { ...follow, requestId: randomUUID(),
        action: { target: original, text: addition.text } }), 'rejected');
      assert.equal(await inbox('changeAction', { ...follow, requestId: randomUUID(),
        action: { addedBy: legacyAddition.requestId } }), 'rejected');
      assert.equal(await host.harness.behavior.callRpc('changeAction', follow,
        { experimental_caller: { kind: 'plugin', pluginId: 'unrelated' } }), 'rejected');
      assert.equal(await inbox('changeAction', follow), 'accepted');
      await drain();
      assert.equal(await outcome(follow.requestId), 'pending');
      assert.equal(await commitState(), 'not_found');
      assert.equal(dispatched.length, todoDispatches);
      assert.deepEqual(followAdmission(), { scope: 'production:' + activated.generation,
        waiting_for_move: prepared.planId, prepared: null });
      assert.equal((await ready()).reason, 'pending');
    } finally { releaseDispatch(); }
    const partial = await moving;
    assert.equal(partial.moveOutcome, 'project_move_partial');
    assert.equal(moveDispatches.length, 1);
    duringMove = undefined;
    assert.equal(notes.get(destination.id), note);

    await host.harness.lifecycle.dispose();
    db.close();
    db = new Database(file, { fileMustExist: true });
    host = await makeHost();
    assert.equal((await ownership('status')).move.planId, prepared.planId);
    assert.equal(await inbox('changeAction', follow), 'accepted');
    await drain();
    assert.equal(await outcome(follow.requestId), 'pending');
    assert.equal(await commitState(), 'not_found');
    assert.equal(dispatched.length, todoDispatches);
    assert.equal((await sync(original.id)).reason, 'pending');
    assert.equal((await write() as { outcome: string }).outcome, 'not_saved');
    assert.equal((await write(destination) as { outcome: string }).outcome, 'not_saved');
    assert.equal((await tool('gtd_check_project_change', { planId: prepared.planId })).moveOutcome, 'project_move_partial');

    const finish = () => tool('gtd_check_project_change', { planId: prepared.planId, finishLinks: true });
    notes.set(projectRoot + '/Duplicate move ID.md', note);
    assert.equal((await finish()).moveOutcome, 'project_move_partial');
    notes.delete(projectRoot + '/Duplicate move ID.md');
    notes.set(destination.id, note.replace(/id: project-.+/, 'id: project-' + randomUUID()));
    assert.equal((await finish()).moveOutcome, 'project_move_partial');
    assert.equal(moveDispatches.length, 1, 'An incompatible owner must not trigger the folder operation');
    notes.set(destination.id, note + '\n## Journal\n\nUnrelated link repair.\n');
    assert.equal((await finish()).state, 'links_verified');
    assert.deepEqual(moveDispatches.map(step => step.operationId), [prepared.planId, partial.folderOperationId]);
    assert.equal(notes.has(original.id), false);
    assert.equal(notes.get(destinationStem + '/Support.md'), '# Generated companion');
    const after = await ownership('status', destination.id);
    assert.equal(after.generation, activated.generation);
    assert.equal(after.projectId, activated.projectId);
    assert.equal(after.baselineHash, sha(notes.get(destination.id)!));
    assert.equal(checkpoint()?.move, undefined);
    assert.equal(productionActionRegistry(db).activePath(source, original.id.toLowerCase()), undefined);
    assert.deepEqual(rows(), before);
    assert.deepEqual(requests(), savedRequests);
    assert.equal((await write(original, added) as { outcome: string }).outcome, 'saved_locally_pending_sync');
    assert.equal((await sync(destination.id)).generation, activated.generation);
    assert.equal(dispatched.length, todoDispatches);
    assert.equal(db.prepare('SELECT target FROM gtd_mutations WHERE request_id = ?').pluck().get(follow.requestId),
      JSON.stringify([source, destination.id]));
    assert.equal((await cli('ownership', 'move-readiness', '--project', destination.id, '--status', 'active')).reason, 'legacy_pending');

    faultPath = destination.id;
    fault = 'lose_after';
    await drain();
    assert.equal(await commitState(), 'committed');
    assert.equal(await outcome(follow.requestId), 'pending');
    assert.match(notes.get(destination.id)!, /- \[x\] Approved generated follow-up/);
    await drain();
    assert.equal(await outcome(follow.requestId), 'applied');
    assert.equal(await inbox('changeAction', follow), 'accepted');
    await drain();
    assert.equal(dispatched.length, todoDispatches + 1);
    const completed = rows();
    const followActionId = db.prepare('SELECT action_id FROM gtd_production_requests WHERE id = ?').pluck().get('plugin:' + addition.requestId);
    assert.deepEqual(completed, (before as { id: string; title: string; status: string }[]).map(row =>
      row.id === followActionId ? { ...row, status: 'done' } : row));
    assert.equal((notes.get(destination.id)!.match(/Approved generated follow-up/g) ?? []).length, 1);
    faultPath = selected.id;
    await t.test('a native refusal restores the same owner after checked nonpublication', async () => {
      const checked = () => tool('gtd_change_project', { source, id: destination.id, status: 'active' });
      const count = moveDispatches.length;
      duringMove = async () => 'refuse';
      try { assert.equal((await checked()).moveOutcome, 'not_moved'); }
      finally { duringMove = undefined; }
      assert.equal(moveDispatches.length - count, 1);
      assert.equal(checkpoint()?.path, destination.id);
      assert.equal(checkpoint()?.move, undefined);
      assert.deepEqual(rows(), completed);
    });

    await t.test('an absent folder receipt after dispatch holds both paths and does not replay the folder', async () => {
      const other = { ...original, id: projectRoot + '/Active/Uncertain folder.md' };
      const otherDone = { ...other, id: projectRoot + '/Done/Uncertain folder.md' };
      notes.set(other.id, originalText.replace(/id: project-.+/, 'id: project-' + randomUUID()));
      folders.push(other.id.slice(0, -3));
      const { reviewRevision } = await ownership('preview', other.id);
      assert.equal((await ownership('activate', other.id, reviewRevision)).state, 'owned');
      const count = moveDispatches.length;
      duringMove = async kind => kind === 'folder' ? 'lose_before' : undefined;
      let incomplete;
      try { incomplete = await tool('gtd_change_project', { source, id: other.id, status: 'done' }); }
      finally { duringMove = undefined; }
      assert.equal(incomplete.moveOutcome, 'project_move_partial');
      assert.equal((await tool('gtd_check_project_change', { planId: incomplete.planId, finishLinks: true })).moveOutcome, 'project_move_partial');
      assert.equal(moveDispatches.length - count, 2);
      assert.equal((await ownership('status', other.id)).move.planId, incomplete.planId);
      assert.equal((await write(other) as { outcome: string }).outcome, 'not_saved');
      assert.equal((await write(otherDone) as { outcome: string }).outcome, 'not_saved');
    });

    await t.test('the ordinary deferral and due reactivation preserve the moved owner', async () => {
      const deferral = await tool('gtd_defer_project', { id: destination.id, deferUntil: '2026-11-25' });
      assert.equal(deferral.state, 'deferred', JSON.stringify(deferral));
      assert.equal(deferral.dateVerified, true);
      assert.equal(checkpoint()?.path, deferral.id);
      assert.match(notes.get(deferral.id)!, /defer-until: 2026-11-25/);
      assert.deepEqual(rows(), completed);
      const rename = await rpc('changeProject', { source, id: deferral.id, change: { kind: 'rename', name: 'Renamed checkpoint' } }) as {
        state: string; id: string;
      };
      assert.equal(rename.state, 'renamed', JSON.stringify(rename));
      assert.equal(checkpoint()?.path, rename.id);
      await host.harness.behavior.setSettings({ automaticReactivation: true });
      await host.harness.behavior.runSchedule('project-reactivation');
      assert.equal(checkpoint()?.path, rename.id);
      reactivationTime = Date.parse('2026-11-25T20:00:00Z');
      await host.harness.behavior.runSchedule('project-reactivation');
      const active = projectRoot + '/Active/Renamed checkpoint.md';
      assert.equal(checkpoint()?.path, active);
      assert.doesNotMatch(notes.get(active)!, /defer-until:/);
      assert.equal(checkpoint()?.baseline.hash, sha(notes.get(active)!));
      assert.deepEqual(rows(), completed);
      await host.harness.behavior.setSettings({ automaticReactivation: false });
    });

    await t.test('recovery rechecks the destination stem before the first native dispatch', async () => {
      const pending = { ...original, id: projectRoot + '/Active/Before first dispatch.md' };
      const blocked = pending.id.replace('/Active/', '/Done/');
      const text = originalText.replace(/id: project-.+/, 'id: project-' + randomUUID());
      notes.set(pending.id, text);
      const { reviewRevision } = await ownership('preview', pending.id);
      const imported = await ownership('activate', pending.id, reviewRevision);
      assert.equal(imported.state, 'owned');
      const plan = await tool('gtd_prepare_project_change', { source, id: pending.id, status: 'done', expectedHash: sha(text) });
      const count = moveDispatches.length;
      beforeMoveReceipt = id => {
        if (id !== plan.planId) return;
        beforeMoveReceipt = undefined;
        throw new Error('synthetic interruption after journaling');
      };
      assert.equal((await tool('gtd_apply_project_change', { planId: plan.planId })).state, 'move_not_verified');
      assert.equal(moveDispatches.length, count);
      const journal = JSON.parse((db.prepare('SELECT plan FROM project_change_plans WHERE id = ?')
        .get(plan.planId) as { plan: string }).plan);
      assert.equal(journal.ownedGeneration, imported.generation);
      assert.equal(journal.noteAttempted, undefined);
      await host.harness.lifecycle.dispose();
      db.close();
      folders.push(blocked.slice(0, -3));
      const occupant = blocked.slice(0, -3) + '/Occupant.md';
      notes.set(occupant, '# Unrelated companion');
      db = new Database(file, { fileMustExist: true });
      host = await makeHost();
      const recover = () => tool('gtd_check_project_change', { planId: plan.planId, finishLinks: true });
      assert.equal((await recover()).state, 'move_not_verified');
      assert.equal(moveDispatches.length, count);
      assert.equal(notes.get(pending.id), text);
      assert.equal(notes.has(blocked), false);
      assert.equal(notes.get(occupant), '# Unrelated companion');
      notes.delete(occupant);
      folders.splice(folders.indexOf(blocked.slice(0, -3)), 1);
      assert.equal((await recover()).state, 'links_verified');
      assert.equal(moveDispatches.length, count + 1);
    });

    await t.test('owned Panel Done relinks the captured conversation before archiving it', async () => {
      const path = projectRoot + '/Active/Owned Panel.md';
      const done = path.replace('/Active/', '/Done/');
      notes.set(path, originalText.replace(/id: project-.+/, 'id: project-' + randomUUID()));
      const { reviewRevision } = await ownership('preview', path);
      const imported = await ownership('activate', path, reviewRevision);
      assert.equal(imported.state, 'owned');
      linkedProject = path;
      linkedArchived = false;
      try {
        const result = await rpc('changeProject', { source, id: path, change: { kind: 'done' } });
        assert.equal((result as { state: string }).state, 'done', JSON.stringify(result));
        assert.equal(linkedProject, done);
        assert.equal(linkedArchived, true);
        assert.equal((await ownership('status', done)).generation, imported.generation);
      } finally {
        linkedProject = undefined;
        linkedArchived = true;
      }
    });

    assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /synthetic private|Move checkpoint/);
  });

  await t.test('checked import accepts exact Project landing notes in every status', async () => {
    folders.push(projectRoot + '/Someday', projectRoot + '/Completed');
    const entries = [
      ['Deferred/Due import.md', 'deferred'],
      ['Someday/Someday import.md', 'someday'],
      ['Done/Done import.md', 'done'],
      ['Completed/Completed import.md', 'done'],
    ] as const;
    const keptLegacy = projectRoot + '/Deferred/Unowned import.md';
    const support = projectRoot + '/Deferred/Due import/Support.md';
    const area = 'Life/Areas/Fake Project.md';
    const note = (date?: string) => `---
id: project-${randomUUID()}
${date ? 'defer-until: ' + date + '\n' : ''}status: active
---

## TODO

- [ ] Keep import task
`;
    for (const [path, status] of entries)
      notes.set(projectRoot + '/' + path, note(status === 'deferred' ? '2026-11-26' : undefined));
    folders.push(projectRoot + '/Deferred/Due import');
    for (const path of [keptLegacy, support, area]) notes.set(path, note(path === keptLegacy ? '2026-11-27' : undefined));

    const select = (verb: string, path: string, revision?: string) => cli('ownership', verb, '--project', path,
      ...(revision ? ['--revision', revision] : []));
    assert.equal((await select('preview', support)).state, 'held');
    assert.equal((await select('preview', area)).state, 'held');
    const imported = [];
    for (const [relative, status] of entries) {
      const path = projectRoot + '/' + relative;
      const reviewed = await select('preview', path);
      assert.equal(reviewed.state, 'reviewed', JSON.stringify(reviewed));
      const owned = await select('activate', path, reviewed.reviewRevision);
      assert.equal(owned.state, 'owned');
      const listed = await cli('projects', '--status', status, '--json');
      assert.equal(listed.projects.find((project: { id: string }) => project.id === path)?.status, status);
      imported.push(owned);
    }

    const prior = imported[0];
    const actionId = db.prepare('SELECT id FROM gtd_production_action_rows WHERE owner_id = ?').pluck().get(prior.generation);
    assert.ok(actionId);
    const archived = imported[2];
    const archivedNote = notes.get(archived.path)!;
    const archivedRows = () => db.prepare('SELECT id, title, status, present FROM gtd_production_action_rows WHERE owner_id = ?')
      .all(archived.generation);
    const importedRows = archivedRows();
    notes.set(archived.path, archivedNote.replace('- [ ] Keep import task\n', ''));
    assert.equal((await select('sync', archived.path)).reason, 'observation');
    assert.deepEqual(archivedRows(), importedRows);
    notes.set(archived.path, archivedNote);
    const written = await rpc('changeNoteAction', { ...selected, id: archived.path, operationId: randomUUID(),
      change: { operation: 'add', text: 'Update through GTD' } });
    assert.equal((written as { outcome: string }).outcome, 'saved_locally_pending_sync');
    assert.match(notes.get(archived.path)!, /- \[ \] Update through GTD/);
    await host.harness.behavior.setSettings({ automaticReactivation: true });
    reactivationTime = Date.parse('2026-11-26T20:00:00Z');
    await host.harness.behavior.runSchedule('project-reactivation');
    const active = projectRoot + '/Active/Due import.md';
    const moved = await select('status', active);
    assert.equal(moved.generation, prior.generation);
    assert.equal(moved.projectId, prior.projectId);
    assert.equal(db.prepare('SELECT id FROM gtd_production_action_rows WHERE owner_id = ?').pluck().get(prior.generation), actionId);
    assert.equal(notes.has(prior.path), false);
    assert.equal(notes.has(active.slice(0, -3) + '/Support.md'), true);
    assert.doesNotMatch(notes.get(active)!, /defer-until:/);
    const listed = await cli('projects', '--status', 'active', '--json');
    assert.equal(listed.projects.find((project: { id: string }) => project.id === active)?.status, 'active');
    assert.match(notes.get(keptLegacy)!, /defer-until: 2026-11-27/);
    assert.equal((await select('status', keptLegacy)).reason, 'binding');
    assert.equal((await cli('actions', 'list', '--kind', 'project', '--source', source, '--id', keptLegacy, '--json')).version,
      sha(notes.get(keptLegacy)!));
    await host.harness.behavior.setSettings({ automaticReactivation: false });
  });

  await t.test('sectioned and absent TODOs deliver changes under checked ownership', async t => {
    const sectioned = { ...selected, id: projectRoot + '/Active/Sectioned.md' };
    const absent = { ...selected, id: projectRoot + '/Absent.md' };
    const wrongLevel = { ...selected, id: projectRoot + '/Wrong level.md' };
    const partial = { ...selected, id: projectRoot + '/Partial.md' };
    const unproved = { ...selected, id: projectRoot + '/Unproved.md' };
    const note = (body: string) => (`---\nid: project-${randomUUID()}\n---\n\n` + body).replaceAll('\n', '\r\n');
    const original = note('## TODO\n\nPreparation prose.\n\n### Work\n\n- [X] Group\n  * [ ] Nested child\n\n' +
      '1. [ ] Top action\n\n* [?] Legacy marker\n\n- [ ] Parent to remove\n\n## Journal\n\nKeep this paragraph.\n');
    const absentBefore = note('## Journal\n\n- [ ] Journal checklist\n');
    notes.set(sectioned.id, original);
    notes.set(absent.id, absentBefore);
    notes.set(wrongLevel.id, note('### TODO\n'));
    notes.set(partial.id, note('## TODO\n\n' + 'p'.repeat(16001)));
    notes.set(unproved.id, note('## TODO\n\n- [ ] Clearly visible\n\n%%\n- [ ] Hidden action\n%%\n'));
    const preview = async (id: string) => cli('ownership', 'preview', '--project', id);
    const activate = async (id: string) => {
      const { reviewRevision } = await preview(id);
      assert.ok(reviewRevision);
      assert.equal((await cli('ownership', 'activate', '--project', id, '--revision', reviewRevision)).state, 'owned');
    };
    olderSectionProof = true;
    assert.equal((await preview(sectioned.id)).state, 'reviewed');
    assert.equal((await preview(absent.id)).state, 'held');
    olderSectionProof = false;
    for (const item of [wrongLevel, partial, unproved]) assert.equal((await preview(item.id)).state, 'held');
    await activate(sectioned.id);
    await activate(absent.id);
    const read = (target = sectioned) => rpc('readNoteActions', target) as Promise<{
      version: string; actions: { line: number; text: string; status: string }[];
    }>;
    const send = (target = sectioned, ...args: string[]) =>
      cli('actions', args[0], '--kind', 'project', '--source', source, '--id', target.id, ...args.slice(1), '--json');
    const owner = (id: string) => productionActionRegistry(db).activePath(source, id.toLowerCase())!;
    const liveIds = (id: string) => db.prepare('SELECT id FROM gtd_production_action_rows WHERE owner_id = ? AND present = 1 ORDER BY id')
      .pluck().all(owner(id).generation);
    const requestState = (operationId: string) => db.prepare('SELECT state FROM gtd_production_requests WHERE id = ?')
      .pluck().get('direct:' + operationId);
    const next = () => rpc('readNextAction', { source, id: sectioned.id });
    assert.deepEqual(await next(), { text: 'Top action' });
    const listed = await read();
    assert.equal(listed.actions.find(action => action.text === 'Nested child')?.line, 6);
    const deleted = () => send(sectioned, 'delete', '--line', '5', '--version', listed.version);
    const beforeDelete = dispatched.length;
    assert.equal((await deleted()).reason, 'nested_actions');
    assert.equal(dispatched.length, beforeDelete);

    const top = listed.actions.find(action => action.text === 'Top action')!;
    faultPath = sectioned.id;
    fault = 'lose_before';
    const completion = await send(sectioned, 'edit', '--line', String(top.line), '--version', listed.version, '--status', 'done');
    assert.equal(completion.outcome, 'uncertain');
    const firstAttempt = dispatched.at(-1)!;
    const laterLayout = original.replace('Preparation prose.', 'Edited independent prose.')
      .replace('1. [ ] Top action\r\n\r\n* [?] Legacy marker', '* [?] Legacy marker\r\n\r\n### Later\r\n\r\n1. [ ] Top action');
    notes.set(sectioned.id, laterLayout);
    fault = undefined;
    assert.equal((await sync(sectioned.id)).state, 'owned');
    assert.deepEqual(dispatched.at(-2), { ...firstAttempt, method: 'replayLocalMutation' });
    assert.notEqual(dispatched.at(-1)!.id, firstAttempt.id);
    const afterCompletion = laterLayout.replace('1. [ ] Top action', '1. [x] Top action');
    assert.equal(notes.get(sectioned.id), afterCompletion);
    assert.deepEqual(await next(), { text: 'Parent to remove' });
    assert.equal((await send(sectioned, 'delete', '--line', '5', '--version', listed.version)).reason, 'changed');
    const afterMove = await read();
    const child = afterMove.actions.find(action => action.text === 'Nested child')!;
    const done = await rpc('changeNoteAction', { ...sectioned, operationId: randomUUID(),
      change: { operation: 'edit', line: child.line, version: afterMove.version, status: 'done' } }) as {
        outcome: string; completionVersion: string; previousStatus?: 'in_progress';
      };
    assert.equal(done.outcome, 'saved_locally_pending_sync');
    assert.equal(notes.get(sectioned.id), afterCompletion.replace('* [ ] Nested child', '* [x] Nested child'));
    assert.deepEqual(await rpc('changeNoteAction', { ...sectioned, operationId: randomUUID(),
      change: { operation: 'undoCompletion', line: child.line, sectionVersion: done.completionVersion } }),
    { outcome: 'saved_locally_pending_sync' });
    assert.equal(notes.get(sectioned.id), afterCompletion);

    const beforeRace = await read();
    const parent = beforeRace.actions.find(action => action.text === 'Parent to remove')!;
    const rows = () => productionActionRegistry(db).activePath(source, sectioned.id.toLowerCase())!.baseline.actions;
    const parentId = rows().find(action => action.title === parent.text)!.id;
    fault = 'lose_before';
    const remove = await send(sectioned, 'delete', '--line', String(parent.line), '--version', beforeRace.version);
    assert.equal(remove.outcome, 'uncertain');
    const concurrent = afterCompletion.replace('- [ ] Parent to remove', '- [ ] Parent to remove\r\n  + [/] Concurrent child');
    notes.set(sectioned.id, concurrent);
    fault = undefined;
    const beforeRaceSync = dispatched.length;
    assert.equal((await sync(sectioned.id)).state, 'owned');
    assert.equal(dispatched.length, beforeRaceSync + 1, 'Only the refused exact replay reached the provider');
    assert.equal(notes.get(sectioned.id), concurrent);
    assert.equal(rows().find(action => action.title === parent.text)!.id, parentId);
    assert.equal(requestState(remove.operationId), 'needs_attention');

    const ambiguous = concurrent.replace('Nested child', 'Renamed child').replace('  + [/] Concurrent child',
      '  + [/] Concurrent child\r\n  + [ ] Additional child');
    notes.set(sectioned.id, ambiguous);
    const beforeAmbiguity = rows();
    assert.equal((await sync(sectioned.id)).reason, 'observation');
    assert.deepEqual(rows(), beforeAmbiguity);
    assert.equal(notes.get(sectioned.id), ambiguous);
    assert.equal((await read(sectioned)).actions.find(action => action.text === 'Nested child')?.status, 'todo');
    const nestedLogs = JSON.stringify(host.harness.inspection.logEntries);
    assert.match(nestedLogs, /stage=sync outcome=needs_attention reason=changed_item/);
    assert.doesNotMatch(nestedLogs, /Concurrent child|Parent to remove|Renamed child/);

    await t.test('a checked absent heading permits the first save and a receipt survives a later heading rename', async () => {
      assert.equal(owner(absent.id).baseline.missing, true);
      const edited = absentBefore.replace('Journal checklist', 'Edited journal checklist');
      notes.set(absent.id, edited);
      assert.equal((await sync(absent.id)).state, 'owned');
      assert.equal(owner(absent.id).baseline.missing, true);
      assert.deepEqual((await read(absent)).actions, []);
      faultPath = absent.id;
      fault = 'lose_after';
      const add = await send(absent, 'add', '--text', 'First action');
      assert.equal(add.outcome, 'uncertain');
      const saved = edited + '\r\n## TODO\r\n\r\n- [ ] First action\r\n';
      assert.equal(notes.get(absent.id), saved);
      const ids = liveIds(absent.id);
      assert.equal(ids.length, 1);
      const renamed = saved.replace('## TODO', '## Tasks');
      notes.set(absent.id, renamed);
      const writes = dispatched.length;
      assert.equal((await sync(absent.id)).reason, 'section');
      assert.equal(dispatched.length, writes);
      assert.equal(notes.get(absent.id), renamed);
      assert.equal(requestState(add.operationId), 'applied');
      assert.equal((await inspect(add.operationId)).status, 'confirmed_local_save');
      assert.equal(owner(absent.id).baseline.missing, undefined);
      assert.deepEqual(liveIds(absent.id), ids);
      notes.set(absent.id, saved);
      assert.equal((await sync(absent.id)).state, 'owned');
      assert.equal((await read(absent)).actions[0].text, 'First action');
      assert.deepEqual(liveIds(absent.id), ids);
    });

    await t.test('a heading first observed from Obsidian is required thereafter', async () => {
      const path = projectRoot + '/Heading from Obsidian.md';
      const without = note('## Journal\n\nJournal prose.\n');
      notes.set(path, without);
      await activate(path);
      const withHeading = without + '\r\n## TODO\r\n\r\n- [ ] New action\r\n';
      notes.set(path, withHeading);
      assert.equal((await sync(path)).state, 'owned');
      const { baseline } = owner(path);
      assert.equal(baseline.missing, undefined);
      const ids = liveIds(path);
      assert.equal(ids.length, 1);
      const removedHeading = withHeading.replace('## TODO\r\n\r\n', '');
      notes.set(path, removedHeading);
      assert.equal((await sync(path)).reason, 'section');
      assert.deepEqual(owner(path).baseline, baseline);
      assert.deepEqual(liveIds(path), ids);
      assert.equal(notes.get(path), removedHeading);
      notes.set(path, withHeading);
      assert.equal((await sync(path)).state, 'owned');
      assert.deepEqual(liveIds(path), ids);
    });

    for (const [fixture, noteEdit] of [
      ['indented text', (text: string) => text.replace('Parent', 'Parent\r\n  Call Bob first')],
      ['nested bullet', (text: string) => text.replace('Parent', 'Parent\r\n  + Details')],
      ['rename', (text: string) => text.replace('Parent', 'Renamed')],
      ['independent prose', (text: string) => text.replace('Journal prose.', 'Edited journal prose.')],
    ] as const) {
      await t.test('pending delete with ' + fixture, async () => {
        const target = { ...selected, id: projectRoot + '/Delete with ' + fixture + '.md' };
        const before = note('## TODO\n\n- [ ] Parent\n- [ ] Other\n\n## Journal\n\nJournal prose.\n');
        notes.set(target.id, before);
        await activate(target.id);
        const [parent, other] = owner(target.id).baseline.actions;
        const listed = await read(target);
        faultPath = target.id;
        fault = 'lose_before';
        const deletion = await send(target, 'delete', '--line', String(listed.actions[0].line), '--version', listed.version);
        assert.equal(deletion.outcome, 'uncertain');
        assert.equal(requestState(deletion.operationId), 'pending');
        assert.deepEqual(liveIds(target.id), [other.id]);
        const edited = noteEdit(before);
        notes.set(target.id, edited);
        fault = undefined;
        const writes = dispatched.length;

        if (fixture === 'rename') {
          assert.equal((await sync(target.id)).reason, 'observation');
          assert.equal(dispatched.length, writes + 1);
          assert.equal(notes.get(target.id), edited);
          assert.equal(requestState(deletion.operationId), 'pending');
          assert.deepEqual(owner(target.id).baseline.actions.map(action => action.id), [parent.id, other.id]);
          notes.set(target.id, before);
        }
        assert.equal((await sync(target.id)).state, 'owned');
        if (fixture === 'indented text' || fixture === 'nested bullet') {
          assert.equal(dispatched.length, writes + 1, 'Only the original CAS replay reached the provider');
          assert.equal(notes.get(target.id), edited);
          assert.equal(requestState(deletion.operationId), 'needs_attention');
          assert.deepEqual(liveIds(target.id), [parent.id, other.id].sort());
          assert.deepEqual(owner(target.id).baseline.actions.map(action => action.id), [parent.id, other.id]);
          assert.equal((await sync(target.id)).state, 'owned');
          assert.equal(dispatched.length, writes + 1);
          assert.equal(requestState(deletion.operationId), 'needs_attention');
          assert.equal(notes.get(target.id), edited);
        } else {
          assert.equal(notes.get(target.id), (fixture === 'rename' ? before : edited).replace('- [ ] Parent\r\n', ''));
          assert.equal(requestState(deletion.operationId), 'applied');
          assert.deepEqual(liveIds(target.id), [other.id]);
        }
      });
    }
  });
});

test('pilot migration preserves denials and archives the original checkpoint', () => {
  for (const priorDenial of ['pilot hold', 'scope record'] as const) {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE gtd_production_owner (slot INTEGER PRIMARY KEY CHECK(slot = 1), checkpoint TEXT NOT NULL) STRICT;
        CREATE TABLE gtd_production_scope_access (
          source TEXT NOT NULL, root TEXT NOT NULL, fingerprint TEXT, PRIMARY KEY (source, root)
        ) STRICT`);
      const checkpoint = JSON.stringify({ active: true, generation: randomUUID(), source, root: 'Life', path: selected.id,
        projectId, fingerprint: sha('pilot directory'), ...(priorDenial === 'pilot hold' && { hold: 'scope' }) });
      db.prepare('INSERT INTO gtd_production_owner VALUES (1, ?)').run(checkpoint);
      if (priorDenial === 'scope record') db.prepare('INSERT INTO gtd_production_scope_access VALUES (?, ?, NULL)').run(source, 'Life');
      const registry = productionActionRegistry(db);
      assert.equal(registry.hasActive(), true);
      assert.deepEqual(registry.scopeAccess(source, 'Life'), priorDenial === 'scope record' ? { fingerprint: null } : undefined);
      assert.deepEqual(db.prepare('SELECT checkpoint FROM gtd_production_v1_checkpoint').get(), { checkpoint });
    } finally { db.close(); }
  }
});

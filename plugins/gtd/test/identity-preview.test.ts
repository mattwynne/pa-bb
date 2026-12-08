import assert from 'node:assert/strict';
import { posix } from 'node:path';
import test, { type TestContext } from 'node:test';
import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { flowDay } from '../flow-contract.ts';
import { areaPath, digest, identityFixture, nestedPath, projectPath, syntheticDirectory,
  syntheticLocations, syntheticSettings, syntheticSource, unresolved } from './identity-fixture.ts';

const oldPath = projectPath(0);
const operationId = '12345678-1234-4123-8123-123456789abc';
const otherOperationId = '12345678-1234-4123-8123-123456789abd';
const stableProject = 'project_00000000-0000-4000-8000-000000000001';
const stableArea = 'area_00000000-0000-4000-8000-000000000002';
const nestedId = 'area-00000000-0000-4000-8000-000000000003';
const missingHistory = 'Sample/Domains/Previous/Area 8.md';

type InventoryInput = {
  root: string; folders?: string[]; metadataFolders?: string[]; metadataDepth?: number; fields: string[];
};
type InventoryResult = {
  notes: { path: string; malformed: boolean; properties: Record<string, unknown> }[];
  folders: string[]; incomplete: boolean;
};

async function fixture(t: TestContext) {
  const data = identityFixture();
  const calls: string[] = [];
  const controls = {
    incomplete: false, flipInventory: false, inventoryCalls: 0, conflict: false,
    beforeInventory: undefined as undefined | (() => Promise<void>),
    changeInventory: undefined as undefined | ((inventory: InventoryResult, call: number) => void),
    noteRead: undefined as undefined | ((path: string, read: number) => void),
    receipts: new Map<string, Record<string, unknown>>(), directoryMissing: false, threadChange: false,
    providerPending: () => false,
  };
  const inventoryRequests: InventoryInput[] = [];
  const noteReads = new Map<string, number>();
  const threads: { threadId: string; archived: boolean; metadata: Record<string, unknown> }[] = [
    { threadId: 'thr_identity_hidden', archived: false, metadata: { project: { source: 'fixture', id: oldPath } } },
    { threadId: 'thr_identity_archived', archived: true, metadata: { area: { source: 'fixture', id: areaPath(8) } } },
  ];
  let referenceReads = 0;
  const host = createFakePluginHost({ pluginId: 'gtd', settings: syntheticSettings, sdk: {
    plugins: { async callRpc({ pluginId, method, input }: any) {
      assert.equal(pluginId, 'obsidian');
      calls.push(method);
      if (method === 'vaultLocations') return syntheticLocations;
      assert.equal(input.vaultId, 'fixture');
      if (method === 'vaultDirectoryEvidence') return controls.directoryMissing ? null :
        { ...syntheticDirectory, legacyPending: controls.providerPending() };
      if (method === 'inventoryRevision') return null;
      if (method === 'vaultInventory') {
        await controls.beforeInventory?.();
        const request: InventoryInput = input;
        inventoryRequests.push(request);
        const within = (path: string, folder: string) => path === folder || path.startsWith(folder + '/');
        const selected = (path: string) => path.startsWith(request.root + '/') &&
          (!request.folders || request.folders.some(folder => within(path, folder)));
        const selectedMetadata = (path: string) => (request.metadataFolders ?? [request.root]).some(folder =>
          within(path, folder) && (!request.metadataDepth || path.slice(folder.length + 1).split('/').length <= request.metadataDepth));
        const notes = [...data.notes].filter(([path]) => selected(path)).map(([path, { properties }]) => ({
          path, malformed: false, properties: selectedMetadata(path)
            ? Object.fromEntries(Object.entries(properties).filter(([key]) => request.fields.includes(key))) : {},
        }));
        const call = ++controls.inventoryCalls;
        if (controls.flipInventory && call === 4) notes.pop();
        const recursivePeopleMetadata = request.folders?.includes(posix.join(request.root, 'People')) &&
          request.fields.length > 0 && request.metadataDepth === undefined;
        const inventory = { incomplete: controls.incomplete || !!recursivePeopleMetadata, notes: call % 2 ? notes.reverse() : notes,
          folders: request.folders?.length === 0 ? [] : [request.root, ...[...data.folders].filter(selected)] };
        controls.changeInventory?.(inventory, call);
        return { source: syntheticSource, ...inventory };
      }
      if (method === 'moveReceipt') {
        assert.equal(input.includeLocalExpectedHash, true);
        return controls.receipts.get(input.operationId) ?? null;
      }
      assert.equal(method, 'noteEvidence');
      assert.equal(input.requireUnconflicted, true);
      const read = (noteReads.get(input.path) ?? 0) + 1;
      noteReads.set(input.path, read);
      controls.noteRead?.(input.path, read);
      if (controls.conflict && input.path === oldPath) {
        throw new experimental_PluginRpcCallError({ code: 'conflict', message: 'private-conflict-sentinel@example.test' });
      }
      return { ...data.notes.get(input.path), receipt: null };
    } },
    threads: {
      async list({ offset, archived, includeHidden } = {}) {
        assert.equal(includeHidden, true);
        if (offset) return [];
        return threads.filter(thread => thread.archived === archived).map(thread => makeThreadResponse({ id: thread.threadId }));
      },
      async experimental_listPluginMetadata({ threadIds }) {
        referenceReads++;
        if (controls.threadChange && referenceReads > 2) return { threads: [] };
        return { threads: threads.filter(thread => threadIds.includes(thread.threadId)) };
      },
    },
  } });
  await plugin(host.bb);
  t.after(() => host.harness.lifecycle.dispose());
  const db = host.bb.storage.database();
  const historyScope = digest(JSON.stringify(['obsidian', syntheticSettings.vaultId, 'Plans', 'Domains']));
  const addHistory = (path: string) => {
    db.prepare('INSERT INTO gtd_flow_area_counts VALUES (?, ?, ?, ?, ?, ?)')
      .run(historyScope, 'actions', flowDay(Date.now()), path, 'Generated history item', '{}');
  };
  for (const path of [areaPath(8), missingHistory]) addHistory(path);
  const run = async (review?: object) => {
    const args = ['cutover', 'identity-preview', '--json', ...(review ? ['--review', JSON.stringify(review)] : [])];
    const result = await host.harness.behavior.runCli(args);
    return { exitCode: result.exitCode, ...JSON.parse(result.stdout!) };
  };
  return { ...data, ...host, calls, controls, db, run, threads, addHistory, inventoryRequests, noteReads };
}

test('reviews all 330 generated notes with stable proposals and exact legacy Area declarations', async t => {
  const f = await fixture(t);
  const result = await f.run();
  assert.equal(result.state, 'reviewed', JSON.stringify(result.findings));
  assert.equal(result.exitCode, 0);
  assert.equal(result.checked, 330);
  assert.equal(result.rows.length, 330);
  assert.equal(result.identityCandidates, 167);
  assert.equal(result.inventory.folderCount, f.folders.size);
  assert.equal(result.replacementEligible, false);
  assert.equal(result.rows.filter((row: any) => row.identity === 'provisional').length, 158);
  assert.equal(result.rows.filter((row: any) => row.target === 'nested_target').length, 5);
  assert.equal(result.assignments.filter((row: any) => row.paths.some((path: string) => path.includes('/Level/'))).length, 7);
  assert.deepEqual(result.assignments[0].paths, [nestedPath(0), areaPath(1)]);
  assert.deepEqual(result.assignments[0].raw, ['[[Domains/Area 0/Level/Target 0|A target]]', areaPath(1)]);
  assert.deepEqual(result.assignments[7], { projectPath: projectPath(7), state: 'partial', raw: unresolved, paths: [],
    members: [{ value: unresolved[0], currentPath: areaPath(1) }, { value: unresolved[1], currentPath: null }] });
  assert.deepEqual(result.findings, [
    ...Array.from({ length: 7 }, (_, i) => ({ reason: 'held_area_assignment', path: projectPath(i) })),
    { reason: 'unresolved_area_assignment', path: projectPath(7) },
    { reason: 'unresolved_history_reference', kind: 'area', id: missingHistory },
  ]);
  assert.deepEqual(result.assignments.slice(8, 11).map((row: any) => [row.state, Object.hasOwn(row, 'raw'), row.raw]), [
    ['unassigned', true, []], ['unassigned', true, null], ['unassigned', false, undefined],
  ]);
  const owner = result.rows.find((row: any) => row.path === oldPath);
  assert.deepEqual(owner.aliases, ['Alternate 0']);
  assert.match(owner.reservedId, /^project-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u);
  for (const row of result.rows.filter((item: any) => item.target === 'nested_target')) {
    assert.equal(row.identity, 'held');
    assert.deepEqual(row.holds, ['nested_target_review']);
    assert.equal(row.reservedId, null);
    assert.equal(row.observedStableId, null);
  }
  assert.deepEqual(f.db.prepare('SELECT count(*) AS count FROM gtd_shadow_identities').get(), { count: 167 });
  assert.equal(owner.observedStableId, null);
  assert.deepEqual(result.references.threads.find((row: any) => row.threadId === 'thr_identity_hidden'), {
    threadId: 'thr_identity_hidden', archived: false, id: oldPath, kind: 'project', currentPath: oldPath,
    observedStableId: null, historicalMapping: null, lineage: 'unknown',
  });
  assert.equal(result.references.history.areas.find((row: any) => row.id === areaPath(8)).currentPath, areaPath(8));
  assert.ok(result.references.history.areas.every((row: any) => row.lineage === 'unknown'));
  assert.deepEqual(result, await f.run());
  assert.ok(f.calls.every(name => ['vaultLocations', 'vaultDirectoryEvidence', 'inventoryRevision', 'vaultInventory', 'noteEvidence'].includes(name)));

  const shadow = await f.harness.behavior.runCli(['cutover', 'preview']);
  assert.equal(JSON.parse(shadow.stdout!).category, 'note_limit');
  const projects = JSON.parse((await f.harness.behavior.runCli(['projects', '--json', '--limit', '20'])).stdout!);
  assert.equal(projects.totalProjects, 155, JSON.stringify(projects));
  const ownerInLegacy = projects.projects.find((row: any) => row.id === oldPath);
  assert.deepEqual(ownerInLegacy.areaIds, [nestedPath(0), areaPath(1)]);
  const unstableInLegacy = projects.projects.find((row: any) => row.id === projectPath(7));
  assert.equal(unstableInLegacy.areaId, undefined);
});

test('reports exact preview-only reassignment and refuses a stale expected declaration', async t => {
  const f = await fixture(t);
  const support = 'Sample/Domains/Folder only/Supporting.md';
  f.put(support, {});
  const areaChoice = { projectPath: projectPath(7), expectedDeclaration: unresolved, targetAreaPath: areaPath(8) };
  const proposed = await f.run({ areaChoice });
  assert.deepEqual(proposed.areaChoice, { ...areaChoice, outcome: 'preview_only' });
  assert.deepEqual(proposed.assignments[7].raw, unresolved);
  assert.deepEqual(proposed.assignments[7].paths, []);
  const reversed = await f.run({ areaChoice: { ...areaChoice, expectedDeclaration: [...unresolved].reverse() } });
  assert.equal(reversed.areaChoice.outcome, 'refused_stale_or_unverified');
  assert.ok(reversed.findings.some((row: any) => row.reason === 'area_choice_refused'));
  for (const path of [nestedPath(0), support]) {
    const exact = { ...areaChoice, targetAreaPath: path };
    const held = await f.run({ areaChoice: exact });
    assert.deepEqual(held.areaChoice, { ...exact, outcome: 'held_nested_target' });
    assert.ok(held.findings.some((row: any) => row.reason === 'area_choice_nested_target'));
    assert.deepEqual(held.rows, proposed.rows);
  }
  assert.ok(proposed.inventory.unmappedNotePaths.includes(support));
  assert.deepEqual(f.db.prepare('SELECT count(*) AS count FROM gtd_shadow_identities').get(), { count: 167 });
});

test('holds ambiguous rows, preserves declared IDs, and leaves folder-only and dependency bindings explicit', async t => {
  const f = await fixture(t);
  f.put(oldPath, { id: stableProject });
  f.put(areaPath(0), { id: stableArea });
  f.put(projectPath(1), { id: 'invalid-id' });
  f.put(projectPath(2), { id: stableArea });
  f.put(projectPath(3), {});
  f.put(projectPath(3).replace('Project', 'PROJECT'), {});
  f.put('Sample/Domains/Folder only/Supporting.md', {});
  const preview = await f.run();
  const row = (path: string) => preview.rows.find((item: any) => item.path === path);
  assert.equal(row(oldPath).observedStableId, stableProject);
  assert.equal(row(oldPath).identity, 'observed');
  assert.equal(row(areaPath(0)).observedStableId, null);
  assert.deepEqual(row(areaPath(0)).holds, ['duplicate_declared_identity']);
  assert.deepEqual(row(projectPath(2)).holds, ['invalid_declared_identity', 'duplicate_declared_identity']);
  assert.equal(row(projectPath(1)).reservedId, null);
  assert.ok(row(projectPath(3)).holds.includes('physical_path_ambiguous'));
  assert.equal(row('Sample/Domains/Folder only/').holds[0], 'folder_binding_unverified');
  f.put(projectPath(2), {});
  assert.equal((await f.run()).rows.find((item: any) => item.path === areaPath(0)).observedStableId, stableArea);
});

test('separates a reused path from exact retained move lineage', async t => {
  const f = await fixture(t);
  const moved = 'Sample/Plans/Done/Project 000.md';
  const prior = f.notes.get(oldPath)!;
  const original = await f.run();
  f.notes.set(moved, prior);
  f.folders.add('Sample/Plans/Done');
  f.put(oldPath, { aliases: ['Alternate 0'] }, 'Generated replacement');
  const moves = [{ kind: 'project', oldPath, operationId, baselineHash: prior.hash }];
  const outcome = (await f.run({ moves })).references.threads.find((item: any) => item.id === oldPath);
  assert.equal(outcome.lineage, 'unknown');
  assert.equal(outcome.currentPath, oldPath);
  const receipt: Record<string, unknown> = { vaultId: 'fixture', operationId, path: oldPath, destination: moved,
    outcome: 'moved_locally_pending_sync', legacy: { expectedHash: prior.hash } };
  f.controls.receipts.set(operationId, receipt);
  const verified = await f.run({ moves });
  const current = verified.rows.find((item: any) => item.path === oldPath);
  assert.notEqual(current.reservedId, original.rows.find((item: any) => item.path === oldPath).reservedId);
  const ref = verified.references.threads.find((item: any) => item.id === oldPath);
  assert.equal(ref.currentPath, oldPath);
  assert.equal(ref.historicalMapping.destinationPath, moved);
  assert.equal(ref.lineage, 'verified_move');
  receipt.outcome = 'uncertain';
  assert.equal((await f.run({ moves })).historicalMoves[0].lineage, 'unknown');
  receipt.outcome = 'moved_locally_pending_sync';
  receipt.localExpectedHash = digest('Different source hash');
  assert.equal((await f.run({ moves })).historicalMoves[0].lineage, 'unknown');
  receipt.localExpectedHash = prior.hash;
  delete receipt.legacy;
  assert.equal((await f.run({ moves })).historicalMoves[0].lineage, 'verified_move');
  f.put(moved, prior.properties, 'Changed destination');
  assert.equal((await f.run({ moves })).historicalMoves[0].lineage, 'unknown');
});

test('requires canonical Area move endpoints and rejects shared destinations', async t => {
  const f = await fixture(t);
  const destination = areaPath(8);
  const baselineHash = f.notes.get(destination)!.hash;
  assert.equal(f.notes.get(nestedPath(0))!.hash, baselineHash);
  const prior = { kind: 'area', oldPath: areaPath(20), operationId, baselineHash };
  const another = { ...prior, oldPath: areaPath(21), operationId: otherOperationId };
  const receipt = (hint: typeof prior, to: string) => f.controls.receipts.set(hint.operationId, {
    vaultId: 'fixture', operationId: hint.operationId, path: hint.oldPath, destination: to,
    outcome: 'moved_locally_pending_sync', localExpectedHash: baselineHash,
  });
  receipt(prior, nestedPath(0));
  assert.equal((await f.run({ moves: [prior] })).historicalMoves[0].lineage, 'unknown');
  const nestedSource = { ...prior, oldPath: nestedPath(0) };
  receipt(nestedSource, destination);
  const callsBefore = f.calls.filter(name => name === 'moveReceipt').length;
  assert.equal((await f.run({ moves: [nestedSource] })).historicalMoves[0].lineage, 'unknown');
  assert.equal(f.calls.filter(name => name === 'moveReceipt').length, callsBefore);

  receipt(prior, destination);
  f.addHistory(prior.oldPath);
  const proven = await f.run({ moves: [prior] });
  assert.equal(proven.references.history.areas.find((row: any) => row.id === prior.oldPath).lineage, 'verified_move');
  assert.ok(!proven.findings.some((row: any) => row.id === prior.oldPath));
  receipt(another, destination);
  const ambiguous = await f.run({ moves: [prior, another] });
  for (const move of ambiguous.historicalMoves) {
    assert.equal(move.destinationPath, null);
    assert.equal(move.conflictingDestinationPath, destination);
    assert.equal(move.lineage, 'unknown');
    assert.ok(ambiguous.findings.some((row: any) => row.path === move.oldPath && row.reason === 'move_destination_ambiguous'));
  }
  assert.ok(ambiguous.findings.some((row: any) => row.id === prior.oldPath && row.reason === 'unresolved_history_reference'));
  f.put(destination.replace('Area', 'AREA'), {});
  assert.equal((await f.run({ moves: [prior] })).historicalMoves[0].lineage, 'unknown');
});

test('reports held and missing references and observes only canonical stable declarations', async t => {
  const f = await fixture(t);
  const support = 'Sample/Domains/Area 0/Level/Other support.md';
  const missing = 'Sample/Plans/Active/Missing.md';
  f.put(support, {});
  f.put(nestedPath(0), { id: nestedId });
  f.put(areaPath(8), { id: stableArea });
  f.put(projectPath(8), { area: [stableArea, areaPath(1)] });
  f.put(projectPath(9), { area: nestedId });
  f.addHistory(nestedPath(0));
  for (const [index, [kind, id]] of ([
    ['project', missing], ['area', nestedPath(0)], ['area', nestedId], ['area', stableArea], ['area', support],
  ] as const).entries()) {
    f.threads.push({ threadId: `thr_ref_${index}`, archived: true, metadata: { [kind]: { source: 'fixture', id } } });
  }
  const report = await f.run();
  const nested = report.rows.find((row: any) => row.path === nestedPath(0));
  assert.equal(nested.declaredId, nestedId);
  assert.equal(nested.observedStableId, null);
  assert.equal(nested.reservedId, null);
  const ref = (index: number) => report.references.threads.find((row: any) => row.threadId === `thr_ref_${index}`);
  assert.equal(ref(0).currentPath, null);
  assert.equal(ref(1).currentPath, nestedPath(0));
  assert.deepEqual(ref(1).holds, ['nested_target_review']);
  assert.equal(ref(2).currentPath, null);
  assert.equal(ref(2).observedStableId, null);
  assert.deepEqual(ref(2).holds, ['declared_identity_unverified']);
  assert.equal(ref(3).currentPath, areaPath(8));
  assert.equal(ref(3).observedStableId, stableArea);
  assert.equal(ref(4).currentPath, support);
  assert.deepEqual(ref(4).holds, ['nested_target_review']);
  for (const [index, reason] of [[0, 'unresolved_thread_reference'], [1, 'held_thread_reference'], [2, 'held_thread_reference'], [4, 'held_thread_reference']] as const) {
    const { threadId, kind, id } = ref(index);
    assert.ok(report.findings.some((row: any) => row.reason === reason && row.threadId === threadId && row.kind === kind && row.id === id));
  }
  assert.ok(report.findings.some((row: any) => row.reason === 'held_history_reference' && row.id === nestedPath(0)));
  assert.ok(!report.findings.some((row: any) => row.threadId === ref(3).threadId));
  assert.deepEqual(report.assignments[8], { projectPath: projectPath(8), raw: [stableArea, areaPath(1)], paths: [],
    state: 'resolved', members: [{ value: stableArea, currentPath: areaPath(8), observedStableId: stableArea },
      { value: areaPath(1), currentPath: areaPath(1) }] });
  assert.equal(report.assignments[9].members[0].observedStableId, undefined);
  const legacy = JSON.parse((await f.harness.behavior.runCli(['projects', '--json', '--limit', '20'])).stdout!);
  assert.equal(legacy.totalProjects, 155, JSON.stringify(legacy));
  assert.equal(legacy.projects.find((row: any) => row.id === projectPath(8)).areaId, undefined);
});

test('reports provider and scoped GTD legacy work before and after the checked scan', async t => {
  const f = await fixture(t);
  const privateRequest = 'fixture-legacy-private-request';
  const insert = f.db.prepare(`INSERT INTO gtd_mutations
    (request_id, caller, command, scope, target, state, prepared, retry_at) VALUES (?, 'fixture', '{}', 'legacy', ?, 'pending', NULL, ?)`);
  insert.run(privateRequest, '["fixture"]', Date.now() + 60_000);
  insert.run('unrelated-request', '["different-vault"]', Date.now() + 60_000);
  let directoryReads = 0;
  f.controls.providerPending = () => ++directoryReads === 1;
  f.controls.beforeInventory = async () => {
    f.db.prepare("UPDATE gtd_mutations SET state = 'needs_attention', prepared = '{}' WHERE request_id = ?").run(privateRequest);
  };
  const report = await f.run();
  assert.equal(report.replacementEligible, false);
  assert.deepEqual(report.legacy, { before: { pending: 1, unresolved: 0 }, after: { pending: 0, unresolved: 1 } });
  assert.deepEqual(report.providerPendingObservations, { before: true, after: false });
  assert.equal(report.providerPending, true);
  assert.deepEqual(report.findings.filter((row: any) => row.reason.includes('legacy')), [
    { reason: 'provider_legacy_pending' }, { reason: 'gtd_legacy_pending' }, { reason: 'gtd_legacy_unresolved' },
  ]);
  assert.doesNotMatch(JSON.stringify(report), /fixture-legacy-private-request|unrelated-request/u);
  const summary = await f.harness.behavior.runCli(['cutover', 'identity-preview']);
  assert.match(summary.stdout!, /167 identity candidates.*10 findings/u);
  assert.doesNotMatch(summary.stdout!, /Sample\/|fixture-legacy-private-request/u);
});

test('checks recursive catalog and direct dependency metadata with the nested vault root sentinel', async t => {
  const f = await fixture(t);
  const deep = ['Sample/People/Support/Detail.md', 'Sample/Contexts/Support/Detail.md'];
  for (const path of deep) f.put(path, { id: stableArea });
  f.put(areaPath(8), { id: stableArea });
  f.put(nestedPath(0), { aliases: ['Nested evidence'] });
  f.put('Sample/People/Person 0.md', { aliases: ['Direct person evidence'] });
  f.put('Sample/Contexts/Context 0.md', { aliases: ['Direct context evidence'] });
  const report = await f.run();
  assert.equal(report.state, 'reviewed', JSON.stringify(report.findings));
  const catalog = { root: 'Sample', folders: ['Sample/Plans', 'Sample/Domains'], fields: ['id', 'area', 'aliases'] };
  const dependencyFolders = ['Sample/People', 'Sample/Contexts'];
  const dependencies = { ...catalog, folders: dependencyFolders, metadataFolders: dependencyFolders, metadataDepth: 1 };
  assert.deepEqual(f.inventoryRequests.map(({ root, folders, fields, metadataFolders, metadataDepth }) => ({
    root, folders, fields, ...(metadataDepth && { metadataFolders, metadataDepth }),
  })), [catalog, dependencies, catalog, dependencies]);
  assert.equal(report.checked, 330);
  assert.equal(report.inventory.noteCount, 332);
  assert.equal(report.inventory.folderCount, f.folders.size);
  assert.equal(report.inventory.dependencyMetadataDepth, 1);
  assert.deepEqual(report.inventory.unmappedNotePaths, [...deep].sort());
  const row = (path: string) => report.rows.find((item: any) => item.path === path);
  assert.equal(row(areaPath(8)).observedStableId, stableArea);
  for (const [path, alias] of [[nestedPath(0), 'Nested evidence'], ['Sample/People/Person 0.md', 'Direct person evidence'],
    ['Sample/Contexts/Context 0.md', 'Direct context evidence']]) {
    assert.deepEqual(row(path).aliases, [alias]);
    assert.equal(f.noteReads.get(path), 2);
  }
  assert.ok(deep.every(path => !f.noteReads.has(path)));
});

test('holds when either required partition is partial on either pass', async t => {
  const f = await fixture(t);
  for (const partialCall of [1, 2, 3, 4]) {
    const initialPass = partialCall <= 2;
    f.controls.inventoryCalls = 0;
    f.noteReads.clear();
    f.controls.changeInventory = (view, call) => {
      if (call === partialCall) view.incomplete = true;
    };
    const result = await f.run();
    assert.equal(result.category, 'partial_inventory');
    assert.equal(result.stage, initialPass ? 'inventory' : 'recheck');
    assert.equal(f.noteReads.size, initialPass ? 0 : 330);
    assert.equal(f.controls.inventoryCalls, partialCall);
    assert.equal(result.rows, undefined);
  }
  assert.deepEqual(f.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'gtd_shadow_%'").all(), []);
});

test('validates each partition before merging and tolerates only the exact root sentinel across partitions', async t => {
  const f = await fixture(t);
  const checks: [string, (view: InventoryResult) => void][] = [
    ['out_of_scope_inventory', view => view.folders.push('Sample/Other')],
    ['out_of_scope_inventory', view => view.folders.push('Sample/Domains')],
    ['out_of_scope_inventory', view => view.notes.push({ path: oldPath, malformed: false, properties: {} })],
    ['duplicate_inventory_entry', view => view.folders.push('Sample')],
    ['duplicate_inventory_entry', view => view.folders.push('Sample/People')],
    ['duplicate_inventory_entry', view => view.notes.push(view.notes[0])],
  ];
  for (const [category, change] of checks) {
    f.controls.inventoryCalls = 0;
    f.controls.changeInventory = (view, call) => {
      if (call === 2) change(view);
    };
    const held = await f.run();
    assert.equal(held.category, category);
    assert.equal(held.checked, 0);
    assert.equal(held.rows, undefined);
  }
  f.controls.inventoryCalls = 0;
  f.controls.changeInventory = (view, call) => {
    if (call === 4) view.folders = view.folders.filter(path => path !== 'Sample');
  };
  assert.equal((await f.run()).category, 'inventory_changed');
});

test('holds stale, conflicted or incomplete evidence and keeps private content out of diagnostics', async t => {
  const f = await fixture(t);
  f.controls.incomplete = true;
  assert.equal((await f.run()).category, 'partial_inventory');
  f.controls.incomplete = false;
  f.controls.flipInventory = true;
  f.controls.inventoryCalls = 0;
  assert.equal((await f.run()).category, 'inventory_changed');
  f.controls.flipInventory = false;
  f.controls.conflict = true;
  const held = await f.run();
  assert.equal(held.category, 'note_evidence_incomplete');
  assert.ok(held.findings.some((row: any) => row.reason === 'note_conflict' && row.path === oldPath));
  assert.equal(held.revision, undefined);
  f.controls.conflict = false;
  let reads = 0;
  f.controls.noteRead = path => {
    if (path === oldPath && ++reads === 2) {
      f.put(path, f.notes.get(path)!.properties, 'Generated concurrent edit');
    }
  };
  const latest = await f.run();
  assert.equal(latest.category, 'note_evidence_changed');
  assert.ok(latest.findings.some((row: any) => row.path === oldPath && row.reason === 'note_changed'));
  assert.deepEqual(f.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'gtd_shadow_%'").all(), []);
  const logs = JSON.stringify(f.harness.inspection.logEntries);
  assert.match(logs, /identity_preview notes held note_evidence_incomplete/u);
  assert.doesNotMatch(logs, /private-conflict-sentinel|Project 000|Alternate 0/u);
});

test('holds changed references and unavailable physical scope', async t => {
  const f = await fixture(t);
  f.controls.directoryMissing = true;
  assert.equal((await f.run()).category, 'physical_scope_unverified');
  f.controls.directoryMissing = false;
  f.controls.threadChange = true;
  assert.equal((await f.run()).category, 'references_changed');
});

test('withholds the report and reservations when GTD selection changes during review', async t => {
  const f = await fixture(t);
  let reads = 0;
  f.controls.beforeInventory = async () => {
    if (++reads === 3) await f.harness.behavior.setSettings({ areasFolder: 'Other' });
  };
  const result = await f.run();
  assert.equal(result.category, 'source_unavailable');
  assert.equal(result.rows, undefined);
  assert.equal(result.revision, undefined);
  assert.deepEqual(f.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'gtd_shadow_%'").all(), []);
});

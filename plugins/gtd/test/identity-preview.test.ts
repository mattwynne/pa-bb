import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { flowDay } from '../flow-contract.ts';
import { areaPath, digest, identityFixture, nestedPath, projectPath, syntheticDirectory,
  syntheticLocations, syntheticSettings, syntheticSource, unresolved } from './identity-fixture.ts';

const oldPath = projectPath(0);
const operationId = '12345678-1234-4123-8123-123456789abc';
const stableProject = 'project_00000000-0000-4000-8000-000000000001';
const stableArea = 'area-00000000-0000-4000-8000-000000000002';

async function fixture(t: TestContext) {
  const data = identityFixture();
  const calls: string[] = [];
  const controls = {
    incomplete: false, flipInventory: false, inventoryCalls: 0, conflict: false,
    beforeInventory: undefined as undefined | (() => Promise<void>),
    noteRead: undefined as undefined | ((path: string, read: number) => void),
    receipt: null as Record<string, unknown> | null, directoryMissing: false, threadChange: false,
  };
  const noteReads = new Map<string, number>();
  const threads = [
    { threadId: 'thr_identity_hidden', metadata: { project: { source: 'fixture', id: oldPath } } },
    { threadId: 'thr_identity_archived', metadata: { area: { source: 'fixture', id: areaPath(8) } } },
  ];
  let referenceReads = 0;
  const host = createFakePluginHost({ pluginId: 'gtd', settings: syntheticSettings, sdk: {
    plugins: { async callRpc({ pluginId, method, input }: any) {
      assert.equal(pluginId, 'obsidian');
      calls.push(method);
      if (method === 'vaultLocations') return syntheticLocations;
      assert.equal(input.vaultId, 'fixture');
      if (method === 'vaultDirectoryEvidence') return controls.directoryMissing ? null : syntheticDirectory;
      if (method === 'inventoryRevision') return null;
      if (method === 'vaultInventory') {
        await controls.beforeInventory?.();
        const selected = (path: string) => path.startsWith(input.root + '/') &&
          (!input.folders || input.folders.some((folder: string) => path === folder || path.startsWith(folder + '/')));
        const notes = [...data.notes].filter(([path]) => selected(path)).map(([path, { properties }]) => ({
          path, malformed: false, properties: Object.fromEntries(Object.entries(properties).filter(([key]) => input.fields.includes(key))),
        }));
        const reverse = ++controls.inventoryCalls % 2;
        if (controls.flipInventory && !reverse) notes.pop();
        return { source: syntheticSource, incomplete: controls.incomplete, notes: reverse ? notes.reverse() : notes,
          folders: [...data.folders].filter(selected) };
      }
      if (method === 'moveReceipt') {
        assert.equal(input.includeLocalExpectedHash, true);
        assert.equal(input.operationId, operationId);
        return controls.receipt;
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
        return [makeThreadResponse({ id: threads[Number(archived)].threadId })];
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
  for (const path of [areaPath(8), 'Sample/Domains/Previous/Area 8.md']) {
    db.prepare('INSERT INTO gtd_flow_area_counts VALUES (?, ?, ?, ?, ?, ?)')
      .run(historyScope, 'actions', flowDay(Date.now()), path, 'Generated history item', '{}');
  }
  const run = async (review?: object) => {
    const args = ['cutover', 'identity-preview', '--json', ...(review ? ['--review', JSON.stringify(review)] : [])];
    const result = await host.harness.behavior.runCli(args);
    return { exitCode: result.exitCode, ...JSON.parse(result.stdout!) };
  };
  return { ...data, ...host, calls, controls, db, run };
}

test('reviews all 330 generated notes with stable proposals and exact legacy Area declarations', async t => {
  const f = await fixture(t);
  const result = await f.run();
  assert.equal(result.state, 'reviewed', JSON.stringify(result.findings));
  assert.equal(result.exitCode, 0);
  assert.equal(result.checked, 330);
  assert.equal(result.rows.length, 330);
  assert.equal(result.replacementEligible, false);
  assert.equal(result.rows.filter((row: any) => row.identity === 'provisional').length, 158);
  assert.equal(result.rows.filter((row: any) => row.target === 'nested_target').length, 5);
  assert.equal(result.assignments.filter((row: any) => row.paths.some((path: string) => path.includes('/Level/'))).length, 7);
  assert.deepEqual(result.assignments[0].paths, [nestedPath(0), areaPath(1)]);
  assert.deepEqual(result.assignments[0].raw, ['[[Domains/Area 0/Level/Target 0|A target]]', areaPath(1)]);
  assert.deepEqual(result.assignments[7], { projectPath: projectPath(7), state: 'partial', raw: unresolved, paths: [],
    members: [{ value: unresolved[0], currentPath: areaPath(1) }, { value: unresolved[1], currentPath: null }] });
  assert.deepEqual(result.findings, [{ reason: 'unresolved_area_assignment', path: projectPath(7) }]);
  assert.deepEqual(result.assignments.slice(8, 11).map((row: any) => [row.state, Object.hasOwn(row, 'raw'), row.raw]), [
    ['unassigned', true, []], ['unassigned', true, null], ['unassigned', false, undefined],
  ]);
  const owner = result.rows.find((row: any) => row.path === oldPath);
  assert.deepEqual(owner.aliases, ['Alternate 0']);
  assert.match(owner.reservedId, /^project-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u);
  assert.match(result.rows.find((row: any) => row.path === nestedPath(0)).reservedId, /^area-/u);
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
  assert.equal(projects.totalProjects, 155);
  const ownerInLegacy = projects.projects.find((row: any) => row.id === oldPath);
  assert.deepEqual(ownerInLegacy.areaIds, [nestedPath(0), areaPath(1)]);
  const unstableInLegacy = projects.projects.find((row: any) => row.id === projectPath(7));
  assert.equal(unstableInLegacy.areaId, undefined);
});

test('reports exact preview-only reassignment and refuses a stale expected declaration', async t => {
  const f = await fixture(t);
  const areaChoice = { projectPath: projectPath(7), expectedDeclaration: unresolved, targetAreaPath: areaPath(8) };
  const proposed = await f.run({ areaChoice });
  assert.deepEqual(proposed.areaChoice, { ...areaChoice, outcome: 'preview_only' });
  assert.deepEqual(proposed.assignments[7].raw, unresolved);
  assert.deepEqual(proposed.assignments[7].paths, []);
  const reversed = await f.run({ areaChoice: { ...areaChoice, expectedDeclaration: [...unresolved].reverse() } });
  assert.equal(reversed.areaChoice.outcome, 'refused_stale_or_unverified');
  assert.ok(reversed.findings.some((row: any) => row.reason === 'area_choice_refused'));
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
  f.controls.receipt = { vaultId: 'fixture', operationId, path: oldPath, destination: moved,
    outcome: 'moved_locally_pending_sync', legacy: { expectedHash: prior.hash } };
  const verified = await f.run({ moves });
  const current = verified.rows.find((item: any) => item.path === oldPath);
  assert.notEqual(current.reservedId, original.rows.find((item: any) => item.path === oldPath).reservedId);
  const ref = verified.references.threads.find((item: any) => item.id === oldPath);
  assert.equal(ref.currentPath, oldPath);
  assert.equal(ref.historicalMapping.destinationPath, moved);
  assert.equal(ref.lineage, 'verified_move');
  f.controls.receipt.outcome = 'uncertain';
  assert.equal((await f.run({ moves })).historicalMoves[0].lineage, 'unknown');
  f.controls.receipt.localExpectedHash = prior.hash;
  f.controls.receipt.outcome = 'moved_locally_pending_sync';
  delete f.controls.receipt.legacy;
  assert.equal((await f.run({ moves })).historicalMoves[0].lineage, 'verified_move');
  f.put(moved, prior.properties, 'Changed destination');
  assert.equal((await f.run({ moves })).historicalMoves[0].lineage, 'unknown');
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
    if (++reads === 2) await f.harness.behavior.setSettings({ areasFolder: 'Other' });
  };
  const result = await f.run();
  assert.equal(result.category, 'source_unavailable');
  assert.equal(result.rows, undefined);
  assert.equal(result.revision, undefined);
  assert.deepEqual(f.db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'gtd_shadow_%'").all(), []);
});

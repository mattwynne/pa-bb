import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { flowDay } from '../flow-contract.ts';
import { openActions } from '../core/actions.ts';
import type { Candidate } from '../domain/shadow.ts';

const projectId = 'project-00000000-0000-4000-8000-000000000001';
const otherId = 'project_00000000-0000-4000-8000-000000000002';
const areaId = 'area-00000000-0000-4000-8000-000000000003';
const paint = 'Life/Projects/Paint.md';
const moved = 'Life/Projects/Deferred/Paint.md';
const home = 'Life/Areas/Home.md';
const cat = 'Life/People/Cat.md';
const proof = (text: string) => createHash('sha256').update(text).digest('hex');
const legacyUrl = 'https://app.fastmail.com/mail/fixture';
const datedUrl = 'https://mail.google.com/mail/u/0/#all/fixture';
const taskBody = '## TODO\n- [ ] Buy paint [[Contexts/Errands]]\n  - [/] Pick a colour\n- [x] Pick a shop\n- [ ] Wash brushes\n';
const role = '## relationships\n| Person | Role |\n| --- | --- |\n| [[People/Cat]] | Designer |\n';
const markdown = (properties: Record<string, unknown>, body = '') =>
  '---\n' + Object.entries(properties).map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`).join('') + '---\n' + body;
const paintText = markdown({ id: projectId, area: ['[[Areas/Home/Nested]]', '[[Areas/Hobbies]]'] },
  taskBody + role + `## Correspondence\n- [Legacy](${legacyUrl})\n## Snoozed conversations\n- [Later](${datedUrl}) — 2026-12-09\n`);

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'gtd-shadow-fixture-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const db = new Database(join(directory, 'shadow.db'));
  t.after(() => db.close());
  const paths = new Set<string>();
  const folders = new Set<string>();
  const put = async (path: string, text: string) => {
    await mkdir(join(directory, dirname(path)), { recursive: true });
    for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) folders.add(parent);
    await writeFile(join(directory, path), text);
    paths.add(path);
  };
  await put(paint, paintText);
  await put(home, markdown({ id: areaId }, '## TODO\n- [/] Put tools away\n'));
  await put('Life/Areas/Home/Nested.md', markdown({}, '# Supporting note\n'));
  await put('Life/Areas/Hobbies/Supporting.md', markdown({}, '# Supporting note\n'));
  await put('Life/Contexts/Errands.md', markdown({ color: '#aa2277' }));
  await put(cat, markdown({ name: 'Cat Example', organisation: 'Fixture Co' }));
  await put('Life/Projects2/Paint.md', markdown({ id: projectId }, '## TODO\n- [ ] Separate scope\n'));
  const move = async (from: string, to: string) => {
    await mkdir(join(directory, dirname(to)), { recursive: true });
    folders.add(dirname(to));
    await rename(join(directory, from), join(directory, to));
    paths.delete(from);
    paths.add(to);
  };
  const source = { vaultId: 'one', name: 'Generated', cloudConnected: false, enabled: false,
    phase: 'paused', failure: null, lastSuccess: null };
  const calls: string[] = [];
  const controls = {
    partial: false, conflictAt: 0, noteReads: 0, unknownFailure: false, legacyAreaMismatch: false,
    beforeInventory: undefined as undefined | ((input: any) => Promise<void>),
    fingerprint: proof('synthetic directory'), providerPending: false,
  };
  const properties = (text: string) => {
    const end = text.indexOf('\n---\n', 3);
    if (end < 0) return { properties: {}, malformed: true };
    return { properties: Object.fromEntries(text.slice(4, end).split('\n').filter(Boolean).map(line => {
      const i = line.indexOf(': ');
      return [line.slice(0, i), JSON.parse(line.slice(i + 2))];
    })), malformed: false };
  };
  const refs = [{ threadId: 'thr_fixture_active', metadata: { project: { source: 'one', id: paint } } },
    { threadId: 'thr_fixture_archived', metadata: { area: { source: 'one', id: home }, project: { source: 'one', id: projectId } } }];
  const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one/Life' }, sdk: {
    plugins: { async callRpc({ pluginId, method, input }: any) {
      assert.equal(pluginId, 'obsidian');
      calls.push(method);
      if (method === 'vaultLocations') return { vaults: [{ id: 'one', root: 'Life', name: 'Generated' }], incomplete: false };
      assert.equal(input.vaultId, 'one');
      if (method === 'inventoryRevision') return null;
      if (method === 'vaultDirectoryEvidence')
        return { fingerprint: controls.fingerprint, legacyPending: controls.providerPending };
      if (method === 'vaultInventory') {
        await controls.beforeInventory?.(input);
        const within = (path: string, root: string) => path === root || path.startsWith(root + '/');
        const selected = (path: string) => within(path, input.root) &&
          (!input.folders || input.folders.some((root: string) => within(path, root)));
        return { source, incomplete: controls.partial, folders: [...folders].filter(selected),
          notes: await Promise.all([...paths].filter(selected).map(async path => {
            const metadata = properties(await readFile(join(directory, path), 'utf8'));
            return { path, ...metadata, properties: Object.fromEntries(Object.entries(metadata.properties)
              .filter(([key]) => input.fields.includes(key) && !(controls.legacyAreaMismatch && key === 'area' && !input.fields.includes('id')))) };
          })) };
      }
      assert.ok(['noteEvidence', 'readNoteSection', 'readSectionLinks', 'readSectionTask'].includes(method), 'unexpected RPC: ' + method);
      const text = await readFile(join(directory, input.path), 'utf8');
      const hash = proof(text);
      if (method === 'noteEvidence') {
        assert.equal(input.requireUnconflicted, true);
        if (input.path === paint && ++controls.noteReads === controls.conflictAt) {
          throw new experimental_PluginRpcCallError({ code: 'conflict', message: 'sentinel-private-conflict content@example.test' });
        }
        if (controls.unknownFailure) throw new Error('sentinel-private-failure content@example.test');
        return { hash, properties: properties(text).properties, receipt: null };
      }
      const lines = text.split('\n');
      const heading = lines.indexOf(`## ${input.heading}`);
      const next = lines.findIndex((line, i) => i > heading && line.startsWith('## '));
      const section = heading === -1 ? '' : lines.slice(heading + 1, next === -1 ? undefined : next).join('\n').trim();
      if (method === 'readNoteSection') return { hash, text: section };
      if (method === 'readSectionTask') return { text: openActions(section, 'project').find(row => row.next)?.text ?? null };
      const links = [...section.matchAll(/^- \[(.*)\]\((\S+)\)(?: — (\d{4}-\d\d-\d\d))?$/gm)]
        .map(([, title, url, returnDate]) => ({ title, url, ...(returnDate && { returnDate }) }));
      return { hash, links, incomplete: false };
    } },
    threads: {
      async list({ offset, archived } = {}) {
        return offset ? [] : [makeThreadResponse({ id: refs[Number(archived)].threadId })];
      },
      async experimental_listPluginMetadata({ threadIds }) {
        return { threads: refs.filter(ref => threadIds.includes(ref.threadId)) };
      },
    },
  } });
  await plugin({ ...host.bb, storage: { ...host.bb.storage, database: () => db } });
  t.after(() => host.harness.lifecycle.dispose());
  const preview = async () => {
    const result = await host.harness.behavior.runCli(['shadow-preview', '--json']);
    return { exitCode: result.exitCode, ...JSON.parse(result.stdout!) };
  };
  const snapshots = () => db.prepare<[], { records: string; evidence: string }>(
    'SELECT records, evidence FROM gtd_shadow_snapshots ORDER BY scope').all();
  const count = (table: string) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get();
  const records = () => JSON.parse(snapshots()[0].records) as Candidate[];
  const noWrites = () => {
    assert.ok(calls.every(method => ['vaultLocations', 'inventoryRevision', 'vaultInventory', 'noteEvidence',
      'readNoteSection', 'readSectionLinks'].includes(method)));
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%publication%'").all(), []);
  };
  return { ...host, preview, controls, calls, put, move, db, snapshots, count, records, noWrites, paths, directory };
}

test('stages a private ordered candidate and compares legacy semantics on a generated vault', async t => {
  const f = await fixture(t);
  const historyScope = proof(JSON.stringify(['obsidian', 'one/Life', 'Projects', 'Areas']));
  f.db.prepare('INSERT INTO gtd_flow_area_counts VALUES (?, ?, ?, ?, ?, ?)')
    .run(historyScope, 'actions', flowDay(Date.now()), 'Life/Areas/Former.md', 'Former', '{}');
  const initial = await f.preview();
  assert.equal(initial.state, 'staged', JSON.stringify(initial));
  assert.equal(initial.authority, 'legacy');
  assert.equal(initial.replacementEligible, false);
  assert.deepEqual(initial.coverage, {
    projects: 'shared_rule_round_trip', areas: 'shared_rule_round_trip', actions: 'independent_query_parity',
    contexts: 'shared_rule_round_trip', people: 'shared_rule_round_trip', roles: 'shared_rule_round_trip',
    correspondence: 'shared_rule_round_trip', nextActions: 'independent_query_parity',
  });
  assert.equal(f.calls.filter(method => method === 'readSectionLinks').length, 4);
  const note = initial.bindings.find((row: any) => row.path === paint);
  assert.equal(note.declaredId, projectId);
  assert.equal(note.certainty, 'declared');
  assert.equal(initial.bindings.find((row: any) => row.path === 'Life/Areas/Hobbies/').certainty, 'provisional');
  const row = f.records().find(row => row.kind === 'project')!;
  assert.equal(row.kind, 'project');
  assert.deepEqual(row.actions.map(({ title, status, contexts }) => [title, status, contexts]), [
    ['Buy paint', 'todo', ['Errands']], ['Pick a colour', 'in_progress', []], ['Pick a shop', 'done', []], ['Wash brushes', 'todo', []],
  ]);
  assert.equal(row.areas.length, 2);
  assert.equal(row.areaGroups.length, 2);
  assert.deepEqual(row.conversations, [
    { title: 'Legacy', url: legacyUrl, status: 'active' },
    { title: 'Later', url: datedUrl, status: 'snoozed', returnDate: '2026-12-09' },
  ]);
  assert.deepEqual(initial.legacyReferences.areaAssignments, [
    { path: paint, declaration: ['[[Areas/Home/Nested]]', '[[Areas/Hobbies]]'] },
  ]);
  assert.deepEqual(initial.legacyReferences.history, { scope: historyScope, coverage: 'complete',
    areas: [{ id: 'Life/Areas/Former.md', title: 'Former' }] });
  assert.equal(initial.legacyReferences.threads[0].resolution, 'unreviewed');
  assert.equal(initial.legacyReferences.threads[1].archived, true);
  assert.equal(initial.legacyReferences.threads[2].exactDeclaredIdentity, note.id);
  const requests = f.count('gtd_shadow_action_requests');
  const snapshot = f.snapshots();
  assert.deepEqual(await f.preview(), initial);
  assert.deepEqual(f.count('gtd_shadow_action_requests'), requests);
  assert.deepEqual(f.snapshots(), snapshot);
  const reopened = new Database(join(f.directory, 'shadow.db'), { readonly: true });
  assert.deepEqual(reopened.prepare('SELECT records, evidence FROM gtd_shadow_snapshots').all(), snapshot);
  reopened.close();
  f.noWrites();
});

test('rechecks the exact synthetic cutover manifest and preserves unresolved legacy work', async t => {
  const f = await fixture(t);
  const run = async (...args: string[]) => {
    const result = await f.harness.behavior.runCli(['cutover', ...args]);
    return { code: result.exitCode, ...JSON.parse(result.stdout!) };
  };
  const reviewed = await run('preview');
  assert.equal(reviewed.code, 0, JSON.stringify(reviewed));
  const { manifest } = reviewed;
  assert.equal(manifest.fingerprint, f.controls.fingerprint);
  const owner = manifest.bindings.find((binding: any) => binding.path === paint);
  assert.equal(owner.hash, proof(paintText));
  assert.deepEqual(owner.topLevelActionIds, [owner.actionIds[0], owner.actionIds[2], owner.actionIds[3]]);
  assert.ok(owner.fields.includes('Snoozed conversations'));
  assert.ok(manifest.bindings.find((binding: any) => binding.path === cat).fields.includes('organization'));
  assert.equal(manifest.references.threads.length, 3);
  const check = () => run('rehearse', '--revision', manifest.revision);
  const blocked = await check();
  assert.equal(blocked.code, 2);
  assert.equal(blocked.observedRevision, manifest.revision);
  assert.ok(blocked.findings.includes('writer_coverage_unverified'));
  assert.ok(!blocked.findings.includes('manifest_changed'));

  // The dependency is absent, so the queue will retain the original request
  // and its prepared evidence even if the background tick runs.
  f.db.prepare(`INSERT INTO gtd_mutations (request_id, caller, command, scope, target, dependency, state, prepared)
    VALUES ('request', 'inbox-zero', '{}', ?, 'owner', 'prerequisite', 'pending', 'prepared evidence')`)
    .run(JSON.stringify(['obsidian', 'one/Life', 'Projects', 'Areas', false]));
  f.controls.providerPending = true;
  const pending = await check();
  assert.ok(pending.findings.includes('legacy_pending'), JSON.stringify(pending));
  assert.ok(pending.findings.includes('legacy_receipts_unresolved'));
  assert.ok(pending.findings.includes('provider_pending'));
  assert.deepEqual(f.db.prepare('SELECT state, prepared FROM gtd_mutations WHERE request_id = ?').get('request'),
    { state: 'pending', prepared: 'prepared evidence' });

  await f.put(paint, paintText.replace('Buy paint', 'Buy primer'));
  assert.ok((await check()).findings.includes('manifest_changed'));
  f.controls.fingerprint = proof('replacement directory');
  assert.notEqual((await run('preview')).manifest.fingerprint, manifest.fingerprint);
});

test('keeps exact identities across a move and supported rename, with a different occupant at the old path', async t => {
  const f = await fixture(t);
  const before = await f.preview();
  assert.equal(before.state, 'staged', JSON.stringify(before));
  const original = before.bindings.find((row: any) => row.path === paint);
  await f.move(paint, moved);
  await f.put(moved, paintText.replace('Wash brushes', 'Wash rollers').replace('---\nid:', '---\ndefer-until: "2026-12-09"\nid:'));
  await f.put(paint, markdown({ id: otherId }, '## TODO\n- [ ] Buy paint\n'));
  const after = await f.preview();
  assert.equal(after.state, 'staged', JSON.stringify(after));
  assert.equal(after.bindings.find((row: any) => row.path === moved).id, original.id);
  assert.deepEqual(after.bindings.find((row: any) => row.path === moved).actionIds, original.actionIds);
  const occupant = after.bindings.find((row: any) => row.path === paint);
  assert.notEqual(occupant.id, original.id);
  assert.notEqual(occupant.actionIds[0], original.actionIds[0]);
  const oldThread = after.legacyReferences.threads.find((ref: any) => ref.id === paint);
  assert.equal(oldThread.currentAtPath, occupant.id);
  assert.deepEqual(oldThread.previouslyAtPath, [original.id, occupant.id]);
  assert.equal(oldThread.resolution, 'unreviewed');
  const deferred = f.records().find(row => row.id === original.id);
  assert.ok(deferred?.kind === 'project');
  assert.equal(deferred.status, 'deferred');
  assert.equal(deferred.deferUntil, '2026-12-09');
  assert.equal(deferred.actions.at(-1)?.title, 'Wash rollers');
  f.noWrites();
});

test('holds duplicates, malformed, partial, conflicting, and different evidence without replacing the candidate', async t => {
  const f = await fixture(t);
  const initial = await f.preview();
  assert.equal(initial.state, 'staged', JSON.stringify(initial));
  const saved = f.snapshots(), requests = f.count('gtd_shadow_action_requests'), ids = f.count('gtd_shadow_identities');
  const held = async (reason: string) => {
    const result = await f.preview();
    assert.equal(result.state, 'held', JSON.stringify(result));
    assert.equal(result.replacementEligible, false);
    assert.ok(result.findings.some((row: any) => row.reason === reason), JSON.stringify(result));
    assert.deepEqual(f.snapshots(), saved);
    assert.deepEqual(f.count('gtd_shadow_action_requests'), requests);
    assert.deepEqual(f.count('gtd_shadow_identities'), ids);
    return result;
  };
  await f.put(paint, paintText.replace('- [x] Pick a shop', '- [x] Buy paint'));
  assert.equal((await held('duplicate_title')).scan, 'rechecked');
  await f.put(paint, paintText.replace('Wash brushes', 'Wash rollers').replace('- [x] Pick a shop\n', '- [x] Pick a shop\n- [x] Clean tarp\n'));
  await held('ambiguous_rename');
  await f.put(paint, '---\nunfinished metadata');
  assert.equal((await held('malformed_note')).scan, 'unverified');
  await f.put(paint, paintText);
  f.controls.partial = true;
  await held('partial_inventory');
  f.controls.partial = false;
  f.controls.conflictAt = f.controls.noteReads + 1;
  assert.equal((await held('note_conflict')).stage, 'note');
  f.controls.conflictAt = f.controls.noteReads + 2;
  assert.equal((await held('note_conflict')).stage, 'recheck');
  f.controls.unknownFailure = true;
  const unavailable = await held('note_evidence_unavailable');
  assert.equal(unavailable.coverage.actions, 'unverified');
  f.controls.unknownFailure = false;
  const logs = JSON.stringify(f.harness.inspection.logEntries);
  assert.match(logs, /shadow_preview note held note_conflict/);
  assert.match(logs, /shadow_preview recheck held note_conflict/);
  assert.match(logs, /shadow_preview note held note_evidence_unavailable/);
  assert.doesNotMatch(logs, /sentinel-private|content@example.test|Paint\.md/);
  f.controls.legacyAreaMismatch = true;
  const different = await held('semantic_difference');
  assert.equal(different.scan, 'rechecked');
  assert.equal(different.coverage.projects, 'different');
  assert.equal(different.coverage.correspondence, 'shared_rule_round_trip');
  f.controls.legacyAreaMismatch = false;
  f.controls.beforeInventory = async () => { throw new Error('sentinel-private-provider content@example.test'); };
  const unknown = await held('unavailable');
  assert.equal(unknown.category, 'unknown');
  const unknownLogs = JSON.stringify(f.harness.inspection.logEntries);
  assert.match(unknownLogs, /shadow_preview inventory held unknown/);
  assert.doesNotMatch(unknownLogs, /sentinel-private|content@example.test/);
  f.controls.beforeInventory = undefined;
  await f.put('Life/Projects/Duplicate.md', markdown({ id: projectId }));
  await held('duplicate_declared_identity');
  f.paths.delete('Life/Projects/Duplicate.md');
  f.noWrites();
});

test('rechecks content-only changes and rejects an in-flight settings change; a second scope is isolated', async t => {
  const f = await fixture(t);
  const first = await f.preview();
  assert.equal(first.state, 'staged', JSON.stringify(first));
  const saved = f.snapshots();
  let calls = 0;
  f.controls.beforeInventory = async input => {
    if (input.fields.includes('id') && ++calls === 2) await f.put(paint, paintText.replace('Wash brushes', 'Wash rollers'));
  };
  const changed = await f.preview();
  assert.equal(changed.state, 'held');
  assert.ok(changed.findings.some((row: any) => row.reason === 'note_changed'), JSON.stringify(changed));
  assert.deepEqual(f.snapshots(), saved);
  f.controls.beforeInventory = async input => {
    if (!input.folders?.length) await f.harness.behavior.setSettings({ projectsFolder: 'Projects2' });
  };
  const drift = await f.preview();
  assert.equal(drift.state, 'held');
  assert.equal(drift.stage, 'recheck');
  assert.deepEqual(f.snapshots(), saved);
  f.controls.beforeInventory = undefined;
  const second = await f.preview();
  assert.equal(second.state, 'staged', JSON.stringify(second));
  assert.notEqual(second.bindings.find((row: any) => row.declaredId === projectId).id,
    first.bindings.find((row: any) => row.declaredId === projectId).id);
  assert.equal(f.snapshots().length, 2);
  assert.ok(f.snapshots().some(row => row.records === saved[0].records));
  f.noWrites();
});

test('path-only revisions stay provisional, while established action IDs follow a reorder', async t => {
  const f = await fixture(t);
  const loose = 'Life/Projects/Loose.md';
  await f.put(loose, markdown({}, '## TODO\n- [ ] An old action\n'));
  const initial = await f.preview();
  assert.equal(initial.state, 'staged', JSON.stringify(initial));
  const prior = initial.bindings.find((row: any) => row.path === loose);
  assert.equal(prior.certainty, 'provisional');
  await f.put(loose, markdown({}, '## TODO\n- [ ] A replacement action\n'));
  await f.put(paint, paintText.replace('- [x] Pick a shop\n- [ ] Wash brushes', '- [ ] Wash brushes\n- [x] Pick a shop'));
  const next = await f.preview();
  assert.equal(next.state, 'staged', JSON.stringify(next));
  const replacement = next.bindings.find((row: any) => row.path === loose);
  assert.notEqual(replacement.id, prior.id);
  assert.notEqual(replacement.actionIds[0], prior.actionIds[0]);
  const [a, b, c, d] = initial.bindings.find((row: any) => row.path === paint).actionIds;
  assert.deepEqual(next.bindings.find((row: any) => row.path === paint).actionIds, [a, b, d, c]);
  const requests = f.count('gtd_shadow_action_requests');
  assert.deepEqual(await f.preview(), next);
  assert.deepEqual(f.count('gtd_shadow_action_requests'), requests);
  f.noWrites();
});

test('ordinary legacy status moves stage with missing-path evidence and independent identities', async t => {
  const f = await fixture(t);
  let path = 'Life/Projects/Loose.md';
  await f.put(path, markdown({}, '## TODO\n- [ ] Do something\n'));
  let previous = await f.preview();
  assert.equal(previous.state, 'staged', JSON.stringify(previous));
  for (const [status, folder] of [['deferred', 'Deferred'], ['done', 'Done']]) {
    const prior = previous.bindings.find((row: any) => row.path === path);
    const destination = `Life/Projects/${folder}/Loose.md`;
    await f.move(path, destination);
    const staged = await f.preview();
    assert.equal(staged.state, 'staged', JSON.stringify(staged));
    assert.deepEqual(staged.findings, [{ reason: 'previous_path_missing', path, id: prior.id }]);
    const current = staged.bindings.find((row: any) => row.path === destination);
    assert.notEqual(current.id, prior.id);
    assert.notEqual(current.actionIds[0], prior.actionIds[0]);
    const record = f.records().find(row => row.id === current.id);
    assert.ok(record?.kind === 'project');
    assert.equal(record.status, status);
    previous = staged;
    path = destination;
  }
  f.noWrites();
});

test('a confirmed missing declared record holds with prior evidence and resumes when it reappears', async t => {
  const f = await fixture(t);
  const initial = await f.preview();
  assert.equal(initial.state, 'staged', JSON.stringify(initial));
  const prior = initial.bindings.find((row: any) => row.path === paint);
  const saved = f.snapshots();
  const requests = f.count('gtd_shadow_action_requests');
  const ids = f.count('gtd_shadow_identities');
  await rm(join(f.directory, paint));
  f.paths.delete(paint);
  const held = await f.preview();
  assert.equal(held.exitCode, 2);
  assert.equal(held.scan, 'rechecked');
  assert.deepEqual(held.findings, [{ reason: 'established_identity_missing', path: paint, id: prior.id, declaredId: projectId }]);
  assert.deepEqual(f.snapshots(), saved);
  assert.deepEqual(f.count('gtd_shadow_action_requests'), requests);
  assert.deepEqual(f.count('gtd_shadow_identities'), ids);
  await f.put(paint, markdown({ id: otherId }, '## TODO\n- [ ] Different project\n'));
  assert.deepEqual((await f.preview()).findings, held.findings);
  assert.deepEqual(f.snapshots(), saved);
  assert.deepEqual(f.count('gtd_shadow_identities'), ids);
  await f.put(moved, paintText);
  const recovered = await f.preview();
  assert.equal(recovered.state, 'staged', JSON.stringify(recovered));
  const restored = recovered.bindings.find((row: any) => row.path === moved);
  assert.equal(restored.id, prior.id);
  assert.deepEqual(restored.actionIds, prior.actionIds);
  assert.notEqual(recovered.bindings.find((row: any) => row.path === paint).id, prior.id);
  assert.ok(recovered.declaredPaths.some((row: any) => row.path === paint && row.id === prior.id));
  f.noWrites();
});

test('a missing declared Area is reported even when its legacy assignment becomes unresolved', async t => {
  const f = await fixture(t);
  const area = 'Life/Areas/Studio.md';
  const studioId = 'area-00000000-0000-4000-8000-000000000004';
  await f.put(area, markdown({ id: studioId }));
  await f.put(paint, markdown({ id: projectId, area: '[[Areas/Studio]]' }, taskBody));
  const initial = await f.preview();
  assert.equal(initial.state, 'staged', JSON.stringify(initial));
  const prior = initial.bindings.find((row: any) => row.path === area);
  const saved = f.snapshots();
  await rm(join(f.directory, area));
  f.paths.delete(area);
  const held = await f.preview();
  assert.equal(held.state, 'held', JSON.stringify(held));
  assert.deepEqual(held.findings[0], { reason: 'established_identity_missing', path: area, id: prior.id, declaredId: studioId });
  assert.ok(held.findings.some((finding: any) => finding.reason === 'unresolved_area_assignment'));
  assert.deepEqual(f.snapshots(), saved);
  f.noWrites();
});

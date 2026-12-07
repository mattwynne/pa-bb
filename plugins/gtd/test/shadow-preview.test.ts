import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { createFakePluginHost, makeThreadResponse } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { flowDay } from '../flow-contract.ts';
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
    partial: false, conflict: false, legacyAreaMismatch: false,
    beforeInventory: undefined as undefined | ((input: any) => Promise<void>),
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
      assert.ok(['noteEvidence', 'readNoteSection', 'readSectionLinks'].includes(method), 'unexpected RPC: ' + method);
      const text = await readFile(join(directory, input.path), 'utf8');
      const hash = proof(text);
      if (method === 'noteEvidence') {
        assert.equal(input.requireUnconflicted, true);
        if (controls.conflict && input.path === paint) throw new Error('sentinel-private-conflict content@example.test');
        return { hash, properties: properties(text).properties, receipt: null };
      }
      const lines = text.split('\n');
      const heading = lines.indexOf(`## ${input.heading}`);
      const next = lines.findIndex((line, i) => i > heading && line.startsWith('## '));
      const section = heading === -1 ? '' : lines.slice(heading + 1, next === -1 ? undefined : next).join('\n').trim();
      if (method === 'readNoteSection') return { hash, text: section };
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
  for (const field of ['projects', 'areas', 'actions', 'contexts', 'people', 'roles', 'correspondence']) {
    assert.equal(initial.coverage[field], 'matched');
  }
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

test('holds duplicates, malformed, partial, conflicting, absent, and different evidence without replacing the candidate', async t => {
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
  f.controls.conflict = true;
  await held('note_evidence_unavailable');
  assert.doesNotMatch(JSON.stringify(f.harness.inspection.logEntries), /sentinel-private|content@example.test/);
  f.controls.conflict = false;
  f.controls.legacyAreaMismatch = true;
  const different = await held('semantic_difference');
  assert.equal(different.scan, 'rechecked');
  assert.equal(different.coverage.projects, 'different');
  f.controls.legacyAreaMismatch = false;
  await f.put('Life/Projects/Duplicate.md', markdown({ id: projectId }));
  await held('duplicate_declared_identity');
  f.paths.delete('Life/Projects/Duplicate.md');
  f.paths.delete(paint);
  await held('established_identity_missing');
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

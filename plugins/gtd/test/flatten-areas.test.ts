import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { Installation } from '../features/support/installation.ts';
import { panelHref, recordDestination } from '../app-routes.ts';
import { pathKey } from '../core/path-key.ts';

const childNote = 'Areas/Work/Workshops.md';
const parentNote = 'Areas/Work.md';
const projectNote = 'Projects/Done/Hold a workshop.md';
const formerPath = 'Areas/Work/Former workshops.md';
const todo = '## TODO\n\n- [ ] Call the venue [[Contexts/Phone]]\n  Ask about the side entrance.\n- [x] Send the schedule\n';
const standard = '## Standard\n\nConfirm accessibility before booking.\n';
const roles = '## Relationships\n\n| Person | Role |\n| --- | --- |\n| [[People/Alex Example]] | Coordinator |\n';
const uncatalogedRoles = roles.replace('Coordinator', 'Reviewer');
const count = (db: ReturnType<Installation['host']['bb']['storage']['database']>, sql: string) =>
  db.prepare<[], { n: number }>(sql).get()!.n;

async function legacy(options?: ConstructorParameters<typeof Installation>[0], childRelationships = roles) {
  // Build legacy records with the real stores and indexes, then put the synthetic Area under its original parent.
  const installation = new Installation(options);
  const ids = { home: 'area-' + randomUUID(), work: 'area-' + randomUUID(), child: 'area-' + randomUUID() };
  const note = (id: string, text: string) => `---\nid: ${id}\n---\n\n${text}`;
  installation.notes.set('Areas/Home.md', note(ids.home, '# Home\n'));
  installation.notes.set(parentNote, note(ids.work, '## TODO\n\n- [/] Review the calendar\n\n## Notes\n\nParent prose.\n'));
  installation.notes.set('Areas/Workshops.md', note(ids.child, [todo, standard, childRelationships, '## Notes\n\nChild prose.\n'].join('\n')));
  installation.notes.set('People/Alex Example.md', '# Alex Example\n');
  const residual = installation.project(projectNote, '## Notes\n\nProject prose.\n', { area: '["Areas/Workshops.md", "Areas/Work.md", "Areas/Home.md"]' });
  const explicit = installation.project('Projects/Active/Buy a rug.md', '', { area: 'Areas/Home.md' });
  await installation.imported();
  const db = installation.host.bb.storage.database();
  const generation = db.prepare<[string], { generation: string }>('SELECT generation FROM gtd_areas WHERE id = ?').get(ids.child)!.generation;
  const checkpoint = db.prepare<[string], { checkpoint: string }>('SELECT checkpoint FROM gtd_production_owners WHERE generation = ?').get(generation)!;
  db.prepare('UPDATE gtd_areas SET parent_id = ?, path = ? WHERE id = ?').run(ids.work, childNote, ids.child);
  db.prepare('UPDATE gtd_production_owners SET path = ?, path_key = ?, checkpoint = ? WHERE generation = ?')
    .run(childNote, pathKey(childNote), JSON.stringify({ ...JSON.parse(checkpoint.checkpoint), path: childNote }), generation);
  db.prepare('INSERT INTO gtd_area_aliases VALUES (?, ?, ?), (?, ?, ?)')
    .run(childNote, pathKey(childNote), ids.child, formerPath, pathKey(formerPath), ids.child);
  installation.notes.set(childNote, installation.notes.get('Areas/Workshops.md')!);
  installation.notes.delete('Areas/Workshops.md');
  installation.folders = installation.folders.filter(path => path !== 'Areas/Workshops');
  installation.folders.push('Areas/Work/Workshops');
  installation.notes.set('Areas/Work/Workshops/Plan.md', '# Supporting file\n');
  installation.notes.set(projectNote, installation.notes.get(projectNote)!.replace('Areas/Workshops.md', childNote));
  db.prepare("UPDATE gtd_project_fields SET note = replace(note, 'Areas/Workshops.md', ?) WHERE project_id = ? AND field = 'area'")
    .run(childNote, residual);
  db.prepare('INSERT INTO gtd_thread_links VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('thread-old-link', 'area', 'vault', ids.child, 'Workshop thread', 0, 1, 1);
  const actions = db.prepare<[string], { id: string; title: string; status: string; contexts: string; version: number }>(
    'SELECT id, title, status, contexts, version FROM gtd_production_action_rows WHERE owner_id = ? ORDER BY title').all(generation);
  const history = count(db, 'SELECT count(*) AS n FROM gtd_production_action_journal');
  return { installation, ids, residual, explicit, actions, history, generation };
}

test('an in-place upgrade retains Area and Project IDs, moves Actions and records, and projects safely across restarts', async t => {
  const f = await legacy();
  const { installation: app, ids } = f;
  t.after(() => app.host.harness.lifecycle.dispose());
  const before = new Map(app.notes);
  await app.restart();
  const listed = await app.tool('gtd_list_areas', {});
  assert.deepEqual(listed.areas.map((area: { id: string }) => area.id).sort(), [ids.work, ids.home].sort());
  const projects = await app.tool('gtd_list_projects', {});
  const project = (id: string) => projects.projects.find((row: { id: string }) => row.id === id);
  assert.equal(project(f.residual).status, 'done');
  assert.deepEqual(project(f.residual).areaIds, [ids.work, ids.home]);
  assert.deepEqual(project(f.explicit).areaIds, [ids.home]);
  const standard = await app.tool('gtd_read_area_standard', { source: 'vault', id: ids.work });
  assert.equal(standard.text, 'Confirm accessibility before booking.');
  assert.match(JSON.stringify(await app.tool('gtd_list_relationships', { source: 'vault', kind: 'area', id: ids.work })), /Coordinator/);
  assert.match(JSON.stringify(await app.tool('gtd_list_linked_threads', { source: 'vault', kind: 'area', id: ids.work })), /thread-old-link/);
  assert.equal((await app.tool('gtd_resolve_detail_link', { source: 'vault', kind: 'area', id: formerPath })).href,
    panelHref(recordDestination('areas', 'vault', ids.work)));
  const db = app.host.bb.storage.database();
  assert.equal(count(db, 'SELECT count(*) AS n FROM gtd_production_action_journal'), f.history);
  assert.deepEqual(db.prepare(`SELECT r.id, r.title, r.status, r.contexts, r.version FROM gtd_production_action_rows r
    JOIN gtd_areas a ON r.owner_id = a.generation WHERE a.id = ? AND r.title != 'Review the calendar' ORDER BY r.title`).all(ids.work), f.actions);
  assert.equal(count(db, 'SELECT count(*) AS n FROM gtd_retired_areas'), 1);
  assert.deepEqual((await app.cli('catalog', 'status')).areaMigration, { state: 'applied', retiredAreas: 1, cleanupOperations: 1 });
  assert.equal(count(db, "SELECT count(*) AS n FROM gtd_project_journal WHERE request_id LIKE 'area-flattening:%'"), 1);
  assert.deepEqual(app.notes.get(childNote), before.get(childNote)!.replace('- [ ] Call', '- Call').replace('- [x] Send', '- Send'));
  assert.equal(app.notes.get('Areas/Work/Workshops/Plan.md'), before.get('Areas/Work/Workshops/Plan.md'));

  await app.startImport();
  await app.nextMinute();
  await app.projected();
  const parent = app.notes.get(parentNote)!;
  assert.match(parent, /- \[\/\] Review the calendar/);
  assert.match(parent, /- \[ \] Call the venue \[\[Contexts\/Phone\]\]/);
  assert.match(parent, /- \[x\] Send the schedule/);
  assert.match(parent, /Parent prose\./);
  assert.match(parent, /Confirm accessibility before booking/);
  assert.match(parent, /Coordinator/);
  assert.match(app.notes.get(projectNote)!, /Areas\/Work\.md/);
  assert.doesNotMatch(app.notes.get(projectNote)!, /Areas\/Work\/Workshops/);
  assert.equal((await app.tool('gtd_change_project', { source: 'vault', id: f.explicit, areaPaths: [childNote] })).state, 'invalid');
  assert.equal((await app.tool('gtd_create_project_in_area', { source: 'vault', id: 'Areas/Work/Workshops/Plan.md', name: 'Make a plan' })).state, 'blocked');
  assert.notEqual((await app.host.harness.behavior.runCli(['area-targets'])).exitCode, 0);

  const after = new Map(app.notes);
  const writes = app.writes.length;
  await app.restart();
  await app.startImport();
  await app.nextMinute();
  assert.equal(app.writes.length, writes);
  assert.deepEqual(app.notes, after);
});

test('an incompatible Standard holds the upgrade before any catalog or note mutation and logs only its reason', async t => {
  const { installation: app, ids } = await legacy();
  t.after(() => app.host.harness.lifecycle.dispose());
  const db = app.host.bb.storage.database();
  db.prepare("UPDATE gtd_area_standards SET text = 'PRIVATE_STANDARD_SENTINEL', pending = 1 WHERE area_id = ?").run(ids.work);
  const before = new Map(app.notes);
  const writes = app.writes.length;
  await app.restart();
  assert.deepEqual(await app.cli('catalog', 'status'), {
    areaMigration: { state: 'held', reason: 'standard_collision', areaId: ids.child, cleanupOperations: 0,
      message: 'The Areas have different Standards or the Standard cannot be copied safely.' },
  });
  assert.equal(app.writes.length, writes);
  assert.deepEqual(app.notes, before);
  const after = app.host.bb.storage.database();
  assert.equal(count(after, 'SELECT count(*) AS n FROM gtd_areas WHERE parent_id IS NOT NULL'), 1);
  assert.equal(count(after, "SELECT count(*) AS n FROM sqlite_master WHERE name = 'gtd_area_flattening_writes'"), 0);
  const logs = JSON.stringify(app.host.harness.inspection.logEntries);
  assert.match(logs, /stage=area_flattening outcome=waiting reason=standard_collision/);
  assert.doesNotMatch(logs, /PRIVATE_STANDARD_SENTINEL|Workshops\.md|area-[a-f0-9-]{36}/);
});

test('a destination keeps its Obsidian Relationships section and absent role records when no child contributes roles', async t => {
  const { installation: app, ids } = await legacy(undefined, '');
  t.after(() => app.host.harness.lifecycle.dispose());
  app.host.bb.storage.database().prepare('DELETE FROM gtd_role_tables WHERE owner_id = ?').run(ids.work);
  app.notes.set(parentNote, app.notes.get(parentNote)! + '\n' + uncatalogedRoles);
  const childBefore = app.notes.get(childNote)!;

  await app.restart();
  assert.deepEqual((await app.cli('catalog', 'status')).areaMigration, { state: 'applied', retiredAreas: 1, cleanupOperations: 1 });
  await app.startImport();
  await app.nextMinute();
  await app.projected();

  const parent = app.notes.get(parentNote)!;
  assert.ok(parent.includes(uncatalogedRoles));
  assert.match(parent, /- \[x\] Send the schedule/);
  assert.match(parent, /Confirm accessibility before booking/);
  assert.equal(app.notes.get(childNote), childBefore.replace('- [ ] Call', '- Call').replace('- [x] Send', '- Send'));
  const db = app.host.bb.storage.database();
  for (const table of ['gtd_role_tables', 'gtd_roles']) {
    assert.deepEqual(db.prepare(`SELECT * FROM ${table} WHERE owner_id = ?`).all(ids.work), []);
  }
});

for (const owner of ['work', 'child'] as const) {
  test(`uncataloged Relationships on the ${owner === 'work' ? 'destination hold a role merge' : 'retiring child hold the upgrade'}`, async t => {
    const { installation: app, ids } = await legacy(undefined, owner === 'work' ? roles : '');
    t.after(() => app.host.harness.lifecycle.dispose());
    app.host.bb.storage.database().prepare('DELETE FROM gtd_role_tables WHERE owner_id = ?').run(ids[owner]);
    const path = owner === 'work' ? parentNote : childNote;
    app.notes.set(path, app.notes.get(path)! + '\n' + uncatalogedRoles);
    const notes = new Map(app.notes);
    const writes = app.writes.length;
    await app.restart();

    assert.deepEqual((await app.cli('catalog', 'status')).areaMigration, {
      state: 'held', reason: 'relationships_changed', areaId: ids[owner], cleanupOperations: 0,
      message: 'GTD cannot reconcile the Relationships section with the catalog.',
    });
    assert.deepEqual(app.notes, notes);
    assert.equal(app.writes.length, writes);
    const db = app.host.bb.storage.database();
    assert.equal(count(db, 'SELECT count(*) AS n FROM gtd_areas WHERE parent_id IS NOT NULL'), 1);
    assert.equal(count(db, "SELECT count(*) AS n FROM sqlite_master WHERE name = 'gtd_area_flattening_writes'"), 0);
  });
}

test('a lost child save reply resumes from the original receipt and projects once', async t => {
  let lose = false;
  const { installation: app, ids } = await legacy({ rpc: ({ method, input }) => {
    if (lose && method === 'noteSaveReceipt' && input.path === childNote && app.receipts.has(input.operationId))
      throw new Error('PRIVATE_PROVIDER_SENTINEL');
  } });
  t.after(() => app.host.harness.lifecycle.dispose());
  lose = true;
  await app.restart();
  assert.equal((await app.cli('catalog', 'status')).areaMigration.reason, 'child_cleanup_unconfirmed');
  assert.doesNotMatch(JSON.stringify(app.host.harness.inspection.logEntries), /PRIVATE_PROVIDER_SENTINEL/);
  assert.match(app.notes.get(childNote)!, /- Call the venue/);
  const writes = app.writes.length;
  lose = false;
  await app.restart();
  assert.equal(app.writes.length, writes);
  assert.equal((await app.tool('gtd_list_areas', {})).areas.find((row: { id: string }) => row.id === ids.child), undefined);
  await app.startImport();
  await app.nextMinute();
  assert.equal(app.notes.get(parentNote)!.split('Call the venue').length, 2);
});

test('a child TODO edit that GTD has not taken in holds the entire upgrade', async t => {
  const { installation: app, ids } = await legacy();
  t.after(() => app.host.harness.lifecycle.dispose());
  const original = app.notes.get(childNote)!;
  app.notes.set(childNote, original.replace('- [ ] Call', '- [/] Call'));
  const before = new Map(app.notes);
  const writes = app.writes.length;
  await app.restart();
  const { areaMigration } = await app.cli('catalog', 'status');
  assert.equal(areaMigration.reason, 'todo_changed');
  assert.equal(areaMigration.areaId, ids.child);
  assert.equal(areaMigration.cleanupOperations, 0);
  assert.equal(app.writes.length, writes);
  assert.deepEqual(app.notes, before);
  app.notes.set(childNote, original);
  await app.restart();
  assert.equal((await app.cli('catalog', 'status')).areaMigration.state, 'applied');
});

test('a local-only child owner keeps its Actions and picks up separate checkboxes from its existing note', async t => {
  const { installation: app, ids, generation } = await legacy();
  t.after(() => app.host.harness.lifecycle.dispose());
  const db = app.host.bb.storage.database();
  db.prepare(`UPDATE gtd_production_owners SET checkpoint = json_set(checkpoint, '$.localOnly', json('true'),
    '$.baseline.actions', json('[]'), '$.baseline.text', '') WHERE generation = ?`).run(generation);
  app.notes.set(childNote, app.notes.get(childNote)!.replace('- [x] Send the schedule', '- [x] Send the schedule\n- [/] Choose a date'));
  await app.restart();
  const { actions } = await app.tool('gtd_list_actions', { source: 'vault', kind: 'area', id: ids.work });
  assert.deepEqual(actions.map((row: { text: string; status: string }) => [row.text, row.status]), [
    ['Review the calendar', 'in_progress'], ['Call the venue [[Contexts/Phone]]', 'todo'],
    ['Send the schedule', 'done'], ['Choose a date', 'in_progress'],
  ]);
  assert.match(app.notes.get(childNote)!, /- Choose a date/);
});

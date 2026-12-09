import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Installation } from '../features/support/installation.ts';

test('relationship tools and the panel share GTD roles, and Obsidian receives them without other rows changing', async t => {
  const jo = 'People/Jo Example.md';
  const sam = 'People/Sam Example.md';
  const projectPath = 'Projects/Done/Workshop.md';
  const installation = new Installation();
  t.after(() => installation.host.harness.lifecycle.dispose());
  installation.folders.push('People');
  installation.notes.set(jo, '# Person\n');
  installation.notes.set('Areas/Learning.md', '## TODO\n\n');
  installation.project(projectPath, '## Relationships\n\n| Person | Role |\n| --- | --- |\n| [[People/Jo Example\\|Jo]] | Trainer |\n\n## TODO\n\n');
  await installation.imported();
  const area = { kind: 'area', source: 'vault', id: 'Areas/Learning.md' };
  const project = { kind: 'project', source: 'vault', id: projectPath };
  const host = installation.host;
  const update = (target: object, changes: object[], requestId = randomUUID()) =>
    installation.tool('gtd_update_relationships', { ...target, requestId, changes });
  const set = (person: string, role: string) => ({ operation: 'set', person, role });

  const initial = await installation.tool('gtd_list_relationships', project);
  assert.deepEqual(await host.harness.behavior.callRpc('readRelationships', project), initial);
  const joId = initial.relationships[0].person;
  assert.match(joId, /^person-/);
  assert.deepEqual(initial, { state: 'ready', peopleFolder: 'People', relationships: [{ person: joId, name: 'Jo Example', notePath: jo, role: 'Trainer' }] });

  // A People note GTD has not seen becomes a Person; a known Person can be named by ID or by note path.
  installation.notes.set(sam, '# Person\n');
  const role = 'Ops | R&D *lead*';
  const request = randomUUID();
  const applied = await update(area, [set(sam, role), set(jo, 'Mentor')], request);
  assert.equal(applied.outcome, 'applied');
  assert.deepEqual(applied.relationships.map((row: { name: string; role: string }) => [row.name, row.role]), [['Sam Example', role], ['Jo Example', 'Mentor']]);
  assert.deepEqual(await update(area, [set(sam, role), set(jo, 'Mentor')], request), applied);
  assert.deepEqual(await update(area, [set(jo, 'Other')], request), { outcome: 'not_saved', reason: 'conflict' });
  assert.equal((await update(area, [set(joId, 'Mentor')])).outcome, 'unchanged');
  for (const [person, reason] of [['People/Missing.md', 'person_missing'], ['Areas/Other.md', 'outside_people_folder'],
    ['People/Jo Example/Notes.md', 'outside_people_folder']])
    assert.deepEqual(await update(project, [set(person, 'Helper')]), { outcome: 'not_saved', reason });
  assert.equal((await update(project, [set(joId, 'Lead trainer')])).outcome, 'applied');

  await installation.projected();
  // The Area note gains a table; the Project row keeps its link text.
  assert.match(installation.notes.get('Areas/Learning.md')!,
    /## relationships\n\n\| Person \| Role \|\n\| --- \| --- \|\n\| \[\[People\/Sam Example\]\] \| Ops \\\| R\\&D \\\*lead\\\* \|\n\| \[\[People\/Jo Example\]\] \| Mentor \|/);
  assert.match(installation.notes.get(projectPath)!, /\| \[\[People\/Jo Example\\\|Jo\]\] \| Lead trainer \|\n\n## TODO/);
  const status = await installation.cli('catalog', 'status');
  assert.deepEqual([status.people.people, status.people.roles, status.people.awaitingObsidian], [2, 3, 0]);

  await assert.rejects(host.harness.behavior.callRpc('readRelationships', { ...project, id: 'Projects/Nothing.md' }), /Could not load relationships/);
  const logs = JSON.stringify(host.harness.inspection.logEntries);
  assert.match(logs, /GTD relationships_read invalid_source/);
  assert.match(logs, /GTD catalog stage=people_import outcome=imported people=1 contacts=0 roles=1/);
  assert.doesNotMatch(logs, /Workshop|Example|Trainer|Mentor/);
});

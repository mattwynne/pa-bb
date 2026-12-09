import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Given, Then, When } from '@cucumber/cucumber';
import { preparePeopleImport, type RoleChange, type RoleOutcome } from '../../application/people.ts';
import { parseRelationships } from '../../core/relationships.ts';
import { Installation } from '../support/installation.ts';
import { bodySection, type GtdWorld } from '../support/world.ts';

type PeopleWorld = GtdWorld & { roleOutcome?: RoleOutcome; roleRequest?: string; installation?: Installation; personIds?: Map<string, string>;
  toolOutcome?: { outcome: string; reason?: string } };
const path = (name: string) => `People/${name}.md`;
const ownerId = (world: GtdWorld, kind: string, title: string) => kind === 'Area' ? world.area(title).id : world.byTitle(title).id;
/** A person is named by their note path, or by name for a Person GTD knows, who is then referred to by ID. */
const ref = (world: GtdWorld, person: string) => person.includes('/') ? person : world.people.find(path(person))!.id;
function update(world: PeopleWorld, kind: string, title: string, changes: RoleChange[], requestId: string = randomUUID()) {
  const found = world.people.unseen(changes).filter(note => world.peopleNotes.has(note));
  world.roleOutcome = world.people.update({ requestId, ownerId: ownerId(world, kind, title), changes, found });
  return world.roleOutcome;
}
const listed = (world: GtdWorld, kind: string, title: string) =>
  world.people.involved(ownerId(world, kind, title)).map(({ person, role }) => [person.name, role]);
const roleChanges = (world: GtdWorld) => world.peopleJournal().filter(entry => entry.command !== 'add_person').reverse();

Given('GTD knows the People {string} and {string}', function (this: PeopleWorld, first: string, second: string) {
  for (const name of [first, second]) this.peopleNotes.add(path(name));
  this.people.discover([path(first), path(second)]);
});
Given('the People folder also has the note {string}', function (this: PeopleWorld, note: string) {
  this.peopleNotes.add(note);
});
Given('{string} has the role {string} on the {word} {string}', async function (this: PeopleWorld, person: string, role: string, kind: string, title: string) {
  assert.equal(update(this, kind, title, [{ operation: 'set', person: ref(this, person), role }]).state, 'applied');
  await this.catchUp();
});
When('I give {string} the role {string} on the {word} {string}', async function (this: PeopleWorld, person: string, role: string, kind: string, title: string) {
  update(this, kind, title, [{ operation: 'set', person: ref(this, person), role }]);
  await this.catchUp();
});
When('I remove {string} from the {word} {string}', async function (this: PeopleWorld, person: string, kind: string, title: string) {
  assert.equal(update(this, kind, title, [{ operation: 'remove', person: ref(this, person) }]).state, 'applied');
  await this.catchUp();
});
When('one request gives {string} the role {string} and {string} the role {string} on the {word} {string}',
  function (this: PeopleWorld, first: string, firstRole: string, second: string, secondRole: string, kind: string, title: string) {
    update(this, kind, title, [{ operation: 'set', person: ref(this, first), role: firstRole },
      { operation: 'set', person: ref(this, second), role: secondRole }]);
  });
When('I give {string} the role {string} on the {word} {string} twice with the same request',
  function (this: PeopleWorld, person: string, role: string, kind: string, title: string) {
    this.roleRequest = randomUUID();
    const changes: RoleChange[] = [{ operation: 'set', person: ref(this, person), role }];
    const first = update(this, kind, title, changes, this.roleRequest);
    assert.equal(first.state, 'applied');
    assert.deepEqual(update(this, kind, title, changes, this.roleRequest), first);
  });
When('I reuse that request to give {string} the role {string} on the {word} {string}',
  function (this: PeopleWorld, person: string, role: string, kind: string, title: string) {
    update(this, kind, title, [{ operation: 'set', person: ref(this, person), role }], this.roleRequest);
  });
Then('I am told the role request conflicts', function (this: PeopleWorld) {
  assert.equal(this.roleOutcome?.state, 'conflict');
});
Then('I am told {string} is outside the People folder', function (this: PeopleWorld, _note: string) {
  assert.equal(this.roleOutcome?.state, 'outside_people_folder');
});
Then('I am told the role was refused because it is outside People', function (this: PeopleWorld) {
  assert.equal(this.roleOutcome?.state, 'outside_people_folder');
});
Then('I am told the role was refused because the People note is missing', function (this: PeopleWorld) {
  assert.equal(this.roleOutcome?.state, 'person_missing');
});
Then('the {word} {string} lists {string} as {string}', function (this: PeopleWorld, kind: string, title: string, name: string, role: string) {
  assert.deepEqual(listed(this, kind, title), [[name, role]]);
});
Then('the {word} {string} lists nobody', function (this: PeopleWorld, kind: string, title: string) {
  assert.deepEqual(listed(this, kind, title), []);
});
Then('{string} is involved in exactly the Project {string} as {string} and the Area {string} as {string}',
  function (this: PeopleWorld, name: string, project: string, projectRole: string, area: string, areaRole: string) {
    const roles = this.people.involvedIn(this.people.find(path(name))!.id);
    assert.deepEqual(roles.sort((a, b) => a.ownerId.localeCompare(b.ownerId)), [
      { ownerId: this.area(area).id, role: areaRole }, { ownerId: this.byTitle(project).id, role: projectRole },
    ].sort((a, b) => a.ownerId.localeCompare(b.ownerId)));
  });
Then('{string} is a Person found by the path {string}', function (this: PeopleWorld, name: string, note: string) {
  const person = this.people.find(note);
  assert.equal(person?.name, name);
  assert.match(person!.id, /^person-[0-9a-f-]{36}$/);
  assert.equal(this.people.find(person!.id)?.path, note);
});
Then('the journal records one role change', function (this: PeopleWorld) {
  assert.equal(roleChanges(this).length, 1);
});
Then('the journal records each role change with its before and after values', function (this: PeopleWorld) {
  assert.deepEqual(roleChanges(this).map(({ command, before, after }) => [command, before, after]), [
    ['set_role', null, 'Painter'], ['set_role', 'Painter', 'Lead painter'], ['remove_role', 'Lead painter', null],
  ]);
});

// The installation: the plugin over a synthetic vault, with its agent tools and panel calls.
Given('an installation that has imported its People and roles', async function (this: PeopleWorld) {
  const installation = this.installation = new Installation();
  installation.folders.push('People');
  installation.notes.set(path('Alex Example'), '# Alex\n');
  installation.project('Projects/Paint the fence.md');
  await installation.imported();
  const listing = await installation.tool('gtd_list_people', {});
  this.personIds = new Map(listing.people.map((person: { id: string; name: string }) => [person.name, person.id]));
});
// A Project's earlier note path still names it.
const projectRef = (title: string) => ({ kind: 'project', source: 'vault', id: `Projects/${title}.md` });
When('an agent gives the known Person {string} the role {string} on the Project {string}',
  async function (this: PeopleWorld, name: string, role: string, title: string) {
    this.toolOutcome = await this.installation!.tool('gtd_update_relationships', { ...projectRef(title), requestId: randomUUID(),
      changes: [{ operation: 'set', person: this.personIds!.get(name), role }] });
  });
Then('the agent is told the change was applied', function (this: PeopleWorld) {
  assert.equal(this.toolOutcome?.outcome, 'applied');
});
Then('the Project {string} lists {string} as {string} in the panel and the tools', async function (this: PeopleWorld, title: string, name: string, role: string) {
  const target = projectRef(title);
  const expected = { state: 'ready', peopleFolder: 'People',
    relationships: [{ person: this.personIds!.get(name), name, notePath: path(name), role }] };
  assert.deepEqual(await this.installation!.host.harness.behavior.callRpc('readRelationships', target), expected);
  assert.deepEqual(await this.installation!.tool('gtd_list_relationships', target), expected);
});
Then('{string} is involved in the Project {string} in the panel and the tools', async function (this: PeopleWorld, name: string, title: string) {
  const person = { source: 'vault', id: this.personIds!.get(name) };
  const read = await this.installation!.host.harness.behavior.callRpc('listPersonRelationships', person) as { relationships: { title: string }[] };
  assert.deepEqual(read.relationships.map(row => row.title), [title]);
  assert.deepEqual(await this.installation!.tool('gtd_list_person_relationships', person), read);
});
When('an agent gives the unseen People note {string} a role on the Project {string}', async function (this: PeopleWorld, note: string, title: string) {
  // The note is in the vault, but GTD cannot see it while Obsidian is offline.
  this.installation!.notes.set(note, '# Jo\n');
  this.toolOutcome = await this.installation!.tool('gtd_update_relationships', { ...projectRef(title), requestId: randomUUID(),
    changes: [{ operation: 'set', person: note, role: 'Helper' }] });
});
Then('the agent is told GTD needs Obsidian for that', function (this: PeopleWorld) {
  assert.deepEqual(this.toolOutcome, { outcome: 'not_saved', reason: 'unavailable' });
});

// Obsidian shows what GTD decided.
type Note = { properties: Record<string, unknown>; body: string };
const noteOf = (world: GtdWorld, title: string) => world.vault!.entries.get(world.pathOf(title)!) as Note;
const tableOf = (world: GtdWorld, title: string) => bodySection(noteOf(world, title).body, 'relationships').text;
Given('the People notes {string} and {string}', function (this: PeopleWorld, first: string, second: string) {
  for (const name of [first, second]) this.peopleNotes.add(path(name));
});
Given('the note for {string} starts with this Relationships table:', function (this: PeopleWorld, title: string, table: string) {
  const note = noteOf(this, title);
  note.body = bodySection(note.body, 'Relationships').put(table);
});
Given('GTD has imported People and roles', async function (this: PeopleWorld) {
  const owners = await Promise.all(this.store.transaction(() => this.store.list()).map(async project => {
    const section = await this.vault!.section(this.pathOf(project.title)!, 'relationships');
    return { id: project.id, title: project.title, section: section?.text ?? null };
  }));
  const read = preparePeopleImport([...this.peopleNotes], owners, section => parseRelationships(section, 'People'), () => 'person-' + randomUUID());
  assert.ok('prepared' in read, JSON.stringify(read.problems));
  this.peopleCatalog!.importPeople(() => read.prepared);
  this.ids.set('imported writes', String(this.vault!.writes));
});
Given('someone adds the row {string} to the table for {string} in Obsidian', function (this: PeopleWorld, row: string, title: string) {
  const note = noteOf(this, title);
  note.body = bodySection(note.body, 'relationships').put(tableOf(this, title) + '\n' + row);
  this.ids.set('imported writes', String(this.vault!.writes));
});
Then('the note for {string} has this Relationships table:', function (this: PeopleWorld, title: string, table: string) {
  assert.equal(tableOf(this, title), table);
});
Then('the rest of the note for {string} is unchanged', function (this: PeopleWorld, title: string) {
  const note = noteOf(this, title);
  assert.deepEqual(note.properties, { id: this.byTitle(title).id, area: 'Areas/Home.md' });
  assert.ok(note.body.startsWith('\n## Notes\n\nKeep the gate closed.\n'));
});
Then('the note for {string} still has the row {string}', function (this: PeopleWorld, title: string, row: string) {
  assert.ok(tableOf(this, title).split('\n').includes(row));
  assert.ok(!tableOf(this, title).includes('Owner'));
});
Then('GTD shows that Obsidian is not yet updated for the roles on {string} because {word}', function (this: PeopleWorld, _title: string, reason: string) {
  assert.deepEqual(this.peopleCatalog!.failures(), [{ reason, count: 1 }]);
  assert.equal(this.peopleCatalog!.pendingCount(), 1);
});
Then('the Project {string} lists {string} as {string} and {string} as {string}',
  function (this: PeopleWorld, title: string, first: string, firstRole: string, second: string, secondRole: string) {
    assert.deepEqual(listed(this, 'Project', title), [[first, firstRole], [second, secondRole]]);
  });
Then('nothing more was written to the vault and nothing waits', function (this: PeopleWorld) {
  assert.equal(String(this.vault!.writes), this.ids.get('imported writes'));
  assert.deepEqual([this.peopleCatalog!.pendingCount(), this.peopleCatalog!.failures()], [0, []]);
});

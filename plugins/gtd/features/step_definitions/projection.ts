import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Given, Then, When } from '@cucumber/cucumber';
import { areaId, FakeVault, layout, type GtdWorld } from '../support/world.ts';

const body = '\n## Notes\n\nKeep the gate closed.\n';
const active = 'Projects/Active/Paint the fence';
type Note = { properties: Record<string, unknown>; body: string };
const note = (world: GtdWorld, path: string) => world.vault!.entries.get(path) as Note | undefined;

Given('a GTD catalog connected to a vault', function (this: GtdWorld) {
  this.open('sqlite');
  this.vault = new FakeVault();
  for (const area of ['Home', 'Work']) this.vault.entries.set(areaId(area), { properties: {}, body: '' });
});
Given('the Active Project {string} with a note and a companion folder', async function (this: GtdWorld, title: string) {
  const id = 'project-' + randomUUID(), path = `Projects/Active/${title}.md`;
  this.vault!.entries.set(path, { properties: { id, area: areaId('Home') }, body });
  this.vault!.folders.add(path.slice(0, -3));
  this.vault!.entries.set(`${path.slice(0, -3)}/sketch.png`, { file: 'image' });
  this.catalog!.importCatalog({ ...layout, areas: [] }, () => [{ generation: randomUUID(), path,
    project: { id, title, status: 'active', areaIds: [areaId('Home')], deferUntil: null } }]);
  // The first projection after an import verifies the vault and changes nothing.
  const first = await this.settle();
  assert.deepEqual([first.failed, first.changed, this.vault!.writes], [0, 0, 0]);
});

When('I mark {string} Done', async function (this: GtdWorld, title: string) {
  this.outcome = this.projects.setStatus({ requestId: randomUUID(), id: this.byTitle(title).id, status: 'done' });
  await this.catchUp();
});
When('I defer {string} until {word} and assign it to {string}', async function (this: GtdWorld, title: string, date: string, area: string) {
  const { id } = this.byTitle(title);
  assert.equal(this.projects.defer({ requestId: randomUUID(), id, date }).state, 'applied');
  assert.equal(this.projects.assign({ requestId: randomUUID(), id, areaIds: [areaId(area)] }).state, 'applied');
  await this.catchUp();
});
Given('I mark {string} Done and then reopen it', async function (this: GtdWorld, title: string) {
  const { id } = this.byTitle(title);
  for (const status of ['done', 'active'] as const) {
    assert.equal(this.projects.setStatus({ requestId: randomUUID(), id, status }).state, 'applied');
    await this.catchUp();
  }
});
When('Obsidian is connected again', async function (this: GtdWorld) {
  this.vault!.connected = true;
  await this.settle();
});
Given('a move to Done stopped after the note moved and before its companion folder did', function (this: GtdWorld) {
  assert.equal(this.projects.setStatus({ requestId: randomUUID(), id: this.byTitle('Paint the fence').id, status: 'done' }).state, 'applied');
  const entries = this.vault!.entries;
  entries.set('Projects/Done/Paint the fence.md', entries.get(active + '.md')!);
  entries.delete(active + '.md');
});
Given('the projection has brought the vault up to date', async function (this: GtdWorld) {
  await this.settle();
  this.vaultBefore = this.vault!.snapshot();
});
When('the projection runs again', async function (this: GtdWorld) {
  const writes = this.vault!.writes;
  for (const project of this.store.transaction(() => this.store.list())) this.catalog!.reproject(this.catalog!.generation(project.id)!);
  const pass = await this.settle();
  assert.equal(pass.failed, 0);
  this.ids.set('writes', String(this.vault!.writes - writes));
});
Given('Obsidian refuses to move the note', function (this: GtdWorld) {
  this.vault!.refuseMoves = true;
});
Given('the note has an unresolved sync conflict in Obsidian', function (this: GtdWorld) {
  this.vault!.conflicted.add(active + '.md');
});
When('someone moves the note into the Done folder in Obsidian', async function (this: GtdWorld) {
  const entries = this.vault!.entries;
  entries.set('Projects/Done/Paint the fence.md', entries.get(active + '.md')!);
  entries.delete(active + '.md');
  this.vault!.moveFolder(active, 'Projects/Done/Paint the fence');
  await this.project();
});

function inDone(world: GtdWorld) {
  assert.equal(world.pathOf('Paint the fence'), 'Projects/Done/Paint the fence.md');
  assert.ok(world.vault!.folders.has('Projects/Done/Paint the fence'));
  assert.ok(world.vault!.entries.has('Projects/Done/Paint the fence/sketch.png'));
  assert.ok(!world.vault!.folders.has(active));
}
Then('its note and companion folder are in the Done folder', function (this: GtdWorld) { inDone(this); });
Then('both the note and the companion folder are in the Done folder', function (this: GtdWorld) { inDone(this); });
Then('the rest of the note is unchanged', function (this: GtdWorld) {
  const moved = note(this, 'Projects/Done/Paint the fence.md')!;
  assert.equal(moved.body, body);
  assert.deepEqual(moved.properties, { id: this.byTitle('Paint the fence').id, area: areaId('Home') });
});
Then('the Active folder has a note {string} linked to {string}', function (this: GtdWorld, title: string, area: string) {
  const created = note(this, `Projects/Active/${title}.md`);
  assert.deepEqual(created?.properties, { id: this.byTitle(title).id, area: areaId(area) });
});
Then('its note and companion folder carry the new name', function (this: GtdWorld) {
  assert.equal(this.pathOf('Paint the back fence'), 'Projects/Active/Paint the back fence.md');
  assert.ok(this.vault!.entries.has('Projects/Active/Paint the back fence/sketch.png'));
  assert.ok(!this.vault!.folders.has(active));
});
Then('links to the Project still resolve', function (this: GtdWorld) {
  const { id } = this.byTitle('Paint the back fence');
  for (const path of [active + '.md', 'Projects/Active/Paint the back fence.md', id])
    assert.equal(this.catalog!.resolve({ source: layout.source, id: path })?.project.id, id);
});
Then('its note is in the Deferred folder with that date and a link to {string}', function (this: GtdWorld, area: string) {
  const deferred = note(this, 'Projects/Deferred/Paint the fence.md');
  assert.deepEqual(deferred?.properties, { id: this.byTitle('Paint the fence').id, area: areaId(area), 'defer-until': '2027-03-01' });
  assert.ok(this.vault!.folders.has('Projects/Deferred/Paint the fence'));
});
Then('its note is in the Active folder', function (this: GtdWorld) {
  assert.equal(this.pathOf('Paint the fence'), active + '.md');
  assert.ok(this.vault!.folders.has(active));
  assert.equal(this.catalog!.pendingCount(), 0);
});
Then('nothing in the vault changes', function (this: GtdWorld) {
  assert.equal(this.ids.get('writes'), '0');
  assert.equal(this.vault!.snapshot(), this.vaultBefore);
});
Then('the Project is Done in GTD', function (this: GtdWorld) {
  assert.equal(this.outcome?.state, 'applied');
  assert.equal(this.byTitle('Paint the fence').status, 'done');
});
Then('GTD shows that Obsidian is not yet updated for it', async function (this: GtdWorld) {
  const { projects } = await this.catalog!.backend.readProjects(AbortSignal.timeout(1_000));
  const shown = projects.find(project => project.title === 'Paint the fence');
  assert.equal(shown?.status, 'done');
  assert.equal(shown?.obsidian, 'not_updated');
  assert.equal(shown?.obsidianReason?.code, 'move_refused');
  assert.equal(this.pathOf('Paint the fence'), active + '.md');
});
Then('GTD shows that Obsidian is not yet updated for it because of the sync conflict', async function (this: GtdWorld) {
  const { projects } = await this.catalog!.backend.readProjects(AbortSignal.timeout(1_000));
  const shown = projects.find(project => project.title === 'Paint the fence');
  assert.equal(shown?.obsidian, 'not_updated');
  assert.deepEqual(shown?.obsidianReason, { code: 'conflict',
    text: 'Obsidian has an unresolved sync conflict on the project note. GTD keeps its own copy and leaves the note alone until the conflict is resolved in Obsidian.' });
  assert.equal(this.pathOf('Paint the fence'), active + '.md');
});
Then('{string} is still Active in GTD', function (this: GtdWorld, title: string) {
  assert.equal(this.byTitle(title).status, 'active');
  assert.equal(this.journal().length, 0);
});

Given('someone deletes the note for {string} in Obsidian', function (this: GtdWorld, title: string) {
  this.vault!.entries.delete(this.pathOf(title)!);
  this.vaultBefore = this.vault!.snapshot();
});
Then('no note is created for it', function (this: GtdWorld) {
  assert.equal(this.vault!.snapshot(), this.vaultBefore);
});
Given('the Project {string} was once called {string}', async function (this: GtdWorld, title: string, earlier: string) {
  const { id } = this.create(earlier, ['Home']);
  await this.settle();
  assert.equal(this.projects.rename({ requestId: randomUUID(), id, title }).state, 'applied');
  await this.settle();
  assert.equal(this.pathOf(title), `Projects/Active/${title}.md`);
  this.vaultBefore = this.vault!.snapshot();
});
Then('the note for {string} keeps its old name', function (this: GtdWorld, title: string) {
  assert.equal(this.outcome?.state, 'applied');
  assert.equal(this.pathOf(title), active + '.md');
  assert.equal(this.vault!.snapshot(), this.vaultBefore);
});
Then('GTD shows that Obsidian is not yet updated for {string} because {}', function (this: GtdWorld, title: string, why: string) {
  const reason = { 'its note is missing': 'note_missing', 'the name is taken': 'destination_occupied' }[why];
  assert.equal(this.catalog!.failure(this.byTitle(title).id), reason);
});
Then('its note and companion folder are called {string}', function (this: GtdWorld, title: string) {
  assert.equal(this.pathOf(title), `Projects/Active/${title}.md`);
  assert.ok(this.vault!.entries.has(`Projects/Active/${title}/sketch.png`));
  assert.ok(!this.vault!.folders.has(active));
});

// Areas in the vault. GTD writes a Project's Area field from where Obsidian has the Area; it never creates an Area note.
Given('GTD has imported the Areas and {string} has a companion folder', async function (this: GtdWorld, title: string) {
  this.importAreas(['Home', 'Work']);
  this.vault!.folders.add(`Areas/${title}`);
  this.vault!.entries.set(`Areas/${title}/plan.png`, { file: 'image' });
  const first = await this.settle();
  assert.deepEqual([first.failed, first.changed], [0, 0]);
  this.vaultBefore = this.vault!.snapshot();
});
Given('the nested note {string}', function (this: GtdWorld, path: string) {
  this.vault!.entries.set(path, { properties: {}, body: '' });
  this.vaultBefore = this.vault!.snapshot();
});
Then('the Area note and companion folder are called {string}', function (this: GtdWorld, title: string) {
  assert.ok(this.vault!.entries.has(`Areas/${title}.md`));
  assert.ok(this.vault!.entries.has(`Areas/${title}/plan.png`));
  assert.ok(!this.vault!.entries.has('Areas/Home.md') && !this.vault!.folders.has('Areas/Home'));
  assert.equal(this.areaCatalog!.pathOf(this.area(title).id), `Areas/${title}.md`);
});
Then('the note for {string} links to {string}', function (this: GtdWorld, title: string, area: string) {
  assert.equal(note(this, this.pathOf(title)!)?.properties.area, area);
  assert.equal(this.catalog!.pendingCount(), 0);
});
Then('{string} still refers to the Area {string}', function (this: GtdWorld, path: string, title: string) {
  assert.equal(this.areaCatalog!.resolve(path)?.area.id, this.area(title).id);
});
Then('no note was created', function (this: GtdWorld) {
  const before = new Set((JSON.parse(this.vaultBefore!) as [string, unknown][][])[0].map(([path]) => path));
  assert.deepEqual([...this.vault!.entries.keys()].filter(path => !before.has(path)), []);
});
Given('someone deletes the note for the Area {string} in Obsidian', function (this: GtdWorld, title: string) {
  this.vault!.entries.delete(`Areas/${title}.md`);
  this.vaultBefore = this.vault!.snapshot();
});
Then('GTD shows that Obsidian is not yet updated for the Area {string} because its note is missing', function (this: GtdWorld, title: string) {
  const listed = this.areaCatalog!.listed().find(area => area.title === title);
  assert.equal(listed?.obsidian, 'not_updated');
  assert.equal(listed?.obsidianReason?.code, 'note_missing');
  assert.match(listed!.obsidianReason!.text, /^The Area note is missing in Obsidian\./);
  assert.deepEqual(this.areaCatalog!.failures(), [{ reason: 'note_missing', count: 1 }]);
});

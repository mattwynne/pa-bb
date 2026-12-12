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
  this.outcome = this.projects.setStatus({ requestId: randomUUID(), id: this.byTitle(title).id, status: 'done', route: { route: 'gtd' } });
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
    assert.equal(this.projects.setStatus({ requestId: randomUUID(), id, status, route: { route: 'gtd' } }).state, 'applied');
    await this.catchUp();
  }
});
When('Obsidian is connected again', async function (this: GtdWorld) {
  this.vault!.connected = true;
  await this.settle();
});
Given('a move to Done stopped after the note moved and before its companion folder did', function (this: GtdWorld) {
  assert.equal(this.projects.setStatus({ requestId: randomUUID(), id: this.byTitle('Paint the fence').id, status: 'done', route: { route: 'gtd' } }).state, 'applied');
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
  // Each Area note has its folder, as the owner keeps them, so GTD has none to make.
  for (const name of ['Home', 'Work']) this.vault!.folders.add(`Areas/${name}`);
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

// An Area that is only a folder: GTD gives it a landing note beside the folder, once.
Given('GTD has imported the Areas and the folder-only Area {string} with the nested note {string}',
  function (this: GtdWorld, title: string, nested: string) {
    const folder = `Areas/${title}`, rows = [...['Home', 'Work'].map(name => ({ title: name, path: areaId(name), parentId: null, folder: false })),
      { title, path: folder + '/', parentId: null, folder: true }];
    const ids = rows.map(() => 'area-' + randomUUID());
    const child = { title: nested.split('/').at(-1)!.replace(/\.md$/u, ''), path: nested, parentId: ids[2]!, folder: false };
    this.areaCatalog!.importAreas(() => [...rows, child].map((row, i) => ({ area: { id: ids[i] ?? 'area-' + randomUUID(), title: row.title,
      parentId: row.parentId, folder: row.folder }, path: row.path, generation: randomUUID(), aliases: [] })), toId => this.catalog!.rewriteAreas(toId));
    this.vault!.folders.add(folder);
    // Each Area note has its folder, as the owner keeps them, so the landing note is all GTD makes.
    for (const path of ['Areas/Home', 'Areas/Work', nested.replace(/\.md$/u, '')]) this.vault!.folders.add(path);
    this.vault!.entries.set(nested, { properties: {}, body: '## TODO\n\n- [ ] Edge the beds\n' });
    this.vault!.entries.set(`${folder}/plan.png`, { file: 'image' });
    this.vaultBefore = this.vault!.snapshot();
  });
Then('the note {string} declares the Area {string} and nothing else', function (this: GtdWorld, path: string, title: string) {
  assert.deepEqual(note(this, path), { properties: { id: this.area(title).id }, body: '' });
});
Then('GTD has the Area {string} at {string} and nothing waits', function (this: GtdWorld, title: string, path: string) {
  const area = this.area(title);
  assert.equal(area.folder, false);
  assert.equal(this.areaCatalog!.pathOf(area.id), path);
  assert.equal(this.areaCatalog!.listed().find(row => row.id === area.id)?.notePath, path);
  assert.deepEqual([this.areaCatalog!.pendingCount(), this.areaCatalog!.failures(), this.catalog!.pendingCount()], [0, [], 0]);
});
Then('nothing but that note changed in the vault', function (this: GtdWorld) {
  const [entries, folders] = JSON.parse(this.vault!.snapshot()) as [[string, unknown][], string[]];
  const [before, beforeFolders] = JSON.parse(this.vaultBefore!) as [[string, unknown][], string[]];
  const added = entries.filter(([path]) => !before.some(([was]) => was === path)).map(([path]) => path);
  assert.equal(added.length, 1);
  assert.deepEqual(entries.filter(([path]) => path !== added[0]), before);
  assert.deepEqual(folders, beforeFolders);
  this.vaultBefore = this.vault!.snapshot();
});
Then('the vault is as it was', function (this: GtdWorld) {
  assert.equal(this.vault!.snapshot(), this.vaultBefore);
});
Given('the note for {string} links to the folder {string}', function (this: GtdWorld, title: string, folder: string) {
  const { id } = this.byTitle(title);
  assert.equal(this.projects.assign({ requestId: randomUUID(), id, areaIds: [this.area(folder.split('/')[1]!).id] }).state, 'applied');
  const path = this.pathOf(title)!;
  const entry = note(this, path)!;
  this.vault!.entries.set(path, { ...entry, properties: { ...entry.properties, area: folder } });
  this.vaultBefore = this.vault!.snapshot();
});
Then('the note for {string} still links to the folder {string}', function (this: GtdWorld, title: string, folder: string) {
  assert.equal(note(this, this.pathOf(title)!)?.properties.area, folder);
  assert.deepEqual([this.catalog!.pendingCount(), this.catalog!.failure(this.byTitle(title).id) ?? null], [0, null]);
});
When('I create the Project {string} in the Area {string}', async function (this: GtdWorld, title: string, area: string) {
  this.outcome = this.projects.create({ requestId: randomUUID(), title, areaIds: [this.area(area).id] });
  assert.equal(this.outcome.state, 'applied');
  await this.catchUp();
});
Given('someone adds a note {string} without an id', function (this: GtdWorld, path: string) {
  this.vault!.entries.set(path, { properties: {}, body: '# Notes\n' });
  this.vaultBefore = this.vault!.snapshot();
});
Given('someone adds a note {string} with the Area\'s id', function (this: GtdWorld, path: string) {
  this.vault!.entries.set(path, { properties: { id: this.area('Garden').id }, body: '' });
  this.vaultBefore = this.vault!.snapshot();
});
Given('someone adds a note {string} with another Area\'s id', function (this: GtdWorld, path: string) {
  this.vault!.entries.set(path, { properties: { id: this.area('Work').id }, body: '' });
  this.vaultBefore = this.vault!.snapshot();
});
Given('the Area {string} was once at {string}, where someone adds a note with the Area\'s id', function (this: GtdWorld, title: string, path: string) {
  assert.equal(this.areaCatalog!.claim(path, this.area(title).id), true);
  this.vault!.entries.set(path, { properties: { id: this.area('Garden').id }, body: '' });
  this.vaultBefore = this.vault!.snapshot();
});
Given('Obsidian has an unresolved sync conflict on {string}', function (this: GtdWorld, path: string) {
  this.vault!.conflicted.add(path);
  this.vaultBefore = this.vault!.snapshot();
});
Given('the Area {string} was once at {string}', function (this: GtdWorld, title: string, path: string) {
  assert.equal(this.areaCatalog!.claim(path, this.area(title).id), true);
});
Then('GTD shows that Obsidian is not yet updated for the Area {string} because {word}', function (this: GtdWorld, title: string, reason: string) {
  const listed = this.areaCatalog!.listed().find(area => area.title === title);
  assert.equal(listed?.obsidian, 'not_updated');
  assert.equal(listed?.obsidianReason?.code, reason);
  assert.equal(this.area(title).folder, true);
});
Given('Obsidian saves the next note but cannot confirm it', function (this: GtdWorld) {
  this.vault!.unconfirmedCreates = 1;
});
Then('one note was created', function (this: GtdWorld) {
  assert.equal(this.vault!.created.length, 1);
});
When('GTD projects the Area {string} again', async function (this: GtdWorld, title: string) {
  this.areaCatalog!.reproject(this.areaCatalog!.generation(this.area(title).id)!);
  await this.project();
});
Given('someone deletes the folder {string} in Obsidian', function (this: GtdWorld, folder: string) {
  this.vault!.folders.delete(folder);
  for (const path of [...this.vault!.entries.keys()]) if (path.startsWith(folder + '/')) this.vault!.entries.delete(path);
  this.vaultBefore = this.vault!.snapshot();
});
When('I file {string} in the nested note {string} without letting the projection run', function (this: GtdWorld, title: string, path: string) {
  const outcome = this.areas.fileProject({ requestId: randomUUID(), projectId: this.byTitle(title).id, areaIds: [],
    children: [{ parentId: this.area(path.split('/')[1]!).id, title: path.split('/').at(-1)!.replace(/\.md$/u, ''), path }] });
  assert.equal(outcome.state, 'applied');
  this.vaultBefore = this.vault!.snapshot();
});
Then('the Area {string} waits to be projected', function (this: GtdWorld, title: string) {
  assert.ok(this.areaCatalog!.pending(32).some(row => row.area.id === this.area(title).id));
});
Then('nothing was written to the vault for the Area {string} but its folder {string}, and nothing waits', function (this: GtdWorld, title: string, folder: string) {
  assert.ok(!this.areaCatalog!.pending(32).some(row => row.area.id === this.area(title).id));
  assert.deepEqual(this.areaCatalog!.failures(), []);
  assert.deepEqual(this.areaCatalog!.companions(32), []);
  const others = (snapshot: string) => JSON.stringify((JSON.parse(snapshot) as [[string, Note][], string[]])[0]
    .map(([path, entry]) => [path, path.startsWith('Projects/') ? { ...entry, properties: { ...entry.properties, area: undefined } } : entry]));
  assert.equal(others(this.vault!.snapshot()), others(this.vaultBefore!));
  const folders = (snapshot: string) => (JSON.parse(snapshot) as [unknown, string[]])[1];
  assert.deepEqual(folders(this.vault!.snapshot()).filter(path => !folders(this.vaultBefore!).includes(path)), [folder]);
});

// 056 (18b): every Area with a note has its companion folder.
/** Why GTD has not made each Area's folder, as its out-of-step view reads it. */
const folderHolds = (world: GtdWorld) => (world.db!.prepare('SELECT id, companion_failure AS reason FROM gtd_areas WHERE companion_failure IS NOT NULL AND companion = 0')
  .all() as { id: string; reason: string }[]);
const newFolders = (world: GtdWorld) => {
  const [entries, folders] = JSON.parse(world.vault!.snapshot()) as [unknown, string[]];
  const [before, beforeFolders] = JSON.parse(world.vaultBefore!) as [unknown, string[]];
  assert.deepEqual(entries, before);
  return folders.filter(path => !beforeFolders.includes(path));
};
Given('GTD has imported the Areas, whose notes have no folders', function (this: GtdWorld) {
  this.importAreas(['Home', 'Work']);
  this.vaultBefore = this.vault!.snapshot();
});
Given('someone adds the folder {string} in Obsidian', function (this: GtdWorld, folder: string) {
  this.vault!.folders.add(folder);
  this.vaultBefore = this.vault!.snapshot();
});
Given('someone adds a file {string} in Obsidian', function (this: GtdWorld, path: string) {
  this.vault!.entries.set(path, { file: 'image' });
  this.vaultBefore = this.vault!.snapshot();
});
Given('Obsidian cannot make folders', function (this: GtdWorld) {
  this.vault!.lacksFolderCreate = true;
});
When('Obsidian can make folders again', function (this: GtdWorld) {
  this.vault!.lacksFolderCreate = false;
  this.vaultBefore = this.vault!.snapshot();
});
Then('the vault has gained only the empty folders {}', function (this: GtdWorld, list: string) {
  const expected = list.split(/, | and /).map(folder => JSON.parse(folder) as string).sort();
  assert.deepEqual(newFolders(this).sort(), expected);
  for (const folder of expected) assert.ok(![...this.vault!.entries.keys()].some(path => path.startsWith(folder + '/')));
  this.vaultBefore = this.vault!.snapshot();
});
Then('GTD has every Area\'s folder and nothing waits', function (this: GtdWorld) {
  assert.deepEqual([this.areaCatalog!.companions(32), this.areaCatalog!.pendingCount(), this.areaCatalog!.failures()], [[], 0, []]);
  assert.deepEqual(folderHolds(this), []);
});
Then('GTD shows that the folder of the Area {string} waits because {word}, and the Area itself holds nothing', function (this: GtdWorld, title: string, reason: string) {
  assert.deepEqual(folderHolds(this).filter(hold => hold.id === this.area(title).id), [{ id: this.area(title).id, reason }]);
  // The Area page is as before: the Area's own note holds nothing.
  assert.equal(this.areaCatalog!.listed().find(area => area.title === title)?.obsidian, undefined);
});
Then('the Area {string} has its note at {string} and no folder', function (this: GtdWorld, title: string, path: string) {
  assert.equal(this.areaCatalog!.pathOf(this.area(title).id), path);
  assert.ok(this.vault!.entries.has(path));
  assert.ok(![...this.vault!.folders].some(folder => folder.toLowerCase() === path.slice(0, -3).toLowerCase()));
});

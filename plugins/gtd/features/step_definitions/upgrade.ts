import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { After, Given, Then, When } from '@cucumber/cucumber';
import { obsidianNoteHref, panelHref, recordDestination } from '../../app-routes.ts';
import { Installation } from '../support/installation.ts';
import type { GtdWorld } from '../support/world.ts';

type Expected = { path: string; id: string; title: string; status: string; deferUntil?: string; areaIds?: string[] };
type UpgradeWorld = GtdWorld & { installation: Installation; expected: Expected[]; status: any; opened: Expected };
type Listed = { id: string; title: string; status: string; deferUntil?: string; areaIds?: string[]; obsidian?: string };

const projects: Omit<Expected, 'id'>[] = [
  { path: 'Projects/Active/Paint the fence.md', title: 'Paint the fence', status: 'active', areaIds: ['Areas/Home.md'] },
  { path: 'Projects/Fix the gate.md', title: 'Fix the gate', status: 'active', areaIds: ['Areas/Home.md', 'Areas/Work.md'] },
  { path: 'Projects/Deferred/Plan the garden.md', title: 'Plan the garden', status: 'deferred', deferUntil: '2027-03-01' },
  { path: 'Projects/Someday/Learn the cello.md', title: 'Learn the cello', status: 'someday' },
  { path: 'Projects/Done/Clean the gutters.md', title: 'Clean the gutters', status: 'done', areaIds: ['Areas/Home.md'] },
];

function installation(world: UpgradeWorld) {
  const vault = world.installation = new Installation();
  world.expected = projects.map(project => ({ ...project, id: 'project-' + randomUUID() }));
  for (const area of ['Areas/Home.md', 'Areas/Work.md']) vault.notes.set(area, '## TODO\n\n- [ ] Review the Area\n');
  for (const { path, id, areaIds, deferUntil } of world.expected) {
    const area = areaIds ? `area: ${JSON.stringify(areaIds.length === 1 ? areaIds[0] : areaIds)}\n` : '';
    const defer = deferUntil ? `defer-until: ${deferUntil}\n` : '';
    vault.notes.set(path, `---\nid: ${id}\n${area}${defer}---\n\n## TODO\n\n- [ ] Buy paint\n\n## Relationships\n\n` +
      `| Person | Role |\n| --- | --- |\n| [[People/Alex Example]] | Painter |\n\n## Active conversations\n\n` +
      `- [Paint quote](https://mail.example.invalid/thread/1)\n\n## Notes\n\nSynthetic notes.\n`);
  }
  vault.folders.push('People');
  vault.notes.set('People/Alex Example.md', '# Alex Example\n');
  vault.folders.push('Projects/Active/Paint the fence');
  vault.notes.set('Projects/Active/Paint the fence/Sketch.md', '# Sketch\n');
  vault.links.set('thread-1', 'Projects/Active/Paint the fence.md');
}
async function listed(world: UpgradeWorld): Promise<Listed[]> {
  const result = await world.installation.rpcCall('listProjects', { status: 'all' }) as { projects: Listed[] };
  // GTD files Projects by Area ID; these scenarios name each Area by its note.
  const { areas } = await world.installation.rpcCall('listAreas', {}) as { areas: { id: string; notePath: string }[] };
  const path = new Map(areas.map(area => [area.id, area.notePath]));
  return result.projects.map(project => project.areaIds ? { ...project, areaIds: project.areaIds.map(id => path.get(id) ?? id) } : project);
}
async function imported(world: UpgradeWorld) {
  world.status = await world.installation.startImport();
  assert.equal(world.status.state, 'imported', JSON.stringify(world.status));
  world.status = await world.installation.projected();
}

After(async function (this: UpgradeWorld) {
  await this.installation?.host.harness.lifecycle.dispose();
});

Given('an installation whose Projects live in Obsidian, in every status', function (this: UpgradeWorld) {
  installation(this);
});
Given('an installation that has already imported', async function (this: UpgradeWorld) {
  installation(this);
  await imported(this);
  // A later GTD change, and a note someone adds in Obsidian afterwards.
  const [first] = this.expected;
  const changed = await this.installation.tool('gtd_defer_project', { source: 'vault', id: first.id, deferUntil: '2027-05-01' });
  assert.equal(changed.state, 'deferred', JSON.stringify(changed));
  this.installation.notes.set('Projects/Active/Wash the car.md', `---\nid: project-${randomUUID()}\n---\n\n## TODO\n\n`);
});
Given('the vault cannot be read completely', function (this: UpgradeWorld) {
  installation(this);
  this.installation.incomplete = true;
});
Given('GTD stopped during the import', async function (this: UpgradeWorld) {
  installation(this);
  await this.installation.ready;
  let reads = 0;
  let service: ReturnType<Installation['host']['harness']['runService']> | undefined;
  this.installation.gate = () => { if (++reads === 3) service?.controller.abort(); };
  service = this.installation.host.harness.behavior.runService('project-catalog-import');
  for (let attempt = 0; attempt < 400 && (await this.installation.cli('catalog', 'status')).state !== 'waiting'; attempt++)
    await new Promise(resolve => setTimeout(resolve, 10));
  this.installation.gate = undefined;
  const db = this.installation.host.bb.storage.database();
  assert.equal(db.prepare<[], { count: number }>('SELECT count(*) AS count FROM gtd_projects').get()!.count, 0);
  assert.equal(db.prepare('SELECT 1 FROM gtd_project_catalog').get(), undefined);
  await this.installation.restart();
});

When('GTD starts on the new version', async function (this: UpgradeWorld) {
  this.status = await this.installation.startImport();
});
When('GTD starts again', async function (this: UpgradeWorld) {
  await this.installation.restart();
  this.status = await this.installation.startImport();
});

Then('every Project is served from GTD with its previous ID, status, deferral date, Areas, Actions and linked threads', async function (this: UpgradeWorld) {
  assert.equal(this.status.state, 'imported', JSON.stringify(this.status));
  assert.equal(this.status.projects, this.expected.length);
  const served = await listed(this);
  assert.deepEqual(served.map(({ id, title, status, deferUntil, areaIds }) => ({ id, title, status, deferUntil, areaIds }))
    .sort((a, b) => a.id.localeCompare(b.id)),
  this.expected.map(({ id, title, status, deferUntil, areaIds }) => ({ id, title, status, deferUntil, areaIds }))
    .sort((a, b) => a.id.localeCompare(b.id)));
  for (const project of this.expected) {
    const { actions } = await this.installation.tool('gtd_list_actions', { source: 'vault', id: project.id, kind: 'project' });
    assert.deepEqual(actions.map((action: { text: string }) => action.text), ['Buy paint']);
    // Earlier path references resolve to the same Project.
    assert.equal(await this.installation.rpcCall('resolveProjectReference', { source: 'vault', id: project.path }), project.id);
  }
  const links = await this.installation.rpcCall('readThreadLinks', { threadIds: ['thread-1'] }) as Record<string, any>;
  assert.deepEqual(links['thread-1'].project, { source: 'vault', id: this.expected[0].id });
});
/** The folders for Area notes that had none, in path order. */
const folderList = (folders: string) => folders.split(/, | and /).map(folder => JSON.parse(folder) as string).sort();
Then('the first projection makes only the landing note {string}, with {int} Actions, the folders {}, and each People note\'s ID',
  async function (this: UpgradeWorld, path: string, actions: number, folders: string) {
    await areasProjected(this);
    const status = await this.installation.projected();
    assert.deepEqual([status.notUpdated, status.areas.notUpdated], [[], []]);
    const people = [...this.installation.notes.keys()].filter(note => /^People\/[^/]+\.md$/.test(note)).sort();
    // The note GTD made, then its TODO section when it has Actions; each People note's ID.
    assert.deepEqual([[...this.installation.writes].sort(), this.installation.propertyWrites.sort(), [...this.installation.folderAttempts].sort()],
      [['createNote', ...folderList(folders).map(() => 'createFolder'), ...people.map(() => 'writeProperties'),
        ...actions ? ['writeNoteSection'] : []].sort(), people, folderList(folders)]);
    const text = this.installation.notes.get(path)!;
    assert.match(text, /^---\nid: area-[0-9a-f-]+\n---\n/);
    assert.equal([...text.matchAll(/^- \[ \] /gm)].length, actions);
  });
Then('the first projection makes the folders {} and changes nothing else in the vault but each People note\'s ID', async function (this: UpgradeWorld, folders: string) {
  // The first scheduled pass projects the catalog and checks every Action list against its note.
  await this.installation.host.harness.behavior.runSchedule('production-action-delivery');
  const status = await this.installation.projected();
  assert.deepEqual(status.notUpdated, []);
  const people = [...this.installation.notes.keys()].filter(path => /^People\/[^/]+\.md$/.test(path)).sort();
  assert.deepEqual([this.installation.writes, this.installation.propertyWrites.sort(), [...this.installation.folderAttempts].sort()],
    [[...folderList(folders).map(() => 'createFolder'), ...people.map(() => 'writeProperties')], people, folderList(folders)]);
});
Then('no import runs and later GTD changes are kept', async function (this: UpgradeWorld) {
  assert.equal(this.status.state, 'imported');
  const served = await listed(this);
  assert.equal(served.length, this.expected.length);
  assert.ok(!served.some(project => project.title === 'Wash the car'));
  const first = served.find(project => project.id === this.expected[0].id);
  assert.deepEqual([first?.status, first?.deferUntil], ['deferred', '2027-05-01']);
});
Then('GTD shows no Projects and says the import is waiting and why', async function (this: UpgradeWorld) {
  assert.equal(this.status.state, 'waiting');
  assert.equal(this.status.reason, 'vault_incomplete');
  // Projects are never served from Obsidian. Agents learn why they must wait.
  await assert.rejects(listed(this));
  const result = await this.installation.host.harness.behavior.callAgentTool('gtd_list_projects', { status: 'all' }, { threadId: 'operator' });
  assert.ok(typeof result !== 'string' && result.isError);
  const refusal = JSON.parse((result.content as { text: string }[])[0].text);
  assert.equal(refusal.code, 'import_waiting');
  assert.match(refusal.nextAction, /changed nothing in the vault/);
  assert.match(refusal.nextAction, /Reason: vault_incomplete/);
});
Then('the vault is unchanged', function (this: UpgradeWorld) {
  assert.deepEqual(this.installation.writes, []);
});
When('the vault can be read completely and GTD starts again', async function (this: UpgradeWorld) {
  this.installation.incomplete = false;
  await this.installation.restart();
  this.status = await this.installation.startImport();
});
Then('every Project is served from GTD', async function (this: UpgradeWorld) {
  assert.equal(this.status.state, 'imported', JSON.stringify(this.status));
  assert.deepEqual((await listed(this)).map(project => project.id).sort(), this.expected.map(project => project.id).sort());
});
Then('the import runs to completion with no partial catalog', async function (this: UpgradeWorld) {
  assert.equal(this.status.state, 'imported', JSON.stringify(this.status));
  assert.equal(this.status.projects, this.expected.length);
  assert.deepEqual((await listed(this)).map(project => project.id).sort(), this.expected.map(project => project.id).sort());
});

When('I open the imported Project {string}', function (this: UpgradeWorld, title: string) {
  this.opened = this.expected.find(project => project.title === title)!;
});
Then('it shows its relationships and correspondence', async function (this: UpgradeWorld) {
  const reference = { source: 'vault', id: this.opened.id };
  // The panel and the agent tools both accept the stable ID.
  const panel = await this.installation.rpcCall('readRelationships', { ...reference, kind: 'project' }) as any;
  const agent = await this.installation.tool('gtd_list_relationships', { ...reference, kind: 'project' });
  for (const result of [panel, agent]) {
    assert.equal(result.state, 'ready', JSON.stringify(result));
    assert.deepEqual(result.relationships.map((row: { role: string }) => row.role), ['Painter']);
  }
  const mail = await this.installation.rpcCall('readCorrespondence', reference) as any;
  assert.deepEqual(mail.active.links.map((link: { title: string }) => link.title), ['Paint quote']);
  const listed = await this.installation.tool('gtd_list_correspondence', reference);
  assert.equal(JSON.stringify(listed).includes('Paint quote'), true, JSON.stringify(listed));
});
Then('it can be opened in Obsidian', async function (this: UpgradeWorld) {
  const result = await this.installation.rpcCall('listProjects', { status: 'all' }) as { source: any; projects: Listed[] };
  const project = result.projects.find(item => item.id === this.opened.id) as Listed & { notePath?: string };
  const current = [...this.installation.notes.keys()].find(path => this.installation.notes.get(path)!.includes(this.opened.id));
  assert.ok(current && project.notePath === current, `${project.notePath} ${current}`);
  assert.equal(obsidianNoteHref(project.notePath!, result.source.obsidian),
    `obsidian://open?vault=Synthetic&file=${encodeURIComponent(current)}`);
});

// Each of these notes would change if GTD projected what it could read from it.
const unimportable: Record<string, string[]> = {
  'Plan the garden': ['defer_date_invalid'],
  'Learn the cello': ['defer_date_outside_deferred'],
  'Sort the shed': ['defer_date_missing'],
  'Paint the fence': ['duplicate_title'],
};
const reasons = (problems: { title: string; reason: string }[]) => {
  const byTitle: Record<string, string[]> = {};
  for (const { title, reason } of problems) (byTitle[title] ??= []).push(reason);
  return byTitle;
};
Given('an installation with notes GTD cannot import without changing them', function (this: UpgradeWorld) {
  installation(this);
  const notes = this.installation.notes;
  const edit = (path: string, change: (text: string) => string) => notes.set(path, change(notes.get(path)!));
  edit('Projects/Deferred/Plan the garden.md', text => text.replace('defer-until: 2027-03-01', 'defer-until: next spring'));
  edit('Projects/Someday/Learn the cello.md', text => text.replace('---\n\n', 'defer-until: 2027-01-01\n---\n\n'));
  edit('Projects/Fix the gate.md', text => text.replace('"Areas/Work.md"', '"Areas/Gone.md"'));
  notes.set('Projects/Deferred/Sort the shed.md', `---\nid: project-${randomUUID()}\n---\n\n## TODO\n\n`);
  notes.set('Projects/Done/paint the fence.md', `---\nid: project-${randomUUID()}\n---\n\n## TODO\n\n`);
  this.ids.set('vault', JSON.stringify([...notes].sort()));
});
When('I check the catalog before the upgrade', async function (this: UpgradeWorld) {
  await this.installation.ready;
  this.status = await this.installation.cli('catalog', 'check');
});
Then('it lists each such Project with its reason, and the Project whose Areas it cannot read as information, and changes nothing', function (this: UpgradeWorld) {
  assert.equal(this.status.state, 'checked', JSON.stringify(this.status));
  assert.deepEqual(reasons(this.status.problems), { ...unimportable, 'paint the fence': ['duplicate_title'] });
  assert.deepEqual(reasons(this.status.information), { 'Fix the gate': ['area_unresolved'] });
  assert.deepEqual(this.installation.writes, []);
});
Then('the import waits listing the same Projects and nothing in the vault changes', async function (this: UpgradeWorld) {
  assert.equal(this.status.state, 'waiting', JSON.stringify(this.status));
  assert.equal(this.status.reason, 'projects');
  assert.deepEqual(reasons(this.status.problems), { ...unimportable, 'paint the fence': ['duplicate_title'] });
  assert.deepEqual(this.installation.writes, []);
  assert.equal(JSON.stringify([...this.installation.notes].sort()), this.ids.get('vault'));
});

When('an agent assigns {string} to only {string}', async function (this: UpgradeWorld, title: string, area: string) {
  const { id } = this.expected.find(project => project.title === title)!;
  const changed = await this.installation.tool('gtd_change_project', { source: 'vault', id, areaPaths: [area] });
  assert.equal(changed.state, 'applied', JSON.stringify(changed));
});
Then('{string} belongs to only {string}', async function (this: UpgradeWorld, title: string, area: string) {
  assert.deepEqual((await listed(this)).find(project => project.title === title)?.areaIds, [area]);
});
When('an agent creates the Project note {string}', async function (this: UpgradeWorld, path: string) {
  this.status = await this.installation.tool('gtd_create_project_note',
    { source: 'vault', id: path, text: '## Notes\n\nSynthetic.\n', operationId: randomUUID() });
  assert.equal(this.status.state, 'created', JSON.stringify(this.status));
  this.ids.set('path', path);
});
Then('that path refers to the new Project', async function (this: UpgradeWorld) {
  assert.equal(await this.installation.rpcCall('resolveProjectReference', { source: 'vault', id: this.ids.get('path') }), this.status.id);
});
Then('after it is renamed, another Project note at that path is refused', async function (this: UpgradeWorld) {
  const renamed = await this.installation.tool('gtd_change_project', { source: 'vault', id: this.status.id, name: 'Build a barn' });
  assert.equal(renamed.state, 'applied', JSON.stringify(renamed));
  const again = await this.installation.tool('gtd_create_project_note',
    { source: 'vault', id: this.ids.get('path'), text: '', operationId: randomUUID() });
  assert.equal(again.state, 'exists', JSON.stringify(again));
});

const edit = (world: UpgradeWorld, path: string, change: (text: string) => string) =>
  world.installation.notes.set(path, change(world.installation.notes.get(path)!));
const noteOf = (world: UpgradeWorld, title: string) => {
  const { id } = world.expected.find(project => project.title === title)!;
  return [...world.installation.notes].find(([, text]) => text.includes(id))!;
};
async function legacyPlan(world: UpgradeWorld, from: string, to: string) {
  await world.installation.ready;
  const db = world.installation.host.bb.storage.database();
  // The table the earlier Obsidian move workflow kept.
  db.exec(`CREATE TABLE IF NOT EXISTS project_change_plans (id TEXT PRIMARY KEY, created INTEGER NOT NULL, plan TEXT NOT NULL,
    move_op TEXT, attempted TEXT NOT NULL DEFAULT '[]')`);
  db.prepare('INSERT INTO project_change_plans (id, created, plan, move_op) VALUES (?, ?, ?, ?)')
    .run(randomUUID(), Date.now(), JSON.stringify({ source: 'vault', id: from, owner: from, destination: to, status: 'active', threads: [] }), randomUUID());
}

Given('an installation where {string} declares an Area GTD cannot find', function (this: UpgradeWorld, title: string) {
  installation(this);
  edit(this, noteOf(this, title)[0], text => text.replace(/^area: .*$/m, 'area: "Areas/Gone.md"'));
});
Then('everything is imported and {string} is listed with no Areas', async function (this: UpgradeWorld, title: string) {
  assert.equal(this.status.state, 'imported', JSON.stringify(this.status));
  assert.equal(this.status.areasNotRead, 1);
  assert.deepEqual((await listed(this)).find(project => project.title === title)?.areaIds, undefined);
});
When('{string} is renamed to {string} in GTD', async function (this: UpgradeWorld, title: string, name: string) {
  const project = this.expected.find(item => item.title === title)!;
  const result = await this.installation.tool('gtd_change_project', { source: 'vault', id: project.id, name });
  assert.equal(result.state, 'applied', JSON.stringify(result));
  project.title = name;
  await this.installation.projected();
});
Then('its note keeps its Area declaration', function (this: UpgradeWorld) {
  const [path, text] = noteOf(this, 'Fix the side gate');
  assert.equal(path, 'Projects/Fix the side gate.md');
  assert.match(text, /^area: "Areas\/Gone.md"$/m);
});
When('{string} is assigned to {string} in GTD', async function (this: UpgradeWorld, title: string, area: string) {
  const { id } = this.expected.find(item => item.title === title)!;
  const result = await this.installation.tool('gtd_change_project', { source: 'vault', id, areaPaths: [area] });
  assert.equal(result.state, 'applied', JSON.stringify(result));
  await this.installation.projected();
});
Then('its note links to {string}', function (this: UpgradeWorld, area: string) {
  assert.match(noteOf(this, 'Fix the side gate')[1], new RegExp(`^area: "${area}"$`, 'm'));
});

Given('an installation with an unsettled legacy move of {string} from {string}', async function (this: UpgradeWorld, title: string, from: string) {
  installation(this);
  await legacyPlan(this, from, this.expected.find(project => project.title === title)!.path);
});
Given('an unsettled legacy move to {string} from the current path of {string}', async function (this: UpgradeWorld, title: string, other: string) {
  await legacyPlan(this, this.expected.find(project => project.title === other)!.path, this.expected.find(project => project.title === title)!.path);
});
Then('everything is imported', function (this: UpgradeWorld) {
  assert.equal(this.status.state, 'imported', JSON.stringify(this.status));
  assert.equal(this.status.projects, this.expected.length);
});
Then('{string} refers to {string}', async function (this: UpgradeWorld, path: string, title: string) {
  assert.equal(await this.installation.rpcCall('resolveProjectReference', { source: 'vault', id: path }),
    this.expected.find(project => project.title === title)!.id);
});
Then('one earlier path was skipped because it refers to another Project', function (this: UpgradeWorld) {
  assert.deepEqual(this.status.historyAliases, { aliased: 1, skipped: 1 });
});

Given('an installation where the companion folder of {string} is in the Done folder', function (this: UpgradeWorld, title: string) {
  installation(this);
  const folders = this.installation.folders;
  folders[folders.indexOf('Projects/Active/' + title)] = 'Projects/Done/' + title;
  const sketch = this.installation.notes.get(`Projects/Active/${title}/Sketch.md`)!;
  this.installation.notes.delete(`Projects/Active/${title}/Sketch.md`);
  this.installation.notes.set(`Projects/Done/${title}/Sketch.md`, sketch);
});
Then('the import waits because {string} has a note_layout problem', function (this: UpgradeWorld, title: string) {
  assert.equal(this.status.state, 'waiting', JSON.stringify(this.status));
  assert.deepEqual(reasons(this.status.problems), { [title]: ['note_layout'] });
});

When('the vault can be read completely again', async function (this: UpgradeWorld) {
  assert.equal(this.status.reason, 'vault_incomplete');
  this.installation.incomplete = false;
  await this.installation.host.harness.behavior.runSchedule('production-action-delivery');
});
Then('the import completes without another restart', async function (this: UpgradeWorld) {
  const status = await this.installation.cli('catalog', 'status');
  assert.equal(status.state, 'imported', JSON.stringify(status));
  assert.equal(status.projects, this.expected.length);
});

Then('the catalog check lists {string} as information and nothing else', async function (this: UpgradeWorld, title: string) {
  const check = await this.installation.cli('catalog', 'check');
  assert.equal(check.state, 'checked', JSON.stringify(check));
  assert.equal(check.projects, this.expected.length);
  assert.deepEqual(check.problems, []);
  assert.deepEqual(check.information, [{ title, reason: 'area_unresolved' }]);
});

// Areas at the upgrade.
type ListedArea = { id: string; title: string; notePath: string; parentId?: string };
const areaIdPattern = /^area-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
/** Run the scheduled pass until no Area waits for the projection. */
async function areasProjected(world: UpgradeWorld) {
  for (let pass = 0; pass < 20; pass++) {
    await world.installation.host.harness.behavior.runSchedule('production-action-delivery');
    const status = await world.installation.projected();
    if (status.areas.awaitingObsidian === 0) return;
  }
  throw new Error('Areas did not settle');
}
async function areasOf(world: UpgradeWorld) {
  return (await world.installation.rpcCall('listAreas', {}) as { areas: ListedArea[] }).areas;
}
async function areaActions(world: UpgradeWorld, id: string) {
  const { actions } = await world.installation.tool('gtd_list_actions', { source: 'vault', id, kind: 'area' });
  return actions.map((row: { text: string }) => row.text);
}
/** An Action owner GTD kept for an Area before this version, with its Actions. */
async function heldOwner(world: UpgradeWorld, path: string, areaId: string, titles: string[], hold?: 'binding') {
  await world.installation.ready;
  const db = world.installation.host.bb.storage.database();
  const { productionActionRegistry } = await import('../../adapters/project-action-registry.ts');
  const { sqliteProductionActionStore } = await import('../../adapters/action-sqlite.ts');
  const { actionApplication } = await import('../../application/actions.ts');
  const generation = randomUUID(), owner = { kind: 'area' as const, id: generation };
  const actions = actionApplication(sqliteProductionActionStore(db), randomUUID);
  actions.commands.execute({ kind: 'reconcile', requestId: `seed:${generation}`, owner, actions: [] });
  for (const title of titles) actions.commands.execute({ kind: 'add', requestId: randomUUID(), owner, title });
  productionActionRegistry(db).put({ source: 'vault', root: '', projectsFolder: 'Projects', areasFolder: 'Areas', path, kind: 'area', areaId,
    generation, active: true, fingerprint: 'synthetic', observation: 1, baseline: { hash: '', text: '', actions: [] }, ...hold && { hold } });
}

Given('an installation whose Areas are notes with and without an id, a folder, and a nested note a Project is filed in',
  function (this: UpgradeWorld) {
    installation(this);
    const notes = this.installation.notes;
    notes.set('Areas/Home.md', `---\nid: area-${randomUUID()}\n---\n\n## TODO\n\n- [ ] Review the Area\n- [ ] Sweep the porch\n`);
    this.installation.folders.push('Areas/Hobbies', 'Areas/Home');
    notes.set('Areas/Home/Garden.md', '## TODO\n\n- [ ] Water the beds\n');
    const fence = 'Projects/Active/Paint the fence.md';
    notes.set(fence, notes.get(fence)!.replace('area: "Areas/Home.md"', 'area: "Areas/Home/Garden.md"'));
    this.expected.find(project => project.title === 'Paint the fence')!.areaIds = ['Areas/Home/Garden.md'];
  });
Then('every Area is served from GTD with an Area ID, the nested note as a child of its Area, and each Area\'s Actions',
  async function (this: UpgradeWorld) {
    assert.equal(this.status.areas.state, 'imported', JSON.stringify(this.status));
    // The Area that is only a folder gets its landing note from the first projection.
    await areasProjected(this);
    const areas = await areasOf(this);
    assert.deepEqual(areas.map(({ title, notePath }) => [title, notePath]).sort(), [
      ['Garden', 'Areas/Home/Garden.md'], ['Hobbies', 'Areas/Hobbies.md'], ['Home', 'Areas/Home.md'], ['Work', 'Areas/Work.md']]);
    for (const area of areas) assert.match(area.id, areaIdPattern);
    const byTitle = new Map(areas.map(area => [area.title, area]));
    assert.match(this.installation.notes.get('Areas/Home.md')!, new RegExp(`id: ${byTitle.get('Home')!.id}`));
    assert.equal(byTitle.get('Garden')!.parentId, byTitle.get('Home')!.id);
    assert.deepEqual(await areaActions(this, byTitle.get('Home')!.id), ['Review the Area', 'Sweep the porch']);
    assert.deepEqual(await areaActions(this, byTitle.get('Garden')!.id), ['Water the beds']);
    assert.deepEqual(await areaActions(this, byTitle.get('Hobbies')!.id), []);
  });
Then('Projects are filed by Area ID', async function (this: UpgradeWorld) {
  const ids = new Set((await areasOf(this)).map(area => area.id));
  const { projects } = await this.installation.rpcCall('listProjects', { status: 'all' }) as { projects: Listed[] };
  for (const project of projects) for (const id of project.areaIds ?? []) assert.ok(ids.has(id), id);
  assert.deepEqual((await listed(this)).find(project => project.title === 'Paint the fence')?.areaIds, ['Areas/Home/Garden.md']);
});

Given('an installation where GTD holds Actions for {string} and Obsidian now has {string} only as a folder',
  async function (this: UpgradeWorld, path: string, title: string) {
    installation(this);
    this.installation.folders.push(`Areas/${title}`);
    this.installation.notes.set(`Areas/${title}/Plan.md`, '# Plan\n');
    this.ids.set('held', 'area-' + randomUUID());
    await heldOwner(this, path, this.ids.get('held')!, ['Prune the roses', 'Order seeds'], 'binding');
  });
Then('the Area {string} lists the Actions GTD held', async function (this: UpgradeWorld, title: string) {
  assert.equal(this.status.areas.state, 'imported', JSON.stringify(this.status));
  await areasProjected(this);
  const area = (await areasOf(this)).find(row => row.title === title)!;
  assert.equal(area.id, this.ids.get('held'));
  assert.equal(area.notePath, `Areas/${title}.md`);
  assert.deepEqual((await areaActions(this, area.id)).sort(), ['Order seeds', 'Prune the roses']);
});
Then('{string} refers to the Area {string}', async function (this: UpgradeWorld, path: string, title: string) {
  const area = (await areasOf(this)).find(row => row.title === title)!;
  assert.equal(await this.installation.rpcCall('resolveAreaReference', { source: 'vault', id: path }), area.id);
  assert.deepEqual(await areaActions(this, path), await areaActions(this, area.id));
});
Then('{string} refers to the Area {string} for links and tools', async function (this: UpgradeWorld, path: string, title: string) {
  const area = (await areasOf(this)).find(row => row.title === title)!;
  assert.equal(await this.installation.rpcCall('resolveAreaReference', { source: 'vault', id: path }), area.id);
  const detail = await this.installation.tool('gtd_resolve_detail_link', { kind: 'area', source: 'vault', id: path });
  assert.equal(detail.href, panelHref(recordDestination('areas', 'vault', area.id)), JSON.stringify(detail));
});
Then('{string} refers to no Area', async function (this: UpgradeWorld, path: string) {
  assert.equal(await this.installation.rpcCall('resolveAreaReference', { source: 'vault', id: path }), null);
  const result = await this.installation.host.harness.behavior.callAgentTool('gtd_list_actions', { source: 'vault', id: path, kind: 'area' });
  assert.ok(typeof result !== 'string' && result.isError, JSON.stringify(result));
});

Given('an installation where two Area notes declare the same id', function (this: UpgradeWorld) {
  installation(this);
  const id = 'area-' + randomUUID();
  for (const path of ['Areas/Home.md', 'Areas/Work.md']) this.installation.notes.set(path, `---\nid: ${id}\n---\n\n## TODO\n\n`);
});
Given('an installation where an Area note\'s id is not an Area ID', function (this: UpgradeWorld) {
  installation(this);
  this.installation.notes.set('Areas/Home.md', `---\nid: project-${randomUUID()}\n---\n\n## TODO\n\n`);
});
Given('an installation where an Area\'s TODO section cannot be read exactly', function (this: UpgradeWorld) {
  installation(this);
  this.installation.notes.set('Areas/Home.md', '## TODO\n\n- [ ] Sweep the porch\n- [ ] Sweep the porch\n');
});
Given('an installation where GTD holds an Area\'s Actions under another Area\'s ID', async function (this: UpgradeWorld) {
  installation(this);
  this.installation.notes.set('Areas/Home.md', `---\nid: area-${randomUUID()}\n---\n\n## TODO\n\n`);
  await heldOwner(this, 'Areas/Home.md', 'area-' + randomUUID(), ['Sweep the porch']);
});
Given('an installation where GTD holds Actions for an Area note that has gone', async function (this: UpgradeWorld) {
  installation(this);
  await heldOwner(this, 'Areas/Gone.md', 'area-' + randomUUID(), ['Sweep the porch']);
});
Given('an installation where an Action for an Area is still waiting to be saved', async function (this: UpgradeWorld) {
  installation(this);
  await this.installation.ready;
  const command = { kind: 'add_action', requestId: randomUUID(), target: { kind: 'area', source: 'vault', id: 'Areas/Home.md' },
    text: 'Sweep the porch', contexts: [] };
  this.installation.host.bb.storage.database().prepare(`INSERT INTO gtd_mutations (request_id, caller, command, scope, target, state, retry_at)
    VALUES (?, 'inbox-zero', ?, '["obsidian","vault","Projects","Areas",true]', '["vault","Areas/Home.md"]', 'pending', 0)`)
    .run(command.requestId, JSON.stringify(command));
});
Then('the Projects are imported, the Area import waits naming {string}, and the vault is unchanged',
  async function (this: UpgradeWorld, category: string) {
    assert.equal(this.status.state, 'imported', JSON.stringify(this.status));
    assert.equal(this.status.areas.state, 'waiting', JSON.stringify(this.status));
    assert.deepEqual([...new Set(this.status.areas.problems.map((problem: { reason: string }) => problem.reason))], [category]);
    assert.deepEqual(this.installation.writes, []);
  });
Then('the panel and the Area tools say the Area import is waiting for {string}', async function (this: UpgradeWorld, category: string) {
  assert.deepEqual(await this.installation.rpcCall('browseInventory', { includeAreas: true }),
    { waiting: { stage: 'areas', reason: 'areas', categories: [category] } });
  const result = await this.installation.host.harness.behavior.callAgentTool('gtd_list_areas', {}, { threadId: 'operator' });
  assert.ok(typeof result !== 'string' && result.isError);
  const refusal = JSON.parse((result.content as { text: string }[])[0].text);
  assert.equal(refusal.code, 'import_waiting');
  assert.match(refusal.nextAction, new RegExp(`Reason: areas ${category}`));
});

Given('an installation with an unfinished legacy rename of {string} to {string}', async function (this: UpgradeWorld, from: string, to: string) {
  installation(this);
  await this.installation.ready;
  // The table the retired Area rename workflow kept. A rename it never finished is history.
  const db = this.installation.host.bb.storage.database();
  db.exec(`CREATE TABLE IF NOT EXISTS area_renames (
    vault TEXT NOT NULL, source TEXT NOT NULL, destination TEXT NOT NULL, request_id TEXT NOT NULL, scope TEXT NOT NULL,
    plan TEXT NOT NULL, completed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (vault,source,destination,request_id))`);
  db.prepare('INSERT INTO area_renames (vault, source, destination, request_id, scope, plan) VALUES (?, ?, ?, ?, ?, ?)')
    .run('vault', from, to, randomUUID(), '{}', '{}');
});
Then('the Area {string} is imported with the name its note has', async function (this: UpgradeWorld, title: string) {
  assert.equal(this.status.areas.state, 'imported', JSON.stringify(this.status));
  const areas = await areasOf(this);
  assert.deepEqual(areas.filter(area => area.title === title).map(area => area.notePath), [`Areas/${title}.md`]);
  assert.equal(await this.installation.rpcCall('resolveAreaReference', { source: 'vault', id: 'Areas/House.md' }), null);
});

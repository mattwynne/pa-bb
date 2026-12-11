import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { After, Given, Then, When } from '@cucumber/cucumber';
import type { AreaOutcome } from '../../application/areas.ts';
import type { ProjectOutcome } from '../../application/projects.ts';
import { Installation } from '../support/installation.ts';
import type { GtdWorld } from '../support/world.ts';

type AreaWorld = GtdWorld & { areaOutcome?: AreaOutcome | ProjectOutcome; request?: string; before?: string; installation?: Installation;
  threadRequest?: { source: string; id: string; requestId: string }; areaThread?: { threadId: string }; repeated?: { threadId: string } };
const areaOwner = (world: GtdWorld, title: string) => ({ kind: 'area' as const, id: world.area(title).id });
const titles = (world: GtdWorld, owner: { kind: 'project' | 'area'; id: string }) =>
  world.actions.queries.list(owner).map(action => action.title);

Given('a GTD catalog with the top-level Areas {string} and {string}', function (this: AreaWorld, first: string, second: string) {
  this.open();
  this.importAreas([first, second]);
});
Given('the Project {string} filed in {string}', function (this: AreaWorld, title: string, area: string) {
  const created = this.projects.create({ requestId: randomUUID(), title, areaIds: [this.area(area).id] });
  assert.equal(created.state, 'applied');
});
Given('the Area Action {string} in {string}', function (this: AreaWorld, title: string, area: string) {
  this.addAction(area, title, areaOwner(this, area));
});
When('I rename the Area {string} to {string}', async function (this: AreaWorld, from: string, to: string) {
  this.before = this.area(from).id;
  this.areaOutcome = this.areas.rename({ requestId: randomUUID(), id: this.before, title: to });
  await this.catchUp();
});
Then('the Area {string} is the Area that was {string}, with {string} filed in it and the Action {string}',
  function (this: AreaWorld, title: string, _was: string, project: string, action: string) {
    const area = this.area(title);
    assert.equal(area.id, this.before);
    assert.deepEqual(this.byTitle(project).areaIds, [area.id]);
    assert.deepEqual(titles(this, areaOwner(this, title)), [action]);
  });
Then('the journal records the rename once', function (this: AreaWorld) {
  assert.deepEqual(this.areaJournal().filter(entry => entry.command === 'rename').map(entry => entry.areaId), [this.before]);
});
Then('I am told that Area already exists', function (this: AreaWorld) {
  assert.equal(this.areaOutcome?.state, 'exists');
});
Then('the Area {string} keeps its name', function (this: AreaWorld, title: string) {
  assert.equal(this.area(title).id, this.before);
});
When('I rename the Area {string} to {string} twice with the same request', function (this: AreaWorld, from: string, to: string) {
  this.before = this.area(from).id;
  this.request = randomUUID();
  const first = this.areas.rename({ requestId: this.request, id: this.before, title: to });
  assert.equal(first.state, 'applied');
  assert.deepEqual(this.areas.rename({ requestId: this.request, id: this.before, title: to }), first);
});
When('I reuse that request to rename {string} to {string}', function (this: AreaWorld, from: string, to: string) {
  this.areaOutcome = this.areas.rename({ requestId: this.request!, id: this.area(from).id, title: to });
});
Then('I am told the request conflicts', function (this: AreaWorld) {
  assert.equal(this.areaOutcome?.state, 'conflict');
});
When('I file {string} in the nested note {string}', async function (this: AreaWorld, title: string, path: string) {
  const parent = this.area(path.split('/')[1]);
  this.request = randomUUID();
  this.areaOutcome = this.areas.fileProject({ requestId: this.request, projectId: this.byTitle(title).id, areaIds: [],
    children: [{ parentId: parent.id, title: path.split('/').at(-1)!.replace(/\.md$/u, ''), path }] });
  assert.equal(this.areaOutcome.state, 'applied');
  await this.catchUp();
});
When('I file a Project that does not exist in the nested note {string}', function (this: AreaWorld, path: string) {
  this.areaOutcome = this.areas.fileProject({ requestId: randomUUID(), projectId: 'project-' + randomUUID(), areaIds: [],
    children: [{ parentId: this.area('Home').id, title: 'Garden', path }] });
  assert.equal(this.areaOutcome.state, 'not_found');
});
Then('{string} is a child Area of {string}', function (this: AreaWorld, child: string, parent: string) {
  assert.equal(this.area(child).parentId, this.area(parent).id);
});
Then('{string} is filed in {string}', function (this: AreaWorld, project: string, area: string) {
  assert.deepEqual(this.byTitle(project).areaIds, [this.area(area).id]);
});
Then('the child Area was recorded with the filing, under the same request', function (this: AreaWorld) {
  const [entry] = this.areaJournal().filter(row => row.command === 'file_child');
  assert.equal(entry.requestId, this.request);
  assert.ok(this.journal().some(row => row.requestId === this.request));
});
Then('there is no Area {string}', function (this: AreaWorld, title: string) {
  assert.equal(this.areaStore.transaction(() => this.areaStore.list()).filter(area => area.title === title).length, 0);
});
When('I add the Action {string} to the Area {string}', function (this: AreaWorld, title: string, area: string) {
  this.addAction(area, title, areaOwner(this, area));
});
Then('{string} is in the Next Actions of the Area {string}', function (this: AreaWorld, title: string, area: string) {
  assert.deepEqual(this.actions.queries.next(areaOwner(this, area)).map(action => action.title), [title]);
});

// The installed plugin over a synthetic vault.
After(async function (this: AreaWorld) {
  await this.installation?.host.harness.lifecycle.dispose();
});
async function schoolInstallation(world: AreaWorld, options?: ConstructorParameters<typeof Installation>[0]) {
  const installation = world.installation = new Installation(options);
  installation.notes.set('Areas/School.md', '---\nid: area-' + randomUUID() + '\n---\n\n## TODO\n\n- [ ] Review the term\n');
  await installation.imported();
}
Given('an installation that has imported its Areas', async function (this: AreaWorld) { await schoolInstallation(this); });
Given('an installation with a personal BB project that has imported its Areas', async function (this: AreaWorld) {
  await schoolInstallation(this, { sdk: { projects: { list: async () => [{ id: 'personal', kind: 'personal' }] } } });
});
When('Inbox Zero asks GTD to create the Project {string} in {string} with the Action {string}',
  async function (this: AreaWorld, title: string, area: string, action: string) {
    const installation = this.installation!;
    const project = { area: { source: 'vault', id: area }, name: title, projectId: `Projects/${title}.md`, requestId: randomUUID() };
    assert.equal(await installation.rpcCall('requestProjectCreation', project), 'accepted');
    const add = { requestId: randomUUID(), target: { source: 'vault', id: project.projectId, kind: 'project' }, text: action, contexts: [],
      afterProject: project.requestId };
    assert.equal(await installation.rpcCall('addAction', add), 'accepted');
    await installation.host.harness.behavior.runSchedule('deliver-mutations');
    for (const { requestId } of [project, add]) assert.equal(await installation.rpcCall('mutationOutcome', { requestId }), 'applied');
  });
When('an agent creates the Project {string} in {string} and adds the Action {string} to it',
  async function (this: AreaWorld, title: string, area: string, action: string) {
    const installation = this.installation!;
    const { areas } = await installation.tool('gtd_list_areas', {}) as { areas: { id: string; notePath: string }[] };
    const created = await installation.tool('gtd_create_project_in_area', { source: 'vault', id: areas.find(row => row.notePath === area)!.id,
      name: title });
    assert.equal(created.state, 'created', JSON.stringify(created));
    const added = await installation.tool('gtd_add_action', { source: 'vault', id: created.id, kind: 'project', text: action });
    assert.equal(added.outcome, 'saved_in_gtd', JSON.stringify(added));
  });
Then('{string} is listed for {string}', async function (this: AreaWorld, action: string, title: string) {
  const { projects } = await this.installation!.rpcCall('listProjects', { status: 'all' }) as { projects: { id: string; title: string }[] };
  const { id } = projects.find(project => project.title === title)!;
  const { actions } = await this.installation!.tool('gtd_list_actions', { source: 'vault', id, kind: 'project' });
  assert.deepEqual(actions.map((row: { text: string }) => row.text), [action]);
});
When('someone changes the Action {string} to {string} in the note {string}',
  function (this: AreaWorld, from: string, to: string, path: string) {
    const notes = this.installation!.notes;
    notes.set(path, notes.get(path)!.replace(`- [ ] ${from}\n`, `- [ ] ${to}\n`));
  });
When('GTD checks Obsidian for changes', async function (this: AreaWorld) {
  await this.installation!.host.harness.behavior.runSchedule('production-action-delivery');
});
Then('the Area {string} lists {string} and not {string}', async function (this: AreaWorld, path: string, now: string, before: string) {
  const { actions } = await this.installation!.tool('gtd_list_actions', { source: 'vault', id: path, kind: 'area' });
  const texts = actions.map((row: { text: string }) => row.text);
  assert.deepEqual(texts, [now], JSON.stringify(texts));
  assert.ok(!texts.includes(before));
});

async function nestedInstallation(world: AreaWorld, declared: boolean) {
  const installation = world.installation = new Installation();
  installation.notes.set('Areas/Home.md', (declared ? `---\nid: area-${randomUUID()}\n---\n\n` : '') + '## TODO\n\n- [ ] Review the Area\n');
  installation.folders.push('Areas/Home');
  installation.notes.set('Areas/Home/Garden.md', '## TODO\n\n- [ ] Water the beds\n');
  installation.notes.set('Projects/Active/Paint the fence.md', `---\nid: project-${randomUUID()}\narea: "Areas/Home/Garden.md"\n---\n\n## TODO\n\n`);
  await installation.imported();
}
const areaId = async (world: AreaWorld, title: string) => {
  const { areas } = await world.installation!.tool('gtd_list_areas', {}) as { areas: { id: string; title: string; notePath: string }[] };
  return areas.find(area => area.title === title)!;
};
const listed = async (world: AreaWorld, id: string) => (await world.installation!.tool('gtd_list_actions', { source: 'vault', id, kind: 'area' }))
  .actions.map((row: { text: string }) => row.text);
Given('an installation whose Area {string} has a folder with the nested note {string} a Project is filed in',
  async function (this: AreaWorld, _area: string, _note: string) { await nestedInstallation(this, true); });
Given('an installation whose Area {string} has no id and has a folder with the nested note {string} a Project is filed in',
  async function (this: AreaWorld, _area: string, _note: string) { await nestedInstallation(this, false); });
Given('Obsidian refuses the next folder move', function (this: AreaWorld) { this.installation!.refuseFolderMove = true; });
When('an agent renames the Area {string} to {string}', async function (this: AreaWorld, from: string, to: string) {
  const outcome = await this.installation!.tool('gtd_rename_area', { source: 'vault', id: (await areaId(this, from)).id, newFilename: to + '.md' });
  assert.equal(outcome.state, 'applied', JSON.stringify(outcome));
});
When('Obsidian catches up', async function (this: AreaWorld) {
  // A pass that Obsidian refused is retried by the next one, as the schedule does.
  for (let pass = 0; pass < 3; pass++) {
    await this.installation!.host.harness.behavior.runSchedule('production-action-delivery');
    await this.installation!.projected().catch(() => undefined);
  }
  await this.installation!.projected();
});
When('someone adds the Action {string} to the note {string}', function (this: AreaWorld, action: string, path: string) {
  const notes = this.installation!.notes;
  assert.ok(notes.has(path), [...notes.keys()].join(', '));
  notes.set(path, notes.get(path)!.trimEnd() + `\n- [ ] ${action}\n`);
});
When('an agent adds the Action {string} to the Area {string}', async function (this: AreaWorld, action: string, title: string) {
  const added = await this.installation!.tool('gtd_add_action', { source: 'vault', id: (await areaId(this, title)).id, kind: 'area', text: action });
  assert.ok(!added.isError, JSON.stringify(added));
});
Then('the Area {string} and its note {string} list {string}, {string} and {string}',
  async function (this: AreaWorld, title: string, path: string, first: string, second: string, third: string) {
    const actions = [first, second, third];
    assert.deepEqual((await listed(this, (await areaId(this, title)).id)).sort(), [...actions].sort());
    const note = this.installation!.notes.get(path) ?? '';
    for (const action of actions) assert.ok(note.includes(`- [ ] ${action}`), note);
  });
Then('the Area {string} is at {string} with its folder, and lists {string} and {string}',
  async function (this: AreaWorld, title: string, path: string, first: string, second: string) {
    const actions = [first, second];
    const area = await areaId(this, title);
    assert.equal(area.notePath, path);
    assert.ok(this.installation!.folders.includes(path.slice(0, -3)), this.installation!.folders.join(', '));
    assert.deepEqual((await listed(this, area.id)).sort(), [...actions].sort());
  });
const spawns = (world: AreaWorld) => world.installation!.host.harness.inspection.sdk.callsTo('threads.spawn')
  .map(([call]) => call as { projectId: string; title: string; pluginMetadata: Record<string, unknown> });
When('an agent starts a thread for the Area {string}', async function (this: AreaWorld, title: string) {
  const area = await areaId(this, title);
  this.threadRequest = { source: 'vault', id: area.id, requestId: randomUUID() };
  this.areaThread = await this.installation!.tool('gtd_create_area_thread', this.threadRequest);
});
Then('a personal thread titled {string} is started, linked to the Area {string}', async function (this: AreaWorld, title: string, area: string) {
  const [spawn] = spawns(this);
  assert.deepEqual([spawn.projectId, spawn.title], ['personal', title]);
  assert.deepEqual(spawn.pluginMetadata, { area: { source: 'vault', id: (await areaId(this, area)).id }, creationRequest: this.threadRequest!.requestId });
  assert.match(this.areaThread!.threadId, /^thread-/);
});
When('the agent asks again with the same request', async function (this: AreaWorld) {
  this.repeated = await this.installation!.tool('gtd_create_area_thread', this.threadRequest);
});
Then('no second thread is started', function (this: AreaWorld) {
  assert.equal(spawns(this).length, 1);
  assert.deepEqual(this.repeated, this.areaThread);
});

// An Area that is only a folder, in an installation: GTD gives it a landing note, then its TODO section.
Given('an installation whose Area {string} is only a folder holding the note {string}, and Obsidian refuses new notes',
  async function (this: AreaWorld, title: string, nested: string) {
    const installation = this.installation = new Installation();
    installation.folders.push(`Areas/${title}`);
    installation.notes.set(nested, '## Notes\n\nCompost first.\n');
    installation.project('Projects/Active/Plant the beds.md', '## TODO\n\n', { area: `"Areas/${title}/"` });
    installation.refuseNotes = true;
    await installation.imported();
    this.before = JSON.stringify([[...installation.notes].sort(), [...installation.folders].sort()]);
  });
When('an agent adds the Actions {string}, {string} and {string} to the Area {string}',
  async function (this: AreaWorld, first: string, second: string, third: string, title: string) {
    const { id } = await areaId(this, title);
    for (const text of [first, second, third]) {
      const added = await this.installation!.tool('gtd_add_action', { source: 'vault', id, kind: 'area', text });
      assert.equal(added.outcome, 'saved_in_gtd', JSON.stringify(added));
    }
  });
When('Obsidian takes new notes again', function (this: AreaWorld) { this.installation!.refuseNotes = false; });
Then('GTD\'s out-of-step view says of the Area {string}: {string}', async function (this: AreaWorld, title: string, words: string) {
  const { id } = await areaId(this, title);
  const view = await this.installation!.tool('gtd_read_in_step', {});
  assert.deepEqual(view.holds.filter((hold: { id: string }) => hold.id === id).map((hold: { part: string; words: string }) => [hold.part, hold.words]),
    [['note', words]]);
});
Then('the note {string} declares the Area {string} and lists {string}, {string} and {string}, in GTD\'s order',
  async function (this: AreaWorld, path: string, title: string, first: string, second: string, third: string) {
    const text = this.installation!.notes.get(path);
    assert.ok(text, [...this.installation!.notes.keys()].join(', '));
    const { id } = await areaId(this, title);
    // The frontmatter GTD made, then only the TODO section the Action delivery wrote.
    assert.ok(text.startsWith(`---\nid: ${id}\n---\n\n## TODO\n`), text);
    assert.deepEqual([...text.matchAll(/^#+ (.*)$/gm)].map(match => match[1]), ['TODO']);
    assert.deepEqual([...text.matchAll(/^- \[ \] (.*)$/gm)].map(match => match[1]), [first, second, third]);
    assert.deepEqual(await listed(this, id), [first, second, third]);
  });
Then('GTD lists the Area {string} at {string}, and its out-of-step view shows nothing held or waiting',
  async function (this: AreaWorld, title: string, path: string) {
    const area = await areaId(this, title) as { notePath: string; obsidian?: string };
    assert.deepEqual([area.notePath, area.obsidian], [path, undefined]);
    const view = await this.installation!.tool('gtd_read_in_step', {});
    assert.deepEqual([view.holds, view.writing.count], [[], 0]);
  });
Then('only that note was added to the vault, and nothing else in it changed', function (this: AreaWorld) {
  const installation = this.installation!;
  const [notes, folders] = JSON.parse(this.before!) as [[string, string][], string[]];
  const now = [...installation.notes].sort();
  assert.deepEqual(now.filter(([path]) => !notes.some(([was]) => was === path)).length, 1);
  assert.deepEqual(now.filter(([path]) => notes.some(([was]) => was === path)), notes);
  assert.deepEqual([...installation.folders].sort(), folders);
});
Then('the Area {string} lists {string}, {string} and {string}', async function (this: AreaWorld, path: string, first: string, second: string, third: string) {
  assert.deepEqual(await listed(this, path), [first, second, third]);
});
When('an agent saves the Standard {string} for the Area {string}', async function (this: AreaWorld, text: string, title: string) {
  const ref = { source: 'vault', id: (await areaId(this, title)).id };
  const read = await this.installation!.tool('gtd_read_area_standard', ref);
  assert.equal(typeof read.hash, 'string', JSON.stringify(read));
  const saved = await this.installation!.tool('gtd_save_area_standard', { ...ref, text, expectedHash: read.hash, operationId: randomUUID() });
  assert.equal(saved.outcome, 'saved_in_gtd', JSON.stringify(saved));
});
Then('the note {string} has the Standard {string}', function (this: AreaWorld, path: string, text: string) {
  const note = this.installation!.notes.get(path) ?? '';
  assert.match(note, new RegExp(`## Standard\\n\\n${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n`), note);
});

// An Area that is only a folder whose note Obsidian holds in an unresolved sync conflict.
Given('an installation whose Area {string} is only a folder holding the note {string}, and Obsidian has an unresolved sync conflict on {string}',
  async function (this: AreaWorld, title: string, nested: string, path: string) {
    const installation = this.installation = new Installation();
    installation.folders.push(`Areas/${title}`);
    installation.notes.set(nested, '## Notes\n\nCompost first.\n');
    installation.conflictedNotes.add(path);
    await installation.imported();
  });
When('the conflict is resolved in Obsidian, leaving {string} with the Area {string}\'s id and:',
  async function (this: AreaWorld, path: string, title: string, body: string) {
    const installation = this.installation!;
    installation.conflictedNotes.delete(path);
    installation.notes.set(path, `---\nid: ${(await areaId(this, title)).id}\n---\n\n${body}\n`);
    this.before = JSON.stringify([[...installation.notes].sort(), [...installation.folders].sort()]);
  });
Then('the note {string} is as the conflict left it, and no note was created', function (this: AreaWorld, path: string) {
  const installation = this.installation!;
  const [notes, folders] = JSON.parse(this.before!) as [[string, string][], string[]];
  assert.equal(installation.notes.get(path), new Map(notes).get(path));
  assert.deepEqual([[...installation.notes].sort(), [...installation.folders].sort()], [notes, folders]);
});
Then('GTD reads the Standard of the Area {string} as {string}', async function (this: AreaWorld, title: string, text: string) {
  const read = await this.installation!.tool('gtd_read_area_standard', { source: 'vault', id: (await areaId(this, title)).id });
  assert.equal(read.text, text, JSON.stringify(read));
});
Then('the Area {string} lists {string}, {string}, {string} and {string}',
  async function (this: AreaWorld, path: string, first: string, second: string, third: string, fourth: string) {
    assert.deepEqual(await listed(this, path), [first, second, third, fourth]);
  });
Then('the note {string} has the task lines:', function (this: AreaWorld, path: string, lines: string) {
  const note = this.installation!.notes.get(path) ?? '';
  assert.deepEqual(note.split('\n').filter(line => line.startsWith('- [')), lines.split('\n'), note);
});
Then('GTD logged that it took in the note\'s lines: {string}', function (this: AreaWorld, counts: string) {
  const lines = (this.installation!.host.harness.inspection.logEntries as { message: string }[]).map(entry => entry.message)
    .filter(message => message.startsWith('GTD ownership stage=bind'));
  assert.deepEqual(lines, [`GTD ownership stage=bind outcome=taken_in ${counts}`]);
});

// What a run of minute checks logged about the projection, and the notes GTD asked Obsidian to create.
type Checks = { logs: number; creates: number; folders: number };
const checksFrom = (world: AreaWorld): Checks => ({ logs: world.installation!.host.harness.inspection.logEntries.length,
  creates: world.installation!.createAttempts.length, folders: world.installation!.folderAttempts.length });
const since = (world: AreaWorld) => {
  const { logs, creates } = (world as AreaWorld & { checks: Checks }).checks;
  return { projection: (world.installation!.host.harness.inspection.logEntries.slice(logs) as { message: string }[])
    .map(entry => entry.message).filter(message => message.startsWith('GTD projection')),
  creates: world.installation!.createAttempts.slice(creates) };
};
When('GTD runs its minute checks {int} more times', async function (this: AreaWorld, times: number) {
  (this as AreaWorld & { checks: Checks }).checks = checksFrom(this);
  for (let pass = 0; pass < times; pass++) await this.installation!.host.harness.behavior.runSchedule('production-action-delivery');
  await this.installation!.projected();
});
Then('in those checks GTD logged nothing about the projection and asked Obsidian to create nothing', function (this: AreaWorld) {
  assert.deepEqual(since(this), { projection: [], creates: [] });
});
Then('in those checks GTD logged one projection line, that it was complete, and asked Obsidian to create nothing', function (this: AreaWorld) {
  const { projection, creates } = since(this);
  assert.equal(projection.length, 1, projection.join('\n'));
  assert.match(projection[0]!, /^GTD projection outcome=complete areas=1 /);
  assert.deepEqual(creates, []);
});
Given('an installation whose Area {string} is only a folder holding the note {string}, and someone\'s note {string} without an id',
  async function (this: AreaWorld, title: string, nested: string, path: string) {
    const installation = this.installation = new Installation();
    installation.folders.push(`Areas/${title}`);
    installation.notes.set(nested, '## Notes\n\nCompost first.\n');
    installation.refuseNotes = true;
    await installation.imported();
    // The owner's own note appears after the import, while Obsidian has refused GTD's.
    installation.notes.set(path, '## Notes\n\nMine.\n');
    installation.refuseNotes = false;
  });
When('someone adds the Area {string}\'s id to the note {string}', async function (this: AreaWorld, title: string, path: string) {
  const installation = this.installation!;
  installation.notes.set(path, `---\nid: ${(await areaId(this, title)).id}\n---\n${installation.notes.get(path)}`);
});
When('an hour passes and GTD runs its minute checks {int} more times', async function (this: AreaWorld, times: number) {
  const now = Date.now;
  Date.now = () => now() + 61 * 60_000;
  try {
    (this as AreaWorld & { checks: Checks }).checks = checksFrom(this);
    for (let pass = 0; pass < times; pass++) await this.installation!.host.harness.behavior.runSchedule('production-action-delivery');
    await this.installation!.projected();
  } finally { Date.now = now; }
});

// 056 (18b): every Area with a note has its companion folder.
Given('an installation whose Areas {string} and {string} are notes without folders, and Obsidian cannot make folders',
  async function (this: AreaWorld, first: string, second: string) {
    const installation = this.installation = new Installation();
    for (const title of [first, second]) installation.notes.set(`Areas/${title}.md`, '## TODO\n\n');
    installation.lacksFolderCreate = true;
    await installation.imported();
    this.before = JSON.stringify([[...installation.notes].sort(), [...installation.folders].sort()]);
  });
Then('in those checks GTD logged nothing about the projection and asked Obsidian to make no folder', function (this: AreaWorld) {
  const { folders } = (this as AreaWorld & { checks: Checks }).checks;
  assert.deepEqual([since(this).projection, this.installation!.folderAttempts.slice(folders)], [[], []]);
});
When('Obsidian can make folders', function (this: AreaWorld) {
  this.installation!.lacksFolderCreate = false;
});
Then('in those checks GTD logged one projection line, that it was complete with {int} folders made', function (this: AreaWorld, made: number) {
  const { projection } = since(this);
  assert.equal(projection.length, 1, projection.join('\n'));
  assert.match(projection[0]!, new RegExp(`^GTD projection outcome=complete areas=0 folders=${made} .* vault_changes=${made} failed=0$`));
});
Then('only the empty folders {} were added to the vault, and nothing else in it changed', function (this: AreaWorld, list: string) {
  const installation = this.installation!;
  const [notes, folders] = JSON.parse(this.before!) as [[string, string][], string[]];
  const expected = list.split(/, | and /).map(folder => JSON.parse(folder) as string);
  assert.deepEqual([...installation.notes].sort(), notes);
  assert.deepEqual([...installation.folders].sort(), [...folders, ...expected].sort());
});

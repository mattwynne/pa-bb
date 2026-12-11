import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { After, Given, Then, When } from '@cucumber/cucumber';
import type { StandardOutcome } from '../../application/areas.ts';
import { Installation } from '../support/installation.ts';
import { areaId, bodySection, type GtdWorld } from '../support/world.ts';

type StandardWorld = GtdWorld & {
  standardOutcome?: StandardOutcome; areaOutcome?: { state: string }; request?: string; seen?: string;
  installation?: Installation; before?: unknown; status?: any;
  toolOutcome?: { operationId: string; outcome: string; reason?: string }; lastSave?: Record<string, unknown>; standards0?: unknown;
  dropped?: { path: string; problem: string };
  /** What the last check of the Area notes counted. */
  checked?: { takenIn: number; unread: number; held: number; cleared: number };
};
/** Steps write a newline in a Standard as `\n`. */
const text = (value: string) => value.replaceAll('\\n', '\n');
const view = (world: GtdWorld, title: string) => {
  const shown = world.standards.view(world.area(title).id);
  assert.ok(shown, `${title} has no Standard`);
  return shown;
};
const save = (world: StandardWorld, title: string, draft: string, expectedVersion = view(world, title).version, requestId: string = randomUUID()) => {
  world.request = requestId;
  return world.standardOutcome = world.standards.save({ requestId, id: world.area(title).id, text: text(draft), expectedVersion });
};
const standardJournal = (world: GtdWorld) => world.areaJournal().filter(entry => entry.command.startsWith('standard'));

// Saving.
When('I save the Standard {string} for {string}', async function (this: StandardWorld, draft: string, title: string) {
  save(this, title, draft);
  if (this.vault) await this.catchUp();
});
Then('the Standard of {string} is {string}', function (this: StandardWorld, title: string, expected: string) {
  assert.equal(view(this, title).text, text(expected));
});
Then('the journal records the Standard save once', function (this: StandardWorld) {
  const saves = standardJournal(this).filter(entry => entry.command === 'standard');
  assert.equal(saves.length, 1);
  assert.equal(saves[0]!.requestId, this.request);
});
When('I save the Standard {string} for {string} twice with the same request', function (this: StandardWorld, draft: string, title: string) {
  const version = view(this, title).version;
  const first = save(this, title, draft, version);
  assert.equal(first.state, 'applied');
  assert.deepEqual(save(this, title, draft, version, this.request), first);
});
When('I reuse that request to save the Standard {string} for {string}', function (this: StandardWorld, draft: string, title: string) {
  this.areaOutcome = save(this, title, draft, view(this, title).version, this.request);
});
Given('I have read the Standard of {string}', function (this: StandardWorld, title: string) {
  this.seen = view(this, title).version;
});
Given('the Standard of {string} is then saved as {string}', function (this: StandardWorld, title: string, draft: string) {
  assert.equal(save(this, title, draft).state, 'applied');
});
When('I save the Standard {string} for {string} from what I read', function (this: StandardWorld, draft: string, title: string) {
  save(this, title, draft, this.seen);
});
Then('I am told the Standard changed', function (this: StandardWorld) {
  assert.equal(this.standardOutcome?.state, 'changed');
});
Then('the save is {word}', function (this: StandardWorld, state: string) {
  assert.equal(this.standardOutcome?.state, state);
  if (state !== 'applied') assert.equal(standardJournal(this).length, 0);
});
Given('GTD has imported their Standards, which are empty', function (this: StandardWorld) {
  this.areaStore.transaction(() => { for (const area of this.areaStore.list()) this.areaStore.putStandard(area.id,
    { text: '', revision: 0, baseline: '', version: null, pending: false, failure: null }); });
});
Given('the Area {string} that is only a folder', function (this: StandardWorld, title: string) {
  this.areaStore.transaction(() => this.areaStore.add({ id: 'area-' + randomUUID(), title, parentId: null, folder: true }, `Areas/${title}/`));
});
Then('{string} has no Standard and saving one is refused', function (this: StandardWorld, title: string) {
  const { id } = this.area(title);
  assert.equal(this.standards.view(id), undefined);
  assert.equal(this.standards.save({ requestId: randomUUID(), id, text: 'Prune in spring.', expectedVersion: 'a'.repeat(64) }).state, 'invalid');
});

// The projection and the take-in, over a synthetic vault.
const areaNotes = (world: GtdWorld) => world.areaCatalog!.listed().filter(area => area.notePath?.endsWith('.md'))
  .map(area => ({ id: area.id, title: area.title, path: area.notePath! }));
const noteBody = (world: GtdWorld, title: string) => {
  const entry = world.vault!.entries.get(areaId(title));
  assert.ok(entry && 'body' in entry, `No note for ${title}`);
  return entry;
};
Given('GTD has imported the Areas, and {string} has the Standard {string}', async function (this: StandardWorld, title: string, standard: string) {
  this.vault!.entries.set(areaId(title), { properties: {}, body: `\n## Standard\n\n${standard}\n\n## TODO\n\n- [ ] Fix the gate\n` });
  this.importAreas(['Home', 'Work']);
  // Each Area note has its folder, as the owner keeps them, so GTD has none to make.
  for (const name of ['Home', 'Work']) this.vault!.folders.add(`Areas/${name}`);
  assert.deepEqual(await this.importStandards(areaNotes(this)), { state: 'imported', standards: 1 });
  const first = await this.settle();
  assert.deepEqual([first.failed, first.changed], [0, 0]);
  this.vaultBefore = this.vault!.snapshot();
  this.ids.set('writes before import', String(this.vault!.writes));
});
Then('the note for the Area {string} has the Standard {string} and is otherwise unchanged', function (this: StandardWorld, title: string, standard: string) {
  const before = new Map(JSON.parse(this.vaultBefore!)[0] as [string, { properties: Record<string, unknown>; body: string }][]);
  const was = before.get(areaId(title))!;
  const now = noteBody(this, title);
  assert.deepEqual(now, { properties: was.properties, body: bodySection(was.body, 'Standard').put(text(standard)) });
  assert.equal(bodySection(now.body, 'Standard').text, text(standard));
  this.vaultBefore = this.vault!.snapshot();
  this.ids.set('writes before import', String(this.vault!.writes));
});
Then('the note for the Area {string} still has the Standard {string}', function (this: StandardWorld, title: string, standard: string) {
  assert.equal(bodySection(noteBody(this, title).body, 'Standard').text, standard);
});
Then('the note for the Area {string} has the Standard {string}', function (this: StandardWorld, title: string, standard: string) {
  assert.equal(bodySection(noteBody(this, title).body, 'Standard').text, standard);
});
Then('another projection pass writes nothing', async function (this: StandardWorld) {
  const writes = this.vault!.writes;
  const pass = await this.project();
  assert.deepEqual([pass.standards, pass.failed, this.vault!.writes], [0, 0, writes]);
});
Then('GTD shows nothing waiting for Standards', function (this: StandardWorld) {
  assert.deepEqual([this.areaCatalog!.standardCounts().awaitingObsidian, this.areaCatalog!.standardFailures()], [0, []]);
  for (const { id } of areaNotes(this)) assert.equal(this.standards.view(id)?.notUpdated, undefined);
});
Then('GTD shows that Obsidian is not yet updated for the Standard of {string} because {word}', function (this: StandardWorld, title: string, reason: string) {
  const { id } = this.area(title);
  assert.deepEqual(this.areaCatalog!.standardFailures(), [{ id, reason }]);
  assert.deepEqual(view(this, title).notUpdated, { id, reason });
  assert.equal(this.areaCatalog!.standardCounts().awaitingObsidian, 1);
});
Given('the child Area {string} of {string} with its note and no Standard section', async function (this: StandardWorld, child: string, parent: string) {
  const path = `Areas/${parent}/${child}.md`;
  this.vault!.folders.add(`Areas/${parent}`);
  this.vault!.entries.set(path, { properties: {}, body: '## TODO\n\n- [ ] Water the beds\n' });
  const outcome = this.areas.fileProject({ requestId: randomUUID(), projectId: this.byTitle('Paint the fence').id, areaIds: [],
    children: [{ parentId: this.area(parent).id, title: child, path }] });
  assert.equal(outcome.state, 'applied');
  await this.settle();
  this.vaultBefore = this.vault!.snapshot();
});
When('someone changes the Standard of {string} to {string} in Obsidian', function (this: StandardWorld, title: string, standard: string) {
  const entry = noteBody(this, title);
  this.vault!.entries.set(areaId(title), { ...entry, body: bodySection(entry.body, 'Standard').put(text(standard)) });
});
When('someone adds the Action {string} to the Area note {string} in Obsidian', function (this: StandardWorld, action: string, title: string) {
  const entry = noteBody(this, title);
  this.vault!.entries.set(areaId(title), { ...entry, body: entry.body.trimEnd() + `\n- [ ] ${action}\n` });
});
When('GTD checks the Area notes', async function (this: StandardWorld) {
  this.checked = await this.standards.refresh(areaNotes(this), this.standardSource, AbortSignal.timeout(5_000));
});
Then('GTD\'s check of the Area notes held {int} note(s) and found nothing unread', function (this: StandardWorld, held: number) {
  assert.deepEqual([this.checked?.held, this.checked?.unread], [held, 0]);
});
When('the sync conflict on {string} is resolved in Obsidian', function (this: StandardWorld, path: string) {
  this.vault!.conflicted.delete(path);
});
When('the sync conflict on {string} is resolved in Obsidian by removing the note', function (this: StandardWorld, path: string) {
  this.vault!.conflicted.delete(path);
  this.vault!.entries.delete(path);
});
Then('the journal records that GTD took in the Standard of {string} once', function (this: StandardWorld, title: string) {
  const observed = standardJournal(this).filter(entry => entry.command === 'standard_observed');
  assert.deepEqual(observed.map(entry => entry.areaId), [this.area(title).id]);
});
Given('Obsidian\'s section writer refuses every save', function (this: StandardWorld) { this.vault!.refuseSections = true; });
When('Obsidian\'s section writer accepts saves again', function (this: StandardWorld) { this.vault!.refuseSections = false; });
Then('the projection does not try it again', async function (this: StandardWorld) {
  const [refuse, writes, body] = [this.vault!.refuseSections, this.vault!.writes, noteBody(this, 'Home').body];
  this.vault!.refuseSections = false;
  const pass = await this.project();
  this.vault!.refuseSections = refuse;
  assert.deepEqual([pass.standards, this.vault!.writes, noteBody(this, 'Home').body], [0, writes, body]);
});
Then('GTD shows that the Standard of {string} waits because {word}', function (this: StandardWorld, title: string, reason: string) {
  const { id } = this.area(title);
  assert.deepEqual([this.areaCatalog!.standardFailures(), this.areaCatalog!.standardCounts().awaitingObsidian], [[{ id, reason }], 0]);
  assert.deepEqual(view(this, title).notUpdated, { id, reason });
});
Then('the journal records no Standard taken in', function (this: StandardWorld) {
  assert.equal(standardJournal(this).filter(entry => entry.command === 'standard_observed').length, 0);
});

// The installed plugin over a synthetic vault.
After(async function (this: StandardWorld) {
  await this.installation?.host.harness.lifecycle.dispose();
  this.installation = undefined;
});
const homeNote = (standard = 'Sweep weekly.') => `---\nid: area-${randomUUID()}\n---\n\n## Standard\n\n${standard}\n\n## TODO\n\n- [ ] Review the Area\n\n` +
  '## Relationships\n\n| Person | Role |\n| --- | --- |\n| [[People/Alex Example]] | Owner |\n';
const area = async (world: StandardWorld, title: string) => {
  const { areas } = await world.installation!.tool('gtd_list_areas', {}) as { areas: { id: string; title: string; notePath: string }[] };
  const found = areas.find(row => row.title === title);
  assert.ok(found, `No Area ${title}`);
  return { source: 'vault', id: found.id };
};
const readTool = async (world: StandardWorld, title: string) => world.installation!.tool('gtd_read_area_standard', await area(world, title));
const saveTool = async (world: StandardWorld, input: Record<string, unknown>) => {
  world.lastSave = input;
  return world.toolOutcome = await world.installation!.tool('gtd_save_area_standard', input);
};
Given('an installation whose Area {string} has a Standard, an Action and a Relationships table', async function (this: StandardWorld, title: string) {
  const installation = this.installation = new Installation();
  installation.folders.push('People');
  installation.notes.set('People/Alex Example.md', '# Alex\n');
  installation.notes.set(areaId(title), homeNote());
  await installation.imported();
});
Given('someone changes the Standard in the note {string} to {string} in Obsidian', function (this: StandardWorld, path: string, standard: string) {
  const notes = this.installation!.notes;
  notes.set(path, notes.get(path)!.replace(/## Standard\n\n[^\n]*\n/, `## Standard\n\n${standard}\n`));
});
When('an agent saves the Standard {string} for {string}', async function (this: StandardWorld, draft: string, title: string) {
  const { hash } = await readTool(this, title);
  await saveTool(this, { ...await area(this, title), text: draft, expectedHash: hash, operationId: randomUUID() });
});
When('an agent gives {string} the role {string} on the Area {string}', async function (this: StandardWorld, name: string, role: string, title: string) {
  const { people } = await this.installation!.tool('gtd_list_people', {}) as { people: { id: string; name: string }[] };
  const person = people.find(row => row.name === name)!.id;
  const outcome = await this.installation!.tool('gtd_update_relationships', { ...await area(this, title), kind: 'area', requestId: randomUUID(),
    changes: [{ operation: 'set', person, role }] });
  assert.equal(outcome.outcome, 'applied', JSON.stringify(outcome));
});
Then('the note {string} has the Standard {string}, the Action {string} and the role {string}',
  function (this: StandardWorld, path: string, standard: string, action: string, role: string) {
    const note = this.installation!.notes.get(path)!;
    assert.match(note, new RegExp(`## Standard\\n\\n${standard.replaceAll('.', '\\.')}\\n\\n## TODO`));
    assert.ok(note.includes(`- [ ] ${action}\n`), 'Action missing');
    assert.ok(note.includes(`| [[People/Alex Example]] | ${role} |`), 'Role missing');
  });
Then('catalog status shows nothing waiting for Standards', async function (this: StandardWorld) {
  const { areas } = await this.installation!.cli('catalog', 'status');
  assert.deepEqual([areas.standards.state, areas.standards.awaitingObsidian, areas.standards.notUpdated], ['imported', 0, []]);
});
Then('catalog status shows the Standard of one Area not updated because {word}', async function (this: StandardWorld, reason: string) {
  const { areas } = await this.installation!.cli('catalog', 'status');
  const home = await area(this, 'Home');
  assert.deepEqual([areas.standards.awaitingObsidian, areas.standards.notUpdated], [1, [{ id: home.id, reason }]]);
  // The Area page and the agent read the same hold.
  const shown = await this.installation!.host.harness.behavior.callRpc('readAreaStandard', { source: 'vault', id: areaId('Home') });
  assert.deepEqual((shown as { notUpdated?: unknown }).notUpdated, { id: home.id, reason });
  assert.deepEqual((await readTool(this, 'Home')).notUpdated, { id: home.id, reason });
});
Then('the panel and the agent tool show the Standard {string} for {string}', async function (this: StandardWorld, standard: string, title: string) {
  const panel = await this.installation!.host.harness.behavior.callRpc('readAreaStandard', { source: 'vault', id: areaId(title) });
  assert.deepEqual(await readTool(this, title), panel);
  assert.equal((panel as { text: string }).text, standard);
});
When('an agent saves the Standard {string} for {string} from a version read before the panel saved {string}',
  async function (this: StandardWorld, draft: string, title: string, panelDraft: string) {
    const { hash } = await readTool(this, title);
    const panel = await this.installation!.host.harness.behavior.callRpc('saveAreaStandard',
      { source: 'vault', id: areaId(title), text: panelDraft, expectedHash: hash, operationId: randomUUID() });
    assert.equal((panel as { outcome: string }).outcome, 'saved_in_gtd');
    await saveTool(this, { ...await area(this, title), text: draft, expectedHash: hash, operationId: randomUUID() });
  });
Then('the agent is told the Standard changed, and the Standard is {string}', async function (this: StandardWorld, standard: string) {
  assert.deepEqual([this.toolOutcome?.outcome, this.toolOutcome?.reason], ['not_saved', 'changed']);
  assert.equal((await readTool(this, 'Home')).text, standard);
});
Then('the agent is told the Standard cannot be saved', function (this: StandardWorld) {
  assert.deepEqual([this.toolOutcome?.outcome, this.toolOutcome?.reason], ['not_saved', 'invalid_section']);
});
When('an agent repeats its last save with the same operation ID', async function (this: StandardWorld) {
  this.standards0 = this.toolOutcome;
  await saveTool(this, this.lastSave!);
});
Then('the agent gets the same outcome', function (this: StandardWorld) {
  assert.deepEqual(this.toolOutcome, this.standards0);
});
Then('no log entry contains the text of a Standard', function (this: StandardWorld) {
  const logs = JSON.stringify(this.installation!.host.harness.inspection.logEntries);
  for (const standard of ['Sweep weekly.', 'Sweep often.', 'Sweep daily.']) assert.ok(!logs.includes(standard), 'A log entry holds a Standard');
});

// The first import.
const snapshot = (installation: Installation) => ({ notes: JSON.stringify([...installation.notes].sort()), writes: installation.writes.length });
Given('an installation whose Area notes have Standards and whose nested note a Project is filed in has none', function (this: StandardWorld) {
  const installation = this.installation = new Installation({ rpc: ({ method, input }) => {
    const dropped = this.dropped;
    if (method !== 'noteEvidence' || input.requiredSection !== 'Standard' || !dropped || input.path !== dropped.path) return undefined;
    const { problem } = dropped;
    this.dropped = undefined;
    if (problem === 'cannot be reached') { installation.offline = true; throw new Error('Obsidian is not connected'); }
    if (problem === 'has an unresolved sync conflict') { installation.conflictedNotes.add(input.path); return undefined; }
    installation.notes.delete(input.path);
    if (problem.includes('cannot be listed completely')) installation.incomplete = true;
    return undefined;
  } });
  installation.notes.set('Areas/Home.md', homeNote().replace('| [[People/Alex Example]] | Owner |\n', ''));
  installation.notes.set('Areas/Work.md', '## Standard\n\n### Weekly\n\nClear the desk.\n\n## TODO\n\n- [ ] Review the Area\n');
  // Each Area note has its folder, as the owner keeps them, so GTD has none to make.
  installation.folders.push('Areas/Home', 'Areas/Work', 'Areas/Home/Garden');
  installation.notes.set('Areas/Home/Garden.md', '## TODO\n\n- [ ] Water the beds\n');
  installation.project('Projects/Active/Paint the fence.md', '## TODO\n\n', { area: 'Areas/Home/Garden.md' });
  this.before = snapshot(installation);
});
Given('the note {string} has two Standard sections', function (this: StandardWorld, path: string) {
  const notes = this.installation!.notes;
  notes.set(path, notes.get(path)! + '\n## Standard\n\nA second one.\n');
  this.before = snapshot(this.installation!);
});
When('the note {string} has one Standard section again and GTD starts again', async function (this: StandardWorld, path: string) {
  const notes = this.installation!.notes;
  notes.set(path, notes.get(path)!.replace('\n## Standard\n\nA second one.\n', ''));
  await this.installation!.restart();
  await this.installation!.startImport();
  for (let attempt = 0; attempt < 400; attempt++) {
    this.status = await this.installation!.cli('catalog', 'status');
    if (!['not_started', 'running'].includes(this.status.areas.standards.state)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
});
const expectedStandards = { Home: 'Sweep weekly.', Work: '### Weekly\n\nClear the desk.', Garden: '' };
const served = async (world: StandardWorld) => Object.fromEntries(await Promise.all(Object.keys(expectedStandards)
  .map(async title => [title, (await readTool(world, title)).text])));
Then('every Standard is served from GTD and the nested note\'s Area has an empty one', async function (this: StandardWorld) {
  assert.equal(this.status.areas.standards.state, 'imported', JSON.stringify(this.status.areas.standards));
  assert.equal(this.status.areas.standards.standards, 2);
  assert.deepEqual(await served(this), expectedStandards);
});
Then('no Standard import runs and the Standards are the same', async function (this: StandardWorld) {
  const imports = this.installation!.host.harness.inspection.logEntries.filter(entry => JSON.stringify(entry).includes('standard_import'));
  assert.equal(imports.length, 0);
  assert.deepEqual(await served(this), expectedStandards);
});
Then('the Standard import waits with the category {word}, and the panel and the agent say so', async function (this: StandardWorld, category: string) {
  const { standards } = this.status.areas;
  assert.deepEqual([standards.state, standards.reason, [...new Set(standards.problems.map((row: { reason: string }) => row.reason))]],
    ['waiting', 'standards', [category]]);
  const waiting = { waiting: { stage: 'standards', reason: 'standards', categories: [category] } };
  assert.deepEqual(await readTool(this, 'Home'), waiting);
  assert.deepEqual(await this.installation!.host.harness.behavior.callRpc('readAreaStandard', { source: 'vault', id: 'Areas/Home.md' }), waiting);
});
Given('the note {string} {}just before GTD reads its Standard', function (this: StandardWorld, path: string, problem: string) {
  this.dropped = { path, problem: problem.trim() };
  this.before = { notes: JSON.stringify([...this.installation!.notes].sort()), writes: this.installation!.writes.length };
});
Then('the Standard import has finished and {string} has an empty Standard', async function (this: StandardWorld, title: string) {
  assert.equal(this.status.areas.standards.state, 'imported', JSON.stringify(this.status.areas.standards));
  assert.equal(this.status.areas.standards.standards, 1);
  assert.equal((await readTool(this, title)).text, '');
  assert.equal((await readTool(this, 'Home')).text, 'Sweep weekly.');
});
Then('GTD wrote nothing to the vault', function (this: StandardWorld) {
  assert.equal(this.installation!.writes.length, (this.before as { writes: number }).writes);
});
Then('the Standard of {string} waits until GTD has read its note, and a save is refused until then', function (this: StandardWorld, title: string) {
  const { id } = this.area(title);
  assert.equal(this.standards.view(id), null);
  assert.equal(this.standards.save({ requestId: randomUUID(), id, text: 'Water before nine.', expectedVersion: 'a'.repeat(64) }).state, 'not_read');
});

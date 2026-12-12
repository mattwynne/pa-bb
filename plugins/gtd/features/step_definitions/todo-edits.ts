import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Given, Then, When } from '@cucumber/cucumber';
import type { GtdWorld } from '../support/world.ts';
import type { Installation } from '../support/installation.ts';
import { offlineInstallation } from '../support/offline.ts';
import { holdWords } from '../../domain/hold-words.ts';

type Action = { line: number; text: string; status: string; id: string };
type EditWorld = GtdWorld & { installation?: Installation; projectId: string; ids: Map<string, string>;
  writes: number; onSectionTask?: () => void; onSectionWrite?: () => void };
const path = 'Projects/Fence.md';
const note = (world: EditWorld) => world.installation!.notes.get(path)!;
const setNote = (world: EditWorld, text: string) => {
  assert.notEqual(text, note(world));
  world.writes = world.installation!.writes.length;
  world.installation!.notes.set(path, text);
};
const read = async (world: EditWorld) => await world.installation!.rpcCall('readNoteActions',
  { kind: 'project', source: 'vault', id: world.projectId }) as { version: string; actions: Action[]; notUpdated?: { reason: string } };
const titles = (text: string) => [...text.matchAll(/"([^"]+)"/g)].map(([, title]) => title!);
const noteLines = (world: EditWorld) => [...note(world).matchAll(/^(?:-|\d+\.) \[(.)\] (.+)$/gm)].map(([, mark, title]) => ({ mark, title }));

Given('GTD keeps a Project whose note lists {string}, {string}, {string} and {string}',
  async function (this: EditWorld, a: string, b: string, c: string, d: string) {
    const actions = [a, b, c, d];
    const body = `---\nid: project-${randomUUID()}\n---\n\n## TODO\n\n${actions.map(title => `- [ ] ${title}\n`).join('')}`;
    this.installation = await offlineInstallation(new Map([[path, body]]), {
      sdk: { projects: { list: async () => [{ id: 'personal', kind: 'personal' }] } }, dependencies: { askActionThreadTitle: async () => { throw new Error('No model'); } }, rpc: call => {
        if (call.method === 'readSectionTask') this.onSectionTask?.();
        if (call.method === 'writeNoteSection') this.onSectionWrite?.();
        return undefined;
      },
    });
    const { projects } = await this.installation.rpcCall('browseInventory', { includeAreas: true }) as { projects: { projects: { id: string }[] } };
    this.projectId = projects.projects[0]!.id;
    this.ids = new Map((await read(this)).actions.map(action => [action.text, action.id]));
    assert.deepEqual([...this.ids.keys()], actions);
  });

When('someone rewrites {string} as {string} and {string} as {string} in the note',
  function (this: EditWorld, a: string, aNew: string, b: string, bNew: string) {
    setNote(this, note(this).replace(`] ${a}\n`, `] ${aNew}\n`).replace(`] ${b}\n`, `] ${bNew}\n`));
  });
When('someone rewrites {string} as {string} in the note', function (this: EditWorld, from: string, to: string) {
  setNote(this, note(this).replace(`] ${from}\n`, `] ${to}\n`));
});
When("someone changes the note's TODO section to:", function (this: EditWorld, section: string) {
  setNote(this, note(this).replace(/## TODO\n\n[\s\S]*$/, `## TODO\n\n${section}\n`));
});
When('someone deletes the line {string} in the note', function (this: EditWorld, title: string) {
  // The last line with these words, as the owner removes the one they added.
  const at = note(this).lastIndexOf(`] ${title}\n`), start = note(this).lastIndexOf('\n', at) + 1;
  setNote(this, note(this).slice(0, start) + note(this).slice(at + title.length + 3));
});
When('someone adds a second {string} line to the note', function (this: EditWorld, title: string) {
  setNote(this, note(this) + `- [ ] ${title}\n`);
});
Given('the note will change once more while GTD reads it', function (this: EditWorld) {
  // Between the TODO audit's two reads of the note, as an edit arriving from another device does.
  this.onSectionTask = () => {
    this.onSectionTask = undefined;
    this.installation!.notes.set(path, note(this).replace('] Paint the fence\n', '] Paint the fence and the gate\n'));
  };
});
When("GTD's TODO audit runs", async function (this: EditWorld) { await this.installation!.nextMinute(); });
When("GTD's TODO audit runs twice, a minute apart", async function (this: EditWorld) {
  for (let pass = 0; pass < 2; pass++) await this.installation!.nextMinute();
});
Given('Obsidian is not answering', function (this: EditWorld) { this.installation!.offline = true; });
Given('Obsidian answers again', function (this: EditWorld) { this.installation!.offline = false; });
Given('the owner starts a thread from {string}', async function (this: EditWorld, title: string) {
  const { version, actions } = await read(this);
  const started = await this.installation!.rpcCall('startActionThread', { kind: 'project', source: 'vault', id: this.projectId,
    requestId: randomUUID(), line: actions.find(action => action.text === title)!.line, version }) as { threadId?: string };
  assert.ok(started.threadId, JSON.stringify(started));
});
Given('an agent renames {string} to {string} in GTD', async function (this: EditWorld, from: string, to: string) {
  const { version, actions } = await read(this);
  const saved = await this.installation!.tool('gtd_edit_action', { kind: 'project', source: 'vault', id: this.projectId,
    line: actions.find(action => action.text === from)!.line, version, text: to });
  assert.equal(saved.outcome, 'saved_in_gtd', JSON.stringify(saved));
});

Then(/^GTD's actions are (.+), as the note lists them$/, async function (this: EditWorld, expected: string) {
  const listed = (await read(this)).actions;
  assert.deepEqual(listed.map(action => action.text), titles(expected));
  assert.deepEqual(noteLines(this).map(line => line.title), titles(expected));
  assert.deepEqual(listed.map(action => action.status === 'done'), noteLines(this).map(line => line.mark === 'x'));
});
Then('{string} and {string} have gone from GTD, as deleted lines do', async function (this: EditWorld, a: string, b: string) {
  const ids = new Set((await read(this)).actions.map(action => action.id));
  for (const title of [a, b]) assert.ok(!ids.has(this.ids.get(title)!), title);
});
Then('{string} is the action that was {string}', async function (this: EditWorld, now: string, before: string) {
  assert.equal((await read(this)).actions.find(action => action.text === now)?.id, this.ids.get(before));
});
Then('{string} and {string} keep their identity', async function (this: EditWorld, a: string, b: string) {
  const { actions } = await read(this);
  for (const title of [a, b]) assert.equal(actions.find(action => action.text === title)?.id, this.ids.get(title), title);
});
Then('{string} is done', async function (this: EditWorld, title: string) {
  assert.equal((await read(this)).actions.find(action => action.text === title)?.status, 'done');
});
Then('{string} is in progress, with the identity it had', async function (this: EditWorld, title: string) {
  const action = (await read(this)).actions.find(action => action.text === title);
  assert.deepEqual([action?.status, action?.id], ['in_progress', this.ids.get(title)]);
});
Then('nothing is held for the Project', async function (this: EditWorld) {
  assert.equal((await read(this)).notUpdated, undefined);
  const view = await this.installation!.rpcCall('readInStep', {}) as { holds: unknown[] };
  assert.deepEqual(view.holds, []);
});
Then('nothing is held for the Project and GTD wrote nothing to the note', async function (this: EditWorld) {
  assert.equal((await read(this)).notUpdated, undefined);
  assert.deepEqual(((await this.installation!.rpcCall('readInStep', {})) as { holds: unknown[] }).holds, []);
  assert.deepEqual(this.installation!.writes.slice(this.writes), []);
});
Then("the Project's actions are held, with these words on the page and in the Obsidian view:", async function (this: EditWorld, words: string) {
  const { notUpdated } = await read(this);
  assert.ok(notUpdated);
  assert.equal(holdWords('project', 'todo', notUpdated.reason), words);
  const view = await this.installation!.rpcCall('readInStep', {}) as { holds: { part: string; words: string }[] };
  assert.deepEqual(view.holds.map(hold => [hold.part, hold.words]), [['todo', words]]);
});
Given('an agent deletes {string} in GTD, and the deletion waits to be written as earlier versions of GTD left it',
  async function (this: EditWorld, title: string) {
    const { version, actions } = await read(this);
    const deleted = await this.installation!.tool('gtd_delete_action', { kind: 'project', source: 'vault', id: this.projectId,
      line: actions.find(action => action.text === title)!.line, version });
    assert.equal(deleted.outcome, 'saved_in_gtd', JSON.stringify(deleted));
    const db = this.installation!.host.bb.storage.database();
    const { generation } = db.prepare('SELECT generation FROM gtd_production_owners WHERE path = ?').get(path) as { generation: string };
    db.prepare("INSERT INTO gtd_production_requests VALUES ('legacy-delete', ?, 'legacy', 'pending', ?, ?, NULL)")
      .run(generation, this.ids.get(title)!, JSON.stringify({ actionId: this.ids.get(title), values: null }));
  });
Then('{string} is a new action', async function (this: EditWorld, title: string) {
  const id = (await read(this)).actions.find(action => action.text === title)?.id;
  assert.ok(id && ![...this.ids.values()].includes(id));
});
Then('the waiting deletion needs attention', function (this: EditWorld) {
  const db = this.installation!.host.bb.storage.database();
  assert.deepEqual(db.prepare("SELECT state FROM gtd_production_requests WHERE id = 'legacy-delete'").get(), { state: 'needs_attention' });
});
Given('an agent adds {string} in GTD', async function (this: EditWorld, title: string) {
  const added = await this.installation!.tool('gtd_add_action', { kind: 'project', source: 'vault', id: this.projectId, text: title });
  assert.equal(added.outcome, 'saved_in_gtd', JSON.stringify(added));
});
Given('an agent marks {string} in progress in GTD', async function (this: EditWorld, title: string) {
  const { version, actions } = await read(this);
  const saved = await this.installation!.tool('gtd_edit_action', { kind: 'project', source: 'vault', id: this.projectId,
    line: actions.find(action => action.text === title)!.line, version, status: 'in_progress' });
  assert.equal(saved.outcome, 'saved_in_gtd', JSON.stringify(saved));
});
Given("the note's tasks are numbered, and GTD has taken that in", async function (this: EditWorld) {
  let n = 0;
  setNote(this, note(this).replace(/^- \[/gm, () => `${++n}. [`));
  for (let pass = 0; pass < 2; pass++) await this.installation!.nextMinute();
  assert.equal((await read(this)).notUpdated, undefined);
});
Then(/^GTD's page lists (.+)$/, async function (this: EditWorld, expected: string) {
  assert.deepEqual((await read(this)).actions.map(action => action.text), titles(expected));
});
When('someone ticks {string} in the note', function (this: EditWorld, title: string) {
  setNote(this, note(this).replace(`- [ ] ${title}\n`, `- [x] ${title}\n`));
});
Given('an agent deletes {string} in GTD', async function (this: EditWorld, title: string) {
  const { version, actions } = await read(this);
  const deleted = await this.installation!.tool('gtd_delete_action', { kind: 'project', source: 'vault', id: this.projectId,
    line: actions.find(action => action.text === title)!.line, version });
  assert.equal(deleted.outcome, 'saved_in_gtd', JSON.stringify(deleted));
});
const otherHeading = '## Notes\n\nThe shop shuts at six.\n\n';
Given('the owner will write under another heading of the note while GTD writes it', function (this: EditWorld) {
  // Between GTD's read of the note and its write, as an edit arriving from another device does.
  this.onSectionWrite = () => {
    this.onSectionWrite = undefined;
    this.installation!.notes.set(path, note(this).replace('## TODO\n', otherHeading + '## TODO\n'));
  };
});
Then('the note still has what the owner wrote under the other heading', function (this: EditWorld) {
  assert.ok(note(this).includes(otherHeading + '## TODO\n'));
});

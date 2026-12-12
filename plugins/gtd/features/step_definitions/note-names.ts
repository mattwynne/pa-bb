import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { Before, Given, Then, When } from '@cucumber/cucumber';
import type { GtdWorld } from '../support/world.ts';
import { Installation } from '../support/installation.ts';
import { props } from '../support/obsidian-stand-in.ts';
import { looked } from './note-edits.ts';

/** The world note-edits.ts keeps, and what these steps add: each Project as the Background left it. */
type NameWorld = GtdWorld & { installation?: Installation; now: number; table: Record<string, string>[]; areaNames: string[];
  current: string; projectIds: Map<string, string>; writesAt: number; loggedAt: number;
  /** Each Project's row and note text, by the name it was given, as GTD first kept it. */
  kept: Map<string, { id: string; title: string; status: string; path: string; text: string }>;
  /** The note's text when the owner last renamed it. */
  leftText?: string;
  /** The line the owner cut from a note, and the ID of the Action it was. */
  cut?: { line: string; id: string };
  /** The ID of the Action the Project was given, and the line the owner is typing. */
  givenAction?: { id: string; title: string }; typing?: string };
// Skipped until built; GTD_WIP runs them.
Before({ tags: '@wip' }, () => process.env.GTD_WIP ? undefined : 'skipped');
const folderOf = { Active: 'Projects/Active', Deferred: 'Projects/Deferred', Someday: 'Projects/Someday', Done: 'Projects/Done' } as const;
const db = (world: NameWorld) => world.installation!.host.bb.storage.database();
const row = (world: NameWorld, id: string) => db(world).prepare('SELECT * FROM gtd_projects WHERE id = ?').get(id) as
  { id: string; title: string; status: string; area_ids: string; defer_until: string | null; path: string };
/** The note at this path that declares a Project's ID: a Project note, not a note in its folder. */
const projectNote = (world: NameWorld, name: string) => {
  const found = [...world.installation!.notes].filter(([path, text]) => /^Projects\/(?:[^/]+\/)?[^/]+\.md$/.test(path) &&
    posix.basename(path, '.md') === name && props(text).id);
  assert.equal(found.length, 1, `one note named ${name}`);
  return { path: found[0]![0], text: found[0]![1], id: props(found[0]![1]).id as string };
};
const notesOf = (world: NameWorld, id: string) => [...world.installation!.notes].filter(([, text]) => props(text).id === id);
const mark = (world: NameWorld) => {
  world.writesAt = world.installation!.writes.length;
  world.loggedAt = messages(world).length;
};
const messages = (world: NameWorld) => (world.installation!.host.harness.inspection.logEntries as { message: string }[]).map(entry => entry.message);
/** The names this feature uses, which no log line may hold. */
const names = ['Passport', 'passport', 'garden', 'Garden', 'summer', 'ukulele', 'banjo', 'Family', 'Projects/', 'Plan 2027'];

Given('GTD keeps these Projects, each with its note, and their names come from the notes:', async function (this: NameWorld, table) {
  this.table = table.hashes();
  this.now = Date.parse('2026-12-11T20:00:00Z');
  const installation = this.installation = new Installation({ sdk: { projects: { list: async () => [{ id: 'personal', kind: 'personal' }] } },
    dependencies: { askActionThreadTitle: async () => { throw new Error('No model'); } }, clock: () => this.now,
    settings: { automaticReactivation: true } });
  for (const area of new Set(this.table.flatMap(row => row.Areas ? [row.Areas] : []))) {
    installation.notes.set(`Areas/${area}.md`, `---\nid: area-${randomUUID()}\n---\n\n## TODO\n\n`);
    installation.folders.push(`Areas/${area}`);
  }
  this.projectIds = new Map();
  for (const row of this.table) {
    const path = `${folderOf[row.Status as keyof typeof folderOf]}/${row.Project}.md`;
    this.projectIds.set(row.Project!, installation.project(path, '## TODO\n\n', {
      ...(row.Areas && { area: `Areas/${row.Areas}.md` }), ...(row['Defer until'] && { 'defer-until': row['Defer until'] }) }));
  }
  await installation.imported();
  await looked(this as never);
  this.kept = new Map([...this.projectIds].map(([name, id]) => {
    const kept = row(this, id);
    return [name, { id, title: kept.title, status: kept.status, path: kept.path, text: installation.notes.get(kept.path)! }];
  }));
  mark(this);
});

Given('{string} has a folder of supplementary notes', function (this: NameWorld, name: string) {
  const folder = projectNote(this, name).path.slice(0, -3);
  this.installation!.folders.push(folder);
  this.installation!.notes.set(`${folder}/Forms.md`, '# Forms\n');
  mark(this);
});
Given('{string} has the Action {string} and a linked thread', async function (this: NameWorld, name: string, action: string) {
  const id = this.projectIds.get(name)!;
  const added = await this.installation!.tool('gtd_add_action', { source: 'vault', id, kind: 'project', text: action });
  assert.equal(added.outcome, 'saved_in_gtd', JSON.stringify(added));
  this.givenAction = { id: (await actionsFor(this, id)).actions.find(row => row.text === action)!.id, title: action };
  // A thread BB has, linked to the Project in GTD's record.
  this.installation!.links.set('thread-1', id);
  db(this).prepare('INSERT OR REPLACE INTO gtd_thread_links VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('thread-1', 'project', 'vault', id, 'Camp research', 0, this.now, this.now);
  await looked(this as never);
  mark(this);
});

/** The owner renames a Project note in Obsidian, in its folder or into another, and Obsidian updates the links to it. */
function rename(world: NameWorld, from: string, to: string, folder?: string) {
  const notes = world.installation!.notes, note = projectNote(world, from);
  const destination = `${folder ?? posix.dirname(note.path)}/${to}.md`;
  assert.ok(!notes.has(destination), destination);
  notes.delete(note.path);
  notes.set(destination, note.text);
  for (const [path, text] of notes) if (text.includes(`[[${from}]]`)) notes.set(path, text.replaceAll(`[[${from}]]`, `[[${to}]]`));
  world.current = note.id;
  world.leftText = note.text;
  mark(world);
}
const actionsFor = async (world: NameWorld, id: string) => (await world.installation!.rpcCall('readNoteActions',
  { kind: 'project', source: 'vault', id })) as { actions: { id: string; text: string; status: string }[] };
const actionsOf = (world: NameWorld) => actionsFor(world, world.current);
When('the owner cuts the line {string} from the note {string} in Obsidian', async function (this: NameWorld, title: string, name: string) {
  const note = projectNote(this, name), line = `- [ ] ${title}\n`;
  assert.ok(note.text.includes(line), title);
  this.current = note.id;
  this.cut = { line, id: (await actionsOf(this)).actions.find(action => action.text === title)!.id };
  this.installation!.notes.set(note.path, note.text.replace(line, ''));
});
When('the owner pastes the line back into the note {string} in Obsidian', function (this: NameWorld, name: string) {
  const note = projectNote(this, name);
  this.installation!.notes.set(note.path, note.text.replace(/\n*$/, '\n') + this.cut!.line);
});
When('GTD looks a minute later', async function (this: NameWorld) {
  this.now += 60_000;
  await this.installation!.host.harness.behavior.runSchedule('production-action-delivery');
  await this.installation!.projected();
});
Then('it still has the Action {string}, as it was', async function (this: NameWorld, title: string) {
  assert.deepEqual((await actionsOf(this)).actions.map(({ id, text }) => [id, text]), [[this.cut!.id, title]]);
});
Then('the note {string} lists {string}', function (this: NameWorld, name: string, title: string) {
  assert.ok(projectNote(this, name).text.includes(`] ${title}\n`));
});
When('the owner renames the note {string} to {string} in Obsidian', function (this: NameWorld, from: string, to: string) {
  rename(this, from, to);
});
Given('the owner renamed the note {string} to {string} and GTD has looked at it', async function (this: NameWorld, from: string, to: string) {
  rename(this, from, to);
  await looked(this as never);
  mark(this);
});
function renameFolder(world: NameWorld, from: string, to: string) {
  const installation = world.installation!, note = projectNote(world, from);
  const folder = note.path.slice(0, -3), destination = `${posix.dirname(folder)}/${to}`;
  assert.ok(installation.folders.includes(folder));
  installation.folders = installation.folders.map(path => path === folder ? destination : path);
  installation.notes = new Map([...installation.notes].map(([path, text]) =>
    [path.startsWith(folder + '/') ? destination + path.slice(folder.length) : path, text]));
  world.current = note.id;
  mark(world);
}
When('the owner renames only the folder {string} to {string} in Obsidian', function (this: NameWorld, from: string, to: string) {
  renameFolder(this, from, to);
});
Given('the owner renamed only the folder {string} to {string} and GTD has looked at it', async function (this: NameWorld, from: string, to: string) {
  renameFolder(this, from, to);
  await looked(this as never);
  mark(this);
});
When('the owner duplicates the note {string} as {string} in Obsidian', function (this: NameWorld, from: string, to: string) {
  const note = projectNote(this, from);
  this.installation!.notes.set(`${posix.dirname(note.path)}/${to}.md`, note.text);
  this.current = note.id;
  mark(this);
});
When('the owner deletes the note {string} in Obsidian', function (this: NameWorld, name: string) {
  const [path] = [...this.installation!.notes.keys()].filter(path => /^Projects\//.test(path) && posix.basename(path, '.md') === name);
  this.installation!.notes.delete(path!);
  mark(this);
});
Given('an agent renamed {string} to {string}', async function (this: NameWorld, name: string, to: string) {
  const id = this.projectIds.get(name)!;
  const answer = await this.installation!.tool('gtd_change_project', { source: 'vault', requestId: randomUUID(), id, name: to });
  assert.ok(['applied', 'unchanged', 'renamed'].includes(answer.state), JSON.stringify(answer));
  await looked(this as never);
  this.projectIds.set(to, id);
  this.current = id;
  mark(this);
});
Given('Obsidian refuses to move notes', function (this: NameWorld) { this.installation!.refuseMoves = true; });
When('Obsidian moves notes again', function (this: NameWorld) { this.installation!.refuseMoves = false; });

/** GTD from before this slice kept no record of the names it wrote to its notes. */
async function startedTakingIn(world: NameWorld) {
  db(world).prepare("DELETE FROM gtd_project_fields WHERE field = 'name'").run();
  await world.installation!.restart();
  await world.installation!.ready;
  mark(world);
}
Given('GTD started taking in renamed notes', function (this: NameWorld) { return startedTakingIn(this); });
Given('the note {string} was already called {string} when GTD started taking in renamed notes',
  async function (this: NameWorld, from: string, to: string) {
    const notes = this.installation!.notes, note = projectNote(this, from);
    notes.delete(note.path);
    notes.set(`${posix.dirname(note.path)}/${to}.md`, note.text);
    this.current = note.id;
    await startedTakingIn(this);
  });

Then('GTD calls the Project {string} in every list', async function (this: NameWorld, title: string) {
  assert.equal(row(this, this.current).title, title);
  const { projects } = await this.installation!.tool('gtd_list_projects', { status: 'all' }) as { projects: { id: string; title: string }[] };
  assert.deepEqual(projects.filter(project => project.id === this.current).map(project => project.title), [title]);
  const listed = await this.installation!.tool('gtd_list_projects', { status: 'all' }) as { projects: { id: string; title: string }[] };
  assert.deepEqual(listed.projects.filter(project => project.id === this.current).map(project => project.title), [title]);
  this.projectIds.set(title, this.current);
});
Then(/^its note is "([^"]+)"(, as the owner left it)?$/, function (this: NameWorld, path: string, unchanged?: string) {
  assert.deepEqual(notesOf(this, this.current).map(([at]) => at), [path]);
  if (unchanged) assert.equal(this.installation!.notes.get(path), this.leftText);
});
Then('the Project that was {string} is called {string}', function (this: NameWorld, was: string, title: string) {
  assert.equal(row(this, this.projectIds.get(was)!).title, title);
});
Then('its folder of supplementary notes is {string}', function (this: NameWorld, folder: string) {
  const installation = this.installation!;
  const holding = installation.folders.filter(path => installation.notes.has(`${path}/Forms.md`));
  assert.deepEqual(holding, [folder]);
});
Then('the folder {string} is as the owner left it', function (this: NameWorld, folder: string) {
  assert.ok(this.installation!.folders.includes(folder), folder);
  assert.equal(this.installation!.notes.get(`${folder}/Forms.md`), '# Forms\n');
});
Then(/^the (?:Done|Active) Project "([^"]+)" and its note are as they were$/, function (this: NameWorld, name: string) {
  const kept = this.kept.get(name)!, now = row(this, kept.id);
  assert.deepEqual([now.title, now.status, now.path], [kept.title, kept.status, kept.path]);
  assert.equal(this.installation!.notes.get(kept.path), kept.text);
});
Then(/^it has the Action "([^"]+)", the linked thread, the Area "([^"]+)" and is Deferred until (\S+)$/,
  async function (this: NameWorld, action: string, area: string, date: string) {
    const { actions } = await this.installation!.tool('gtd_list_actions', { source: 'vault', id: this.current, kind: 'project' });
    assert.deepEqual(actions.map((row: { text: string }) => row.text), [action]);
    const links = await this.installation!.rpcCall('readThreadLinks', { threadIds: ['thread-1'] }) as Record<string, { project?: unknown }>;
    assert.deepEqual(links['thread-1']!.project, { source: 'vault', id: this.current });
    const now = row(this, this.current);
    const areas = (JSON.parse(now.area_ids) as string[]).map(id => (db(this).prepare('SELECT title FROM gtd_areas WHERE id = ?').get(id) as { title: string }).title);
    assert.deepEqual([areas, now.status, now.defer_until], [[area], 'deferred', date]);
  });

const takenIn = (world: NameWorld) => (db(world).prepare(
  "SELECT count(*) AS n FROM gtd_project_journal WHERE project_id = ? AND command = 'rename' AND request_id LIKE 'obsidian:%'").get(world.current) as { n: number }).n;
Then('GTD took no rename in', function (this: NameWorld) { assert.equal(takenIn(this), 0); });
Then('GTD took one rename in', function (this: NameWorld) { assert.equal(takenIn(this), 1); });
Then('nothing more was written to the vault', function (this: NameWorld) {
  assert.deepEqual(this.installation!.writes.slice(this.writesAt), []);
});
/** GTD's log lines since the owner's last change, which never name a Project, an Area or a path. */
function logged(world: NameWorld, pattern: RegExp) {
  for (const line of messages(world)) for (const name of names) assert.ok(!line.includes(name), line);
  return messages(world).slice(world.loggedAt).filter(line => pattern.test(line));
}
Then('GTD logged taking in one rename, with no names', function (this: NameWorld) {
  assert.deepEqual(logged(this, /field=name/), ['GTD note_fields stage=projection outcome=taken_in field=name numbered=0']);
});
Then('GTD logged one dropped name, with no names', function (this: NameWorld) {
  assert.deepEqual(logged(this, /outcome=dropped/), ['GTD note_fields stage=projection outcome=dropped field=name']);
});
Then('GTD logged one held name, with no names', function (this: NameWorld) {
  assert.deepEqual(logged(this, /outcome=held/), ['GTD note_fields stage=projection outcome=held field=name reason=note_differs_name']);
});

type View = { holds: { id: string; part: string; reason: string; words: string }[]; dropped: { id: string; field: string; typed: string; at: number; words: string }[] };
const view = async (world: NameWorld) => await world.installation!.rpcCall('readInStep', {}) as View;
Then('the out-of-step view lists the name {string} as replaced today for {string}, saying:',
  async function (this: NameWorld, typed: string, _title: string, words: string) {
    assert.deepEqual((await view(this)).dropped.filter(entry => entry.id === this.current).map(({ field, typed, at, words }) => ({ field, typed, at, words })),
      [{ field: 'name', typed, at: this.now, words }]);
  });
Then('the out-of-step view lists no replaced name for {string}', async function (this: NameWorld, _title: string) {
  assert.deepEqual((await view(this)).dropped.filter(entry => entry.id === this.current), []);
});
Then('the out-of-step view holds the actions of {string} because two notes have its ID', async function (this: NameWorld, _title: string) {
  assert.deepEqual((await view(this)).holds.filter(hold => hold.id === this.current).map(hold => [hold.part, hold.reason]), [['todo', 'binding']]);
});

// GTD's own change to a Project while the owner edits its TODO section.
When('the owner types {string} as a new line under TODO in the note {string} in Obsidian', function (this: NameWorld, text: string, name: string) {
  const note = projectNote(this, name);
  this.typing = `- [ ] ${text}\n`;
  this.installation!.notes.set(note.path, note.text.replace(/\n*$/, '\n') + this.typing);
});
When('the owner finishes the line as {string} in the note {string} in Obsidian', function (this: NameWorld, text: string, name: string) {
  const note = projectNote(this, name);
  assert.ok(note.text.includes(this.typing!));
  this.installation!.notes.set(note.path, note.text.replace(this.typing!, `- [ ] ${text}\n`));
});
When('the owner ticks the line {string} in the note {string} in Obsidian', function (this: NameWorld, title: string, name: string) {
  const note = projectNote(this, name);
  assert.ok(note.text.includes(`- [ ] ${title}\n`), title);
  this.installation!.notes.set(note.path, note.text.replace(`- [ ] ${title}\n`, `- [x] ${title}\n`));
});
Then('the note {string} is in {string}', function (this: NameWorld, name: string, folder: string) {
  assert.equal(posix.dirname(projectNote(this, name).path), folder);
});
Then(/^the Project's Actions are "([^"]+)", the same Action as before(?:, and "([^"]+)", a new one)?$/,
  async function (this: NameWorld, title: string, added?: string) {
    const actions = (await actionsOf(this)).actions;
    assert.deepEqual(actions.slice(0, 1).map(({ id, text }) => [id, text]), [[this.givenAction!.id, title]]);
    assert.deepEqual(actions.slice(1).map(({ text }) => text), added ? [added] : []);
    if (added) assert.notEqual(actions[1]!.id, this.givenAction!.id);
  });
Then(/^"([^"]+)" is (not yet )?Done in GTD, and is the same Action as before$/, async function (this: NameWorld, title: string, not?: string) {
  const actions = (await actionsOf(this)).actions;
  assert.deepEqual(actions.map(({ id, text }) => [id, text]), [[this.givenAction!.id, title]]);
  assert.equal(actions[0]!.status === 'done', !not);
});

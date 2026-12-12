import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { Given, Then, When } from '@cucumber/cucumber';
import type { GtdWorld } from '../support/world.ts';
import { Installation } from '../support/installation.ts';
import { props } from '../support/obsidian-stand-in.ts';
import { ThreadHost } from '../../test/doors.ts';
import { looked } from './note-edits.ts';

/** The world note-edits.ts and note-names.ts keep, and BB's threads as these steps see them. */
type MoveWorld = GtdWorld & { installation?: Installation; now: number; current: string; projectIds: Map<string, string>;
  writesAt: number; loggedAt: number; leftText?: string; bbThreads: ThreadHost; threadIds: Map<string, string>; projectsBefore?: number };
const folderOf: Record<string, string> = { Active: 'Projects/Active', Deferred: 'Projects/Deferred', Someday: 'Projects/Someday', Done: 'Projects/Done' };
const db = (world: MoveWorld) => world.installation!.host.bb.storage.database();
const project = (world: MoveWorld, name: string) => {
  world.current = world.projectIds.get(name)!;
  assert.ok(world.current, name);
  return world.current;
};
/** The note that declares the Project's ID, wherever it is now. */
const notePath = (world: MoveWorld, id: string) => {
  const found = [...world.installation!.notes].filter(([, text]) => props(text).id === id).map(([path]) => path);
  assert.equal(found.length, 1, `one note with the ID of the Project, found ${found.length}`);
  return found[0]!;
};
const messages = (world: MoveWorld) => (world.installation!.host.harness.inspection.logEntries as { message: string }[]).map(entry => entry.message);
const mark = (world: MoveWorld) => {
  world.writesAt = world.installation!.writes.length;
  world.loggedAt = messages(world).length;
};
/** The names this feature uses, which no log line may hold. */
const names = ['Paint', 'fence', 'summer', 'passport', 'ukulele', 'Family', 'Home', 'Work stuff', 'Completed', 'Maybe', 'Projects/', 'quotes'];

Given('GTD keeps these Projects, each with its note in the folder for its status:', async function (this: MoveWorld, table) {
  const rows = table.hashes() as Record<string, string>[];
  this.bbThreads = new ThreadHost();
  this.threadIds = new Map();
  const installation = this.installation = new Installation({ sdk: this.bbThreads.sdk(),
    dependencies: { askActionThreadTitle: async () => { throw new Error('No model'); } }, clock: () => this.now,
    settings: { automaticReactivation: true } });
  for (const area of new Set(rows.flatMap(row => row.Areas ? [row.Areas] : []))) {
    installation.notes.set(`Areas/${area}.md`, `---\nid: area-${randomUUID()}\n---\n\n## TODO\n\n`);
    installation.folders.push(`Areas/${area}`);
  }
  this.projectIds = new Map();
  for (const row of rows) this.projectIds.set(row.Project!, installation.project(`${folderOf[row.Status!]}/${row.Project}.md`, '## TODO\n\n', {
    ...(row.Areas && { area: `Areas/${row.Areas}.md` }), ...(row['Defer until'] && { 'defer-until': row['Defer until'] }) }));
  await installation.imported();
  await looked(this as never);
  mark(this);
});

/** The owner moves a Project note into another folder in Obsidian, keeping its name unless given another. */
function move(world: MoveWorld, name: string, folder: string, to = name) {
  const notes = world.installation!.notes, id = project(world, name), from = notePath(world, id);
  const destination = `${folder}/${to}.md`;
  assert.ok(!notes.has(destination), destination);
  assert.ok(folder === 'Projects' || world.installation!.folders.includes(folder), folder);
  const text = notes.get(from)!;
  notes.delete(from);
  notes.set(destination, text);
  world.leftText = text;
  mark(world);
}
When('the owner moves the note {string} to the {word} folder in Obsidian', function (this: MoveWorld, name: string, status: string) {
  move(this, name, folderOf[status]!);
});
When('the owner moves the note {string} into {string} in Obsidian', function (this: MoveWorld, name: string, folder: string) {
  move(this, name, folder);
});
When('the owner renames the note {string} to {string} and moves it to the {word} folder in Obsidian',
  function (this: MoveWorld, name: string, to: string, status: string) { move(this, name, folderOf[status]!, to); });
Given('the owner moved the note {string} to the {word} folder and GTD has looked at it', async function (this: MoveWorld, name: string, status: string) {
  move(this, name, folderOf[status]!);
  await looked(this as never);
  mark(this);
});
Given('the owner moved the note {string} into {string} and GTD has looked at it', async function (this: MoveWorld, name: string, folder: string) {
  move(this, name, folder);
  await looked(this as never);
  mark(this);
});
When('the owner types the defer date {string} into the note {string} and moves it to the Deferred folder in Obsidian',
  function (this: MoveWorld, date: string, name: string) {
    const notes = this.installation!.notes, path = notePath(this, project(this, name));
    notes.set(path, notes.get(path)!.replace(/^---\n/, `---\ndefer-until: ${date}\n`));
    move(this, name, folderOf.Deferred!);
  });
When('the owner copies the note {string} into the {word} folder in Obsidian', function (this: MoveWorld, name: string, status: string) {
  const notes = this.installation!.notes, path = notePath(this, project(this, name));
  notes.set(`${folderOf[status]}/${name}.md`, notes.get(path)!);
  mark(this);
});
Given('the owner keeps a folder {string} of his own', function (this: MoveWorld, folder: string) {
  this.installation!.folders.push(folder);
  this.installation!.notes.set(`${folder}/Ideas.md`, '# Ideas\n');
  mark(this);
});
When('the owner renames the folder {string} to {string} in Obsidian', function (this: MoveWorld, from: string, to: string) {
  const installation = this.installation!;
  const moved = (path: string) => path === from ? to : path.startsWith(from + '/') ? to + path.slice(from.length) : path;
  installation.folders = installation.folders.map(moved);
  installation.notes = new Map([...installation.notes].map(([path, text]) => [moved(path), text]));
  mark(this);
});

// A note GTD holds keeps its Project waiting for Obsidian: the look ends when nothing but held Projects waits.
async function heldLook(world: MoveWorld) {
  const installation = world.installation!;
  for (let i = 0; i < 3; i++) await installation.host.harness.behavior.runSchedule('production-action-delivery');
  for (let attempt = 0; attempt < 400; attempt++) {
    const status = await installation.cli('catalog', 'status') as { awaitingObsidian: number; notUpdated: unknown[] };
    if (status.awaitingObsidian <= status.notUpdated.length && status.notUpdated.length) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error('GTD did not hold the note');
}
When('GTD has looked at the note, which it holds', async function (this: MoveWorld) { await heldLook(this); });
When('GTD has looked at the note twice, a minute apart, which it holds', async function (this: MoveWorld) {
  await heldLook(this);
  this.now += 60_000;
  await heldLook(this);
});
When('GTD has looked at the note twice, a minute apart', async function (this: MoveWorld) {
  await looked(this as never);
  this.now += 60_000;
  await looked(this as never);
});
When('a minute later GTD has looked at the note again', async function (this: MoveWorld) {
  this.now += 60_000;
  await looked(this as never);
});
When('GTD is reloaded', async function (this: MoveWorld) {
  await this.installation!.restart();
  await this.installation!.ready;
});
When('it is 12 December 2026', async function (this: MoveWorld) {
  this.now = Date.parse('2026-12-12T20:00:00Z');
  await this.installation!.host.harness.behavior.runSchedule('project-reactivation');
  await this.installation!.projected();
});
/** A build before Plan 076 held a note found in Done again after a reopen, recording the Done folder as the one it left. */
Given('the owner moved the note {string} to the {word} folder, and an earlier build held it as back in Done after a reopen',
  function (this: MoveWorld, name: string, status: string) {
    move(this, name, folderOf[status]!);
    db(this).prepare("UPDATE gtd_project_fields SET hold = 'status_replaced', held = ?, replaced = ? WHERE project_id = ? AND field = 'status'")
      .run(JSON.stringify('done'), JSON.stringify('done'), this.current);
  });
/** GTD from before this slice kept no record of the folder it last put each note in. */
async function startedTakingIn(world: MoveWorld) {
  db(world).prepare("DELETE FROM gtd_project_fields WHERE field = 'status'").run();
  await world.installation!.restart();
  await world.installation!.ready;
  mark(world);
}
Given('GTD started taking in moved notes', function (this: MoveWorld) { return startedTakingIn(this); });
Given('the note {string} was already in the {word} folder when GTD started taking in moved notes',
  async function (this: MoveWorld, name: string, status: string) {
    move(this, name, folderOf[status]!);
    await startedTakingIn(this);
  });

/** An agent changes a Project's status through GTD's tool, as the owner's pages and agents do. */
async function marks(world: MoveWorld, name: string, status: string) {
  const id = project(world, name);
  const answer = await world.installation!.tool('gtd_change_project', { source: 'vault', requestId: randomUUID(), id, status: status.toLowerCase() });
  assert.ok(['applied', 'unchanged'].includes(answer.state), JSON.stringify(answer));
  if (world.installation!.refuseMoves) await world.installation!.host.harness.behavior.runSchedule('production-action-delivery');
  else await world.installation!.projected();
}
When(/^(?:before GTD looks at the note, )?an agent marks "([^"]+)" (Active|Someday|Done)$/, async function (this: MoveWorld, name: string, status: string) {
  const loggedAt = this.loggedAt;
  await marks(this, name, status);
  this.loggedAt = loggedAt;
});
Given(/^an agent marked "([^"]+)" (Someday|Done)$/, async function (this: MoveWorld, name: string, status: string) {
  await marks(this, name, status);
  mark(this);
});

/** A BB thread GTD's record links to the Project, as linking it through GTD leaves it. */
function link(world: MoveWorld, name: string, title: string, status: 'idle' | 'active' = 'idle') {
  const id = project(world, name), threadId = 'thr_' + title.toLowerCase().replaceAll(' ', '_');
  world.bbThreads.add({ id: threadId, title, status, project: { source: 'vault', id } });
  db(world).prepare('INSERT OR REPLACE INTO gtd_thread_links VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(threadId, 'project', 'vault', id, title, 0, world.now, world.now);
  world.threadIds.set(title, threadId);
}
Given('{string} has a linked thread {string}', function (this: MoveWorld, name: string, title: string) { link(this, name, title); });
Given('{string} has a linked thread {string} with a turn running', function (this: MoveWorld, name: string, title: string) {
  link(this, name, title, 'active');
});
Given('the thread {string} is no longer linked to {string}', function (this: MoveWorld, title: string, _name: string) {
  const threadId = this.threadIds.get(title)!;
  db(this).prepare('DELETE FROM gtd_thread_links WHERE thread_id = ?').run(threadId);
  delete this.bbThreads.threads.get(threadId)!.project;
});
Given('{string} has the Action {string}', async function (this: MoveWorld, name: string, action: string) {
  const added = await this.installation!.tool('gtd_add_action', { source: 'vault', id: project(this, name), kind: 'project', text: action });
  assert.equal(added.outcome, 'saved_in_gtd', JSON.stringify(added));
  await looked(this as never);
  mark(this);
});

Then('the thread {string} is archived', function (this: MoveWorld, title: string) {
  assert.equal(this.bbThreads.threads.get(this.threadIds.get(title)!)!.archived, true);
});
Then('GTD asked BB to archive {string} and {string}, once each', function (this: MoveWorld, first: string, second: string) {
  const ids = [first, second].map(title => this.threadIds.get(title)!);
  assert.deepEqual(this.bbThreads.archiveCalls.filter(id => ids.includes(id)).sort(), ids.sort());
});
Then('the thread {string} is open', function (this: MoveWorld, title: string) {
  assert.ok(!this.bbThreads.threads.get(this.threadIds.get(title)!)!.archived);
});
Then('{string} is not among the Next Actions', async function (this: MoveWorld, action: string) {
  const next = await this.installation!.tool('gtd_browse_actions', {}) as { complete: boolean; actions: { text?: string; title?: string }[] };
  assert.ok(next.complete);
  assert.ok(!next.actions.some(row => (row.text ?? row.title) === action), JSON.stringify(next.actions));
});
const journal = (world: MoveWorld) => db(world).prepare(`SELECT command FROM gtd_project_journal WHERE project_id = ? AND request_id LIKE 'obsidian:%'
  AND command IN ('activate', 'someday', 'done', 'defer')`).all(world.current) as { command: string }[];
Then('GTD took no move in', function (this: MoveWorld) { assert.deepEqual(journal(this), []); });
Then('GTD took one move in', function (this: MoveWorld) { assert.equal(journal(this).length, 1); });
Then('GTD reopened it as the page\'s Reopen does', function (this: MoveWorld) {
  // The page's Reopen sets the status to Active, which GTD's journal records as `activate`.
  assert.deepEqual(journal(this).map(row => row.command), ['activate']);
});
Then('the folder {string} holds only the owner\'s own notes', function (this: MoveWorld, folder: string) {
  assert.deepEqual([...this.installation!.notes.keys()].filter(path => path.startsWith(folder + '/')), [`${folder}/Ideas.md`]);
});
Then('the catalog check reports nothing for {string}', async function (this: MoveWorld, name: string) {
  const check = await this.installation!.cli('catalog', 'check') as { state: string; problems: { title: string; reason: string }[] };
  assert.equal(check.state, 'checked');
  assert.deepEqual(check.problems.filter(problem => problem.title === name), []);
});
Then('the out-of-step view says the note of {string} is missing', async function (this: MoveWorld, name: string) {
  const view = await this.installation!.rpcCall('readInStep', {}) as { holds: { id: string; reason: string }[]; gone: { id: string }[] };
  const id = project(this, name);
  assert.ok(view.gone.some(entry => entry.id === id) || view.holds.some(hold => hold.id === id && hold.reason === 'note_missing'), JSON.stringify(view));
});

/** GTD's log lines since the owner's last change, which never name a Project, an Area or a path. */
function logged(world: MoveWorld, pattern: RegExp) {
  for (const line of messages(world)) for (const name of names) assert.ok(!line.includes(name), line);
  return messages(world).slice(world.loggedAt).filter(line => pattern.test(line));
}
Then('GTD logged taking in one move, with no names', function (this: MoveWorld) {
  assert.deepEqual(logged(this, /field=status/), ['GTD note_fields stage=projection outcome=taken_in field=status to=someday']);
});
Then('GTD logged one dropped move, with no names', function (this: MoveWorld) {
  assert.deepEqual(logged(this, /outcome=dropped/), ['GTD note_fields stage=projection outcome=dropped field=status']);
});
Then('GTD logged one held move, with no names', function (this: MoveWorld) {
  const lines = logged(this, /outcome=held field=status/);
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0]!, /\bheld=1\b/);
});
Then('the out-of-step view lists the status {string} as replaced today for {string}, saying:',
  async function (this: MoveWorld, typed: string, name: string, words: string) {
    const view = await this.installation!.rpcCall('readInStep', {}) as { dropped: { id: string; field: string; typed: string; at: number; words: string }[] };
    // The agent's tool lists the same, in the same words.
    assert.deepEqual((await this.installation!.tool('gtd_read_in_step', {})).dropped, view.dropped);
    assert.deepEqual(view.dropped.filter(entry => entry.id === project(this, name)).map(({ field, typed, at, words }) => ({ field, typed,
      // Replaced on one of the looks just taken.
      at: at <= this.now && at >= this.now - 120_000, words })),
      [{ field: 'status', typed, at: true, words }]);
  });

// A note Obsidian cannot read the properties of that no Project has (Plan 071).
When('the owner adds a note {string} whose properties Obsidian cannot read', function (this: MoveWorld, path: string) {
  this.projectsBefore = (db(this).prepare('SELECT count(*) AS n FROM gtd_projects').get() as { n: number }).n;
  this.installation!.notes.set(path, '---\nbroken: [one\n---\n# Stray idea\n');
  mark(this);
});
Then('nothing in the out-of-step view says a note\'s properties cannot be read', async function (this: MoveWorld) {
  const view = await this.installation!.rpcCall('readInStep', {}) as { holds: { reason: string }[] };
  assert.deepEqual(view.holds.filter(hold => hold.reason === 'properties_unreadable'), []);
});
Then('GTD keeps the same Projects as before', function (this: MoveWorld) {
  assert.equal((db(this).prepare('SELECT count(*) AS n FROM gtd_projects').get() as { n: number }).n, this.projectsBefore);
});

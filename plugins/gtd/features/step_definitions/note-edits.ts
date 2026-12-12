import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Given, Then, When } from '@cucumber/cucumber';
import type { GtdWorld } from '../support/world.ts';
import { Installation } from '../support/installation.ts';
import { props } from '../support/obsidian-stand-in.ts';

type NoteWorld = GtdWorld & { installation?: Installation; now: number; table: Record<string, string>[]; areaNames: string[];
  /** The Project the last step named, by ID; and every Project's ID by the name it was given. */
  current: string; projectIds: Map<string, string>;
  /** How many property writes Obsidian had taken, and how many log lines GTD had written, at the owner's last edit. */
  writesAt: number; loggedAt: number;
  /** A Project note as it was before GTD moved or renamed it, to come back later as an old copy: its path and text. */
  oldCopy?: [string, string] };
const day = (date: string) => Date.parse(`${date}T20:00:00Z`);
const folderOf = { Active: 'Projects/Active', Deferred: 'Projects/Deferred', Someday: 'Projects/Someday', Done: 'Projects/Done' } as const;
const db = (world: NoteWorld) => world.installation!.host.bb.storage.database();
const project = (world: NoteWorld, name: string) => {
  world.current = world.projectIds.get(name)!;
  assert.ok(world.current, name);
  return world.current;
};
const row = (world: NoteWorld, id: string) => db(world).prepare('SELECT * FROM gtd_projects WHERE id = ?').get(id) as
  { title: string; status: string; area_ids: string; defer_until: string | null; pending: number };
const areaId = (world: NoteWorld, title: string) => (db(world).prepare('SELECT id FROM gtd_areas WHERE title = ?').get(title) as { id: string }).id;
const areaTitles = (world: NoteWorld, id: string) => (JSON.parse(row(world, id).area_ids) as string[]).map(area =>
  (db(world).prepare('SELECT title FROM gtd_areas WHERE id = ?').get(area) as { title: string }).title).sort();
/** The note that declares the Project's ID, wherever it is now. */
const notePath = (world: NoteWorld, id = world.current) => [...world.installation!.notes].find(([, text]) => props(text).id === id)![0];
const noteProps = (world: NoteWorld, id = world.current) => props(world.installation!.notes.get(notePath(world, id))!);
/** Change one frontmatter line of the Project's note, as the owner does in Obsidian: `undefined` removes it. */
function edit(world: NoteWorld, id: string, key: string, value: string | undefined) {
  const path = notePath(world, id), text = world.installation!.notes.get(path)!;
  const [, front, rest] = /^---\n([\s\S]*?\n)---\n([\s\S]*)$/.exec(text)!;
  const lines = front!.split('\n').slice(0, -1).filter(line => !line.startsWith(key + ':'));
  if (value !== undefined) lines.push(`${key}: ${value}`);
  world.installation!.notes.set(path, `---\n${lines.map(line => line + '\n').join('')}---\n${rest}`);
  world.writesAt = world.installation!.propertyWrites.length;
}
/** What the owner types into a note for one or more Areas, as the frontmatter line holds it. */
const typed = (value: string) => {
  const quoted = [...value.matchAll(/"([^"]+)"/g)].map(([, text]) => text!);
  return value.startsWith('the list of') || quoted.length > 1 ? JSON.stringify(quoted) : quoted[0]!;
};
/** The frontmatter line's value as Obsidian's Properties panel writes it: a link or name quoted, a list inline. */
const written = (value: string) => { const text = typed(value); return text.startsWith('[') && !text.startsWith('[[') ? text : JSON.stringify(text); };
/** Whether Obsidian refuses GTD's writes, so a change stays marked. */
const refusing = (world: NoteWorld) => world.installation!.refuseProperties || world.installation!.refuseMoves;
/** One pass of GTD's minute job, then the projection it wakes. While Obsidian refuses to save, the change stays marked. */
async function pass(world: NoteWorld) {
  await world.installation!.host.harness.behavior.runSchedule('production-action-delivery');
  if (!refusing(world)) await world.installation!.projected();
}
export async function looked(world: NoteWorld) { for (let i = 0; i < 3; i++) await pass(world); }
const tool = async (world: NoteWorld, name: string, input: Record<string, unknown>) => {
  const answer = await world.installation!.tool(name, { source: 'vault', requestId: randomUUID(), ...input });
  assert.ok(['applied', 'unchanged', 'renamed', 'deferred'].includes(answer.state ?? answer.outcome), JSON.stringify(answer));
  if (refusing(world)) await pass(world);
  else await world.installation!.projected();
};
const holds = async (world: NoteWorld, id: string) =>
  ((await world.installation!.rpcCall('readInStep', {})) as { holds: { id: string; part: string; reason: string; words: string }[] }).holds.filter(hold => hold.id === id);
const messages = (world: NoteWorld) => (world.installation!.host.harness.inspection.logEntries as { message: string }[]).map(entry => entry.message);

Given('today is 11 December 2026', function (this: NoteWorld) { this.now = day('2026-12-11'); });
Given('GTD keeps these Projects, each with its note:', function (this: NoteWorld, table) {
  this.table = table.hashes();
  this.areaNames = [...new Set(this.table.flatMap(row => row.Areas ? row.Areas.split(', ') : []))];
});
Given('GTD also keeps the Area {string}', async function (this: NoteWorld, extra: string) {
  const installation = this.installation = new Installation({ sdk: { projects: { list: async () => [{ id: 'personal', kind: 'personal' }] } },
    dependencies: { askActionThreadTitle: async () => { throw new Error('No model'); } }, clock: () => this.now,
    settings: { automaticReactivation: true } });
  // Every Area has its note, which declares its ID, and its folder.
  for (const area of [...this.areaNames, extra]) {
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
  await looked(this);
});

Given('GTD keeps {int} more Projects, each with its note', async function (this: NoteWorld, count: number) {
  for (let i = 1; i <= count; i++) {
    const answer = await this.installation!.tool('gtd_create_project', { source: 'vault', name: `Errand ${i}` });
    assert.equal(answer.state, 'created', JSON.stringify(answer));
  }
  await looked(this);
});
When('GTD looks once', async function (this: NoteWorld) { await pass(this); });
Given('the Area {string} has the child Area {string}', async function (this: NoteWorld, parent: string, child: string) {
  const path = `Areas/${parent}/${child}.md`;
  this.installation!.notes.set(path, `# ${child}\n`);
  await pass(this);
  // A nested note becomes a child Area once a Project is filed in it.
  await tool(this, 'gtd_change_project', { id: project(this, 'Learn the ukulele'), areaPaths: [path] });
  await looked(this);
});
Given('the Area {string} keeps the note {string} in its folder', async function (this: NoteWorld, area: string, note: string) {
  this.installation!.notes.set(`Areas/${area}/${note}.md`, `# ${note}\n`);
  await pass(this);
});
Given('the Area {string} was renamed in GTD from {string}', async function (this: NoteWorld, area: string, before: string) {
  const id = areaId(this, area);
  for (const name of [before, area]) {
    const answer = await this.installation!.tool('gtd_rename_area', { source: 'vault', id, newFilename: `${name}.md` });
    assert.ok(['applied', 'renamed'].includes(answer.state), JSON.stringify(answer));
    await looked(this);
  }
});

const changeArea = function (this: NoteWorld, name: string, value: string) { edit(this, project(this, name), 'area', written(value)); };
When(/^the owner changes the Area in "([^"]+)"'s note to (.+)$/, changeArea);
Given(/^the owner changed the Area in "([^"]+)"'s note to (.+) and GTD has looked at it$/, async function (this: NoteWorld, name: string, value: string) {
  changeArea.call(this, name, value);
  await looked(this);
});
When(/^the owner types the Area into "([^"]+)"'s note source as a bare link, (\[\[[^\]]+\]\]), without quotes$/,
  function (this: NoteWorld, name: string, link: string) { edit(this, project(this, name), 'area', link); });
When('the owner deletes the Area from {string}\'s note', function (this: NoteWorld, name: string) {
  edit(this, project(this, name), 'area', undefined);
});
When(/^the owner changes the defer date in "([^"]+)"'s note to (.+)$/, function (this: NoteWorld, name: string, value: string) {
  edit(this, project(this, name), 'defer-until', value.replace(/^"(.*)"$/, '$1'));
});
When('the owner deletes the defer date from {string}\'s note', function (this: NoteWorld, name: string) {
  edit(this, project(this, name), 'defer-until', undefined);
});
When('GTD has looked at the note', async function (this: NoteWorld) { await looked(this); });
When('it is 1 February 2027', async function (this: NoteWorld) {
  this.now = day('2027-02-01');
  await this.installation!.host.harness.behavior.runSchedule('project-reactivation');
  await this.installation!.projected();
});

const agent: Record<string, (world: NoteWorld, name: string, value: string) => Promise<void>> = {
  renames: (world, name, to) => tool(world, 'gtd_change_project', { id: project(world, name), name: to }),
  moves: (world, name) => tool(world, 'gtd_change_project', { id: project(world, name), status: 'someday' }),
  defers: (world, name, date) => tool(world, 'gtd_defer_project', { id: project(world, name), deferUntil: date }),
  files: (world, name, area) => tool(world, 'gtd_change_project', { id: project(world, name), areaPaths: [areaId(world, area)] }),
};
const change = async function (this: NoteWorld, verb: string, name: string, value?: string) {
  const id = this.current;
  this.loggedAt = messages(this).length;
  await agent[verb]!(this, name, value ?? '');
  // The step names the Project the owner edited; it stays the one later steps mean.
  this.current = id ?? this.current;
};
const agentStep = /^(?:before GTD looks at the note, )?an agent (renames|moves|defers|files) "([^"]+)"(?: to "([^"]+)"| to Someday| until (\S+)| under "([^"]+)")$/;
When(agentStep, async function (this: NoteWorld, verb: string, name: string, to?: string, until?: string, under?: string) {
  await change.call(this, verb, name, to ?? until ?? under);
});

/** An agent's change made while the note cannot be read: GTD accepts it, and its projection waits for the note. */
When(/^while the note cannot be read, an agent (renames|moves|files) "([^"]+)"(?: to "([^"]+)"| to Someday| under "([^"]+)")$/,
  async function (this: NoteWorld, verb: string, name: string, to?: string, under?: string) {
    const id = project(this, name);
    const input = verb === 'renames' ? { name: to } : verb === 'moves' ? { status: 'someday' } : { areaPaths: [areaId(this, under!)] };
    const answer = await this.installation!.tool('gtd_change_project', { source: 'vault', requestId: randomUUID(), id, ...input });
    assert.ok(['applied', 'renamed'].includes(answer.state ?? answer.outcome), JSON.stringify(answer));
    this.current = id;
  });
When('GTD has looked at the note every minute for five minutes', { timeout: 120_000 }, async function (this: NoteWorld) {
  for (let minute = 0; minute < 5; minute++) {
    this.now += 60_000;
    await this.installation!.host.harness.behavior.runSchedule('production-action-delivery');
    // While the note cannot be read, the projection does not settle: give it a moment, then carry on.
    for (let attempt = 0; attempt < 30 && (await this.installation!.cli('catalog', 'status')).awaitingObsidian; attempt++)
      await new Promise(resolve => setTimeout(resolve, 10));
  }
});
Then(/^GTD's change to "([^"]+)" is (waiting|written)$/, function (this: NoteWorld, name: string, state: string) {
  assert.equal(row(this, project(this, name)).pending, state === 'waiting' ? 1 : 0);
});
Then('GTD made no second note for {string}', function (this: NoteWorld, name: string) {
  const id = project(this, name);
  const declaring = [...this.installation!.notes].filter(([, text]) => props(text).id === id);
  assert.equal(declaring.length, 1);
  assert.deepEqual(this.installation!.createAttempts.filter(path => path.startsWith('Projects/')), []);
});

Given('Obsidian refuses to save note properties', function (this: NoteWorld) { this.installation!.refuseProperties = true; });
When('Obsidian saves note properties again', function (this: NoteWorld) { this.installation!.refuseProperties = false; });

async function started(world: NoteWorld) {
  // GTD from before this slice kept no record of what it wrote to each note.
  db(world).exec('DELETE FROM gtd_project_fields');
  await world.installation!.restart();
  await world.installation!.ready;
}
Given(/^"([^"]+)"'s note already named (.+) when GTD started taking in note edits$/, async function (this: NoteWorld, name: string, value: string) {
  edit(this, project(this, name), 'area', written(value));
  await started(this);
});
Given('GTD started taking in note edits', function (this: NoteWorld) { return started(this); });
Given(/^"([^"]+)"'s note links to its Area as (.+)$/, async function (this: NoteWorld, name: string, value: string) {
  edit(this, project(this, name), 'area', written(value));
  await looked(this);
  this.loggedAt = messages(this).length;
});
When(/^the owner renames the Area note "([^"]+)" to "([^"]+)" in Obsidian, which changes the link to "([^"]+)"$/,
  function (this: NoteWorld, from: string, to: string, link: string) {
    const notes = this.installation!.notes;
    notes.set(`Areas/${to}.md`, notes.get(`Areas/${from}.md`)!);
    notes.delete(`Areas/${from}.md`);
    // Obsidian updates every wikilink to the renamed note.
    for (const [path, text] of notes) if (text.includes(`[[${from}]]`)) notes.set(path, text.replaceAll(`[[${from}]]`, link));
  });
When(/^GTD reads (.+) before the other$/, async function (this: NoteWorld, first: string) {
  // The minute's job projects before its TODO audit: an Area marked for projection is moved back before the Project note
  // is read. Otherwise the audit reads the Project note in the pass that finds the Area note gone.
  if (first === 'the Area note') db(this).prepare("UPDATE gtd_areas SET pending = 1 WHERE parent_id IS NULL AND title = 'Kitchen'").run();
  await this.installation!.host.harness.behavior.runSchedule('production-action-delivery');
});

Then(/^"([^"]+)" is filed under (.+)$/, function (this: NoteWorld, name: string, expected: string) {
  const titles = expected === 'no Area' ? [] : [...expected.matchAll(/"([^"]+)"/g)].map(([, title]) => title!).sort();
  assert.deepEqual(areaTitles(this, project(this, name)), titles);
});
Then(/^"([^"]+)" is (Active|Someday|Done)$/, function (this: NoteWorld, name: string, status: string) {
  const current = row(this, project(this, name));
  assert.deepEqual([current.status, current.defer_until], [status.toLowerCase(), null]);
});
Then(/^"([^"]+)" is Deferred until (\S+)$/, function (this: NoteWorld, name: string, date: string) {
  const current = row(this, project(this, name));
  assert.deepEqual([current.status, current.defer_until], ['deferred', date]);
});
Then(/^its note (?:still )?says (.+)$/, function (this: NoteWorld, value: string) {
  const front = noteProps(this);
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return assert.equal(String(front['defer-until']), value);
  const text = value.replace(/^"(.*)"$/, '$1');
  if (text === 'next spring') return assert.equal(front['defer-until'], text);
  const expected = typed(value);
  const list = expected.startsWith('[') && !expected.startsWith('[[');
  assert.deepEqual(list && Array.isArray(front.area) ? [...front.area].sort() : front.area, list ? JSON.parse(expected).sort() : expected);
});
Then(/^its note is in the "(\w+)" folder( with no defer date)?$/, function (this: NoteWorld, folder: string, noDate?: string) {
  assert.ok(notePath(this).startsWith(folderOf[folder as keyof typeof folderOf] + '/'), notePath(this));
  if (noDate) assert.equal(noteProps(this)['defer-until'], undefined);
});
const takenIn = (world: NoteWorld) => (db(world).prepare("SELECT count(*) AS n FROM gtd_project_journal WHERE project_id = ? AND request_id LIKE 'obsidian:%'")
  .get(world.current) as { n: number }).n;
Then('GTD took nothing in and wrote nothing to the note', function (this: NoteWorld) {
  assert.equal(takenIn(this), 0);
  assert.equal(this.installation!.propertyWrites.length, this.writesAt);
});
Then('GTD took nothing in from the note', function (this: NoteWorld) { assert.equal(takenIn(this), 0); });
Then('the out-of-step view says of {string}:', async function (this: NoteWorld, name: string, words: string) {
  assert.deepEqual((await holds(this, project(this, name))).map(hold => hold.words), [words]);
});
Then('the out-of-step view says of {string} that the note names an Area GTD does not have', async function (this: NoteWorld, name: string) {
  assert.deepEqual((await holds(this, project(this, name))).map(hold => hold.reason), ['area_unmatched']);
});
Then('the out-of-step view shows nothing for {string}', async function (this: NoteWorld, name: string) {
  assert.deepEqual(await holds(this, project(this, name)), []);
});
/** GTD's log lines since the step that started this, which never name a Project, an Area or a path. */
function logged(world: NoteWorld) {
  const lines = messages(world).slice(world.loggedAt ?? 0);
  for (const line of messages(world)) for (const name of [...world.projectIds.keys(), 'Kitchen', 'Budget', 'Garden', 'Cooking', 'Workshop',
    'Family', 'Areas/', 'Projects/', '2027-'])
    assert.ok(!line.includes(name), line);
  return lines;
}
Then('GTD logged one dropped Area edit, with no names', function (this: NoteWorld) {
  assert.deepEqual(logged(this).filter(line => /dropped/.test(line)), ['GTD note_fields stage=projection outcome=dropped field=area']);
});
Then('GTD logged rewriting one stale link, with no names', function (this: NoteWorld) {
  const lines = logged(this).filter(line => /stale=/.test(line));
  assert.equal(lines.length, 1, lines.join('\n'));
  assert.match(lines[0]!, /\bstale=1\b/);
});

type Replaced = { owner: string; id: string; name: string; field: string; typed: string; at: number; words: string; href: string };
const inStepView = async (world: NoteWorld) => await world.installation!.rpcCall('readInStep', {}) as { agree: boolean; attention: number;
  dropped: Replaced[] };
const replaced = async (world: NoteWorld, id: string) => (await inStepView(world)).dropped.filter(entry => entry.id === id);
const fields: Record<string, string> = { Areas: 'area', 'defer date': 'defer_date' };
Then(/^the out-of-step view lists the (Areas|defer date) typed in "([^"]+)"'s note, "([^"]*)", as replaced today, saying:$/,
  async function (this: NoteWorld, field: string, name: string, typed: string, words: string) {
    const id = project(this, name);
    assert.deepEqual((await replaced(this, id)).map(({ field, typed, at, words, href }) => ({ field, typed, at, words, href: !!href })),
      [{ field: fields[field], typed, at: this.now, words, href: true }]);
  });
Then('GTD and Obsidian still agree', async function (this: NoteWorld) {
  const view = await inStepView(this);
  assert.equal(view.agree, true);
  assert.equal(view.attention, view.dropped.length);
});
Given('GTD replaced the Area typed in {string}\'s note', async function (this: NoteWorld, name: string) {
  edit(this, project(this, name), 'area', '"[[Budget]]"');
  await change.call(this, 'files', name, 'Garden');
  await looked(this);
  assert.equal((await replaced(this, project(this, name))).length, 1);
});
When(/^(\d+) (?:more )?days pass$/, function (this: NoteWorld, days: string) { this.now += Number(days) * 86_400_000; });
Then('the out-of-step view lists a replaced edit for {string}', async function (this: NoteWorld, name: string) {
  assert.equal((await replaced(this, project(this, name))).length, 1);
});
Then('the out-of-step view lists no replaced edit for {string}', async function (this: NoteWorld, name: string) {
  assert.deepEqual(await replaced(this, project(this, name)), []);
});

// An Area or defer date GTD replaced, back in the note (Plan 075).
When('the Area {string} reappears in {string}\'s note', function (this: NoteWorld, area: string, name: string) {
  edit(this, project(this, name), 'area', JSON.stringify(`Areas/${area}.md`));
});
When(/^the defer date (\d{4}-\d{2}-\d{2}) reappears in "([^"]+)"'s note$/, function (this: NoteWorld, date: string, name: string) {
  edit(this, project(this, name), 'defer-until', date);
});
When(/^it is (\d+) January 2027$/, async function (this: NoteWorld, date: string) {
  this.now = day(`2027-01-${String(date).padStart(2, '0')}`);
  await this.installation!.host.harness.behavior.runSchedule('project-reactivation');
  await this.installation!.projected();
});
// Counted over the whole scenario: an agent's change marks where `logged` starts.
const replacedLines = (world: NoteWorld, field: string) => (logged(world), messages(world)).filter(line => line.includes('outcome=taken_in_replaced'))
  .map(line => { assert.match(line, /^GTD note_fields stage=take_in outcome=taken_in_replaced field=(area|defer) count=\d+$/); return line; })
  .filter(line => line.includes(`field=${field} `));
Then(/^GTD logged taking in (one|two) (Areas?|defer dates?) it had replaced, with no names or values$/,
  function (this: NoteWorld, count: string, field: string) {
    const lines = replacedLines(this, field.startsWith('Area') ? 'area' : 'defer');
    assert.equal(lines.reduce((sum, line) => sum + Number(/count=(\d+)/.exec(line)![1]), 0), count === 'one' ? 1 : 2, lines.join('\n'));
  });
Then('GTD logged taking in nothing it had replaced', function (this: NoteWorld) {
  logged(this);
  assert.deepEqual(messages(this).filter(line => line.includes('outcome=taken_in_replaced')), []);
});
Then(/^GTD took in (\d+) changes? from the note$/, function (this: NoteWorld, count: string) { assert.equal(takenIn(this), Number(count)); });
When('GTD has looked at the note every minute for five more minutes, changing and writing nothing', async function (this: NoteWorld) {
  const before = { taken: takenIn(this), writes: this.installation!.propertyWrites.length, note: noteProps(this) };
  for (let minute = 0; minute < 5; minute++) { this.now += 60_000; await looked(this); }
  assert.deepEqual({ taken: takenIn(this), writes: this.installation!.propertyWrites.length, note: noteProps(this) }, before);
});
const notice: Record<string, string> = { Area: 'area_replaced', 'defer date': 'defer_replaced' };
/** A hold an earlier build recorded for a value GTD replaced, back in the note, and the note showing that value. */
Given(/^an earlier build held the (Area|defer date) in "([^"]+)"'s note as one GTD had replaced$/, function (this: NoteWorld, field: string, name: string) {
  const id = project(this, name), key = field === 'Area' ? 'area' : 'defer';
  const { replaced } = db(this).prepare('SELECT replaced FROM gtd_project_fields WHERE project_id = ? AND field = ?').get(id, key) as { replaced: string };
  const value = JSON.parse(replaced) as string | string[];
  edit(this, id, key === 'area' ? 'area' : 'defer-until', key === 'area' ? JSON.stringify([value].flat()[0]) : String(value));
  db(this).prepare('UPDATE gtd_project_fields SET hold = ?, held = ? WHERE project_id = ? AND field = ?').run(notice[field], replaced, id, key);
});
Then(/^the out-of-step view says of "([^"]+)" that its (Area|defer date) is held as one GTD replaced$/,
  async function (this: NoteWorld, name: string, field: string) {
    assert.deepEqual((await holds(this, project(this, name))).map(hold => hold.reason), [notice[field]]);
  });
Given('Obsidian has an unresolved sync conflict on {string}\'s note, with the conflict copy beside it', function (this: NoteWorld, name: string) {
  this.installation!.conflictedNotes.add(notePath(this, project(this, name)));
});
When('the sync conflict on {string}\'s note is resolved, leaving the note as it is', function (this: NoteWorld, name: string) {
  this.installation!.conflictedNotes.delete(notePath(this, project(this, name)));
});
Then('the out-of-step view says of {string} that it has an unresolved sync conflict', async function (this: NoteWorld, name: string) {
  assert.deepEqual((await holds(this, project(this, name))).map(hold => [hold.part, hold.reason]), [['todo', 'conflict']]);
});
// An old copy of a note landing where the note was before GTD moved or renamed it.
Given('GTD keeps a copy of {string}\'s note as it is now', function (this: NoteWorld, name: string) {
  const path = notePath(this, project(this, name));
  this.oldCopy = [path, this.installation!.notes.get(path)!];
});
When('that old copy of the note comes back where it was', function (this: NoteWorld) {
  const [path, text] = this.oldCopy!, current = notePath(this);
  assert.ok(!this.installation!.notes.has(path), path);
  this.installation!.notes.set(path, text);
  this.writesAt = this.installation!.propertyWrites.length;
  this.oldCopy = [path, current];
});
Then('GTD took nothing in from either note and changed neither', function (this: NoteWorld) {
  const [old, current] = this.oldCopy!;
  assert.equal(takenIn(this), 0);
  assert.equal(this.installation!.propertyWrites.length, this.writesAt);
  assert.ok(this.installation!.notes.has(old) && this.installation!.notes.has(current), `${old} ${current}`);
});
Then('the out-of-step view holds {string} because two notes have its ID', async function (this: NoteWorld, name: string) {
  assert.deepEqual((await holds(this, project(this, name))).map(hold => [hold.part, hold.reason]), [['todo', 'binding']]);
});

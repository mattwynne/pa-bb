import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { After, Given, Then, When } from '@cucumber/cucumber';
import type { GtdWorld } from '../support/world.ts';
import type { Installation } from '../support/installation.ts';
import { holdWords } from '../../domain/hold-words.ts';
import { fixture, offlineInstallation, offlineNotes } from '../support/offline.ts';

type InStepWorld = GtdWorld & { installation?: Installation; now: number; logged?: number; checkedAt?: number;
  /** Notes moved aside by a sync conflict, with their text. */
  moved?: [string, string][];
  /** How many checked reads Obsidian had refused for a sync conflict. */
  asked?: number;
  /** The Project note's text when a conflict copy appeared beside it. */
  kept?: string;
  /** A stored job run, as it was before GTD started. */
  stored?: Record<string, unknown> };
const view = (world: InStepWorld) => world.installation!.rpcCall('readInStep', {}) as Promise<any>;
const minute = 60_000;
const minuteJobs = ['listings', 'projection', 'people_follow', 'todo_audit', 'conversations', 'thread_links', 'reactivation'];
const edit = (world: InStepWorld, path: string, change: (note: string) => string) => {
  const notes = world.installation!.notes, before = notes.get(path)!, after = change(before);
  assert.notEqual(after, before, path);
  notes.set(path, after);
};
const project = 'Projects/Paint the fence.md', home = 'Areas/Home.md';
async function checks(world: InStepWorld) {
  const { behavior } = world.installation!.host.harness;
  // Two passes, as the minute's schedule gives a change written in one pass the next to settle. The second is a minute
  // after the first by GTD's clock, so a TODO edit the first saw has settled.
  await behavior.runSchedule('production-action-delivery');
  if (world.installation!.ownClock) {
    world.now += minute;
    await behavior.runSchedule('production-action-delivery');
  } else await world.installation!.nextMinute();
  for (const name of ['project-reactivation', 'flow-history']) await behavior.runSchedule(name);
}
async function standard(world: InStepWorld, text: string) {
  const fx = await fixture(world.installation!);
  const saved = await world.installation!.tool('gtd_save_area_standard', { source: fx.source, id: fx.area, text, expectedHash: fx.standard,
    operationId: randomUUID() });
  assert.equal(saved.outcome, 'saved_in_gtd', JSON.stringify(saved));
}

Given('GTD is installed over a vault with one of everything a page shows, with a clock', async function (this: InStepWorld) {
  this.now = Date.now();
  this.installation = await offlineInstallation(offlineNotes(), { clock: () => this.now });
});
Given('GTD is installed over a vault that also has the Area folder {string} and the note {string} with a Project filed in it',
  async function (this: InStepWorld, folder: string, nested: string) {
    this.now = Date.now();
    const notes = offlineNotes();
    // A nested note becomes a child Area once a Project is filed in it.
    notes.set(`${folder}/Plan.md`, '# Plan\n').set(nested, '# Kitchen\n')
      .set('Projects/Tile the kitchen.md', `---\nid: project-${randomUUID()}\narea: ${nested}\n---\n\n## TODO\n\n- [ ] Buy tiles\n`);
    this.installation = await offlineInstallation(notes, { clock: () => this.now });
  });
Then('GTD keeps {int} Areas', async function (this: InStepWorld, count: number) {
  assert.equal((await this.installation!.cli('catalog', 'status')).areas.areas, count);
});
Given("GTD's scheduled checks have run", async function (this: InStepWorld) {
  this.logged = this.installation!.host.harness.inspection.logEntries.length;
  await checks(this);
});
When('{int} minutes pass with GTD\'s scheduled checks running', async function (this: InStepWorld, minutes: number) {
  for (let i = 0; i < minutes; i++) { this.now += minute; await checks(this); }
});
When('{int} minutes pass without GTD\'s scheduled checks running', function (this: InStepWorld, minutes: number) { this.now += minutes * minute; });
When('the GTD plugin restarts', async function (this: InStepWorld) { await this.installation!.restart(); });

Then('the view says GTD and Obsidian agree, with the time of the last check', async function (this: InStepWorld) {
  const read = await view(this);
  assert.equal(read.agree, true, JSON.stringify({ ...read, jobs: undefined }));
  assert.equal(typeof read.checkedAt, 'number');
  assert.ok(read.checkedAt <= this.now);
});
Then('the Obsidian tab counts nothing', async function (this: InStepWorld) { assert.equal((await view(this)).attention, 0); });
Then('the Obsidian tab counts {int}', async function (this: InStepWorld, count: number) { assert.equal((await view(this)).attention, count); });
Then('the Obsidian tab counts at least {int}', async function (this: InStepWorld, count: number) { assert.ok((await view(this)).attention >= count); });
Then('the agent tool reads the same as the view', async function (this: InStepWorld) {
  assert.deepEqual(await this.installation!.tool('gtd_read_in_step', {}), await view(this));
});

Given('someone edits the Standard, the Relationships table, the conversations and the TODO heading of the notes in Obsidian', function (this: InStepWorld) {
  edit(this, home, note => note.replace('Keep it tidy.', 'Keep it tidy, monthly.'));
  edit(this, project, note => note.replace('| --- | --- |\n', '| --- | --- |\n| [[People/Alex Example]] | Neighbour |\n')
    .replace('## Active conversations\n\n- [Quote](<https://app.fastmail.com/mail/Inbox/T-quote>)\n',
      '## Active conversations\n\n## Archived conversations\n\n- [Quote](<https://app.fastmail.com/mail/Inbox/T-quote>)\n')
    .replace('## TODO\n', '## Tasks\n'));
});
When('an agent changes the Standard, a role and a conversation in GTD', async function (this: InStepWorld) {
  await standard(this, 'Keep it tidy, daily.');
  const fx = await fixture(this.installation!);
  const role = await this.installation!.tool('gtd_update_relationships', { kind: 'project', source: fx.source, id: fx.project,
    requestId: randomUUID(), changes: [{ person: fx.person, operation: 'set', role: 'Painter' }] });
  assert.equal(role.outcome, 'applied', JSON.stringify(role));
  const unsnoozed = await this.installation!.tool('gtd_unsnooze_correspondence', { source: fx.source, id: fx.project,
    conversationId: createHash('sha256').update('https://app.fastmail.com/mail/Inbox/T-receipt').digest('hex'), operationId: randomUUID() });
  assert.equal(unsnoozed.state, 'unsnoozed', JSON.stringify(unsnoozed));
});
Then('the view lists these holds, each with plain words and a link to its page:', async function (this: InStepWorld, table) {
  const read = await view(this);
  assert.deepEqual(read.holds.map(({ owner, part, reason }: any) => ({ owner, part, reason })), table.hashes());
  for (const hold of read.holds) {
    assert.ok(hold.words.length > 20, hold.words);
    assert.match(hold.href, new RegExp(`^/plugins/gtd/${{ project: 'projects', area: 'areas', person: 'people' }[hold.owner as string]}/[\\w-]+$`));
  }
});
Then('no words in the view name a category code', async function (this: InStepWorld) {
  const read = await view(this);
  const words = [...read.holds, ...read.gone, ...read.overdue].map((row: any) => row.words);
  assert.deepEqual(words.filter((text: string) => /\b[a-z]+_[a-z_]+\b/.test(text)), []);
});
Then('the Project page says its actions and Relationships table are not updated in Obsidian', async function (this: InStepWorld) {
  const fx = await fixture(this.installation!);
  const actions: any = await this.installation!.rpcCall('readNoteActions', { kind: 'project', source: fx.source, id: fx.project });
  const roles: any = await this.installation!.rpcCall('readRelationships', { kind: 'project', source: fx.source, id: fx.project });
  assert.deepEqual([actions.notUpdated, roles.notUpdated], [{ id: fx.project, reason: 'heading_missing' }, { id: fx.project, reason: 'relationships_edited' }]);
});

Given('someone renames the TODO heading of the Project note in Obsidian', function (this: InStepWorld) {
  edit(this, project, note => note.replace('## TODO\n', '## Tasks\n'));
});
Given('the view lists the TODO hold', async function (this: InStepWorld) {
  assert.deepEqual((await view(this)).holds.map(({ part, reason }: any) => ({ part, reason })), [{ part: 'todo', reason: 'heading_missing' }]);
});
When('someone restores the TODO heading of the Project note in Obsidian', function (this: InStepWorld) {
  edit(this, project, note => note.replace('## Tasks\n', '## TODO\n'));
});

Given('someone deletes the Project note and the People note in Obsidian', function (this: InStepWorld) {
  assert.ok(this.installation!.notes.delete(project) && this.installation!.notes.delete('People/Alex Example.md'));
});
Given('someone adds the notes {string} and {string} in Obsidian', function (this: InStepWorld, first: string, second: string) {
  for (const path of [first, second]) this.installation!.notes.set(path, '# Note\n');
});
Given('someone adds the People note {string} naming Alex\'s ID in Obsidian', async function (this: InStepWorld, path: string) {
  const fx = await fixture(this.installation!);
  this.installation!.notes.set(path, `---\nid: ${fx.person}\n---\n# Alex\n`);
});
Given('Obsidian holds the Project note and the People note in an unresolved sync conflict', function (this: InStepWorld) {
  // iCloud moves a conflicted note aside into numbered copies: Obsidian lists no note at its path.
  const installation = this.installation!;
  this.moved = [project, 'People/Alex Example.md'].map(path => {
    const text = installation.notes.get(path)!;
    installation.notes.delete(path);
    installation.conflictedNotes.add(path);
    return [path, text] as [string, string];
  });
});
Given('the Project note has an unresolved sync conflict, with the conflict copy beside it', function (this: InStepWorld) {
  // The note stays at its path: Obsidian lists it and answers an unchecked read, and refuses a checked read and a write.
  this.installation!.conflictedNotes.add(project);
  this.kept = this.installation!.notes.get(project)!;
});
When('an agent adds an action to the Project', async function (this: InStepWorld) {
  const fx = await fixture(this.installation!);
  const added = await this.installation!.tool('gtd_add_action', { kind: 'project', source: fx.source, id: fx.project, text: 'Sand the gate' });
  assert.equal(added.outcome, 'saved_in_gtd', JSON.stringify(added));
});
Then('GTD has not written to the Project note', function (this: InStepWorld) {
  assert.equal(this.installation!.notes.get(project), this.kept);
});
When('the conflict copy is removed in Obsidian, leaving the note as it was', function (this: InStepWorld) {
  this.installation!.conflictedNotes.delete(project);
});
Then('the Project note lists the new action', function (this: InStepWorld) {
  assert.match(this.installation!.notes.get(project)!, /^- \[ \] Sand the gate$/m);
});
When('the sync conflicts are resolved in Obsidian, leaving both notes as they were', function (this: InStepWorld) {
  for (const [path, text] of this.moved!) { this.installation!.conflictedNotes.delete(path); this.installation!.notes.set(path, text); }
});
Then('the view lists nothing as gone', async function (this: InStepWorld) { assert.deepEqual((await view(this)).gone, []); });
Then('Obsidian has been asked about both notes', function (this: InStepWorld) {
  assert.deepEqual([...new Set(this.installation!.conflictReads)].sort(), this.moved!.map(([path]) => path).sort());
  this.asked = this.installation!.conflictReads.length;
});
Then('Obsidian was not asked about either note again', function (this: InStepWorld) {
  assert.equal(this.installation!.conflictReads.length, this.asked);
});
Then('the view lists the Project and the person as gone, each with plain words and a link to its page', async function (this: InStepWorld) {
  const read = await view(this);
  assert.deepEqual(read.gone.map(({ owner, name }: any) => ({ owner, name })),
    [{ owner: 'project', name: 'Paint the fence' }, { owner: 'person', name: 'Alex Example' }]);
  for (const item of read.gone) assert.ok(item.words.length > 20 && item.href.startsWith('/plugins/gtd/'), JSON.stringify(item));
});
Then('the view lists these notes as not followed:', async function (this: InStepWorld, table) {
  assert.deepEqual((await view(this)).unfollowed.map(({ folder, name }: any) => ({ folder, name })), table.hashes());
});

When('an agent adds an action to the Area', async function (this: InStepWorld) {
  const fx = await fixture(this.installation!);
  const added = await this.installation!.tool('gtd_add_action', { kind: 'area', source: fx.source, id: fx.area, text: 'Wash windows' });
  assert.equal(added.outcome, 'saved_in_gtd', JSON.stringify(added));
});
Then('the view says GTD is writing {int} change to Obsidian, waiting no longer than a few passes', async function (this: InStepWorld, count: number) {
  assert.deepEqual((await view(this)).writing, { count, waiting: 0 });
});
Then('the view says {int} change has waited more than a few passes', async function (this: InStepWorld, count: number) {
  assert.equal((await view(this)).writing.waiting, count);
});

Then('the view does not say GTD and Obsidian agree', async function (this: InStepWorld) { assert.equal((await view(this)).agree, false); });
Then('the view names each minute\'s check as not finished since its last run', async function (this: InStepWorld) {
  const read = await view(this);
  assert.deepEqual(read.overdue.map((row: any) => row.job).sort(), [...minuteJobs].sort());
  for (const row of read.overdue) assert.ok(typeof row.okAt === 'number' && row.words.length > 10, JSON.stringify(row));
});

Then('catalog status reports for each scheduled job its last start and finish, coverage, duration and result', async function (this: InStepWorld) {
  const { checks: status } = await this.installation!.cli('catalog', 'status');
  // The first imports ran before the scheduled pass and are done, and checked every note's version as they did;
  // every job that runs each minute has run since.
  for (const job of status.jobs.filter((row: any) => row.intervalMs === minute && row.job !== 'imports')) {
    assert.equal(typeof job.startedAt, 'number', job.job);
    assert.ok(job.finishedAt >= job.startedAt && job.ms >= 0 && typeof job.result === 'string', JSON.stringify(job));
    assert.equal(job.overdue, false, job.job);
  }
  assert.ok(status.jobs.some((job: any) => typeof job.covered === 'number' && job.covered > 0));
});
Then('catalog status reports that the TODO audit reads {int} owner notes, {int} a minute, every {int} minute',
  async function (this: InStepWorld, owners: number, perMinute: number, minutes: number) {
    assert.deepEqual((await this.installation!.cli('catalog', 'status')).checks.auditRotation, { owners, perMinute, minutes });
  });
Then('catalog status names no Project, Area or person', async function (this: InStepWorld) {
  const { stdout } = await this.installation!.host.harness.behavior.runCli(['catalog', 'status']);
  for (const name of ['Paint the fence', 'Home', 'Alex']) assert.ok(!stdout!.includes(name), name);
});
Then("catalog status still reports each job's last run", async function (this: InStepWorld) {
  const { checks: status } = await this.installation!.cli('catalog', 'status');
  assert.deepEqual(status.jobs.filter((job: any) => job.intervalMs === minute && job.job !== 'imports' && job.finishedAt === null)
    .map((job: any) => job.job), []);
});
// A row an earlier version left in GTD's record of job runs, for a job it no longer has.
const oldJob = 'plugin_requests';
const oldRun = (world: InStepWorld) => world.installation!.host.bb.storage.database()
  .prepare('SELECT * FROM gtd_job_runs WHERE job = ?').get(oldJob) as Record<string, unknown> | undefined;
Given("GTD's record still holds the last run of the request queue job an earlier version had, a day ago", function (this: InStepWorld) {
  const at = this.now - 24 * 60 * minute;
  this.installation!.host.bb.storage.database().prepare('INSERT OR REPLACE INTO gtd_job_runs VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(oldJob, at, at + 400, null, 400, 'not_recorded', at + 400);
  this.stored = oldRun(this);
});
Then('neither the view, the agent tool nor catalog status names that job, and nothing is overdue', async function (this: InStepWorld) {
  const read = await view(this), tool = await this.installation!.tool('gtd_read_in_step', {});
  const { checks: status } = await this.installation!.cli('catalog', 'status');
  for (const jobs of [read.jobs, tool.jobs, status.jobs]) assert.deepEqual(jobs.filter((job: any) => job.job === oldJob || job.overdue), []);
  assert.deepEqual([read.overdue, tool.overdue], [[], []]);
  for (const text of [JSON.stringify(read), JSON.stringify(tool), JSON.stringify(status)]) assert.ok(!text.includes(oldJob));
});
Then("GTD's record still holds that run, unchanged", function (this: InStepWorld) {
  assert.deepEqual(oldRun(this), this.stored);
});
Then('that pass logged nothing', function (this: InStepWorld) {
  assert.deepEqual(this.installation!.host.harness.inspection.logEntries.slice(this.logged), []);
});

Given("the view's last check time is noted", async function (this: InStepWorld) {
  this.checkedAt = (await view(this)).checkedAt;
  assert.equal(typeof this.checkedAt, 'number');
});
Then('the view names the folder listings and people checks as overdue', async function (this: InStepWorld) {
  const overdue = (await view(this)).overdue.map((row: any) => row.job);
  for (const job of ['listings', 'people_follow']) assert.ok(overdue.includes(job), JSON.stringify(overdue));
});
Then("the view's last check time has not moved", async function (this: InStepWorld) {
  assert.equal((await view(this)).checkedAt, this.checkedAt);
});

// A note whose properties Obsidian cannot read (Plan 071).
const notes = { 'Project note': project, 'Area note': home, 'People note': 'People/Alex Example.md' } as const;
type NoteName = keyof typeof notes;
const unreadable = 'broken: [one\n';
Given(/^someone breaks the properties at the top of the (Project|Area|People) note in Obsidian$/, function (this: InStepWorld, kind: string) {
  // A list left open is not YAML, so Obsidian lists the note with no properties and reads none of it.
  edit(this, notes[`${kind} note` as NoteName], note => note.startsWith('---\n') ? note.replace('---\n', '---\n' + unreadable) : `---\n${unreadable}---\n${note}`);
});
When(/^someone corrects the properties at the top of the (Project|Area|People) note in Obsidian$/, function (this: InStepWorld, kind: string) {
  edit(this, notes[`${kind} note` as NoteName], note => note.replace(`---\n${unreadable}---\n`, '').replace(unreadable, ''));
});
Given(/^someone ticks "([^"]+)" in the (Project|Area) note in Obsidian$/, function (this: InStepWorld, text: string, kind: string) {
  edit(this, notes[`${kind} note` as NoteName], note => note.replace(`- [ ] ${text}\n`, `- [x] ${text}\n`));
});
Given('nothing else changes', function () {});
When('Obsidian cannot list its folders completely', function (this: InStepWorld) { this.installation!.incomplete = true; });
Given('an agent renames the Project', async function (this: InStepWorld) {
  const fx = await fixture(this.installation!);
  const renamed = await this.installation!.tool('gtd_change_project', { source: fx.source, requestId: randomUUID(), id: fx.project, name: 'Paint the old fence' });
  assert.equal(renamed.state, 'applied', JSON.stringify(renamed));
});
Given('an agent adds an action and a role to the Project', async function (this: InStepWorld) {
  const fx = await fixture(this.installation!);
  const added = await this.installation!.tool('gtd_add_action', { kind: 'project', source: fx.source, id: fx.project, text: 'Sand the gate' });
  assert.equal(added.outcome, 'saved_in_gtd', JSON.stringify(added));
  const role = await this.installation!.tool('gtd_update_relationships', { kind: 'project', source: fx.source, id: fx.project,
    requestId: randomUUID(), changes: [{ person: fx.person, operation: 'set', role: 'Painter' }] });
  assert.equal(role.outcome, 'applied', JSON.stringify(role));
});
Given('an agent unsnoozes a conversation in the Project', async function (this: InStepWorld) {
  const fx = await fixture(this.installation!);
  const unsnoozed = await this.installation!.tool('gtd_unsnooze_correspondence', { source: fx.source, id: fx.project,
    conversationId: createHash('sha256').update('https://app.fastmail.com/mail/Inbox/T-receipt').digest('hex'), operationId: randomUUID() });
  assert.equal(unsnoozed.state, 'unsnoozed', JSON.stringify(unsnoozed));
});
Given('an agent renames the Area and changes its Standard', async function (this: InStepWorld) {
  const fx = await fixture(this.installation!);
  const renamed = await this.installation!.tool('gtd_rename_area', { source: fx.source, id: fx.area, newFilename: 'House.md' });
  assert.ok(['renamed', 'applied'].includes(renamed.outcome ?? renamed.state), JSON.stringify(renamed));
  await standard(this, 'Keep it tidy, daily.');
});
Then(/^the view says of the (project|area|person):$/, async function (this: InStepWorld, owner: string, words: string) {
  const fx = await fixture(this.installation!);
  const id = { project: fx.project, area: fx.area, person: fx.person }[owner];
  assert.deepEqual((await view(this)).holds.filter((hold: any) => hold.id === id).map((hold: any) => hold.words), [words]);
});
/**
 * Every reason GTD gives for one Project, Area or person, by the place that gives it: each page and the agent tool that
 * reads the same, the lists, and catalog status. The in-step view is checked on its own.
 */
async function reasons(world: InStepWorld, owner: 'project' | 'area' | 'person') {
  const installation = world.installation!, fx = await fixture(installation);
  const id = { project: fx.project, area: fx.area, person: fx.person }[owner];
  const ref = { source: fx.source, id };
  const kind = owner === 'person' ? undefined : owner;
  const given = (...found: (string | undefined)[]) => found.filter((reason): reason is string => !!reason);
  const listed = (rows: any[] | undefined) => (rows ?? []).filter(row => row.id === id).flatMap(row => {
    if (!row.obsidianReason) return [];
    // A list gives the code and the words the view gives for it.
    assert.equal(row.obsidianReason.text, holdWords(owner as 'project' | 'area', 'note', row.obsidianReason.code));
    return [row.obsidianReason.code];
  });
  const browse = await installation.rpcCall('browseInventory', { includeAreas: true }) as any;
  const status = await installation.cli('catalog', 'status');
  const section = { project: [status.notUpdated, status.conversations?.notUpdated], area: [status.areas?.notUpdated, status.areas?.standards?.notUpdated],
    person: [] as unknown[] }[owner];
  // People's counts are grouped with every Project's and Area's role table.
  const statusRows = [...section, status.people?.notUpdated].flatMap(rows => (rows as { id?: string; reason: string }[] | undefined) ?? [])
    .filter(row => row.id === undefined || row.id === id);
  return {
    actions: kind ? given((await installation.rpcCall('readNoteActions', { kind, ...ref }) as any).notUpdated?.reason) : [],
    relationships: kind ? given((await installation.rpcCall('readRelationships', { kind, ...ref }) as any).notUpdated?.reason,
      (await installation.tool('gtd_list_relationships', { kind, ...ref })).notUpdated?.reason) : [],
    Standard: owner === 'area' ? given((await installation.rpcCall('readAreaStandard', ref) as any).notUpdated?.reason,
      (await installation.tool('gtd_read_area_standard', ref)).notUpdated?.reason) : [],
    conversations: owner === 'project' ? given((await installation.rpcCall('readCorrespondence', ref) as any).notUpdated?.reason,
      (await installation.tool('gtd_list_correspondence', ref)).notUpdated) : [],
    'project lists': owner === 'project' ? [...listed(browse.projects.projects), ...listed((await installation.tool('gtd_list_projects', {})).projects)] : [],
    'area lists': owner === 'area' ? [...listed(browse.areas.areas), ...listed((await installation.tool('gtd_list_areas', {})).areas)] : [],
    'catalog status': statusRows.map(row => row.reason),
  };
}
Then(/^the reason GTD gives for the (project|area|person) is properties_unreadable in exactly these places: (.+)$/,
  async function (this: InStepWorld, owner: 'project' | 'area' | 'person', places: string) {
    const found = await reasons(this, owner);
    assert.deepEqual(Object.entries(found).filter(([, given]) => given.length).map(([place]) => place).sort(), places.split(', ').sort(),
      JSON.stringify(found));
    assert.deepEqual([...new Set(Object.values(found).flat())], ['properties_unreadable'], JSON.stringify(found));
  });
Then(/^GTD has "([^"]+)" (still to do|done)$/, async function (this: InStepWorld, text: string, state: string) {
  const fx = await fixture(this.installation!);
  const { actions } = await this.installation!.rpcCall('readNoteActions', { kind: 'project', source: fx.source, id: fx.project }) as any;
  assert.deepEqual(actions.filter((action: any) => action.text === text).map((action: any) => action.complete), [state === 'done']);
});
Then('the view holds the project for the sync conflict', async function (this: InStepWorld) {
  const fx = await fixture(this.installation!);
  const view = await this.installation!.rpcCall('readInStep', {}) as { holds: { owner: string; id: string; reason: string }[] };
  const held = view.holds.filter(hold => hold.owner === 'project' && hold.id === fx.project).map(hold => hold.reason);
  assert.ok(held.includes('conflict'), JSON.stringify(held));
  assert.ok(!held.includes('properties_unreadable'), JSON.stringify(held));
});
Then('no place gives properties_unreadable for the project', async function (this: InStepWorld) {
  const found = await reasons(this, 'project');
  assert.ok(!Object.values(found).flat().includes('properties_unreadable'), JSON.stringify(found));
});

// A lost note Obsidian cannot read among the notes missing from the listings, and a People note it cannot read (Plan 073).
type LostWorld = InStepWorld & { asked?: number; minutes?: string[][]; bbClock?: { real: () => number; skew: number } };
/** BB's own clock, which the hourly and five-minute checks keep, moved on with GTD's for the rest of the scenario. */
function moveBbClock(world: LostWorld, ms: number) {
  if (!world.bbClock) {
    const clock = world.bbClock = { real: Date.now, skew: 0 };
    Date.now = () => clock.real() + clock.skew;
  }
  world.bbClock.skew += ms;
}
After(function (this: LostWorld) { if (this.bbClock) Date.now = this.bbClock.real; });
const pathOf = (world: InStepWorld, title: string) => [...world.installation!.notes.keys()].find(path => path.endsWith(`/${title}.md`))!;
Given('GTD is installed over a vault with one of everything a page shows and the Projects {string} and {string}, with a clock',
  async function (this: InStepWorld, first: string, second: string) {
    this.now = Date.now();
    const notes = offlineNotes();
    // The first is listed before "Paint the fence", the second after it.
    notes.set(`Projects/Active/${first}.md`, `---\nid: project-${randomUUID()}\n---\n\n## TODO\n\n- [ ] Start\n`)
      .set(`Projects/${second}.md`, `---\nid: project-${randomUUID()}\n---\n\n## TODO\n\n- [ ] Start\n`);
    this.installation = await offlineInstallation(notes, { clock: () => this.now });
  });
Given('an agent renames the Project {string} to {string}', async function (this: InStepWorld, title: string, name: string) {
  const { projects } = await this.installation!.rpcCall('browseInventory', { includeAreas: true }) as any;
  const id = projects.projects.find((row: any) => row.title === title).id;
  const renamed = await this.installation!.tool('gtd_change_project', { source: 'vault', requestId: randomUUID(), id, name });
  assert.equal(renamed.state, 'applied', JSON.stringify(renamed));
});
Given('Obsidian holds the note of the Project {string} in an unresolved sync conflict', function (this: InStepWorld, title: string) {
  // iCloud moves a conflicted note aside: Obsidian lists no note at its path.
  const path = pathOf(this, title);
  this.installation!.notes.delete(path);
  this.installation!.conflictedNotes.add(path);
});
Then('the view holds these notes:', async function (this: InStepWorld, table) {
  const held = (await view(this)).holds.map((hold: any) => ({ name: hold.name, reason: hold.reason }));
  const sort = (rows: { name: string; reason: string }[]) => [...rows].sort((a, b) => (a.name + a.reason).localeCompare(b.name + b.reason));
  assert.deepEqual(sort(held), sort(table.hashes()));
});
Then('the view holds {string} for the sync conflict', async function (this: InStepWorld, name: string) {
  const held = (await view(this)).holds.filter((hold: any) => hold.name === name).map((hold: any) => hold.reason);
  assert.deepEqual(held, ['conflict']);
});
Then('the view lists {string} as gone', async function (this: InStepWorld, name: string) {
  const read = await view(this);
  assert.deepEqual(read.gone.map((entity: any) => entity.name), [name]);
  assert.ok(!read.holds.some((hold: any) => hold.name === name), JSON.stringify(read.holds));
});
const conflictReads = (world: InStepWorld, path: string) => world.installation!.checkedReads.filter(read => read === path).length;
// The lost notes the check asks about; the installation's second Project sits in Projects, its first in Projects/Active.
const lostPath = (title: string) => `Projects/${title}.md`;
Given('GTD\'s minute runs {int} times', async function (this: LostWorld, times: number) {
  this.minutes = [];
  for (let i = 0; i < times; i++) {
    const before = this.installation!.checkedReads.length;
    this.now += minute;
    await this.installation!.host.harness.behavior.runSchedule('production-action-delivery');
    this.minutes.push(this.installation!.checkedReads.slice(before));
  }
});
Then('in each of those minutes the check for sync conflicts asked about the Project note once and about {string} not at all', function (this: LostWorld, title: string) {
  assert.deepEqual(this.minutes!.map(paths => [paths.filter(path => path === project).length, paths.filter(path => path === lostPath(title)).length]),
    this.minutes!.map(() => [1, 0]));
  this.asked = conflictReads(this, lostPath(title));
});
Then('the check for sync conflicts has asked about {string} again', function (this: LostWorld, title: string) {
  assert.ok(conflictReads(this, lostPath(title)) > this.asked!);
});
When('an hour passes with GTD\'s scheduled checks running', async function (this: LostWorld) {
  this.now += 60 * minute;
  moveBbClock(this, 60 * minute);
  await checks(this);
});
When(/^(\d+) minutes pass by BB's clock with GTD's scheduled checks running$/, async function (this: LostWorld, minutes: string) {
  for (let i = 0; i < Number(minutes); i++) { this.now += minute; moveBbClock(this, minute); await checks(this); }
});
When('Obsidian stops answering reads of whole notes', function (this: InStepWorld) { this.installation!.versionsRefused = true; });
When('Obsidian answers reads of whole notes again', function (this: InStepWorld) { this.installation!.versionsRefused = false; });
Then('GTD logged once that the check for sync conflicts stopped because Obsidian did not answer', function (this: InStepWorld) {
  const lines = (this.installation!.host.harness.inspection.logEntries as { message: string }[]).map(entry => entry.message)
    .filter(message => message.startsWith('GTD unlisted_notes outcome=stopped'));
  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0]!, /^GTD unlisted_notes outcome=stopped reason=unavailable looked_at=\d+ refused=\d+$/);
});
Given('someone adds the People note {string} with properties Obsidian cannot read', function (this: InStepWorld, path: string) {
  this.installation!.notes.set(path, `---\n${unreadable}---\n# Sam\n`);
});
Then('GTD has neither read {string} to write to it nor written to it', function (this: InStepWorld, path: string) {
  assert.ok(!this.installation!.checkedReads.includes(path));
  assert.ok(!this.installation!.propertyWrites.includes(path));
});
When('someone corrects the properties of {string} by removing them', function (this: InStepWorld, path: string) {
  edit(this, path, note => note.replace(/^---\n[\s\S]*?---\n/, ''));
});
When(/^someone corrects the properties at the top of the People note in Obsidian by removing them$/, function (this: InStepWorld) {
  edit(this, notes['People note'], note => note.replace(/^---\n[\s\S]*?---\n/, ''));
});
When('GTD\'s minute runs once', async function (this: InStepWorld) {
  this.now += minute;
  await this.installation!.host.harness.behavior.runSchedule('production-action-delivery');
});
Then('{string} declares the person\'s ID', async function (this: InStepWorld, path: string) {
  const { people } = await this.installation!.rpcCall('listPeople', { offset: 0 }) as any;
  const id = people.find((person: any) => person.name === path.slice(path.lastIndexOf('/') + 1, -3)).id;
  assert.match(this.installation!.notes.get(path)!, new RegExp(`^---\\nid: "?${id}"?\\n---\\n`));
});
Given('the People note says he works at {string} and has the bio {string}', function (this: InStepWorld, organization: string, bio: string) {
  edit(this, notes['People note'], note => note.replace(/^---\n/, `---\norganization: ${organization}\n`) + `\n## Bio\n\n${bio}\n`);
});
Given('GTD has read the People note in the last profile check', async function (this: LostWorld) {
  for (let i = 0; i < 6; i++) { this.now += minute; moveBbClock(this, minute); await checks(this); }
});
const personRead = async (world: InStepWorld) => {
  const fx = await fixture(world.installation!);
  const read = await world.installation!.tool('gtd_read_person', { source: fx.source, id: fx.person });
  return { organization: read.organization ?? null, bio: read.bio ?? null };
};
Then('the person page shows {string} and the bio {string}', async function (this: InStepWorld, organization: string, bio: string) {
  assert.deepEqual(await personRead(this), { organization, bio });
});
Then('the person page shows no organisation and the bio {string}', async function (this: InStepWorld, bio: string) {
  assert.deepEqual(await personRead(this), { organization: null, bio });
});

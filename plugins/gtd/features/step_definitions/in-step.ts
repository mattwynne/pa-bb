import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Given, Then, When } from '@cucumber/cucumber';
import type { GtdWorld } from '../support/world.ts';
import type { Installation } from '../support/installation.ts';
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

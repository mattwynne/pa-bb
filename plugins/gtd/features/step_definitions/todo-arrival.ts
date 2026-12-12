import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Given, Then, When } from '@cucumber/cucumber';
import type { GtdWorld } from '../support/world.ts';
import { Installation } from '../support/installation.ts';

/** One call GTD made to the Obsidian plugin: its method, the note it named, and whether it asked for a section. */
type Call = { method: string; path?: string; section: boolean };
type Action = { text: string; status: string; id: string; line: number };
type ArrivalWorld = GtdWorld & { installation?: Installation; calls: Call[]; paths: Map<string, string>;
  /** Each action's ID by owner and text, as the last edit found them. */
  actionIds: Map<string, Map<string, string>>; loggedAt: number; perLook: Call[][];
  /** GTD's clock: each look is a minute after the one before, unless a step says otherwise. */
  now: number;
  /** The line the owner cut, and the note as it was before. */
  cut?: { line: string; before: string };
  /** Runs as each call reaches Obsidian, before Obsidian answers it. */
  onCall?: (call: Call) => void;
  /** The notes a scenario changes in GTD, in the order it names them. */
  group?: string[] };

const todo = (titles: string[]) => `## TODO\n\n${titles.map(title => `- [ ] ${title}\n`).join('')}`;
const db = (world: ArrivalWorld) => world.installation!.host.bb.storage.database();
const pathOf = (world: ArrivalWorld, name: string) => {
  if (name === 'the note GTD checks last') return lastChecked(world);
  const path = world.paths.get(name);
  assert.ok(path, name);
  return path;
};
/** The note the sweep and the rotation come to last: the oldest Action owner. */
const lastChecked = (world: ArrivalWorld) => (db(world).prepare(
  'SELECT path FROM gtd_production_owners WHERE active = 1 ORDER BY rowid ASC LIMIT 1').get() as { path: string }).path;
const owners = (world: ArrivalWorld) => (db(world).prepare('SELECT count(*) AS n FROM gtd_production_owners WHERE active = 1').get() as { n: number }).n;
const kindOf = (path: string) => path.startsWith('Areas/') ? 'area' : 'project';
const read = async (world: ArrivalWorld, path: string) => await world.installation!.rpcCall('readNoteActions',
  { kind: kindOf(path), source: 'vault', id: path }) as { version: string; actions: Action[]; notUpdated?: { reason: string } };
const remember = async (world: ArrivalWorld, path: string) =>
  world.actionIds.set(path, new Map((await read(world, path)).actions.map(action => [action.text, action.id])));
const setNote = (world: ArrivalWorld, path: string, change: (text: string) => string) => {
  const before = world.installation!.notes.get(path)!, after = change(before);
  assert.notEqual(after, before);
  world.installation!.notes.set(path, after);
};
const titles = (text: string) => [...text.matchAll(/"([^"]+)"/g)].map(([, title]) => title!);
const range = (from: string, to: string) => {
  const [, stem, first] = /^(.*?)(\d+)$/.exec(from)!, last = Number(/(\d+)$/.exec(to)![1]);
  return Array.from({ length: last - Number(first) + 1 }, (_, i) => `${stem}${Number(first) + i}`);
};
/** The parts of an owner the out-of-step view holds. */
const held = async (world: ArrivalWorld, name: string) => ((await world.installation!.rpcCall('readInStep', {})) as
  { holds: { name: string; part: string }[] }).holds.filter(hold => hold.name === name).map(hold => hold.part);
const messages = (world: ArrivalWorld) => (world.installation!.host.harness.inspection.logEntries as { message: string; level?: string }[]);

/** One pass of GTD's minute job, a minute after the last, then the projection it wakes, recording its calls to Obsidian. */
async function look(world: ArrivalWorld, after = 60_000) {
  world.now += after;
  world.calls = [];
  await world.installation!.host.harness.behavior.runSchedule('production-action-delivery');
  await world.installation!.projected();
  world.perLook.push(world.calls);
}
async function looks(world: ArrivalWorld, count: number) {
  world.perLook = [];
  for (let i = 0; i < count; i++) await look(world);
}
const lookedAt = (calls: Call[], path: string) => calls.some(call => call.method === 'noteEvidence' && call.section && call.path === path);
/** A full read of a changed TODO section: GTD checks the first open task before it takes the section in. */
const readsOf = (calls: Call[], path: string) => calls.filter(call => call.method === 'readSectionTask' && call.path === path).length;
const versionChecks = (calls: Call[]) => calls.filter(call => call.method === 'noteEvidence' && !call.section).length;
const rotation = (world: ArrivalWorld) => Math.ceil(owners(world) / 16) + 1;

async function addProjects(world: ArrivalWorld, from: number, count: number) {
  for (let i = from; i < from + count; i++) {
    const path = `Projects/Errand ${i}.md`;
    world.installation!.project(path, todo(['Buy paint', 'Call Alex']));
    world.paths.set(`Errand ${i}`, path);
  }
}

Given('GTD keeps {int} Projects and the Areas {string} and {string}, each note listing {string} and {string}',
  async function (this: ArrivalWorld, count: number, home: string, garden: string, a: string, b: string) {
    this.calls = []; this.perLook = []; this.paths = new Map(); this.actionIds = new Map(); this.loggedAt = 0; this.now = Date.now();
    this.installation = new Installation({ clock: () => this.now, sdk: { projects: { list: async () => [{ id: 'personal', kind: 'personal' }] } },
      dependencies: { askActionThreadTitle: async () => { throw new Error('No model'); } },
      rpc: ({ pluginId, method, input }) => {
        if (pluginId === 'obsidian') {
          const call = { method, path: input?.path, section: !!input?.requiredSection };
          this.calls.push(call);
          this.onCall?.(call);
        }
        return undefined;
      } });
    assert.deepEqual([a, b], ['Buy paint', 'Call Alex']);
    await addProjects(this, 1, count);
    for (const area of [home, garden]) {
      const path = `Areas/${area}.md`;
      this.installation.notes.set(path, `---\nid: area-${randomUUID()}\n---\n\n${todo([a, b])}`);
      this.installation.folders.push(`Areas/${area}`);
      this.paths.set(area, path);
    }
    await this.installation.imported();
    await looks(this, 3);
  });
Given('GTD keeps {int} more Projects, each note listing {string} and {string}', async function (this: ArrivalWorld, count: number, a: string, b: string) {
  for (let i = 0; i < count; i++) {
    const name = `More ${i + 1}`;
    const answer = await this.installation!.tool('gtd_create_project', { source: 'vault', name });
    assert.equal(answer.state, 'created', JSON.stringify(answer));
  }
  await looks(this, 3);
  for (let i = 0; i < count; i++) {
    const name = `More ${i + 1}`;
    this.paths.set(name, (db(this).prepare('SELECT path FROM gtd_projects WHERE title = ?').get(name) as { path: string }).path);
  }
  // GTD's own Projects start with no TODO section; the owner lists the two actions in each, and GTD takes them in.
  for (let i = 0; i < count; i++) setNote(this, pathOf(this, `More ${i + 1}`), text => `${text.replace(/\n*$/, '\n\n')}${todo([a, b])}`);
  for (let i = 0; i < 3 * rotation(this); i++) await look(this);
});
Given('the rotation has just read the note of {string}', async function (this: ArrivalWorld, name: string) {
  const path = pathOf(this, name);
  for (let i = 0; i < 2 * rotation(this); i++) {
    await look(this);
    if (lookedAt(this.calls, path)) { await remember(this, path); return; }
  }
  assert.fail(`The rotation did not read ${name}`);
});
Given('the rotation has just read the note GTD checks last', async function (this: ArrivalWorld) {
  const path = lastChecked(this);
  for (let i = 0; i < 2 * rotation(this); i++) {
    await look(this);
    if (lookedAt(this.calls, path)) { await remember(this, path); return; }
  }
  assert.fail('The rotation did not read the note GTD checks last');
});
/** The rotation's next page holds the note: it has just read it, and the looks for the rest of its pages have run. */
Given('the rotation reads the note of {string} at the next look', async function (this: ArrivalWorld, name: string) {
  const path = pathOf(this, name);
  for (let i = 0; i < 2 * rotation(this) && !lookedAt(this.calls, path); i++) await look(this);
  assert.ok(lookedAt(this.calls, path), `The rotation did not read ${name}`);
  for (let i = 1; i < Math.ceil(owners(this) / 16); i++) await look(this);
  await remember(this, path);
});
Given('Obsidian cannot say whether its folders changed', function (this: ArrivalWorld) { this.installation!.folderCounter = 'unanswered'; });
Given("Obsidian's folder counter does not move", async function (this: ArrivalWorld) {
  this.installation!.folderCounter = 'frozen';
  // The first look sees the counter it has not seen before, and checks every note once.
  await looks(this, 2);
});
Given('Obsidian declines to show the version of the note of {string}', function (this: ArrivalWorld, name: string) {
  this.installation!.declinedNotes.add(pathOf(this, name));
});
Given('{string} in the note of {string} has the context {string}, and GTD has taken that in',
  async function (this: ArrivalWorld, title: string, name: string, context: string) {
    const path = pathOf(this, name);
    setNote(this, path, text => text.replace(`- [ ] ${title}\n`, `- [ ] ${title} [[Contexts/${context}]]\n`));
    for (let i = 0; i < 2 * rotation(this); i++) {
      await look(this);
      if ((await read(this, path)).actions.some(action => action.text === `${title} [[Contexts/${context}]]`)) return;
    }
    assert.fail(JSON.stringify((await read(this, path)).actions));
  });
Given("Obsidian answers neither its folder counter nor a note's version", function (this: ArrivalWorld) {
  this.installation!.folderCounter = 'refused';
  this.installation!.versionsRefused = true;
  this.loggedAt = messages(this).length;
});

When('the owner ticks {string} in the note of {string}', function (this: ArrivalWorld, title: string, name: string) {
  setNote(this, pathOf(this, name), text => text.replace(`- [ ] ${title}\n`, `- [x] ${title}\n`));
});
When('the owner ticks {string} in the note GTD checks last', function (this: ArrivalWorld, title: string) {
  setNote(this, lastChecked(this), text => text.replace(`- [ ] ${title}\n`, `- [x] ${title}\n`));
});
When('the owner ticks {string} in the notes of {string} to {string}', function (this: ArrivalWorld, title: string, from: string, to: string) {
  for (const name of range(from, to)) setNote(this, pathOf(this, name), text => text.replace(`- [ ] ${title}\n`, `- [x] ${title}\n`));
});
When('the owner adds {string} under TODO in the note of {string}', function (this: ArrivalWorld, title: string, name: string) {
  setNote(this, pathOf(this, name), text => text + `- [ ] ${title}\n`);
});
When('the owner adds a second {string} line under TODO in the note of {string}', function (this: ArrivalWorld, title: string, name: string) {
  setNote(this, pathOf(this, name), text => text + `- [ ] ${title}\n`);
});
When('the owner deletes the second {string} line in the note of {string}', function (this: ArrivalWorld, title: string, name: string) {
  setNote(this, pathOf(this, name), text => text.slice(0, text.lastIndexOf(`- [ ] ${title}\n`)));
});
When('the owner writes under another heading in the note of {string}', function (this: ArrivalWorld, name: string) {
  setNote(this, pathOf(this, name), text => text.replace('## TODO\n', '## Notes\n\nThe shop shuts at six.\n\n## TODO\n'));
});
When('the owner cuts the line {string} from the note of {string}', function (this: ArrivalWorld, title: string, name: string) {
  const path = pathOf(this, name), before = this.installation!.notes.get(path)!;
  const line = before.split('\n').find(line => line.startsWith('- [') && line.slice(6).startsWith(title))!;
  assert.ok(line, title);
  this.cut = { line, before };
  setNote(this, path, text => text.replace(line + '\n', ''));
});
When('the owner pastes the line {string} below {string} in the note of {string}', function (this: ArrivalWorld, title: string, below: string, name: string) {
  assert.ok(this.cut!.line.slice(6).startsWith(title));
  setNote(this, pathOf(this, name), text => text.replace(new RegExp(`(- \\[.\\] ${below}[^\\n]*\\n)`), `$1${this.cut!.line}\n`));
});
When('the owner pastes the line {string} back where it was in the note of {string}', function (this: ArrivalWorld, title: string, name: string) {
  assert.ok(this.cut!.line.slice(6).startsWith(title));
  setNote(this, pathOf(this, name), () => this.cut!.before);
});
When('the owner rewords {string} as {string} in the note of {string}', function (this: ArrivalWorld, from: string, to: string, name: string) {
  setNote(this, pathOf(this, name), text => text.replace(`] ${from}\n`, `] ${to}\n`));
});
When('the owner types {string} under TODO in the note of {string}, a few letters before each of {int} looks',
  async function (this: ArrivalWorld, words: string, name: string, count: number) {
    const path = pathOf(this, name), base = this.installation!.notes.get(path)!;
    const step = Math.ceil(words.length / count);
    this.perLook = [];
    for (let i = 1; i <= count; i++) {
      this.installation!.notes.set(path, base + `- [ ] ${words.slice(0, Math.min(words.length, i * step))}\n`);
      await look(this);
    }
  });
/** His save, with more he wrote under another heading, lands while GTD reads the note: between GTD's two reads of a changed
 * TODO section, where GTD checks the note's first open task. */
function savesWhileRead(world: ArrivalWorld, name: string, times: number) {
  const path = pathOf(world, name);
  let saves = 0;
  world.onCall = call => {
    if (call.method !== 'readSectionTask' || call.path !== path || saves >= times) return;
    saves++;
    setNote(world, path, text => text.replace('## TODO\n', `## Notes\n\nBring the brushes (${saves}).\n\n## TODO\n`));
  };
}
When('his note of {string} will save more of what he writes under another heading while GTD reads it, once', function (this: ArrivalWorld, name: string) {
  savesWhileRead(this, name, 1);
});
When('his note of {string} will save more of what he writes under another heading each time GTD reads it', function (this: ArrivalWorld, name: string) {
  savesWhileRead(this, name, Infinity);
});
When('he will add a second {string} line under TODO in the note of {string} just before GTD reads it to take the tick in',
  function (this: ArrivalWorld, title: string, name: string) {
    const path = pathOf(this, name);
    let sectionReads = 0;
    // The look reads the changed TODO section once to see it settle; the second read is the one that takes it in.
    this.onCall = call => {
      if (call.method !== 'noteEvidence' || !call.section || call.path !== path || ++sectionReads !== 2) return;
      setNote(this, path, text => text + `- [ ] ${title}\n`);
    };
  });
When('the owner finishes the line {string} as {string} in the note of {string}', function (this: ArrivalWorld, part: string, whole: string, name: string) {
  setNote(this, pathOf(this, name), text => text.replace(`] ${part}\n`, `] ${whole}\n`));
});
When('the owner changes the Area in the note of {string} to {string}', function (this: ArrivalWorld, name: string, area: string) {
  setNote(this, pathOf(this, name), text => text.replace(/^---\n/, `---\narea: "${area}"\n`));
});
When('GTD takes its next look', async function (this: ArrivalWorld) { await looks(this, 1); });
When('GTD takes {int} more looks', async function (this: ArrivalWorld, count: number) { for (let i = 0; i < count; i++) await look(this); });
When('GTD takes another look seconds later', async function (this: ArrivalWorld) { await look(this, 5_000); });
When('GTD takes its next {int} looks', async function (this: ArrivalWorld, count: number) { await looks(this, count); });
When('GTD has taken one rotation of looks', async function (this: ArrivalWorld) { await looks(this, rotation(this)); });
When('the owner adds {string} to {string} in GTD, and GTD writes it to the note', async function (this: ArrivalWorld, title: string, name: string) {
  const path = pathOf(this, name);
  const added = await this.installation!.tool('gtd_add_action', { kind: 'project', source: 'vault', id: path, text: title });
  assert.equal(added.outcome, 'saved_in_gtd', JSON.stringify(added));
  // GTD writes its own Actions to the note when the rotation reaches it.
  for (let i = 0; i < 2 * rotation(this) && !this.installation!.notes.get(path)!.includes(`] ${title}\n`); i++) await look(this);
  assert.ok(this.installation!.notes.get(path)!.includes(`] ${title}\n`), 'GTD wrote the action to the note');
});
When('an agent adds a conversation to {string}, and GTD writes it to the note', async function (this: ArrivalWorld, name: string) {
  const path = pathOf(this, name), url = 'https://app.fastmail.com/mail/Inbox/T-quote';
  this.installation!.mailbox.set(url, { status: 'ok', unread: 0, sender: null, latestAt: null });
  const before = this.installation!.notes.get(path)!;
  const added = await this.installation!.tool('gtd_add_correspondence', { source: 'vault', id: path, url, title: 'Quote', operationId: randomUUID() });
  assert.equal(added.state, 'added', JSON.stringify(added));
  for (let i = 0; i < 3 && this.installation!.notes.get(path) === before; i++) await look(this);
  assert.notEqual(this.installation!.notes.get(path), before, 'GTD wrote the conversation to the note');
});

Then('the Project of {string} is filed under {string}', function (this: ArrivalWorld, name: string, area: string) {
  const { area_ids } = db(this).prepare('SELECT area_ids FROM gtd_projects WHERE path = ?').get(pathOf(this, name)) as { area_ids: string };
  const titles = (JSON.parse(area_ids) as string[]).map(id => (db(this).prepare('SELECT title FROM gtd_areas WHERE id = ?').get(id) as { title: string }).title);
  assert.deepEqual(titles, [area]);
});
/** The IDs of the note's actions now, against those the rotation's last read found. */
const idsSince = async (world: ArrivalWorld, name: string) => {
  const path = pathOf(world, name), before = new Set(world.actionIds.get(path)!.values());
  const now = new Set((await read(world, path)).actions.map(action => action.id));
  return { deleted: [...before].filter(id => !now.has(id)), made: [...now].filter(id => !before.has(id)) };
};
Then('no action of {string} was deleted or made', async function (this: ArrivalWorld, name: string) {
  assert.deepEqual(await idsSince(this, name), { deleted: [], made: [] });
});
Then('no action of {string} was deleted, and one was made', async function (this: ArrivalWorld, name: string) {
  const { deleted, made } = await idsSince(this, name);
  assert.deepEqual([deleted.length, made.length], [0, 1]);
});
Then('{string} is done in {string}', async function (this: ArrivalWorld, title: string, name: string) {
  assert.equal((await read(this, pathOf(this, name))).actions.find(action => action.text === title)?.status, 'done');
});
Then('{string} is done in the note GTD checks last', async function (this: ArrivalWorld, title: string) {
  assert.equal((await read(this, lastChecked(this))).actions.find(action => action.text === title)?.status, 'done');
});
Then('{string} is not yet done in {string}', async function (this: ArrivalWorld, title: string, name: string) {
  assert.notEqual((await read(this, pathOf(this, name))).actions.find(action => action.text === title)?.status, 'done');
});
Then('{string} is not yet done in the note GTD checks last', async function (this: ArrivalWorld, title: string) {
  assert.notEqual((await read(this, lastChecked(this))).actions.find(action => action.text === title)?.status, 'done');
});
Then('{string} is done in at least {int} of {string} to {string}', async function (this: ArrivalWorld, title: string, least: number, from: string, to: string) {
  let done = 0;
  for (const name of range(from, to)) if ((await read(this, pathOf(this, name))).actions.find(action => action.text === title)?.status === 'done') done++;
  assert.ok(done >= least, `${done} done`);
});
Then('{string} is done in each of {string} to {string}', async function (this: ArrivalWorld, title: string, from: string, to: string) {
  for (const name of range(from, to))
    assert.equal((await read(this, pathOf(this, name))).actions.find(action => action.text === title)?.status, 'done', name);
});
Then(/^the actions of "([^"]+)" are (.+)$/, async function (this: ArrivalWorld, name: string, expected: string) {
  if (expected === 'held') return assert.deepEqual(await held(this, name), ['todo']);
  const { actions, notUpdated } = await read(this, pathOf(this, name));
  assert.deepEqual(actions.map(action => action.text), titles(expected));
  assert.equal(notUpdated, undefined);
});
Then('nothing is held for {string}', async function (this: ArrivalWorld, name: string) {
  assert.deepEqual(await held(this, name), []);
});
Then('{string} in {string} is the action that was {string}', async function (this: ArrivalWorld, now: string, name: string, before: string) {
  const path = pathOf(this, name);
  assert.equal((await read(this, path)).actions.find(action => action.text === now)?.id, this.actionIds.get(path)!.get(before));
});
Then('{string} in {string} is the action that was {string}, with the context {string}',
  async function (this: ArrivalWorld, now: string, name: string, before: string, context: string) {
    // An Action's Contexts are links in its line.
    const path = pathOf(this, name), withContext = (title: string) => `${title} [[Contexts/${context}]]`;
    const action = (await read(this, path)).actions.find(action => action.text === withContext(now));
    assert.ok(action, withContext(now));
    assert.equal(action.id, this.actionIds.get(path)!.get(withContext(before)));
  });
Then('GTD asked Obsidian once whether its folders changed, and checked no note\'s version', function (this: ArrivalWorld) {
  const [calls] = this.perLook;
  assert.equal(calls!.filter(call => call.method === 'inventoryRevision').length, 1);
  assert.equal(versionChecks(calls!), 0);
  assert.equal(calls!.filter(call => call.method === 'readSectionTask').length, 0);
});
Then('GTD did not look at the TODO section of {string}', function (this: ArrivalWorld, name: string) {
  const path = pathOf(this, name);
  assert.ok(this.perLook.every(calls => !lookedAt(calls, path)), JSON.stringify(this.perLook.map(calls => calls.filter(call => call.path === path))));
});
Then('GTD read {string} in {int} of those looks', function (this: ArrivalWorld, name: string, count: number) {
  const path = pathOf(this, name);
  assert.equal(this.perLook.filter(calls => readsOf(calls, path) > 0).length, count);
});
Then('GTD looked at the TODO section of {string} in {int} of those looks', function (this: ArrivalWorld, name: string, count: number) {
  const path = pathOf(this, name);
  assert.equal(this.perLook.filter(calls => lookedAt(calls, path)).length, count);
});
Then('GTD did not read {string} again', function (this: ArrivalWorld, name: string) {
  const path = pathOf(this, name);
  assert.ok(this.perLook.every(calls => readsOf(calls, path) === 0));
});
Then('GTD read {string} once in each of those looks', function (this: ArrivalWorld, name: string) {
  const path = pathOf(this, name);
  assert.deepEqual(this.perLook.map(calls => readsOf(calls, path)), this.perLook.map(() => 1));
});
Then('GTD checked the version of every note in that look', function (this: ArrivalWorld) {
  assert.equal(versionChecks(this.perLook[0]!), owners(this));
});
Then('GTD checked the version of {int} notes in that look', function (this: ArrivalWorld, count: number) {
  assert.equal(versionChecks(this.perLook[0]!), count);
});
Then('GTD logged that it took in {int} note at once, with counts only', function (this: ArrivalWorld, count: number) {
  const lines = messages(this).map(entry => entry.message).filter(message => message.startsWith('GTD todo_changes stage=look'));
  assert.deepEqual(lines, [`GTD todo_changes stage=look outcome=taken_in notes=${count} held=0 swept=${count} settling=0`]);
  for (const message of messages(this).map(entry => entry.message))
    assert.ok(!/Errand|Garden|Home|Buy paint|Call Alex|Projects\/|Areas\//.test(message), message);
});
Then('GTD logged once that the folder counter is unavailable', function (this: ArrivalWorld) {
  const lines = messages(this).slice(this.loggedAt).filter(entry => entry.message.startsWith('GTD todo_changes stage=counter'));
  assert.deepEqual(lines.map(entry => [entry.level, entry.message]), [['warn', 'GTD todo_changes stage=counter outcome=unavailable']]);
});
Then('GTD logged once that it could not check the notes', function (this: ArrivalWorld) {
  const lines = messages(this).slice(this.loggedAt).filter(entry => entry.message.startsWith('GTD todo_changes stage=check'));
  assert.deepEqual(lines.map(entry => [entry.level, entry.message]), [['warn', 'GTD todo_changes stage=check outcome=failed']]);
});

// GTD's own Action changes reaching the note at the next look (Plan 062).
type Line = { mark: string; title: string };
const noteLines = (world: ArrivalWorld, path: string): Line[] =>
  [...world.installation!.notes.get(path)!.matchAll(/^- \[(.)\] (.+)$/gm)].map(([, mark, title]) => ({ mark: mark!, title: title! }));
const otherHeading = '## Notes\n\nThe shop shuts at six.\n\n';
async function addInGtd(world: ArrivalWorld, path: string, title: string) {
  const added = await world.installation!.tool('gtd_add_action', { kind: kindOf(path), source: 'vault', id: path, text: title });
  assert.equal(added.outcome, 'saved_in_gtd', JSON.stringify(added));
}
async function editInGtd(world: ArrivalWorld, path: string, title: string, change: { status?: string; text?: string }) {
  const { version, actions } = await read(world, path);
  const saved = await world.installation!.tool('gtd_edit_action', { kind: kindOf(path), source: 'vault', id: path,
    line: actions.find(action => action.text === title)!.line, version, ...change });
  assert.equal(saved.outcome, 'saved_in_gtd', JSON.stringify(saved));
}
/** The Action owners' notes the rotation comes to last, the last first: the oldest owners. */
const comesLast = (world: ArrivalWorld, count: number) => (db(world).prepare(
  'SELECT path FROM gtd_production_owners WHERE active = 1 ORDER BY rowid ASC LIMIT ?').all(count) as { path: string }[]).map(row => row.path);
const listing = (world: ArrivalWorld, path: string, title: string) => noteLines(world, path).some(line => line.title === title);
const writeLines = (world: ArrivalWorld) => messages(world).map(entry => entry.message).filter(message => message.startsWith('GTD todo_changes stage=write'));

When('{string} is added to {string} in GTD', async function (this: ArrivalWorld, title: string, name: string) {
  await addInGtd(this, pathOf(this, name), title);
});
When('{string} is ticked in {string} in GTD', async function (this: ArrivalWorld, title: string, name: string) {
  await editInGtd(this, pathOf(this, name), title, { status: 'done' });
});
When('{string} is reworded as {string} in {string} in GTD', async function (this: ArrivalWorld, from: string, to: string, name: string) {
  await editInGtd(this, pathOf(this, name), from, { text: to });
});
When('{string} is deleted from {string} in GTD', async function (this: ArrivalWorld, title: string, name: string) {
  const path = pathOf(this, name);
  const { version, actions } = await read(this, path);
  const deleted = await this.installation!.tool('gtd_delete_action', { kind: kindOf(path), source: 'vault', id: path,
    line: actions.find(action => action.text === title)!.line, version });
  assert.equal(deleted.outcome, 'saved_in_gtd', JSON.stringify(deleted));
});
When('the owner will tick {string} in the note of {string} just after GTD\'s look checks it', function (this: ArrivalWorld, title: string, name: string) {
  const path = pathOf(this, name);
  let checked = false;
  // GTD's look checks the note's version; the tick lands before GTD reads the note to write it.
  this.onCall = call => {
    if (call.path !== path || call.method !== 'noteEvidence') return;
    if (!call.section) checked = true;
    else if (checked) {
      this.onCall = undefined;
      setNote(this, path, text => text.replace(`- [ ] ${title}\n`, `- [x] ${title}\n`));
    }
  };
});
When('the owner will write under another heading of the note for {string} while GTD writes it', function (this: ArrivalWorld, name: string) {
  const path = pathOf(this, name);
  this.onCall = call => {
    if (call.path !== path || call.method !== 'writeNoteSection') return;
    this.onCall = undefined;
    setNote(this, path, text => text.replace('## TODO\n', otherHeading + '## TODO\n'));
  };
});
When('{string} is added in GTD to the first {int} of the {int} notes the rotation comes to last',
  async function (this: ArrivalWorld, title: string, first: number, count: number) {
    this.group = comesLast(this, count);
    for (const path of this.group.slice(0, first)) await addInGtd(this, path, title);
  });
When('{string} is added in GTD to the other {int} of those notes', async function (this: ArrivalWorld, title: string, count: number) {
  for (const path of this.group!.slice(-count)) await addInGtd(this, path, title);
});
When('GTD has taken one rotation of looks, with {string} added in GTD to {int} other notes before each',
  async function (this: ArrivalWorld, title: string, count: number) {
    const last = lastChecked(this);
    const others = [...this.paths.values()].filter(path => path !== last && path.startsWith('Projects/'));
    this.perLook = [];
    for (let i = 0; i < rotation(this); i++) {
      for (let j = 0; j < count; j++) await addInGtd(this, others[(i * count + j) % others.length]!, `${title} ${i + 1}`);
      await look(this);
    }
  });
Given('the note for {string} has gone from the vault', function (this: ArrivalWorld, name: string) {
  assert.ok(this.installation!.notes.delete(pathOf(this, name)));
});
Given('the note for {string} is in a sync conflict', function (this: ArrivalWorld, name: string) {
  this.installation!.conflictedNotes.add(pathOf(this, name));
});
Given('Obsidian is not answering GTD', function (this: ArrivalWorld) { this.installation!.offline = true; });
When('Obsidian answers GTD again', function (this: ArrivalWorld) { this.installation!.offline = false; });

Then(/^the TODO section of "([^"]+)" lists (.+)$/, function (this: ArrivalWorld, name: string, expected: string) {
  assert.deepEqual(noteLines(this, pathOf(this, name)).map(line => line.title), titles(expected));
});
Then('the TODO section of {string} does not list {string}', function (this: ArrivalWorld, name: string, title: string) {
  assert.ok(!listing(this, pathOf(this, name), title));
});
Then('the TODO section of {string} shows {string} ticked', function (this: ArrivalWorld, name: string, title: string) {
  assert.equal(noteLines(this, pathOf(this, name)).find(line => line.title === title)?.mark, 'x');
});
Then('the note for {string} still has what the owner wrote under the other heading', function (this: ArrivalWorld, name: string) {
  assert.ok(this.installation!.notes.get(pathOf(this, name))!.includes(otherHeading + '## TODO\n'));
});
Then(/^GTD still holds (.+) for "([^"]+)", each the action it was$/, async function (this: ArrivalWorld, expected: string, name: string) {
  const path = pathOf(this, name), before = this.actionIds.get(path)!;
  const { actions } = await read(this, path);
  assert.deepEqual(actions.map(action => action.text), titles(expected));
  // The actions the rotation last read keep their identity; nothing was taken in again as a new action.
  for (const action of actions) if (before.has(action.text)) assert.equal(action.id, before.get(action.text), action.text);
});
Then('GTD logged that it wrote {int} note and {int} wait, with counts only', function (this: ArrivalWorld, notes: number, waiting: number) {
  assert.deepEqual(writeLines(this), [`GTD todo_changes stage=write outcome=written notes=${notes} waiting=${waiting}`]);
  this.loggedAt = writeLines(this).length;
  for (const message of messages(this).map(entry => entry.message))
    assert.ok(!/Errand|Garden|Home|Buy paint|Call Alex|Sand the boards|Projects\/|Areas\//.test(message), message);
});
Then('GTD logged nothing about writing at that look', function (this: ArrivalWorld) {
  assert.equal(writeLines(this).length, this.loggedAt);
});
Then('GTD logged that it wrote {int}, {int} and {int} notes, with {int}, {int} and {int} waiting',
  function (this: ArrivalWorld, a: number, b: number, c: number, x: number, y: number, z: number) {
    assert.deepEqual(writeLines(this), [[a, x], [b, y], [c, z]].map(([notes, waiting]) =>
      `GTD todo_changes stage=write outcome=written notes=${notes} waiting=${waiting}`));
  });
Then('{int} of the first {int} notes list {string}', function (this: ArrivalWorld, count: number, first: number, title: string) {
  assert.equal(this.group!.slice(0, first).filter(path => listing(this, path, title)).length, count);
});
Then('all of the first {int} notes and {int} of the other {int} list {string}',
  function (this: ArrivalWorld, first: number, count: number, other: number, title: string) {
    assert.ok(this.group!.slice(0, first).every(path => listing(this, path, title)));
    assert.equal(this.group!.slice(-other).filter(path => listing(this, path, title)).length, count);
  });
Then('all {int} notes list {string}', function (this: ArrivalWorld, count: number, title: string) {
  assert.equal(this.group!.length, count);
  assert.ok(this.group!.every(path => listing(this, path, title)));
});
Then('at that look GTD read {string}, then {string}, then the rotation\'s notes', function (this: ArrivalWorld, first: string, second: string) {
  const calls = this.perLook.at(-1)!;
  const order = [...new Set(calls.filter(call => call.method === 'noteEvidence' && call.section).map(call => call.path!))];
  const [a, b] = [pathOf(this, first), pathOf(this, second)];
  assert.ok(order.length > 2, JSON.stringify(order.length));
  assert.deepEqual(order.slice(0, 2), [a, b]);
});
Then('GTD did not check the note for {string} again', function (this: ArrivalWorld, name: string) {
  const path = pathOf(this, name);
  assert.deepEqual(this.perLook.flatMap(calls => calls.filter(call => call.path === path && call.method === 'noteEvidence')), []);
});
Then('the out-of-step view counts {int} change waiting to be written', async function (this: ArrivalWorld, count: number) {
  const view = await this.installation!.rpcCall('readInStep', {}) as { writing: { count: number } };
  assert.equal(view.writing.count, count);
});
Then('the out-of-step view counts nothing waiting to be written', async function (this: ArrivalWorld) {
  const view = await this.installation!.rpcCall('readInStep', {}) as { writing: { count: number } };
  assert.equal(view.writing.count, 0);
});
Given('Obsidian fails every write to the note for {string}', function (this: ArrivalWorld, name: string) {
  const path = pathOf(this, name);
  this.onCall = call => { if (call.path === path && ['writeNoteSection', 'replayLocalMutation'].includes(call.method)) throw new Error('Obsidian did not answer'); };
});
Given('Obsidian will fail the next write to the note for {string}', function (this: ArrivalWorld, name: string) {
  const path = pathOf(this, name);
  this.onCall = call => {
    if (call.path !== path || call.method !== 'writeNoteSection') return;
    this.onCall = undefined;
    throw new Error('Obsidian did not answer');
  };
});
When('{string} is added in GTD to {string} to {string}', async function (this: ArrivalWorld, title: string, from: string, to: string) {
  for (const name of range(from, to)) await addInGtd(this, pathOf(this, name), title);
});
Then('GTD tried to write the note for {string} at the first {int} of those {int} looks only',
  function (this: ArrivalWorld, name: string, tried: number, count: number) {
    const path = pathOf(this, name);
    assert.equal(this.perLook.length, count);
    assert.deepEqual(this.perLook.map(calls => calls.filter(call => call.path === path && ['writeNoteSection', 'replayLocalMutation'].includes(call.method)).length),
      this.perLook.map((_, i) => i < tried ? 1 : 0));
  });
Then('the TODO sections of {string} to {string} list {string}', function (this: ArrivalWorld, from: string, to: string, title: string) {
  for (const name of range(from, to)) assert.ok(listing(this, pathOf(this, name), title), name);
});

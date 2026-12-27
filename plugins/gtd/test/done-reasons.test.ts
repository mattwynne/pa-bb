// Why a Project is Done (Plan 077): each Done records when, which way (GTD's page, an agent's tool with its thread, or a
// note moved into the Done folder in Obsidian) and what it did to the linked threads, in the one operation that makes it
// Done; the Project's page and gtd_list_projects say so in the same words; and a Done from Obsidian is listed in the
// Obsidian tab for seven days with how to undo it. Run in the stand-in BB, with GTD's own clock.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { bbLimits } from '../adapters/time-limit.ts';
import { limitClock, source, ThreadHost, type Thread } from './doors.ts';
import { Installation } from '../features/support/installation.ts';

type Given = Omit<Thread, 'project'> & { linked?: boolean };
const start = Date.UTC(2026, 11, 11, 18);
const at = '11 December 2026 at 11:00 am', dragAt = '11 December 2026 at 11:01 am';
const reopenWords = 'Reopening the project leaves its threads archived; unarchive any you want back in BB.';

/** One Project, its note in Active, the given threads linked or not, and the ways to mark it Done and read it back. */
async function setup(t: TestContext, threads: Given[] = []) {
  const clock = { now: start };
  const host = new ThreadHost();
  const installation = new Installation({ sdk: host.sdk(), clock: () => clock.now,
    dependencies: { askActionThreadTitle: async () => { throw new Error('No model'); } } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  const id = installation.project('Projects/Active/Paint the fence.md', '## TODO\n\n');
  installation.folders.push('Projects/Active', 'Projects/Done', 'Projects/Someday');
  await installation.imported();
  const db = () => installation.host.bb.storage.database();
  for (const { linked, ...thread } of threads) {
    host.add({ ...thread, ...(linked && { project: { source, id } }) });
    if (linked) db().prepare('INSERT OR REPLACE INTO gtd_thread_links VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(thread.id, 'project', source, id, thread.id, thread.archived ? 1 : 0, clock.now, clock.now);
  }
  const look = async () => { for (let i = 0; i < 3; i++) await installation.host.harness.behavior.runSchedule('production-action-delivery'); };
  await look();
  const ways = {
    clock, host, installation, id, db, look,
    /** Mark as done on the Project's page: GTD's own app calls its RPC as a client. */
    page: (change: 'done' | 'reopen' = 'done') => installation.host.harness.behavior.callRpc('changeProject', { source, id, change: { kind: change } }),
    /** The agent's tool, called from thread 'operator'. */
    tool: (status: string, requestId?: string) => installation.tool('gtd_change_project', { source, id, status, requestId }),
    /** The note moved into the Done folder, and GTD's looks a minute apart. */
    async drag(to = 'Done') {
      const from = [...installation.notes.keys()].find(path => path.endsWith('/Paint the fence.md'))!;
      const text = installation.notes.get(from)!;
      installation.notes.delete(from);
      installation.notes.set(`Projects/${to}/Paint the fence.md`, text);
      await look();
      clock.now += 60_000;
      await look();
    },
    /** The Project as gtd_list_projects lists it: what the page reads. */
    listed: async () => ((await installation.tool('gtd_list_projects', { status: 'all' })) as { projects: { id: string; status: string; done?: any }[] })
      .projects.find(project => project.id === id)!,
    inStep: async () => installation.tool('gtd_read_in_step', {}) as Promise<{ attention: number; agree: boolean; dropped: unknown[];
      doneFromNotes: { id: string; name: string; at: number; words: string; href: string }[] }>,
    /** What the Done's journal entry holds about its threads. */
    recorded: () => (db().prepare(`SELECT route, thread_id, threads FROM gtd_project_journal WHERE project_id = ? AND command = 'done'
      ORDER BY sequence DESC LIMIT 1`).get(id) as { route: string | null; thread_id: string | null; threads: string | null }),
  };
  return ways;
}

test('he marks a Project Done with Mark as done: the page and gtd_list_projects say when, that it was done in GTD, and that its threads were archived', async t => {
  const w = await setup(t, [{ id: 'thr_one', linked: true }, { id: 'thr_two', status: 'active', linked: true }]);
  await w.page();
  const words = `Marked Done in GTD on ${at}. 2 linked threads were archived. ${reopenWords}`;
  assert.deepEqual((await w.listed()).done, { at: new Date(start).toISOString(), route: 'gtd',
    threads: { linked: 2, archived: 2, already: 0, leftOpen: 0 }, words });
  // Not a Done from Obsidian: not listed in the Obsidian tab.
  assert.deepEqual((await w.inStep()).doneFromNotes, []);
  // The record keeps the counts only.
  assert.deepEqual(JSON.parse(w.recorded().threads!), { linked: 2, archived: 2, already: 0, leftOpen: 0 });
});

test('an agent marks it Done from a linked thread: the words say an agent in a thread, the thread is given, and the thread it worked in was left open', async t => {
  const w = await setup(t, [{ id: 'operator', status: 'active', linked: true }, { id: 'thr_idle', linked: true }]);
  await w.tool('done');
  assert.deepEqual((await w.listed()).done, { at: new Date(start).toISOString(), route: 'agent', threadId: 'operator',
    threads: { linked: 2, archived: 1, already: 0, leftOpen: 1 },
    words: `Marked Done on ${at} by an agent in a thread. 1 linked thread was archived; 1 was left open so the agent could finish its turn. ${reopenWords}` });
  assert.deepEqual(w.recorded().route, 'agent');
});

test('he drags the note into the Done folder in Obsidian: the Project says so, and the Obsidian tab lists it for seven days with how to undo it', async t => {
  const w = await setup(t, [{ id: 'thr_one', status: 'active', linked: true }, { id: 'thr_two', linked: true }, { id: 'thr_three', linked: true }]);
  const before = await w.inStep();
  await w.drag();
  const listed = await w.listed();
  assert.equal(listed.status, 'done');
  assert.deepEqual(listed.done.words, `Marked Done on ${dragAt} because its note was moved into the Done folder in Obsidian. 3 linked threads were archived. ${reopenWords}`);
  const view = await w.inStep();
  assert.deepEqual(view.doneFromNotes.map(({ id, name, at, words }) => ({ id, name, at, words })), [{ id: w.id, name: 'Paint the fence', at: start + 60_000,
    words: '3 linked threads were archived. To undo, reopen the project in GTD, then unarchive its threads in BB; reopening leaves them archived.' }]);
  // Counted in the tab's number as the edits GTD replaced are, and, like them, no reason to say GTD and Obsidian disagree.
  assert.equal(view.attention, before.attention + 1);
  assert.equal(view.agree, before.agree);
  w.clock.now = start + 60_000 + 7 * 24 * 3600_000 - 1000;
  assert.equal((await w.inStep()).doneFromNotes.length, 1);
  w.clock.now = start + 60_000 + 7 * 24 * 3600_000;
  assert.deepEqual((await w.inStep()).doneFromNotes, []);
  // The Project still says why it is Done.
  assert.match((await w.listed()).done.words, /because its note was moved into the Done folder/);
});

test('a Done from Obsidian leaves the seven-day list when he reopens the Project; reopening leaves its threads archived', async t => {
  const w = await setup(t, [{ id: 'thr_one', linked: true }]);
  await w.drag();
  assert.equal((await w.inStep()).doneFromNotes.length, 1);
  await w.page('reopen');
  assert.deepEqual([(await w.inStep()).doneFromNotes, (await w.listed()).done, w.host.archived()], [[], undefined, ['thr_one']]);
});

test('a duplicate Project note restarts the wait before a move into Done can archive linked threads', async t => {
  const w = await setup(t, [{ id: 'thr_one', linked: true }]);
  const { notes } = w.installation;
  const active = 'Projects/Active/Paint the fence.md';
  const done = 'Projects/Done/Paint the fence.md';
  const note = notes.get(active)!;
  const state = async () => [(await w.listed()).status, w.host.archived()];

  notes.delete(active);
  notes.set(done, note);
  await w.look();
  assert.deepEqual(await state(), ['active', []], 'first look in Done');

  notes.set(active, note);
  w.clock.now = start + 60_000;
  await w.look();
  assert.deepEqual(await state(), ['active', []], 'duplicate at the second look');
  w.clock.now = start + 120_000;
  await w.look();
  assert.deepEqual(await state(), ['active', []], 'duplicate still present after another minute');

  notes.delete(active);
  await w.look();
  assert.deepEqual(await state(), ['active', []], 'first look after the duplicate disappeared');
  w.clock.now = start + 179_999;
  await w.look();
  assert.deepEqual(await state(), ['active', []], 'the new minute has not elapsed');
  w.clock.now = start + 180_000;
  await w.look();
  assert.deepEqual(await state(), ['done', ['thr_one']]);
  assert.equal((await w.listed()).done.route, 'note');
});

test('a Project with no linked threads', async t => {
  const w = await setup(t);
  await w.drag();
  assert.equal((await w.listed()).done.words, `Marked Done on ${dragAt} because its note was moved into the Done folder in Obsidian. It had no linked threads.`);
  assert.equal((await w.inStep()).doneFromNotes[0]!.words, 'It had no linked threads. To undo, reopen the project in GTD.');
});

test('some linked threads already archived: counted as BB showed them when Done read them, not by subtraction', async t => {
  const w = await setup(t, [{ id: 'thr_open', linked: true }, { id: 'thr_old', archived: true, linked: true }, { id: 'thr_older', archived: true, linked: true }]);
  await w.page();
  assert.deepEqual((await w.listed()).done.threads, { linked: 3, archived: 1, already: 2, leftOpen: 0 });
  assert.equal((await w.listed()).done.words, `Marked Done in GTD on ${at}. 1 linked thread was archived; 2 were already archived. ${reopenWords}`);
});

test('a linked child unarchived during Done and rearchived with its parent counts once', async t => {
  const w = await setup(t, [{ id: 'thr_parent', linked: true },
    { id: 'thr_child', parentThreadId: 'thr_parent', archived: true, linked: true }]);
  w.host.onList = page => {
    if (page.some(thread => thread.id === 'thr_child')) {
      w.host.onList = undefined;
      queueMicrotask(() => { w.host.threads.get('thr_child')!.archived = false; });
    }
    return page;
  };
  await w.page();
  assert.deepEqual((await w.listed()).done.threads, { linked: 2, archived: 2, already: 0, leftOpen: 0 });
});

test('every linked thread already archived, or gone from BB: no thread is counted that Done did not see', async t => {
  const w = await setup(t, [{ id: 'thr_old', archived: true, linked: true }, { id: 'thr_gone', linked: true }]);
  // Deleted in BB after GTD's last refresh of its record.
  w.host.threads.get('thr_gone')!.deleted = true;
  await w.page();
  const { done } = await w.listed();
  assert.deepEqual(done.threads, { linked: 2, archived: 0, already: 1, leftOpen: 0 });
  assert.equal(w.db().prepare('SELECT count(*) AS n FROM gtd_thread_links WHERE thread_id = ?').pluck().get('thr_gone'), 1);
  assert.equal(done.words, `Marked Done in GTD on ${at}. 1 linked thread was already archived.`);
});

test('the archive is unconfirmed: the words say GTD could not confirm', async t => {
  const w = await setup(t, [{ id: 'thr_one', linked: true }]);
  w.host.failArchive = true;
  await w.page();
  const { done } = await w.listed();
  assert.equal(done.threads, 'unconfirmed');
  assert.equal(done.words, `Marked Done in GTD on ${at}. GTD could not confirm that its linked threads were archived. ${reopenWords}`);
  assert.deepEqual(JSON.parse(w.recorded().threads!), { unconfirmed: true });
});

function stall(t: TestContext, host: ThreadHost, matches: (method: string, args: Record<string, unknown>) => boolean) {
  let reached!: () => void;
  const arrived = new Promise<void>(resolve => { reached = resolve; });
  const release = host.stall((method, args) => {
    if (!matches(method, args)) return false;
    reached();
    return true;
  });
  t.signal.addEventListener('abort', release, { once: true });
  return { arrived, release };
}

test('read while the archive is still running: the route alone, no thread sentence; then the outcome once it ends', { timeout: 10_000 }, async t => {
  const w = await setup(t, [{ id: 'thr_one', linked: true }]);
  const { arrived, release } = stall(t, w.host, method => method === 'threads.archive');
  const done = w.page();
  try {
    await arrived;
    const { done: during } = await w.listed();
    assert.deepEqual(during, { at: new Date(start).toISOString(), route: 'gtd', words: `Marked Done in GTD on ${at}.` });
  } finally { release(); }
  await done;
  assert.equal((await w.listed()).done.words, `Marked Done in GTD on ${at}. 1 linked thread was archived. ${reopenWords}`);
});

test('replaying Done after shutdown archives remaining threads without filling the original journal row', { timeout: 10_000 }, async t => {
  const w = await setup(t, [{ id: 'thr_one', linked: true }]);
  const requestId = '77777777-7777-4777-8777-777777777777';
  const readLimit = bbLimits.read;
  const limits = limitClock(t, [readLimit]);
  // Stop before BB receives the archive, so the replay still has a thread to archive.
  const { arrived, release } = stall(t, w.host, (method, args) => method === 'threads.list' && args.archived === false);
  const original = w.tool('done', requestId);
  const record = { route: 'agent', thread_id: 'operator', threads: null };
  try {
    await arrived;
    const stalledRead = limits.set().filter(ms => ms === readLimit).length - 1;
    assert.deepEqual(w.recorded(), record);

    const restarting = w.installation.restart();
    // Let the fake host load the replacement and enter the old installation's shutdown drain.
    await setImmediate();
    assert.ok(w.host.waiting.includes('threads.list'));
    limits.run(readLimit, stalledRead);
    await restarting;
    await w.installation.ready;
    assert.equal((await original).threadArchive, 'unconfirmed');
  } finally { release(); }
  assert.deepEqual(w.recorded(), record);
  assert.deepEqual(w.host.archived(), []);
  assert.deepEqual(w.host.archiveCalls, []);
  w.clock.now += 60_000;
  const replay = await w.tool('done', requestId) as { threadsArchived: number };
  assert.equal(replay.threadsArchived, 1);
  assert.deepEqual(w.host.archived(), ['thr_one']);
  assert.deepEqual(w.host.archiveCalls, ['thr_one']);
  assert.deepEqual(w.recorded(), record);
  assert.equal(w.db().prepare("SELECT count(*) FROM gtd_project_journal WHERE project_id = ? AND command = 'done'").pluck().get(w.id), 1);
  assert.equal((await w.listed()).done.words, `Marked Done on ${at} by an agent in a thread.`);
});

test('a reload between the Done and the read keeps the reason', async t => {
  const w = await setup(t, [{ id: 'thr_one', linked: true }]);
  await w.drag();
  const words = (await w.listed()).done.words;
  await w.installation.restart();
  await w.installation.ready;
  assert.equal((await w.listed()).done.words, words);
  assert.equal((await w.inStep()).doneFromNotes.length, 1);
});

test('a Project made Done before GTD recorded why shows no reason, and none is guessed', async t => {
  const w = await setup(t);
  await w.page();
  // As an earlier build wrote it: the Done in the journal, with no route.
  w.db().prepare(`UPDATE gtd_project_journal SET route = NULL, threads = NULL WHERE project_id = ?`).run(w.id);
  const listed = await w.listed();
  assert.deepEqual([listed.status, listed.done], ['done', undefined]);
  assert.deepEqual((await w.inStep()).doneFromNotes, []);
});

test('reopened and made Done again: the later Done\'s reason', async t => {
  const w = await setup(t, [{ id: 'thr_one', linked: true }]);
  await w.drag();
  await w.page('reopen');
  w.host.threads.get('thr_one')!.archived = false;
  w.clock.now += 3600_000;
  await w.tool('done');
  assert.equal((await w.listed()).done.words,
    `Marked Done on 11 December 2026 at 12:01 pm by an agent in a thread. 1 linked thread was archived. ${reopenWords}`);
  assert.deepEqual((await w.inStep()).doneFromNotes, []);
});

test('Archive linked threads on a Project already Done leaves the reason as it was', async t => {
  const w = await setup(t, [{ id: 'thr_one', linked: true }]);
  await w.drag();
  const words = (await w.listed()).done.words;
  w.host.add({ id: 'thr_later', project: { source, id: w.id } });
  w.db().prepare('INSERT INTO gtd_thread_links VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('thr_later', 'project', source, w.id, 'thr_later', 0, w.clock.now, w.clock.now);
  w.clock.now += 3600_000;
  await w.page();
  assert.deepEqual([(await w.listed()).done.words, w.host.archived()], [words, ['thr_later', 'thr_one']]);
});

test('another plugin\'s call marks the Project Done but GTD does not say how: no reason is shown', async t => {
  const w = await setup(t);
  await w.installation.rpcCall('changeProject', { source, id: w.id, change: { kind: 'done' } });
  const listed = await w.listed();
  assert.deepEqual([listed.status, listed.done, w.recorded().route], ['done', undefined, null]);
});

test('made Someday by an agent: the route is recorded, and nothing is shown', async t => {
  const w = await setup(t);
  await w.tool('someday');
  const row = w.db().prepare(`SELECT route, thread_id FROM gtd_project_journal WHERE project_id = ? AND command = 'someday'`).get(w.id);
  assert.deepEqual({ ...row as object }, { route: 'agent', thread_id: 'operator' });
  assert.equal((await w.listed()).done, undefined);
});

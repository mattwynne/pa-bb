// GTD's calls to BB itself when BB does not answer: listing, reading, starting, stopping and archiving threads, and
// reading and writing a thread's plugin metadata (Plan 074). The stand-in BB holds a call until the test releases it; a
// call BB passes its signal to ends when that signal does, as BB 0.50.1 does for all but archive, spawn and stop. Each
// limit is run out by the test's clock: no real seconds pass.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { doors, limitClock, source, ThreadHost, type Doors } from './doors.ts';
import { Installation } from '../features/support/installation.ts';

const read = 15_000, archive = 20_000, start = 30_000, helper = 5_000;
const line = (operation: string) => `warn GTD time_limit service=bb operation=${operation}`;
const partial = { state: 'partial', message: 'Project marked Done in GTD. Check its linked threads before archiving again.', movedToDone: true };
const notStarted = 'Thread creation was not confirmed. Inspect threads before another attempt; do not retry automatically.';

/** Whether a call has answered within a few turns of the event loop and a short real wait. */
const answered = async (call: Promise<unknown>, ms = 30) =>
  Promise.race([call.then(() => true, () => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))]);
/** Waits, turn by turn, until a call reaches the stand-in BB. */
async function reaches(host: ThreadHost, method: string) {
  for (let i = 0; i < 2000 && !host.waiting.includes(method); i++) await new Promise(resolve => i < 200 ? setImmediate(resolve) : setTimeout(resolve, 1));
  assert.ok(host.waiting.includes(method), `${method} reached BB`);
}
/** Waits until a new call of this method reaches the stand-in BB, after the first `from` calls it has had. */
async function arrives(host: ThreadHost, method: string, from: number) {
  const arrived = () => host.every.slice(from).some(call => call.startsWith(`${method} `));
  for (let i = 0; i < 2000 && !arrived(); i++) await new Promise(resolve => i < 200 ? setImmediate(resolve) : setTimeout(resolve, 1));
  assert.ok(arrived(), `${method} reached BB again`);
}
const turns = async (n = 50) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)); };
/** GTD's limits, and the minute's own 45 seconds, run out by the test. */
function clocks(t: TestContext) {
  const minutes: AbortController[] = [], requests: AbortController[] = [];
  const limits = limitClock(t, [read, archive, start, helper]);
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const stack = new Error().stack ?? '';
    const own = ms === 45_000 && stack.includes('schedule.ts') ? minutes : ms === 30_000 && stack.includes('action-project-name.ts') && !stack.includes('withinLimit') ? requests : undefined;
    if (!own) return timeout.call(AbortSignal, ms);
    const controller = new AbortController();
    own.push(controller);
    return controller.signal;
  });
  return {
    /** The limit of the latest call made with this figure runs out. */
    run: (ms: number) => limits.run(ms, limits.set().filter(figure => figure === ms).length - 1),
    set: limits.set,
    endMinute: () => minutes.at(-1)!.abort(new DOMException('The operation timed out.', 'TimeoutError')),
    /** The naming request's own 30 seconds, which start before the start's own limit, run out. */
    endRequest: () => requests.at(-1)!.abort(new DOMException('The operation timed out.', 'TimeoutError')),
    minutes: () => minutes.filter(minute => minute.signal.aborted).length,
  };
}
const pass = (d: Doors) => d.installation.host.harness.behavior.runSchedule('production-action-delivery');
const status = async (d: Doors) => (await d.installation.cli('catalog', 'status')) as Record<string, any>;
const job = async (d: Doors, name: string) => (await status(d)).checks.jobs.find((row: { job: string }) => row.job === name);
const warnings = (d: Doors) => d.logs().filter(entry => entry.startsWith('warn'));
const links = (d: Doors, threadId: string) => d.recorded(threadId).map(({ kind, id, archived }: any) => ({ kind, id, archived }));
const emit = (d: Doors, name: 'thread.created', thread: Parameters<ThreadHost['dto']>[0]) =>
  d.installation.host.harness.behavior.emitThreadEvent(name, { thread: { ...d.threads.dto(thread), deletedAt: null, originKind: null } } as never);
/** Unhandled rejections while a test runs. */
function rejections(t: TestContext) {
  const seen: unknown[] = [];
  const listener = (reason: unknown) => { seen.push(reason); };
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  return seen;
}

async function linked(t: TestContext, options: Parameters<typeof doors>[1] = {}) {
  let fence = '', home = '';
  const d = await doors(i => {
    i.notes.set('Areas/Home.md', '## TODO\n\n');
    fence = i.project('Projects/Paint the fence.md', '## TODO\n\n- [ ] Buy paint\n', { area: 'Areas/Home.md' });
  }, { dependencies: { askActionThreadTitle: async () => '"Buy paint"' }, ...options });
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_quotes', title: 'Quotes', project: { source, id: fence } }, { id: 'thr_paint', title: 'Paint', project: { source, id: fence } });
  await d.importLinks();
  home = (await d.tool('gtd_list_areas', {})).areas[0].id;
  d.logs();
  return { d, fence: { source, id: fence }, home: { source, id: home } };
}

test('BB does not answer the thread list in the minute\'s work: one line at 15 seconds, the refresh ends for this minute without waiting for the 45, the next minute recovers, and three silent minutes show it overdue', async t => {
  let now = Date.UTC(2026, 11, 11, 18);
  const { d } = await linked(t, { clock: () => now });
  const clock = clocks(t);
  const release = d.threads.stall('threads.list');
  t.after(release);
  for (let minute = 0; minute < 4; minute++) {
    now += 60_000;
    const running = pass(d);
    await reaches(d.threads, 'threads.list');
    clock.run(read);
    await running;
    assert.deepEqual(warnings(d), [line('threads.list')]);
    assert.equal((await job(d, 'thread_links')).result, 'failed');
  }
  // The minute's own 45 seconds never ran out.
  assert.equal(clock.minutes(), 0);
  assert.equal((await job(d, 'thread_links')).overdue, true);
  release();
  now += 60_000;
  await pass(d);
  assert.deepEqual(warnings(d), []);
  assert.deepEqual([(await job(d, 'thread_links')).result, (await job(d, 'thread_links')).overdue], ['complete', false]);
});

test('the minute\'s check of a thread BB no longer lists, at its limit, ends the refresh: the thread is neither forgotten nor kept as checked, nothing more is asked, and the copies BB did answer are kept', async t => {
  const { d, fence } = await linked(t);
  const clock = clocks(t);
  d.threads.add({ id: 'thr_three', title: 'Three', project: fence });
  await d.importLinks();
  d.threads.threads.get('thr_three')!.title = 'Three again';
  const checked = () => d.installation.host.bb.storage.database()
    .prepare("SELECT refreshed_at FROM gtd_thread_links WHERE thread_id IN ('thr_quotes', 'thr_paint') ORDER BY thread_id").all();
  const before = checked();
  d.threads.threads.get('thr_quotes')!.deleted = true;
  d.threads.threads.get('thr_paint')!.deleted = true;
  const release = d.threads.stall('threads.get');
  t.after(release);
  d.threads.every = [];
  const running = pass(d);
  await reaches(d.threads, 'threads.get');
  clock.run(read);
  await running;
  assert.deepEqual(warnings(d), [line('threads.get')]);
  assert.equal((await job(d, 'thread_links')).result, 'failed');
  // One check made; the other thread is not asked about; both links are kept.
  assert.equal(d.threads.every.filter(call => call.startsWith('threads.get ')).length, 1);
  assert.equal(links(d, 'thr_quotes').length + links(d, 'thr_paint').length, 2);
  assert.deepEqual(checked(), before);
  assert.equal((d.recorded('thr_three')[0] as { title: string }).title, 'Three again');
  release();
  await pass(d);
  assert.deepEqual([links(d, 'thr_quotes'), links(d, 'thr_paint')], [[], []]);
});

test('the minute\'s lookup of a start whose answer was lost, at its limit, ends the refresh and finds it the next minute', async t => {
  const { d, fence } = await linked(t);
  const clock = clocks(t);
  d.threads.loseReply = true;
  const requestId = randomUUID();
  assert.deepEqual(await d.rpc('newThread', { ...fence, requestId }), { thrown: notStarted });
  d.threads.loseReply = false;
  const started = [...d.threads.threads.values()].at(-1)!;
  d.logs();
  const release = d.threads.stall((method, args) => method === 'threads.list' && args.originPluginId === 'gtd');
  t.after(release);
  const running = pass(d);
  await reaches(d.threads, 'threads.list');
  clock.run(read);
  await running;
  assert.deepEqual(warnings(d), [line('threads.list')]);
  assert.deepEqual(links(d, started.id), []);
  release();
  await pass(d);
  assert.deepEqual(links(d, started.id), [{ kind: 'project', id: fence.id, archived: 0 }]);
  assert.deepEqual(await d.rpc('newThread', { ...fence, requestId }), { threadId: started.id });
});

test('he marks a Project Done on the page while BB does not answer the archive: told within 20 seconds the threads may still be open, the Project is Done, GTD can stop for a reload, nothing more is asked, and the next minute records what BB did', async t => {
  const { d, fence } = await linked(t);
  const clock = clocks(t);
  const release = d.threads.stall('threads.archive');
  d.threads.every = [];
  const done = d.rpc('changeProject', { ...fence, change: { kind: 'done' } });
  await reaches(d.threads, 'threads.archive');
  clock.run(archive);
  assert.deepEqual(await done, partial);
  assert.deepEqual(warnings(d), [line('threads.archive'), 'warn GTD project_done thread_archive_unconfirmed']);
  assert.equal((await d.tool('gtd_list_projects', { status: 'done' })).projects[0].id, fence.id);
  // One archive asked, and nothing after it: not the second thread, not a confirming read.
  assert.deepEqual(d.threads.every.map(call => call.split(' ')[0]), ['threads.list', 'threads.list', 'threads.archive']);
  // GTD stops for a reload while BB still has the archive.
  await d.installation.restart();
  await d.installation.ready;
  // BB archives it late; the next minute's refresh records it, and Done again asks only for the thread left.
  release();
  await turns();
  assert.deepEqual(d.threads.archived(), ['thr_paint']);
  await pass(d);
  assert.deepEqual([links(d, 'thr_paint')[0].archived, links(d, 'thr_quotes')[0].archived], [1, 0]);
  d.threads.archiveCalls = [];
  assert.equal((await d.rpc('changeProject', { ...fence, change: { kind: 'done' } })).state, 'done');
  assert.deepEqual(d.threads.archiveCalls, ['thr_quotes']);
});

test('Done\'s reads at their limits answer the same: the threads by ID, the open threads an agent\'s Done reads, and the read that confirms an archive', async t => {
  const { d, fence } = await linked(t);
  const clock = clocks(t);
  const cases: [string, (method: string, args: Record<string, unknown>) => boolean, () => Promise<any>, unknown][] = [
    ['threads.list', method => method === 'threads.list', () => d.rpc('changeProject', { ...fence, change: { kind: 'done' } }), partial],
    ['threads.list', (method, args) => method === 'threads.list' && args.archived === false && !args.threadIds,
      () => d.tool('gtd_change_project', { ...fence, status: 'done' }), 'unconfirmed'],
    ['threads.get', method => method === 'threads.get', () => d.rpc('changeProject', { ...fence, change: { kind: 'done' } }), partial],
  ];
  for (const [operation, when, call, answer] of cases) {
    await d.rpc('changeProject', { ...fence, change: { kind: 'reopen' } });
    for (const thread of d.threads.threads.values()) thread.archived = false;
    // An archive that BB has already done answers no thread, so GTD reads the thread to confirm it.
    d.threads.beforeArchive = operation === 'threads.get' ? async () => { for (const t of d.threads.threads.values()) t.archived = true; } : undefined;
    d.logs();
    const release = d.threads.stall(when);
    const done = call();
    await reaches(d.threads, operation);
    clock.run(read);
    const result = await done;
    assert.deepEqual(typeof answer === 'string' ? result.threadArchive : result, answer, operation);
    assert.deepEqual(warnings(d), [line(operation), 'warn GTD project_done thread_archive_unconfirmed']);
    release();
  }
});

test('an agent marks a Project Done while BB does not answer the archive: told within 20 seconds it is unconfirmed, and at once if the agent gives up first, when GTD stops waiting too', async t => {
  const { d, fence } = await linked(t);
  const clock = clocks(t);
  const release = d.threads.stall('threads.archive');
  t.after(release);
  const done = d.tool('gtd_change_project', { ...fence, status: 'done' });
  await reaches(d.threads, 'threads.archive');
  clock.run(archive);
  const answer = await done;
  assert.deepEqual([answer.state, answer.project.status, answer.threadArchive], ['applied', 'done', 'unconfirmed']);
  assert.deepEqual(warnings(d), [line('threads.archive'), 'warn GTD project_done thread_archive_unconfirmed']);
  // The agent gives up: GTD stops waiting at once, with no time-limit line.
  const controller = new AbortController();
  const from = d.threads.every.length;
  const again = d.tool('gtd_change_project', { ...fence, status: 'done' }, 'thr_caller', controller.signal);
  await arrives(d.threads, 'threads.archive', from);
  controller.abort();
  assert.equal(await answered(again), true);
  assert.deepEqual(warnings(d), ['warn GTD project_done thread_archive_unconfirmed']);
  // GTD stops waiting too: nothing holds its stop for a reload, though BB still has the archive and its limit has not run out.
  assert.equal(await answered(d.installation.restart(), 200), true);
});

test('an agent marks a Project Done while a linked thread is mid-turn and BB does not answer its archive: unconfirmed within 20 seconds, nothing more asked', async t => {
  const { d, fence } = await linked(t);
  const clock = clocks(t);
  // Since Plan 077 a thread mid-turn is archived like any other, so its archive is the one BB holds.
  d.threads.threads.get('thr_paint')!.status = 'active';
  d.threads.threads.get('thr_quotes')!.status = 'active';
  const release = d.threads.stall('threads.archive');
  t.after(release);
  d.threads.every = [];
  const done = d.tool('gtd_change_project', { ...fence, status: 'done' });
  await reaches(d.threads, 'threads.archive');
  clock.run(archive);
  const answer = await done;
  assert.deepEqual([answer.state, answer.project.status, answer.threadArchive], ['applied', 'done', 'unconfirmed']);
  assert.deepEqual(warnings(d), [line('threads.archive'), 'warn GTD project_done thread_archive_unconfirmed']);
  // One archive asked, and nothing after it.
  assert.deepEqual(d.threads.every.filter(call => call.startsWith('threads.archive')).length, 1);
  assert.ok(d.threads.every.at(-1)!.startsWith('threads.archive'), JSON.stringify(d.threads.every));
});

/** A Project note in Active, with one linked thread and any others given, and a minute's look that the test runs. */
async function dragged(t: TestContext, others: { id: string; status?: 'active' }[] = []) {
  let now = Date.UTC(2026, 11, 11, 18);
  const host = new ThreadHost();
  const installation = new Installation({ sdk: host.sdk(), clock: () => now,
    dependencies: { askActionThreadTitle: async () => { throw new Error('No model'); } } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  const id = installation.project('Projects/Active/Paint the fence.md', '## TODO\n\n');
  installation.folders.push('Projects/Active', 'Projects/Done');
  await installation.imported();
  for (const thread of [{ id: 'thr_quotes' }, ...others]) {
    host.add({ ...thread, title: 'Quotes', project: { source, id } });
    installation.host.bb.storage.database().prepare('INSERT OR REPLACE INTO gtd_thread_links VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(thread.id, 'project', source, id, 'Quotes', 0, now, now);
  }
  const minute = () => installation.host.harness.behavior.runSchedule('production-action-delivery');
  const look = async () => { for (let i = 0; i < 3; i++) await minute(); };
  await look();
  const text = installation.notes.get('Projects/Active/Paint the fence.md')!;
  installation.notes.delete('Projects/Active/Paint the fence.md');
  installation.notes.set('Projects/Done/Paint the fence.md', text);
  await look();
  now += 60_000;
  const logged = installation.host.harness.inspection.logEntries.length;
  const lines = () => installation.host.harness.inspection.logEntries.slice(logged).map(entry => `${entry.level} ${entry.message}`)
    .filter(entry => entry.startsWith('warn') || entry.includes('threads_archived'));
  const status = async () => ((await installation.tool('gtd_list_projects', { status: 'all' })) as any).projects[0].status;
  const recorded = () => installation.host.bb.storage.database().prepare('SELECT archived FROM gtd_thread_links WHERE thread_id = ?').get('thr_quotes');
  return { host, minute, lines, status, recorded };
}

for (const ending of ['its own 20 seconds', 'the minute\'s 45 seconds'] as const) test(`he drags a Project note into Done while BB does not answer the archive, which ends at ${ending}: the minute's work goes on, the Project is Done, and the next minute records what BB did`, async t => {
  const { host, minute, lines, status, recorded } = await dragged(t);
  const clock = clocks(t);
  const release = host.stall('threads.archive');
  const running = minute();
  await reaches(host, 'threads.archive');
  if (ending === 'its own 20 seconds') clock.run(archive); else clock.endMinute();
  await running;
  assert.equal(await status(), 'done');
  assert.deepEqual(lines(), [...(ending === 'its own 20 seconds' ? [line('threads.archive')] : []),
    'warn GTD project_done thread_archive_unconfirmed', 'info GTD note_fields stage=projection outcome=threads_archived unconfirmed=1']);
  release();
  await turns();
  await minute();
  assert.deepEqual(recorded(), { archived: 1 });
});

test('he drags a Project note with one thread still working and one idle into Done while BB does not answer the archive: GTD asks BB to archive the working thread, as the Done button does, stops at its 20 seconds and asks nothing more, and the Project is Done', async t => {
  // The working thread comes first in GTD's record, so it is the first the Done button's archive reaches.
  const { host, minute, lines, status } = await dragged(t, [{ id: 'thr_a_working', status: 'active' }]);
  const clock = clocks(t);
  const release = host.stall('threads.archive');
  const running = minute();
  await reaches(host, 'threads.archive');
  clock.run(archive);
  await running;
  assert.equal(await status(), 'done');
  // The one archive asked, as it reached BB.
  assert.deepEqual(host.every.filter(call => call.startsWith('threads.archive ')), ['threads.archive {"threadId":"thr_a_working"}']);
  assert.deepEqual(lines(), [line('threads.archive'), 'warn GTD project_done thread_archive_unconfirmed',
    'info GTD note_fields stage=projection outcome=threads_archived unconfirmed=1']);
  release();
  await turns();
});

test('he starts a thread from a Project while BB does not answer: told within 30 seconds it may not have started, nothing is linked, GTD can stop for a reload, and a late start is linked once BB announces it and answered to the same request', async t => {
  const { d, fence } = await linked(t);
  const clock = clocks(t);
  const release = d.threads.stall('threads.spawn');
  const requestId = randomUUID();
  const page = d.rpc('newThread', { ...fence, requestId });
  await reaches(d.threads, 'threads.spawn');
  clock.run(start);
  assert.deepEqual(await page, { thrown: notStarted });
  assert.deepEqual(warnings(d), [line('threads.spawn'), 'warn GTD thread_create unconfirmed']);
  assert.equal(d.threads.spawned.length, 0);
  await d.installation.restart();
  await d.installation.ready;
  release();
  await turns();
  const late = [...d.threads.threads.values()].at(-1)!;
  await emit(d, 'thread.created', late);
  await turns();
  assert.deepEqual(links(d, late.id), [{ kind: 'project', id: fence.id, archived: 0 }]);
  assert.deepEqual(await d.rpc('newThread', { ...fence, requestId }), { threadId: late.id });
  assert.equal(d.threads.spawned.length, 1);
});

test('each door that starts a thread answers within its limits while BB does not answer the personal project or the start', async t => {
  const { d, fence, home } = await linked(t);
  const clock = clocks(t);
  const { version } = await d.rpc('readNoteActions', { kind: 'project', ...fence });
  const toolWords = 'Thread creation was not confirmed. Inspect threads before another attempt; do not retry automatically or use a new requestId to bypass uncertainty.';
  const doors: [string, () => Promise<any>, unknown][] = [
    ['newThread', () => d.rpc('newThread', { ...fence, requestId: randomUUID() }), { thrown: notStarted }],
    ['newAreaThread', () => d.rpc('newAreaThread', { ...home, requestId: randomUUID() }), { thrown: notStarted }],
    ['startAreaRelationshipReview', () => d.rpc('startAreaRelationshipReview', { ...home, requestId: randomUUID() }), { thrown: notStarted }],
    ['startActionThread', () => d.rpc('startActionThread', { kind: 'project', ...fence, requestId: randomUUID(), line: 1, version }), { thrown: notStarted }],
    ['gtd_create_project_thread', () => d.tool('gtd_create_project_thread', { ...fence, requestId: randomUUID() }), { isError: true, answer: toolWords }],
    ['gtd_create_area_thread', () => d.tool('gtd_create_area_thread', { ...home, requestId: randomUUID() }), { isError: true, answer: toolWords }],
    ['gtd_start_area_relationship_review', () => d.tool('gtd_start_area_relationship_review', { ...home, requestId: randomUUID() }),
      { isError: true, answer: 'Area relationship review start was not confirmed. Inspect threads before attempting recovery with the same request ID.' }],
    ['gtd_start_action_thread', () => d.tool('gtd_start_action_thread', { kind: 'project', ...fence, requestId: randomUUID(), line: 1, version }),
      { isError: true, answer: 'Action workflow did not complete. Check the current state before retrying.' }],
  ];
  for (const [name, call, answer] of doors) {
    // The personal project read: nothing is claimed, so the next start is not blocked.
    const release = d.threads.stall('projects.list');
    const result = call();
    await reaches(d.threads, 'projects.list');
    clock.run(read);
    assert.deepEqual(await result, answer, name);
    assert.deepEqual(warnings(d), [line('projects.list'), 'warn GTD thread_create unconfirmed'], name);
    release();
    await turns();
  }
  assert.equal(d.threads.spawned.length, 0);
});

test('a start BB refuses after its limit settles its request as one BB refuses at once: in both, a later start for the Project waits for the first to be reconciled', async t => {
  const { d, fence, home } = await linked(t);
  const clock = clocks(t);
  const requests = () => d.installation.host.bb.storage.database().prepare('SELECT reference, thread_id FROM thread_requests ORDER BY requested_at').all();
  // At once.
  d.threads.failSpawn = true;
  assert.deepEqual(await d.rpc('newThread', { ...fence, requestId: randomUUID() }), { thrown: notStarted });
  assert.deepEqual(await d.rpc('newThread', { ...fence, requestId: randomUUID() }), { thrown: notStarted });
  // After its limit.
  d.threads.failSpawn = false;
  const release = d.threads.stall('threads.spawn');
  const late = d.rpc('newAreaThread', { ...home, requestId: randomUUID() });
  await reaches(d.threads, 'threads.spawn');
  clock.run(start);
  assert.deepEqual(await late, { thrown: notStarted });
  d.threads.failSpawn = true;
  release();
  await turns();
  d.threads.failSpawn = false;
  assert.deepEqual(await d.rpc('newAreaThread', { ...home, requestId: randomUUID() }), { thrown: notStarted });
  assert.deepEqual(requests().map((row: any) => row.thread_id), [null, null]);
  assert.equal(d.threads.spawned.length, 0);
});

test('he links a thread while BB does not answer: at the thread read nothing is linked; at the copy the link stands, its copy is counted, and the next change to that thread does not wait', async t => {
  const { d, fence } = await linked(t);
  const clock = clocks(t);
  d.threads.add({ id: 'thr_new', title: 'New' });
  let release = d.threads.stall('threads.list');
  const page = d.rpc('associate', { threadId: 'thr_new', project: fence });
  await reaches(d.threads, 'threads.list');
  clock.run(read);
  assert.deepEqual(await page, { thrown: 'Association was not confirmed. Refresh the thread before another change. Its coding environment was not moved.' });
  assert.deepEqual(warnings(d), [line('threads.list'), 'warn GTD association unconfirmed']);
  assert.deepEqual(links(d, 'thr_new'), []);
  release();
  release = d.threads.stall('threads.updatePluginMetadata');
  const tool = d.tool('gtd_link_thread', { threadId: 'thr_new', project: fence });
  await reaches(d.threads, 'threads.updatePluginMetadata');
  clock.run(read);
  assert.deepEqual(await tool, { threadId: 'thr_new', project: fence, threadLink: '@thread:thr_new' });
  assert.deepEqual(warnings(d), [line('threads.updatePluginMetadata'), 'warn GTD thread_link_copy unconfirmed']);
  assert.deepEqual(links(d, 'thr_new'), [{ kind: 'project', id: fence.id, archived: 0 }]);
  assert.equal((await status(d)).threadLinks.copyFailures, 1);
  release();
});

test('a late link copy that lands after a later one leaves the thread counted, and a found start does not take BB\'s copy back for a thread whose copy is in doubt', async t => {
  const { d, fence, home } = await linked(t);
  const clock = clocks(t);
  d.threads.add({ id: 'thr_new', title: 'New' });
  const release = d.threads.stall('threads.updatePluginMetadata');
  const first = d.rpc('associate', { threadId: 'thr_new', project: fence });
  await reaches(d.threads, 'threads.updatePluginMetadata');
  clock.run(read);
  assert.equal(await first, null);
  // A later change to the same thread sends its own copy, which lands first; then the first lands.
  const held = d.threads.waiting.length;
  d.threads.stall(() => false);
  assert.equal(await d.rpc('associate', { threadId: 'thr_new', project: null }), null);
  assert.equal(held, 1);
  release();
  await turns();
  assert.deepEqual(d.threads.threads.get('thr_new')!.project, fence);
  // GTD's record is the later change, and the thread stays counted, so an import keeps GTD's record.
  assert.deepEqual(links(d, 'thr_new'), []);
  assert.equal((await status(d)).threadLinks.copyFailures, 1);
  // A start whose answer was lost, unlinked through GTD while BB's copy is in doubt: the lookup does not take the link back.
  d.threads.loseReply = true;
  await d.rpc('newThread', { ...fence, requestId: randomUUID() });
  d.threads.loseReply = false;
  const started = [...d.threads.threads.values()].at(-1)!;
  const stalled = d.threads.stall('threads.updatePluginMetadata');
  const unlink = d.rpc('associate', { threadId: started.id, project: null });
  await reaches(d.threads, 'threads.updatePluginMetadata');
  clock.run(read);
  assert.equal(await unlink, null);
  await pass(d);
  assert.deepEqual(links(d, started.id), []);
  stalled();
});

test('a found start does not take back a link he removed, when the copy of the link landed after the copy of its removal', async t => {
  const { d, fence } = await linked(t);
  const clock = clocks(t);
  d.threads.loseReply = true;
  await d.rpc('newThread', { ...fence, requestId: randomUUID() });
  d.threads.loseReply = false;
  const started = [...d.threads.threads.values()].at(-1)!;
  delete started.project;
  // He links it; the copy reaches its limit.
  const release = d.threads.stall('threads.updatePluginMetadata');
  const link = d.rpc('associate', { threadId: started.id, project: fence });
  await reaches(d.threads, 'threads.updatePluginMetadata');
  clock.run(read);
  assert.equal(await link, null);
  // He removes it; that copy lands at once. Then the first lands: BB holds the link again.
  d.threads.stall(() => false);
  assert.equal(await d.rpc('associate', { threadId: started.id, project: null }), null);
  release();
  await turns();
  assert.deepEqual(d.threads.threads.get(started.id)!.project, fence);
  // The minute's lookup finds the start, and GTD keeps what he did.
  await pass(d);
  assert.deepEqual(links(d, started.id), []);
  assert.equal((await status(d)).threadLinks.copyFailures, 1);
});

test('a found start takes BB\'s copy, as before, when BB refused the copy of a later change at once', async t => {
  const { d, fence } = await linked(t);
  d.threads.loseReply = true;
  await d.rpc('newThread', { ...fence, requestId: randomUUID() });
  d.threads.loseReply = false;
  const started = [...d.threads.threads.values()].at(-1)!;
  d.threads.failLink = true;
  assert.equal(await d.rpc('associate', { threadId: started.id, project: null }), null);
  d.threads.failLink = false;
  await pass(d);
  assert.deepEqual(links(d, started.id), [{ kind: 'project', id: fence.id, archived: 0 }]);
});

test('the suggestion read and decision answer at their limits', async t => {
  const { d, fence } = await linked(t);
  const clock = clocks(t);
  d.threads.add({ id: 'thr_new', title: 'New' });
  d.suggest('thr_new', { kind: 'project', ...fence });
  const release = d.threads.stall('threads.get');
  t.after(release);
  const calls: [() => Promise<any>, unknown][] = [
    [() => d.tool('gtd_read_thread_suggestion', { threadId: 'thr_new' }), { isError: true, answer: 'Could not check the GTD suggestion. Refresh the thread and try again.' }],
    [() => d.tool('gtd_decide_thread_suggestion', { threadId: 'thr_new', target: { kind: 'project', ...fence }, decision: 'accept' }),
      { isError: true, answer: 'Could not confirm the GTD suggestion decision. Refresh the thread before trying again.' }],
    [() => d.rpc('readThreadSuggestion', { threadId: 'thr_new' }), { thrown: '' }],
  ];
  for (const [call, answer] of calls) {
    const result = call();
    await reaches(d.threads, 'threads.get');
    clock.run(read);
    assert.deepEqual(await result, answer);
    assert.deepEqual(warnings(d), [line('threads.get')]);
  }
  assert.deepEqual(links(d, 'thr_new'), []);
});

test('the Project name for an Action answers at each limit, and a naming helper BB starts after its limit is archived and stopped once, with one line', async t => {
  const { d, fence } = await linked(t);
  const clock = clocks(t);
  const { version } = await d.rpc('readNoteActions', { kind: 'project', ...fence });
  const name = () => d.rpc('suggestActionProjectName', { kind: 'project', ...fence, line: 1, version });
  d.threads.helperOutput = '{"name":"Fence painting"}';
  // The start: unavailable; the late thread is tidied when it arrives.
  let release = d.threads.stall('threads.spawn');
  let result = name();
  await reaches(d.threads, 'threads.spawn');
  clock.run(start);
  assert.deepEqual(await result, { state: 'name_unavailable' });
  assert.deepEqual(warnings(d), [line('threads.spawn'), 'warn GTD action_project_name unavailable']);
  d.threads.every = [];
  release();
  await turns();
  const late = [...d.threads.threads.values()].at(-1)!;
  assert.equal(late.archived, true);
  assert.deepEqual(d.threads.every.map(call => call.split(' ')[0]), ['threads.archive', 'threads.stop']);
  assert.deepEqual(d.logs(), ['info GTD helper_late_start helper=action_project_name thread_id=unknown archive=done stop=done']);
  // The request's own 30 seconds run out before the start's limit: answered at once, and the late thread is still tidied.
  release = d.threads.stall('threads.spawn');
  result = name();
  await reaches(d.threads, 'threads.spawn');
  clock.endRequest();
  assert.deepEqual(await result, { state: 'name_unavailable' });
  assert.deepEqual(warnings(d), ['warn GTD action_project_name cancelled']);
  release();
  await turns();
  assert.equal([...d.threads.threads.values()].at(-1)!.archived, true);
  assert.deepEqual(d.logs(), ['info GTD helper_late_start helper=action_project_name thread_id=unknown archive=done stop=done']);
  // A late start that fails is quiet.
  release = d.threads.stall('threads.spawn');
  result = name();
  await reaches(d.threads, 'threads.spawn');
  clock.run(start);
  await result;
  d.logs();
  d.threads.failSpawn = true;
  release();
  await turns();
  d.threads.failSpawn = false;
  assert.deepEqual(d.logs(), []);
  // The personal project and the output read: unavailable. The helper's archive and stop: the name still answers.
  for (const method of ['projects.list', 'threads.output', 'threads.archive', 'threads.stop']) {
    release = d.threads.stall(method);
    result = name();
    await reaches(d.threads, method);
    clock.run(method === 'threads.archive' || method === 'threads.stop' ? helper : read);
    const ending = ['threads.archive', 'threads.stop'].includes(method);
    assert.deepEqual(await result, ending ? { state: 'suggested', name: 'Fence painting' } : { state: 'name_unavailable' }, method);
    assert.deepEqual(warnings(d), [line(method), ...(ending ? [] : ['warn GTD action_project_name unavailable'])], method);
    release();
    await turns();
  }
});

test('the bio research answers unavailable at its start\'s limit, and a research helper BB starts late is tidied; after GTD stops, a late start is left alone', async t => {
  const d = await doors(i => {
    i.folders.push('People');
    i.notes.set('People/Avery Example.md', '---\norganisation: Example Guild\n---\n\n## Bio\n\n');
  }, { dependencies: { publicRead: async () => null } });
  t.after(() => d.dispose());
  const clock = clocks(t);
  const personId = (await d.rpc('listPeople', {})).people[0].id;
  d.threads.helperOutput = JSON.stringify({ outcome: 'insufficient_evidence' });
  let release = d.threads.stall('threads.spawn');
  let draft = d.rpc('draftPersonBio', { source, id: personId });
  await reaches(d.threads, 'threads.spawn');
  clock.run(start);
  assert.equal((await draft).outcome, 'unavailable');
  d.logs();
  release();
  await turns();
  assert.equal([...d.threads.threads.values()].at(-1)!.archived, true);
  assert.deepEqual(d.logs(), ['info GTD helper_late_start helper=person_bio_research thread_id=unknown archive=done stop=done']);
  // He leaves the page while BB has the start: GTD stops waiting at once, and the late thread is still tidied.
  release = d.threads.stall('threads.spawn');
  const leaving = new AbortController();
  draft = d.rpc('draftPersonBio', { source, id: personId }, leaving.signal);
  await reaches(d.threads, 'threads.spawn');
  leaving.abort();
  assert.equal(await answered(draft), true);
  d.logs();
  release();
  await turns();
  assert.equal([...d.threads.threads.values()].at(-1)!.archived, true);
  assert.deepEqual(d.logs(), ['info GTD helper_late_start helper=person_bio_research thread_id=unknown archive=done stop=done']);
  // GTD stops before the late start arrives: nothing is asked of BB, and nothing is written.
  release = d.threads.stall('threads.spawn');
  draft = d.rpc('draftPersonBio', { source, id: personId });
  await reaches(d.threads, 'threads.spawn');
  clock.run(start);
  await draft;
  await d.installation.restart();
  d.threads.every = [];
  release();
  await turns();
  assert.deepEqual(d.threads.every, []);
  assert.equal([...d.threads.threads.values()].at(-1)!.archived, undefined);
});

test('BB\'s announcement of a new thread, and the import\'s walk, at their limits', async t => {
  const { d, fence } = await linked(t);
  const clock = clocks(t);
  d.threads.loseReply = true;
  await d.rpc('newThread', { ...fence, requestId: randomUUID() });
  d.threads.loseReply = false;
  const started = [...d.threads.threads.values()].at(-1)!;
  d.logs();
  let release = d.threads.stall('threads.getPluginMetadata');
  const announced = emit(d, 'thread.created', started);
  await reaches(d.threads, 'threads.getPluginMetadata');
  clock.run(read);
  await announced;
  await turns();
  assert.deepEqual(warnings(d), [line('threads.getPluginMetadata'), 'warn GTD thread_links event=created outcome=failed']);
  assert.deepEqual(links(d, started.id), []);
  release();
  release = d.threads.stall('threads.list');
  const importing = d.importLinks();
  await reaches(d.threads, 'threads.list');
  clock.run(read);
  await importing;
  release();
  assert.equal((await status(d)).threadLinkImport.reason, 'unavailable');
});

for (const ending of ['succeeds', 'fails', 'never answers'] as const) test(`GTD stops for a reload while BB holds a call it stopped waiting for, which then ${ending}: no admission held, no rejection unhandled, nothing done twice`, async t => {
  const unhandled = rejections(t);
  const { d, fence } = await linked(t);
  const clock = clocks(t);
  d.threads.add({ id: 'thr_new', title: 'New' });
  const calls: [string, number, () => Promise<unknown>][] = [
    ['threads.archive', archive, () => d.rpc('changeProject', { ...fence, change: { kind: 'done' } })],
    ['threads.spawn', start, () => d.rpc('newThread', { ...fence, requestId: randomUUID() })],
    ['threads.updatePluginMetadata', read, () => d.rpc('associate', { threadId: 'thr_new', project: fence })],
  ];
  const releases = [];
  for (const [method, ms, call] of calls) {
    const release = d.threads.stall(method);
    releases.push(release);
    const answer = call();
    await reaches(d.threads, method);
    clock.run(ms);
    await answer;
  }
  // Every write admission is free: GTD stops at once.
  const restarting = d.installation.restart();
  assert.equal(await answered(restarting, 200), true);
  await restarting;
  d.threads.every = [];
  if (ending === 'fails') Object.assign(d.threads, { failArchive: true, failSpawn: true, failLink: true });
  if (ending !== 'never answers') for (const release of releases) release();
  await turns();
  Object.assign(d.threads, { failArchive: false, failSpawn: false, failLink: false });
  assert.deepEqual(unhandled, []);
  // Each held call goes on once at most; GTD asks nothing more of BB.
  assert.deepEqual(d.threads.every, []);
  assert.equal(d.threads.spawned.length, ending === 'succeeds' ? 1 : 0);
  if (ending === 'never answers') for (const release of releases) release();
});

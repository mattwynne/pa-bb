// GTD's calls to BB itself when BB does not answer: listing, reading, starting, stopping and archiving threads, and
// reading and writing a thread's plugin metadata (Plan 074). The stand-in BB holds a call until the test releases it; a
// call BB passes its signal to ends when that signal does, as BB 0.50.1 does for all but archive, spawn and stop.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { doors, source, type Doors } from './doors.ts';
import { Installation } from '../features/support/installation.ts';
import { ThreadHost } from './doors.ts';

/** Whether a call has answered within a few turns of the event loop and a short real wait. */
const answered = async (call: Promise<unknown>, ms = 30) =>
  Promise.race([call.then(() => true, () => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))]);
/** Waits, turn by turn, until a call reaches the stand-in BB. */
async function reaches(host: ThreadHost, method: string) {
  for (let i = 0; i < 2000 && !host.waiting.includes(method); i++) await new Promise(resolve => setImmediate(resolve));
  assert.ok(host.waiting.includes(method), `${method} reached BB`);
}
/** The minute's own 45 seconds, run out by the test: no real seconds pass. */
function minuteClock(t: TestContext) {
  const minutes: AbortController[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    if (ms !== 45_000 || !new Error().stack?.includes('schedule.ts')) return timeout(ms);
    const minute = new AbortController();
    minutes.push(minute);
    return minute.signal;
  });
  return { end: () => minutes.at(-1)!.abort(new DOMException('The operation timed out.', 'TimeoutError')) };
}
const pass = (d: Doors) => d.installation.host.harness.behavior.runSchedule('production-action-delivery');
const job = async (d: Doors, name: string) => ((await d.installation.cli('catalog', 'status')) as { checks: { jobs: { job: string; result: string }[] } })
  .checks.jobs.find(row => row.job === name)!;

async function linked(t: TestContext) {
  let fence = '';
  const d = await doors(i => {
    i.notes.set('Areas/Home.md', '## TODO\n\n');
    fence = i.project('Projects/Paint the fence.md');
  });
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_quotes', title: 'Quotes', project: { source, id: fence } });
  await d.importLinks();
  return { d, fence: { source, id: fence } };
}

test('today: BB does not answer the thread list in the minute\'s work; the thread refresh waits for the minute\'s own 45 seconds, writes no line, and the next minute recovers', async t => {
  const { d } = await linked(t);
  const minute = minuteClock(t);
  const release = d.threads.stall('threads.list');
  const running = pass(d);
  await reaches(d.threads, 'threads.list');
  assert.equal(await answered(running), false);
  minute.end();
  await running;
  assert.deepEqual(d.logs().filter(line => line.startsWith('warn')), []);
  assert.equal((await job(d, 'thread_links')).result, 'failed');
  release();
  await pass(d);
  assert.equal((await job(d, 'thread_links')).result, 'complete');
});

test('today: he marks a Project Done on the page while BB does not answer the archive; the Project is Done, the page has no answer, and GTD cannot stop for a reload until BB answers', async t => {
  const { d, fence } = await linked(t);
  const release = d.threads.stall('threads.archive');
  const done = d.rpc('changeProject', { ...fence, change: { kind: 'done' } });
  await reaches(d.threads, 'threads.archive');
  assert.equal((await d.tool('gtd_list_projects', { status: 'done' })).projects[0].id, fence.id);
  assert.equal(await answered(done), false);
  // The caller giving up does not end it: BB is sent the archive without a signal.
  const restarting = d.installation.restart();
  assert.equal(await answered(restarting, 100), false);
  // BB answers late, after GTD began to stop: the thread is archived, and the page is told to check, as the last read is cut.
  release();
  assert.deepEqual(await done, { state: 'partial', movedToDone: true, message: 'Project marked Done in GTD. Check its linked threads before archiving again.' });
  await restarting;
  assert.deepEqual(d.threads.archived(), ['thr_quotes']);
});

test('today: an agent marks a Project Done while BB does not answer the archive; the agent has no answer', async t => {
  const { d, fence } = await linked(t);
  const release = d.threads.stall('threads.archive');
  const controller = new AbortController();
  const done = d.tool('gtd_change_project', { ...fence, status: 'done' }, 'thr_caller', controller.signal);
  await reaches(d.threads, 'threads.archive');
  assert.equal(await answered(done), false);
  controller.abort();
  assert.equal(await answered(done), false);
  // BB answers late, after the agent gave up: the thread is archived and the agent, had it waited, is told it is unconfirmed.
  release();
  assert.equal((await done).threadArchive, 'unconfirmed');
  assert.deepEqual(d.threads.archived(), ['thr_quotes']);
});

test('today: he drags a Project note into Done while BB does not answer the archive; the minute\'s work does not finish until BB answers', async t => {
  let now = Date.UTC(2026, 11, 11, 18);
  const host = new ThreadHost();
  const installation = new Installation({ sdk: host.sdk(), clock: () => now,
    dependencies: { askActionThreadTitle: async () => { throw new Error('No model'); } } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  const id = installation.project('Projects/Active/Paint the fence.md', '## TODO\n\n');
  installation.folders.push('Projects/Active', 'Projects/Done');
  await installation.imported();
  host.add({ id: 'thr_quotes', title: 'Quotes', project: { source, id } });
  installation.host.bb.storage.database().prepare('INSERT OR REPLACE INTO gtd_thread_links VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('thr_quotes', 'project', source, id, 'Quotes', 0, now, now);
  const look = async () => { for (let i = 0; i < 3; i++) await installation.host.harness.behavior.runSchedule('production-action-delivery'); };
  await look();
  const text = installation.notes.get('Projects/Active/Paint the fence.md')!;
  installation.notes.delete('Projects/Active/Paint the fence.md');
  installation.notes.set('Projects/Done/Paint the fence.md', text);
  await look();
  now += 60_000;
  const release = host.stall('threads.archive');
  const minute = installation.host.harness.behavior.runSchedule('production-action-delivery');
  await reaches(host, 'threads.archive');
  assert.equal(await answered(minute, 100), false);
  release();
  await minute;
  assert.deepEqual(host.archived(), ['thr_quotes']);
});

test('today: he starts a thread from a Project while BB does not answer; the page and the agent have no answer, GTD cannot stop for a reload, and a late start is linked when BB announces it', async t => {
  const { d, fence } = await linked(t);
  const release = d.threads.stall('threads.spawn');
  const page = d.rpc('newThread', { ...fence, requestId: randomUUID() });
  await reaches(d.threads, 'threads.spawn');
  assert.equal(await answered(page), false);
  const restarting = d.installation.restart();
  assert.equal(await answered(restarting, 100), false);
  release();
  const { threadId } = await page;
  await restarting;
  assert.deepEqual(d.recorded(threadId).map(({ kind, id }: any) => ({ kind, id })), [{ kind: 'project', id: fence.id }]);
  // The agent's tool waits the same way.
  const again = d.threads.stall('threads.spawn');
  const tool = d.tool('gtd_create_project_thread', { ...fence, requestId: randomUUID() });
  await reaches(d.threads, 'threads.spawn');
  assert.equal(await answered(tool), false);
  again();
  assert.match((await tool).threadId, /^thread-/);
});

test('today: he links a thread while BB does not answer the metadata copy; the link is in GTD, the page has no answer, and the next change to that thread waits', async t => {
  const { d, fence } = await linked(t);
  d.threads.add({ id: 'thr_new', title: 'New' });
  const release = d.threads.stall('threads.updatePluginMetadata');
  const link = d.rpc('associate', { threadId: 'thr_new', project: fence });
  await reaches(d.threads, 'threads.updatePluginMetadata');
  assert.deepEqual(d.recorded('thr_new').map(({ kind, id }: any) => ({ kind, id })), [{ kind: 'project', id: fence.id }]);
  assert.equal(await answered(link), false);
  const unlink = d.tool('gtd_link_thread', { threadId: 'thr_new', project: null });
  assert.equal(await answered(unlink), false);
  release();
  assert.equal(await link, null);
  assert.deepEqual(await unlink, { threadId: 'thr_new', project: null, threadLink: '@thread:thr_new' });
});

test('today: a Project name for an Action while BB does not answer the naming helper\'s start, or its archive; the page has no answer', async t => {
  const d = await doors(i => { i.project('Projects/Fence.md', '## TODO\n\n- [ ] Paint the fence\n'); },
    { dependencies: { askActionThreadTitle: async () => '"Paint the fence"' } });
  t.after(() => d.dispose());
  const fence = (await d.tool('gtd_list_projects', { status: 'all' })).projects[0].id as string;
  const { version } = await d.rpc('readNoteActions', { kind: 'project', source, id: fence });
  const input = { kind: 'project', source, id: fence, line: 1, version };
  d.threads.helperOutput = '{"name":"Fence painting"}';
  for (const method of ['threads.spawn', 'threads.archive', 'threads.stop']) {
    const release = d.threads.stall(method);
    const suggest = d.rpc('suggestActionProjectName', input);
    await reaches(d.threads, method);
    assert.equal(await answered(suggest), false, method);
    release();
    assert.deepEqual(await suggest, { state: 'suggested', name: 'Fence painting' });
  }
});

test('today: a bio draft while BB does not answer the research helper\'s start; the page has no answer', async t => {
  const d = await doors(i => {
    i.folders.push('People');
    i.notes.set('People/Avery Example.md', '---\norganisation: Example Guild\n---\n\n## Bio\n\n');
  }, { dependencies: { publicRead: async () => null } });
  t.after(() => d.dispose());
  const personId = (await d.rpc('listPeople', {})).people[0].id;
  d.threads.helperOutput = JSON.stringify({ outcome: 'insufficient_evidence' });
  const release = d.threads.stall('threads.spawn');
  const draft = d.rpc('draftPersonBio', { source, id: personId });
  await reaches(d.threads, 'threads.spawn');
  assert.equal(await answered(draft), false);
  release();
  assert.equal((await draft).outcome, 'insufficient_evidence');
});

test('today: reading a thread\'s suggestion while BB does not answer waits until the caller gives up', async t => {
  const { d, fence } = await linked(t);
  d.threads.add({ id: 'thr_new', title: 'New' });
  d.suggest('thr_new', { kind: 'project', ...fence });
  const release = d.threads.stall('threads.get');
  t.after(release);
  const controller = new AbortController();
  const read = d.rpc('readThreadSuggestion', { threadId: 'thr_new' }, controller.signal);
  await reaches(d.threads, 'threads.get');
  assert.equal(await answered(read), false);
  controller.abort();
  // BB's own abort words reach the page.
  assert.deepEqual(await read, { thrown: 'The operation was aborted' });
});

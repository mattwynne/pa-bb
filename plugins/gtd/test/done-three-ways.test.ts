// Done pressed on the Project's page, Done through gtd_change_project, and Done by a note dragged into the Done folder in
// Obsidian, each run over the same linked threads in the stand-in BB: which threads each lists, archives and leaves open,
// every call it makes to BB, what it answers and what it logs.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { source, ThreadHost, type Thread } from './doors.ts';
import { Installation } from '../features/support/installation.ts';

type Way = 'page' | 'tool' | 'drag';
/** A thread as the case gives it: `linked` threads are linked to the Project in GTD's record. */
type Given = Omit<Thread, 'project'> & { linked?: boolean };

/** One Project, its note in Active, the given threads, and Done the given way. */
async function done(t: TestContext, way: Way, threads: Given[], options: { during?: (host: ThreadHost) => void; already?: boolean } = {}) {
  let now = Date.UTC(2026, 11, 11, 18);
  const host = new ThreadHost();
  const installation = new Installation({ sdk: host.sdk(), clock: () => now,
    dependencies: { askActionThreadTitle: async () => { throw new Error('No model'); } } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  const id = installation.project('Projects/Active/Paint the fence.md', '## TODO\n\n');
  installation.folders.push('Projects/Active', 'Projects/Done');
  await installation.imported();
  const db = installation.host.bb.storage.database();
  for (const { linked, ...thread } of threads) {
    host.add({ ...thread, ...(linked && { project: { source, id } }) });
    if (linked) db.prepare('INSERT OR REPLACE INTO gtd_thread_links VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(thread.id, 'project', source, id, thread.id, thread.archived ? 1 : 0, now, now);
  }
  const look = async () => { for (let i = 0; i < 3; i++) await installation.host.harness.behavior.runSchedule('production-action-delivery'); };
  await look();
  if (options.already) {
    // Marked Done in GTD before, with its note not yet moved and its threads then still open.
    installation.refuseMoves = true;
    const archived = new Set(host.archived());
    await installation.rpcCall('changeProject', { source, id, change: { kind: 'done' } });
    for (const thread of host.threads.values()) thread.archived = archived.has(thread.id);
    db.prepare('UPDATE gtd_thread_links SET archived = 0').run();
    await look();
    installation.refuseMoves = false;
  }
  const entries = installation.host.harness.inspection.logEntries as { level: string; message: string }[];
  let answer: unknown, logged = 0;
  if (way === 'drag') {
    const text = installation.notes.get('Projects/Active/Paint the fence.md')!;
    installation.notes.delete('Projects/Active/Paint the fence.md');
    installation.notes.set('Projects/Done/Paint the fence.md', text);
    await look();
    now += 60_000;
    logged = entries.length;
    host.calls = [];
    options.during?.(host);
    await look();
  } else {
    logged = entries.length;
    host.calls = [];
    options.during?.(host);
    answer = way === 'page' ? await installation.rpcCall('changeProject', { source, id, change: { kind: 'done' } })
      : await installation.tool('gtd_change_project', { source, id, status: 'done' });
  }
  const status = ((await installation.tool('gtd_list_projects', { status: 'all' })) as { projects: { status: string }[] }).projects[0]!.status;
  return { status, answer: answer && JSON.parse(JSON.stringify(answer, (key, value) => key === 'project' ? undefined : value)),
    archived: host.archived(), calls: host.calls,
    logs: entries.slice(logged).map(entry => `${entry.level} ${entry.message}`).filter(line => line.startsWith('warn') || /threads_archived|field=status/.test(line)) };
}
/** One read of threads by ID, as GTD makes it. */
const byId = (...ids: string[]) => `list threadIds=${ids.join(',')} archived=undefined offset=0 includeHidden=true limit=${ids.length}`;
/** The open threads an agent's Done reads, page by page, then by ID to know none left while it listed. */
const openListing = (...ids: string[]) => [`list archived=false offset=0 includeHidden=true limit=100`,
  ...(ids.length ? [`list archived=false offset=${ids.length} includeHidden=true limit=100`, byId(...ids)] : [])];
const page = { state: 'done', message: 'Project marked Done in GTD and its linked threads were archived.', movedToDone: true };
const tool = (threadsArchived: number, threadsLeftRunning: number, state = 'applied') => ({ state, threadsArchived, threadsLeftRunning, callerThreadLeftOpen: false });
const taken = 'info GTD note_fields stage=projection outcome=taken_in field=status to=done';
const dragLine = (archived: number, leftRunning: number) => `info GTD note_fields stage=projection outcome=threads_archived archived=${archived} left_running=${leftRunning}`;
/** The minute's own reads after the drag's Done: GTD's record of each linked thread, by ID, once on each of the look's three passes. */
const minuteReads = (ids: string[], passes: number) => Array.from({ length: passes }, () => byId(...ids));

test('a linked thread mid-turn and an idle one: the page archives both, the tool and the drag leave the running one open', async t => {
  const threads: Given[] = [{ id: 'thr_running', status: 'active', linked: true }, { id: 'thr_idle', linked: true }];
  const ids = ['thr_idle', 'thr_running'];
  assert.deepEqual(await done(t, 'page', threads), { status: 'done', answer: page, archived: ids, logs: [],
    calls: [byId(...ids), byId('thr_idle'), 'archive thr_idle', byId('thr_running'), 'archive thr_running', byId(...ids)] });
  assert.deepEqual(await done(t, 'tool', threads), { status: 'done', answer: tool(1, 1), archived: ['thr_idle'], logs: [],
    calls: [byId(...ids), ...openListing('thr_running', 'thr_idle'), byId('thr_idle'), 'archive thr_idle', byId('thr_idle')] });
  assert.deepEqual(await done(t, 'drag', threads), { status: 'done', answer: undefined, archived: ['thr_idle'], logs: [dragLine(1, 1), taken],
    calls: [byId(...ids), ...openListing('thr_running', 'thr_idle'), byId('thr_idle'), 'archive thr_idle', byId('thr_idle'),
      ...minuteReads(['thr_idle', 'thr_running'], 3)] });
});

test('only running threads: the page archives them all, the tool and the drag none', async t => {
  const threads: Given[] = [{ id: 'thr_one', status: 'active', linked: true }, { id: 'thr_two', status: 'active', linked: true }];
  assert.deepEqual((await done(t, 'page', threads)).archived, ['thr_one', 'thr_two']);
  assert.deepEqual(await done(t, 'tool', threads).then(r => [r.answer, r.archived]), [tool(0, 2), []]);
  assert.deepEqual(await done(t, 'drag', threads).then(r => [r.status, r.archived, r.logs]), ['done', [], [dragLine(0, 2), taken]]);
});

test('a thread queued, starting or stopping a turn: the page archives each, the tool and the drag leave each open', async t => {
  const threads: Given[] = [{ id: 'thr_pending', status: 'pending', linked: true }, { id: 'thr_starting', status: 'starting', linked: true },
    { id: 'thr_stopping', status: 'stopping', linked: true }, { id: 'thr_error', status: 'error', linked: true }];
  assert.deepEqual((await done(t, 'page', threads)).archived, ['thr_error', 'thr_pending', 'thr_starting', 'thr_stopping']);
  assert.deepEqual(await done(t, 'tool', threads).then(r => [r.answer, r.archived]), [tool(1, 3), ['thr_error']]);
  assert.deepEqual(await done(t, 'drag', threads).then(r => [r.archived, r.logs]), [['thr_error'], [dragLine(1, 3), taken]]);
});

test('an idle linked thread with a child mid-turn: the page archives both, the tool and the drag leave both open', async t => {
  const threads: Given[] = [{ id: 'thr_parent', linked: true }, { id: 'thr_child', status: 'active', parentThreadId: 'thr_parent' }];
  assert.deepEqual((await done(t, 'page', threads)).archived, ['thr_child', 'thr_parent']);
  assert.deepEqual(await done(t, 'tool', threads).then(r => [r.answer, r.archived]), [tool(0, 1), []]);
  const drag = await done(t, 'drag', threads);
  assert.deepEqual([drag.archived, drag.logs], [[], [dragLine(0, 1), taken]]);
  // What an archive would reach is read again, by ID, before each archive: here none is made.
  assert.deepEqual(drag.calls.slice(0, 5), [byId('thr_parent'), ...openListing('thr_parent', 'thr_child'), byId('thr_parent')]);
});

test('a turn that starts after Done first read the thread: the page archives it, the tool and the drag read it again and leave it open', async t => {
  const threads: Given[] = [{ id: 'thr_one', linked: true }];
  // The turn starts as Done reads the thread alone, just before its archive.
  const during = (host: ThreadHost) => {
    host.onList = page => {
      if (host.calls.at(-1) === byId('thr_one') && host.calls.filter(call => call === byId('thr_one')).length === 2) host.threads.get('thr_one')!.status = 'active';
      return page;
    };
  };
  assert.deepEqual((await done(t, 'page', threads, { during: host => {
    host.onList = page => { if (host.calls.length === 2) host.threads.get('thr_one')!.status = 'active'; return page; };
  } })).archived, ['thr_one']);
  assert.deepEqual(await done(t, 'tool', threads, { during }).then(r => [r.answer, r.archived]), [tool(0, 1), []]);
  assert.deepEqual(await done(t, 'drag', threads, { during }).then(r => [r.archived, r.logs]), [[], [dragLine(0, 1), taken]]);
});

test('a linked thread archived elsewhere while Done runs: none archives it, and only the tool and the drag list BB\'s open threads to find it gone', async t => {
  const threads: Given[] = [{ id: 'thr_gone', linked: true }];
  // Archived in BB just after Done first read it.
  const during = (host: ThreadHost) => {
    host.onList = page => { if (host.calls.length === 1) queueMicrotask(() => { host.threads.get('thr_gone')!.archived = true; }); return page; };
  };
  const pageDone = await done(t, 'page', threads, { during });
  assert.deepEqual([pageDone.answer, pageDone.calls], [page, [byId('thr_gone'), byId('thr_gone'), byId('thr_gone')]]);
  const toolDone = await done(t, 'tool', threads, { during });
  assert.deepEqual([toolDone.answer, toolDone.calls], [tool(0, 0), [byId('thr_gone'), ...openListing()]]);
  const drag = await done(t, 'drag', threads, { during });
  assert.deepEqual([drag.status, drag.logs, drag.calls.slice(0, 2)], ['done', [dragLine(0, 0), taken], [byId('thr_gone'), ...openListing()]]);
});

test('a Project already Done: the page and the tool archive a linked thread still open, a note dragged into Done does nothing', async t => {
  const threads: Given[] = [{ id: 'thr_open', linked: true }];
  assert.deepEqual(await done(t, 'page', threads, { already: true }).then(r => [r.answer, r.archived]), [page, ['thr_open']]);
  assert.deepEqual(await done(t, 'tool', threads, { already: true }).then(r => [r.answer, r.archived]), [tool(1, 0, 'unchanged'), ['thr_open']]);
  assert.deepEqual(await done(t, 'drag', threads, { already: true }).then(r => [r.status, r.archived, r.logs]), ['done', [], []]);
});

// What Done and the thread-creation retry do with a Project's linked threads in each state BB can hold them, and every BB
// thread call they make, in order. Pinned on the code before slice 17 moved their reads into one operation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { doors, source, type Thread } from './doors.ts';

const done = { state: 'done', message: 'Project marked Done in GTD and its linked threads were archived.', movedToDone: true };
const partial = { state: 'partial', message: 'Project marked Done in GTD. Check its linked threads before archiving again.', movedToDone: true };
const unconfirmed = 'warn GTD project_done thread_archive_unconfirmed';
const agentDone = (id: string, threads: object) => ({ state: 'applied',
  project: { id, title: 'Paint the fence', status: 'done', areaIds: [], deferUntil: null }, ...threads });

async function linked() {
  let fence = '', gate = '', home = '';
  const d = await doors(i => {
    i.notes.set('Areas/Home.md', '## TODO\n\n');
    fence = i.project('Projects/Paint the fence.md');
    gate = i.project('Projects/Fix the gate.md');
  });
  home = (await d.tool('gtd_list_areas', {})).areas[0].id;
  d.logs();
  return { d, fence: { source, id: fence }, gate: { source, id: gate }, home: { source, id: home } };
}
type Linked = Awaited<ReturnType<typeof linked>>;
/** The answer, the log lines, the threads archived so far, and every BB thread call made. */
const effects = async (d: Linked['d'], call: Promise<any>) => {
  d.threads.calls.length = 0;
  const answer = await call;
  return { answer, logs: d.logs(), archived: d.threads.archived(), calls: d.threads.calls.splice(0) };
};
const panelDone = (d: Linked['d'], fence: Linked['fence']) => effects(d, d.rpc('changeProject', { ...fence, change: { kind: 'done' } }));
const agentDoneCall = (d: Linked['d'], fence: Linked['fence']) => effects(d, d.tool('gtd_change_project', { ...fence, status: 'done' }, 'thr_caller'));
/** One full scan as GTD makes it: open threads then archived, 100 at a time, each page's metadata after it, until a page is empty. */
const scan = (open: string[][], archived: string[][]) => ([[false, open], [true, archived]] as const).flatMap(([flag, pages]) => {
  const full = pages.filter(ids => ids.length);
  return [...full.flatMap((ids, page) => [`list archived=${flag} offset=${page * 100} includeHidden=true limit=100`, `listPluginMetadata ${ids.join(',')}`]),
    `list archived=${flag} offset=${full.flat().length} includeHidden=true limit=100`];
});

test('Done archives an open linked thread, skips an archived one, and leaves Area-linked and other-Project threads alone', async t => {
  const { d, fence, gate, home } = await linked();
  t.after(() => d.dispose());
  d.threads.add(
    { id: 'thr_open', project: fence },
    { id: 'thr_archived', project: fence, archived: true },
    { id: 'thr_area', area: home },
    { id: 'thr_area_by_path', area: { source, id: 'Areas/Home.md' } },
    { id: 'thr_gate', project: gate },
  );
  const open = ['thr_open', 'thr_area', 'thr_area_by_path', 'thr_gate'];
  assert.deepEqual(await panelDone(d, fence), { answer: done, logs: [], archived: ['thr_archived', 'thr_open'],
    calls: [...scan([open], [['thr_archived']]), 'getPluginMetadata thr_open', 'archive thr_open', ...scan([open.slice(1)], [['thr_open', 'thr_archived']])] });
  await d.rpc('changeProject', { ...fence, change: { kind: 'reopen' } });
  d.threads.threads.get('thr_open')!.archived = false;
  assert.deepEqual(await agentDoneCall(d, fence), { answer: agentDone(fence.id, { threadsArchived: 1, threadsLeftRunning: 0, callerThreadLeftOpen: false }),
    logs: [], archived: ['thr_archived', 'thr_open'],
    calls: [...scan([open], [['thr_archived']]), 'getPluginMetadata thr_open', 'archive thr_open', ...scan([open.slice(1)], [['thr_open', 'thr_archived']])] });
});

test('Done leaves the caller\'s own thread and a thread mid-turn open, and reads nothing more for them', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_caller', status: 'active', project: fence }, { id: 'thr_running', status: 'active', project: fence }, { id: 'thr_idle', project: fence });
  const open = ['thr_caller', 'thr_running', 'thr_idle'];
  assert.deepEqual(await agentDoneCall(d, fence), { answer: agentDone(fence.id, { threadsArchived: 1, threadsLeftRunning: 1, callerThreadLeftOpen: true }),
    logs: [], archived: ['thr_idle'],
    calls: [...scan([open], [[]]), 'getPluginMetadata thr_idle', 'archive thr_idle',
      ...scan([open.slice(0, 2)], [['thr_idle']])] });
  // The panel's Done keeps nothing open.
  d.threads.threads.get('thr_idle')!.archived = false;
  await d.rpc('changeProject', { ...fence, change: { kind: 'reopen' } });
  assert.deepEqual((await panelDone(d, fence)).archived, ['thr_caller', 'thr_idle', 'thr_running']);
});

test('a thread whose link changed to another Project after the listing is not archived, and Done still succeeds', async t => {
  const { d, fence, gate } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_moved', project: fence }, { id: 'thr_stays', project: fence });
  d.threads.onMetadataRead = id => { if (id === 'thr_moved') d.threads.threads.get(id)!.project = gate; };
  assert.deepEqual(await panelDone(d, fence), { answer: done, logs: [], archived: ['thr_stays'],
    calls: [...scan([['thr_moved', 'thr_stays']], [[]]), 'getPluginMetadata thr_moved',
      'getPluginMetadata thr_stays', 'archive thr_stays', ...scan([['thr_moved']], [['thr_stays']])] });
  // Moved to an Area, or unlinked: the same.
  await d.rpc('changeProject', { ...fence, change: { kind: 'reopen' } });
  d.threads.add({ id: 'thr_unlinked', project: fence });
  d.threads.onMetadataRead = id => { if (id === 'thr_unlinked') delete d.threads.threads.get(id)!.project; };
  const second = await panelDone(d, fence);
  assert.deepEqual([second.answer, second.archived], [done, ['thr_stays']]);
});

test('a thread BB no longer has is not listed and not archived; one deleted after the listing leaves Done partial', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_deleted', project: fence, deleted: true }, { id: 'thr_open', project: fence });
  assert.deepEqual(await panelDone(d, fence), { answer: done, logs: [], archived: ['thr_open'],
    calls: [...scan([['thr_open']], [[]]), 'getPluginMetadata thr_open', 'archive thr_open', ...scan([], [['thr_open']])] });
  await d.rpc('changeProject', { ...fence, change: { kind: 'reopen' } });
  d.threads.add({ id: 'thr_going', project: fence });
  d.threads.onMetadataRead = id => { if (id === 'thr_going') d.threads.threads.get(id)!.deleted = true; };
  assert.deepEqual(await panelDone(d, fence), { answer: partial, logs: [unconfirmed], archived: ['thr_open'],
    calls: [...scan([['thr_going']], [['thr_open']]), 'getPluginMetadata thr_going', 'archive thr_going'] });
  assert.doesNotMatch(JSON.stringify(d.installation.host.harness.inspection.logEntries), /PRIVATE/);
});

test('a thread archived elsewhere after the listing is answered as archived', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_elsewhere', project: fence });
  d.threads.onMetadataRead = id => { d.threads.threads.get(id)!.archived = true; };
  assert.deepEqual(await agentDoneCall(d, fence), { answer: agentDone(fence.id, { threadsArchived: 0, threadsLeftRunning: 0, callerThreadLeftOpen: false }),
    logs: [], archived: ['thr_elsewhere'],
    calls: [...scan([['thr_elsewhere']], [[]]), 'getPluginMetadata thr_elsewhere', 'archive thr_elsewhere',
      'get thr_elsewhere', ...scan([], [['thr_elsewhere']])] });
});

test('each scan warning leaves the Project Done and archives nothing more', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  const reopen = () => d.rpc('changeProject', { ...fence, change: { kind: 'reopen' } });
  d.threads.add({ id: 'thr_open', project: fence });
  const refused = { answer: partial, logs: [unconfirmed], archived: [] as string[] };
  const without = ({ calls, ...rest }: { calls: string[] }) => rest;
  // The listing changes under the scan: a page repeats a thread.
  d.threads.onList = (page, { offset, archived }) => !archived && offset > 0 ? [{ id: 'thr_open' } as Thread] : page;
  assert.deepEqual(without(await panelDone(d, fence)), refused);
  assert.deepEqual((await (await reopen(), agentDoneCall(d, fence))).answer.threadArchive, 'unconfirmed');
  // The scan gives up after 20,000 threads.
  let n = 0;
  d.threads.onList = (page, { archived }) => archived ? page : Array.from({ length: 100 }, () => ({ id: `thr_many_${n++}` }));
  await reopen();
  const limited = await panelDone(d, fence);
  assert.deepEqual(without(limited), refused);
  assert.equal(limited.calls.filter(call => call.startsWith('list archived=false')).length, 200);
  // A link GTD cannot read.
  d.threads.onList = undefined;
  d.threads.add({ id: 'thr_unreadable', project: { nonsense: true } });
  await reopen();
  assert.deepEqual(without(await panelDone(d, fence)), refused);
  // An Area link GTD cannot read does not hold up a Project's Done.
  d.threads.threads.delete('thr_unreadable');
  d.threads.add({ id: 'thr_bad_area', area: { nonsense: true } });
  await reopen();
  assert.deepEqual(without(await panelDone(d, fence)), { answer: done, logs: [], archived: ['thr_open'] });
  // A warning in the check after archiving: the archive stands, the answer is partial.
  await reopen();
  d.threads.threads.get('thr_open')!.archived = false;
  let scans = 0;
  d.threads.onList = (page, { offset, archived }) => { if (!archived && offset === 0) scans++; return scans === 2 && !archived && offset > 0 ? [{ id: 'thr_bad_area' } as Thread] : page; };
  assert.deepEqual(without(await panelDone(d, fence)), { ...refused, archived: ['thr_open'] });
  d.threads.onList = undefined;
  assert.doesNotMatch(JSON.stringify(d.installation.host.harness.inspection.logEntries), /PRIVATE|Paint the fence/);
});

test('the creation retry finds a Project thread whose reply was lost, by the Project\'s ID or an earlier path', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  const start = (id: string, requestId: string) => d.rpc('newThread', { source, id, requestId });
  for (const id of [fence.id, 'Projects/Paint the fence.md']) {
    const requestId = randomUUID();
    d.threads.loseReply = true;
    assert.deepEqual(await start(id, requestId), { thrown: 'Thread creation was not confirmed. Inspect threads before another attempt; do not retry automatically.' });
    d.threads.loseReply = false;
    const lost = [...d.threads.threads.values()].find(thread => thread.creationRequest === requestId)!;
    // GTD links it by the Project's ID whichever reference started it.
    assert.deepEqual(lost.project, fence);
    d.threads.calls.length = 0;
    assert.deepEqual(await start(id, requestId), { threadId: lost.id });
    const open = [...d.threads.threads.keys()];
    assert.deepEqual(d.threads.calls, [...scan([open], [[]]),
      ...open.map(thread => `getPluginMetadata ${thread}`)]);
    // Confirmed: asked again, it answers at once.
    d.threads.calls.length = 0;
    assert.deepEqual(await start(id, requestId), { threadId: lost.id });
    assert.deepEqual(d.threads.calls, []);
  }
  d.logs();
});

test('the creation retry answers unconfirmed with two matches, none, a changed link or an incomplete scan', async t => {
  const { d, fence, gate } = await linked();
  t.after(() => d.dispose());
  const pending = { thrown: 'Thread creation was not confirmed. Inspect threads before another attempt; do not retry automatically.' };
  const lose = async () => {
    const requestId = randomUUID();
    d.threads.loseReply = true;
    assert.deepEqual(await d.rpc('newThread', { ...fence, requestId }), pending);
    d.threads.loseReply = false;
    return { requestId, lost: [...d.threads.threads.values()].find(thread => thread.creationRequest === requestId)! };
  };
  const retry = (requestId: string) => d.rpc('newThread', { ...fence, requestId });
  // Two threads carry the request.
  const twice = await lose();
  d.threads.add({ ...twice.lost, id: 'thr_copy' });
  assert.deepEqual(await retry(twice.requestId), pending);
  d.threads.threads.delete('thr_copy');
  assert.deepEqual(await retry(twice.requestId), { threadId: twice.lost.id });
  // None: the spawn failed before BB created anything.
  const requestId = randomUUID();
  d.threads.failSpawn = true;
  assert.deepEqual(await d.rpc('newThread', { ...gate, requestId }), pending);
  d.threads.failSpawn = false;
  const spawned = d.threads.spawned.length;
  assert.deepEqual(await d.rpc('newThread', { ...gate, requestId }), pending);
  assert.equal(d.threads.spawned.length, spawned);
  // The lost thread was linked to another Project since, or archived: archived is still found, moved is not.
  const moved = await lose();
  moved.lost.project = gate;
  assert.deepEqual(await retry(moved.requestId), pending);
  moved.lost.project = fence;
  moved.lost.archived = true;
  assert.deepEqual(await retry(moved.requestId), { threadId: moved.lost.id });
  // A scan with a warning finds nothing.
  const warned = await lose();
  d.threads.add({ id: 'thr_bad_area', area: { nonsense: true } });
  d.threads.calls.length = 0;
  assert.deepEqual(await retry(warned.requestId), pending);
  assert.ok(!d.threads.calls.some(call => call.startsWith('getPluginMetadata')));
  d.threads.threads.delete('thr_bad_area');
  assert.deepEqual(await retry(warned.requestId), { threadId: warned.lost.id });
  assert.ok(d.logs().every(line => line === 'warn GTD thread_create unconfirmed'));
  assert.doesNotMatch(JSON.stringify(d.installation.host.harness.inspection.logEntries), /PRIVATE|Paint the fence/);
});

test('readThreadLinks answers a linked thread\'s link and nothing for an unlinked thread', async t => {
  const { d, fence, home } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_project', project: { source, id: 'Projects/Paint the fence.md' } }, { id: 'thr_area', area: { source, id: 'Areas/Home.md' } },
    { id: 'thr_none' }, { id: 'thr_archived', project: fence, archived: true });
  assert.deepEqual(await d.rpc('readThreadLinks', { threadIds: ['thr_project', 'thr_area', 'thr_none', 'thr_archived', 'thr_unknown'] }), {
    thr_project: { project: fence }, thr_area: { area: home }, thr_none: {}, thr_archived: { project: fence }, thr_unknown: {} });
});

test('the Area creation retry finds a lost thread linked by the Area\'s ID, or by the exact reference it was asked for', async t => {
  const { d, home } = await linked();
  t.after(() => d.dispose());
  const pending = { thrown: 'Thread creation was not confirmed. Inspect threads before another attempt; do not retry automatically.' };
  const start = (id: string, requestId: string) => d.rpc('newAreaThread', { source, id, requestId });
  // By the Area's ID, its note path, and a spelling of that path that differs only in case.
  for (const id of [home.id, 'Areas/Home.md', 'areas/HOME.md']) {
    const requestId = randomUUID();
    d.threads.loseReply = true;
    assert.deepEqual(await start(id, requestId), pending);
    d.threads.loseReply = false;
    const lost = [...d.threads.threads.values()].find(thread => thread.creationRequest === requestId)!;
    assert.deepEqual(lost.area, home);
    // As GTD links a thread it starts before it has the Area: by the reference it was asked for.
    lost.area = { source, id };
    d.threads.calls.length = 0;
    assert.deepEqual(await start(id, requestId), { threadId: lost.id }, id);
    // It reads the metadata of each thread linked by either, in the order BB lists them, and of no other.
    const candidates = [...d.threads.threads.values()].filter(thread => [id, home.id].includes((thread.area as { id?: string } | undefined)?.id ?? ''));
    assert.deepEqual(d.threads.calls.filter(call => call.startsWith('getPluginMetadata')), candidates.map(thread => `getPluginMetadata ${thread.id}`), id);
  }
  assert.ok(d.logs().every(line => line === 'warn GTD thread_create unconfirmed'));
});

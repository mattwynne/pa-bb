// What Done and the thread-creation retry do with a Project's linked threads in each state BB can hold them, and every BB
// thread call they make, in order. Pinned on the code before slice 17; since GTD keeps its own record of thread links, their
// answers and what they archive are the same, and they ask BB about threads only by ID. The threads in these tests are linked
// in BB's metadata, as the previous build wrote them, and imported into GTD's record once.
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
/** One read of threads by ID, as GTD makes it: hidden and archived ones included. */
const byId = (...ids: string[]) => `list threadIds=${ids.join(',')} archived=undefined offset=0 includeHidden=true limit=${ids.length}`;
/**
 * The agent's Done reads BB's open threads once, for what archiving a linked thread would reach, then reads the threads it
 * listed by ID, to know none left the open threads while it listed them.
 */
const openListing = (...ids: string[]) => [`list archived=false offset=0 includeHidden=true limit=100`,
  ...(ids.length ? [`list archived=false offset=${ids.length} includeHidden=true limit=100`, byId(...ids)] : [])];
/** The lookup of a lost start: the threads GTD started, open then archived, and the metadata of those created since it asked. */
const lookup = (candidates: string[]) => ['list originPluginId=gtd archived=false offset=0 includeHidden=true limit=100',
  'list originPluginId=gtd archived=true offset=0 includeHidden=true limit=100', ...(candidates.length ? [`listPluginMetadata ${candidates.join(',')}`] : [])];
/** No BB thread listing that is not by ID, by the threads GTD started, or the agent Done's open listing. */
const noWalk = (calls: string[]) => assert.deepEqual(calls.filter(call => call.startsWith('list ') && !call.startsWith('list threadIds=')
  && !call.startsWith('list originPluginId=gtd ') && !/^list archived=false offset=\d+ includeHidden=true limit=100$/.test(call)), []);
/** A link GTD recorded changes in its record, as a link command committed while Done runs. */
const relink = (d: Linked['d'], threadId: string, id: string | null) => {
  const db = d.installation.host.bb.storage.database();
  if (id) db.prepare('UPDATE gtd_thread_links SET gtd_id = ? WHERE thread_id = ?').run(id, threadId);
  else db.prepare('DELETE FROM gtd_thread_links WHERE thread_id = ?').run(threadId);
};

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
  await d.importLinks();
  const calls = [byId('thr_archived', 'thr_open'), byId('thr_open'), 'archive thr_open', byId('thr_archived', 'thr_open')];
  assert.deepEqual(await panelDone(d, fence), { answer: done, logs: [], archived: ['thr_archived', 'thr_open'], calls });
  await d.rpc('changeProject', { ...fence, change: { kind: 'reopen' } });
  d.threads.threads.get('thr_open')!.archived = false;
  const agent = await agentDoneCall(d, fence);
  assert.deepEqual(agent, { answer: agentDone(fence.id, { threadsArchived: 1, callerThreadLeftOpen: false }),
    logs: [], archived: ['thr_archived', 'thr_open'], calls: [calls[0], ...openListing('thr_open', 'thr_area', 'thr_area_by_path', 'thr_gate'),
      byId('thr_caller'), ...calls.slice(1)] });
  noWalk(agent.calls);
});

test('Done leaves the caller\'s own thread open, archives a thread mid-turn, and reads nothing more for the caller', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_caller', status: 'active', project: fence }, { id: 'thr_running', status: 'active', project: fence }, { id: 'thr_idle', project: fence });
  await d.importLinks();
  // Since Plan 077 the thread mid-turn is archived like any other.
  assert.deepEqual(await agentDoneCall(d, fence), { answer: agentDone(fence.id, { threadsArchived: 2, callerThreadLeftOpen: true }),
    logs: [], archived: ['thr_idle', 'thr_running'],
    // The check after archiving reads only the threads Done did not leave open.
    calls: [byId('thr_caller', 'thr_idle', 'thr_running'), ...openListing('thr_caller', 'thr_running', 'thr_idle'), byId('thr_idle'), 'archive thr_idle',
      byId('thr_running'), 'archive thr_running', byId('thr_idle', 'thr_running')] });
  d.threads.threads.get('thr_running')!.archived = false;
  // The panel's Done keeps nothing open, and lists BB's threads only by ID.
  d.threads.threads.get('thr_idle')!.archived = false;
  await d.rpc('changeProject', { ...fence, change: { kind: 'reopen' } });
  const panel = await panelDone(d, fence);
  assert.deepEqual(panel.archived, ['thr_caller', 'thr_idle', 'thr_running']);
  assert.ok(panel.calls.every(call => !call.startsWith('list ') || call.startsWith('list threadIds=')), JSON.stringify(panel.calls));
});

test('an agent\'s Done reads BB\'s open threads again when one left them while it listed, so a shifted page hides nothing', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  // A linked thread exactly at the second page, with a child mid-turn: archiving a thread from the first page while Done lists
  // moves the linked thread onto the first page, already read.
  const fillers = Array.from({ length: 99 }, (_, i) => ({ id: `thr_f${String(i).padStart(3, '0')}` }));
  d.threads.add({ id: 'thr_caller', status: 'active' }, ...fillers, { id: 'thr_late', project: fence },
    { id: 'thr_late_child', status: 'active', parentThreadId: 'thr_late' });
  await d.importLinks();
  let shifted = false;
  d.threads.onList = page => {
    if (!shifted && d.threads.calls.at(-1) === 'list archived=false offset=0 includeHidden=true limit=100') {
      shifted = true;
      d.threads.threads.get('thr_f000')!.archived = true;
    }
    return page;
  };
  const agent = await agentDoneCall(d, fence);
  assert.deepEqual([agent.answer, agent.archived], [agentDone(fence.id, { threadsArchived: 2, callerThreadLeftOpen: false }),
    ['thr_f000', 'thr_late', 'thr_late_child']]);
  assert.equal(agent.calls.filter(call => call === 'list archived=false offset=0 includeHidden=true limit=100').length, 2);
});

test('an agent\'s Done archives a linked thread whose turn, or whose child\'s, started after it listed BB\'s open threads', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_caller', status: 'active' }, { id: 'thr_one', project: fence }, { id: 'thr_two', project: fence },
    { id: 'thr_two_child', parentThreadId: 'thr_two' }, { id: 'thr_three', project: fence });
  await d.importLinks();
  // Once the listing is checked, a turn starts in thr_one and in thr_two's child.
  d.threads.onList = page => {
    if (d.threads.calls.at(-1)?.startsWith('list threadIds=thr_caller,')) {
      d.threads.threads.get('thr_one')!.status = 'active';
      d.threads.threads.get('thr_two_child')!.status = 'starting';
    }
    return page;
  };
  const agent = await agentDoneCall(d, fence);
  // Since Plan 077 it reads each thread alone before its archive, as the page's Done does.
  assert.deepEqual([agent.answer, agent.archived], [agentDone(fence.id, { threadsArchived: 4, callerThreadLeftOpen: false }),
    ['thr_one', 'thr_three', 'thr_two', 'thr_two_child']]);
  assert.ok(!agent.calls.includes(byId('thr_two', 'thr_two_child')), JSON.stringify(agent.calls));
});

test('a thread whose link changed to another Project while Done runs is not archived, and Done still succeeds', async t => {
  const { d, fence, gate } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_moved', project: fence }, { id: 'thr_stays', project: fence });
  await d.importLinks();
  // GTD's record changes after Done read its candidates, before it reaches the thread.
  d.threads.onList = (page, _) => { if (page.length === 2) relink(d, 'thr_moved', gate.id); return page; };
  assert.deepEqual(await panelDone(d, fence), { answer: done, logs: [], archived: ['thr_stays'],
    calls: [byId('thr_moved', 'thr_stays'), byId('thr_stays'), 'archive thr_stays', byId('thr_stays')] });
  // Unlinked: the same.
  d.threads.onList = undefined;
  await d.rpc('changeProject', { ...fence, change: { kind: 'reopen' } });
  // The relink's copy reached BB's metadata too, which the import reads again here.
  d.threads.threads.get('thr_moved')!.project = gate;
  d.threads.add({ id: 'thr_unlinked', project: fence });
  await d.importLinks();
  d.threads.onList = (page, _) => { if (page.length === 2) relink(d, 'thr_unlinked', null); return page; };
  const second = await panelDone(d, fence);
  assert.deepEqual([second.answer, second.archived], [done, ['thr_stays']]);
});

test('a thread BB no longer has is not archived; one deleted between the check and the archive leaves Done partial', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_deleted', project: fence }, { id: 'thr_open', project: fence });
  await d.importLinks();
  d.threads.threads.get('thr_deleted')!.deleted = true;
  assert.deepEqual(await panelDone(d, fence), { answer: done, logs: [], archived: ['thr_open'],
    calls: [byId('thr_deleted', 'thr_open'), byId('thr_open'), 'archive thr_open', byId('thr_deleted', 'thr_open')] });
  await d.rpc('changeProject', { ...fence, change: { kind: 'reopen' } });
  d.threads.add({ id: 'thr_going', project: fence });
  // Imported again, for the thread added to BB: the deleted thread is not in BB's listing, so its link is gone. (The pass's removal by ID is pinned in thread-record.test.ts.)
  await d.importLinks();
  assert.deepEqual(d.recorded('thr_deleted'), []);
  // Deleted after Done checked it, before it is archived.
  d.threads.onList = (page, _) => { if (page.length === 1 && page[0]!.id === 'thr_going') queueMicrotask(() => { d.threads.threads.get('thr_going')!.deleted = true; }); return page; };
  assert.deepEqual(await panelDone(d, fence), { answer: partial, logs: [unconfirmed], archived: ['thr_open'],
    calls: [byId('thr_going', 'thr_open'), byId('thr_going'), 'archive thr_going'] });
  assert.doesNotMatch(JSON.stringify(d.installation.host.harness.inspection.logEntries), /PRIVATE/);
});

test('a thread archived elsewhere while Done runs is answered as archived', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_elsewhere', project: fence });
  await d.importLinks();
  // Archived after Done checked it, before it is archived: BB's archive answers nothing new, and GTD asks again.
  d.threads.onList = (page, _) => {
    if (d.threads.calls.filter(call => call === byId('thr_elsewhere')).length === 3) queueMicrotask(() => { d.threads.threads.get('thr_elsewhere')!.archived = true; });
    return page;
  };
  assert.deepEqual(await agentDoneCall(d, fence), { answer: agentDone(fence.id, { threadsArchived: 0, callerThreadLeftOpen: false }),
    logs: [], archived: ['thr_elsewhere'],
    calls: [byId('thr_elsewhere'), ...openListing('thr_elsewhere'), byId('thr_caller'), byId('thr_elsewhere'),
      'archive thr_elsewhere', 'get thr_elsewhere', byId('thr_elsewhere')] });
  // Archived before Done reached it: nothing to archive.
  d.threads.onList = undefined;
  await d.rpc('changeProject', { ...fence, change: { kind: 'reopen' } });
  d.threads.threads.get('thr_elsewhere')!.archived = false;
  d.threads.onList = (page, _) => { if (d.threads.calls.length === 1) d.threads.threads.get('thr_elsewhere')!.archived = true; return page; };
  const before = await panelDone(d, fence);
  assert.deepEqual([before.answer, before.archived, before.calls], [done, ['thr_elsewhere'], [byId('thr_elsewhere'), byId('thr_elsewhere')]]);
});

test('until GTD has imported the links BB held, Done leaves the Project Done and archives nothing', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_open', project: fence });
  d.installation.host.bb.storage.database().prepare('DELETE FROM gtd_thread_link_catalog').run();
  assert.deepEqual(await panelDone(d, fence), { answer: partial, logs: [unconfirmed], archived: [], calls: [] });
  await d.rpc('changeProject', { ...fence, change: { kind: 'reopen' } });
  const agent = await agentDoneCall(d, fence);
  assert.deepEqual([agent.answer.threadArchive, agent.archived, agent.calls], ['unconfirmed', [], []]);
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
    // Among the threads GTD started, those created since it asked: here, every one this test started.
    const started = [...d.threads.threads.values()].filter(thread => thread.originPluginId === 'gtd').map(thread => thread.id);
    assert.deepEqual(d.threads.calls, lookup(started));
    assert.deepEqual(d.recorded(lost.id), [{ kind: 'project', ...fence, title: lost.title, archived: 0 }]);
    // Confirmed: asked again, it answers at once.
    d.threads.calls.length = 0;
    assert.deepEqual(await start(id, requestId), { threadId: lost.id });
    assert.deepEqual(d.threads.calls, []);
  }
  d.logs();
});

test('the creation retry answers unconfirmed with two matches, none, or a lookup that fails; a lost thread linked elsewhere since is found', async t => {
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
  // The lost thread was linked to another Project since, or archived: it is the thread GTD started for the request, so it is found.
  const moved = await lose();
  moved.lost.project = gate;
  moved.lost.archived = true;
  assert.deepEqual(await retry(moved.requestId), { threadId: moved.lost.id });
  // A lookup BB cannot answer finds nothing.
  const failed = await lose();
  d.threads.onList = () => { throw new Error('PRIVATE_LIST_SENTINEL'); };
  assert.deepEqual(await retry(failed.requestId), pending);
  d.threads.onList = undefined;
  assert.deepEqual(await retry(failed.requestId), { threadId: failed.lost.id });
  assert.ok(d.logs().every(line => line === 'warn GTD thread_create unconfirmed'));
  assert.doesNotMatch(JSON.stringify(d.installation.host.harness.inspection.logEntries), /PRIVATE|Paint the fence/);
});

test('readThreadLinks answers a linked thread\'s link and nothing for an unlinked thread, from GTD\'s record', async t => {
  const { d, fence, home } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_project', project: { source, id: 'Projects/Paint the fence.md' } }, { id: 'thr_area', area: { source, id: 'Areas/Home.md' } },
    { id: 'thr_none' }, { id: 'thr_archived', project: fence, archived: true });
  await d.importLinks();
  assert.deepEqual(await d.rpc('readThreadLinks', { threadIds: ['thr_project', 'thr_area', 'thr_none', 'thr_archived', 'thr_unknown'] }), {
    thr_project: { project: fence }, thr_area: { area: home }, thr_none: {}, thr_archived: { project: fence }, thr_unknown: {} });
  assert.deepEqual(d.threads.calls, []);
});

test('the Area creation retry finds a lost thread GTD started for an Area, by its ID, its note path or that path in another case', async t => {
  const { d, home } = await linked();
  t.after(() => d.dispose());
  const pending = { thrown: 'Thread creation was not confirmed. Inspect threads before another attempt; do not retry automatically.' };
  const start = (id: string, requestId: string) => d.rpc('newAreaThread', { source, id, requestId });
  for (const id of [home.id, 'Areas/Home.md', 'areas/HOME.md']) {
    const requestId = randomUUID();
    d.threads.loseReply = true;
    assert.deepEqual(await start(id, requestId), pending);
    d.threads.loseReply = false;
    const lost = [...d.threads.threads.values()].find(thread => thread.creationRequest === requestId)!;
    assert.deepEqual(lost.area, home);
    d.threads.calls.length = 0;
    assert.deepEqual(await start(id, requestId), { threadId: lost.id }, id);
    const started = [...d.threads.threads.values()].filter(thread => thread.originPluginId === 'gtd').map(thread => thread.id);
    assert.deepEqual(d.threads.calls, lookup(started), id);
  }
  assert.ok(d.logs().every(line => line === 'warn GTD thread_create unconfirmed'));
});

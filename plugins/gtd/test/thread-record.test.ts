// GTD's record of which BB thread belongs to which Project or Area, with its copy of each thread (slice 17): what the one-time
// import takes from BB, how the record follows BB's events and the scheduled refresh, what each thread start records, and that
// none of it lists BB's threads except by ID, by the threads GTD started, or once at the import.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { doors, source, type Doors, type Thread } from './doors.ts';

async function linked() {
  let fence = '', gate = '';
  const d = await doors(i => {
    i.notes.set('Areas/Home.md', '## TODO\n\n');
    fence = i.project('Projects/Paint the fence.md');
    gate = i.project('Projects/Fix the gate.md');
  });
  const home = (await d.tool('gtd_list_areas', {})).areas[0].id as string;
  d.logs();
  return { d, fence: { source, id: fence }, gate: { source, id: gate }, home: { source, id: home } };
}
const status = async (d: Doors) => (await d.installation.cli('catalog', 'status')) as Record<string, any>;
const event = (d: Doors, name: 'thread.archived' | 'thread.unarchived' | 'thread.idle' | 'thread.deleted' | 'thread.created', thread: Thread) =>
  d.installation.host.harness.behavior.emitThreadEvent(name, { thread: d.threads.dto(thread), ...(name === 'thread.idle' && { lastAssistantText: null }) } as never);
const pass = (d: Doors) => d.installation.host.harness.behavior.runSchedule('production-action-delivery');
const copy = (d: Doors, threadId: string) => d.recorded(threadId).map(({ title, archived }: any) => ({ title, archived }));
/** Every listing of BB's threads that is not by ID or by the threads GTD started. */
const walks = (calls: string[]) => calls.filter(call => call.startsWith('list ') && !call.startsWith('list threadIds=') && !call.startsWith('list originPluginId=gtd '));

test('the import takes every GTD link BB holds, exactly as it holds it, with each thread\'s copy, and counts what GTD does not have', async t => {
  const { d, fence, home } = await linked();
  t.after(() => d.dispose());
  d.threads.add(
    { id: 'thr_by_path', title: 'Fence quotes', project: { source, id: 'Projects/Paint the fence.md' }, createdAt: 5 },
    { id: 'thr_both', title: 'Both', project: fence, area: home, archived: true, archivedAt: 9 },
    { id: 'thr_unknown_area', area: { source, id: 'Areas/Gone.md' } },
    { id: 'thr_other', project: { source: 'other', id: 'x' } },
    { id: 'thr_none' },
    { id: 'thr_hidden', visibility: 'hidden', project: fence },
  );
  await d.importLinks();
  const recorded = d.installation.host.bb.storage.database().prepare(
    'SELECT thread_id, kind, source, gtd_id, title, archived, created_at FROM gtd_thread_links ORDER BY thread_id, kind').all();
  assert.deepEqual(recorded, [
    { thread_id: 'thr_both', kind: 'area', source, gtd_id: home.id, title: 'Both', archived: 1, created_at: 1 },
    { thread_id: 'thr_both', kind: 'project', source, gtd_id: fence.id, title: 'Both', archived: 1, created_at: 1 },
    { thread_id: 'thr_by_path', kind: 'project', source, gtd_id: 'Projects/Paint the fence.md', title: 'Fence quotes', archived: 0, created_at: 5 },
    // BB's fallback title, when the thread has none.
    { thread_id: 'thr_hidden', kind: 'project', source, gtd_id: fence.id, title: 'Thread thr_hidden', archived: 0, created_at: 1 },
    { thread_id: 'thr_other', kind: 'project', source: 'other', gtd_id: 'x', title: 'Thread thr_other', archived: 0, created_at: 1 },
    { thread_id: 'thr_unknown_area', kind: 'area', source, gtd_id: 'Areas/Gone.md', title: 'Thread thr_unknown_area', archived: 0, created_at: 1 },
  ]);
  const { threadLinks, threadLinkImport } = await status(d);
  assert.deepEqual(threadLinkImport, { state: 'imported' });
  assert.deepEqual({ ...threadLinks, lastPass: undefined }, { state: 'imported', project: 4, area: 2, threads: 5, archived: 1,
    unknownTargets: 2, copyFailures: 0, lastPass: undefined });
  assert.ok(d.installation.host.harness.inspection.logEntries.some(entry =>
    entry.message === 'GTD catalog stage=thread_link_import outcome=imported links=6 threads=5 unknown_targets=2 kept=0'));
  assert.doesNotMatch(JSON.stringify(d.installation.host.harness.inspection.logEntries), /Fence quotes|Paint the fence|Both/);
  // Imported once: a later pass does not walk BB's threads again.
  await pass(d);
  assert.deepEqual(walks(d.threads.calls), []);
});

test('the import keeps GTD\'s record for a thread whose last change GTD could not copy to BB', async t => {
  const { d, fence, gate } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_relinked', project: fence }, { id: 'thr_unlinked', project: fence });
  d.threads.failLink = true;
  assert.equal(await d.rpc('associate', { threadId: 'thr_relinked', project: gate }), null);
  assert.equal(await d.rpc('associate', { threadId: 'thr_unlinked', project: null }), null);
  d.threads.failLink = false;
  // BB still holds the old links, as the previous build would read them.
  assert.deepEqual([d.threads.threads.get('thr_relinked')!.project, d.threads.threads.get('thr_unlinked')!.project], [fence, fence]);
  await d.importLinks();
  assert.deepEqual(d.recorded('thr_relinked').map(({ kind, source, id }: any) => ({ kind, source, id })), [{ kind: 'project', ...gate }]);
  assert.deepEqual(d.recorded('thr_unlinked'), []);
  assert.equal((await status(d)).threadLinks.copyFailures, 2);
  // A later change whose copy lands clears the count for that thread.
  assert.equal(await d.rpc('associate', { threadId: 'thr_unlinked', project: fence }), null);
  assert.equal((await status(d)).threadLinks.copyFailures, 1);
});

test('the record follows BB\'s events: archived, unarchived, a new title at idle, and deleted', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_one', title: 'First', project: fence }, { id: 'thr_unlinked', title: 'Other' });
  await d.importLinks();
  const thread = d.threads.threads.get('thr_one')!;
  Object.assign(thread, { archived: true, archivedAt: 3 });
  await event(d, 'thread.archived', thread);
  assert.deepEqual(copy(d, 'thr_one'), [{ title: 'First', archived: 1 }]);
  Object.assign(thread, { archived: false, title: 'Renamed' });
  await event(d, 'thread.unarchived', thread);
  assert.deepEqual(copy(d, 'thr_one'), [{ title: 'Renamed', archived: 0 }]);
  thread.title = 'Named after its first turn';
  await event(d, 'thread.idle', thread);
  assert.deepEqual(copy(d, 'thr_one'), [{ title: 'Named after its first turn', archived: 0 }]);
  // A thread GTD records no link for is not recorded by an event.
  await event(d, 'thread.archived', d.threads.threads.get('thr_unlinked')!);
  assert.deepEqual(d.recorded('thr_unlinked'), []);
  await event(d, 'thread.deleted', thread);
  assert.deepEqual(d.recorded('thr_one'), []);
  assert.deepEqual(await d.rpc('readThreadLinks', { threadIds: ['thr_one'] }), { thr_one: {} });
  // Events ask BB nothing.
  assert.deepEqual(d.threads.calls, []);
});

test('each scheduled pass refreshes the recorded threads by ID: a new title, archived elsewhere, deleted', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_one', title: 'First', project: fence }, { id: 'thr_two', title: 'Second', project: fence }, { id: 'thr_three', project: fence });
  await d.importLinks();
  Object.assign(d.threads.threads.get('thr_one')!, { title: 'Renamed' });
  Object.assign(d.threads.threads.get('thr_two')!, { archived: true, archivedAt: 4 });
  d.threads.threads.get('thr_three')!.deleted = true;
  await pass(d);
  assert.deepEqual([copy(d, 'thr_one'), copy(d, 'thr_two'), d.recorded('thr_three')],
    [[{ title: 'Renamed', archived: 0 }], [{ title: 'Second', archived: 1 }], []]);
  assert.deepEqual(d.threads.calls, ['list threadIds=thr_one,thr_three,thr_two archived=undefined offset=0 includeHidden=true limit=3', 'get thr_three']);
  const { lastPass } = (await status(d)).threadLinks;
  assert.deepEqual({ ...lastPass, finishedAt: typeof lastPass.finishedAt }, { finishedAt: 'number', refreshed: 3, changed: 2, gone: 1, startsFound: 0 });
  assert.ok(d.logs().includes('info GTD thread_links refreshed=3 gone=1 starts_found=0'));
  const job = (await status(d)).checks.jobs.find((row: { job: string }) => row.job === 'thread_links');
  assert.deepEqual([job.result, job.covered], ['complete', 3]);
  // A thread missing from the listing that BB does not say it deleted stays recorded.
  d.threads.add({ id: 'thr_unsure', project: fence });
  await d.importLinks();
  d.threads.onList = page => page.filter(thread => thread.id !== 'thr_unsure');
  await pass(d);
  assert.equal(d.recorded('thr_unsure').length, 1);
});

test('a pass refreshes at most 200 threads, the least recently refreshed first', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  const ids = Array.from({ length: 205 }, (_, i) => `thr_${String(i).padStart(3, '0')}`);
  d.threads.add(...ids.map(id => ({ id, project: fence })));
  await d.importLinks();
  await pass(d);
  const listed = d.threads.calls.filter(call => call.startsWith('list '));
  assert.equal(listed.length, 1);
  assert.match(listed[0], /limit=200$/);
  assert.equal((await status(d)).threadLinks.lastPass.refreshed, 200);
  const missed = ids.filter(id => !listed[0].includes(id));
  assert.equal(missed.length, 5);
  d.threads.calls = [];
  await pass(d);
  for (const id of missed) assert.ok(d.threads.calls[0].includes(id), id);
});

test('a thread GTD starts is recorded with its copy when BB confirms it; a lost one when BB announces it, or by the next pass', async t => {
  const { d, fence, gate, home } = await linked();
  t.after(() => d.dispose());
  const started = await d.rpc('newThread', { ...fence, requestId: randomUUID(), title: 'Paint quotes' });
  assert.deepEqual(d.recorded(started.threadId), [{ kind: 'project', ...fence, title: 'Paint quotes', archived: 0 }]);
  const area = await d.rpc('newAreaThread', { ...home, requestId: randomUUID() });
  assert.deepEqual(d.recorded(area.threadId).map(({ kind, id }: any) => [kind, id]), [['area', home.id]]);
  // The reply is lost; BB announces the new thread, and GTD records it from its metadata.
  d.threads.loseReply = true;
  const announced = randomUUID();
  await d.rpc('newThread', { ...fence, requestId: announced });
  d.threads.loseReply = false;
  const lost = [...d.threads.threads.values()].find(thread => thread.creationRequest === announced)!;
  d.threads.calls = [];
  await event(d, 'thread.created', lost);
  assert.deepEqual(d.recorded(lost.id).map(({ kind, id }: any) => [kind, id]), [['project', fence.id]]);
  assert.deepEqual(d.threads.calls, [`getPluginMetadata ${lost.id}`, `list threadIds=${lost.id} archived=undefined offset=0 includeHidden=true limit=1`]);
  // A thread another plugin or the owner started is not read.
  d.threads.calls = [];
  await event(d, 'thread.created', { id: 'thr_owner' });
  assert.deepEqual(d.threads.calls, []);
  // GTD was not listening when BB created it: the next pass looks among the threads GTD started since it asked.
  d.threads.loseReply = true;
  const missed = randomUUID();
  // An earlier start for the fence still waits for its caller's retry, so this one is for the gate.
  await d.rpc('newThread', { ...gate, requestId: missed });
  d.threads.loseReply = false;
  const unseen = [...d.threads.threads.values()].find(thread => thread.creationRequest === missed)!;
  assert.deepEqual(d.recorded(unseen.id), []);
  d.threads.calls = [];
  await pass(d);
  assert.deepEqual(d.recorded(unseen.id).map(({ kind, id }: any) => [kind, id]), [['project', gate.id]]);
  assert.deepEqual(walks(d.threads.calls), []);
  assert.equal((await status(d)).threadLinks.lastPass.startsFound, 1);
  // Recorded once, the next pass does not look again; the retry still confirms the start.
  d.threads.calls = [];
  await pass(d);
  assert.ok(!d.threads.calls.some(call => call.startsWith('list originPluginId=')));
  // Unlinked since, with its copy to BB failing: the retry answers from GTD's record and does not bring the link back.
  d.threads.failLink = true;
  assert.equal(await d.rpc('associate', { threadId: unseen.id, project: null }), null);
  d.threads.failLink = false;
  d.threads.calls = [];
  assert.deepEqual(await d.rpc('newThread', { ...gate, requestId: missed }), { threadId: unseen.id });
  assert.deepEqual([d.recorded(unseen.id), d.threads.calls], [[], []]);
  assert.deepEqual(await d.rpc('newThread', { ...fence, requestId: announced }), { threadId: lost.id });
});

test('until GTD has imported the links BB held, a link change is still GTD\'s, and the import keeps it', async t => {
  const { d, fence, gate } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_one', project: fence });
  d.installation.host.bb.storage.database().prepare('DELETE FROM gtd_thread_link_catalog').run();
  d.installation.host.bb.storage.database().prepare('DELETE FROM gtd_thread_links').run();
  // Its copy to BB fails, so BB still holds the old link when the import reads it.
  d.threads.failLink = true;
  assert.equal(await d.rpc('associate', { threadId: 'thr_one', project: gate }), null);
  d.threads.failLink = false;
  assert.deepEqual(d.threads.threads.get('thr_one')!.project, fence);
  await d.importLinks();
  assert.deepEqual(await d.rpc('readThreadLinks', { threadIds: ['thr_one'] }), { thr_one: { project: gate } });
});

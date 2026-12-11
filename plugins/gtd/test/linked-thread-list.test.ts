// The threads of a Project or Area, from GTD's record (slice 17b): what the page's RPC method and the agent's read tool answer,
// and linking a thread to an Area through gtd_link_thread, with a caller that passes only `project` answered exactly as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import { doors, source, type Doors } from './doors.ts';

const answer = async (d: Doors, call: Promise<any>) => ({ answer: await call, logs: d.logs() });
const notRecorded = 'GTD has not recorded its thread links yet.';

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
const row = (threadId: string, title: string, archived: boolean, createdAt: number) => ({ threadId, title, archived, createdAt });

test('a Project\'s threads, open newest first then archived newest first, by its ID and earlier paths, through either door', async t => {
  const { d, fence, gate } = await linked();
  t.after(() => d.dispose());
  d.threads.add(
    { id: 'thr_open_old', title: 'Open old', project: fence, createdAt: 10 },
    { id: 'thr_open_new', title: 'Open new', project: { source, id: 'Projects/Paint the fence.md' }, createdAt: 30 },
    { id: 'thr_archived_old', title: 'Archived old', project: fence, createdAt: 5, archived: true, archivedAt: 50 },
    { id: 'thr_archived_new', title: 'Archived new', project: fence, createdAt: 20, archived: true, archivedAt: 40 },
    { id: 'thr_untitled', project: fence, createdAt: 15 },
    { id: 'thr_gate', title: 'Gate', project: gate, createdAt: 40 },
    { id: 'thr_unlinked', title: 'Unlinked', createdAt: 50 },
  );
  await d.importLinks();
  const expected = [row('thr_open_new', 'Open new', false, 30), row('thr_untitled', 'Thread thr_untitled', false, 15),
    row('thr_open_old', 'Open old', false, 10), row('thr_archived_new', 'Archived new', true, 20), row('thr_archived_old', 'Archived old', true, 5)];
  assert.deepEqual(await answer(d, d.rpc('readLinkedThreads', { kind: 'project', ...fence })), { answer: expected, logs: [] });
  assert.deepEqual(await answer(d, d.tool('gtd_list_linked_threads', { kind: 'project', ...fence })), { answer: expected, logs: [] });
  // By an earlier path, the same Project.
  assert.deepEqual(await d.rpc('readLinkedThreads', { kind: 'project', source, id: 'Projects/Paint the fence.md' }), expected);
  assert.deepEqual(await d.rpc('readLinkedThreads', { kind: 'project', ...gate }), [row('thr_gate', 'Gate', false, 40)]);
  // A reference GTD does not have answers the threads its record links by that reference: none here.
  assert.deepEqual(await d.rpc('readLinkedThreads', { kind: 'project', source, id: 'project-gone' }), []);
  // Reading asks BB nothing.
  assert.deepEqual(d.threads.calls, []);
});

test('an Area\'s threads leave out a thread that is also linked to a Project, as the page always has', async t => {
  const { d, fence, home } = await linked();
  t.after(() => d.dispose());
  d.threads.add(
    { id: 'thr_area', title: 'Area', area: home, createdAt: 10 },
    { id: 'thr_area_by_path', title: 'By path', area: { source, id: 'Areas/Home.md' }, createdAt: 20, archived: true },
    { id: 'thr_both', title: 'Both', area: home, project: fence, createdAt: 30 },
  );
  await d.importLinks();
  const expected = [row('thr_area', 'Area', false, 10), row('thr_area_by_path', 'By path', true, 20)];
  assert.deepEqual(await d.rpc('readLinkedThreads', { kind: 'area', ...home }), expected);
  assert.deepEqual(await d.tool('gtd_list_linked_threads', { kind: 'area', ...home }), expected);
  assert.deepEqual((await d.rpc('readLinkedThreads', { kind: 'project', ...fence })).map((thread: any) => thread.threadId), ['thr_both']);
});

test('the list follows GTD\'s record as BB\'s events change it, and before the import it waits rather than asking BB', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_one', title: 'One', project: fence, createdAt: 10 });
  d.installation.host.bb.storage.database().prepare('DELETE FROM gtd_thread_link_catalog').run();
  assert.deepEqual(await answer(d, d.rpc('readLinkedThreads', { kind: 'project', ...fence })), { answer: { waiting: 'thread_links' }, logs: [] });
  assert.deepEqual(await answer(d, d.tool('gtd_list_linked_threads', { kind: 'project', ...fence })), { answer: { isError: true, answer: notRecorded }, logs: [] });
  await d.importLinks();
  const thread = d.threads.threads.get('thr_one')!;
  Object.assign(thread, { archived: true, archivedAt: 3, title: 'Renamed' });
  await d.installation.host.harness.behavior.emitThreadEvent('thread.archived', { thread: d.threads.dto(thread) } as never);
  assert.deepEqual(await d.rpc('readLinkedThreads', { kind: 'project', ...fence }), [row('thr_one', 'Renamed', true, 10)]);
  assert.deepEqual(d.threads.calls, []);
});

test('gtd_link_thread links a thread to an Area through the same link operation, and refuses both or neither', async t => {
  const { d, fence, home } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_target', project: fence }, { id: 'thr_caller' });
  await d.importLinks();
  const tool = (input: object, caller = 'thr_caller') => answer(d, d.tool('gtd_link_thread', input, caller));
  assert.deepEqual(await tool({ threadId: 'thr_target', area: home }),
    { answer: { threadId: 'thr_target', area: home, threadLink: '@thread:thr_target' }, logs: [] });
  assert.deepEqual(d.recorded('thr_target').map(({ kind, source, id }: any) => ({ kind, source, id })), [{ kind: 'area', ...home }]);
  // BB's copy holds the Area link only, as accepting an Area suggestion writes it.
  const { project, area } = d.threads.threads.get('thr_target')!;
  assert.deepEqual({ project, area }, { project: undefined, area: home });
  // By the Area's note path, recorded under its ID.
  assert.deepEqual(await tool({ area: { source, id: 'Areas/Home.md' } }), { answer: { threadId: 'thr_caller', area: { source, id: 'Areas/Home.md' },
    threadLink: '@thread:thr_caller' }, logs: [] });
  assert.deepEqual(d.recorded('thr_caller').map(({ kind, id }: any) => [kind, id]), [['area', home.id]]);
  // project null removes the link, Project or Area.
  assert.deepEqual(await tool({ threadId: 'thr_target', project: null }),
    { answer: { threadId: 'thr_target', project: null, threadLink: '@thread:thr_target' }, logs: [] });
  assert.deepEqual(d.recorded('thr_target'), []);
  const oneOf = { isError: true, answer: 'Give exactly one of project or area.' };
  assert.deepEqual(await tool({ threadId: 'thr_target', project: fence, area: home }), { answer: oneOf, logs: [] });
  assert.deepEqual(await tool({ threadId: 'thr_target' }), { answer: oneOf, logs: [] });
  assert.deepEqual(await tool({ threadId: 'thr_target', project: null, area: home }), { answer: oneOf, logs: [] });
  assert.deepEqual(d.recorded('thr_target'), []);
  // An Area GTD does not have is refused in the link's words.
  assert.deepEqual(await tool({ threadId: 'thr_target', area: { source, id: 'Areas/Gone.md' } }), { answer: { isError: true,
    answer: 'Association was not confirmed. Refresh the GTD list and inspect the thread before another change; do not retry automatically. Its coding environment was not moved.' },
    logs: ['warn GTD association unconfirmed'] });
});

test('a caller that passes only project gets the same bytes back from gtd_link_thread as before', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_target' }, { id: 'thr_caller' });
  await d.importLinks();
  const raw = async (input: object) => JSON.stringify(await d.installation.host.harness.behavior.callAgentTool('gtd_link_thread', input, { threadId: 'thr_caller' }));
  const ok = (threadId: string, project: string) =>
    `{"content":[{"type":"text","text":"{\\"threadId\\":\\"${threadId}\\",\\"project\\":${project},\\"threadLink\\":\\"@thread:${threadId}\\"}"}]}`;
  const fenceJson = JSON.stringify(JSON.stringify(fence)).slice(1, -1);
  assert.equal(await raw({ project: fence }), ok('thr_caller', fenceJson));
  assert.equal(await raw({ threadId: 'thr_target', project: fence }), ok('thr_target', fenceJson));
  assert.equal(await raw({ threadId: 'thr_target', project: null }), ok('thr_target', 'null'));
  assert.equal(await raw({ threadId: 'thr_target', project: { source, id: 'project-gone' } }),
    '{"isError":true,"content":[{"type":"text","text":"Association was not confirmed. Refresh the GTD list and inspect the thread before another change; do not retry automatically. Its coding environment was not moved."}]}');
  assert.equal(await raw({ threadId: 'thr_nowhere', project: fence }),
    '{"isError":true,"content":[{"type":"text","text":"Association was not confirmed. Refresh the GTD list and inspect the thread before another change; do not retry automatically. Its coding environment was not moved."}]}');
});

test('an Area keeps a thread whose Project link names a Project GTD does not have, so some page lists it', async t => {
  const { d, home } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_lost', title: 'Lost', area: home, project: { source, id: 'Projects/Gone.md' }, createdAt: 10 });
  await d.importLinks();
  assert.deepEqual(await d.rpc('readLinkedThreads', { kind: 'area', ...home }), [row('thr_lost', 'Lost', false, 10)]);
});

test('the lists refresh when the import finishes and when a link changes', async t => {
  const { d, fence, home } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_one', project: fence }, { id: 'thr_caller' });
  const invalidations = d.installation.host.harness.inspection.experimental_rpcInvalidations;
  const since = (start: number) => invalidations.slice(start).flatMap(tags => tags ?? []);
  let start = invalidations.length;
  await d.importLinks();
  assert.ok(since(start).includes('thread-links'));
  assert.ok(since(start).includes('thread-link:thr_one'));
  start = invalidations.length;
  await d.tool('gtd_link_thread', { area: home }, 'thr_caller');
  assert.deepEqual(since(start).filter(tag => tag.startsWith('thread-link')), ['thread-link:thr_caller', 'thread-links']);
});

test('a read that fails is refused plainly and logged without titles or names', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_one', title: 'One', project: fence });
  await d.importLinks();
  const db = d.installation.host.bb.storage.database();
  db.prepare('ALTER TABLE gtd_thread_links RENAME TO gtd_thread_links_aside').run();
  assert.deepEqual(await answer(d, d.tool('gtd_list_linked_threads', { kind: 'project', ...fence })),
    { answer: { isError: true, answer: 'Linked threads could not be read.' }, logs: ['warn GTD linked_threads outcome=failed kind=project'] });
  assert.ok('thrown' in await d.rpc('readLinkedThreads', { kind: 'project', ...fence }));
  assert.deepEqual(d.logs(), ['warn GTD linked_threads outcome=failed kind=project']);
  db.prepare('ALTER TABLE gtd_thread_links_aside RENAME TO gtd_thread_links').run();
});

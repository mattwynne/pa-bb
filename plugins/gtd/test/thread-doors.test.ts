// Every answer the thread-link front doors give, through the registered RPC method or tool, on synthetic data:
// success, each refusal, the exact words and the log line where there is one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { aborted, doors, source, type Doors } from './doors.ts';

const answer = async (d: Doors, call: Promise<any>) => ({ answer: await call, logs: d.logs() });
const unconfirmedLink = 'Association was not confirmed. Refresh the thread before another change. Its coding environment was not moved.';
const unconfirmedThread = 'Thread creation was not confirmed. Inspect threads before another attempt; do not retry automatically.';
const threadId = /^thread-[0-9a-f-]{36}$/;

async function linked() {
  let fence = '';
  const d = await doors(i => {
    i.notes.set('Areas/Home.md', '## TODO\n\n');
    fence = i.project('Projects/Paint the fence.md');
    i.project('Projects/Done/Old.md');
  });
  const home = (await d.tool('gtd_list_areas', {})).areas[0].id as string;
  const old = (await d.tool('gtd_list_projects', { status: 'done' })).projects[0].id as string;
  d.logs();
  return { d, fence: { source, id: fence }, home: { source, id: home }, old: { source, id: old } };
}

test('readThreadLinks shows each thread\'s link by the ID GTD has now', async t => {
  const { d, fence, home } = await linked();
  t.after(() => d.dispose());
  d.threads.add(
    { id: 'thr_by_id', project: fence },
    { id: 'thr_by_path', project: { source, id: 'Projects/Paint the fence.md' } },
    { id: 'thr_area_by_path', area: { source, id: 'Areas/Home.md' } },
    { id: 'thr_area_by_id', area: home },
    { id: 'thr_gone', project: { source, id: 'project-gone' } },
    { id: 'thr_other_source', project: { source: 'other', id: 'x' } },
    { id: 'thr_unreadable', project: { nonsense: 1 } },
    { id: 'thr_unlinked' },
    { id: 'thr_area_gone', area: { source, id: 'Areas/Gone.md' } },
  );
  const threadIds = ['thr_by_id', 'thr_by_path', 'thr_area_by_path', 'thr_area_by_id', 'thr_gone', 'thr_other_source', 'thr_unreadable',
    'thr_unlinked', 'thr_area_gone', 'thr_unknown'];
  assert.deepEqual(await answer(d, d.rpc('readThreadLinks', { threadIds })), { answer: {
    thr_by_id: { project: fence }, thr_by_path: { project: fence }, thr_area_by_path: { area: home }, thr_area_by_id: { area: home },
    // A Project link GTD cannot resolve shows nothing; an Area link it cannot resolve, or any unreadable link, shows as it is.
    thr_gone: {}, thr_other_source: {}, thr_unreadable: { project: { nonsense: 1 } }, thr_unlinked: {},
    thr_area_gone: { area: { source, id: 'Areas/Gone.md' } }, thr_unknown: {},
  }, logs: [] });
  assert.deepEqual(await answer(d, d.rpc('readThreadLinks', { threadIds: [] })), { answer: {}, logs: [] });
  // BB reads metadata 200 threads at a time.
  for (let n = 0; n < 250; n++) d.threads.add({ id: `thr_many${n}`, project: fence });
  const many = await d.rpc('readThreadLinks', { threadIds: Array.from({ length: 250 }, (_, n) => `thr_many${n}`) });
  assert.deepEqual(Object.values(many), Array.from({ length: 250 }, () => ({ project: fence })));
});

test('before the import, readThreadLinks shows each link as it is', async t => {
  const d = await doors(i => { i.notes.set('Areas/Home.md', '## TODO\n\n'); i.project('Projects/Paint the fence.md'); }, {}, false);
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_by_path', project: { source, id: 'Projects/Paint the fence.md' } }, { id: 'thr_gone', project: { source, id: 'project-gone' } },
    { id: 'thr_area', area: { source, id: 'Areas/Home.md' } });
  assert.deepEqual(await answer(d, d.rpc('readThreadLinks', { threadIds: ['thr_by_path', 'thr_gone', 'thr_area'] })), { answer: {
    thr_by_path: { project: { source, id: 'Projects/Paint the fence.md' } }, thr_gone: { project: { source, id: 'project-gone' } },
    thr_area: { area: { source, id: 'Areas/Home.md' } } }, logs: [] });
});

test('associate and gtd_link_thread link a thread, unlink it, and refuse what they cannot confirm', async t => {
  const { d, fence, old } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_target' });
  const associate = (project: unknown) => answer(d, d.rpc('associate', { threadId: 'thr_target', project }));
  const link = () => { const { id, ...rest } = d.threads.threads.get('thr_target')!; return rest; };
  assert.deepEqual(await associate(fence), { answer: null, logs: [] });
  assert.deepEqual(link(), { project: fence });
  // By an earlier path the link is saved under the Project's ID.
  assert.deepEqual(await associate({ source, id: 'Projects/Paint the fence.md' }), { answer: null, logs: [] });
  assert.deepEqual(link(), { project: fence });
  assert.deepEqual(await associate(old), { answer: null, logs: [] });
  assert.deepEqual(await associate(null), { answer: null, logs: [] });
  assert.deepEqual(link(), {});
  assert.deepEqual(await associate({ source, id: 'project-gone' }), { answer: { thrown: unconfirmedLink }, logs: ['warn GTD association unconfirmed'] });
  const tool = (input: object, caller = 'thr_caller') => answer(d, d.tool('gtd_link_thread', input, caller));
  const refused = { answer: { isError: true, answer: 'Association was not confirmed. Refresh the GTD list and inspect the thread before another change; do not retry automatically. Its coding environment was not moved.' },
    logs: ['warn GTD association unconfirmed'] };
  d.threads.failLink = true;
  assert.deepEqual(await associate(fence), { answer: { thrown: unconfirmedLink }, logs: ['warn GTD association unconfirmed'] });
  assert.deepEqual(await tool({ project: fence }), refused);
  d.threads.failLink = false;
  assert.deepEqual(await tool({ project: fence }), { answer: { threadId: 'thr_caller', project: fence, threadLink: '@thread:thr_caller' }, logs: [] });
  assert.deepEqual(d.threads.threads.get('thr_caller')?.project, fence);
  assert.deepEqual(await tool({ threadId: 'thr_target', project: null }), { answer: { threadId: 'thr_target', project: null, threadLink: '@thread:thr_target' }, logs: [] });
  assert.deepEqual(await tool({ threadId: 'thr_target', project: { source, id: 'project-gone' } }), refused);
});

test('a suggestion is read and decided the same way through either door', async t => {
  const { d, fence, home } = await linked();
  t.after(() => d.dispose());
  const read = (threadId: string) => answer(d, d.rpc('readThreadSuggestion', { threadId }));
  const readTool = (input: object, caller = 'thr_caller') => answer(d, d.tool('gtd_read_thread_suggestion', input, caller));
  assert.deepEqual(await read('thr_s'), { answer: null, logs: [] });
  assert.deepEqual(await readTool({}, 'thr_s'), { answer: null, logs: [] });
  d.suggest('thr_s', { kind: 'project', ...fence });
  const suggested = { answer: { ...fence, kind: 'project', title: 'Paint the fence' }, logs: [] };
  assert.deepEqual(await read('thr_s'), suggested);
  assert.deepEqual(await readTool({ threadId: 'thr_s' }), suggested);
  d.suggest('thr_gone', { kind: 'project', source, id: 'project-gone' });
  assert.deepEqual(await read('thr_gone'), { answer: null, logs: ['warn GTD thread_suggestion target_unavailable'] });
  assert.deepEqual(await readTool({ threadId: 'thr_gone' }), { answer: null, logs: ['warn GTD thread_suggestion target_unavailable'] });
  // A stored suggestion GTD cannot read.
  d.suggest('thr_bad', { kind: 'nope' as 'area', source, id: 'x' });
  assert.deepEqual(await readTool({ threadId: 'thr_bad' }), { answer: { isError: true, answer: 'Could not check the GTD suggestion. Refresh the thread and try again.' }, logs: [] });
  // The panel's method answers BB's error, which names only the field that failed.
  assert.match((await read('thr_bad')).answer.thrown, /"path": \[\n\s+"kind"/);

  const decide = (threadId: string, target: object, decision: string) =>
    answer(d, d.rpc('decideThreadSuggestion', { threadId, target, decision }));
  const decideTool = (input: object, caller = 'thr_caller') => answer(d, d.tool('gtd_decide_thread_suggestion', input, caller));
  const area = { kind: 'area', ...home }, project = { kind: 'project', ...fence };
  assert.deepEqual(await decide('thr_s', area, 'accept'), { answer: { thrown: 'This suggestion is no longer available. Refresh the thread.' }, logs: [] });
  assert.deepEqual(await decideTool({ threadId: 'thr_s', target: area, decision: 'accept' }),
    { answer: { isError: true, answer: 'Could not confirm the GTD suggestion decision. Refresh the thread before trying again.' }, logs: [] });
  assert.deepEqual(await decide('thr_s', project, 'accept'), { answer: null, logs: [] });
  assert.deepEqual(d.threads.threads.get('thr_s')?.project, fence);
  d.suggest('thr_t', area as never);
  assert.deepEqual(await decideTool({ target: area, decision: 'accept' }, 'thr_t'), { answer: 'GTD suggestion accepted.', logs: [] });
  assert.deepEqual(d.threads.threads.get('thr_t')?.area, home);
  d.suggest('thr_u', project as never);
  assert.deepEqual(await decide('thr_u', project, 'dismiss'), { answer: null, logs: [] });
  assert.deepEqual(await read('thr_u'), { answer: null, logs: [] });
  d.suggest('thr_v', project as never);
  assert.deepEqual(await decideTool({ target: project, decision: 'dismiss' }, 'thr_v'), { answer: 'GTD suggestion dismissed.', logs: [] });
  assert.equal(d.threads.threads.get('thr_v'), undefined);
});

test('a new linked thread is started once per request through either door', async t => {
  const { d, fence, home } = await linked();
  t.after(() => d.dispose());
  const rpc = (method: string, input: object, signal?: AbortSignal) => answer(d, d.rpc(method, { requestId: randomUUID(), ...input }, signal));
  const tool = (name: string, input: object) => answer(d, d.tool(name, { requestId: randomUUID(), ...input }));
  const started = (result: { answer: any; logs: string[] }, title: string, metadata: object) => {
    assert.match(result.answer.threadId, threadId);
    assert.deepEqual(result.logs, []);
    const spawned = d.threads.spawned.at(-1)!;
    assert.deepEqual([spawned.title, { ...spawned.pluginMetadata, creationRequest: 'request' }], [title, { ...metadata, creationRequest: 'request' }]);
  };
  const refused = { answer: { thrown: unconfirmedThread }, logs: ['warn GTD thread_create unconfirmed'] };
  started(await rpc('newThread', { ...fence, title: 'Talk' }), 'Talk', { project: fence });
  const requestId = randomUUID();
  const first = await rpc('newThread', { ...fence, requestId });
  started(first, 'Paint the fence', { project: fence });
  assert.deepEqual(await rpc('newThread', { ...fence, requestId }), first);
  assert.deepEqual(await rpc('newThread', { ...home, requestId }), refused);
  assert.deepEqual(await rpc('newThread', { source, id: 'project-gone' }), refused);
  started(await rpc('newAreaThread', home), 'Home', { area: home });
  assert.deepEqual(await rpc('newAreaThread', { source, id: 'area-gone' }), refused);
  started(await tool('gtd_create_project_thread', { ...fence, summary: 'Context' }), 'Paint the fence', { project: fence });
  assert.deepEqual(await tool('gtd_create_project_thread', { source, id: 'project-gone' }), { answer: { isError: true,
    answer: 'Thread creation was not confirmed. Inspect threads before another attempt; do not retry automatically or use a new requestId to bypass uncertainty.' },
    logs: ['warn GTD thread_create unconfirmed'] });

  // The panel's review always applies; the tool's applies only when asked, and answers a thread link.
  started(await rpc('startAreaRelationshipReview', home), 'Update relationships · Home', { area: home });
  const review = await tool('gtd_start_area_relationship_review', home);
  assert.deepEqual(review.answer.threadLink, `@thread:${review.answer.threadId}`);
  started({ ...review, answer: { threadId: review.answer.threadId } }, 'Review relationships · Home', { area: home });
  const update = await tool('gtd_start_area_relationship_review', { ...home, apply: true });
  started({ ...update, answer: { threadId: update.answer.threadId } }, 'Update relationships · Home', { area: home });
  assert.deepEqual(await rpc('startAreaRelationshipReview', { source, id: 'area-gone' }), refused);
  assert.deepEqual(await tool('gtd_start_area_relationship_review', { source, id: 'area-gone' }), { answer: { isError: true,
    answer: 'Area relationship review start was not confirmed. Inspect threads before attempting recovery with the same request ID.' },
    logs: ['warn GTD thread_create unconfirmed'] });

  assert.deepEqual(await rpc('newThread', fence, aborted()), refused);
  d.threads.failSpawn = true;
  assert.deepEqual(await rpc('newThread', fence), refused);
  assert.doesNotMatch(JSON.stringify(d.installation.host.harness.inspection.logEntries), /PRIVATE|Paint the fence/);
});

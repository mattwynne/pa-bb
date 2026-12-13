// What marking a Project Done does to its linked BB threads, through the panel's RPC method and the agent tool.
import test from 'node:test';
import assert from 'node:assert/strict';
import { doors, source } from './doors.ts';

const done = { state: 'done', message: 'Project marked Done in GTD and its linked threads were archived.', movedToDone: true };
const partial = { state: 'partial', message: 'Project marked Done in GTD. Check its linked threads before archiving again.', movedToDone: true };
const unconfirmed = 'warn GTD project_done thread_archive_unconfirmed';

async function linked() {
  let fence = '', gate = '';
  const d = await doors(i => {
    i.notes.set('Areas/Home.md', '## TODO\n\n');
    fence = i.project('Projects/Paint the fence.md');
    gate = i.project('Projects/Fix the gate.md');
  });
  return { d, fence: { source, id: fence }, gate: { source, id: gate } };
}
/** The answer, the log lines, the threads archived so far and the threads GTD asked BB to archive. */
const effects = async (d: Awaited<ReturnType<typeof linked>>['d'], call: Promise<any>) =>
  ({ answer: await call, logs: d.logs(), archived: d.threads.archived(), asked: d.threads.archiveCalls.splice(0) });

test('the panel\'s Done archives every thread linked to the Project, and what BB archives with each', async t => {
  const { d, fence, gate } = await linked();
  t.after(() => d.dispose());
  const markDone = () => effects(d, d.rpc('changeProject', { ...fence, change: { kind: 'done' } }));
  assert.deepEqual(await markDone(), { answer: done, logs: [], archived: [], asked: [] });
  await d.rpc('changeProject', { ...fence, change: { kind: 'reopen' } });
  d.threads.add(
    { id: 'thr_by_id', project: fence },
    // Linked by the path the Project had before GTD gave it an ID.
    { id: 'thr_by_path', project: { source, id: 'Projects/Paint the fence.md' } },
    // BB archives a thread with everything under it, whatever that is linked to.
    { id: 'thr_child', parentThreadId: 'thr_by_id', project: gate },
    { id: 'thr_fork', sourceThreadId: 'thr_by_path', visibility: 'hidden' },
    { id: 'thr_area', area: { source, id: 'Areas/Home.md' } },
    { id: 'thr_gate', project: gate },
    { id: 'thr_other_source', project: { source: 'other', id: fence.id } },
    { id: 'thr_archived', project: fence, archived: true },
  );
  await d.importLinks();
  d.threads.failArchive = true;
  // The Project is Done before any thread is archived; an archive that fails leaves it Done.
  assert.deepEqual(await markDone(), { answer: partial, logs: [unconfirmed], archived: ['thr_archived'], asked: ['thr_by_id'] });
  assert.equal((await d.tool('gtd_list_projects', { status: 'done' })).projects[0].id, fence.id);
  d.threads.failArchive = false;
  // Done again on a Project already Done archives what is left.
  assert.deepEqual(await markDone(), { answer: done, logs: [],
    archived: ['thr_archived', 'thr_by_id', 'thr_by_path', 'thr_child', 'thr_fork'], asked: ['thr_by_id', 'thr_by_path'] });
  d.threads.add({ id: 'thr_later', project: fence });
  await d.importLinks();
  assert.deepEqual((await markDone()).asked, ['thr_later']);
  // Until GTD has imported the links BB held (here a link it cannot read keeps the import waiting), nothing is archived and
  // the Project stays Done.
  d.threads.add({ id: 'thr_unreadable', project: { nonsense: true } }, { id: 'thr_last', project: fence });
  await d.importLinks();
  assert.deepEqual(await markDone(), { answer: partial, logs: [unconfirmed],
    archived: ['thr_archived', 'thr_by_id', 'thr_by_path', 'thr_child', 'thr_fork', 'thr_later'], asked: [] });
});

// Deliberate change (slice 11): an agent's Done archives linked threads too, as the panel's does, but never the calling thread
// or any thread whose archive would take the caller with it. Since Plan 077 a thread whose archive would stop a running turn is
// archived like any other.
const project = (id: string, status = 'done') => ({ id, title: 'Paint the fence', status, areaIds: [], deferUntil: null });
const agentDone = (id: string, threads: object) => ({ state: 'applied', project: project(id), ...threads });
const agent = (d: Awaited<ReturnType<typeof linked>>['d'], input: object, caller = 'thr_caller') => effects(d, d.tool('gtd_change_project', input, caller));

test('an agent\'s Done archives the threads linked to the Project and counts what BB archives with them', async t => {
  const { d, fence, gate } = await linked();
  t.after(() => d.dispose());
  assert.deepEqual(await agent(d, { ...fence, status: 'done' }),
    { answer: agentDone(fence.id, { threadsArchived: 0, callerThreadLeftOpen: false }), logs: [], archived: [], asked: [] });
  await d.tool('gtd_change_project', { ...fence, status: 'active' });
  d.threads.add(
    { id: 'thr_caller', status: 'active' },
    { id: 'thr_by_id', project: fence },
    { id: 'thr_by_path', project: { source, id: 'Projects/Paint the fence.md' } },
    { id: 'thr_child', parentThreadId: 'thr_by_id', project: gate },
    { id: 'thr_fork', sourceThreadId: 'thr_by_path', visibility: 'hidden' },
    { id: 'thr_gate', project: gate },
    { id: 'thr_other_source', project: { source: 'other', id: fence.id } },
  );
  await d.importLinks();
  d.threads.failArchive = true;
  assert.deepEqual(await agent(d, { ...fence, status: 'done' }),
    { answer: { state: 'applied', project: project(fence.id), threadArchive: 'unconfirmed' }, logs: [unconfirmed], archived: [], asked: ['thr_by_id'] });
  d.threads.failArchive = false;
  // Done again on a Project already Done archives what is left, as the panel's does.
  assert.deepEqual(await agent(d, { ...fence, status: 'done' }), { answer: { state: 'unchanged', project: project(fence.id),
    threadsArchived: 4, callerThreadLeftOpen: false }, logs: [],
    archived: ['thr_by_id', 'thr_by_path', 'thr_child', 'thr_fork'], asked: ['thr_by_id', 'thr_by_path'] });
});

test('an agent\'s Done leaves open the calling thread and what its archive would reach, and archives running turns', async t => {
  const caller = { id: 'thr_caller', status: 'active' } as const;
  const cases: [string, object[], [number, boolean], string[]][] = [
    ['the caller is linked', [{ ...caller, project: true }], [0, true], []],
    ['the caller is a child of a linked thread', [{ id: 'thr_parent', project: true }, { ...caller, parentThreadId: 'thr_parent', project: 'gate' }], [0, true], []],
    ['the caller is a grandchild', [{ id: 'thr_top', project: true }, { id: 'thr_mid', parentThreadId: 'thr_top' }, { ...caller, parentThreadId: 'thr_mid' }], [0, true], []],
    ['an archived hidden fork still connects the caller to a linked source', [{ id: 'thr_source', project: true },
      { id: 'thr_fork', sourceThreadId: 'thr_source', visibility: 'hidden', archived: true },
      { ...caller, lifecycleOwnerThreadId: 'thr_fork' }, { id: 'thr_other', project: true }], [1, true], ['thr_fork', 'thr_other']],
    ['a linked thread owns the caller\'s lifecycle', [{ id: 'thr_owner', project: true }, { ...caller, lifecycleOwnerThreadId: 'thr_owner' }], [0, true], []],
    ['the caller is a hidden fork', [{ id: 'thr_source', project: true }, { ...caller, sourceThreadId: 'thr_source', visibility: 'hidden' }], [0, true], []],
    // A visible fork is not archived with its source.
    ['the caller is a visible fork', [{ id: 'thr_source', project: true }, { ...caller, sourceThreadId: 'thr_source' }], [1, false], ['thr_source']],
    ['the caller\'s parent is running a turn', [{ id: 'thr_parent', status: 'active', project: true }, { ...caller, parentThreadId: 'thr_parent' }], [0, true], []],
    // Each archived, with what is under it (Plan 077).
    ['linked threads are running, queued, starting or stopping a turn, or have one under them', [caller,
      { id: 'thr_running', status: 'active', project: true }, { id: 'thr_pending', status: 'pending', project: true },
      { id: 'thr_starting', status: 'starting', project: true }, { id: 'thr_stopping', status: 'stopping', project: true },
      { id: 'thr_idle', project: true }, { id: 'thr_busy', status: 'active', parentThreadId: 'thr_idle' },
      { id: 'thr_done', project: true }, { id: 'thr_done_child', parentThreadId: 'thr_done' }, { id: 'thr_error', status: 'error', project: true }],
    [9, false], ['thr_busy', 'thr_done', 'thr_done_child', 'thr_error', 'thr_idle', 'thr_pending', 'thr_running', 'thr_starting', 'thr_stopping']],
    // Workflow workers are hidden and have no parent: a linked thread that owns one is archived with it, queued or stopping a turn.
    ['linked threads own hidden workers queued or stopping a turn', [caller,
      { id: 'thr_owner', project: true }, { id: 'thr_worker', status: 'pending', visibility: 'hidden', lifecycleOwnerThreadId: 'thr_owner' },
      { id: 'thr_owner2', project: true }, { id: 'thr_worker2', status: 'stopping', visibility: 'hidden', lifecycleOwnerThreadId: 'thr_owner2' },
      { id: 'thr_quiet', project: true }, { id: 'thr_worker3', visibility: 'hidden', lifecycleOwnerThreadId: 'thr_quiet' }],
    [6, false], ['thr_owner', 'thr_owner2', 'thr_quiet', 'thr_worker', 'thr_worker2', 'thr_worker3']],
  ];
  for (const [name, threads, [threadsArchived, callerThreadLeftOpen], archived] of cases) {
    const { d, fence, gate } = await linked();
    try {
      d.threads.add(...threads.map(({ project: to, ...thread }: any) => to ? { ...thread, project: to === 'gate' ? gate : fence } : thread));
      await d.importLinks();
      assert.deepEqual(await agent(d, { ...fence, status: 'done' }), { answer: agentDone(fence.id, { threadsArchived, callerThreadLeftOpen }),
        logs: [], archived, asked: archived.filter(id => (threads as any[]).find(t => t.id === id)?.project) }, name);
    } finally { await d.dispose(); }
  }
});

test('a replayed Done archives nothing once the Project is no longer Done', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  const requestId = '0190c9a8-1b2c-7d3e-8f40-123456789abf';
  assert.equal((await agent(d, { ...fence, status: 'done', requestId })).answer.threadsArchived, 0);
  await d.tool('gtd_change_project', { ...fence, status: 'active' });
  d.threads.add({ id: 'thr_by_id', project: fence });
  await d.importLinks();
  // The replay answers the stored outcome; the Project is active, so no thread is archived.
  assert.deepEqual(await agent(d, { ...fence, status: 'done', requestId }),
    { answer: { state: 'applied', project: project(fence.id) }, logs: [], archived: [], asked: [] });
  assert.equal((await d.tool('gtd_list_projects', { status: 'all' })).projects.find((p: { id: string }) => p.id === fence.id).status, 'active');
});

test('a linked thread under another linked thread is counted once', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_parent', project: fence }, { id: 'thr_child', parentThreadId: 'thr_parent', project: fence });
  await d.importLinks();
  d.threads.repeatArchived = true;
  // Done takes the threads in GTD's record order, newest first, then by ID, as BB lists open threads newest first.
  assert.deepEqual(await agent(d, { ...fence, status: 'done' }), { answer: agentDone(fence.id, { threadsArchived: 2,
    callerThreadLeftOpen: false }), logs: [], archived: ['thr_child', 'thr_parent'], asked: ['thr_child', 'thr_parent'] });
});

test('an agent\'s change that does not make the Project Done archives nothing', async t => {
  const { d, fence, gate } = await linked();
  d.threads.add({ id: 'thr_by_id', project: fence }, { id: 'thr_gate', project: gate });
  const nothing = async (input: object) => {
    const { answer, ...rest } = await agent(d, { ...fence, ...input });
    assert.deepEqual(rest, { logs: [], archived: [], asked: [] }, JSON.stringify(input));
    return answer.state;
  };
  assert.equal(await nothing({ name: 'Paint the old fence' }), 'applied');
  assert.equal(await nothing({ name: 'Paint the fence' }), 'applied');
  assert.equal(await nothing({ areaPaths: ['Areas/Home.md'] }), 'applied');
  assert.equal(await nothing({ areaPaths: [] }), 'applied');
  assert.equal(await nothing({ status: 'someday' }), 'applied');
  assert.equal(await nothing({ status: 'deferred' }), 'invalid');
  assert.equal(await nothing({ id: 'project-nope', status: 'done' }), 'not_found');
  const requestId = '0190c9a8-1b2c-7d3e-8f40-123456789abe';
  assert.equal(await nothing({ status: 'active', requestId }), 'applied');
  assert.equal(await nothing({ status: 'done', requestId }), 'conflict');
  assert.equal(await nothing({ id: gate.id, name: 'Paint the fence' }), 'exists');
  await d.dispose();
  // Before the import, a Done is refused before anything is read or archived.
  const before = await doors(i => { fence.id = i.project('Projects/Paint the fence.md'); }, {}, false);
  t.after(() => before.dispose());
  before.threads.add({ id: 'thr_by_id', project: fence });
  const { answer, ...rest } = await agent(before, { ...fence, status: 'done' });
  assert.deepEqual([answer.state, rest], ['blocked', { logs: [], archived: [], asked: [] }]);
});

test('no archive failure reaches the log or the answer in its own words', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_by_id', project: fence });
  d.threads.failArchive = true;
  await d.rpc('changeProject', { ...fence, change: { kind: 'done' } });
  assert.doesNotMatch(JSON.stringify(d.installation.host.harness.inspection.logEntries), /PRIVATE|Paint the fence/);
});

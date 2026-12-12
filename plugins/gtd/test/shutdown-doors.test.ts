// What each door of the Actions, plugin-request, Projects and thread-link subjects answers when it is called after GTD
// has begun to shut down, on synthetic data. Plan 046 recorded this as unpinned.
//
// A thread start holds one write open, so GTD's shutdown waits in its drain while the doors are called. As BB's test host
// does, an RPC call made then carries an aborted signal; a tool call carries its own.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { doors, source } from './doors.ts';

async function shutdownAnswers() {
  const d = await doors(i => {
    i.notes.set('Areas/Home.md', '## TODO\n\n- [ ] Sweep the porch\n');
    i.project('Projects/Fence.md', '## TODO\n\n- [ ] Paint the fence\n- [ ] Oil the gate\n', { area: 'Areas/Home.md' });
  }, { dependencies: { askActionThreadTitle: async () => '"Paint the fence"' } });
  const fence = (await d.tool('gtd_list_projects', { status: 'all' })).projects[0].id as string;
  const home = (await d.tool('gtd_list_areas', {})).areas[0].id as string;
  const P = { kind: 'project', source, id: fence };
  const { version } = await d.rpc('readNoteActions', P);
  // An undo token taken before shutdown, to use after it.
  const converted = await d.rpc('createProjectFromAction', { ...P, line: 2, version, name: 'Gate oiling' });
  assert.equal(converted.state, 'converted');
  const current = (await d.rpc('readNoteActions', P)).version;
  d.threads.add({ id: 'thr_one', project: { source, id: fence } });
  await d.importLinks();
  d.suggest('thr_one', { kind: 'area', source, id: home });
  // Two threads with no link: one suggested an Area GTD has, one a Project it does not.
  d.threads.add({ id: 'thr_two' }, { id: 'thr_gone' });
  d.suggest('thr_two', { kind: 'area', source, id: home });
  d.suggest('thr_gone', { kind: 'project', source, id: 'project-gone' });
  // Hold one write open, then begin shutdown.
  let release!: () => void, reached!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const arrived = new Promise<void>(resolve => { reached = resolve; });
  d.threads.onSpawn = async () => { reached(); await held; };
  const holding = d.rpc('newThread', { source, id: fence, requestId: randomUUID() });
  await arrived;
  d.threads.onSpawn = undefined;
  const disposing = d.dispose();
  await setImmediate();
  d.logs();
  const answers: Record<string, unknown> = {};
  const call = async (name: string, answer: Promise<unknown>) => {
    const value = await answer;
    const logs = d.logs();
    answers[name] = logs.length ? { answer: value, logs } : value;
  };
  const rpc = (method: string, input: unknown) => call(method, d.rpc(method, input));
  const plugin = (method: string, input: unknown) => call(method, d.plugin(method, input));
  const tool = (name: string, input: unknown) => call(name, d.tool(name, input));
  await plugin('listActions', P);
  // Actions.
  await rpc('readNoteActions', P);
  await rpc('changeNoteAction', { ...P, operationId: randomUUID(), change: { operation: 'add', text: 'Buy brushes' } });
  await rpc('suggestActionProjectName', { ...P, line: 1, version: current });
  await rpc('createProjectFromAction', { ...P, line: 1, version: current, name: 'Fence painting' });
  await rpc('undoActionProjectRemoval', { undoToken: converted.undoToken });
  await rpc('startActionThread', { ...P, requestId: randomUUID(), line: 1, version: current });
  await tool('gtd_list_actions', P);
  await tool('gtd_add_action', { ...P, text: 'Buy brushes' });
  await tool('gtd_edit_action', { ...P, line: 1, version: current, status: 'done' });
  await tool('gtd_delete_action', { ...P, line: 1, version: current });
  await tool('gtd_suggest_action_project_name', { ...P, line: 1, version: current });
  await tool('gtd_create_project_from_action', { ...P, line: 1, version: current, name: 'Fence painting' });
  await tool('gtd_restore_converted_action', { undoToken: converted.undoToken });
  await tool('gtd_start_action_thread', { ...P, requestId: randomUUID(), line: 1, version: current });
  // Projects and Areas.
  await rpc('changeProject', { source, id: fence, change: { kind: 'rename', name: 'Paint it' } });
  await rpc('createProject', { source, name: 'Wash the car', operationId: randomUUID() });
  await rpc('createProject', { source, areaId: home, name: 'Wash the dog', operationId: randomUUID() });
  await rpc('listProjects', {});
  await rpc('listAreas', {});
  await rpc('inventoryRevision', null);
  await rpc('resolveProjectReference', { source, id: fence });
  await rpc('resolveAreaReference', { source, id: home });
  await rpc('browseInventory', { includeAreas: true });
  await tool('gtd_change_project', { source, id: fence, status: 'someday' });
  await tool('gtd_defer_project', { source, id: fence, deferUntil: '2027-03-01' });
  await tool('gtd_create_project', { source, name: 'Wash the bus', operationId: '0190c9a8-1b2c-7d3e-8f40-123456789abc' });
  await tool('gtd_create_project_in_area', { source, id: home, name: 'Wash the van', operationId: '0190c9a8-1b2c-7d3e-8f40-123456789abd' });
  await tool('gtd_create_project_note', { source, id: 'Projects/Plant bulbs.md', text: '', operationId: noteOperation });
  await tool('gtd_prefix_project_emoji', { source, id: fence });
  await tool('gtd_rename_area', { source, id: home, newFilename: 'House.md' });
  await tool('gtd_browse_area_targets', {});
  await tool('gtd_list_projects', {});
  await tool('gtd_list_areas', {});
  await tool('gtd_resolve_detail_link', { kind: 'project', source, id: fence });
  // Thread links and thread starts.
  await rpc('readThreadLinks', { threadIds: ['thr_one'] });
  await rpc('associate', { threadId: 'thr_one', project: null });
  await tool('gtd_link_thread', { threadId: 'thr_one', project: null });
  await rpc('readThreadSuggestion', { threadId: 'thr_one' });
  await tool('gtd_read_thread_suggestion', { threadId: 'thr_one' });
  await call('readThreadSuggestion (unlinked)', d.rpc('readThreadSuggestion', { threadId: 'thr_two' }));
  await call('gtd_read_thread_suggestion (unlinked)', d.tool('gtd_read_thread_suggestion', { threadId: 'thr_two' }));
  await call('readThreadSuggestion (not checked)', d.rpc('readThreadSuggestion', { threadId: 'thr_gone' }));
  await call('gtd_read_thread_suggestion (not checked)', d.tool('gtd_read_thread_suggestion', { threadId: 'thr_gone' }));
  await rpc('decideThreadSuggestion', { threadId: 'thr_one', target: { kind: 'area', source, id: home }, decision: 'dismiss' });
  await tool('gtd_decide_thread_suggestion', { threadId: 'thr_one', target: { kind: 'area', source, id: home }, decision: 'dismiss' });
  await rpc('newThread', { source, id: fence, requestId: randomUUID() });
  await rpc('newAreaThread', { source, id: home, requestId: randomUUID() });
  await rpc('startAreaRelationshipReview', { source, id: home, requestId: randomUUID() });
  await tool('gtd_create_project_thread', { source, id: fence, requestId: randomUUID() });
  await tool('gtd_create_area_thread', { source, id: home, requestId: randomUUID() });
  await tool('gtd_start_area_relationship_review', { source, id: home, requestId: randomUUID() });
  // No door started a thread; the held start finishes, and shutdown with it.
  const spawned = d.threads.spawned.length;
  release();
  const finished = await holding;
  await disposing;
  return { answers, spawned, finished, ids: { fence, home } };
}

const cancelled = { thrown: 'GTD cancelled.' };
const stopping = (what: string, next: string) => `GTD is shutting down, so ${what}. ${next}`;
const noteOperation = '6f1e3a2b-2f8f-4b8e-9d42-8b0c7a521c05';
const actionStopped = 'GTD is shutting down, so the action was not changed. Try again once GTD is running.';
const workflow = 'Action workflow did not complete. Check the current state before retrying.';
const threadNotConfirmed = 'Thread creation was not confirmed. Inspect threads before another attempt; do not retry automatically or use a new requestId to bypass uncertainty.';

test('after shutdown begins, each door answers as it does today', async () => {
  const { answers, spawned, finished, ids: { fence, home } } = await shutdownAnswers();
  // The reads that still answer: their varying values masked.
  const { gtd_list_actions: listed, gtd_list_projects: projects, gtd_list_areas: areas, inventoryRevision, ...rest } = answers as Record<string, any>;
  assert.match(listed.version, /^[0-9a-f]{64}$/);
  assert.deepEqual(listed.actions.map(({ id, ...action }: { id: string }) => action), [{ line: 1, text: 'Paint the fence', status: 'todo', complete: false }]);
  assert.deepEqual([projects.coverage, projects.totalProjects, areas.coverage, areas.totalAreas], ['complete', 2, 'complete', 1]);
  assert.match(inventoryRevision, /^[0-9a-f-]{36}:\d+$/);
  assert.deepEqual(rest, {
    listActions: { thrown: 'Could not load this Project’s actions. Open it from the GTD list.' },
    // Actions.
    readNoteActions: { thrown: 'Could not load this Project’s actions. Open it from the GTD list.' },
    changeNoteAction: { outcome: 'not_saved', reason: 'unavailable' },
    suggestActionProjectName: { state: 'blocked' },
    createProjectFromAction: cancelled, undoActionProjectRemoval: cancelled, startActionThread: cancelled,
    // Refused before anything was done: the words say so.
    gtd_add_action: { isError: true, answer: actionStopped }, gtd_edit_action: { isError: true, answer: actionStopped },
    gtd_delete_action: { isError: true, answer: actionStopped },
    gtd_suggest_action_project_name: { state: 'blocked' },
    gtd_create_project_from_action: { isError: true, answer: workflow },
    // The undo window lives in this run of GTD only, so the words do not ask for another attempt.
    gtd_restore_converted_action: { isError: true, answer: stopping('the action was not restored',
      'Its undo ends when GTD stops; add the action again if it is still wanted.') },
    gtd_start_action_thread: { isError: true, answer: workflow },
    // Projects and Areas.
    changeProject: cancelled, createProject: cancelled,
    listProjects: { answer: cancelled, logs: ['warn GTD list cancelled'] },
    listAreas: { answer: cancelled, logs: ['warn GTD areas cancelled'] },
    resolveProjectReference: fence, resolveAreaReference: home, browseInventory: cancelled,
    // Refused before anything was done: the words say so, with no line.
    gtd_change_project: { isError: true, answer: stopping('the Project was not changed', 'Try again once GTD is running.') },
    gtd_defer_project: { isError: true, answer: stopping('the Project was not changed', 'Try again once GTD is running.') },
    // Refused before anything was done: nothing was created or renamed, and the words say so.
    gtd_create_project: { isError: true, answer: stopping('no Project was created', 'Try again once GTD is running, with the same operation ID 0190c9a8-1b2c-7d3e-8f40-123456789abc.') },
    gtd_create_project_in_area: { isError: true, answer: stopping('no Project was created', 'Try again once GTD is running, with the same operation ID 0190c9a8-1b2c-7d3e-8f40-123456789abd.') },
    gtd_create_project_note: { isError: true, answer: stopping('no Project was created from the note', `Try again once GTD is running, with the same operation ID ${noteOperation}.`) },
    gtd_prefix_project_emoji: { isError: true, answer: stopping('the Project was not renamed', 'List the project again once GTD is running before any repeat.') },
    gtd_rename_area: { answer: { isError: true, answer: 'The Area rename was not confirmed. List Areas before trying again with the same request ID.' },
      logs: ['warn GTD area_rename write_boundary refused'] },
    gtd_browse_area_targets: { isError: true, answer: stopping('nothing was browsed', 'Browse again once GTD is running.') },
    gtd_resolve_detail_link: { title: 'Fence', href: `/plugins/gtd/projects/${Buffer.from(JSON.stringify([source, fence])).toString('base64url')}` },
    // Thread links and thread starts.
    readThreadLinks: { thr_one: { project: { source, id: fence } } },
    associate: cancelled,
    gtd_link_thread: { isError: true, answer: 'Association was not confirmed. Refresh the GTD list and inspect the thread before another change; do not retry automatically. Its coding environment was not moved.' },
    // thr_one is linked to Fence, so it truthfully has no suggestion, shutting down or not.
    readThreadSuggestion: null, gtd_read_thread_suggestion: null,
    // GTD's record still answers an unlinked thread's suggestion.
    'readThreadSuggestion (unlinked)': { source, id: home, kind: 'area', title: 'Home' },
    'gtd_read_thread_suggestion (unlinked)': { source, id: home, kind: 'area', title: 'Home' },
    // A suggestion GTD could not check while shutting down is never answered as none.
    'readThreadSuggestion (not checked)': cancelled,
    'gtd_read_thread_suggestion (not checked)': { isError: true, answer: 'Could not check the GTD suggestion. Refresh the thread and try again.' },
    decideThreadSuggestion: cancelled,
    gtd_decide_thread_suggestion: { isError: true, answer: 'Could not confirm the GTD suggestion decision. Refresh the thread before trying again.' },
    newThread: cancelled, newAreaThread: cancelled, startAreaRelationshipReview: cancelled,
    gtd_create_project_thread: { isError: true, answer: threadNotConfirmed },
    gtd_create_area_thread: { isError: true, answer: threadNotConfirmed },
    gtd_start_area_relationship_review: { isError: true, answer: 'Area relationship review start was not confirmed. Inspect threads before attempting recovery with the same request ID.' },
  });
  assert.equal(spawned, 0);
  assert.match(finished.threadId, /^thread-/);
});

type Ids = { fence: string; home: string; version: string };
/**
 * A call admitted before shutdown began, then cut short by it, answers as it did before plan 066: it has done something,
 * so it never says that nothing was done. `start` makes the call and says when it is waiting mid-way, on the emoji helper
 * (which waits until GTD's lifetime ends, as a model call does) or on BB.
 */
async function admittedThenStopped(start: (d: Awaited<ReturnType<typeof doors>>, ids: Ids, helper: Promise<void>) =>
  { answer: Promise<unknown>; midway: Promise<void> }) {
  let reached!: () => void;
  const helper = new Promise<void>(resolve => { reached = resolve; });
  const chooseEmoji = (_title: string, signal: AbortSignal) => new Promise<string>((_, reject) => {
    reached();
    signal.addEventListener('abort', () => reject(new Error('PRIVATE_HELPER_SENTINEL')), { once: true });
  });
  const d = await doors(i => {
    i.notes.set('Areas/Home.md', '## TODO\n\n');
    i.project('Projects/Fence.md', '## TODO\n\n- [ ] Paint the fence\n', { area: 'Areas/Home.md' });
  }, { dependencies: { chooseEmoji } });
  const fence = (await d.tool('gtd_list_projects', { status: 'all' })).projects[0].id as string;
  const home = (await d.tool('gtd_list_areas', {})).areas[0].id as string;
  const { version } = await d.rpc('readNoteActions', { kind: 'project', source, id: fence });
  d.threads.add({ id: 'thr_linked', project: { source, id: fence } });
  await d.importLinks();
  const { answer, midway } = start(d, { fence, home, version }, helper);
  await midway;
  const disposing = d.dispose();
  const value = await answer;
  await disposing;
  return { value, logs: d.logs() };
}

test('a call admitted before shutdown began and cut short by it keeps the answer it gave before', async () => {
  const operationId = '0190c9a8-1b2c-7d3e-8f40-123456789abe';
  const masked = ({ value, logs }: { value: unknown; logs: string[] }) => ({ value: { ...value as object, id: 'ID' }, logs });
  // Create: the Project is in GTD; only its emoji is cut short.
  const create = await admittedThenStopped((d, _, helper) => ({ answer: d.tool('gtd_create_project', { source, name: 'Wash the bus', operationId }), midway: helper }));
  assert.match((create.value as { id: string }).id, /^project-/);
  assert.deepEqual(masked(create), { value: { state: 'created', id: 'ID', operationId }, logs: ['warn GTD project_emoji model unavailable'] });
  // Rename by emoji: the helper is cut short and nothing is renamed, as when the helper fails.
  const prefix = await admittedThenStopped((d, { fence }, helper) => ({ answer: d.tool('gtd_prefix_project_emoji', { source, id: fence }), midway: helper }));
  assert.deepEqual(masked(prefix), { value: { state: 'unavailable', id: 'ID', message: 'The Haiku helper is unavailable.' },
    logs: ['warn GTD project_emoji model unavailable'] });
  // An Action made a Project: converted, with its undo, its emoji cut short.
  const convert = await admittedThenStopped((d, { fence, version }, helper) => ({ answer: d.tool('gtd_create_project_from_action',
    { kind: 'project', source, id: fence, line: 1, version, name: 'Fence painting' }), midway: helper }));
  assert.deepEqual({ ...masked(convert), value: { ...masked(convert).value, undoToken: (convert.value as { undoToken: string }).undoToken } },
    { value: { state: 'converted', id: 'ID', undoToken: (convert.value as { undoToken: string }).undoToken }, logs: ['warn GTD project_emoji model unavailable'] });
  // Change: a Project marked Done whose thread archive BB does not confirm once shutdown begins: the archive is unconfirmed.
  const change = await admittedThenStopped((d, { fence }) => {
    let reached!: () => void, release!: () => void;
    const midway = new Promise<void>(resolve => { reached = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    d.threads.beforeArchive = async () => { reached(); await held; d.threads.failArchive = true; };
    // BB answers once shutdown has begun, without confirming the archive.
    void midway.then(() => setImmediate()).then(release);
    return { answer: d.tool('gtd_change_project', { source, id: fence, status: 'done' }), midway };
  });
  const { project, ...changed } = change.value as { project: { status: string } };
  assert.deepEqual([changed, project.status, change.logs], [{ state: 'applied', threadArchive: 'unconfirmed' }, 'done',
    ['warn GTD project_done thread_archive_unconfirmed']]);
});

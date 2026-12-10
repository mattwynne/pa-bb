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
  const P = { kind: 'project', source, id: fence }, A = { kind: 'area', source, id: home };
  const { version } = await d.rpc('readNoteActions', P);
  const areaVersion = (await d.rpc('readNoteActions', A)).version;
  // An undo token and a plugin request taken before shutdown, to use after it.
  const converted = await d.rpc('createProjectFromAction', { ...P, line: 2, version, name: 'Gate oiling' });
  assert.equal(converted.state, 'converted');
  const current = (await d.rpc('readNoteActions', P)).version;
  const accepted = { requestId: randomUUID(), target: P, text: 'Buy paint' };
  assert.equal(await d.plugin('addAction', accepted), 'accepted');
  d.threads.add({ id: 'thr_one', project: { source, id: fence } });
  d.suggest('thr_one', { kind: 'area', source, id: home });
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
  // Plugin requests.
  await plugin('requestProjectCreation', { requestId: randomUUID(), area: { source, id: home }, projectId: 'Projects/Club.md', name: 'Club' });
  await plugin('addAction', { requestId: randomUUID(), target: P, text: 'Buy brushes' });
  await plugin('changeAction', { requestId: randomUUID(), action: { target: P, text: 'Paint the fence' }, status: 'done' });
  await plugin('mutationOutcome', { requestId: accepted.requestId });
  await plugin('mutationCommitState', { requestId: accepted.requestId });
  await plugin('listActions', P);
  // Actions.
  await rpc('readNoteActions', P);
  await rpc('readAreaActions', { source, id: home });
  await rpc('changeNoteAction', { ...P, operationId: randomUUID(), change: { operation: 'add', text: 'Buy brushes' } });
  await rpc('changeAreaAction', { source, id: home, operationId: randomUUID(), change: { operation: 'edit', line: 1, version: areaVersion, status: 'done' } });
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
  await tool('gtd_create_project_note', { source, id: 'Projects/Plant bulbs.md', text: '', operationId: randomUUID() });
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
const evidence = 'Evidence unavailable or changed. Inspect the Project and its notes before any further write.';
const toolWrite = 'Could not prepare the action change. Check the GTD reference and the TODO section in Obsidian.';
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
    // Plugin requests: the three requests are refused by write admission before they are considered; reads answer.
    requestProjectCreation: cancelled, addAction: cancelled, changeAction: cancelled,
    mutationOutcome: 'pending', mutationCommitState: 'not_found',
    listActions: { thrown: 'Could not load this Project’s actions. Open it from the GTD list.' },
    // Actions.
    readNoteActions: { thrown: 'Could not load this Project’s actions. Open it from the GTD list.' },
    readAreaActions: { thrown: 'Could not load actions. Check the Area note in Obsidian.' },
    changeNoteAction: { outcome: 'not_saved', reason: 'unavailable' },
    changeAreaAction: { outcome: 'not_saved', reason: 'unavailable' },
    suggestActionProjectName: { state: 'blocked' },
    createProjectFromAction: cancelled, undoActionProjectRemoval: cancelled, startActionThread: cancelled,
    gtd_add_action: { isError: true, answer: toolWrite }, gtd_edit_action: { isError: true, answer: toolWrite },
    gtd_delete_action: { isError: true, answer: toolWrite },
    gtd_suggest_action_project_name: { state: 'blocked' },
    gtd_create_project_from_action: { isError: true, answer: workflow },
    gtd_restore_converted_action: { isError: true, answer: workflow },
    gtd_start_action_thread: { isError: true, answer: workflow },
    // Projects and Areas.
    changeProject: cancelled, createProject: cancelled,
    listProjects: { answer: cancelled, logs: ['warn GTD list cancelled'] },
    listAreas: { answer: cancelled, logs: ['warn GTD areas cancelled'] },
    resolveProjectReference: fence, resolveAreaReference: home, browseInventory: cancelled,
    gtd_change_project: { answer: { isError: true, answer: evidence }, logs: ['warn GTD project_change not_confirmed'] },
    gtd_defer_project: { answer: { isError: true, answer: evidence }, logs: ['warn GTD project_defer not_confirmed'] },
    // These four tools throw instead of answering their refusal: the caller sees the error itself.
    gtd_create_project: cancelled, gtd_create_project_in_area: cancelled, gtd_create_project_note: cancelled, gtd_prefix_project_emoji: cancelled,
    gtd_rename_area: { answer: { isError: true, answer: 'The Area rename was not confirmed. List Areas before trying again with the same request ID.' },
      logs: ['warn GTD area_rename write_boundary refused'] },
    gtd_browse_area_targets: { answer: { isError: true, answer: evidence }, logs: ['warn GTD project_change not_confirmed'] },
    gtd_resolve_detail_link: { title: 'Fence', href: `/plugins/gtd/projects/${Buffer.from(JSON.stringify([source, fence])).toString('base64url')}` },
    // Thread links and thread starts.
    readThreadLinks: { thr_one: { project: { source, id: fence } } },
    associate: cancelled,
    gtd_link_thread: { isError: true, answer: 'Association was not confirmed. Refresh the GTD list and inspect the thread before another change; do not retry automatically. Its coding environment was not moved.' },
    readThreadSuggestion: null, gtd_read_thread_suggestion: null,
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

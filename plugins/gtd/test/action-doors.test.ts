// Every answer the Actions front doors give, through the registered RPC method or tool, on synthetic data: success,
// each refusal, the exact words, the shape and the log lines. listActions is also a contract: Inbox Zero reads it.
//
// GTD's timers and clock are stopped once the catalog is imported, so the projection's log lines do not interleave
// with the doors' and the conversion's undo window can be measured exactly.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { aborted, doors, source, type Doors } from './doors.ts';

const hash = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const uuidv7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const projectId = /^project-[0-9a-f-]{36}$/;
const projectRead = 'Could not load this Project’s actions. Open it from the GTD list.';
const areaRead = 'Could not load actions. Check the Area note in Obsidian.';
const toolRead = 'Could not read the TODO section. Check the GTD reference and the note in Obsidian.';
const toolWrite = 'Could not prepare the action change. Check the GTD reference and the TODO section in Obsidian.';
const workflow = 'Action workflow did not complete. Check the current state before retrying.';
const notConfirmed = 'Thread creation was not confirmed. Inspect threads before another attempt; do not retry automatically.';
const emojiUnavailable = 'warn GTD project_emoji model unavailable';

/** Calls a door and returns its answer with the log lines it wrote. */
const answer = async (d: Doors, call: Promise<any>) => ({ answer: await call, logs: d.logs() });
/** Replace each value that varies between runs with its name, after checking its form. */
function masked(value: any, forms: Record<string, RegExp>): any {
  if (Array.isArray(value)) return value.map(item => masked(item, forms));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    // An Action's ID is a UUID; a Project's ID, as in notUpdated, is not masked.
    if (key === 'id' && typeof item === 'string' && item.startsWith('project-')) return [key, item];
    if (forms[key] && typeof item === 'string') { assert.match(item, forms[key], key); return [key, key]; }
    return [key, masked(item, forms)];
  }));
}
const varying = { version: hash, id: uuid, completionVersion: hash, operationId: uuidv7, undoToken: uuid, threadId: /^thread-/ };
const plain = <T extends { answer: any }>(result: T) => ({ ...result, answer: masked(result.answer, varying) });
/** A conversion's answer with its new Project's ID and undo token masked. */
const converted = <T extends { answer: any }>(result: T) => {
  assert.match(result.answer.id, projectId);
  return { ...result, answer: { ...masked({ ...result.answer, id: undefined }, varying), id: 'id' } };
};

const fenceTodo = '## TODO\n\n- [ ] Paint the fence\n- [/] Buy paint\n  - [ ] Choose a colour\n- [x] Measure the fence\n';
async function catalog(t: TestContext, options: Parameters<typeof doors>[1] = {}, imported = true) {
  const d = await doors(i => {
    i.notes.set('Areas/Home.md', '## TODO\n\n- [ ] Sweep the porch\n');
    i.notes.set('Areas/Work.md', '## TODO\n\n');
    i.project('Projects/Fence.md', fenceTodo, { area: 'Areas/Home.md' });
  }, { dependencies: { askActionThreadTitle: async () => '"Paint the fence"' }, ...options }, imported);
  t.after(() => d.dispose());
  if (!imported) return { d, fence: undefined as never, home: undefined as never };
  const fence = (await d.tool('gtd_list_projects', { status: 'all' })).projects[0].id as string;
  const home = (await d.tool('gtd_list_areas', {})).areas.find((area: { title: string }) => area.title === 'Home').id as string;
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  d.logs();
  return { d, fence, home };
}
const row = (line: number, text: string, status = 'todo') => ({ id: 'id', line, text, status, complete: status === 'done' });
const fenceRows = [row(1, 'Paint the fence'), row(2, 'Buy paint', 'in_progress'), row(3, 'Choose a colour'), row(4, 'Measure the fence', 'done')];

test('the Action reads answer the list, its version and the words each door uses when it cannot', async t => {
  const { d, fence, home } = await catalog(t);
  const P = { kind: 'project', source, id: fence }, A = { kind: 'area', source, id: home };
  const rpc = (method: string, input: unknown, signal?: AbortSignal) => answer(d, d.rpc(method, input, signal));
  const read = (actions: unknown[]) => ({ answer: { version: 'version', actions }, logs: [] });
  assert.deepEqual(plain(await rpc('readNoteActions', P)), read(fenceRows));
  assert.deepEqual(plain(await rpc('readNoteActions', A)), read([row(1, 'Sweep the porch')]));
  assert.deepEqual(plain(await rpc('readAreaActions', { source, id: home })), read([row(1, 'Sweep the porch')]));
  // An Area by its note path, a Project by its note path.
  assert.deepEqual(plain(await rpc('readNoteActions', { ...A, id: 'Areas/Home.md' })), read([row(1, 'Sweep the porch')]));
  assert.deepEqual(plain(await rpc('readNoteActions', { ...P, id: 'Projects/Fence.md' })), read(fenceRows));
  // The tool lists the same rows, with each row's ID after its other fields.
  const listed = await answer(d, d.tool('gtd_list_actions', P));
  assert.deepEqual(plain(listed), read(fenceRows.map(({ id, ...rest }) => ({ ...rest, id }))));
  assert.deepEqual(Object.keys(listed.answer.actions[0]), ['line', 'text', 'status', 'complete', 'id']);
  // Inbox Zero's read: words and states only.
  assert.deepEqual(await answer(d, d.plugin('listActions', P)), { answer: [{ text: 'Paint the fence', status: 'todo' }, { text: 'Buy paint', status: 'in_progress' },
    { text: 'Choose a colour', status: 'todo' }, { text: 'Measure the fence', status: 'done' }], logs: [] });
  // What GTD does not have: each door's words and one log line.
  const missing = ['warn GTD actions_read invalid_source'];
  assert.deepEqual(await rpc('readNoteActions', { ...P, id: 'project-nope' }), { answer: { thrown: projectRead }, logs: missing });
  assert.deepEqual(await rpc('readNoteActions', { ...A, id: 'area-nope' }), { answer: { thrown: areaRead }, logs: missing });
  assert.deepEqual(await rpc('readAreaActions', { source, id: 'area-nope' }), { answer: { thrown: areaRead }, logs: missing });
  assert.deepEqual(await rpc('readNoteActions', { ...P, source: 'other' }), { answer: { thrown: projectRead }, logs: missing });
  assert.deepEqual(await answer(d, d.plugin('listActions', { ...P, id: 'project-nope' })), { answer: { thrown: projectRead }, logs: missing });
  assert.deepEqual(await answer(d, d.plugin('listActions', { ...A, id: 'area-nope' })), { answer: { thrown: areaRead }, logs: missing });
  assert.deepEqual(await answer(d, d.tool('gtd_list_actions', { ...P, id: 'project-nope' })), { answer: { isError: true, answer: toolRead }, logs: missing });
  // A cancelled read logs nothing.
  assert.deepEqual(await rpc('readNoteActions', P, aborted()), { answer: { thrown: projectRead }, logs: [] });
  assert.deepEqual(await rpc('readNoteActions', A, aborted()), { answer: { thrown: areaRead }, logs: [] });
  assert.deepEqual(await answer(d, d.tool('gtd_list_actions', P, 'thr_caller', aborted())), { answer: { isError: true, answer: toolRead }, logs: [] });
});

test('the panel read says when Obsidian does not show the list; the tool does not', async t => {
  const { d, fence } = await catalog(t);
  const P = { kind: 'project', source, id: fence };
  // Someone renames the TODO heading in Obsidian; the audit holds the list.
  d.installation.notes.set('Projects/Fence.md', d.installation.notes.get('Projects/Fence.md')!.replace('## TODO\n', '## Tasks\n'));
  await d.installation.host.harness.behavior.runSchedule('production-action-delivery');
  d.logs();
  const read = await answer(d, d.rpc('readNoteActions', P));
  assert.deepEqual(plain(read), { answer: { version: 'version', actions: fenceRows, notUpdated: { id: fence, reason: 'heading_missing' } }, logs: [] });
  const listed = await answer(d, d.tool('gtd_list_actions', P));
  assert.deepEqual(Object.keys(listed.answer), ['version', 'actions']);
  assert.deepEqual(await answer(d, d.plugin('listActions', P)), { answer: fenceRows.map(({ text, status }) => ({ text, status })), logs: [] });
});

test('changeNoteAction answers what the panel shows for each change', async t => {
  const { d, fence, home } = await catalog(t);
  const P = { kind: 'project', source, id: fence }, A = { kind: 'area', source, id: home };
  /** The current version, and the line of the Action with these words. */
  const at = async (text: string, target: object = P) => {
    const { version, actions } = await d.rpc('readNoteActions', target);
    return { version, line: actions.find((action: { text: string }) => action.text === text)?.line ?? 99 };
  };
  const change = async (input: object, target: object = P, signal?: AbortSignal) =>
    plain(await answer(d, d.rpc('changeNoteAction', { ...target, operationId: randomUUID(), ...input }, signal)));
  const saved = { answer: { outcome: 'saved_in_gtd' }, logs: [] };
  const notSaved = (reason?: string) => ({ answer: { outcome: 'not_saved', ...(reason && { reason }) }, logs: [] });
  assert.deepEqual(await change({ change: { operation: 'add', text: 'Buy brushes', contexts: ['Errands'] } }), saved);
  assert.deepEqual(await change({ change: { operation: 'edit', ...await at('Paint the fence'), text: 'Paint the whole fence' } }), saved);
  assert.deepEqual(await change({ change: { operation: 'edit', ...await at('Buy brushes [[Contexts/Errands]]'), contexts: [] } }), saved);
  // Completing an open Action offers undo; the previous status is named only when it was in progress.
  assert.deepEqual(await change({ change: { operation: 'edit', ...await at('Paint the whole fence'), status: 'done' } }),
    { answer: { outcome: 'saved_in_gtd', completionVersion: 'completionVersion' }, logs: [] });
  const progress = await d.rpc('changeNoteAction', { ...P, operationId: randomUUID(), change: { operation: 'edit', ...await at('Buy paint'), complete: true } });
  assert.deepEqual(masked(progress, varying), { outcome: 'saved_in_gtd', completionVersion: 'completionVersion', previousStatus: 'in_progress' });
  const { line } = await at('Buy paint');
  assert.deepEqual(await change({ change: { operation: 'undoCompletion', line, sectionVersion: progress.completionVersion, previousStatus: 'in_progress' } }), saved);
  // Undo again, after the list changed: changed.
  assert.deepEqual(await change({ change: { operation: 'undoCompletion', line, sectionVersion: progress.completionVersion } }), notSaved('changed'));
  // Completing a done Action again is unchanged and offers no undo.
  assert.deepEqual(await change({ change: { operation: 'edit', ...await at('Measure the fence'), status: 'done' } }), { answer: { outcome: 'unchanged' }, logs: [] });
  assert.deepEqual(await change({ change: { operation: 'edit', line: 1, version: '0'.repeat(64), status: 'done' } }), notSaved('changed'));
  assert.deepEqual(await change({ change: { operation: 'edit', ...await at('No such action'), status: 'done' } }), notSaved('missing_action'));
  // The same operation ID: the first outcome; with a different change: changed.
  const operationId = randomUUID();
  const first = { change: { operation: 'add', text: 'Wash the brushes' }, operationId };
  assert.deepEqual(await change(first), saved);
  assert.deepEqual(await change(first), saved);
  assert.deepEqual(await change({ ...first, change: { operation: 'add', text: 'Dry the brushes' } }), notSaved('changed'));
  // Area Actions, by the same method.
  assert.deepEqual(await change({ change: { operation: 'edit', ...await at('Sweep the porch', A), status: 'done' } }, A),
    { answer: { outcome: 'saved_in_gtd', completionVersion: 'completionVersion' }, logs: [] });
  // Not GTD's, another vault, a cancelled call: unavailable, and nothing logged.
  assert.deepEqual(await change({ change: { operation: 'add', text: 'X' } }, { ...P, id: 'project-nope' }), notSaved('unavailable'));
  assert.deepEqual(await change({ change: { operation: 'add', text: 'X' } }, { ...A, id: 'area-nope' }), notSaved('unavailable'));
  assert.deepEqual(await change({ change: { operation: 'add', text: 'X' } }, { ...P, source: 'other' }), notSaved('unavailable'));
  assert.deepEqual(await change({ change: { operation: 'add', text: 'X' } }, P, aborted()), notSaved('unavailable'));
  assert.deepEqual((await d.rpc('readNoteActions', P)).actions.map(({ text, status }: { text: string; status: string }) => `${status}:${text}`), [
    'todo:Wash the brushes', 'todo:Buy brushes', 'done:Paint the whole fence', 'in_progress:Buy paint', 'todo:Choose a colour', 'done:Measure the fence']);
});

test('changeNoteAction words a nested delete as unavailable; the tool names it', async t => {
  const { d, fence } = await catalog(t);
  const P = { kind: 'project', source, id: fence };
  const { version } = await d.rpc('readNoteActions', P);
  assert.deepEqual(await answer(d, d.rpc('changeNoteAction', { ...P, operationId: randomUUID(), change: { operation: 'delete', line: 2, version } })),
    { answer: { thrown: 'rpc input validation failed' }, logs: [] });
  assert.deepEqual(plain(await answer(d, d.tool('gtd_delete_action', { ...P, line: 2, version }))),
    { answer: { outcome: 'not_saved', operationId: 'operationId', reason: 'nested_actions' }, logs: [] });
});

test('changeAreaAction answers an Area change without an undo', async t => {
  const { d, home } = await catalog(t);
  const A = { kind: 'area', source, id: home };
  const change = async (input: object, ref: object = { source, id: home }) =>
    answer(d, d.rpc('changeAreaAction', { ...ref, operationId: randomUUID(), ...input }));
  const { version } = await d.rpc('readNoteActions', A);
  assert.deepEqual(await change({ change: { operation: 'edit', line: 1, version, status: 'done' } }), { answer: { outcome: 'saved_in_gtd' }, logs: [] });
  assert.deepEqual(await change({ change: { operation: 'add', text: 'Rake the leaves' } }), { answer: { outcome: 'saved_in_gtd' }, logs: [] });
  assert.deepEqual(await change({ change: { operation: 'edit', line: 1, version, status: 'todo' } }), { answer: { outcome: 'not_saved', reason: 'changed' }, logs: [] });
  assert.deepEqual(await change({ change: { operation: 'add', text: 'X' } }, { source, id: 'area-nope' }), { answer: { outcome: 'not_saved', reason: 'unavailable' }, logs: [] });
  // The same Area completion through changeNoteAction offers its undo; an in-progress Action names its earlier status.
  const note = async (input: object) => answer(d, d.rpc('changeNoteAction', { ...A, operationId: randomUUID(), ...input }));
  const fresh = await d.rpc('readNoteActions', A);
  const open = fresh.actions.find((action: { text: string }) => action.text === 'Rake the leaves').line;
  const done = await note({ change: { operation: 'edit', line: open, version: fresh.version, status: 'done' } });
  assert.match(done.answer.completionVersion, /^[a-f0-9]{64}$/);
  assert.deepEqual({ ...done, answer: { ...done.answer, completionVersion: 'v' } }, { answer: { outcome: 'saved_in_gtd', completionVersion: 'v' }, logs: [] });
  assert.deepEqual(await note({ change: { operation: 'add', text: 'Wash the windows' } }), { answer: { outcome: 'saved_in_gtd' }, logs: [] });
  const started = await d.rpc('readNoteActions', A);
  const next = started.actions.find((action: { text: string }) => action.text === 'Wash the windows').line;
  assert.deepEqual(await note({ change: { operation: 'edit', line: next, version: started.version, status: 'in_progress' } }), { answer: { outcome: 'saved_in_gtd' }, logs: [] });
  const progressing = await d.rpc('readNoteActions', A);
  const finished = await note({ change: { operation: 'edit', line: next, version: progressing.version, status: 'done' } });
  assert.deepEqual({ ...finished, answer: { ...finished.answer, completionVersion: 'v' } },
    { answer: { outcome: 'saved_in_gtd', completionVersion: 'v', previousStatus: 'in_progress' }, logs: [] });
});

test('the Action tools answer each outcome with its operation ID', async t => {
  const { d, fence, home } = await catalog(t);
  const P = { kind: 'project', source, id: fence }, A = { kind: 'area', source, id: home };
  const at = async (text: string) => {
    const { version, actions } = await d.tool('gtd_list_actions', P);
    return { version, line: actions.find((action: { text: string }) => action.text === text)?.line ?? 99 };
  };
  const tool = async (name: string, input: object, signal?: AbortSignal) => plain(await answer(d, d.tool(name, input, 'thr_caller', signal)));
  const outcome = (value: string, reason?: string) => ({ answer: { outcome: value, operationId: 'operationId', ...(reason && { reason }) }, logs: [] });
  assert.deepEqual(await tool('gtd_add_action', { ...P, text: 'Buy brushes', contexts: ['Errands'] }), outcome('saved_in_gtd'));
  assert.deepEqual(await tool('gtd_edit_action', { ...P, ...await at('Paint the fence'), status: 'in_progress' }), outcome('saved_in_gtd'));
  assert.deepEqual(await tool('gtd_edit_action', { ...P, ...await at('Paint the fence'), status: 'in_progress' }), outcome('unchanged'));
  assert.deepEqual(await tool('gtd_edit_action', { ...P, line: 1, version: '0'.repeat(64), status: 'done' }), outcome('not_saved', 'changed'));
  assert.deepEqual(await tool('gtd_edit_action', { ...P, ...await at('No such action'), status: 'done' }), outcome('not_saved', 'missing_action'));
  assert.deepEqual(await tool('gtd_delete_action', { ...P, ...await at('Buy paint') }), outcome('not_saved', 'nested_actions'));
  assert.deepEqual(await tool('gtd_delete_action', { ...P, ...await at('Measure the fence') }), outcome('saved_in_gtd'));
  assert.deepEqual(await tool('gtd_add_action', { ...A, text: 'Rake the leaves' }), outcome('saved_in_gtd'));
  assert.deepEqual(await tool('gtd_add_action', { ...P, id: 'project-nope', text: 'X' }), outcome('not_saved', 'unavailable'));
  // The operation ID the caller supplies is the one answered; repeating it answers the first outcome.
  const operationId = '0190c9a8-1b2c-7d3e-8f40-123456789abc';
  assert.deepEqual(await answer(d, d.tool('gtd_add_action', { ...P, text: 'Wash the brushes', operationId })),
    { answer: { outcome: 'saved_in_gtd', operationId }, logs: [] });
  assert.deepEqual(await answer(d, d.tool('gtd_add_action', { ...P, text: 'Wash the brushes', operationId })),
    { answer: { outcome: 'saved_in_gtd', operationId }, logs: [] });
  assert.deepEqual(await answer(d, d.tool('gtd_add_action', { ...P, text: 'Dry the brushes', operationId })),
    { answer: { outcome: 'not_saved', operationId, reason: 'changed' }, logs: [] });
  // A cancelled call is refused with the tool's words.
  assert.deepEqual(await tool('gtd_add_action', { ...P, text: 'X' }, aborted()), { answer: { isError: true, answer: toolWrite }, logs: [] });
  assert.deepEqual((await d.tool('gtd_list_actions', P)).actions.map(({ text, status }: { text: string; status: string }) => `${status}:${text}`), [
    'todo:Wash the brushes', 'todo:Buy brushes [[Contexts/Errands]]', 'in_progress:Paint the fence', 'in_progress:Buy paint', 'todo:Choose a colour']);
});

test('suggestActionProjectName answers the same from the panel and the tool', async t => {
  const { d, fence } = await catalog(t);
  const P = { kind: 'project', source, id: fence };
  const doors = [
    (input: object, signal?: AbortSignal) => answer(d, d.rpc('suggestActionProjectName', input, signal)),
    (input: object, signal?: AbortSignal) => answer(d, d.tool('gtd_suggest_action_project_name', input, 'thr_caller', signal)),
  ];
  for (const suggest of doors) {
    const { version } = await d.rpc('readNoteActions', P);
    d.threads.helperOutput = undefined;
    assert.deepEqual(await suggest({ ...P, line: 1, version }), { answer: { state: 'name_unavailable' }, logs: ['warn GTD action_project_name unavailable'] });
    d.threads.helperOutput = '{"name":"Fence painting"}';
    assert.deepEqual(await suggest({ ...P, line: 1, version }), { answer: { state: 'suggested', name: 'Fence painting' }, logs: [] });
    d.threads.helperOutput = '```json\n{"name":"Fence painting"}\n```';
    assert.deepEqual(await suggest({ ...P, line: 1, version }), { answer: { state: 'suggested', name: 'Fence painting' }, logs: [] });
    d.threads.helperOutput = '{"name":"a/b"}';
    assert.deepEqual(await suggest({ ...P, line: 1, version }), { answer: { state: 'name_unavailable' }, logs: ['warn GTD action_project_name unavailable'] });
    assert.deepEqual(await suggest({ ...P, line: 2, version }), { answer: { state: 'has_details' }, logs: [] });
    assert.deepEqual(await suggest({ ...P, line: 1, version: '0'.repeat(64) }), { answer: { state: 'changed' }, logs: [] });
    // A line with no Action is as if the note changed.
    assert.deepEqual(await suggest({ ...P, line: 9, version }), { answer: { state: 'changed' }, logs: [] });
    assert.deepEqual(await suggest({ ...P, id: 'project-nope', line: 1, version }),
      { answer: { state: 'blocked' }, logs: ['warn GTD actions_read invalid_source'] });
    assert.deepEqual(await suggest({ ...P, line: 1, version }, aborted()), { answer: { state: 'blocked' }, logs: [] });
  }
  // The naming helper's threads are archived once they answer.
  assert.equal(d.threads.spawned.filter(spawned => spawned.title === 'Name a GTD project').length, 8);
  assert.deepEqual(d.threads.archived().length, 8);
});

test('createProjectFromAction converts once and offers a 60-second undo, from the panel and the tool', async t => {
  const { d, fence, home } = await catalog(t);
  const P = { kind: 'project', source, id: fence }, A = { kind: 'area', source, id: home };
  const convert = [
    (input: object, signal?: AbortSignal) => answer(d, d.rpc('createProjectFromAction', input, signal)),
    (input: object, signal?: AbortSignal) => answer(d, d.tool('gtd_create_project_from_action', input, 'thr_caller', signal)),
  ];
  const restore = [
    (input: object) => answer(d, d.rpc('undoActionProjectRemoval', input)),
    (input: object) => answer(d, d.tool('gtd_restore_converted_action', input)),
  ];
  const texts = async (target: object) => (await d.rpc('readNoteActions', target)).actions.map((action: { text: string }) => action.text);
  for (const [index, door] of convert.entries()) {
    const { version } = await d.rpc('readNoteActions', P);
    const name = `Fence paint ${index}`;
    const done = await door({ ...P, line: 1, version, name });
    assert.deepEqual(converted(done), { answer: { state: 'converted', id: 'id', undoToken: 'undoToken' }, logs: [emojiUnavailable] });
    assert.deepEqual(await texts(P), ['Buy paint', 'Choose a colour', 'Measure the fence']);
    const created = (await d.tool('gtd_list_projects', { status: 'all' })).projects.find((project: { id: string }) => project.id === done.answer.id);
    assert.deepEqual([created.title, created.areaIds], [name, [home]]);
    // Undo restores the Action at the top and keeps the Project; a second undo is unavailable.
    assert.deepEqual(await restore[index]({ undoToken: done.answer.undoToken }), { answer: { state: 'restored' }, logs: [] });
    assert.deepEqual(await restore[index]({ undoToken: done.answer.undoToken }), { answer: { state: 'unavailable' }, logs: [] });
    assert.deepEqual(await texts(P), ['Paint the fence', 'Buy paint', 'Choose a colour', 'Measure the fence']);
    // The same name again: exists.
    const again = await d.rpc('readNoteActions', P);
    assert.deepEqual(await door({ ...P, line: 1, version: again.version, name }), { answer: { state: 'exists' }, logs: [] });
    // Refusals.
    assert.deepEqual(await door({ ...P, line: 1, version: '0'.repeat(64), name: 'Other' }), { answer: { state: 'changed' }, logs: [] });
    const details = again.actions.find((action: { text: string }) => action.text === 'Buy paint').line;
    assert.deepEqual(await door({ ...P, line: details, version: again.version, name: 'Other' }), { answer: { state: 'has_details' }, logs: [] });
    assert.deepEqual(await door({ ...P, line: 9, version: again.version, name: 'Other' }), { answer: { state: 'changed' }, logs: [] });
    assert.deepEqual(await door({ ...P, id: 'project-nope', line: 1, version: again.version, name: 'Other' }), { answer: { state: 'blocked' }, logs: [] });
    assert.deepEqual(await door({ ...P, line: 1, version: again.version, name: 'Other' }, aborted()),
      { answer: { state: 'blocked' }, logs: ['warn GTD action_project_create cancelled'] });
    assert.deepEqual(await restore[index]({ undoToken: randomUUID() }), { answer: { state: 'unavailable' }, logs: [] });
  }
  // An Area's Action becomes a Project in that Area; the undo window closes after 60 seconds.
  const area = await d.rpc('readNoteActions', A);
  const fromArea = await convert[0]({ ...A, line: 1, version: area.version, name: 'Porch' });
  assert.deepEqual(converted(fromArea), { answer: { state: 'converted', id: 'id', undoToken: 'undoToken' }, logs: [emojiUnavailable] });
  assert.deepEqual(await texts(A), []);
  t.mock.timers.tick(59_999);
  assert.deepEqual(await restore[0]({ undoToken: fromArea.answer.undoToken }), { answer: { state: 'restored' }, logs: [] });
  const second = await convert[1]({ ...A, line: 1, version: (await d.rpc('readNoteActions', A)).version, name: 'Porch 2' });
  t.mock.timers.tick(60_000);
  assert.deepEqual(await restore[1]({ undoToken: second.answer.undoToken }), { answer: { state: 'unavailable' }, logs: [] });
  assert.deepEqual(await texts(A), []);
  // A replayed conversion with the same operation ID, once the Action has gone: the note changed. With the same ID for
  // another Action: blocked, and nothing more is converted.
  const operationId = randomUUID();
  const fresh = await d.rpc('readNoteActions', P);
  const replay = { ...P, line: 1, version: fresh.version, name: 'Fence paint 9', operationId };
  assert.equal((await convert[0](replay)).answer.state, 'converted');
  assert.deepEqual(await convert[1](replay), { answer: { state: 'changed' }, logs: [] });
  const next = await d.rpc('readNoteActions', P);
  const other = next.actions.find((action: { text: string }) => action.text === 'Measure the fence').line;
  assert.deepEqual(await convert[1]({ ...replay, version: next.version, line: other, name: 'Fence paint 10' }), { answer: { state: 'blocked' }, logs: [] });
  assert.deepEqual(await texts(P), ['Buy paint', 'Choose a colour', 'Measure the fence']);
});

test('startActionThread starts one thread and marks the Action in progress, from the panel and the tool', async t => {
  const { d, fence } = await catalog(t);
  const P = { kind: 'project', source, id: fence };
  const start = [
    (input: object, signal?: AbortSignal) => answer(d, d.rpc('startActionThread', input, signal)),
    (input: object, signal?: AbortSignal) => answer(d, d.tool('gtd_start_action_thread', input, 'thr_caller', signal)),
  ];
  const status = async (line: number) => (await d.rpc('readNoteActions', P)).actions[line - 1].status;
  for (const [index, door] of start.entries()) {
    // Reset the first Action to todo.
    const reset = await d.rpc('readNoteActions', P);
    await d.rpc('changeNoteAction', { ...P, operationId: randomUUID(), change: { operation: 'edit', line: 1, version: reset.version, status: 'todo' } });
    const { version } = await d.rpc('readNoteActions', P);
    const requestId = randomUUID();
    const started = await door({ ...P, requestId, line: 1, version });
    assert.deepEqual(plain(started), { answer: { threadId: 'threadId' }, logs: [] });
    assert.equal(await status(1), 'in_progress');
    const spawned = d.threads.spawned.at(-1)!;
    assert.match(spawned.title, /Paint the fence$/);
    assert.deepEqual(spawned.pluginMetadata, { project: { source, id: fence }, creationRequest: requestId });
    // The same request: the same thread, nothing new.
    assert.deepEqual(await door({ ...P, requestId, line: 1, version }), started);
    assert.equal(d.threads.spawned.length, index + 1);
    // Another request for the same Action at an old version: changed.
    assert.deepEqual(await door({ ...P, requestId: randomUUID(), line: 1, version }), { answer: { changed: true }, logs: [] });
    assert.deepEqual(await door({ ...P, requestId: randomUUID(), line: 9, version: (await d.rpc('readNoteActions', P)).version }),
      { answer: { changed: true }, logs: [] });
  }
  // The Action is deleted while the thread starts: the thread stands, and the answer says to check the Action.
  for (const door of start) {
    await d.rpc('changeNoteAction', { ...P, operationId: randomUUID(), change: { operation: 'add', text: 'Wash up' } });
    const current = await d.rpc('readNoteActions', P);
    d.threads.onSpawn = async () => {
      const latest = await d.tool('gtd_list_actions', P);
      assert.equal((await d.tool('gtd_delete_action', { ...P, line: 1, version: latest.version })).outcome, 'saved_in_gtd');
    };
    assert.deepEqual(plain(await door({ ...P, requestId: randomUUID(), line: 1, version: current.version })),
      { answer: { threadId: 'threadId', actionStatusWarning: 'Thread started. Refresh the action to check its status.' }, logs: [] });
    d.threads.onSpawn = undefined;
  }
  // BB does not confirm the thread: each door's words, and one log line.
  d.threads.failSpawn = true;
  const current = await d.rpc('readNoteActions', P);
  assert.deepEqual(await start[0]({ ...P, requestId: randomUUID(), line: 1, version: current.version }),
    { answer: { thrown: notConfirmed }, logs: ['warn GTD thread_create unconfirmed'] });
  assert.deepEqual(await start[1]({ ...P, requestId: randomUUID(), line: 1, version: current.version }),
    { answer: { isError: true, answer: workflow }, logs: ['warn GTD thread_create unconfirmed'] });
  d.threads.failSpawn = false;
  // Not GTD's: unconfirmed, as BB is never asked.
  const spawnedBefore = d.threads.spawned.length;
  assert.deepEqual(await start[0]({ ...P, id: 'project-nope', requestId: randomUUID(), line: 1, version: current.version }),
    { answer: { thrown: notConfirmed }, logs: ['warn GTD thread_create unconfirmed'] });
  assert.deepEqual(await start[0]({ ...P, requestId: randomUUID(), line: 1, version: current.version }, aborted()),
    { answer: { thrown: notConfirmed }, logs: ['warn GTD thread_create unconfirmed'] });
  assert.equal(d.threads.spawned.length, spawnedBefore);
});

test('before the import every Action door says it cannot yet', async t => {
  const { d } = await catalog(t, {}, false);
  const P = { kind: 'project', source, id: 'project-x' }, A = { kind: 'area', source, id: 'Areas/Home.md' };
  const version = '0'.repeat(64);
  const rpc = (method: string, input: unknown) => answer(d, d.rpc(method, input));
  const tool = (name: string, input: object) => answer(d, d.tool(name, input));
  const waiting = ['warn GTD actions_read unknown'];
  assert.deepEqual(await rpc('readNoteActions', P), { answer: { thrown: projectRead }, logs: waiting });
  assert.deepEqual(await rpc('readNoteActions', A), { answer: { thrown: areaRead }, logs: waiting });
  assert.deepEqual(await rpc('readAreaActions', { source, id: 'Areas/Home.md' }), { answer: { thrown: areaRead }, logs: waiting });
  assert.deepEqual(await answer(d, d.plugin('listActions', P)), { answer: { thrown: projectRead }, logs: waiting });
  assert.deepEqual(await tool('gtd_list_actions', P), { answer: { isError: true, answer: toolRead }, logs: waiting });
  const unavailable = { answer: { outcome: 'not_saved', reason: 'unavailable' }, logs: [] };
  assert.deepEqual(await rpc('changeNoteAction', { ...P, operationId: randomUUID(), change: { operation: 'add', text: 'X' } }), unavailable);
  assert.deepEqual(await rpc('changeAreaAction', { source, id: 'Areas/Home.md', operationId: randomUUID(), change: { operation: 'add', text: 'X' } }), unavailable);
  assert.deepEqual(plain(await tool('gtd_add_action', { ...P, text: 'X' })),
    { answer: { outcome: 'not_saved', operationId: 'operationId', reason: 'unavailable' }, logs: [] });
  assert.deepEqual(await rpc('suggestActionProjectName', { ...P, line: 1, version }), { answer: { state: 'blocked' }, logs: waiting });
  assert.deepEqual(await tool('gtd_suggest_action_project_name', { ...P, line: 1, version }), { answer: { state: 'blocked' }, logs: waiting });
  assert.deepEqual(await rpc('createProjectFromAction', { ...P, line: 1, version, name: 'Y' }), { answer: { state: 'blocked' }, logs: [] });
  assert.deepEqual(await tool('gtd_create_project_from_action', { ...P, line: 1, version, name: 'Y' }), { answer: { state: 'blocked' }, logs: [] });
  assert.deepEqual(await rpc('undoActionProjectRemoval', { undoToken: randomUUID() }), { answer: { state: 'unavailable' }, logs: [] });
  assert.deepEqual(await tool('gtd_restore_converted_action', { undoToken: randomUUID() }), { answer: { state: 'unavailable' }, logs: [] });
  assert.deepEqual(await rpc('startActionThread', { ...P, requestId: randomUUID(), line: 1, version }),
    { answer: { thrown: notConfirmed }, logs: ['warn GTD thread_create unconfirmed'] });
  assert.deepEqual(await tool('gtd_start_action_thread', { ...P, requestId: randomUUID(), line: 1, version }),
    { answer: { isError: true, answer: workflow }, logs: ['warn GTD thread_create unconfirmed'] });
});

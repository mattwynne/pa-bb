// Every answer the Projects and Areas front doors give, through the registered RPC method or tool, on synthetic data:
// success, each refusal, the exact words and the log line where there is one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Installation } from '../features/support/installation.ts';
import { aborted, doors, source, type Doors } from './doors.ts';

const blockedUntilImport = (reason: string) => ({ state: 'blocked', message: `GTD import waiting (${reason.replace('_', ' ')}). GTD has not yet imported your Projects and Areas from Obsidian and changed nothing in the vault. It tries again shortly and at the next start. Run bb gtd catalog status for the details. Reason: ${reason}.` });
const importWaiting = { code: 'import_waiting', nextAction: 'GTD has not yet imported your Projects and Areas from Obsidian and changed nothing in the vault. It tries again shortly and at the next start. Run bb gtd catalog status for the details. Reason: not_started.' };
const evidence = 'Evidence unavailable or changed. Inspect the Project and its notes before any further write.';
const operation = () => '0190c9a8-1b2c-7d3e-8f40-' + String(Math.floor(Math.random() * 1e12)).padStart(12, '0');
const uuidv7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const projectId = /^project-[0-9a-f-]{36}$/;
const emojiUnavailable = 'warn GTD project_emoji model unavailable';

/** Calls a door and returns its answer with the log lines it wrote. */
const answer = async (d: Doors, call: Promise<any>) => ({ answer: await call, logs: d.logs() });
/** A generated operation ID is a UUIDv7; replace it so the rest of the answer can be compared exactly. */
const generated = <T extends { answer: any }>(result: T) => {
  assert.match(result.answer.operationId, uuidv7);
  return { ...result, answer: { ...result.answer, operationId: 'generated' } };
};
const created = <T extends { answer: any }>(result: T) => {
  assert.match(result.answer.id, projectId);
  return { ...result, answer: { ...result.answer, id: 'created' } };
};

async function catalog() {
  const d = await doors(i => {
    i.folders.push('Areas/Work');
    i.notes.set('Areas/Home.md', '## TODO\n\n');
    i.notes.set('Areas/Work.md', '## TODO\n\n');
    i.notes.set('Areas/Work/Child.md', '## TODO\n\n');
    i.project('Projects/Paint the fence.md');
    i.project('Projects/Fix the gate.md');
  });
  const projects = (await d.tool('gtd_list_projects', { status: 'all' })).projects as { id: string; title: string }[];
  const areas = (await d.tool('gtd_list_areas', {})).areas as { id: string; title: string }[];
  const id = (list: { id: string; title: string }[], title: string) => list.find(item => item.title === title)!.id;
  d.logs();
  return { d, fence: id(projects, 'Paint the fence'), gate: id(projects, 'Fix the gate'), home: id(areas, 'Home'), work: id(areas, 'Work') };
}

test('changeProject words each answer the panel shows', async t => {
  const { d, gate } = await catalog();
  t.after(() => d.dispose());
  const change = (id: string, change: unknown, signal?: AbortSignal) => answer(d, d.rpc('changeProject', { source, id, change }, signal));
  const blocked = (message: string) => ({ answer: { state: 'blocked', message }, logs: [] });
  assert.deepEqual(await change(gate, { kind: 'rename', name: 'Fix the back gate' }),
    { answer: { state: 'renamed', id: gate, message: 'Project renamed in GTD.' }, logs: [] });
  assert.deepEqual(await change(gate, { kind: 'rename', name: 'Paint the fence' }), blocked('Another Project already has this name.'));
  assert.deepEqual(await change(gate, { kind: 'rename', name: 'a/b' }), blocked('Use a valid Obsidian filename.'));
  assert.deepEqual(await change('project-nope', { kind: 'rename', name: 'X' }), blocked('Use a valid Obsidian filename.'));
  const home = (await d.tool('gtd_list_areas', {})).areas.find((area: { title: string }) => area.title === 'Home').id;
  assert.deepEqual(await change(gate, { kind: 'area', areaPaths: [home] }), { answer: { state: 'assigned', message: 'Project Areas updated in GTD.' }, logs: [] });
  // A nested note GTD has listed but does not yet know becomes a child Area.
  assert.deepEqual(await change(gate, { kind: 'area', areaPaths: ['Areas/Work/Child.md'] }),
    { answer: { state: 'assigned', message: 'Project Areas updated in GTD.' }, logs: [] });
  assert.deepEqual(await change(gate, { kind: 'area', areaPaths: ['Areas/Nope/X.md'] }), blocked('This Project is unavailable.'));
  assert.deepEqual(await change('project-nope', { kind: 'area', areaPaths: [] }), blocked('This Project is unavailable.'));
  assert.deepEqual(await change(gate, { kind: 'reopen' }), { answer: { state: 'reopened', message: 'Project reopened in GTD.' }, logs: [] });
  assert.deepEqual(await change('project-nope', { kind: 'reopen' }), blocked('This Project is unavailable.'));
  assert.deepEqual(await change('project-nope', { kind: 'done' }), blocked('This Project is unavailable.'));
  assert.deepEqual(await change(gate, { kind: 'done' }, aborted()), { answer: { thrown: 'GTD cancelled.' }, logs: [] });
});

test('gtd_change_project answers the outcome of each change', async t => {
  const { d, gate, work } = await catalog();
  t.after(() => d.dispose());
  const change = (input: object, signal?: AbortSignal) => answer(d, d.tool('gtd_change_project', { source, id: gate, ...input }, 'thr_caller', signal));
  const project = (changes: object) => ({ id: gate, title: 'Fix the gate', status: 'active', areaIds: [], deferUntil: null, ...changes });
  const applied = (changes: object) => ({ answer: { state: 'applied', project: project(changes) }, logs: [] });
  assert.deepEqual(await change({ name: 'Fix the back gate' }), applied({ title: 'Fix the back gate' }));
  assert.deepEqual(await change({ name: 'Fix the gate' }), applied({}));
  assert.deepEqual(await change({ status: 'someday' }), applied({ status: 'someday' }));
  assert.deepEqual(await change({ status: 'someday' }), { answer: { state: 'unchanged', project: project({ status: 'someday' }) }, logs: [] });
  assert.deepEqual(await change({ areaPaths: [work] }), applied({ status: 'someday', areaIds: [work] }));
  assert.deepEqual(await change({ areaPath: null }), applied({ status: 'someday' }));
  assert.deepEqual(await change({ id: 'project-nope', status: 'active' }), { answer: { state: 'not_found' }, logs: [] });
  assert.deepEqual(await change({ areaPaths: ['Areas/Nope/X.md'] }), { answer: { state: 'invalid' }, logs: [] });
  assert.deepEqual(await change({ name: 'Paint the fence' }), { answer: { state: 'exists' }, logs: [] });
  const requestId = '0190c9a8-1b2c-7d3e-8f40-123456789abc';
  assert.deepEqual(await change({ status: 'active', requestId }), applied({}));
  assert.deepEqual(await change({ status: 'active', requestId }), applied({}));
  assert.deepEqual(await change({ status: 'someday', requestId }), { answer: { state: 'conflict' }, logs: [] });
  assert.deepEqual(await change({ status: 'active' }, aborted()),
    { answer: { isError: true, answer: evidence }, logs: ['warn GTD project_change not_confirmed'] });
});

test('gtd_defer_project answers a saved deferral as deferred', async t => {
  const { d, gate } = await catalog();
  t.after(() => d.dispose());
  const defer = (input: object, signal?: AbortSignal) => answer(d, d.tool('gtd_defer_project', { source, id: gate, ...input }, 'thr_caller', signal));
  const deferred = (date: string) => ({ answer: { state: 'deferred', project: { id: gate, title: 'Fix the gate', status: 'deferred', areaIds: [],
    deferUntil: date }, deferUntil: date, dateVerified: true }, logs: [] });
  assert.deepEqual(await defer({ deferUntil: '2027-03-01' }), deferred('2027-03-01'));
  // Without a source, the catalog's source.
  assert.deepEqual(await defer({ source: undefined, deferUntil: '2027-03-02' }), deferred('2027-03-02'));
  assert.deepEqual(await defer({ id: 'project-nope', deferUntil: '2027-03-01' }), { answer: { state: 'not_found' }, logs: [] });
  const requestId = '0190c9a8-1b2c-7d3e-8f40-123456789abd';
  assert.deepEqual(await defer({ deferUntil: '2027-03-03', requestId }), deferred('2027-03-03'));
  assert.deepEqual(await defer({ deferUntil: '2027-03-05', requestId }), { answer: { state: 'conflict' }, logs: [] });
  assert.deepEqual(await defer({ deferUntil: '2027-03-01' }, aborted()),
    { answer: { isError: true, answer: evidence }, logs: ['warn GTD project_defer not_confirmed'] });
});

test('createProject creates in one Area or none, by either input form', async t => {
  const { d, home } = await catalog();
  t.after(() => d.dispose());
  const create = (input: object, signal?: AbortSignal) => answer(d, d.rpc('createProject', { source, operationId: operation(), ...input }, signal));
  const blocked = { answer: { state: 'blocked' }, logs: [] };
  // The synthetic installation has no model, so the emoji prefix after a create is unavailable.
  const made = { answer: { state: 'created', id: 'created' }, logs: [emojiUnavailable] };
  assert.deepEqual(created(await create({ name: 'Wash the car' })), made);
  assert.deepEqual(created(await create({ areaId: home, name: 'Wash the dog' })), made);
  assert.deepEqual(created(await create({ id: home, name: 'Wash the cat' })), made);
  assert.deepEqual(await create({ name: 'Wash the car' }), { answer: { state: 'exists' }, logs: [] });
  assert.deepEqual(await create({ source: 'other', name: 'Wash the bus' }), blocked);
  assert.deepEqual(await create({ areaId: 'area-nope', name: 'Wash the bus' }), blocked);
  assert.deepEqual(await create({ id: 'area-nope', name: 'Wash the bus' }), blocked);
  assert.deepEqual(await create({ name: 'a/b' }), blocked);
  assert.deepEqual(await create({ name: 'Wash the van' }, aborted()), { answer: { state: 'blocked' }, logs: ['warn GTD project_create cancelled'] });
});

test('the create tools generate and answer an operation ID', async t => {
  const { d, work } = await catalog();
  t.after(() => d.dispose());
  const tool = (name: string, input: object, signal?: AbortSignal) => answer(d, d.tool(name, { source, ...input }, 'thr_caller', signal));
  const made = { answer: { state: 'created', id: 'created', operationId: 'generated' }, logs: [emojiUnavailable] };
  assert.deepEqual(generated(created(await tool('gtd_create_project', { name: 'Mow the lawn' }))), made);
  const operationId = operation();
  assert.deepEqual(created(await tool('gtd_create_project', { name: 'Mow the lawn 2', operationId })),
    { answer: { state: 'created', id: 'created', operationId }, logs: [emojiUnavailable] });
  assert.deepEqual(generated(await tool('gtd_create_project', { name: 'Mow the lawn' })), { answer: { state: 'exists', operationId: 'generated' }, logs: [] });
  assert.deepEqual(generated(await tool('gtd_create_project', { source: 'other', name: 'Mow' })), { answer: { state: 'blocked', operationId: 'generated' }, logs: [] });
  assert.deepEqual(generated(created(await tool('gtd_create_project_in_area', { id: work, name: 'Weed the beds' }))), made);
  assert.deepEqual(generated(await tool('gtd_create_project_in_area', { id: 'area-nope', name: 'Weed 2' })),
    { answer: { state: 'blocked', operationId: 'generated' }, logs: [] });
  assert.deepEqual(generated(await tool('gtd_create_project_in_area', { id: work, name: 'Weed the beds' })),
    { answer: { state: 'exists', operationId: 'generated' }, logs: [] });
  assert.deepEqual(generated(await tool('gtd_create_project_in_area', { id: work, name: 'Weed 3' }, aborted())),
    { answer: { state: 'blocked', operationId: 'generated' }, logs: ['warn GTD project_create cancelled'] });
});

test('gtd_create_project_note and gtd_prefix_project_emoji answer their outcomes', async t => {
  const { d, fence } = await catalog();
  t.after(() => d.dispose());
  const note = (input: object, signal?: AbortSignal) => answer(d, d.tool('gtd_create_project_note', { source, text: '', operationId: operation(), ...input }, 'thr_caller', signal));
  const blocked = { answer: { state: 'blocked' }, logs: [] };
  assert.deepEqual(created(await note({ id: 'Projects/Plant bulbs.md', text: '# Bulbs' })), { answer: { state: 'created', id: 'created' }, logs: [emojiUnavailable] });
  assert.deepEqual(await note({ id: 'Projects/Plant bulbs.md' }), { answer: { state: 'exists' }, logs: [] });
  assert.deepEqual(await note({ id: 'Projects/Plant bulbs.txt' }), blocked);
  assert.deepEqual(await note({ source: 'other', id: 'Projects/Plant x.md' }), blocked);
  assert.deepEqual(await note({ id: 'Projects/Plant y.md' }, aborted()), { answer: { state: 'blocked' }, logs: ['warn GTD project_create cancelled'] });
  const prefix = (id: string) => answer(d, d.tool('gtd_prefix_project_emoji', { source, id }));
  assert.deepEqual(await prefix(fence), { answer: { state: 'unavailable', id: fence, message: 'The Haiku helper is unavailable.' }, logs: [emojiUnavailable] });
  assert.deepEqual(await prefix('project-nope'),
    { answer: { state: 'blocked', id: 'project-nope', message: 'Exact project not found. List GTD projects for its current ID.' }, logs: [] });
});

test('the emoji tool renames and skips once a helper answers', async t => {
  let asked = 0;
  const d = await doors(i => { i.project('Projects/Example.md'); i.project('Projects/Taken.md'); }, { dependencies: { chooseEmoji: async () => { asked++; return '🅿️'; } } });
  t.after(() => d.dispose());
  const id = (title: string) => d.installation.cli('projects', '--json').then((page: any) => page.projects.find((p: any) => p.title === title).id);
  const example = await id('Example');
  // A source GTD does not have is refused as an unknown Project, as every other door refuses it; the helper is not asked.
  assert.deepEqual(await answer(d, d.tool('gtd_prefix_project_emoji', { source: 'other', id: example })),
    { answer: { state: 'blocked', id: example, message: 'Exact project not found. List GTD projects for its current ID.' }, logs: [] });
  assert.equal(asked, 0);
  assert.equal(await id('Example'), example);
  assert.deepEqual(await answer(d, d.tool('gtd_prefix_project_emoji', { source, id: example })), { answer: { state: 'renamed', id: example }, logs: [] });
  assert.deepEqual(await answer(d, d.tool('gtd_prefix_project_emoji', { source, id: example })), { answer: { state: 'skipped', id: example }, logs: [] });
  // A prefixed title another Project already has.
  const taken = await id('Taken');
  assert.equal((await d.tool('gtd_change_project', { source, id: taken, name: '🅿️ Example' })).state, 'exists');
  await d.tool('gtd_change_project', { source, id: example, name: 'Example' });
  await d.tool('gtd_change_project', { source, id: taken, name: '🅿️ Example' });
  d.logs();
  assert.deepEqual(await answer(d, d.tool('gtd_prefix_project_emoji', { source, id: example })),
    { answer: { state: 'blocked', id: example, message: 'The prefixed title is invalid or already in use.' }, logs: [] });
});

test('the inventory reads answer from the catalog', async t => {
  const { d, fence, home } = await catalog();
  t.after(() => d.dispose());
  const rpc = (method: string, input: unknown, signal?: AbortSignal) => answer(d, d.rpc(method, input, signal));
  const page = await rpc('listProjects', { status: 'done' });
  assert.deepEqual([page.answer.projects, page.answer.coverage, page.answer.matchedProjects, page.logs], [[], 'complete', 0, []]);
  const areas = await rpc('listAreas', { limit: 1 });
  assert.deepEqual([areas.answer.areas.length, typeof areas.answer.nextCursor, areas.logs], [1, 'string', []]);
  assert.match((await rpc('inventoryRevision', null)).answer, /^[0-9a-f-]{36}:\d+$/);
  assert.deepEqual(await rpc('resolveProjectReference', { source, id: fence }), { answer: fence, logs: [] });
  assert.deepEqual(await rpc('resolveProjectReference', { source, id: 'Projects/Paint the fence.md' }), { answer: fence, logs: [] });
  assert.deepEqual(await rpc('resolveProjectReference', { source, id: 'project-nope' }), { answer: null, logs: [] });
  assert.deepEqual(await rpc('resolveAreaReference', { source, id: 'Areas/Home.md' }), { answer: home, logs: [] });
  assert.deepEqual(await rpc('resolveAreaReference', { source, id: 'area-nope' }), { answer: null, logs: [] });
  assert.deepEqual(await rpc('resolveAreaReference', { source: 'other', id: home }), { answer: null, logs: [] });
  const inventory = await rpc('browseInventory', { includeAreas: true });
  assert.deepEqual([Object.keys(inventory.answer), inventory.answer.projects.projects.length, inventory.answer.areas.areas.length, inventory.logs],
    [['projects', 'areas'], 2, 2, []]);
  assert.deepEqual(await rpc('browseInventory', { includeAreas: false }, aborted()), { answer: { thrown: 'GTD cancelled.' }, logs: [] });
  const detail = (input: object) => answer(d, d.tool('gtd_resolve_detail_link', input));
  assert.deepEqual(await detail({ kind: 'project', source, id: fence }), { answer: { title: 'Paint the fence',
    href: `/plugins/gtd/projects/${Buffer.from(JSON.stringify([source, fence])).toString('base64url')}` }, logs: [] });
  assert.deepEqual(await detail({ kind: 'area', source, id: home }), { answer: { title: 'Home',
    href: `/plugins/gtd/areas/${Buffer.from(JSON.stringify([source, home])).toString('base64url')}` }, logs: [] });
  assert.deepEqual(await detail({ kind: 'project', source, id: 'project-nope' }), { answer: { isError: true,
    answer: 'This GTD reference is unavailable in the configured inventory. Choose the item again or look it up in GTD.' }, logs: [] });
});

test('the Area tools answer their outcomes and refusals', async t => {
  const { d, home } = await catalog();
  t.after(() => d.dispose());
  const tool = (name: string, input: object, signal?: AbortSignal) => answer(d, d.tool(name, input, 'thr_caller', signal));
  const notConfirmed = ['warn GTD project_change not_confirmed'];
  assert.deepEqual(await tool('gtd_browse_area_targets', {}), { answer: { source, folder: 'Areas', entries: [{ path: 'Areas/Home.md', kind: 'note' },
    { path: 'Areas/Work', kind: 'folder' }, { path: 'Areas/Work.md', kind: 'note' }], nextOffset: null }, logs: [] });
  assert.deepEqual(await tool('gtd_browse_area_targets', { folder: 'Areas/Nope' }),
    { answer: { source, folder: 'Areas/Nope', entries: [], nextOffset: null }, logs: [] });
  assert.deepEqual(await tool('gtd_browse_area_targets', { folder: 'Projects' }),
    { answer: { isError: true, answer: 'Choose a folder inside the configured Areas folder.' }, logs: notConfirmed });
  assert.deepEqual(await tool('gtd_browse_area_targets', {}, aborted()), { answer: { isError: true, answer: evidence }, logs: notConfirmed });
  const rename = (input: object, signal?: AbortSignal) => tool('gtd_rename_area', { source, id: home, ...input }, signal);
  assert.deepEqual(await rename({ newFilename: 'House.md' }),
    { answer: { state: 'applied', area: { id: home, title: 'House', parentId: null, folder: false } }, logs: [] });
  assert.deepEqual(await rename({ newFilename: 'Work.md' }), { answer: { state: 'exists' }, logs: [] });
  assert.deepEqual(await rename({ newFilename: 'a:b?.md' }), { answer: { state: 'invalid' }, logs: [] });
  assert.deepEqual(await rename({ id: 'area-nope', newFilename: 'Nope.md' }), { answer: { state: 'not_found' }, logs: [] });
  const requestId = '0190c9a8-1b2c-7d3e-8f40-123456789abe';
  assert.deepEqual((await rename({ newFilename: 'Home.md', requestId })).answer.state, 'applied');
  assert.deepEqual(await rename({ newFilename: 'Hearth.md', requestId }), { answer: { state: 'conflict' }, logs: [] });
  assert.deepEqual(await rename({ newFilename: 'Home3.md' }, aborted()), { answer: { isError: true,
    answer: 'The Area rename was not confirmed. List Areas before trying again with the same request ID.' }, logs: ['warn GTD area_rename write_boundary refused'] });
});

test('before the import every door says what it waits for', async t => {
  const d = await doors(i => { i.notes.set('Areas/Home.md', '## TODO\n\n'); i.project('Projects/A.md'); }, {}, false);
  t.after(() => d.dispose());
  const rpc = (method: string, input: unknown) => answer(d, d.rpc(method, input));
  const tool = (name: string, input: object) => answer(d, d.tool(name, input));
  const blocked = { answer: blockedUntilImport('not_started'), logs: [] };
  assert.deepEqual(await rpc('changeProject', { source, id: 'x', change: { kind: 'done' } }), blocked);
  assert.deepEqual(await tool('gtd_change_project', { source, id: 'x', status: 'done' }), blocked);
  assert.deepEqual(await tool('gtd_defer_project', { source, id: 'x', deferUntil: '2027-01-01' }), blocked);
  assert.deepEqual(await tool('gtd_rename_area', { source, id: 'x', newFilename: 'Yy.md' }), blocked);
  assert.deepEqual(await rpc('createProject', { source, name: 'Q', operationId: operation() }), { answer: { state: 'blocked' }, logs: [] });
  assert.deepEqual(await rpc('createProject', { source, id: 'x', name: 'Q', operationId: operation() }), { answer: { state: 'blocked' }, logs: [] });
  assert.deepEqual(generated(await tool('gtd_create_project', { source, name: 'Q' })), { answer: { state: 'blocked', operationId: 'generated' }, logs: [] });
  assert.deepEqual(await tool('gtd_create_project_note', { source, id: 'Projects/Q.md', text: '', operationId: operation() }), { answer: { state: 'blocked' }, logs: [] });
  assert.deepEqual(await tool('gtd_prefix_project_emoji', { source, id: 'x' }),
    { answer: { state: 'blocked', id: 'x', message: 'GTD import waiting (not started).' }, logs: [] });
  assert.deepEqual(await rpc('listProjects', {}), { answer: { thrown: 'GTD import waiting (not started).' }, logs: ['warn GTD list unknown'] });
  assert.deepEqual(await tool('gtd_list_projects', {}), { answer: { isError: true, answer: importWaiting }, logs: ['warn GTD list unknown'] });
  assert.deepEqual(await rpc('listAreas', {}), { answer: { thrown: 'GTD import waiting (not started).' }, logs: ['warn GTD areas unknown'] });
  assert.deepEqual(await tool('gtd_list_areas', {}), { answer: { isError: true, answer: importWaiting }, logs: ['warn GTD areas unknown'] });
  assert.deepEqual(await rpc('inventoryRevision', null), { answer: null, logs: [] });
  const inventory = await rpc('browseInventory', { includeAreas: true });
  assert.deepEqual(inventory.answer, { waiting: { stage: 'projects', reason: 'not_started', categories: [] } });
  assert.deepEqual(inventory.logs.map(line => line.replace(/correlation_id=\S+/, 'correlation_id=*').replace(/elapsed_ms=\d+/, 'elapsed_ms=*')),
    ['warn GTD browse_inventory outcome=failed scope=projects_and_areas elapsed_ms=* correlation_id=* reason=import_waiting']);
  assert.deepEqual(await rpc('resolveAreaReference', { source, id: 'Areas/Home.md' }), { answer: null, logs: [] });
  assert.deepEqual(await rpc('resolveProjectReference', { source, id: 'Projects/A.md' }), { answer: null, logs: [] });
  assert.deepEqual(await tool('gtd_browse_area_targets', {}),
    { answer: { isError: true, answer: 'GTD has not listed this Areas folder yet. Try again in a minute.' }, logs: ['warn GTD project_change not_confirmed'] });
  const detail = await tool('gtd_resolve_detail_link', { kind: 'project', source, id: 'x' });
  assert.deepEqual(detail.answer, { isError: true, answer: importWaiting });
  assert.deepEqual(detail.logs.map(line => line.replace(/correlation_id=\S+/, 'correlation_id=*').replace(/elapsed_ms=\d+/, 'elapsed_ms=*')),
    ['warn GTD browse_inventory outcome=failed scope=projects elapsed_ms=* correlation_id=* reason=import_waiting']);
});

test('while the first import runs, the panel and the tools are refused at once', async t => {
  const installation = new Installation();
  t.after(() => installation.host.harness.lifecycle.dispose());
  const id = installation.project('Projects/Held.md');
  installation.notes.set('Areas/Home.md', '## TODO\n\n');
  await installation.ready;
  let release!: () => void, reached!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const reading = new Promise<void>(resolve => { reached = resolve; });
  installation.gate = async () => { reached(); await held; };
  installation.host.harness.behavior.runService('project-catalog-import');
  await reading;
  const settled = (call: Promise<unknown>) => Promise.race([call, new Promise(resolve => setTimeout(() => resolve('waiting'), 300))]);
  const { behavior } = installation.host.harness;
  assert.deepEqual(await settled(behavior.callRpc('changeProject', { source, id, change: { kind: 'done' } })), blockedUntilImport('running'));
  // Deliberate change (slice 11): the tool refuses before write admission, as the panel does, instead of waiting for the import.
  const tool = behavior.callAgentTool('gtd_change_project', { source, id, status: 'done' }, { threadId: 'thr_caller' })
    .then(result => JSON.parse(typeof result === 'string' ? result : (result.content[0] as { text: string }).text));
  assert.deepEqual(await settled(tool), blockedUntilImport('running'));
  // Creating is refused at once from every door, as the panel's form without an Area ID was. Deliberate change (slice 11) for the
  // tools and the panel's form with an Area ID, which waited for the import and then created the Project.
  const operationId = '0190c9a8-1b2c-7d3e-8f40-1234567890ab';
  assert.deepEqual(await settled(behavior.callRpc('createProject', { source, name: 'Q', operationId })), { state: 'blocked' });
  assert.deepEqual(await settled(behavior.callRpc('createProject', { source, id: 'Areas/Home.md', name: 'Q', operationId })), { state: 'blocked' });
  const create = behavior.callAgentTool('gtd_create_project', { source, name: 'Q', operationId }, { threadId: 'thr_caller' })
    .then(result => JSON.parse(typeof result === 'string' ? result : (result.content[0] as { text: string }).text));
  assert.deepEqual(await settled(create), { state: 'blocked', operationId });
  release();
  installation.gate = undefined;
  await installation.projected();
  const after = (await installation.tool('gtd_list_projects', { status: 'all' })).projects;
  assert.deepEqual(after.map((p: { status: string }) => p.status), ['active']);
});

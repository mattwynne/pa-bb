// Every answer the plugin-request front doors give another BB plugin, through the registered RPC methods, on synthetic
// data: acceptance, each refusal, the outcome and commit reads at each stage of delivery, what the store holds after,
// and the log lines. These methods are a contract: Inbox Zero calls requestProjectCreation, addAction, changeAction,
// mutationOutcome and listActions.
//
// The queue wakes itself with a timer and retries five seconds after a failed delivery. These tests stop GTD's timers
// and its clock once the catalog is imported, so each stage can be read before the next drain, which they run
// themselves.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { aborted, doors, source, type Doors } from './doors.ts';

const forbidden = { thrown: 'Only BB plugins can submit or read these GTD commands.' };
const invalid = { thrown: 'rpc input validation failed' };
const warn = (outcome: string, requestId: string) => `warn GTD mutation stage=delivery outcome=${outcome} requestId=${requestId}`;
/** Calls a door and returns its answer with the log lines it wrote. */
const answer = async (d: Doors, call: Promise<any>) => ({ answer: await call, logs: d.logs() });
const accepted = { answer: 'accepted', logs: [] };
const rejected = { answer: 'rejected', logs: [] };

/** Folders the synthetic Obsidian refuses to list, to hold the Areas import. */
type Held = { areas: boolean };
async function catalog(t: TestContext, held: Held = { areas: false }) {
  const d = await doors(i => {
    i.notes.set('Areas/Home.md', '## TODO\n\n- [ ] Sweep the porch\n');
    i.notes.set('Areas/Work.md', '## TODO\n\n');
    i.project('Projects/Fence.md', '## TODO\n\n- [ ] Paint the fence\n');
    i.project('Projects/Gate.md');
  }, { rpc: call => {
    if (held.areas && call.pluginId === 'obsidian' && call.method === 'vaultInventory' && JSON.stringify(call.input.folders) === '["Areas"]')
      throw new Error('Areas unavailable');
    return undefined;
  } }, !held.areas);
  if (held.areas) {
    const status = await d.installation.startImport();
    assert.deepEqual([status.state, status.areas.state], ['imported', 'waiting']);
  }
  t.after(() => d.dispose());
  const projects = (await d.tool('gtd_list_projects', { status: 'all' })).projects as { id: string; title: string }[];
  const id = (title: string) => projects.find(project => project.title === title)!.id;
  const areas = held.areas ? [] : (await d.tool('gtd_list_areas', {})).areas as { id: string; title: string }[];
  // From here GTD's timers wait for the test: nothing is delivered until it drains the queue.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  d.logs();
  return { d, fence: id('Fence'), gate: id('Gate'), home: areas.find(area => area.title === 'Home')?.id, work: areas.find(area => area.title === 'Work')?.id };
}
/** Run the queue's scheduled drain to the end. */
const drain = (d: Doors) => d.installation.host.harness.behavior.runSchedule('deliver-mutations');
/** The outcome read and the commit read for each request, as Inbox Zero would make them. */
const reads = async (d: Doors, ...requestIds: string[]) => Promise.all(requestIds.map(async requestId =>
  [await d.plugin('mutationOutcome', { requestId }), await d.plugin('mutationCommitState', { requestId })]));
const project = (target: string) => ({ kind: 'project', source, id: target });

test('every plugin-request door refuses a caller that is not a BB plugin', async t => {
  const { d, fence } = await catalog(t);
  const requestId = randomUUID();
  const client = (method: string, input: unknown) => answer(d, d.rpc(method, input));
  // The three requests fail their contract's input validation for a client, before GTD sees them: refused all the same.
  assert.deepEqual(await client('requestProjectCreation', { requestId, area: { source, id: 'Areas/Home.md' }, projectId: 'Projects/A.md', name: 'A' }),
    { answer: forbidden, logs: [] });
  assert.deepEqual(await client('addAction', { requestId, target: project(fence), text: 'Buy paint' }), { answer: forbidden, logs: [] });
  assert.deepEqual(await client('changeAction', { requestId, action: { target: project(fence), text: 'Paint the fence' }, status: 'done' }),
    { answer: forbidden, logs: [] });
  assert.deepEqual(await client('mutationOutcome', { requestId }), { answer: forbidden, logs: [] });
  assert.deepEqual(await client('mutationCommitState', { requestId }), { answer: forbidden, logs: [] });
  assert.deepEqual(await client('requestProjectCreation', { requestId }), { answer: invalid, logs: [] });
  // A plugin caller without its ID is refused too.
  const anonymous = await d.installation.host.harness.behavior.callRpc('mutationOutcome', { requestId },
    { experimental_caller: { kind: 'plugin' } as never }).catch((error: Error) => ({ thrown: error.message }));
  assert.deepEqual(anonymous, forbidden);
  // Nothing was accepted.
  assert.deepEqual(await reads(d, requestId), [['not_found', 'not_found']]);
});

test('requestProjectCreation accepts a Project for a known Area once, and GTD creates it at delivery', async t => {
  const { d, home } = await catalog(t);
  const request = (input: object, options?: Parameters<Doors['plugin']>[2]) => answer(d, d.plugin('requestProjectCreation',
    { requestId: randomUUID(), area: { source, id: 'Areas/Home.md' }, projectId: 'Projects/Reading club.md', name: 'Reading club', ...input }, options));
  const club = { requestId: randomUUID() };
  assert.deepEqual(await request(club), accepted);
  // A replay with the same command is accepted again; the same ID with any other command, or from another plugin, is not.
  assert.deepEqual(await request(club), accepted);
  assert.deepEqual(await request({ ...club, name: 'Book club' }), rejected);
  assert.deepEqual(await request(club, { pluginId: 'other' }), rejected);
  assert.deepEqual(await request({ area: { source, id: 'Areas/Nope.md' } }), rejected);
  assert.deepEqual(await request({ area: { source: 'other', id: 'Areas/Home.md' } }), rejected);
  assert.deepEqual(await request({}, { signal: aborted() }), rejected);
  // By the Area's ID as well as its path.
  const byId = { requestId: randomUUID() };
  assert.deepEqual(await request({ ...byId, area: { source, id: home }, projectId: 'Projects/Choir.md', name: 'Choir' }), accepted);
  // Accepted, not yet delivered. A Project request is never committed in the Action store, so its commit read is not_found.
  assert.deepEqual(await reads(d, club.requestId, byId.requestId), [['pending', 'not_found'], ['pending', 'not_found']]);
  await drain(d);
  assert.deepEqual(d.logs(), []);
  assert.deepEqual(await reads(d, club.requestId, byId.requestId), [['applied', 'not_found'], ['applied', 'not_found']]);
  // Another plugin cannot read either outcome.
  assert.deepEqual(await d.plugin('mutationOutcome', club, { pluginId: 'other' }), 'not_found');
  assert.deepEqual(await d.plugin('mutationCommitState', club, { pluginId: 'other' }), 'not_found');
  // The Project exists once, filed in Home, and the proposed path refers to it.
  const projects = (await d.tool('gtd_list_projects', { status: 'all' })).projects as { id: string; title: string; areaIds: string[] }[];
  const created = projects.filter(row => ['Reading club', 'Choir'].includes(row.title));
  assert.deepEqual(created.map(row => [row.title, row.areaIds]), [['Choir', [home]], ['Reading club', [home]]]);
  assert.equal(await d.plugin('resolveProjectReference', { source, id: 'Projects/Reading club.md' }), created[1].id);
  // A replay after delivery is still accepted and creates nothing.
  assert.deepEqual(await request(club), accepted);
  await drain(d);
  assert.equal((await d.tool('gtd_list_projects', { status: 'all' })).projects.length, projects.length);
});

test('addAction accepts an Action for a Project or Area GTD has, or for a Project request it accepted', async t => {
  const { d, fence, home } = await catalog(t);
  const add = (input: object, options?: Parameters<Doors['plugin']>[2]) => answer(d, d.plugin('addAction',
    { requestId: randomUUID(), target: project(fence), text: 'Buy paint', ...input }, options));
  const paint = { requestId: randomUUID(), contexts: ['Errands'] };
  assert.deepEqual(await add(paint), accepted);
  assert.deepEqual(await add(paint), accepted);
  assert.deepEqual(await add({ ...paint, text: 'Buy brushes' }), rejected);
  assert.deepEqual(await add(paint, { pluginId: 'other' }), rejected);
  // A Project by its note path, an Area by its ID and by its path.
  assert.deepEqual(await add({ target: project('Projects/Fence.md'), text: 'Sand the fence' }), accepted);
  const sweep = { requestId: randomUUID() };
  assert.deepEqual(await add({ ...sweep, target: { kind: 'area', source, id: home }, text: 'Sweep the yard' }), accepted);
  assert.deepEqual(await add({ target: { kind: 'area', source, id: 'Areas/Work.md' }, text: 'File the invoices' }), accepted);
  // Refused: a target GTD does not have, another vault, an unknown or wrong prerequisite, a cancelled call.
  assert.deepEqual(await add({ target: project('project-nope') }), rejected);
  assert.deepEqual(await add({ target: project('Projects/Nope.md') }), rejected);
  assert.deepEqual(await add({ target: { kind: 'area', source, id: 'Areas/Nope.md' } }), rejected);
  assert.deepEqual(await add({ target: { ...project(fence), source: 'other' } }), rejected);
  assert.deepEqual(await add({ afterProject: randomUUID() }), rejected);
  assert.deepEqual(await add({ afterProject: paint.requestId }), rejected);
  assert.deepEqual(await add({}, { signal: aborted() }), rejected);
  // After a Project request: only for the Project it proposes, in the same vault.
  const club = { requestId: randomUUID(), area: { source, id: 'Areas/Home.md' }, projectId: 'Projects/Club.md', name: 'Club' };
  assert.deepEqual(await answer(d, d.plugin('requestProjectCreation', club)), accepted);
  assert.deepEqual(await add({ target: project('Projects/Other.md'), afterProject: club.requestId }), rejected);
  assert.deepEqual(await add({ target: project(fence), afterProject: club.requestId }), rejected);
  assert.deepEqual(await add({ target: project('Projects/Club.md'), afterProject: club.requestId }, { pluginId: 'other' }), rejected);
  const room = { requestId: randomUUID() };
  assert.deepEqual(await add({ ...room, target: project('Projects/Club.md'), text: 'Book the room', afterProject: club.requestId }), accepted);
  assert.deepEqual(await reads(d, paint.requestId, sweep.requestId, room.requestId),
    [['pending', 'not_found'], ['pending', 'not_found'], ['pending', 'not_found']]);
  await drain(d);
  assert.deepEqual(d.logs(), []);
  assert.deepEqual(await reads(d, paint.requestId, sweep.requestId, room.requestId),
    [['applied', 'committed'], ['applied', 'committed'], ['applied', 'committed']]);
  // Each Action is in its list once; a new Action goes to the top.
  assert.deepEqual(await d.plugin('listActions', project(fence)), [{ text: 'Sand the fence', status: 'todo' },
    { text: 'Buy paint [[Contexts/Errands]]', status: 'todo' }, { text: 'Paint the fence', status: 'todo' }]);
  assert.deepEqual(await d.plugin('listActions', { kind: 'area', source, id: home }),
    [{ text: 'Sweep the yard', status: 'todo' }, { text: 'Sweep the porch', status: 'todo' }]);
  assert.deepEqual(await d.plugin('listActions', { kind: 'area', source, id: 'Areas/Work.md' }), [{ text: 'File the invoices', status: 'todo' }]);
  assert.deepEqual(await d.plugin('listActions', project('Projects/Club.md')), [{ text: 'Book the room', status: 'todo' }]);
  // A replay after delivery adds nothing.
  assert.deepEqual(await add(paint), accepted);
  await drain(d);
  assert.equal((await d.plugin('listActions', project(fence))).length, 3);
});

test('changeAction changes an Action by its words or by the request that added it', async t => {
  const { d, fence, gate } = await catalog(t);
  const change = (input: object, options?: Parameters<Doors['plugin']>[2]) => answer(d, d.plugin('changeAction',
    { requestId: randomUUID(), action: { target: project(fence), text: 'Paint the fence' }, status: 'in_progress', ...input }, options));
  const paint = { requestId: randomUUID() };
  assert.deepEqual(await change(paint), accepted);
  assert.deepEqual(await change(paint), accepted);
  assert.deepEqual(await change({ ...paint, status: 'done' }), rejected);
  // Words GTD does not hold are accepted; delivery finds no such Action.
  const missing = { requestId: randomUUID() };
  assert.deepEqual(await change({ ...missing, action: { target: project(fence), text: 'Paint the shed' } }), accepted);
  const add = { requestId: randomUUID(), target: project(gate), text: 'Oil the hinge' };
  assert.deepEqual(await answer(d, d.plugin('addAction', add)), accepted);
  const byRequest = { requestId: randomUUID() };
  assert.deepEqual(await change({ ...byRequest, action: { addedBy: add.requestId }, status: 'done' }), accepted);
  // Refused: an unknown or another plugin's request, a target GTD does not have, a cancelled call.
  assert.deepEqual(await change({ action: { addedBy: randomUUID() } }), rejected);
  assert.deepEqual(await change({ action: { addedBy: add.requestId } }, { pluginId: 'other' }), rejected);
  assert.deepEqual(await change({ action: { target: project('project-nope'), text: 'Paint the fence' } }), rejected);
  assert.deepEqual(await change({ action: { target: { ...project(fence), source: 'other' }, text: 'Paint the fence' } }), rejected);
  assert.deepEqual(await change({}, { signal: aborted() }), rejected);
  await drain(d);
  assert.deepEqual(d.logs(), [warn('needs_attention', missing.requestId)]);
  assert.deepEqual(await reads(d, paint.requestId, missing.requestId, add.requestId, byRequest.requestId),
    [['applied', 'committed'], ['needs_attention', 'not_found'], ['applied', 'committed'], ['applied', 'committed']]);
  assert.deepEqual(await d.plugin('listActions', project(fence)), [{ text: 'Paint the fence', status: 'in_progress' }]);
  assert.deepEqual(await d.plugin('listActions', project(gate)), [{ text: 'Oil the hinge', status: 'done' }]);
  // A request that needs attention is not tried again, and says so once.
  await drain(d);
  assert.deepEqual(d.logs(), []);
});

test('an outcome read reports a request waiting on one that needs attention as needing attention', async t => {
  const { d, fence } = await catalog(t);
  // The Project request names an Area GTD has when it is accepted; the Area's note is renamed before delivery.
  const club = { requestId: randomUUID(), area: { source, id: 'Areas/Work.md' }, projectId: 'Projects/Club.md', name: 'Club' };
  const room = { requestId: randomUUID(), target: project('Projects/Club.md'), text: 'Book the room', afterProject: club.requestId };
  const chair = { requestId: randomUUID(), action: { addedBy: room.requestId }, status: 'done' };
  assert.deepEqual(await answer(d, d.plugin('requestProjectCreation', club)), accepted);
  assert.deepEqual(await answer(d, d.plugin('addAction', room)), accepted);
  assert.deepEqual(await answer(d, d.plugin('changeAction', chair)), accepted);
  const db = d.installation.host.bb.storage.database();
  db.prepare("UPDATE gtd_mutations SET command = json_set(command, '$.area.id', 'Areas/Gone.md') WHERE request_id = ?").run(club.requestId);
  await drain(d);
  assert.deepEqual(d.logs(), [warn('needs_attention', club.requestId)]);
  // The two that wait on it stay pending in the queue, and their outcome reads say they need attention.
  assert.deepEqual(await reads(d, club.requestId, room.requestId, chair.requestId),
    [['needs_attention', 'not_found'], ['needs_attention', 'not_found'], ['needs_attention', 'not_found']]);
  assert.deepEqual((db.prepare('SELECT state FROM gtd_mutations ORDER BY sequence').all() as { state: string }[]).map(row => row.state),
    ['needs_attention', 'pending', 'pending']);
  assert.deepEqual(await d.plugin('listActions', project(fence)), [{ text: 'Paint the fence', status: 'todo' }]);
});

test('before the Areas are imported, Project requests and Area Actions are refused and Project Actions accepted', async t => {
  const held = { areas: true };
  const { d, fence } = await catalog(t, held);
  const club = { requestId: randomUUID(), area: { source, id: 'Areas/Home.md' }, projectId: 'Projects/Club.md', name: 'Club' };
  assert.deepEqual(await answer(d, d.plugin('requestProjectCreation', club)), rejected);
  assert.deepEqual(await answer(d, d.plugin('addAction', { requestId: randomUUID(), target: { kind: 'area', source, id: 'Areas/Home.md' }, text: 'Sweep' })), rejected);
  assert.deepEqual(await answer(d, d.plugin('changeAction', { requestId: randomUUID(),
    action: { target: { kind: 'area', source, id: 'Areas/Home.md' }, text: 'Sweep the porch' }, status: 'done' })), rejected);
  const paint = { requestId: randomUUID(), target: project(fence), text: 'Buy paint' };
  assert.deepEqual(await answer(d, d.plugin('addAction', paint)), accepted);
  await drain(d);
  assert.deepEqual(await reads(d, paint.requestId), [['applied', 'committed']]);
});

test('a delivery that fails is retried five seconds later and applied once', async t => {
  const { d, fence } = await catalog(t);
  const db = d.installation.host.bb.storage.database();
  const paint = { requestId: randomUUID(), target: project(fence), text: 'Buy paint' };
  assert.deepEqual(await answer(d, d.plugin('addAction', paint)), accepted);
  // The store cannot be read for one drain.
  db.exec('ALTER TABLE gtd_production_requests RENAME TO gtd_production_requests_away');
  await drain(d);
  db.exec('ALTER TABLE gtd_production_requests_away RENAME TO gtd_production_requests');
  assert.deepEqual(d.logs(), [warn('retry', paint.requestId)]);
  assert.deepEqual(await reads(d, paint.requestId), [['pending', 'not_found']]);
  // Not before its five seconds are up.
  t.mock.timers.tick(4_999);
  await drain(d);
  assert.deepEqual(await reads(d, paint.requestId), [['pending', 'not_found']]);
  t.mock.timers.tick(1);
  await drain(d);
  assert.deepEqual(d.logs(), []);
  assert.deepEqual(await reads(d, paint.requestId), [['applied', 'committed']]);
  assert.deepEqual(await d.plugin('listActions', project(fence)), [{ text: 'Buy paint', status: 'todo' }, { text: 'Paint the fence', status: 'todo' }]);
});

test('two requests for one target are applied in the order they were accepted, the second only after the first', async t => {
  const { d, fence, gate } = await catalog(t);
  const db = d.installation.host.bb.storage.database();
  const first = { requestId: randomUUID(), target: project(fence), text: 'Buy paint' };
  const second = { requestId: randomUUID(), action: { target: project(fence), text: 'Buy paint' }, status: 'done' };
  const elsewhere = { requestId: randomUUID(), target: project(gate), text: 'Oil the hinge' };
  for (const [method, input] of [['addAction', first], ['changeAction', second], ['addAction', elsewhere]] as const)
    assert.deepEqual(await answer(d, d.plugin(method, input)), accepted);
  // The first cannot be delivered: the second waits for it; another target does not.
  db.exec('ALTER TABLE gtd_production_requests RENAME TO gtd_production_requests_away');
  await drain(d);
  db.exec('ALTER TABLE gtd_production_requests_away RENAME TO gtd_production_requests');
  assert.deepEqual(d.logs(), [warn('retry', first.requestId), warn('retry', elsewhere.requestId)]);
  assert.deepEqual(await reads(d, first.requestId, second.requestId), [['pending', 'not_found'], ['pending', 'not_found']]);
  t.mock.timers.tick(5_000);
  // Drained together: the change applies to the Action the first request added, so the first was committed before it.
  await drain(d);
  assert.deepEqual(d.logs(), []);
  assert.deepEqual(await reads(d, first.requestId, second.requestId, elsewhere.requestId),
    [['applied', 'committed'], ['applied', 'committed'], ['applied', 'committed']]);
  assert.deepEqual(await d.plugin('listActions', project(fence)), [{ text: 'Buy paint', status: 'done' }, { text: 'Paint the fence', status: 'todo' }]);
});

test('a request accepted before a restart is delivered once by the next start', async t => {
  const { d, fence } = await catalog(t);
  const db = () => d.installation.host.bb.storage.database();
  const paint = { requestId: randomUUID(), target: project(fence), text: 'Buy paint' };
  const sand = { requestId: randomUUID(), target: project(fence), text: 'Sand the fence' };
  assert.deepEqual(await answer(d, d.plugin('addAction', paint)), accepted);
  assert.deepEqual(await answer(d, d.plugin('addAction', sand)), accepted);
  // The first delivery of both fails, then GTD restarts on the same database before either is retried.
  db().exec('ALTER TABLE gtd_production_requests RENAME TO gtd_production_requests_away');
  await drain(d);
  db().exec('ALTER TABLE gtd_production_requests_away RENAME TO gtd_production_requests');
  assert.deepEqual(d.logs(), [warn('retry', paint.requestId)]);
  const fresh = { requestId: randomUUID(), target: project(fence), text: 'Buy brushes' };
  assert.deepEqual(await answer(d, d.plugin('addAction', fresh)), accepted);
  await d.installation.restart();
  // The next start drains once its timer fires; a request that failed waits out its five seconds.
  t.mock.timers.tick(0);
  await drain(d);
  assert.deepEqual(await reads(d, paint.requestId, sand.requestId, fresh.requestId),
    [['pending', 'not_found'], ['pending', 'not_found'], ['pending', 'not_found']]);
  t.mock.timers.tick(5_000);
  await drain(d);
  assert.deepEqual(d.logs().filter(line => line.includes('mutation')), []);
  assert.deepEqual(await reads(d, paint.requestId, sand.requestId, fresh.requestId),
    [['applied', 'committed'], ['applied', 'committed'], ['applied', 'committed']]);
  assert.deepEqual(await d.plugin('listActions', project(fence)), [{ text: 'Buy brushes', status: 'todo' },
    { text: 'Sand the fence', status: 'todo' }, { text: 'Buy paint', status: 'todo' }, { text: 'Paint the fence', status: 'todo' }]);
  // Replays after the restart are accepted and add nothing.
  for (const request of [paint, sand, fresh]) assert.deepEqual(await answer(d, d.plugin('addAction', request)), accepted);
  await drain(d);
  assert.equal((await d.plugin('listActions', project(fence))).length, 4);
});

test('a request accepted before a restart that had not been tried is delivered once', async t => {
  const { d, fence } = await catalog(t);
  const paint = { requestId: randomUUID(), target: project(fence), text: 'Buy paint' };
  assert.deepEqual(await answer(d, d.plugin('addAction', paint)), accepted);
  await d.installation.restart();
  assert.deepEqual(await reads(d, paint.requestId), [['pending', 'not_found']]);
  await drain(d);
  await drain(d);
  assert.deepEqual(d.logs().filter(line => line.includes('mutation')), []);
  assert.deepEqual(await reads(d, paint.requestId), [['applied', 'committed']]);
  assert.deepEqual(await d.plugin('listActions', project(fence)), [{ text: 'Buy paint', status: 'todo' }, { text: 'Paint the fence', status: 'todo' }]);
});

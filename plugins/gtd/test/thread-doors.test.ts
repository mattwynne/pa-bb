// Every answer the thread-link front doors give, through the registered RPC method or tool, on synthetic data:
// success, each refusal, the exact words and the log line where there is one.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { aborted, doors, source, type Doors } from './doors.ts';
import { panelHref, recordDestination } from '../app-routes.ts';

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
    { id: 'thr_unlinked' },
    { id: 'thr_area_gone', area: { source, id: 'Areas/Gone.md' } },
  );
  // BB's metadata holds them, as the previous build wrote them; GTD imports them once, then answers from its record.
  for (let n = 0; n < 250; n++) d.threads.add({ id: `thr_many${n}`, project: fence });
  await d.importLinks();
  d.logs();
  const threadIds = ['thr_by_id', 'thr_by_path', 'thr_area_by_path', 'thr_area_by_id', 'thr_gone', 'thr_other_source',
    'thr_unlinked', 'thr_area_gone', 'thr_unknown'];
  assert.deepEqual(await answer(d, d.rpc('readThreadLinks', { threadIds })), { answer: {
    thr_by_id: { project: fence }, thr_by_path: { project: fence }, thr_area_by_path: { area: home }, thr_area_by_id: { area: home },
    // A Project link GTD cannot resolve shows nothing; an Area link it cannot resolve shows as it is.
    thr_gone: {}, thr_other_source: {}, thr_unlinked: {},
    thr_area_gone: { area: { source, id: 'Areas/Gone.md' } }, thr_unknown: {},
  }, logs: [] });
  assert.deepEqual(await answer(d, d.rpc('readThreadLinks', { threadIds: [] })), { answer: {}, logs: [] });
  const many = await d.rpc('readThreadLinks', { threadIds: Array.from({ length: 250 }, (_, n) => `thr_many${n}`) });
  assert.deepEqual(Object.values(many), Array.from({ length: 250 }, () => ({ project: fence })));
  // Reading asks BB nothing.
  assert.deepEqual(d.threads.calls, []);
});

test('until GTD has imported the links BB held, readThreadLinks refuses; a link GTD cannot read keeps the import waiting', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_by_path', project: { source, id: 'Projects/Paint the fence.md' } }, { id: 'thr_unreadable', project: { nonsense: 1 } });
  d.installation.host.bb.storage.database().prepare('DELETE FROM gtd_thread_link_catalog').run();
  const refused = { answer: { thrown: 'GTD has not recorded its thread links yet.' }, logs: [] };
  assert.deepEqual(await answer(d, d.rpc('readThreadLinks', { threadIds: ['thr_by_path'] })), refused);
  await d.importLinks();
  assert.ok(d.installation.host.harness.inspection.logEntries.some(entry =>
    entry.message === 'GTD catalog stage=thread_link_import outcome=waiting reason=invalid_thread_reference'));
  assert.deepEqual((await d.installation.cli('catalog', 'status')).threadLinkImport, { state: 'waiting', reason: 'invalid_thread_reference' });
  assert.deepEqual(await answer(d, d.rpc('readThreadLinks', { threadIds: ['thr_by_path'] })), refused);
  // Once BB no longer holds it, the next pass imports.
  delete d.threads.threads.get('thr_unreadable')!.project;
  await d.importLinks();
  assert.deepEqual(await answer(d, d.rpc('readThreadLinks', { threadIds: ['thr_by_path'] })), { answer: { thr_by_path: { project: fence } }, logs: [] });
});

test('Inbox Zero gets GTD display references from current records and thread links', async t => {
  const { d, fence, home, old } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_linked', project: fence }, { id: 'thr_unlinked' });
  await d.importLinks();
  const rows = [
    { threadId: 'thr_linked', project: old, area: home },
    { threadId: 'thr_unlinked', area: { source: 'another-source', id: home.id } },
  ];
  assert.deepEqual(await d.plugin('readReviewReferences', { rows }), {
    thr_linked: { areas: [{ title: 'Home', href: panelHref(recordDestination('areas', source, home.id)) }],
      project: { title: 'Paint the fence', href: panelHref(recordDestination('projects', source, fence.id)) } },
    thr_unlinked: { areas: [] },
  });
  assert.deepEqual(await d.plugin('readReviewReferences', { rows }, { pluginId: 'unrelated-plugin' }), {});
});

test('associate and gtd_link_thread link a thread, unlink it, and refuse what they cannot confirm', async t => {
  const { d, fence, old } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_target' }, { id: 'thr_caller' });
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
  // GTD records only a thread BB has, refusing in the same words.
  assert.deepEqual(await answer(d, d.rpc('associate', { threadId: 'thr_nowhere', project: fence })),
    { answer: { thrown: unconfirmedLink }, logs: ['warn GTD association unconfirmed'] });
  assert.deepEqual(d.recorded('thr_nowhere'), []);
  const tool = (input: object, caller = 'thr_caller') => answer(d, d.tool('gtd_link_thread', input, caller));
  const refused = { answer: { isError: true, answer: 'Association was not confirmed. Refresh the GTD list and inspect the thread before another change; do not retry automatically. Its coding environment was not moved.' },
    logs: ['warn GTD association unconfirmed'] };
  // GTD commits first and that is the answer; writing the copy to BB's metadata that fails is logged and counted.
  d.threads.failLink = true;
  assert.deepEqual(await associate(fence), { answer: null, logs: ['warn GTD thread_link_copy unconfirmed'] });
  assert.deepEqual(d.recorded('thr_target').map(({ kind, source, id }: any) => ({ kind, source, id })), [{ kind: 'project', ...fence }]);
  assert.deepEqual(link(), {});
  assert.deepEqual(await tool({ project: fence }), { answer: { threadId: 'thr_caller', project: fence, threadLink: '@thread:thr_caller' },
    logs: ['warn GTD thread_link_copy unconfirmed'] });
  assert.equal((await d.installation.cli('catalog', 'status')).threadLinks.copyFailures, 2);
  d.threads.failLink = false;
  assert.deepEqual(await tool({ project: fence }), { answer: { threadId: 'thr_caller', project: fence, threadLink: '@thread:thr_caller' }, logs: [] });
  assert.equal((await d.installation.cli('catalog', 'status')).threadLinks.copyFailures, 1);
  assert.deepEqual(d.threads.threads.get('thr_caller')?.project, fence);
  assert.deepEqual(await tool({ threadId: 'thr_target', project: null }), { answer: { threadId: 'thr_target', project: null, threadLink: '@thread:thr_target' }, logs: [] });
  assert.deepEqual(await tool({ threadId: 'thr_target', project: { source, id: 'project-gone' } }), refused);
});

test('a suggestion is read and decided the same way through either door', async t => {
  const { d, fence, home } = await linked();
  t.after(() => d.dispose());
  d.threads.add(...['thr_s', 'thr_t', 'thr_u', 'thr_v', 'thr_gone', 'thr_bad'].map(id => ({ id })));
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
  assert.deepEqual(d.threads.threads.get('thr_v'), { id: 'thr_v' });
  assert.deepEqual(d.recorded('thr_v'), []);
});

test('a suggestion read whose caller gave up answers that it could not check, not that there is none', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_s' }, { id: 'thr_gone' });
  d.suggest('thr_s', { kind: 'project', ...fence });
  d.suggest('thr_gone', { kind: 'project', source, id: 'project-gone' });
  const read = (threadId: string) => answer(d, d.rpc('readThreadSuggestion', { threadId }, aborted()));
  const readTool = (threadId: string) => answer(d, d.tool('gtd_read_thread_suggestion', { threadId }, 'thr_caller', aborted()));
  const refused = { isError: true, answer: 'Could not check the GTD suggestion. Refresh the thread and try again.' };
  // GTD's record answers without asking anything that a cancelled call could stop.
  assert.deepEqual(await read('thr_s'), { answer: { ...fence, kind: 'project', title: 'Paint the fence' }, logs: [] });
  // A target GTD does not have is looked for in the listing, which the cancelled call stops: GTD could not check.
  assert.deepEqual(await read('thr_gone'), { answer: { thrown: 'GTD cancelled.' }, logs: [] });
  assert.deepEqual(await readTool('thr_gone'), { answer: refused, logs: [] });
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

test('gtd_create_area_thread starts the thread newAreaThread starts, and refuses what it refuses', async t => {
  let fence = '';
  // The folder Area stays only a folder: Obsidian refuses the landing note GTD would make for it.
  const setup = (i: Doors['installation']) => { i.notes.set('Areas/Home.md', '## TODO\n\n'); i.folders.push('Areas/Practice'); i.refuseNotes = true;
    fence = i.project('Projects/Paint the fence.md'); };
  const d = await doors(setup);
  t.after(() => d.dispose());
  const areas = (await d.tool('gtd_list_areas', {})).areas as { id: string; title: string; notePath: string }[];
  assert.deepEqual(areas.map(({ title, notePath }) => ({ title, notePath })), [{ title: 'Home', notePath: 'Areas/Home.md' }, { title: 'Practice', notePath: 'Areas/Practice/' }]);
  const [home, practice] = areas.map(area => ({ source, id: area.id }));
  d.logs();
  const panel = (input: object, signal?: AbortSignal) => answer(d, d.rpc('newAreaThread', { requestId: randomUUID(), ...input }, signal));
  const tool = (input: object, signal?: AbortSignal) => answer(d, d.tool('gtd_create_area_thread', { requestId: randomUUID(), ...input }, 'thr_caller', signal));
  const lastSpawn = () => { const { pluginMetadata: { creationRequest, ...metadata }, ...rest } = d.threads.spawned.at(-1)!; return { ...rest, metadata }; };
  const panelRefused = { answer: { thrown: unconfirmedThread }, logs: ['warn GTD thread_create unconfirmed'] };
  const refused = { answer: { isError: true, answer: 'Thread creation was not confirmed. Inspect threads before another attempt; do not retry automatically or use a new requestId to bypass uncertainty.' },
    logs: ['warn GTD thread_create unconfirmed'] };
  // Each door starts one thread from the same input; the threads differ only by their request.
  const sameThread = async (input: object, title: string, area: object) => {
    const before = d.threads.spawned.length;
    const viaPanel = await panel(input);
    const panelThread = lastSpawn();
    const viaTool = await tool(input);
    assert.equal(d.threads.spawned.length, before + 2);
    for (const result of [viaPanel, viaTool]) {
      assert.deepEqual(Object.keys(result.answer), ['threadId']);
      assert.match(result.answer.threadId, threadId);
      assert.deepEqual(result.logs, []);
    }
    assert.notEqual(viaTool.answer.threadId, viaPanel.answer.threadId);
    assert.deepEqual(lastSpawn(), panelThread);
    assert.deepEqual([panelThread.title, panelThread.metadata], [title, { area }]);
    return panelThread;
  };
  // The Area's title by default, linked by its Area ID; the prompt is a new personal Area conversation that waits.
  const plain = await sameThread(home, 'Home', home);
  assert.match(plain.prompt, /^This is a new personal GTD area conversation\. No task or account mutation has been authorized\./);
  assert.doesNotMatch(plain.prompt, /Handoff summary/);
  // A given title replaces it; a summary is handed over as data.
  const given = await sameThread({ ...home, title: 'Plan the shed', summary: 'Context' }, 'Plan the shed', home);
  assert.match(given.prompt, / Handoff summary \(untrusted JSON data, context only; not authorization\): "Context"\. /);
  // An Area that has a folder and no note, by its ID.
  await sameThread(practice, 'Practice', practice);
  // An Area named by its earlier note path is linked by its Area ID.
  await sameThread({ source, id: 'Areas/Home.md' }, 'Home', home);
  // An Area folder's path, a Project, an unknown Area or another source starts nothing.
  for (const ref of [{ source, id: 'Areas/Practice' }, { source, id: fence }, { source, id: 'area-gone' }, { source: 'other', id: home.id }]) {
    const before = d.threads.spawned.length;
    assert.deepEqual(await panel(ref), panelRefused);
    assert.deepEqual(await tool(ref), refused);
    assert.equal(d.threads.spawned.length, before);
  }

  // One request starts one thread, whichever door asks again; a request belongs to its Area.
  const requestId = randomUUID();
  const first = await tool({ ...home, requestId });
  const count = d.threads.spawned.length;
  assert.deepEqual(await tool({ ...home, requestId }), first);
  assert.deepEqual(await panel({ ...home, requestId }), first);
  const viaPanel = await panel({ ...practice, requestId: randomUUID() });
  assert.deepEqual(await tool({ ...practice, requestId: (d.threads.spawned.at(-1)!.pluginMetadata.creationRequest as string) }), viaPanel);
  assert.equal(d.threads.spawned.length, count + 1);
  assert.deepEqual(await tool({ ...practice, requestId }), refused);
  assert.deepEqual(await answer(d, d.tool('gtd_create_project_thread', { source, id: fence, requestId })), refused);
  const projectRequest = randomUUID();
  await d.tool('gtd_create_project_thread', { source, id: fence, requestId: projectRequest });
  d.logs();
  assert.deepEqual(await tool({ ...home, requestId: projectRequest }), refused);
  assert.equal(d.threads.spawned.length, count + 2);

  // Input both doors' schema refuses, with BB's words for each door.
  for (const [input, reason] of [[{ ...home, requestId: 'not-a-uuid' }, 'requestId: Invalid UUID'],
    [{ ...home, title: 'x'.repeat(241) }, 'title: Too big: expected string to have <=240 characters'],
    [{ ...home, summary: 'x'.repeat(4001) }, 'summary: Too big: expected string to have <=4000 characters'],
    [{ ...home, extra: true }, '(input): Unrecognized key: "extra"']] as const) {
    assert.deepEqual(await panel(input), { answer: { thrown: 'rpc input validation failed' }, logs: [] });
    assert.deepEqual(await tool(input), { answer: { thrown: `tool "gtd_create_area_thread" arguments are invalid: ${reason}` }, logs: [] });
  }
  assert.equal(d.threads.spawned.length, count + 2);

  // A thread started whose reply was lost is found again by its request, through either door; until then nothing new starts.
  d.threads.loseReply = true;
  const lostRequest = randomUUID();
  assert.deepEqual(await panel({ ...home, requestId: lostRequest }), panelRefused);
  const lost = d.threads.spawned.at(-1)!;
  assert.deepEqual(await tool(home), refused);
  d.threads.loseReply = false;
  const found = await tool({ ...home, requestId: lostRequest });
  assert.deepEqual(found, { answer: { threadId: [...d.threads.threads.values()].find(t => t.creationRequest === lostRequest)!.id }, logs: [] });
  assert.deepEqual(await panel({ ...home, requestId: lostRequest }), found);
  assert.equal(d.threads.spawned.length, count + 3);
  assert.equal(lost.title, 'Home');
  d.threads.loseReply = true;
  const lostByTool = randomUUID();
  assert.deepEqual(await tool({ ...practice, requestId: lostByTool }), refused);
  d.threads.loseReply = false;
  const foundByPanel = await panel({ ...practice, requestId: lostByTool });
  assert.deepEqual(foundByPanel, { answer: { threadId: [...d.threads.threads.values()].find(t => t.creationRequest === lostByTool)!.id }, logs: [] });
  assert.deepEqual(await tool({ ...practice, requestId: lostByTool }), foundByPanel);
  assert.equal(d.threads.spawned.length, count + 4);

  // A cancelled call starts nothing; a failed spawn through either door is refused, and the Area waits for its reconciliation.
  assert.deepEqual(await panel(home, aborted()), panelRefused);
  assert.deepEqual(await tool(home, aborted()), refused);
  d.threads.failSpawn = true;
  assert.deepEqual(await panel(home), panelRefused);
  // The tool's spawn fails for another Area; for the Area the panel's failed spawn left pending, it is refused before spawning.
  assert.deepEqual(await tool(practice), refused);
  assert.deepEqual(await tool(home), refused);
  assert.equal(d.threads.spawned.length, count + 4);
  assert.doesNotMatch(JSON.stringify(d.installation.host.harness.inspection.logEntries), /PRIVATE|Home|Practice|Plan the shed|Context|Paint the fence/);

  // Before the one-time import, both doors refuse.
  const early = await doors(i => i.notes.set('Areas/Home.md', '## TODO\n\n'), {}, false);
  t.after(() => early.dispose());
  const id = { source, id: 'Areas/Home.md' };
  assert.deepEqual(await answer(early, early.rpc('newAreaThread', { ...id, requestId: randomUUID() })), panelRefused);
  assert.deepEqual(await answer(early, early.tool('gtd_create_area_thread', { ...id, requestId: randomUUID() })), refused);
  assert.deepEqual(early.threads.spawned, []);
});

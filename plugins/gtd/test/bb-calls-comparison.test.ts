// Every call GTD makes to BB itself, in order and with its arguments, when BB answers promptly: over the minute's work and
// each owner action that reaches BB (Plan 074). The record was taken on the build before the time limits; the build with
// them must make the same calls. `GTD_WRITE_BB_CALLS=1` writes the record again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { doors, source, ThreadHost } from './doors.ts';
import { Installation } from '../features/support/installation.ts';

const record = new URL('./fixtures/bb-calls.json', import.meta.url);
/** The calls, with each ID made at random numbered by its first appearance, so two runs compare. */
function masked(calls: string[]) {
  const seen = new Map<string, string>();
  const id = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
  return calls.map(call => call.replace(id, value => {
    if (!seen.has(value)) seen.set(value, `<id${seen.size + 1}>`);
    return seen.get(value)!;
  }).replace(/"createdAt":\d+/g, '"createdAt":<time>'));
}

test('when BB answers promptly, GTD makes the same calls to BB as the build before its time limits', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 11, 18) });
  const runs: Record<string, string[]> = {};
  let fence = '', home = '';
  const d = await doors(i => {
    i.notes.set('Areas/Home.md', '## TODO\n\n- [ ] Sweep the porch\n');
    fence = i.project('Projects/Paint the fence.md', '## TODO\n\n- [ ] Buy paint\n', { area: 'Areas/Home.md' });
    i.folders.push('People');
    i.notes.set('People/Avery Example.md', '---\norganisation: Example Guild\n---\n\n## Bio\n\n');
  }, { dependencies: { askActionThreadTitle: async () => '"Buy paint"', publicRead: async () => null } });
  t.after(() => d.dispose());
  home = (await d.tool('gtd_list_areas', {})).areas[0].id;
  const P = { source, id: fence }, A = { source, id: home };
  const run = async (name: string, action: () => Promise<unknown>) => {
    // Keep successive link timestamps distinct so a refresh doesn't order a tie by random thread ID.
    t.mock.timers.tick(1);
    d.threads.every = [];
    await action();
    runs[name] = masked(d.threads.every);
  };
  d.threads.add(
    { id: 'thr_one', title: 'One', project: P },
    { id: 'thr_child', parentThreadId: 'thr_one' },
    { id: 'thr_area', title: 'Area', area: A },
    { id: 'thr_gone', title: 'Gone', project: P },
    { id: 'thr_free', title: 'Free' },
    { id: 'thr_suggested', title: 'Suggested' },
  );
  await run('import', () => d.importLinks().then(() => undefined));
  runs.import = masked(d.threads.every);
  d.threads.threads.get('thr_gone')!.deleted = true;
  await run('minute', () => d.installation.host.harness.behavior.runSchedule('production-action-delivery'));
  await run('link page', () => d.rpc('associate', { threadId: 'thr_free', project: P }));
  await run('link tool', () => d.tool('gtd_link_thread', { threadId: 'thr_free', area: A }));
  await run('unlink tool', () => d.tool('gtd_link_thread', { threadId: 'thr_free', project: null }));
  d.suggest('thr_suggested', { kind: 'project', ...P });
  await run('suggestion read page', () => d.rpc('readThreadSuggestion', { threadId: 'thr_suggested' }));
  await run('suggestion read tool', () => d.tool('gtd_read_thread_suggestion', { threadId: 'thr_suggested' }));
  await run('suggestion accept', () => d.rpc('decideThreadSuggestion', { threadId: 'thr_suggested', target: { kind: 'project', ...P }, decision: 'accept' }));
  await run('start project page', () => d.rpc('newThread', { ...P, requestId: randomUUID() }));
  await run('start area page', () => d.rpc('newAreaThread', { ...A, requestId: randomUUID() }));
  await run('start review page', () => d.rpc('startAreaRelationshipReview', { ...A, requestId: randomUUID() }));
  await run('start project tool', () => d.tool('gtd_create_project_thread', { ...P, requestId: randomUUID() }));
  await run('start area tool', () => d.tool('gtd_create_area_thread', { ...A, requestId: randomUUID() }));
  await run('start review tool', () => d.tool('gtd_start_area_relationship_review', { ...A, requestId: randomUUID() }));
  const { version } = await d.rpc('readNoteActions', { kind: 'project', ...P });
  await run('start action page', () => d.rpc('startActionThread', { kind: 'project', ...P, requestId: randomUUID(), line: 1, version }));
  const lost = randomUUID();
  d.threads.loseReply = true;
  await run('start reply lost', () => d.rpc('newThread', { ...P, requestId: lost }));
  d.threads.loseReply = false;
  await run('start retried', () => d.rpc('newThread', { ...P, requestId: lost }));
  d.threads.helperOutput = '{"name":"Fence painting"}';
  const now = await d.rpc('readNoteActions', { kind: 'project', ...P });
  await run('name page', () => d.rpc('suggestActionProjectName', { kind: 'project', ...P, line: 1, version: now.version }));
  await run('name tool', () => d.tool('gtd_suggest_action_project_name', { kind: 'project', ...P, line: 1, version: now.version }));
  d.threads.helperOutput = JSON.stringify({ outcome: 'insufficient_evidence' });
  const personId = (await d.rpc('listPeople', {})).people[0].id;
  await run('bio page', () => d.rpc('draftPersonBio', { source, id: personId }));
  d.threads.helperOutput = undefined;
  // BB announces a thread GTD started whose answer was lost; the minute looks for another.
  const emit = (name: 'thread.created' | 'thread.idle', thread: Parameters<typeof d.threads.dto>[0]) =>
    d.installation.host.harness.behavior.emitThreadEvent(name, { thread: { ...d.threads.dto(thread), deletedAt: null, originKind: null },
      ...(name === 'thread.idle' && { lastAssistantText: null }) } as never);
  const settle = async () => { for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve)); };
  d.threads.loseReply = true;
  await d.rpc('newAreaThread', { ...A, requestId: randomUUID() });
  const announced = [...d.threads.threads.values()].at(-1)!;
  await run('announcement', async () => { await emit('thread.created', announced); await settle(); });
  await d.rpc('newThread', { ...P, requestId: randomUUID() });
  d.threads.loseReply = false;
  await run('minute with a lost start', () => d.installation.host.harness.behavior.runSchedule('production-action-delivery'));
  // A thread of his own goes idle: GTD checks it for a suggestion.
  d.threads.add({ id: 'thr_his', title: 'His' });
  await emit('thread.created', d.threads.threads.get('thr_his')!);
  await run('suggestion check', async () => { await emit('thread.idle', d.threads.threads.get('thr_his')!); await settle(); });
  await run('done page', () => d.rpc('changeProject', { ...P, change: { kind: 'done' } }));
  await d.rpc('changeProject', { ...P, change: { kind: 'reopen' } });
  for (const thread of d.threads.threads.values()) if (thread.archived) Object.assign(thread, { archived: false });
  await d.installation.host.harness.behavior.runSchedule('production-action-delivery');
  await run('done tool', () => d.tool('gtd_change_project', { ...P, status: 'done' }));
  await run('minute after', () => d.installation.host.harness.behavior.runSchedule('production-action-delivery'));

  // A Project note dragged into Done, looked at twice a minute apart.
  let clock = Date.UTC(2026, 11, 11, 18);
  const host = new ThreadHost();
  const installation = new Installation({ sdk: host.sdk(), clock: () => clock,
    dependencies: { askActionThreadTitle: async () => { throw new Error('No model'); } } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  const dragged = installation.project('Projects/Active/Paint the fence.md', '## TODO\n\n');
  installation.folders.push('Projects/Active', 'Projects/Done');
  await installation.imported();
  host.add({ id: 'thr_quotes', title: 'Quotes', project: { source, id: dragged } });
  installation.host.bb.storage.database().prepare('INSERT OR REPLACE INTO gtd_thread_links VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('thr_quotes', 'project', source, dragged, 'Quotes', 0, clock, clock);
  const look = async () => { for (let i = 0; i < 3; i++) await installation.host.harness.behavior.runSchedule('production-action-delivery'); };
  await look();
  const text = installation.notes.get('Projects/Active/Paint the fence.md')!;
  installation.notes.delete('Projects/Active/Paint the fence.md');
  installation.notes.set('Projects/Done/Paint the fence.md', text);
  await look();
  clock += 60_000;
  host.every = [];
  await look();
  runs['drag into done'] = masked(host.every);
  assert.deepEqual(host.archived(), ['thr_quotes']);

  if (process.env.GTD_WRITE_BB_CALLS === '1') writeFileSync(record, JSON.stringify(runs, null, 2) + '\n');
  assert.deepEqual(runs, JSON.parse(readFileSync(record, 'utf8')));
});

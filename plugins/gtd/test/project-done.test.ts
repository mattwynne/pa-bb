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
  d.threads.failArchive = true;
  // The Project is Done before any thread is archived; an archive that fails leaves it Done.
  assert.deepEqual(await markDone(), { answer: partial, logs: [unconfirmed], archived: ['thr_archived'], asked: ['thr_by_id'] });
  assert.equal((await d.tool('gtd_list_projects', { status: 'done' })).projects[0].id, fence.id);
  d.threads.failArchive = false;
  // Done again on a Project already Done archives what is left.
  assert.deepEqual(await markDone(), { answer: done, logs: [],
    archived: ['thr_archived', 'thr_by_id', 'thr_by_path', 'thr_child', 'thr_fork'], asked: ['thr_by_id', 'thr_by_path'] });
  d.threads.add({ id: 'thr_later', project: fence });
  assert.deepEqual((await markDone()).asked, ['thr_later']);
  // A link GTD cannot read makes the listing incomplete: nothing is archived and the Project stays Done.
  d.threads.add({ id: 'thr_unreadable', project: { nonsense: true } }, { id: 'thr_last', project: fence });
  assert.deepEqual(await markDone(), { answer: partial, logs: [unconfirmed],
    archived: ['thr_archived', 'thr_by_id', 'thr_by_path', 'thr_child', 'thr_fork', 'thr_later'], asked: [] });
});

test('an agent\'s Done archives no thread', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_by_id', project: fence });
  const result = await effects(d, d.tool('gtd_change_project', { ...fence, status: 'done' }));
  assert.deepEqual(result, { answer: { state: 'applied', project: { id: fence.id, title: 'Paint the fence', status: 'done', areaIds: [], deferUntil: null } },
    logs: [], archived: [], asked: [] });
});

test('no archive failure reaches the log or the answer in its own words', async t => {
  const { d, fence } = await linked();
  t.after(() => d.dispose());
  d.threads.add({ id: 'thr_by_id', project: fence });
  d.threads.failArchive = true;
  await d.rpc('changeProject', { ...fence, change: { kind: 'done' } });
  assert.doesNotMatch(JSON.stringify(d.installation.host.harness.inspection.logEntries), /PRIVATE|Paint the fence/);
});

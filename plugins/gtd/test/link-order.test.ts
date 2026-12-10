// The order in which link changes on one thread are written, through the registered doors, on synthetic data. One change
// runs at a time per thread, in the order the calls arrived; a change that fails does not stop the next; another thread
// does not wait. Plan 046 recorded this as unpinned. (An explicit change and an automatic link are pinned in
// thread-suggestions.test.ts, whose fixture produces automatic links.)
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { doors, source } from './doors.ts';

const unconfirmed = 'Association was not confirmed. Refresh the thread before another change. Its coding environment was not moved.';

async function linked() {
  const d = await doors(i => { i.project('Projects/Fence.md'); i.project('Projects/Gate.md'); });
  const projects = (await d.tool('gtd_list_projects', { status: 'all' })).projects as { id: string; title: string }[];
  const id = (title: string) => projects.find(project => project.title === title)!.id;
  d.threads.add({ id: 'thr_one' }, { id: 'thr_two' });
  d.logs();
  /** Each link write as BB receives it: the thread, and the Project set or the link removed. */
  const writes: string[] = [];
  let hold: Promise<void> | undefined, release = () => {}, reached = () => {};
  const arrived = new Promise<void>(resolve => { reached = resolve; });
  d.threads.onLink = async (threadId, { set = {}, remove = [] }) => {
    const project = set.project as { id: string } | undefined;
    writes.push(`${threadId} ${project ? projects.find(row => row.id === project.id)!.title : 'none'} remove=${remove.join(',')}`);
    if (hold) { const held = hold; hold = undefined; reached(); await held; }
  };
  /** Hold the next link write until `release` is called. */
  const holdNext = () => { hold = new Promise<void>(resolve => { release = resolve; }); return { arrived, release: () => release() }; };
  return { d, fence: id('Fence'), gate: id('Gate'), writes, holdNext };
}

test('link changes on one thread are written one at a time, in the order they were called', async t => {
  const { d, fence, gate, writes, holdNext } = await linked();
  t.after(() => d.dispose());
  const held = holdNext();
  const first = d.rpc('associate', { threadId: 'thr_one', project: { source, id: fence } });
  await held.arrived;
  const second = d.tool('gtd_link_thread', { threadId: 'thr_one', project: { source, id: gate } });
  const third = d.rpc('associate', { threadId: 'thr_one', project: null });
  // Another thread does not wait.
  assert.equal(await d.rpc('associate', { threadId: 'thr_two', project: { source, id: gate } }), null);
  await setImmediate();
  assert.deepEqual(writes, ['thr_one Fence remove=area', 'thr_two Gate remove=area']);
  held.release();
  assert.deepEqual(await Promise.all([first, second, third]), [null,
    { threadId: 'thr_one', project: { source, id: gate }, threadLink: '@thread:thr_one' }, null]);
  assert.deepEqual(writes, ['thr_one Fence remove=area', 'thr_two Gate remove=area', 'thr_one Gate remove=area', 'thr_one none remove=project,area']);
  assert.deepEqual(await d.rpc('readThreadLinks', { threadIds: ['thr_one', 'thr_two'] }), { thr_one: {}, thr_two: { project: { source, id: gate } } });
  assert.deepEqual(d.logs(), []);
});

test('a link change that fails does not stop the next one on the thread', async t => {
  const { d, fence, gate, writes, holdNext } = await linked();
  t.after(() => d.dispose());
  const held = holdNext();
  const first = d.rpc('associate', { threadId: 'thr_one', project: { source, id: fence } });
  await held.arrived;
  const second = d.tool('gtd_link_thread', { threadId: 'thr_one', project: { source, id: gate } });
  d.threads.failLink = true;
  held.release();
  assert.deepEqual(await first, { thrown: unconfirmed });
  d.threads.failLink = false;
  assert.deepEqual(await second, { threadId: 'thr_one', project: { source, id: gate }, threadLink: '@thread:thr_one' });
  assert.deepEqual(writes, ['thr_one Fence remove=area', 'thr_one Gate remove=area']);
  assert.deepEqual(await d.rpc('readThreadLinks', { threadIds: ['thr_one'] }), { thr_one: { project: { source, id: gate } } });
  assert.deepEqual(d.logs(), ['warn GTD association unconfirmed']);
});

test('a suggestion decision waiting behind a link change sees the suggestion that change cleared', async t => {
  const { d, fence, gate, writes, holdNext } = await linked();
  t.after(() => d.dispose());
  const target = { kind: 'project' as const, source, id: gate };
  d.suggest('thr_one', target);
  const held = holdNext();
  const first = d.rpc('associate', { threadId: 'thr_one', project: { source, id: fence } });
  await held.arrived;
  const accept = d.rpc('decideThreadSuggestion', { threadId: 'thr_one', target, decision: 'accept' });
  held.release();
  assert.equal(await first, null);
  assert.deepEqual(await accept, { thrown: 'This suggestion is no longer available. Refresh the thread.' });
  assert.deepEqual(writes, ['thr_one Fence remove=area']);
  assert.deepEqual(await d.rpc('readThreadLinks', { threadIds: ['thr_one'] }), { thr_one: { project: { source, id: fence } } });
});

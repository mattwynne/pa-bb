import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { storedRequest } from '../features/support/stored-request.ts';
import { doors, source } from './doors.ts';

test('stored Project and Action requests deliver in dependency order after restart', async t => {
  const d = await doors(i => i.notes.set('Areas/Home.md', '## TODO\n\n'));
  t.after(() => d.dispose());
  const project = { kind: 'project' as const, source, id: 'Projects/Reading club.md' };
  const creation = randomUUID(), addition = randomUUID(), change = randomUUID();
  storedRequest(d.installation, { kind: 'project', requestId: creation, area: { source, id: 'Areas/Home.md' },
    projectId: project.id, name: 'Reading club' }, project);
  storedRequest(d.installation, { kind: 'add_action', requestId: addition, target: project, text: 'Book the room',
    afterProject: creation }, project, { dependency: creation });
  storedRequest(d.installation, { kind: 'change_action', requestId: change, action: { addedBy: addition },
    status: 'done' }, project, { dependency: addition });

  await d.installation.restart();
  await d.installation.host.harness.behavior.runSchedule('deliver-mutations');
  await d.installation.host.harness.behavior.runSchedule('deliver-mutations');
  assert.deepEqual(await d.plugin('listActions', project), [{ text: 'Book the room', status: 'done' }]);
  assert.equal(await d.plugin('mutationCommitState', { requestId: addition }), 'committed');
  assert.equal(await d.plugin('mutationCommitState', { requestId: change }), 'committed');
  assert.equal(await d.plugin('mutationCommitState', { requestId: change }, { pluginId: 'other' }), 'not_found');
  assert.deepEqual(await d.rpc('mutationCommitState', { requestId: change }),
    { thrown: 'Only BB plugins can submit or read these GTD commands.' });
});

test('a stored action change cannot edit by text when its prerequisite lacks a commit in the list generation', async t => {
  const project = { kind: 'project' as const, source, id: 'Projects/Fence.md' };
  const d = await doors(i => i.project(project.id, '## TODO\n\n- [ ] Paint the fence\n'));
  t.after(() => d.dispose());
  const addition = randomUUID(), change = randomUUID();
  storedRequest(d.installation, { kind: 'add_action', requestId: addition, target: project, text: 'Paint the fence' },
    project, { state: 'applied' });
  storedRequest(d.installation, { kind: 'change_action', requestId: change, action: { addedBy: addition },
    status: 'done' }, project, { dependency: addition });
  await d.installation.host.harness.behavior.runSchedule('deliver-mutations');

  assert.deepEqual(await d.plugin('listActions', project), [{ text: 'Paint the fence', status: 'todo' }]);
  assert.equal(await d.plugin('mutationCommitState', { requestId: change }), 'not_found');
  assert.deepEqual(await d.installation.cli('mutations', 'needing-attention'), [{
    requestId: change, command: { requestId: change, kind: 'change_action', action: { addedBy: addition }, status: 'done' },
  }]);
});

test('a failed stored request delays the next request for that target and retries after its backoff', async t => {
  const project = { kind: 'project' as const, source, id: 'Projects/Fence.md' };
  const other = { ...project, id: 'Projects/Gate.md' };
  const d = await doors(i => { i.project(project.id); i.project(other.id); });
  t.after(() => d.dispose());
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const db = d.installation.host.bb.storage.database();
  const requestId = randomUUID(), change = randomUUID(), otherRequest = randomUUID();
  storedRequest(d.installation, { kind: 'add_action', requestId, target: project, text: 'Buy paint' }, project);
  storedRequest(d.installation, { kind: 'change_action', requestId: change, action: { target: project, text: 'Buy paint' },
    status: 'done' }, project);
  storedRequest(d.installation, { kind: 'add_action', requestId: otherRequest, target: other, text: 'Oil the hinge' }, other);
  const drain = () => d.installation.host.harness.behavior.runSchedule('deliver-mutations');

  d.logs();
  db.exec('ALTER TABLE gtd_production_requests RENAME TO gtd_production_requests_away');
  await drain();
  db.exec('ALTER TABLE gtd_production_requests_away RENAME TO gtd_production_requests');
  assert.deepEqual(d.logs(), [requestId, otherRequest].map(id =>
    `warn GTD mutation stage=delivery outcome=retry requestId=${id}`));
  t.mock.timers.tick(4_999);
  await drain();
  assert.equal(await d.plugin('mutationCommitState', { requestId }), 'not_found');
  assert.equal(await d.plugin('mutationCommitState', { requestId: change }), 'not_found');
  assert.equal(await d.plugin('mutationCommitState', { requestId: otherRequest }), 'not_found');
  t.mock.timers.tick(1);
  await drain();
  await drain();
  assert.equal(await d.plugin('mutationCommitState', { requestId }), 'committed');
  assert.equal(await d.plugin('mutationCommitState', { requestId: change }), 'committed');
  assert.deepEqual(await d.plugin('listActions', project), [{ text: 'Buy paint', status: 'done' }]);
  assert.deepEqual(await d.plugin('listActions', other), [{ text: 'Oil the hinge', status: 'todo' }]);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Installation } from '../features/support/installation.ts';

test('durable project and action commands preserve their dependency order and replay the same handoff', async t => {
  const installation = new Installation();
  t.after(() => installation.host.harness.lifecycle.dispose());
  const area = { source: 'vault', id: 'Areas/School.md' };
  installation.notes.set(area.id, '# School\n\n## TODO\n\n');
  await installation.imported();
  const { harness, bb } = installation.host;
  const title = 'Open the reading club';
  // Inbox Zero proposes a note path; GTD keeps it as a reference to the Project it creates.
  const path = 'Projects/' + title + '.md';
  const owner = { source: 'vault', id: path, kind: 'project' };
  const input = { area, name: title, projectId: path, requestId: randomUUID() };
  const add = { requestId: randomUUID(), target: owner, text: 'Book the room', contexts: ['Email'], afterProject: input.requestId };
  const edit = { requestId: randomUUID(), action: { addedBy: add.requestId }, status: 'in_progress' };
  const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'inbox-zero' } };
  const other = { experimental_caller: { kind: 'plugin' as const, pluginId: 'other' } };
  const rpc = (name: string, input: any) => harness.behavior.callRpc(name, input, caller);
  const outcome = (requestId: string) => rpc('mutationOutcome', { requestId });
  await assert.rejects(harness.behavior.callRpc('requestProjectCreation', input), /Only BB plugins/);
  assert.equal(await rpc('requestProjectCreation', input), 'accepted');
  assert.equal(await rpc('requestProjectCreation', input), 'accepted');
  assert.equal(await rpc('requestProjectCreation', { ...input, name: 'Different' }), 'rejected');
  assert.equal(await harness.behavior.callRpc('mutationOutcome', { requestId: input.requestId }, other), 'not_found');
  assert.equal(await rpc('addAction', { ...add, afterProject: randomUUID() }), 'rejected');
  assert.equal(await rpc('addAction', add), 'accepted');
  assert.equal(await outcome(add.requestId), 'pending');
  // An edit of an added Action is accepted once GTD has created its Project.
  assert.equal(await rpc('changeAction', edit), 'rejected');
  await harness.behavior.runSchedule('deliver-mutations');
  for (const requestId of [input.requestId, add.requestId]) assert.equal(await outcome(requestId), 'applied');
  assert.equal(await rpc('changeAction', edit), 'accepted');
  assert.equal(await rpc('changeAction', edit), 'accepted');
  bb.storage.database().prepare('UPDATE gtd_mutations SET retry_at = 0').run();
  await harness.behavior.runSchedule('deliver-mutations');
  assert.equal(await outcome(edit.requestId), 'applied');
  // A replayed handoff changes nothing.
  assert.equal(await rpc('requestProjectCreation', input), 'accepted');
  const projects = (await rpc('listProjects', { status: 'all' }) as { projects: { id: string; title: string; areaIds?: string[] }[] }).projects
    .filter(project => project.title === title);
  assert.equal(projects.length, 1);
  // The Project is filed by the Area's ID; the path Inbox Zero used names the same Area.
  const areas = (await rpc('listAreas', {}) as { areas: { id: string; notePath?: string }[] }).areas;
  assert.deepEqual(projects[0].areaIds, [areas.find(row => row.notePath === area.id)!.id]);
  assert.equal(await rpc('resolveProjectReference', { source: 'vault', id: path }), projects[0].id);
  assert.deepEqual(await rpc('listActions', owner), [{ text: 'Book the room [[Contexts/Email]]', status: 'in_progress' }]);
});

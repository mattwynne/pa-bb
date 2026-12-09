import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { Installation } from '../features/support/installation.ts';

test('relationship tools share the UI read and apply checked batches without rewriting other rows', async t => {
  const area = { kind: 'area', source: 'vault', id: 'Areas/Learning.md' };
  const projectPath = 'Projects/Done/Workshop.md';
  const jo = 'People/Jo Example.md';
  const sam = 'People/Sam Example.md';
  const legacy = 'People/Jo Example/Meeting notes.md';
  const legacyRow = '| [[People/Jo Example/Meeting notes]] | Host |';
  const sections = new Map([[area.id, ''], [projectPath, '| Person | Role |\n| --- | --- |\n| [[People/Jo Example\\|Jo]] | Trainer |\n' + legacyRow]]);
  const version = (id: string) => createHash('sha256').update(id + sections.get(id)).digest('hex');
  let writes = 0;
  let lostReply = false;
  let readFailure = false;
  const installation = new Installation({ rpc: ({ method, input }) => {
      if (input?.heading !== 'relationships' || !['readNoteSection', 'writeNoteSection'].includes(method)) return;
      assert.equal(input.vaultId, 'vault');
      assert.ok(sections.has(input.path));
      if (method === 'readNoteSection') {
        if (readFailure) throw new Error('private-note-read-sentinel');
        return { hash: version(input.path), text: sections.get(input.path) };
      }
      assert.equal(method, 'writeNoteSection');
      assert.equal(input.expectedHash, version(input.path));
      writes++;
      sections.set(input.path, input.text);
      if (lostReply) throw new Error('private-note-save-sentinel');
      return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
  } });
  t.after(() => installation.host.harness.lifecycle.dispose());
  installation.folders.push('People', 'People/Jo Example');
  for (const path of [jo, sam, legacy]) installation.notes.set(path, '# Person\n');
  installation.notes.set(area.id, '## TODO\n\n');
  const project = { kind: 'project', source: 'vault', id: installation.project(projectPath) };
  await installation.imported();
  const host = installation.host;
  const tool = async (name: string, input: object) => {
    const result = await host.harness.behavior.callAgentTool(`gtd_${name}`, input);
    assert.ok(typeof result !== 'string' && !result.isError);
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  const update = (target: { kind: string; source: string; id: string }, changes: object[], reviewed = version(target.kind === 'project' ? projectPath : target.id), operationId = randomUUID()) =>
    tool('update_relationships', { ...target, version: reviewed, changes, operationId });
  const set = (person: string, role: string) => ({ operation: 'set', person, role });
  const remove = (person: string) => ({ operation: 'remove', person });
  {
    const initial = await tool('list_relationships', area);
    assert.deepEqual(initial, { state: 'ready', relationships: [], peopleFolder: 'People', version: version(area.id) });
    assert.deepEqual(await host.harness.behavior.callRpc('readRelationships', area), initial);
    const role = 'Ops | R&D *lead*';
    assert.equal((await update(area, [set(jo, role)])).outcome, 'saved_locally_pending_sync');
    assert.match(sections.get(area.id)!, /\[\[People\/Jo Example.md\]\]/);
    assert.deepEqual((await tool('list_relationships', area)).relationships, [{ person: jo, name: 'Jo Example', role }]);
    assert.deepEqual(await update(area, [remove(jo)], initial.version), { outcome: 'not_saved', reason: 'changed' });
    assert.deepEqual(await update(area, [set(jo, role)]), { outcome: 'unchanged' });

    assert.deepEqual(await update(project, [set(sam, 'Host'), set('People/Missing.md', 'Helper')]),
      { outcome: 'not_saved', reason: 'person_missing' });
    assert.deepEqual(await update(project, [set('Areas/Other.md', 'Helper')]),
      { outcome: 'not_saved', reason: 'outside_people_folder' });
    assert.deepEqual(await update(project, [set(legacy, 'Helper')]),
      { outcome: 'not_saved', reason: 'outside_people_folder' });
    assert.deepEqual((await tool('list_relationships', project)).relationships, [{ person: jo, name: 'Jo', role: 'Trainer' }]);
    assert.equal(writes, 1);
    const original = sections.get(projectPath)!;
    assert.equal((await update(project, [set(sam, 'Host')])).outcome, 'saved_locally_pending_sync');
    assert.ok(sections.get(projectPath)!.startsWith(original + '\n'));
    assert.equal((await update(project, [set(jo, 'Mentor'), remove(sam), remove(legacy)])).outcome, 'saved_locally_pending_sync');
    assert.ok(!sections.get(projectPath)!.includes(legacyRow));
    assert.deepEqual((await tool('list_relationships', project)).relationships, [{ person: jo, name: 'Jo', role: 'Mentor' }]);

    lostReply = true;
    const operationId = randomUUID();
    assert.deepEqual(await update(project, [remove(jo)], version(projectPath), operationId), { outcome: 'uncertain', operationId });
    assert.deepEqual((await tool('list_relationships', project)).relationships, []);
    assert.equal(writes, 4);

    sections.set(area.id, '| Person | Role |\n| --- | --- |\nUnexpected note content');
    assert.deepEqual(await tool('list_relationships', area), { state: 'invalid_section' });
    assert.deepEqual(await update(area, [remove(jo)]), { outcome: 'not_saved', reason: 'invalid_section' });
    readFailure = true;
    await assert.rejects(host.harness.behavior.callRpc('readRelationships', project), /Could not load relationships/);
    const logs = JSON.stringify(host.harness.inspection.logEntries);
    assert.match(logs, /GTD relationships_write uncertain/);
    assert.match(logs, /GTD relationships_read source_unavailable/);
    assert.doesNotMatch(logs, /sentinel|Workshop|Example/);
  }
});

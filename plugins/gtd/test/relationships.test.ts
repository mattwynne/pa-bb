import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';

test('relationship tools share the UI read and apply checked batches without rewriting other rows', async () => {
  const area = { kind: 'area', source: 'one', id: 'Life/Areas/Learning.md' };
  const project = { kind: 'project', source: 'one', id: 'Life/Projects/Done/Workshop.md' };
  const jo = 'Life/People/Jo Example.md';
  const sam = 'Life/People/Sam Example.md';
  const legacy = 'Life/People/Jo Example/Meeting notes.md';
  const legacyRow = '| [[People/Jo Example/Meeting notes]] | Host |';
  const sections = new Map([[area.id, ''], [project.id, '| Person | Role |\n| --- | --- |\n| [[People/Jo Example\\|Jo]] | Trainer |\n' + legacyRow]]);
  const version = (id: string) => createHash('sha256').update(id + sections.get(id)).digest('hex');
  const source = { vaultId: 'one', name: 'Vault', cloudConnected: false, enabled: false, phase: 'paused', lastSuccess: null, failure: null };
  let writes = 0;
  let lostReply = false;
  let readFailure = false;
  const host = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one/Life' }, sdk: { plugins: {
    async callRpc({ method, input }: any) {
      if (method === 'vaultLocations') return { vaults: [{ id: 'one', root: 'Life', name: 'Vault' }], incomplete: false };
      if (method === 'vaultInventory') {
        assert.deepEqual(input.folders, ['Life/People']);
        return { source, folders: ['Life/People'], incomplete: false,
          notes: [jo, sam, legacy].map(path => ({ path, properties: {}, malformed: false })) };
      }
      assert.equal(input.heading, 'relationships');
      assert.equal(input.vaultId, 'one');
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
    },
  } } });
  await plugin(host.bb);
  const tool = async (name: string, input: object) => {
    const result = await host.harness.behavior.callAgentTool(`gtd_${name}`, input);
    assert.ok(typeof result !== 'string' && !result.isError);
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  const update = (target: typeof area, changes: object[], reviewed = version(target.id), operationId = randomUUID()) =>
    tool('update_relationships', { ...target, version: reviewed, changes, operationId });
  const set = (person: string, role: string) => ({ operation: 'set', person, role });
  const remove = (person: string) => ({ operation: 'remove', person });
  try {
    const initial = await tool('list_relationships', area);
    assert.deepEqual(initial, { state: 'ready', relationships: [], peopleFolder: 'Life/People', version: version(area.id) });
    assert.deepEqual(await host.harness.behavior.callRpc('readRelationships', area), initial);
    const role = 'Ops | R&D *lead*';
    assert.equal((await update(area, [set(jo, role)])).outcome, 'saved_locally_pending_sync');
    assert.match(sections.get(area.id)!, /\[\[People\/Jo Example.md\]\]/);
    assert.deepEqual((await tool('list_relationships', area)).relationships, [{ person: jo, name: 'Jo Example', role }]);
    assert.deepEqual(await update(area, [remove(jo)], initial.version), { outcome: 'not_saved', reason: 'changed' });
    assert.deepEqual(await update(area, [set(jo, role)]), { outcome: 'unchanged' });

    assert.deepEqual(await update(project, [set(sam, 'Host'), set('Life/People/Missing.md', 'Helper')]),
      { outcome: 'not_saved', reason: 'person_missing' });
    assert.deepEqual(await update(project, [set('Life/Areas/Other.md', 'Helper')]),
      { outcome: 'not_saved', reason: 'outside_people_folder' });
    assert.deepEqual(await update(project, [set(legacy, 'Helper')]),
      { outcome: 'not_saved', reason: 'outside_people_folder' });
    assert.deepEqual((await tool('list_relationships', project)).relationships, [{ person: jo, name: 'Jo', role: 'Trainer' }]);
    assert.equal(writes, 1);
    const original = sections.get(project.id)!;
    assert.equal((await update(project, [set(sam, 'Host')])).outcome, 'saved_locally_pending_sync');
    assert.ok(sections.get(project.id)!.startsWith(original + '\n'));
    assert.equal((await update(project, [set(jo, 'Mentor'), remove(sam), remove(legacy)])).outcome, 'saved_locally_pending_sync');
    assert.ok(!sections.get(project.id)!.includes(legacyRow));
    assert.deepEqual((await tool('list_relationships', project)).relationships, [{ person: jo, name: 'Jo', role: 'Mentor' }]);

    lostReply = true;
    const operationId = randomUUID();
    assert.deepEqual(await update(project, [remove(jo)], version(project.id), operationId), { outcome: 'uncertain', operationId });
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
  } finally { await host.harness.lifecycle.dispose(); }
});

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';

test('durable project and action commands preserve their dependency order and replay the same handoff', async () => {
  const area = { source: 'one', id: 'Life/Areas/School.md' };
  const title = 'Open the reading club';
  const path = 'Life/Projects/' + title + '.md';
  const owner = { source: 'one', id: path, kind: 'project' };
  const notes = new Map<string, string>([[area.id, '# School']]);
  const requests = new Map<string, any>();
  const deliveries: string[] = [];
  const input = { area, name: title, projectId: path, requestId: randomUUID() };
  const add = { requestId: randomUUID(), target: owner, text: 'Book the room', contexts: ['Email'], afterProject: input.requestId };
  const edit = { requestId: randomUUID(), action: { addedBy: add.requestId }, status: 'in_progress' };
  const { bb, harness } = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one/Life' },
    sdk: { plugins: { async callRpc({ method, input }: any) {
      if (method === 'vaultLocations') return { vaults: [{ id: 'one', root: 'Life', name: 'Generated' }], incomplete: false };
      if (method === 'vaultInventory') return {
        source: { vaultId: 'one', name: 'Generated', cloudConnected: false, enabled: true, phase: 'idle', lastSuccess: null, failure: null },
        folders: ['Life/Projects', 'Life/Areas'],
        notes: [...notes.keys()].map(path => ({ path, properties: {}, malformed: false })), incomplete: false,
      };
      if (method === 'applyNoteChange') {
        deliveries.push(input.requestId);
        const previous = requests.get(input.requestId);
        if (previous) { assert.deepEqual(input, previous); return 'accepted'; }
        assert.equal(input.change.path, path);
        requests.set(input.requestId, input);
        if (input.change.kind === 'create') {
          assert.ok(!notes.has(path));
          notes.set(path, input.change.text);
          throw new Error('private synthetic lost reply after create');
        }
        const text = notes.get(path)!;
        assert.equal(input.change.expectedHash, createHash('sha256').update(text).digest('hex'));
        notes.set(path, text.split('## TODO')[0] + '## TODO\n\n' + input.change.text);
        return 'accepted';
      }
      assert.equal(method, 'readNoteSection');
      const text = notes.get(input.path)!;
      assert.equal(input.heading, 'TODO');
      return { hash: createHash('sha256').update(text).digest('hex'), text: text.split('## TODO\n')[1]?.trim() ?? '' };
    } } },
  });
  await plugin(bb);
  try {
    const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'inbox-zero' } };
    const other = { experimental_caller: { kind: 'plugin' as const, pluginId: 'other' } };
    const rpc = (name: string, input: any) => harness.behavior.callRpc(name, input, caller);
    const outcome = (requestId: string) => rpc('mutationOutcome', { requestId });
    await assert.rejects(harness.behavior.callRpc('requestProjectCreation', input), /Only BB plugins/);
    assert.equal(await rpc('requestProjectCreation', { ...input, projectId: 'Life/Other.md' }), 'rejected');
    assert.equal(await rpc('requestProjectCreation', input), 'accepted');
    assert.equal(await rpc('requestProjectCreation', input), 'accepted');
    assert.equal(await rpc('requestProjectCreation', { ...input, name: 'Different' }), 'rejected');
    assert.equal(await harness.behavior.callRpc('mutationOutcome', { requestId: input.requestId }, other), 'not_found');
    assert.equal(await rpc('addAction', { ...add, afterProject: randomUUID() }), 'rejected');
    assert.equal(await rpc('addAction', add), 'accepted');
    assert.equal(await rpc('changeAction', edit), 'accepted');
    assert.equal(await outcome(edit.requestId), 'pending');
    await harness.behavior.runSchedule('deliver-mutations');
    assert.deepEqual(deliveries, [input.requestId]);
    const database = bb.storage.database();
    database.prepare('UPDATE gtd_mutations SET retry_at = 0').run();
    await harness.behavior.runSchedule('deliver-mutations');
    assert.deepEqual(deliveries, [input.requestId, input.requestId, add.requestId, edit.requestId]);
    assert.equal(await outcome(edit.requestId), 'applied');
    assert.match(notes.get(path)!, /^---\narea: "Life\/Areas\/School.md"/);
    assert.deepEqual(await rpc('listActions', owner), [{ text: 'Book the room [[Contexts/Email]]', status: 'in_progress' }]);
    assert.doesNotMatch(JSON.stringify(harness.inspection.logEntries), /private synthetic lost reply/);
  } finally { await harness.lifecycle.dispose(); }
});

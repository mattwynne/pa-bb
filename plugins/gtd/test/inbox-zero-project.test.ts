import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';

test('only Inbox Zero can create one Area-linked project with its exact initial email action', async () => {
  const base = 'Life/Projects';
  const area = 'Life/Areas/School.md';
  const title = 'Open the reading club';
  const path = base + '/' + title + '.md';
  const link = 'https://app.fastmail.com/mail/Archive/Tmail.Mmail?u=10203040';
  const saves = new Map<string, { operationId: string; text: string }>();
  const { bb, harness } = createFakePluginHost({ pluginId: 'gtd', settings: { vaultId: 'one/Life' },
    sdk: { plugins: { async callRpc({ method, input }: any) {
      if (method === 'vaultLocations') return { vaults: [{ id: 'one', root: 'Life', name: 'Generated' }], incomplete: false };
      if (method === 'vaultInventory') return {
        source: { vaultId: 'one', name: 'Generated', cloudConnected: false, enabled: true, phase: 'idle', lastSuccess: null, failure: null },
        folders: [base, 'Life/Areas'],
        notes: [area, ...saves.keys()].map(path => ({ path, properties: {}, malformed: false })), incomplete: false,
      };
      if (method === 'createNote') {
        assert.equal(input.path, path);
        assert.equal(saves.has(path), false);
        saves.set(path, input);
        return { operationId: input.operationId, outcome: 'saved_locally_pending_sync' };
      }
      assert.equal(method, 'readNoteSection');
      const saved = saves.get(input.path)!;
      assert.equal(input.heading, 'TODO');
      return { hash: createHash('sha256').update(saved.text).digest('hex'), text: saved.text.split('## TODO\n')[1].trim() };
    } } },
  });
  await plugin(bb);
  try {
    const input = { source: 'one', id: area, name: title, expectedId: path, operationId: randomUUID(), action: 'Ask the librarian for a room', links: [link] };
    const caller = { experimental_caller: { kind: 'plugin' as const, pluginId: 'inbox-zero' } };
    await assert.rejects(() => harness.behavior.callRpc('inboxZeroCreateProject', input), /Only Inbox Zero/);
    assert.deepEqual(await harness.behavior.callRpc('inboxZeroCreateProject', { ...input, expectedId: 'Life/Other.md' }, caller), { state: 'blocked' });
    assert.equal(saves.size, 0);
    assert.deepEqual(await harness.behavior.callRpc('inboxZeroCreateProject', input, caller), { state: 'created', id: path });
    assert.equal(saves.get(path)?.operationId, input.operationId);
    assert.match(saves.get(path)?.text ?? '', /^---\narea: "Life\/Areas\/School.md"\n/);
    const snapshot = await harness.behavior.callRpc('readNoteActions', { source: input.source, id: path, kind: 'project' }) as { actions: { text: string }[] };
    assert.deepEqual(snapshot.actions.map(row => row.text), ['Ask the librarian for a room [Email 1](' + link + ')']);
    assert.deepEqual(await harness.behavior.callRpc('inboxZeroCreateProject', input, caller), { state: 'exists' });
    assert.equal(saves.size, 1);
  } finally { await harness.lifecycle.dispose(); }
});

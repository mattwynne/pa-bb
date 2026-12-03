import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { plugin } from '../server.ts';
import { CatalogFake, FilesFake, MemoryState } from './fakes.ts';

test('vault locations retain connected mirror identity while exposing actual marker-root names', async () => {
  const host = createFakePluginHost({ pluginId: 'obsidian' });
  const catalog = new CatalogFake(), files = new FilesFake();
  files.vaultRoots = async () => ({ roots: ['Notebooks/Field Notes', 'Work'], incomplete: false });
  await plugin(host.bb, { catalog, files, repository: new MemoryState() });
  try {
    await host.harness.behavior.callRpc('connect', { vaultId: 'one' });
    const agent = async (name: string, input: unknown) => {
      const result = await host.harness.behavior.callAgentTool(name, input);
      assert.ok(typeof result !== 'string' && !result.isError && result.content[0]?.type === 'text');
      return JSON.parse(result.content[0].text);
    };
    const catalogResult = await host.harness.behavior.callRpc('vaultLocations', null);
    assert.deepEqual(catalogResult, { vaults: [{ id: 'one', root: 'Notebooks/Field Notes', name: 'Field Notes' }, { id: 'one', root: 'Work', name: 'Work' }], incomplete: false });
    const choices = await agent('obsidian_list_vaults', {});
    assert.deepEqual(choices, catalogResult);
    files.notes.set('one/Notebooks/Field Notes/Projects/Survey.md', '# Survey\nObservations\n');
    const { id, root } = choices.vaults[0];
    const address = { vaultId: id, path: root + '/Projects/Survey.md' };
    const note = await agent('obsidian_read_note', address);
    const section = await host.harness.behavior.callRpc('readNoteSection', { ...address, heading: 'Survey' }, { experimental_caller: { kind: 'plugin', pluginId: 'gtd' } });
    assert.equal(note.text, '# Survey\nObservations\n');
    assert.deepEqual(section, { hash: note.hash, text: 'Observations' });
    catalog.value.sources[0].local.available = false;
    assert.deepEqual(await host.harness.behavior.callRpc('vaultLocations', null), { vaults: [], incomplete: true });
    assert.deepEqual(await agent('obsidian_list_vaults', {}), { vaults: [], incomplete: true });
    files.vaultRoots = async () => { throw new Error('sentinel-secret-root'); };
    catalog.value.sources[0].local.available = true;
    assert.deepEqual(await host.harness.behavior.callRpc('vaultLocations', null), { vaults: [], incomplete: true });
    assert.doesNotMatch(JSON.stringify(host.harness.inspection.logEntries), /sentinel/);
  } finally { await host.harness.lifecycle.dispose(); }
});

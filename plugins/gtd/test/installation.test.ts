// The synthetic installation's own waits, which the specs and these tests stand on.
import assert from 'node:assert/strict';
import test from 'node:test';
import { Installation } from '../features/support/installation.ts';

test('a projection has not settled while an Area that was only a folder waits for its note', async () => {
  let asked = false;
  const installation = new Installation({ rpc: async ({ method, input }) => {
    if (method !== 'createNote' || input.path !== 'Areas/Garden.md') return;
    asked = true;
    // Obsidian takes a moment to make the note, as it does on a busy machine.
    await new Promise(resolve => setTimeout(resolve, 100));
  } });
  installation.folders.push('Areas/Garden');
  installation.notes.set('Areas/Garden/Plan.md', '# Plan\n');
  await installation.startImport();
  await installation.projected();
  assert.ok(asked);
  assert.ok(installation.notes.has('Areas/Garden.md'));
  await installation.host.harness.lifecycle.dispose();
});

test('a projection settles while an Area that was only a folder is held for the owner', async () => {
  const installation = new Installation();
  installation.folders.push('Areas/Garden');
  installation.notes.set('Areas/Garden/Plan.md', '# Plan\n');
  installation.refuseNotes = true;
  await installation.startImport();
  const status = await installation.projected();
  assert.equal(status.areas.awaitingObsidian, 1);
  assert.notDeepEqual(status.areas.notUpdated, []);
  await installation.host.harness.lifecycle.dispose();
});

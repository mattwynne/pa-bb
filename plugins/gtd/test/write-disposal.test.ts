import test from 'node:test';
import assert from 'node:assert/strict';
import { Installation } from '../features/support/installation.ts';

test('native disposal drains an entered Area standard save', async () => {
  let release!: () => void, entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const pending = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const operationId = '12345678-1234-4123-8123-123456789abc';
  const installation = new Installation({ rpc: async ({ method }) => {
    if (method !== 'writeNoteSection') return;
    calls++;
    entered();
    await pending;
    return { operationId, outcome: 'saved_locally_pending_sync' };
  } });
  installation.notes.set('Areas/Work.md', '## Standard\n\n');
  await installation.imported();
  const host = installation.host;
  const [work] = (await host.harness.behavior.callRpc('listAreas', {}) as { areas: { id: string }[] }).areas;
  // The Standard stays in the Area's note, found by the Area's ID.
  const request = host.harness.behavior.callRpc('saveAreaStandard', {
    source: 'vault', id: work.id, text: 'Practice weekly.', expectedHash: 'a'.repeat(64), operationId,
  });
  await Promise.race([ready, request.then(() => assert.fail('The save returned before reaching Obsidian'))]);
  let stopped = false;
  const disposal = host.harness.lifecycle.dispose().then(() => { stopped = true; });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(stopped, false);
  release();
  await request;
  await disposal;
  assert.equal(calls, 1);
});

import assert from 'node:assert/strict';
import test from 'node:test';
import { BackupRun } from '../core/backup-run.js';
import type { BackupPlan, OngoingBackupRepositoryPort } from '../core/ports.js';

test('an interrupted push is read back before another push is attempted', async () => {
  const plan: BackupPlan = {
    source: { kind: 'folder', path: '/source' },
    destination: { remote: 'example.invalid:repo.git', branch: 'main' },
    exclusions: [],
  };
  const commit = '123';
  let remote: string = 'previous';
  let pushes = 0;
  const repository: OngoingBackupRepositoryPort = {
    async conflictStatus() { return undefined; },
    async reconcile() { return { state: 'ready', commit, remoteCommit: remote }; },
    async localHead() { return commit; },
    async remoteHead() { return remote; },
    async captureDelta() { throw new Error('Retry must not capture source changes.'); },
    async push(destination, expected) {
      assert.deepEqual(destination, plan.destination);
      assert.equal(expected, commit);
      pushes += 1;
      remote = commit;
      throw new Error('Connection interrupted after remote accepted the commit.');
    },
  };
  const run = new BackupRun(plan, {
    async capture() { throw new Error('Retry must not read the source.'); },
  }, repository, {
    async load() { return undefined; },
    async save() { throw new Error('Retry must not replace the source manifest.'); },
  });
  assert.deepEqual(await run.retryDelivery(), { state: 'delivered', commit });
  assert.deepEqual(await run.retryDelivery(), { state: 'delivered', commit });
  assert.equal(pushes, 1);
});

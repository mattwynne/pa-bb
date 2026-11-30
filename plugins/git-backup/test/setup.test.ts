import assert from 'node:assert/strict';
import test from 'node:test';
import type { BackupPlan, BackupRepositoryPort, SourceSnapshot } from '../core/ports.js';
import { BackupSetup } from '../core/setup.js';

function fixture() {
  const plan: BackupPlan = {
    source: { kind: 'folder', path: '/source' },
    destination: { remote: 'example.invalid:repo.git', branch: 'main' },
    exclusions: ['scratch.tmp'],
  };
  const snapshot = (contents: string): SourceSnapshot => ({
    directory: '/source', identity: '1:1',
    files: [{ path: 'note.md', bytes: Buffer.from(contents), executable: false }],
  });
  const state = { head: null as string | null, snapshot: snapshot('reviewed'), writes: [] as string[] };
  const repo: BackupRepositoryPort = {
    async remoteHead() { return state.head; },
    async compareBaseline() { return { added: [], modified: ['note.md'], retained: 1 }; },
    async firstSnapshot(destination) {
      state.writes.push(destination.branch);
      return 'local-commit';
    },
    async push(destination) { state.writes.push(destination.remote); },
  };
  const setup = new BackupSetup({ async capture() { return state.snapshot; } }, repo, {
    async load() { return undefined; },
    async save() { state.writes.push('save manifest'); },
  });
  return { setup, state, plan, snapshot };
}

test('a change in reviewed file bytes invalidates the preview before any backup write', async () => {
  const { setup, state, plan, snapshot } = fixture();
  const preview = await setup.review(plan);
  state.snapshot = snapshot('later edit');
  await assert.rejects(setup.enable(preview.id), { code: 'source_changed' });
  assert.deepEqual(state.writes, []);
});

test('a destination branch that appears after review is preserved', async () => {
  const { setup, state, plan } = fixture();
  const preview = await setup.review(plan);
  state.head = 'another-commit';
  await assert.rejects(setup.enable(preview.id), { code: 'destination_changed' });
  assert.deepEqual(state.writes, []);
});

test('a reviewed existing branch is pinned and previews additions and edits separately', async () => {
  const { setup, state, plan } = fixture();
  state.head = 'existing-tip';
  const preview = await setup.review(plan);
  assert.deepEqual(preview.changes, { baseline: 'existing-tip', added: [], modified: ['note.md'], retained: 1 });
  state.head = 'advanced-tip';
  await assert.rejects(setup.enable(preview.id), { code: 'destination_changed' });
  assert.deepEqual(state.writes, []);
});

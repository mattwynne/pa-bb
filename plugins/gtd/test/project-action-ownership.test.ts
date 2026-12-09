import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import Database from 'better-sqlite3';
import { productionActionRegistry } from '../adapters/project-action-registry.ts';
import { Installation } from '../features/support/installation.ts';

const source = 'fixture';
const selected = { source, id: 'Life/Projects/Active/Paint.md', kind: 'project' as const };
const projectId = 'project-7502585e-65a4-4cf6-93d0-61af616d9336';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

test('an Area TODO is imported into GTD ownership, saves through it with a receipt that survives restart, and is released', async t => {
  const installation = new Installation();
  t.after(() => installation.host.harness.lifecycle.dispose());
  const area = 'Areas/Workshop.md';
  installation.notes.set(area, `---\nid: area-${randomUUID()}\n---\n\n## TODO\n\n- [ ] Lock up\n`);
  await installation.imported();
  const preview = await installation.cli('ownership', 'preview', '--area', area);
  assert.equal(preview.state, 'reviewed', JSON.stringify(preview));
  assert.equal((await installation.cli('ownership', 'activate', '--area', area, '--revision', preview.reviewRevision)).state, 'owned');
  const operationId = '0193a5c0-0000-7000-8000-000000000001';
  const added = await installation.tool('gtd_add_action', { kind: 'area', source: 'vault', id: area, text: 'Oil the hinges', operationId });
  assert.equal(added.outcome, 'saved_locally_pending_sync', JSON.stringify(added));
  await installation.restart();
  const receipt = await installation.tool('gtd_inspect_action_save', { operationId });
  assert.deepEqual([receipt.domainCommit, receipt.status, receipt.delivery], ['committed', 'confirmed_local_save', 'applied']);
  assert.equal((await installation.cli('ownership', 'status', '--area', area)).state, 'owned');
  assert.match(installation.notes.get(area)!, /^- \[ \] Oil the hinges$/m);
  const release = await installation.cli('ownership', 'release-preview', '--area', area);
  assert.equal(release.state, 'reviewed', JSON.stringify(release));
  assert.equal((await installation.cli('ownership', 'release', '--area', area, '--revision', release.reviewRevision)).state, 'released');
  assert.equal((await installation.cli('ownership', 'status', '--area', area)).state, 'released');
});

test('pilot migration preserves denials and archives the original checkpoint', () => {
  for (const priorDenial of ['pilot hold', 'scope record'] as const) {
    const db = new Database(':memory:');
    try {
      db.exec(`CREATE TABLE gtd_production_owner (slot INTEGER PRIMARY KEY CHECK(slot = 1), checkpoint TEXT NOT NULL) STRICT;
        CREATE TABLE gtd_production_scope_access (
          source TEXT NOT NULL, root TEXT NOT NULL, fingerprint TEXT, PRIMARY KEY (source, root)
        ) STRICT`);
      const checkpoint = JSON.stringify({ active: true, generation: randomUUID(), source, root: 'Life', path: selected.id,
        projectId, fingerprint: sha('pilot directory'), ...(priorDenial === 'pilot hold' && { hold: 'scope' }) });
      db.prepare('INSERT INTO gtd_production_owner VALUES (1, ?)').run(checkpoint);
      if (priorDenial === 'scope record') db.prepare('INSERT INTO gtd_production_scope_access VALUES (?, ?, NULL)').run(source, 'Life');
      const registry = productionActionRegistry(db);
      assert.equal(registry.hasActive(), true);
      assert.deepEqual(registry.scopeAccess(source, 'Life'), priorDenial === 'scope record' ? { fingerprint: null } : undefined);
      assert.deepEqual(db.prepare('SELECT checkpoint FROM gtd_production_v1_checkpoint').get(), { checkpoint });
    } finally { db.close(); }
  }
});

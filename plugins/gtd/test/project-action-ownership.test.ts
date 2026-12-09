import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import Database from 'better-sqlite3';
import { productionActionRegistry } from '../adapters/project-action-registry.ts';

const source = 'fixture';
const selected = { source, id: 'Life/Projects/Active/Paint.md', kind: 'project' as const };
const projectId = 'project-7502585e-65a4-4cf6-93d0-61af616d9336';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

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

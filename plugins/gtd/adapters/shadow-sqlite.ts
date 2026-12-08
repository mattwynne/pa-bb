import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ShadowStore } from '../application/shadow.ts';
import type { Candidate, RecordKind } from '../domain/shadow.ts';
import { sqliteShadowActionStore } from './action-sqlite.ts';

type ShadowDb = Pick<Database.Database, 'exec' | 'prepare' | 'transaction'>;

function reservedIdentities(db: ShadowDb) {
  db.exec(`CREATE TABLE IF NOT EXISTS gtd_shadow_identities (
    scope TEXT NOT NULL, kind TEXT NOT NULL, evidence_key TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
    PRIMARY KEY(scope, kind, evidence_key)
  ) STRICT`);
  const identity = db.prepare<[string, RecordKind, string], { id: string }>(
    'SELECT id FROM gtd_shadow_identities WHERE scope = ? AND kind = ? AND evidence_key = ?');
  const insert = db.prepare('INSERT INTO gtd_shadow_identities VALUES (?, ?, ?, ?)');
  return (scope: string, kind: RecordKind, key: string) => {
    const existing = identity.get(scope, kind, key);
    if (existing) return existing.id;
    const id = randomUUID();
    insert.run(scope, kind, key, id);
    return id;
  };
}

export function reserveReviewIds(db: ShadowDb, scope: string,
  candidates: { kind: 'project' | 'area'; key: string }[]) {
  const reserve = reservedIdentities(db);
  return db.transaction(() => candidates.map(({ kind, key }) => `${kind}-${reserve(scope, kind, key)}`)).immediate();
}

// Scope is an adapter-owned key for the exact authorized dataset. IDs and
// baselines are private to this database and are never looked up by live GTD.
export function shadowStore(db: ShadowDb): ShadowStore {
  const reserve = reservedIdentities(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS gtd_shadow_snapshots (
      scope TEXT PRIMARY KEY, records TEXT NOT NULL, evidence TEXT NOT NULL
    ) STRICT;
  `);
  const actions = sqliteShadowActionStore(db);
  const read = db.prepare<[string], { records: string; evidence: string }>(
    'SELECT records, evidence FROM gtd_shadow_snapshots WHERE scope = ?');
  const save = db.prepare(`
    INSERT INTO gtd_shadow_snapshots VALUES (?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET records = excluded.records, evidence = excluded.evidence
    WHERE records != excluded.records OR evidence != excluded.evidence`);
  return {
    transaction: (scope, stage) => db.transaction(() => {
      const old = read.get(scope);
      return stage({
        previous: old ? JSON.parse(old.evidence) : null,
        reserve: ({ kind, key }) => reserve(scope, kind, key),
        actions,
        save: (records, snapshot) => save.run(scope, JSON.stringify(records), JSON.stringify(snapshot)),
        readRecords: () => JSON.parse(read.get(scope)!.records) as Candidate[],
      });
    }).immediate(),
  };
}

import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { actionApplication } from '../application/actions.ts';
import { sameValues, type ActionOwner } from '../domain/action.ts';
import type { Candidate, Identity, Observation, RecordKind } from '../domain/shadow.ts';
import { sqliteActionStore } from './action-sqlite.ts';

export type ShadowDb = Pick<Database.Database, 'exec' | 'prepare' | 'transaction'>;
export class ShadowHold extends Error {
  constructor(readonly reason: string, readonly record?: Identity, readonly path?: string) { super(reason); }
}

// Scope is an adapter-owned key for the exact authorized dataset. IDs and
// baselines are private to this database and are never looked up by live GTD.
export function shadowStore(db: ShadowDb) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gtd_shadow_identities (
      scope TEXT NOT NULL, kind TEXT NOT NULL, evidence_key TEXT NOT NULL, id TEXT NOT NULL UNIQUE,
      PRIMARY KEY(scope, kind, evidence_key)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_shadow_snapshots (
      scope TEXT PRIMARY KEY, records TEXT NOT NULL, evidence TEXT NOT NULL
    ) STRICT;
  `);
  const actionStore = sqliteActionStore(db, 'shadow');
  const actions = actionApplication(actionStore, randomUUID);
  const identity = db.prepare<[string, RecordKind, string], { id: string }>(
    'SELECT id FROM gtd_shadow_identities WHERE scope = ? AND kind = ? AND evidence_key = ?');
  const reserve = db.prepare('INSERT INTO gtd_shadow_identities VALUES (?, ?, ?, ?)');
  const read = db.prepare<[string], { records: string; evidence: string }>(
    'SELECT records, evidence FROM gtd_shadow_snapshots WHERE scope = ?');
  const save = db.prepare(`
    INSERT INTO gtd_shadow_snapshots VALUES (?, ?, ?)
    ON CONFLICT(scope) DO UPDATE SET records = excluded.records, evidence = excluded.evidence
    WHERE records != excluded.records OR evidence != excluded.evidence`);
  const stage = <T>(scope: string, observations: Observation[],
    review: (records: Candidate[], previousEvidence: unknown, queries: typeof actions.queries) => T) => db.transaction(() => {
    const old = read.get(scope);
    const prior = new Map((old ? JSON.parse(old.records) as Candidate[] : []).map(row => [row.id, row]));
    const ids = new Map<string, string>();
    for (const { kind, key } of observations) {
      const existing = identity.get(scope, kind, key);
      const id = existing?.id ?? randomUUID();
      if (!existing) reserve.run(scope, kind, key, id);
      ids.set(key, id);
    }
    const resolve = (key: string) => {
      const id = ids.get(key);
      if (!id) throw new ShadowHold('unresolved_reference');
      return id;
    };
    const records = observations.map((row): Candidate => {
      const id = resolve(row.key);
      if ((row.kind === 'project' || row.kind === 'area') && row.actions !== undefined) {
        const owner: ActionOwner = { kind: row.kind, id };
        const baseline = actionStore.read(owner) ? actions.queries.list(owner).map(({ id, title, status, contexts }) => ({ id, title, status, contexts })) : undefined;
        if (!baseline || row.actions.length !== baseline.length || row.actions.some((action, i) => !sameValues(action, baseline![i]))) {
          const result = actions.commands.execute({ kind: 'reconcile', requestId: randomUUID(), owner, actions: row.actions, baseline });
          if ('reason' in result) throw new ShadowHold(result.reason, row);
        }
        const roles = (row.roles ?? []).map(role => ({ ...role, person: resolve(role.person) }));
        if (row.kind === 'project') return { ...row, id, roles,
          areas: row.areas.map(resolve), areaGroups: row.areaGroups.map(resolve) };
        return { ...row, id, roles };
      }
      return { ...row, id };
    });
    const current = new Set(records.map(row => row.id));
    for (const row of prior.values()) {
      if (row.certainty === 'declared' && !current.has(row.id)) throw new ShadowHold('established_identity_missing', row);
    }
    const evidence = review(records, old && JSON.parse(old.evidence), actions.queries);
    save.run(scope, JSON.stringify(records), JSON.stringify(evidence));
    return evidence;
  }).immediate();
  return { stage };
}

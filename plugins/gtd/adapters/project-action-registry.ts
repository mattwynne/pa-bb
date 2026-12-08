import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { BoundAction } from '../domain/action.ts';
import { pathKey } from './cohort-vault.ts';

type Db = ReturnType<BbPluginApi['storage']['database']>;
export type Binding = { source: string; root: string; projectsFolder: string; areasFolder: string; path: string; projectId: string; fingerprint: string };
export type Attempt = { requestId: string; operationId: string; expectedHash: string; text: string; actions: BoundAction[] };
export type HoldReason = 'active_owner_exists' | 'binding' | 'scope' | 'inventory' | 'legacy_pending' | 'pending'
  | 'revision_changed' | 'section' | 'conflict' | 'observation' | 'receipt' | 'unavailable';
export type Registry = Binding & { generation: string; active: boolean;
  baseline: { hash: string; text: string; actions: BoundAction[] }; observation: number; attempt?: Attempt;
  hold?: HoldReason; identityHeld?: boolean };

const exists = (db: Db, table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
const original = (db: Db) => exists(db, 'gtd_production_owner')
  ? db.prepare<[], { checkpoint: string }>('SELECT checkpoint FROM gtd_production_owner WHERE slot = 1').get() : undefined;
const decode = ({ checkpoint }: { checkpoint: string }) => JSON.parse(checkpoint) as Registry;
export const projectIdKey = (id: string) => id.toLowerCase();

export function hasProductionActionOwners(db: Db) {
  if (exists(db, 'gtd_production_owners'))
    return !!db.prepare('SELECT 1 FROM gtd_production_owners WHERE active = 1 LIMIT 1').get();
  const prior = original(db);
  return !!prior && decode(prior).active;
}

export function productionActionRegistry(db: Db) {
  const write = (row: Registry) => db.prepare(`INSERT INTO gtd_production_owners
    (generation, source, path, path_key, project_key, active, checkpoint) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(generation) DO UPDATE SET active = excluded.active, checkpoint = excluded.checkpoint`)
    .run(row.generation, row.source, row.path, pathKey(row.path), projectIdKey(row.projectId), Number(row.active), JSON.stringify(row));
  db.transaction(() => {
    if (exists(db, 'gtd_production_owners')) return;
    db.exec(`CREATE TABLE gtd_production_owners (
      generation TEXT PRIMARY KEY, source TEXT NOT NULL, path TEXT NOT NULL, path_key TEXT NOT NULL,
      project_key TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0, 1)), checkpoint TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX gtd_production_active_path ON gtd_production_owners(source, path_key) WHERE active = 1;
    CREATE UNIQUE INDEX gtd_production_active_id ON gtd_production_owners(source, project_key) WHERE active = 1;
    CREATE INDEX gtd_production_owner_path ON gtd_production_owners(path, source);`);
    // Copy only the checkpoint. The generation already owns the action rows,
    // command journal, pending request and exact save operation.
    const prior = original(db);
    if (prior) write(decode(prior));
  }).immediate();

  db.exec(`CREATE TABLE IF NOT EXISTS gtd_production_scope_access (
    source TEXT NOT NULL, root TEXT NOT NULL, fingerprint TEXT, PRIMARY KEY (source, root)
  ) STRICT`);
  const get = (sql: string, ...args: string[]) => {
    const result = db.prepare<string[], { checkpoint: string }>(sql).get(...args);
    return result && decode(result);
  };
  return {
    put: write,
    scopeAccess: (source: string, root: string) => db.prepare<[string, string], { fingerprint: string | null }>(
      'SELECT fingerprint FROM gtd_production_scope_access WHERE source = ? AND root = ?').get(source, root),
    recordScopeAccess: (source: string, root: string, fingerprint: string | null) => db.prepare(
      `INSERT INTO gtd_production_scope_access VALUES (?, ?, ?) ON CONFLICT(source, root)
       DO UPDATE SET fingerprint = excluded.fingerprint WHERE fingerprint IS NOT excluded.fingerprint`).run(source, root, fingerprint),
    generation: (id: string) => get('SELECT checkpoint FROM gtd_production_owners WHERE generation = ?', id),
    activePath: (source: string, key: string) => get(
      'SELECT checkpoint FROM gtd_production_owners WHERE active = 1 AND source = ? AND path_key = ?', source, key),
    hasId: (source: string, id: string) => !!db.prepare(
      'SELECT 1 FROM gtd_production_owners WHERE active = 1 AND source = ? AND project_key = ?').get(source, projectIdKey(id)),
    activeBindings: (source: string) => db.prepare<[string], { path: string; project_key: string }>(
      'SELECT path, project_key FROM gtd_production_owners WHERE active = 1 AND source = ?').all(source),
    path: (path: string, source?: string) => db.prepare<[string, string | null], { checkpoint: string }>(
      `SELECT checkpoint FROM gtd_production_owners
       WHERE rowid IN (SELECT max(rowid) FROM gtd_production_owners
         WHERE path = ? AND source = coalesce(?, source) GROUP BY source) LIMIT 2`).all(path, source ?? null).map(decode),
    page: (limit: number, offset: number, active: boolean) => db.prepare<[number, number], { checkpoint: string }>(
      `SELECT checkpoint FROM gtd_production_owners ${active ? 'WHERE active = 1' : ''}
       ORDER BY rowid DESC LIMIT ? OFFSET ?`).all(limit, offset).map(decode),
    hasActive: () => !!db.prepare('SELECT 1 FROM gtd_production_owners WHERE active = 1 LIMIT 1').get(),
  };
}

import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { BoundAction } from '../domain/action.ts';
import { pathKey } from '../core/path-key.ts';
import type { TodoNewline } from './todo-section.ts';

type Db = ReturnType<BbPluginApi['storage']['database']>;
export type Binding = { source: string; root: string; projectsFolder: string; areasFolder: string; path: string; fingerprint: string } &
  ({ kind?: 'project'; projectId: string } | { kind: 'area'; areaId: string; undeclared?: true });
export const bindingId = (binding: Binding) => binding.kind === 'area' ? binding.areaId : binding.projectId;
/** Whether an owner is a Project's or an Area's. Owners from before Areas had owners are Projects'. */
export type OwnerKind = NonNullable<Binding['kind']>;
export const ownerKind = (binding: Binding): OwnerKind => binding.kind ?? 'project';
/** Whether a note's properties carry this binding's identity. An Area GTD identified without an `id` in its note has none. */
export const sameIdentity = (binding: Binding, properties: Record<string, unknown>) =>
  binding.kind === 'area' && binding.undeclared ? properties.id === undefined : properties.id === bindingId(binding);
export type Attempt = { requestId?: string; operationId: string; expectedHash: string; text: string; actions: BoundAction[] };
type OwnedMove = { planId: string; destination: string; expectedHash: string; folderOperation?: string };
export type HoldReason = 'active_owner_exists' | 'binding' | 'scope' | 'inventory' | 'legacy_pending' | 'pending'
  | 'revision_changed' | 'section' | 'conflict' | 'observation' | 'receipt' | 'unavailable'
  | 'heading_missing' | 'first_task' | 'duplicate_action' | 'gtd_fault';
export type Registry = Binding & { generation: string; active: boolean;
  localOnly?: true;
  baseline: { hash: string; text: string; actions: BoundAction[]; newline?: TodoNewline; missing?: true };
  observation: number; attempt?: Attempt; move?: OwnedMove;
  hold?: HoldReason; identityHeld?: boolean };

const exists = (db: Db, table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
const pilot = (db: Db) => exists(db, 'gtd_production_owner')
  ? db.prepare<[], { checkpoint: string }>('SELECT checkpoint FROM gtd_production_owner WHERE slot = 1').get() : undefined;
const decode = ({ checkpoint }: { checkpoint: string }) => JSON.parse(checkpoint) as Registry;
export const projectIdKey = (id: string) => id.toLowerCase();
/** The binding an owner row records: where its note is, and whose it is. */
export function bindingOf(row: Registry): Binding {
  const { source, root, projectsFolder, areasFolder, path, fingerprint } = row;
  const target = { source, root, projectsFolder, areasFolder, path };
  return row.kind === 'area' ? { ...target, kind: 'area', areaId: row.areaId, fingerprint }
    : { ...target, projectId: row.projectId, fingerprint };
}

export function productionActionRegistry(db: Db) {
  const write = (row: Registry) => db.prepare(`INSERT INTO gtd_production_owners
    (generation, source, path, path_key, project_key, active, checkpoint) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(generation) DO UPDATE SET path = excluded.path, path_key = excluded.path_key,
      active = excluded.active, checkpoint = excluded.checkpoint`)
    .run(row.generation, row.source, row.path, pathKey(row.path), projectIdKey(bindingId(row)), Number(row.active), JSON.stringify(row));
  db.transaction(() => {
    const prior = pilot(db);
    if (!exists(db, 'gtd_production_owners')) {
      db.exec(`CREATE TABLE gtd_production_owners (
        generation TEXT PRIMARY KEY, source TEXT NOT NULL, path TEXT NOT NULL, path_key TEXT NOT NULL,
        project_key TEXT NOT NULL, active INTEGER NOT NULL CHECK(active IN (0, 1)), checkpoint TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX gtd_production_active_path ON gtd_production_owners(source, path_key) WHERE active = 1;
      CREATE UNIQUE INDEX gtd_production_active_id ON gtd_production_owners(source, project_key) WHERE active = 1;
      CREATE INDEX gtd_production_owner_path ON gtd_production_owners(path, source);`);
      // The generation already owns the action rows, requests and save operation.
      if (prior) {
        const row = decode(prior);
        write({ ...row, ...(row.hold === 'binding' && { identityHeld: true }) });
      }
    }
    db.exec(`CREATE TABLE IF NOT EXISTS gtd_production_scope_access (
      source TEXT NOT NULL, root TEXT NOT NULL, fingerprint TEXT, PRIMARY KEY (source, root)
    ) STRICT`);
    if (prior) {
      const row = decode(prior);
      const entry = db.prepare<[string], { checkpoint: string }>(
        'SELECT checkpoint FROM gtd_production_owners WHERE generation = ? AND active = 1').get(row.generation);
      const active = entry && decode(entry);
      // The pilot checked this exact fingerprint at cutover. A scope hold
      // or any later persisted access decision takes precedence over it.
      if (row.active && row.hold !== 'scope' && active && active.hold !== 'scope' &&
          active.source === row.source && active.root === row.root && active.fingerprint === row.fingerprint)
        db.prepare('INSERT OR IGNORE INTO gtd_production_scope_access VALUES (?, ?, ?)').run(row.source, row.root, row.fingerprint);
    }
    if (!exists(db, 'gtd_production_v1_checkpoint')) {
      if (exists(db, 'gtd_production_owner'))
        db.exec('ALTER TABLE gtd_production_owner RENAME TO gtd_production_v1_checkpoint');
      else db.exec(`CREATE TABLE gtd_production_v1_checkpoint (
        slot INTEGER PRIMARY KEY CHECK(slot = 1), checkpoint TEXT NOT NULL
      ) STRICT`);
      // SQLite rejects the pilot's CREATE TABLE IF NOT EXISTS when its name
      // belongs to an index. Stop v1 at startup before it can route any writes.
      db.exec('CREATE UNIQUE INDEX gtd_production_owner ON gtd_production_v1_checkpoint(slot)');
    }
  }).immediate();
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
    activeBindings: (source: string) => db.prepare<[string], {
      path: string; project_key: string; kind: 'project' | 'area'; move_destination: string | null; move_plan: string | null;
    }>(`SELECT path, project_key, json_extract(checkpoint, '$.move.destination') AS move_destination,
        coalesce(json_extract(checkpoint, '$.kind'), 'project') AS kind,
        json_extract(checkpoint, '$.move.planId') AS move_plan
      FROM gtd_production_owners WHERE active = 1 AND source = ? AND json_extract(checkpoint, '$.localOnly') IS NULL`).all(source),
    path: (path: string, source?: string) => db.prepare<[string, string | null], { checkpoint: string }>(
      `SELECT checkpoint FROM (
         SELECT checkpoint, row_number() OVER (PARTITION BY source ORDER BY active DESC, rowid DESC) AS preference
         FROM gtd_production_owners WHERE path = ? AND source = coalesce(?, source)
       ) WHERE preference = 1 LIMIT 2`).all(path, source ?? null).map(decode),
    page: (limit: number, offset: number, active: boolean) => db.prepare<[number, number], { checkpoint: string }>(
      `SELECT checkpoint FROM gtd_production_owners ${active ? 'WHERE active = 1' : ''}
       ORDER BY rowid DESC LIMIT ? OFFSET ?`).all(limit, offset).map(decode),
    hasActive: () => !!db.prepare('SELECT 1 FROM gtd_production_owners WHERE active = 1 LIMIT 1').get(),
  };
}

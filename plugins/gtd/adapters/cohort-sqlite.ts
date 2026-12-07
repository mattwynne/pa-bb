import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { ActionOwner, BoundAction } from '../domain/action.ts';
import type { LinkWrite } from '../application/cohort-values.ts';
import type { CorrespondenceSections, Request, State } from './cohort-checkpoint.ts';
import { sqliteActionStore } from './action-sqlite.ts';

type Database = ReturnType<BbPluginApi['storage']['database']>;

export function hasCohort(db: Database) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gtd_cohort_scope'").get();
}

export function cohortStore(db: Database, parsed: { project: { id: string; path: string }; generation: string; areaActions?: true; area: { id: string; path: string }; people?: unknown }) {
  const { project, generation } = parsed;
  const manifestRecord = JSON.stringify(parsed);
  db.exec(`
    CREATE TABLE IF NOT EXISTS gtd_cohort_scope (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), manifest TEXT NOT NULL, state TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_cohort_requests (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL, state TEXT NOT NULL, action_id TEXT, effect TEXT NOT NULL, save_id TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_cohort_values (
      kind TEXT NOT NULL CHECK (kind IN ('project', 'area')), id TEXT NOT NULL, records TEXT NOT NULL,
      PRIMARY KEY(kind, id)
    ) STRICT;
  `);
  db.prepare('INSERT OR IGNORE INTO gtd_cohort_scope VALUES (1, ?, ?)').run(manifestRecord,
    JSON.stringify({ path: project.path, observation: 0 }));
  const load = db.prepare<[], { manifest: string; state: string }>('SELECT manifest, state FROM gtd_cohort_scope WHERE singleton = 1');
  if (load.get()?.manifest !== manifestRecord) throw new Error('GTD disposable cohort manifest changed. Recover in the original generation.');
  type Values = Pick<State, 'roles' | 'conversations' | 'references' | 'inventory'>;
  // Decode older checkpoints without granting old attempts new provider evidence.
  type EarlierAttempt = { operationId: string; expectedHash: string; text: string; actions: BoundAction[];
    heading?: string; correspondence?: { input: LinkWrite } };
  function decode(checkpoint: string, values: Values): State {
    const { attempt, ...state } = JSON.parse(checkpoint) as Omit<State, 'attempt'> & { attempt?: State['attempt'] | EarlierAttempt };
    const { correspondence, ...records } = values as Values & { correspondence?: CorrespondenceSections };
    const baseline = state.baseline;
    const delivery = !attempt || 'delivery' in attempt ? attempt : attempt.correspondence
      ? { operationId: attempt.operationId, expectedHash: attempt.expectedHash, delivery: 'links' as const, input: attempt.correspondence.input }
      : { ...attempt, delivery: attempt.heading === 'relationships' ? 'roles' as const :
        attempt.heading === 'Standard' ? 'standard' as const : 'actions' as const };
    const inventory = records.inventory as (State['inventory'] & { projectSource?: { observedAt: string } }) | undefined;
    return { ...state, ...records, baseline, attempt: delivery,
      conversations: records.conversations ?? correspondence?.rows,
      inventory: inventory && { project: inventory.project, area: inventory.area,
        observedAt: inventory.observedAt ?? inventory.projectSource!.observedAt } };
  }
  const readValues = db.prepare<[ActionOwner['kind'], string], { records: string }>(
    'SELECT records FROM gtd_cohort_values WHERE kind = ? AND id = ?');
  const saveValues = db.prepare(`INSERT INTO gtd_cohort_values VALUES (?, ?, ?)
    ON CONFLICT(kind, id) DO UPDATE SET records = excluded.records WHERE records != excluded.records`);
  const values = (kind: ActionOwner['kind'], id: string): Values => {
    const row = readValues.get(kind, id);
    return row ? JSON.parse(row.records) : {};
  };
  const projectState = () => decode(load.get()!.state, values('project', project.id));
  db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('gtd_cohort_requests') WHERE name = 'owner_kind'").get())
      db.exec("ALTER TABLE gtd_cohort_requests ADD COLUMN owner_kind TEXT NOT NULL DEFAULT 'project'");
    db.exec(`DROP INDEX IF EXISTS gtd_cohort_one_pending;
      CREATE UNIQUE INDEX IF NOT EXISTS gtd_cohort_pending_owner ON gtd_cohort_requests(owner_kind) WHERE state = 'pending';`);
    if (parsed.areaActions) {
      db.exec('CREATE TABLE IF NOT EXISTS gtd_cohort_area_state (id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT');
      db.prepare('INSERT OR IGNORE INTO gtd_cohort_area_state VALUES (?, ?)').run(parsed.area.id,
        JSON.stringify({ path: parsed.area.path, observation: 0 }));
    }
    db.exec(`CREATE TABLE IF NOT EXISTS gtd_cohort_owned_changes (
      sequence INTEGER PRIMARY KEY, owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL,
      request_id TEXT NOT NULL, surface TEXT NOT NULL, before_state TEXT NOT NULL, after_state TEXT NOT NULL,
      UNIQUE(owner_kind, owner_id, request_id, surface)
    ) STRICT`);
    if (parsed.people) db.exec(`CREATE TABLE IF NOT EXISTS gtd_cohort_reference_changes (
      sequence INTEGER PRIMARY KEY, before_state TEXT NOT NULL, after_state TEXT NOT NULL
    ) STRICT`);
  }).immediate();
  // Request effects and the checked checkpoint are the delivery ledger.
  // The action store retains its exact command receipt and journal.
  const actions = sqliteActionStore(db, 'baseline-projection');
  const find = db.prepare<[string], Request>('SELECT * FROM gtd_cohort_requests WHERE id = ?');
  db.transaction(() => {
    const publications = db.prepare<[string], { request_id: string; source: string }>(`
      SELECT command.request_id, command.source FROM gtd_action_publications work
      JOIN gtd_action_requests command USING (sequence) WHERE command.owner_kind = 'project' AND command.owner_id = ?
    `).all(project.id);
    const prefix = `direct:${generation}:`;
    for (const entry of publications) {
      const covered = entry.source === 'direct'
        ? entry.request_id.startsWith(prefix) && find.get(entry.request_id.slice(prefix.length))?.state === 'pending'
        : entry.source === 'observation' && !!projectState().baseline;
      if (!covered) throw new Error('GTD cohort publication has no matching checkpoint or request.');
    }
    if (publications.length) db.prepare(`DELETE FROM gtd_action_publications WHERE sequence IN
      (SELECT sequence FROM gtd_action_requests WHERE owner_kind = 'project' AND owner_id = ?)`).run(project.id);
  }).immediate();

  const pending = db.prepare<[ActionOwner['kind']], Request>("SELECT * FROM gtd_cohort_requests WHERE state = 'pending' AND owner_kind = ?");
  const insert = db.prepare('INSERT INTO gtd_cohort_requests(id, digest, state, action_id, effect, owner_kind) VALUES (?, ?, ?, ?, ?, ?)');
  const setSaveId = db.prepare("UPDATE gtd_cohort_requests SET save_id = ? WHERE state = 'pending' AND owner_kind = ?");
  const setOutcome = db.prepare("UPDATE gtd_cohort_requests SET state = ? WHERE state = 'pending' AND owner_kind = ?");
  return {
    actions,
    transaction: db.transaction.bind(db),
    projectState,
    recordReferenceChange(before: State['references'], after: NonNullable<State['references']>) {
      db.prepare('INSERT INTO gtd_cohort_reference_changes (before_state, after_state) VALUES (?, ?)')
        .run(JSON.stringify(before ?? null), JSON.stringify(after));
    },
    owner(kind: ActionOwner['kind'], id: string) {
      const areaState = kind === 'area' ? db.prepare<[string], { state: string }>('SELECT state FROM gtd_cohort_area_state WHERE id = ?') : null;
      const get = () => areaState ? decode(areaState.get(id)!.state, values(kind, id)) : projectState();
      const save = kind === 'project' ? db.prepare('UPDATE gtd_cohort_scope SET state = ? WHERE singleton = 1') :
        db.prepare('UPDATE gtd_cohort_area_state SET state = ? WHERE id = ?');
      const put = db.transaction(({ roles, conversations, references, inventory, ...checkpoint }: State) => {
        if (kind === 'project') save.run(JSON.stringify(checkpoint));
        else save.run(JSON.stringify(checkpoint), id);
        if (roles || conversations || references || inventory)
          saveValues.run(kind, id, JSON.stringify({ roles, conversations, references, inventory }));
      });
      return {
        get, put,
        pending: () => pending.get(kind),
        journal(requestId: string, surface: 'roles' | 'links', before: unknown, after: unknown) {
          db.prepare('INSERT INTO gtd_cohort_owned_changes (owner_kind, owner_id, request_id, surface, before_state, after_state) VALUES (?, ?, ?, ?, ?, ?)')
            .run(kind, id, requestId, surface, JSON.stringify(before ?? null), JSON.stringify(after));
        },
        submit(id: string, fingerprint: string, state: Request['state'], actionId: string | null, effect: unknown) {
          insert.run(id, fingerprint, state, actionId, JSON.stringify(effect), kind);
        },
        recordAttempt: (operationId: string) => setSaveId.run(operationId, kind),
        settle: (state: Request['state']) => setOutcome.run(state, kind),
      };
    },
    pending: () => !!pending.get('project') || !!pending.get('area'),
    request: (id: string) => find.get(id),
  };
}

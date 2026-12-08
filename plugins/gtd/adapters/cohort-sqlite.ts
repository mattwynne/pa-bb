import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { ActionOwner, BoundAction } from '../domain/action.ts';
import type { LinkWrite } from '../application/cohort-values.ts';
import type { CorrespondenceSections, Request, State } from './cohort-checkpoint.ts';
import { sqliteActionStore } from './action-sqlite.ts';

type Database = ReturnType<BbPluginApi['storage']['database']>;

export function hasCohort(db: Database) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gtd_cohort_scope'").get();
}

export function cohortStore(db: Database, parsed: { project: { id: string; path: string }; generation: string; areaActions?: true; area: { id: string; path: string }; people?: unknown }, recovering: boolean) {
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
  const hasOwnerIds = () => !!db.prepare("SELECT 1 FROM pragma_table_info('gtd_cohort_requests') WHERE name = 'owner_id'").get();
  // Preserve the pre-slice ledger in fenced inspection and handover copies.
  // Upgrade the owner keys only when normal authority opens.
  const legacyLedger = recovering && !hasOwnerIds();
  const actions = sqliteActionStore(db, 'baseline-projection');
  const projectWriterEvidence = (match: 'specific' | 'other') => {
    const test = match === 'specific' ? '= ?' : "<> ? AND id <> ''";
    return db.prepare<[string]>(`
      SELECT 1 FROM (
        SELECT id FROM gtd_action_owners WHERE kind = 'project'
        UNION ALL SELECT owner_id FROM gtd_action_requests WHERE owner_kind = 'project'
        UNION ALL SELECT owner_id FROM gtd_cohort_owned_changes WHERE owner_kind = 'project'
        UNION ALL SELECT id FROM gtd_cohort_values WHERE kind = 'project'
        ${legacyLedger ? '' : `
          UNION ALL SELECT id FROM gtd_cohort_owner_state WHERE kind = 'project'
          UNION ALL SELECT owner_id FROM gtd_cohort_requests WHERE owner_kind = 'project'`}
      ) WHERE id ${test} LIMIT 1
    `);
  };
  db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('gtd_cohort_requests') WHERE name = 'owner_kind'").get())
      db.exec("ALTER TABLE gtd_cohort_requests ADD COLUMN owner_kind TEXT NOT NULL DEFAULT 'project'");
    db.exec('DROP INDEX IF EXISTS gtd_cohort_one_pending');
    if (legacyLedger) db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS gtd_cohort_pending_owner
      ON gtd_cohort_requests(owner_kind) WHERE state = 'pending'`);
    else {
      if (!hasOwnerIds()) {
        db.exec("ALTER TABLE gtd_cohort_requests ADD COLUMN owner_id TEXT NOT NULL DEFAULT ''");
        db.exec('DROP INDEX IF EXISTS gtd_cohort_pending_owner');
      }
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS gtd_cohort_pending_owner
        ON gtd_cohort_requests(owner_kind, owner_id) WHERE state = 'pending';
        CREATE TABLE IF NOT EXISTS gtd_cohort_owner_state (
          kind TEXT NOT NULL, id TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY(kind, id)
        ) STRICT`);
    }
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
    if (!recovering) {
      const unassigned = db.prepare<[], { owner_kind: string }>(
        "SELECT DISTINCT owner_kind FROM gtd_cohort_requests WHERE owner_id = ''").all();
      if (unassigned.some(row => row.owner_kind !== 'area' && row.owner_kind !== 'project') ||
          unassigned.some(row => row.owner_kind === 'project') && projectWriterEvidence('other').get(project.id))
        throw new Error('GTD request ledger has ambiguous owner keys.');
      if (unassigned.length) db.prepare("UPDATE gtd_cohort_requests SET owner_id = CASE owner_kind WHEN 'area' THEN ? ELSE ? END WHERE owner_id = ''")
        .run(parsed.area.id, project.id);
    }
  }).immediate();
  // Request effects and the checked checkpoint are the delivery ledger.
  // The action store retains its exact command receipt and journal.
  const readRequest = db.prepare<[string], Omit<Request, 'owner_id'> & { owner_id?: string }>('SELECT * FROM gtd_cohort_requests WHERE id = ?');
  const withOwner = (row: ReturnType<typeof readRequest.get>): Request | undefined => row && {
    ...row, owner_id: row.owner_id ?? (row.owner_kind === 'area' ? parsed.area.id : project.id),
  };
  const find = (id: string) => withOwner(readRequest.get(id));
  db.transaction(() => {
    const publications = db.prepare<[string], { request_id: string; source: string }>(`
      SELECT command.request_id, command.source FROM gtd_action_publications work
      JOIN gtd_action_requests command USING (sequence) WHERE command.owner_kind = 'project' AND command.owner_id = ?
    `).all(project.id);
    const prefix = `direct:${generation}:`;
    for (const entry of publications) {
      const covered = entry.source === 'direct'
        ? entry.request_id.startsWith(prefix) && find(entry.request_id.slice(prefix.length))?.state === 'pending'
        : entry.source === 'observation' && !!projectState().baseline;
      if (!covered) throw new Error('GTD cohort publication has no matching checkpoint or request.');
    }
    if (publications.length) db.prepare(`DELETE FROM gtd_action_publications WHERE sequence IN
      (SELECT sequence FROM gtd_action_requests WHERE owner_kind = 'project' AND owner_id = ?)`).run(project.id);
  }).immediate();

  const pendingOwner = "state = 'pending' AND owner_kind = ?" + (legacyLedger ? '' : ' AND owner_id = ?');
  const pending = db.prepare<unknown[], NonNullable<ReturnType<typeof readRequest.get>>>(`SELECT * FROM gtd_cohort_requests WHERE ${pendingOwner}`);
  const insert = legacyLedger ? undefined : db.prepare(`INSERT INTO gtd_cohort_requests
    (id, digest, state, action_id, effect, owner_kind, owner_id) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const setSaveId = db.prepare(`UPDATE gtd_cohort_requests SET save_id = ? WHERE ${pendingOwner}`);
  const setOutcome = db.prepare(`UPDATE gtd_cohort_requests SET state = ? WHERE ${pendingOwner}`);
  const anyPending = db.prepare("SELECT 1 FROM gtd_cohort_requests WHERE state = 'pending' LIMIT 1");
  const unassignedRequest = legacyLedger ? undefined : db.prepare("SELECT 1 FROM gtd_cohort_requests WHERE owner_id = '' LIMIT 1");
  const createdState = legacyLedger ? undefined : db.prepare<[ActionOwner['kind'], string], { state: string }>(
    'SELECT state FROM gtd_cohort_owner_state WHERE kind = ? AND id = ?');
  const saveCreated = legacyLedger ? undefined : db.prepare(`INSERT INTO gtd_cohort_owner_state VALUES (?, ?, ?)
    ON CONFLICT(kind, id) DO UPDATE SET state = excluded.state`);
  const createdWriterEvidence = projectWriterEvidence('specific');
  const addJournal = db.prepare('INSERT INTO gtd_cohort_owned_changes (owner_kind, owner_id, request_id, surface, before_state, after_state) VALUES (?, ?, ?, ?, ?, ?)');
  return {
    actions,
    transaction: db.transaction.bind(db),
    projectState,
    hasCreatedOwner: (id: string) => !!createdState?.get('project', id),
    hasCreatedWriterEvidence: (id: string) => !!createdWriterEvidence.get(id),
    hasUnassignedRequests: () => !!unassignedRequest?.get(),
    recordReferenceChange(before: State['references'], after: NonNullable<State['references']>) {
      db.prepare('INSERT INTO gtd_cohort_reference_changes (before_state, after_state) VALUES (?, ?)')
        .run(JSON.stringify(before ?? null), JSON.stringify(after));
    },
    owner(kind: ActionOwner['kind'], ownerId: string, created?: true) {
      const areaState = kind === 'area' ? db.prepare<[string], { state: string }>('SELECT state FROM gtd_cohort_area_state WHERE id = ?') : null;
      if (!created && ownerId !== (kind === 'project' ? project.id : parsed.area.id) ||
          created && (kind !== 'project' || ownerId === project.id)) throw new Error('Invalid GTD owner key.');
      if (created && legacyLedger) throw new Error('GTD created owner requires the upgraded ledger.');
      const get = () => {
        if (kind === 'project' && !created) return projectState();
        const row = created ? createdState!.get(kind, ownerId) : areaState!.get(ownerId);
        if (!row) throw new Error('GTD owner checkpoint is missing.');
        return decode(row.state, values(kind, ownerId));
      };
      const save = created ? undefined : kind === 'project'
        ? db.prepare('UPDATE gtd_cohort_scope SET state = ? WHERE singleton = 1')
        : db.prepare('UPDATE gtd_cohort_area_state SET state = ? WHERE id = ?');
      const key = legacyLedger ? [kind] : [kind, ownerId];
      const put = db.transaction(({ roles, conversations, references, inventory, ...checkpoint }: State) => {
        const state = JSON.stringify(checkpoint);
        if (created) saveCreated!.run(kind, ownerId, state);
        else if (kind === 'project') save!.run(state);
        else save!.run(state, ownerId);
        if (roles || conversations || references || inventory)
          saveValues.run(kind, ownerId, JSON.stringify({ roles, conversations, references, inventory }));
      });
      return {
        get, put,
        pending: () => withOwner(pending.get(...key)),
        journal(requestId: string, surface: 'roles' | 'links', before: unknown, after: unknown) {
          addJournal.run(kind, ownerId, requestId, surface, JSON.stringify(before ?? null), JSON.stringify(after));
        },
        submit(id: string, fingerprint: string, state: Request['state'], actionId: string | null, effect: unknown) {
          insert!.run(id, fingerprint, state, actionId, JSON.stringify(effect), kind, ownerId);
        },
        recordAttempt: (operationId: string) => setSaveId.run(operationId, ...key),
        settle: (state: Request['state']) => setOutcome.run(state, ...key),
      };
    },
    pending: () => !!anyPending.get(),
    request: find,
  };
}

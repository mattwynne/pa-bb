import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { deferDate, projectAreaIds, type Area, type AreaBackend, type Project, type ProjectBackend, type ProjectSnapshot } from '../core/model.ts';
import { changeProject, type ProjectCommand } from '../application/catalog.ts';
import { pathKey } from './cohort-vault.ts';

export type LifecycleStatus = 'active' | 'done';
export type ProjectRef = { source: string; id: string };
export type ImportedProject = {
  project: Project;
  generation: string;
  path: string;
  companion: boolean;
};
export type StandaloneScope = {
  source: string;
  root: string;
  projectsFolder: string;
  areasFolder: string;
  areas?: Area[];
};
type ProjectRecord = ImportedProject & { revision: number };
type StatusRequest = {
  requestId: string;
  projectId: string;
  status: LifecycleStatus;
  origin: 'gtd' | 'obsidian';
};
type Delivery = { projectId: string; planId: string | null; status: LifecycleStatus; state: 'pending' | 'needs_attention' };
type Db = ReturnType<BbPluginApi['storage']['database']>;

export function standaloneStore(db: Db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gtd_standalone_catalog (
      slot INTEGER PRIMARY KEY CHECK(slot = 1), scope TEXT NOT NULL, revision TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_standalone_projects (
      id TEXT PRIMARY KEY, generation TEXT NOT NULL UNIQUE, path TEXT NOT NULL UNIQUE,
      project TEXT NOT NULL, companion INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_standalone_aliases (
      path TEXT PRIMARY KEY, path_key TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_standalone_status_requests (
      request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL,
      origin TEXT NOT NULL, revision INTEGER NOT NULL, outcome TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_standalone_project_requests (
      request_id TEXT PRIMARY KEY, input TEXT NOT NULL, outcome TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_standalone_delivery (
      project_id TEXT PRIMARY KEY, status TEXT NOT NULL, plan_id TEXT UNIQUE,
      state TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_standalone_move_outcomes (
      plan_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, path TEXT NOT NULL, outcome TEXT NOT NULL
    ) STRICT;
  `);
  db.transaction(() => {
    const columns = db.prepare<[], { name: string }>('PRAGMA table_info(gtd_standalone_move_outcomes)').all();
    for (const name of ['source', 'owner', 'destination']) {
      if (!columns.some(column => column.name === name))
        db.exec(`ALTER TABLE gtd_standalone_move_outcomes ADD COLUMN ${name} TEXT`);
    }
  }).immediate();
  const catalog = () => db.prepare<[], { scope: string; revision: string }>(
    'SELECT scope, revision FROM gtd_standalone_catalog WHERE slot = 1').get();
  const scope = (): StandaloneScope | undefined => {
    const row = catalog();
    return row && JSON.parse(row.scope);
  };
  type Row = { project: string; generation: string; path: string; companion: number; revision: number };
  const decode = (row: Row): ProjectRecord => ({ ...row, companion: row.companion === 1, project: JSON.parse(row.project) });
  const byId = (id: string) => {
    const row = db.prepare<[string], Row>('SELECT * FROM gtd_standalone_projects WHERE id = ?').get(id);
    return row && decode(row);
  };
  const byGeneration = (id: string) => {
    const row = db.prepare<[string], Row>('SELECT * FROM gtd_standalone_projects WHERE generation = ?').get(id);
    return row && decode(row);
  };
  const alias = (path: string) => db.prepare<[string], { project_id: string }>(
    'SELECT project_id FROM gtd_standalone_aliases WHERE path = ?').get(path)?.project_id;
  const resolve = ({ source, id }: ProjectRef) => {
    if (source !== scope()?.source) return;
    return byId(alias(id) ?? id);
  };
  // Only checked imports and moves bind a vault path. Local owners use their
  // Project ID as the internal storage key and never acquire an alias.
  const hasProjection = (row: ProjectRecord) => alias(row.path) === row.project.id;
  function destinationAllowed(id: string, path: string) {
    const binding = db.prepare<[string], { path: string; project_id: string }>(
      'SELECT path, project_id FROM gtd_standalone_aliases WHERE path_key = ?').get(pathKey(path));
    return !binding || binding.project_id === id && binding.path === path;
  }
  function rememberPath(id: string, path: string) {
    if (!destinationAllowed(id, path)) throw new Error('Project path already bound');
    db.prepare('INSERT OR IGNORE INTO gtd_standalone_aliases VALUES (?, ?, ?)').run(path, pathKey(path), id);
  }
  const revisionEpoch = randomUUID();
  const revision = () => {
    const row = db.prepare<[], { revision: number }>(
      'SELECT coalesce(sum(revision), 0) AS revision FROM gtd_standalone_projects').get()!;
    return revisionEpoch + ':' + row.revision;
  };
  const records = () => db.prepare<[], Row>('SELECT * FROM gtd_standalone_projects ORDER BY id').all().map(decode);
  function knownAreas(selected: StandaloneScope) {
    const areas = new Map(selected.areas?.map(area => [area.id, area]));
    for (const row of records()) for (const id of projectAreaIds(row.project)) {
      // Catalogs imported by 035 retained verified Area associations but did
      // not store the remaining Area inventory.
      if (!areas.has(id)) areas.set(id, { id, title: posix.basename(id, '.md') });
    }
    return [...areas.values()];
  }
  function source(selected: StandaloneScope, scope: string) {
    return { backend: 'gtd', id: selected.source, name: 'GTD', scope,
      observedAt: new Date().toISOString(), lastSuccessfulSync: null, sync: null };
  }
  const backend: ProjectBackend = {
    async checkAccess(signal) {
      signal.throwIfAborted();
    },
    async readProjects(signal): Promise<ProjectSnapshot> {
      signal.throwIfAborted();
      const selected = scope();
      if (!selected) throw new Error('Project catalog unavailable');
      return {
        source: source(selected, 'Projects'),
        projects: records().map(record => record.project), complete: true, warnings: [],
      };
    },
  };
  const areaBackend: AreaBackend = {
    checkAccess: backend.checkAccess,
    async readAreas(signal) {
      signal.throwIfAborted();
      const selected = scope();
      if (!selected) throw new Error('Project catalog unavailable');
      return { source: source(selected, 'Areas'), areas: knownAreas(selected),
        complete: selected.areas !== undefined, warnings: selected.areas === undefined ? ['source_partial'] : [] };
    },
  };
  const blocked = { state: 'blocked' } as const;
  const request = (id: string) => db.prepare<[string], { input: string; outcome: string }>(
    'SELECT input, outcome FROM gtd_standalone_project_requests WHERE request_id = ?').get(id);
  function withRequest<T extends { state: string }>(id: string | undefined, input: unknown, run: () => T) {
    const fingerprint = JSON.stringify(input);
    const prior = id && request(id);
    if (prior) return prior.input === fingerprint ? JSON.parse(prior.outcome) as T : blocked;
    const outcome = run();
    if (id) db.prepare('INSERT INTO gtd_standalone_project_requests VALUES (?, ?, ?)').run(id, fingerprint, JSON.stringify(outcome));
    return outcome;
  }
  const create = db.transaction(({ source, id: areaId, name, operationId }: { source: string; id?: string; name: string; operationId: string },
    initializeActions: (selected: StandaloneScope, id: string, generation: string) => void, observedAreas?: Area[]) =>
    withRequest(operationId, ['create', source, areaId, name], () => {
      const selected = scope();
      if (!selected || source !== selected.source || areaId && !(observedAreas ?? knownAreas(selected)).some(area => area.id === areaId))
        return blocked;
      const rows = records();
      if (rows.length >= 5000) return blocked;
      if (rows.some(row => pathKey(row.project.title) === pathKey(name))) return { state: 'exists' } as const;
      const id = 'project-' + randomUUID();
      const generation = randomUUID();
      const project: Project = { id, title: name, status: 'active', ...(areaId && { areaId }) };
      initializeActions(selected, id, generation);
      db.prepare('INSERT INTO gtd_standalone_projects (id, generation, path, project, companion, revision) VALUES (?, ?, ?, ?, 0, 1)')
        .run(id, generation, id, JSON.stringify(project));
      return { state: 'created', id } as const;
    })).immediate;
  const statusRequest = (id: string) => db.prepare<[string], StatusRequest & { revision: number; outcome: 'committed' | 'unchanged' }>(`
    SELECT request_id AS requestId, project_id AS projectId, status, origin, revision, outcome
    FROM gtd_standalone_status_requests WHERE request_id = ?
  `).get(id);
  const deliveryFor = (id: string) => db.prepare<[string], Delivery>(`
    SELECT project_id AS projectId, status, plan_id AS planId, state FROM gtd_standalone_delivery WHERE project_id = ?
  `).get(id);
  const moveEvidence = (planId: string) => db.prepare<[string], { state: 'links_verified' | 'move_not_verified';
    projectId: string; source: string | null; owner: string | null; destination: string | null }>(`
    SELECT outcome AS state, project_id AS projectId, source, owner, destination
    FROM gtd_standalone_move_outcomes WHERE plan_id = ?
  `).get(planId);
  function recordMoveOutcome(row: ProjectRecord, planId: string, destination: string, confirmed: boolean) {
    db.prepare(`INSERT INTO gtd_standalone_move_outcomes (plan_id, project_id, path, outcome, source, owner, destination)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(planId, row.project.id, confirmed ? destination : row.path,
        confirmed ? 'links_verified' : 'move_not_verified', scope()!.source, row.path, destination);
  }
  const recordStatus = db.prepare('INSERT INTO gtd_standalone_status_requests VALUES (?, ?, ?, ?, ?, ?)');
  function updateProject(row: ProjectRecord, command: ProjectCommand) {
    const next = changeProject({ title: row.project.title, status: row.project.status, areaIds: [...projectAreaIds(row.project)],
      deferUntil: row.project.deferUntil ?? null }, command);
    const { title, status } = next;
    const date = status === 'deferred' ? next.deferUntil : null;
    const deferUntil = date ?? (row.project.deferUntil === undefined ? undefined : null);
    if (title === row.project.title && status === row.project.status && deferUntil === row.project.deferUntil) return row.revision;
    const project = { ...row.project, title, status, deferUntil };
    const revision = row.revision + 1;
    db.prepare('UPDATE gtd_standalone_projects SET project = ?, revision = ? WHERE id = ?')
      .run(JSON.stringify(project), revision, row.project.id);
    return revision;
  }
  const queueStatus = (row: ProjectRecord, status: LifecycleStatus) => {
    if (hasProjection(row))
      db.prepare('INSERT OR IGNORE INTO gtd_standalone_delivery VALUES (?, ?, NULL, ?)').run(row.project.id, status, 'pending');
  };
  const rename = db.transaction((input: ProjectRef & { name: string; requestId?: string }) => {
    const row = resolve(input);
    if (!row) return blocked;
    const id = row.project.id;
    return withRequest(input.requestId, ['rename', input.source, id, input.name], () => {
      if (input.name !== row.project.title && records().some(other => other.project.id !== id &&
        pathKey(other.project.title) === pathKey(input.name))) return blocked;
      updateProject(row, { kind: 'rename', title: input.name });
      return { state: 'renamed', id, projection: 'not_attempted' } as const;
    });
  }).immediate;
  const defer = db.transaction((input: ProjectRef & { deferUntil: string; requestId?: string },
    retireUndispatched?: (planId: string, row: ProjectRecord) => string | undefined) => {
    const row = resolve(input);
    if (!row) return blocked;
    const id = row.project.id;
    return withRequest(input.requestId, ['defer', input.source, id, input.deferUntil], () => {
      updateProject(row, { kind: 'defer', date: input.deferUntil });
      const planId = deliveryFor(id)?.planId;
      if (planId && !moveEvidence(planId)) {
        const destination = retireUndispatched?.(planId, row);
        if (destination) recordMoveOutcome(row, planId, destination, false);
      }
      if (!planId || moveEvidence(planId)?.state === 'move_not_verified')
        db.prepare('DELETE FROM gtd_standalone_delivery WHERE project_id = ?').run(id);
      return { state: 'deferred', id, deferUntil: input.deferUntil, dateVerified: true, projection: 'not_attempted' } as const;
    });
  }).immediate;
  const reactivateDue = db.transaction((day: string) => {
    const rows = db.prepare<[string], Row>(`SELECT * FROM gtd_standalone_projects
      WHERE json_extract(project, '$.status') = 'deferred'
        AND json_extract(project, '$.deferUntil') <= ?`).all(day).map(decode);
    for (const row of rows) {
      if (!deferDate.safeParse(row.project.deferUntil).success) continue;
      updateProject(row, { kind: 'reactivate' });
    }
  }).immediate;
  const command = db.transaction((request: StatusRequest & { origin: 'gtd' }) => {
    const prior = statusRequest(request.requestId);
    if (prior) {
      if (prior.projectId !== request.projectId || prior.status !== request.status || prior.origin !== request.origin) return { state: 'blocked' } as const;
      return { state: prior.outcome, id: prior.projectId, status: prior.status, revision: prior.revision, requestId: prior.requestId } as const;
    }
    const row = byId(request.projectId);
    if (!row || request.status === 'active' && row.project.status !== 'active' && row.project.status !== 'done')
      return { state: 'blocked' } as const;
    const changed = row.project.status !== request.status;
    const revision = changed ? updateProject(row, { kind: 'move', status: request.status }) : row.revision;
    const outcome = changed ? 'committed' : 'unchanged';
    if (changed) {
      // An in-flight plan remains attached to its original target. Its
      // receipt only changes physical location. Settlement compares that
      // location to the latest status and queues the remaining move.
      queueStatus(row, request.status);
    }
    recordStatus.run(request.requestId, row.project.id, request.status, request.origin, revision, outcome);
    return { state: outcome, id: row.project.id, status: request.status, revision, requestId: request.requestId } as const;
  }).immediate;

  const acceptMove = db.transaction((request: StatusRequest & { origin: 'obsidian' }, from: string, to: string,
    retirePlan: (planId: string) => string | undefined, updateBinding: (planId?: string) => void) => {
    const prior = statusRequest(request.requestId);
    if (prior) return prior.projectId === request.projectId && prior.origin === request.origin && prior.status === request.status
      ? { state: 'already_recorded', status: prior.status } as const : { state: 'blocked' } as const;
    const row = byId(request.projectId);
    if (!row || !hasProjection(row) || row.path !== from || !destinationAllowed(request.projectId, to) ||
        request.status === 'active' && row.project.status !== 'active' && row.project.status !== 'done')
      return { state: 'blocked' } as const;
    const work = deliveryFor(request.projectId);
    if (work?.planId && moveEvidence(work.planId)?.state !== 'move_not_verified') {
      const destination = retirePlan(work.planId);
      if (!destination) return { state: 'held' } as const;
      recordMoveOutcome(row, work.planId, destination, false);
    }
    // An outbound intent owns the logical status. This observation can still
    // supply the physical location needed to deliver the outstanding intent.
    const status = work ? row.project.status : request.status;
    const outcome = status === row.project.status ? 'unchanged' : 'committed';
    const revision = row.revision + 1;
    const project = { ...row.project, status,
      ...(status !== 'deferred' && row.project.deferUntil !== undefined && { deferUntil: null }) };
    rememberPath(request.projectId, to);
    db.prepare('UPDATE gtd_standalone_projects SET project = ?, path = ?, revision = ? WHERE id = ?')
      .run(JSON.stringify(project), to, revision, request.projectId);
    if (work && status === request.status)
      db.prepare('DELETE FROM gtd_standalone_delivery WHERE project_id = ?').run(request.projectId);
    else if (work)
      db.prepare("UPDATE gtd_standalone_delivery SET status = ?, plan_id = NULL, state = 'pending' WHERE project_id = ?")
        .run(status, request.projectId);
    recordStatus.run(request.requestId, request.projectId, request.status, request.origin, revision, outcome);
    updateBinding(work?.planId ?? undefined);
    return { state: outcome, id: request.projectId, status, revision, requestId: request.requestId } as const;
  }).immediate;

  return {
    scope, catalog, records, backend, areaBackend, resolve, byId, byGeneration, hasProjection,
    hasProjectRequest: (id: string) => !!request(id),
    create, rename, defer, reactivateDue, command, acceptMove, statusRequest, revision, deliveryFor,
    imported: (generation: string) => byGeneration(generation) !== undefined,
    touchProject(generation: string) {
      db.prepare('UPDATE gtd_standalone_projects SET revision = revision + 1 WHERE generation = ?').run(generation);
    },
    importCatalog: (selected: StandaloneScope, reviewRevision: string, prepare: () => ImportedProject[]) => db.transaction(() => {
      if (catalog()) return false;
      for (const { project, generation, path, companion } of prepare()) {
        db.prepare('INSERT INTO gtd_standalone_projects (id, generation, path, project, companion) VALUES (?, ?, ?, ?, ?)')
          .run(project.id, generation, path, JSON.stringify(project), Number(companion));
        rememberPath(project.id, path);
      }
      db.prepare('INSERT INTO gtd_standalone_catalog VALUES (1, ?, ?)').run(JSON.stringify(selected), reviewRevision);
      return true;
    }).immediate(),
    deliveries: () => db.prepare<[], Delivery>(`
      SELECT project_id AS projectId, status, plan_id AS planId, state FROM gtd_standalone_delivery ORDER BY rowid
    `).all(),
    attachPlan(id: string, path: string, destination: string, status: LifecycleStatus, planId: string, replacing: string | null = null) {
      const row = byId(id);
      if (!row || row.path !== path || row.project.status !== status || alias(path) !== id || !destinationAllowed(id, destination) ||
          replacing && moveEvidence(replacing)?.state !== 'move_not_verified' ||
          db.prepare("UPDATE gtd_standalone_delivery SET plan_id = ?, status = ?, state = 'pending' WHERE project_id = ? AND plan_id IS ?")
            .run(planId, status, id, replacing).changes !== 1) throw new Error('Project move superseded');
    },
    ownsPlan: (planId: string) => !!db.prepare('SELECT 1 FROM gtd_standalone_delivery WHERE plan_id = ?').get(planId),
    moveEvidence,
    moveOutcome(planId: string) {
      const row = moveEvidence(planId);
      if (row) return { state: row.state, operationId: planId,
        moveOutcome: row.state === 'links_verified' ? 'moved_locally_pending_sync' as const : 'not_moved' as const };
    },
    holdDelivery(id: string) {
      return db.prepare("UPDATE gtd_standalone_delivery SET state = 'needs_attention' WHERE project_id = ? AND state <> 'needs_attention'").run(id).changes > 0;
    },
    settlePlan(generation: string, planId: string, destination: string, confirmed: boolean, companion: boolean) {
      const row = byGeneration(generation);
      if (!row) return;
      const work = deliveryFor(row.project.id);
      if (work?.planId !== planId) throw new Error('Unrelated Project move');
      const path = confirmed ? destination : row.path;
      recordMoveOutcome(row, planId, destination, confirmed);
      if (!confirmed) {
        if (row.project.status === 'deferred') db.prepare('DELETE FROM gtd_standalone_delivery WHERE plan_id = ?').run(planId);
        else db.prepare("UPDATE gtd_standalone_delivery SET state = 'needs_attention' WHERE plan_id = ?").run(planId);
        return;
      }
      rememberPath(row.project.id, path);
      db.prepare('UPDATE gtd_standalone_projects SET path = ?, companion = ?, revision = revision + 1 WHERE id = ?').run(path, Number(companion), row.project.id);
      if (row.project.status === work.status || row.project.status === 'deferred')
        db.prepare('DELETE FROM gtd_standalone_delivery WHERE plan_id = ?').run(planId);
      else db.prepare("UPDATE gtd_standalone_delivery SET plan_id = NULL, state = 'pending' WHERE plan_id = ?").run(planId);
    },
    alreadyAtStatus(id: string, status: LifecycleStatus, path: string, replacing: string | null = null) {
      const row = byId(id);
      if (row?.path === path && row.project.status === status && (!replacing || moveEvidence(replacing)?.state === 'move_not_verified'))
        db.prepare('DELETE FROM gtd_standalone_delivery WHERE project_id = ? AND plan_id IS ?').run(id, replacing);
    },
  };
}

export type StandaloneStore = ReturnType<typeof standaloneStore>;

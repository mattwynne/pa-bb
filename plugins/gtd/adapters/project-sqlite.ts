import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { JournalEntry, ProjectOutcome, ProjectState, ProjectStore } from '../application/projects.ts';
import type { DoneRecord, DoneThreads } from '../domain/hold-words.ts';
import type { Area, AreaBackend, Project, ProjectBackend } from '../core/model.ts';
import { pathKey } from '../core/path-key.ts';
import { doneWords, holdWords } from '../domain/hold-words.ts';
import { asRecorded, byReason, type UnreadableNotes } from '../application/unreadable-notes.ts';

type Db = ReturnType<BbPluginApi['storage']['database']>;
export type CatalogScope = { source: string; root: string; projectsFolder: string; areasFolder: string; areas?: Area[];
  obsidian?: { vault: string; root: string } };
/** `areasRead: false` when import could not read the note's Area declaration. GTD then leaves that field alone. */
export type ImportedProject = { project: ProjectState; generation: string; path: string; areasRead?: boolean };
/** An earlier move recorded by the legacy Obsidian workflow, newest first. */
export type MoveHistory = { from: string; to: string }[];
type Row = { id: string; generation: string; title: string; status: ProjectState['status']; area_ids: string;
  defer_until: string | null; path: string | null; revision: number; pending: number; failure: string | null; body: string | null;
  found?: string | null };

const state = (row: Row): ProjectState => ({ id: row.id, title: row.title, status: row.status,
  areaIds: JSON.parse(row.area_ids), deferUntil: row.defer_until });
/** The listing shape shared with Obsidian-backed catalogs. */
export function listedProject(project: ProjectState, failure?: string | null, notePath?: string | null, done?: DoneRecord): Project {
  return { id: project.id, title: project.title, status: project.status, ...(notePath && { notePath }),
    ...(project.deferUntil !== null && { deferUntil: project.deferUntil }),
    ...(project.areaIds.length && { areaIds: project.areaIds }),
    ...(failure && { obsidian: 'not_updated' as const, obsidianReason: { code: failure, text: holdWords('project', 'note', failure) } }),
    ...(done && { done: listedDone(done) }) };
}
/** A recorded Done as the listing shows it: its counts, not the thread IDs it keeps, and its words. */
const listedDone = (done: DoneRecord): NonNullable<Project['done']> => ({ at: new Date(done.at).toISOString(), route: done.route,
  ...(done.threadId && { threadId: done.threadId }),
  ...(done.threads && { threads: 'unconfirmed' in done.threads ? 'unconfirmed' as const
    : { linked: done.threads.linked, archived: done.threads.archived, already: done.threads.already, leftOpen: done.threads.leftOpen } }),
  words: doneWords(done) });

/**
 * `notes` gives the reason each list and count shows for a Project's note, from what GTD recorded. `clock` times each
 * journal entry.
 */
export function sqliteProjectStore(db: Db, notes: Pick<UnreadableNotes, 'reason'> = asRecorded, clock: () => number = Date.now) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gtd_project_catalog (
      slot INTEGER PRIMARY KEY CHECK(slot = 1), scope TEXT NOT NULL, imported_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_projects (
      id TEXT PRIMARY KEY, generation TEXT NOT NULL UNIQUE, title TEXT NOT NULL, status TEXT NOT NULL,
      area_ids TEXT NOT NULL, defer_until TEXT, path TEXT, revision INTEGER NOT NULL,
      pending INTEGER NOT NULL, failure TEXT, body TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_project_aliases (
      path TEXT PRIMARY KEY, path_key TEXT NOT NULL UNIQUE, project_id TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_project_requests (
      request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, outcome TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_project_unread_areas (project_id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_project_journal (
      sequence INTEGER PRIMARY KEY, request_id TEXT NOT NULL, project_id TEXT NOT NULL, command TEXT NOT NULL,
      before_value TEXT, after_value TEXT NOT NULL, at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_project_fields (
      project_id TEXT NOT NULL, field TEXT NOT NULL, note TEXT, value TEXT NOT NULL, seen INTEGER NOT NULL, hold TEXT, held TEXT, replaced TEXT,
      PRIMARY KEY (project_id, field)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_project_dropped (
      project_id TEXT NOT NULL, field TEXT NOT NULL, typed TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (project_id, field)
    ) STRICT;
  `);
  // Where the projector last found a held Project's note, when the owner had moved it (Plan 060).
  if (!db.prepare<[], { name: string }>('PRAGMA table_info(gtd_projects)').all().some(column => column.name === 'found'))
    db.exec('ALTER TABLE gtd_projects ADD COLUMN found TEXT');
  // Who changed a Project's status, the agent's calling thread, and what a Done did to its linked threads (Plan 077). Rows
  // written before have none of them.
  const journalColumns = db.prepare<[], { name: string }>('PRAGMA table_info(gtd_project_journal)').all().map(column => column.name);
  for (const column of ['route', 'thread_id', 'threads'])
    if (!journalColumns.includes(column)) db.exec(`ALTER TABLE gtd_project_journal ADD COLUMN ${column} TEXT`);
  // Each Project's Area and defer date, and its note's name (Plan 059), as its note had them when GTD last wrote or took them in (Plan 058). A Project
  // with none yet starts from what GTD holds, from the latest GTD change on: its first look adopts a note that means
  // the same and holds one that differs, until one side changes it. A Project still marked for projection starts from
  // before every change, so a GTD change not yet written is still written.
  const seedFields = (id: string | null) => db.prepare(`INSERT OR IGNORE INTO gtd_project_fields (project_id, field, note, value, seen)
    SELECT p.id, f.field, NULL, CASE f.field WHEN 'area' THEN
      (SELECT json_group_array(value) FROM (SELECT value FROM json_each(p.area_ids) ORDER BY value))
      WHEN 'name' THEN p.title WHEN 'status' THEN p.status ELSE coalesce(p.defer_until, '') END,
      CASE WHEN p.pending = 1 THEN 0 ELSE (SELECT coalesce(max(sequence), 0) FROM gtd_project_journal) END
    FROM gtd_projects p, (SELECT 'area' AS field UNION ALL SELECT 'defer' UNION ALL SELECT 'name' UNION ALL SELECT 'status') f WHERE ? IS NULL OR p.id = ?`).run(id, id);
  seedFields(null);
  const rowById = db.prepare<[string], Row>('SELECT * FROM gtd_projects WHERE id = ?');
  const allRows = db.prepare<[], Row>('SELECT * FROM gtd_projects ORDER BY id');
  const insert = db.prepare(`INSERT INTO gtd_projects (id, generation, title, status, area_ids, defer_until, path, revision, pending)
    VALUES (@id, @generation, @title, @status, @areaIds, @deferUntil, @path, 1, 1)`);
  const importRow = db.prepare(`INSERT INTO gtd_projects (id, generation, title, status, area_ids, defer_until, path, revision, pending)
    VALUES (@id, @generation, @title, @status, @areaIds, @deferUntil, @path, 1, 0)`);
  const update = db.prepare(`UPDATE gtd_projects SET title = @title, status = @status, area_ids = @areaIds,
    defer_until = @deferUntil, revision = revision + 1, pending = 1 WHERE id = @id`);
  const rowByPath = db.prepare<[string], Row>('SELECT * FROM gtd_projects WHERE path = ?');
  const aliasOf = db.prepare<[string], { project_id: string }>('SELECT project_id FROM gtd_project_aliases WHERE path = ?');
  const addAlias = db.prepare('INSERT OR IGNORE INTO gtd_project_aliases VALUES (?, ?, ?)');
  const ownerOf = (path: string) => db.prepare<[string], { project_id: string }>(
    'SELECT project_id FROM gtd_project_aliases WHERE path_key = ?').get(pathKey(path))?.project_id;
  const readCatalog = db.prepare<[], { scope: string }>('SELECT scope FROM gtd_project_catalog WHERE slot = 1');
  const values = (project: ProjectState) => ({ ...project, areaIds: JSON.stringify(project.areaIds) });
  const epoch = randomUUID();

  const scope = (): CatalogScope | undefined => {
    const row = readCatalog.get();
    return row && JSON.parse(row.scope);
  };
  const record = (id: string) => rowById.get(id);
  const shown = (row: Row) => notes.reason('project', row.found ?? row.path, row.failure);
  const resolve = ({ source, id }: { source: string; id: string }) => {
    if (source !== scope()?.source) return;
    // A stable ID, then a path a Project held, then a current path no earlier reference claims.
    const row = record(id) ?? record(aliasOf.get(id)?.project_id ?? '') ?? rowByPath.get(id);
    return row && { project: state(row), generation: row.generation, path: row.path };
  };

  /** Each Done Project's latest Done, when it is the Project's latest status change and GTD recorded who made it. */
  const dones = (): Map<string, DoneRecord> => new Map(db.prepare<[], { project_id: string; at: number; route: DoneRecord['route'];
      thread_id: string | null; threads: string | null }>(`SELECT j.project_id, j.at, j.route, j.thread_id, j.threads
      FROM gtd_projects p JOIN gtd_project_journal j ON j.project_id = p.id
      WHERE p.status = 'done' AND j.command = 'done' AND j.route IS NOT NULL AND j.sequence = (SELECT max(k.sequence) FROM gtd_project_journal k
        WHERE k.project_id = p.id AND k.command IN ('done', 'activate', 'someday', 'defer', 'reactivate'))`).all()
      .map(row => [row.project_id, { at: row.at, route: row.route, ...(row.thread_id !== null && { threadId: row.thread_id }),
        threads: row.threads === null ? null : JSON.parse(row.threads) as DoneThreads }]));

  const store: ProjectStore = {
    transaction: run => db.transaction(run).immediate(),
    list: () => allRows.all().map(state),
    get(id) {
      const row = record(id);
      return row && state(row);
    },
    save(project) {
      if (update.run(values(project)).changes === 0)
        insert.run({ ...values(project), generation: randomUUID(), path: null });
    },
    request(id) {
      const row = db.prepare<[string], { fingerprint: string; outcome: string }>(
        'SELECT fingerprint, outcome FROM gtd_project_requests WHERE request_id = ?').get(id);
      return row && { fingerprint: row.fingerprint, outcome: JSON.parse(row.outcome) as ProjectOutcome };
    },
    recordRequest(id, fingerprint, outcome) {
      db.prepare('INSERT INTO gtd_project_requests VALUES (?, ?, ?)').run(id, fingerprint, JSON.stringify(outcome));
    },
    journal({ requestId, projectId, command, before, after, route }: JournalEntry) {
      // Once Areas are assigned in GTD, GTD's assignment is projected normally.
      if (command === 'assign') db.prepare('DELETE FROM gtd_project_unread_areas WHERE project_id = ?').run(projectId);
      db.prepare(`INSERT INTO gtd_project_journal (request_id, project_id, command, before_value, after_value, at, route, thread_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(requestId, projectId, command, before && JSON.stringify(before), JSON.stringify(after), clock(),
        route?.route ?? null, route?.route === 'agent' ? route.threadId ?? null : null);
    },
  };

  function knownAreas(selected: CatalogScope) {
    const areas = new Map(selected.areas?.map(area => [area.id, area]));
    for (const project of store.list()) for (const id of project.areaIds)
      if (!areas.has(id)) areas.set(id, { id, title: posix.basename(id, '.md') });
    return [...areas.values()];
  }
  function source(selected: CatalogScope, name: string) {
    return { backend: 'gtd', id: selected.source, name: 'GTD', scope: name, ...(selected.obsidian && { obsidian: selected.obsidian }),
      observedAt: new Date().toISOString(), lastSuccessfulSync: null, sync: null };
  }
  function selectedScope() {
    const selected = scope();
    if (!selected) throw new Error('Project catalog unavailable');
    return selected;
  }
  const backend: ProjectBackend = {
    async checkAccess(signal) { signal.throwIfAborted(); },
    async readProjects(signal) {
      signal.throwIfAborted();
      const done = dones();
      return { source: source(selectedScope(), 'Projects'), complete: true, warnings: [],
        projects: allRows.all().map(row => listedProject(state(row), shown(row), row.path, done.get(row.id))) };
    },
  };
  const areaBackend: AreaBackend = {
    checkAccess: backend.checkAccess,
    async readAreas(signal) {
      signal.throwIfAborted();
      const selected = selectedScope();
      return { source: source(selected, 'Areas'), areas: knownAreas(selected),
        complete: selected.areas !== undefined, warnings: selected.areas === undefined ? ['source_partial'] : [] };
    },
  };

  return {
    store, scope, resolve, backend, areaBackend,
    matchingCandidates: (limit: number) => db.prepare<[number], Pick<Row, 'id' | 'title' | 'status' | 'area_ids'>>(
      'SELECT id, title, status, area_ids FROM gtd_projects LIMIT ?').all(limit)
      .map(({ id, title, status, area_ids }) => ({ id, title, status, areaIds: JSON.parse(area_ids) as string[] })),
    generation: (id: string) => record(id)?.generation,
    imported: (generation: string) => !!db.prepare('SELECT 1 FROM gtd_projects WHERE generation = ?').get(generation),
    /** Bind an extra path reference, such as the note path Inbox Zero proposed for a new Project. */
    alias(path: string, id: string) {
      addAlias.run(path, pathKey(path), id);
      return aliasOf.get(path)?.project_id === id;
    },
    /** One transaction, all or nothing. */
    importCatalog: (selected: CatalogScope, prepare: () => ImportedProject[], history: MoveHistory = []) => db.transaction(() => {
      if (scope()) return false;
      // Import has just read each note, so an imported Project needs no projection until GTD changes it.
      for (const { project, generation, path, areasRead } of prepare()) {
        importRow.run({ ...values(project), generation, path });
        addAlias.run(path, pathKey(path), project.id);
        if (aliasOf.get(path)?.project_id !== project.id) throw new Error('Duplicate Project path');
        if (areasRead === false) db.prepare('INSERT INTO gtd_project_unread_areas VALUES (?)').run(project.id);
      }
      // A legacy move's old path refers to the Project now at its destination, unless it already refers to another.
      let aliased = 0, skipped = 0;
      for (const { from, to } of history) {
        const owner = ownerOf(to), taken = ownerOf(from);
        if (!owner || taken && taken !== owner) skipped++;
        else if (!taken) { addAlias.run(from, pathKey(from), owner); aliased++; }
      }
      db.prepare('INSERT INTO gtd_project_catalog VALUES (1, ?, ?)').run(JSON.stringify(selected), Date.now());
      seedFields(null);
      return { aliased, skipped };
    }).immediate(),
    /**
     * What the Done a request made did to the Project's linked threads, written once, by the operation that made it Done,
     * after its archive ended. A request that made no Done, or a Done already given its outcome, is left alone.
     */
    doneThreads(requestId: string, threads: DoneThreads) {
      db.prepare(`UPDATE gtd_project_journal SET threads = ? WHERE request_id = ? AND command = 'done' AND threads IS NULL`)
        .run(JSON.stringify(threads), requestId);
    },
    dones,
    journal: (limit = 20) => db.prepare<[number], { request_id: string; project_id: string; command: string;
      before_value: string | null; after_value: string }>(
      'SELECT request_id, project_id, command, before_value, after_value FROM gtd_project_journal ORDER BY sequence DESC LIMIT ?')
      .all(limit).map(row => ({ requestId: row.request_id, projectId: row.project_id, command: row.command,
        before: row.before_value === null ? null : JSON.parse(row.before_value) as ProjectState,
        after: JSON.parse(row.after_value) as ProjectState })),
    // Projection bookkeeping. A revision guards against clearing a mark for a later change.
    pending: (limit: number) => db.prepare<[number], Row>(
      'SELECT * FROM gtd_projects WHERE pending = 1 ORDER BY failure IS NOT NULL, revision LIMIT ?').all(limit)
      .map(row => ({ project: state(row), generation: row.generation, path: row.path, found: row.found ?? null, revision: row.revision, body: row.body,
        areasRead: !db.prepare('SELECT 1 FROM gtd_project_unread_areas WHERE project_id = ?').get(row.id) })),
    /** The other Project an earlier reference to this path belongs to. */
    aliasOwner: ownerOf,
    /** Projects Obsidian has caught up with, at their last projected note. */
    projectedNotes: () => allRows.all().filter(row => row.path && !row.pending).map(row => ({ project: state(row), path: row.path!,
      areasRead: !db.prepare('SELECT 1 FROM gtd_project_unread_areas WHERE project_id = ?').get(row.id) })),
    pendingCount: () => db.prepare<[], { count: number }>('SELECT count(*) AS count FROM gtd_projects WHERE pending = 1').get()!.count,
    projected(id: string, revision: number, path: string) {
      db.transaction(() => {
        db.prepare(`UPDATE gtd_projects SET path = ?, failure = NULL, found = NULL, body = NULL,
          pending = CASE WHEN revision = ? THEN 0 ELSE 1 END WHERE id = ?`).run(path, revision, id);
        addAlias.run(path, pathKey(path), id);
      }).immediate();
    },
    /** Replace each Project's Area paths with the Area IDs they refer to. Called inside the Area import. */
    rewriteAreas(toId: (path: string) => string | undefined) {
      for (const row of allRows.all()) {
        const ids = (JSON.parse(row.area_ids) as string[]).map(path => {
          const id = toId(path);
          if (!id) throw new Error('Project Area unresolved');
          return id;
        });
        db.prepare('UPDATE gtd_projects SET area_ids = ? WHERE id = ?').run(JSON.stringify([...new Set(ids)]), row.id);
      }
    },
    /** Mark every Project filed in any of these Areas for projection. */
    markFiled(areaIds: string[]) {
      if (!areaIds.length) return;
      db.prepare(`UPDATE gtd_projects SET pending = 1 WHERE EXISTS
        (SELECT 1 FROM json_each(area_ids) WHERE value IN (${areaIds.map(() => '?').join(', ')}))`).run(...areaIds);
    },
    reproject(generation: string) {
      db.prepare('UPDATE gtd_projects SET pending = 1 WHERE generation = ?').run(generation);
    },
    failed(id: string, reason: string, found?: string) {
      db.prepare('UPDATE gtd_projects SET failure = ?, found = ? WHERE id = ?').run(reason, found ?? null, id);
    },
    failure: (id: string) => record(id)?.failure ?? null,
    /** Why the Project's note does not show it, as the lists show it. */
    shownFailure: (id: string) => { const row = record(id); return row ? shown(row) : null; },
    /** Where the Project's note is: where the projector last found it, or where GTD put it. */
    notePath: (id: string) => { const row = record(id); return row?.found ?? row?.path ?? null; },
    failures: () => byReason(db.prepare<[], Row>('SELECT * FROM gtd_projects WHERE failure IS NOT NULL').all().map(row => shown(row)!)),
    /** Initial Markdown for a Project's first note, used once by the projection. */
    setBody(id: string, body: string) { db.prepare('UPDATE gtd_projects SET body = ? WHERE id = ?').run(body, id); },
    aliases: (id: string) => db.prepare<[string], { path: string }>('SELECT path FROM gtd_project_aliases WHERE project_id = ?')
      .all(id).map(row => row.path),
    revision() {
      const actions = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'gtd_production_action_journal'").get()
        ? db.prepare<[], { value: number }>('SELECT coalesce(max(sequence), 0) AS value FROM gtd_production_action_journal').get()!.value : 0;
      const projects = db.prepare<[], { value: number }>('SELECT coalesce(sum(revision), 0) + count(failure) AS value FROM gtd_projects').get()!.value
        // A Done's thread outcome is written after the Done itself.
        + db.prepare<[], { value: number }>('SELECT count(threads) AS value FROM gtd_project_journal').get()!.value;
      return epoch + ':' + (projects + actions);
    },
  };
}
export type SqliteProjects = ReturnType<typeof sqliteProjectStore>;

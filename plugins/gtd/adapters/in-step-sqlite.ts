import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { InStepStore } from '../application/in-step.ts';

type Db = ReturnType<BbPluginApi['storage']['database']>;

/**
 * Reads, never writes, across GTD's tables: every hold the projector, the take-ins and the TODO audit recorded, every
 * entity whose note has gone, and everything GTD has still to write. Each store's tables exist once GTD has started.
 */
export function sqliteInStepStore(db: Db): InStepStore {
  const owners = `SELECT 'project' AS owner, id, title AS name FROM gtd_projects UNION ALL SELECT 'area', id, title FROM gtd_areas`;
  const holds = db.prepare<[string | null, string | null], { owner: 'project' | 'area' | 'person'; id: string; name: string; part: string; reason: string }>(`
    SELECT * FROM (
      SELECT 'project' AS owner, id, title AS name, 'note' AS part, CASE WHEN failure = 'note_missing' THEN failure ELSE
        rtrim(coalesce(failure || ',', '') || coalesce(name || ',', '') || coalesce(area || ',', '') || coalesce(defer || ',', '') || coalesce(status || ',', ''), ',') END AS reason FROM (
        SELECT p.id, p.title, p.failure,
          (SELECT hold FROM gtd_project_fields WHERE project_id = p.id AND field = 'name') AS name,
          (SELECT hold FROM gtd_project_fields WHERE project_id = p.id AND field = 'area') AS area,
          (SELECT hold FROM gtd_project_fields WHERE project_id = p.id AND field = 'defer') AS defer,
          (SELECT hold FROM gtd_project_fields WHERE project_id = p.id AND field = 'status') AS status FROM gtd_projects p
      ) WHERE failure IS NOT NULL OR name IS NOT NULL OR area IS NOT NULL OR defer IS NOT NULL OR status IS NOT NULL
      UNION ALL SELECT 'area', id, title, 'note', failure FROM gtd_areas WHERE failure IS NOT NULL
      UNION ALL SELECT 'area', id, title, 'note', companion_failure FROM gtd_areas WHERE companion_failure IS NOT NULL AND companion = 0 AND failure IS NULL
      UNION ALL SELECT 'person', id, name, 'person', failure FROM gtd_people WHERE failure IS NOT NULL
      UNION ALL SELECT 'area', s.area_id, a.title, 'standard', s.failure FROM gtd_area_standards s JOIN gtd_areas a ON a.id = s.area_id
        WHERE s.failure IS NOT NULL
      UNION ALL SELECT 'project', c.project_id, p.title, 'conversations', c.failure FROM gtd_project_conversation_sync c
        JOIN gtd_projects p ON p.id = c.project_id WHERE c.failure IS NOT NULL
      UNION ALL SELECT o.owner, o.id, o.name, 'relationships', r.failure FROM gtd_role_tables r JOIN (${owners}) o ON o.id = r.owner_id
        WHERE r.failure IS NOT NULL
      UNION ALL SELECT o.owner, o.id, o.name, 'todo', t.reason FROM (
        SELECT coalesce(json_extract(checkpoint, '$.areaId'), json_extract(checkpoint, '$.projectId')) AS id,
          coalesce(json_extract(checkpoint, '$.hold'), 'move_pending') AS reason FROM gtd_production_owners
        WHERE active = 1 AND json_extract(checkpoint, '$.localOnly') IS NULL
          AND (json_extract(checkpoint, '$.hold') IS NOT NULL OR json_extract(checkpoint, '$.move') IS NOT NULL)
      ) t JOIN (${owners}) o ON o.id = t.id
    ) WHERE ? IS NULL OR id = ? ORDER BY owner, name, part`);
  // An entry the projector still has to write and that holds nothing, as `kind:id`. TODO delivery is the audit's.
  const pending = db.prepare<[], { key: string }>(`
    SELECT 'project:' || id AS key FROM gtd_projects WHERE pending = 1 AND failure IS NULL
    UNION ALL SELECT 'area:' || id FROM gtd_areas WHERE pending = 1 AND failure IS NULL
    UNION ALL SELECT 'folder:' || id FROM gtd_areas WHERE folder = 0 AND companion = 0 AND pending = 0 AND failure IS NULL
      AND companion_failure IS NULL
    UNION ALL SELECT 'standard:' || area_id FROM gtd_area_standards WHERE pending = 1 AND failure IS NULL
    UNION ALL SELECT 'conversations:' || project_id FROM gtd_project_conversation_sync WHERE pending = 1 AND failure IS NULL
    UNION ALL SELECT 'relationships:' || owner_id FROM gtd_role_tables WHERE pending = 1 AND failure IS NULL
    UNION ALL SELECT 'person:' || id FROM gtd_people WHERE declared = 0 AND failure IS NULL`);
  const entities = db.prepare<[], { owner: 'project' | 'area' | 'person'; id: string; name: string; path: string }>(`
    SELECT 'project' AS owner, id, title AS name, coalesce(found, path) AS path FROM gtd_projects WHERE path IS NOT NULL
    UNION ALL SELECT 'area', id, title, path FROM gtd_areas UNION ALL SELECT 'person', id, name, path FROM gtd_people`);
  const dropped = db.prepare<[number], { id: string; name: string; field: string; typed: string; at: number }>(`
    SELECT d.project_id AS id, p.title AS name, d.field, d.typed, d.at FROM gtd_project_dropped d JOIN gtd_projects p ON p.id = d.project_id
    WHERE d.at > ? ORDER BY p.title, d.field`);
  // The journal's route column is added by the Project store, which GTD starts first.
  const doneFromNotes = db.prepare<[number], { id: string; name: string; at: number; threads: string | null }>(`
    SELECT p.id, p.title AS name, j.at, j.threads FROM gtd_projects p JOIN gtd_project_journal j ON j.project_id = p.id
    WHERE p.status = 'done' AND j.command = 'done' AND j.route = 'note' AND j.at > ? AND j.sequence = (SELECT max(k.sequence)
      FROM gtd_project_journal k WHERE k.project_id = p.id AND k.command IN ('done', 'activate', 'someday', 'defer', 'reactivate'))
    ORDER BY p.title`);
  return {
    transaction: run => db.transaction(run).deferred(),
    dropped: (since: number) => dropped.all(since),
    doneFromNotes: (since: number) => doneFromNotes.all(since).map(row => ({ ...row, threads: row.threads === null ? null : JSON.parse(row.threads) })),
    holds: (id?: string) => holds.all(id ?? null, id ?? null) as ReturnType<InStepStore['holds']>,
    pending: () => pending.all().map(row => row.key),
    entities: () => entities.all(),
  };
}

import { isDeepStrictEqual } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { AreaValues, ContextValues, PersonValues, ProjectCommand, ProjectValues } from '../application/catalog.ts';
import type { FieldAttempt } from './cohort-checkpoint.ts';
import type { ProjectMoveEvidence } from './cohort-vault.ts';

type Database = ReturnType<BbPluginApi['storage']['database']>;
type Values = { project: ProjectValues; area: AreaValues; person: PersonValues; context: ContextValues };
export type ProjectDelivery = { before: ProjectValues; after: ProjectValues; destination: string;
  companion?: true; pair?: ProjectMoveEvidence };
export type ProjectReview = { id: string; command: ProjectCommand; hash: string; effect: ProjectDelivery; expires: number };
export type Creation = { operation: string; id: string; path: string; hash: string; text: string;
  state: 'pending' | 'applied' | 'refused' };
export type BioAttempt = FieldAttempt & { patch: { type: 'bio'; bio: string }; draftId: string };
type BioRow = { operation: string; person: string; state: 'applied' | 'pending' | 'refused'; attempt: string };
export type BioDelivery = Omit<BioRow, 'attempt'> & { attempt: BioAttempt };

export function catalogStore(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gtd_cohort_catalog (
      kind TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
      PRIMARY KEY(kind, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_cohort_catalog_journal (
      sequence INTEGER PRIMARY KEY, kind TEXT NOT NULL, id TEXT NOT NULL,
      request TEXT NOT NULL, source TEXT NOT NULL CHECK (source IN ('obsidian', 'gtd', 'checkpoint')),
      before_value TEXT, after_value TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_cohort_creations (
      operation TEXT PRIMARY KEY, record TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_cohort_bio_delivery (
      operation TEXT PRIMARY KEY, person TEXT NOT NULL, state TEXT NOT NULL, attempt TEXT NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS gtd_cohort_person_pending ON gtd_cohort_bio_delivery(person) WHERE state = 'pending';
    CREATE TABLE IF NOT EXISTS gtd_cohort_catalog_reviews (
      id TEXT PRIMARY KEY, review TEXT NOT NULL
    ) STRICT;
  `);
  const read = db.prepare<[string, string], { value: string }>(
    'SELECT value FROM gtd_cohort_catalog WHERE kind = ? AND id = ?');
  const write = db.prepare(`INSERT INTO gtd_cohort_catalog VALUES (?, ?, ?)
    ON CONFLICT(kind, id) DO UPDATE SET value = excluded.value`);
  const journal = db.prepare(`INSERT INTO gtd_cohort_catalog_journal
    (kind, id, request, source, before_value, after_value) VALUES (?, ?, ?, ?, ?, ?)`);
  const latestBioChange = db.prepare<[string], { request: string; before_value: string | null }>(`
    SELECT request, before_value FROM gtd_cohort_catalog_journal WHERE kind = 'person' AND id = ?
      AND json_extract(before_value, '$.bio') IS NOT json_extract(after_value, '$.bio')
    ORDER BY sequence DESC LIMIT 1`);
  const readCreation = db.prepare<[string], { record: string }>('SELECT record FROM gtd_cohort_creations WHERE operation = ?');
  const listCreations = db.prepare<[], { record: string }>(
    "SELECT record FROM gtd_cohort_creations WHERE json_extract(record, '$.state') <> 'refused' ORDER BY rowid");
  const selectCreation = db.prepare<[string, string], { record: string }>(`SELECT record FROM gtd_cohort_creations
    WHERE json_extract(record, '$.state') <> 'refused'
      AND (json_extract(record, '$.id') = ? OR json_extract(record, '$.path') = ?)`);
  const writeCreation = db.prepare(`INSERT INTO gtd_cohort_creations VALUES (?, ?)
    ON CONFLICT(operation) DO UPDATE SET record = excluded.record`);
  const deleteProject = db.prepare("DELETE FROM gtd_cohort_catalog WHERE kind = 'project' AND id = ?");
  const readBio = db.prepare<[string], BioRow>('SELECT * FROM gtd_cohort_bio_delivery WHERE operation = ?');
  const listPendingBios = db.prepare<[], BioRow>("SELECT * FROM gtd_cohort_bio_delivery WHERE state = 'pending' ORDER BY rowid");
  const listLatestRefusedBios = db.prepare<[], BioRow>(`SELECT refused.* FROM gtd_cohort_bio_delivery AS refused
    WHERE state = 'refused' AND NOT EXISTS (
      SELECT 1 FROM gtd_cohort_bio_delivery AS later WHERE later.person = refused.person AND later.rowid > refused.rowid
    )`);
  const insertBio = db.prepare('INSERT INTO gtd_cohort_bio_delivery VALUES (?, ?, ?, ?)');
  const updateBioState = db.prepare('UPDATE gtd_cohort_bio_delivery SET state = ? WHERE operation = ?');
  const readReview = db.prepare<[string], { review: string }>('SELECT review FROM gtd_cohort_catalog_reviews WHERE id = ?');
  const deleteExpiredReviews = db.prepare(`DELETE FROM gtd_cohort_catalog_reviews WHERE json_extract(review, '$.expires') < ? AND NOT EXISTS (
    SELECT 1 FROM gtd_cohort_requests WHERE id = 'catalog:' || gtd_cohort_catalog_reviews.id
  )`);
  const insertReview = db.prepare('INSERT INTO gtd_cohort_catalog_reviews VALUES (?, ?)');
  const parseBio = (row: BioRow): BioDelivery => ({ ...row, attempt: JSON.parse(row.attempt) });
  function parseCreation(row: { record: string }): Creation { return JSON.parse(row.record); }
  function get<K extends keyof Values>(kind: K, id: string): Values[K] | undefined {
    const row = read.get(kind, id);
    return row && JSON.parse(row.value);
  }
  return {
    get,
    creation(operation: string) {
      const row = readCreation.get(operation);
      return row && parseCreation(row);
    },
    liveCreations: () => listCreations.all().map(parseCreation),
    liveCreation(id: string) {
      const row = selectCreation.get(id, id);
      return row && parseCreation(row);
    },
    saveCreation: (row: Creation) => writeCreation.run(row.operation, JSON.stringify(row)),
    refuseCreation: db.transaction((row: Creation) => {
      writeCreation.run(row.operation, JSON.stringify({ ...row, state: 'refused' }));
      deleteProject.run(row.id);
    }),
    bioDelivery(operation: string) {
      const row = readBio.get(operation);
      return row && parseBio(row);
    },
    pendingBios: () => listPendingBios.all().map(parseBio),
    latestRefusedBios: () => listLatestRefusedBios.all().map(parseBio),
    insertBio: (row: BioDelivery) => insertBio.run(row.operation, row.person, row.state, JSON.stringify(row.attempt)),
    setBioState: (operation: string, state: BioDelivery['state']) => updateBioState.run(state, operation),
    beforeLatestBioChange(id: string, request: string): PersonValues | undefined {
      const change = latestBioChange.get(id);
      if (change?.request === request && change.before_value !== null) return JSON.parse(change.before_value);
    },
    review(id: string): ProjectReview | undefined {
      const row = readReview.get(id);
      return row && JSON.parse(row.review);
    },
    saveReview: db.transaction((id: string, review: ProjectReview, now: number) => {
      deleteExpiredReviews.run(now);
      insertReview.run(id, JSON.stringify(review));
    }),
    put: db.transaction(<K extends keyof Values>(kind: K, id: string, request: string, source: 'obsidian' | 'gtd' | 'checkpoint', value: Values[K]) => {
      const after = JSON.stringify(value);
      const before = read.get(kind, id)?.value ?? null;
      if (before !== null && isDeepStrictEqual(JSON.parse(before), JSON.parse(after))) return;
      write.run(kind, id, after);
      journal.run(kind, id, request, source, before, after);
    }),
  };
}

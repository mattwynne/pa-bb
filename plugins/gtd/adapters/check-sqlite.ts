import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { CheckStore, Job, JobRun } from '../application/checks.ts';

type Db = ReturnType<BbPluginApi['storage']['database']>;
type Row = { job: Job; started_at: number; finished_at: number | null; covered: number | null; ms: number | null; result: string | null; ok_at: number | null };

/** Each scheduled job's last run, one row per job. */
export function sqliteCheckStore(db: Db): CheckStore {
  db.exec(`CREATE TABLE IF NOT EXISTS gtd_job_runs (job TEXT PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER,
    covered INTEGER, ms INTEGER, result TEXT, ok_at INTEGER) STRICT`);
  return {
    put: ({ job, startedAt, finishedAt, covered, ms, result, okAt }: JobRun) =>
      void db.prepare('INSERT OR REPLACE INTO gtd_job_runs VALUES (?, ?, ?, ?, ?, ?, ?)').run(job, startedAt, finishedAt, covered, ms, result, okAt),
    all: () => db.prepare<[], Row>('SELECT * FROM gtd_job_runs').all().map(row => ({ job: row.job, startedAt: row.started_at,
      finishedAt: row.finished_at, covered: row.covered, ms: row.ms, result: row.result, okAt: row.ok_at })),
    // The TODO audit pages through every active owner note.
    owners: () => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gtd_production_owners'").get()
      ? db.prepare<[], { n: number }>('SELECT count(*) AS n FROM gtd_production_owners WHERE active = 1').get()!.n : 0,
  };
}

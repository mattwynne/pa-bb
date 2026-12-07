import { isDeepStrictEqual } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { AreaValues, ContextValues, PersonValues, ProjectValues } from '../application/catalog.ts';

type Database = ReturnType<BbPluginApi['storage']['database']>;
type Values = { project: ProjectValues; area: AreaValues; person: PersonValues; context: ContextValues };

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
  `);
  const read = db.prepare<[string, string], { value: string }>(
    'SELECT value FROM gtd_cohort_catalog WHERE kind = ? AND id = ?');
  const write = db.prepare(`INSERT INTO gtd_cohort_catalog VALUES (?, ?, ?)
    ON CONFLICT(kind, id) DO UPDATE SET value = excluded.value`);
  const journal = db.prepare(`INSERT INTO gtd_cohort_catalog_journal
    (kind, id, request, source, before_value, after_value) VALUES (?, ?, ?, ?, ?, ?)`);
  function get<K extends keyof Values>(kind: K, id: string): Values[K] | undefined {
    const row = read.get(kind, id);
    return row && JSON.parse(row.value);
  }
  return {
    get,
    put: db.transaction(<K extends keyof Values>(kind: K, id: string, request: string, source: 'obsidian' | 'gtd' | 'checkpoint', value: Values[K]) => {
      const after = JSON.stringify(value);
      const before = read.get(kind, id)?.value ?? null;
      if (before !== null && isDeepStrictEqual(JSON.parse(before), JSON.parse(after))) return;
      write.run(kind, id, after);
      journal.run(kind, id, request, source, before, after);
    }),
  };
}

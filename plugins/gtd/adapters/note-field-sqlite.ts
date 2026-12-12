import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Baseline, BaselineField, NoteFieldStore } from '../application/note-edits.ts';

type Db = ReturnType<BbPluginApi['storage']['database']>;
type Row = { note: string | null; value: string; seen: number; hold: string | null; held: string | null; replaced: string | null };

/**
 * Each Project's Area, defer date, name and status folder as its note had them when GTD last wrote or took them in, and the last GTD change
 * GTD knew of when it last found the note unedited. The Project store keeps the table, and seeds it at start and import.
 */
export function sqliteNoteFields(db: Db): NoteFieldStore {
  db.exec('CREATE INDEX IF NOT EXISTS gtd_project_journal_project ON gtd_project_journal(project_id, sequence)');
  // A value GTD replaced, back in the note, is no longer held (Plan 075), nor a note back in Done after a reopen (Plan 076): an
  // earlier build's hold clears, so the next look decides.
  db.exec("UPDATE gtd_project_fields SET hold = NULL, held = NULL WHERE hold IN ('area_replaced', 'defer_replaced', 'status_replaced')");
  const sequence = () => db.prepare<[], { value: number }>('SELECT coalesce(max(sequence), 0) AS value FROM gtd_project_journal').get()!.value;
  const read = db.prepare<[string, string], Row>('SELECT note, value, seen, hold, held, replaced FROM gtd_project_fields WHERE project_id = ? AND field = ?');
  const project = db.prepare<[string], { area_ids: string; defer_until: string | null; title: string; status: string }>(
    'SELECT area_ids, defer_until, title, status FROM gtd_projects WHERE id = ?');
  // A change counts when GTD made it: not a take-in from the note, and not the Project's creation, which GTD writes whole.
  const changed = {
    area: db.prepare<[string], { value: number | null }>(`SELECT max(sequence) AS value FROM gtd_project_journal
      WHERE project_id = ? AND before_value IS NOT NULL AND request_id NOT LIKE 'obsidian:%'
      AND json_extract(before_value, '$.areaIds') IS NOT json_extract(after_value, '$.areaIds')`),
    defer: db.prepare<[string], { value: number | null }>(`SELECT max(sequence) AS value FROM gtd_project_journal
      WHERE project_id = ? AND before_value IS NOT NULL AND request_id NOT LIKE 'obsidian:%'
      AND (json_extract(before_value, '$.status') IS NOT json_extract(after_value, '$.status')
        OR json_extract(before_value, '$.deferUntil') IS NOT json_extract(after_value, '$.deferUntil'))`),
    name: db.prepare<[string], { value: number | null }>(`SELECT max(sequence) AS value FROM gtd_project_journal
      WHERE project_id = ? AND before_value IS NOT NULL AND request_id NOT LIKE 'obsidian:%'
      AND json_extract(before_value, '$.title') IS NOT json_extract(after_value, '$.title')`),
    status: db.prepare<[string], { value: number | null }>(`SELECT max(sequence) AS value FROM gtd_project_journal
      WHERE project_id = ? AND before_value IS NOT NULL AND request_id NOT LIKE 'obsidian:%'
      AND json_extract(before_value, '$.status') IS NOT json_extract(after_value, '$.status')`),
  };
  return {
    sequence,
    get(id: string, field: BaselineField): Baseline {
      const row = read.get(id, field);
      if (row) return row;
      // A Project GTD made after it started, whose note GTD has not written yet: every GTD change to it wins.
      const state = project.get(id);
      if (!state) throw new Error('Project unknown');
      const value = field === 'area' ? JSON.stringify((JSON.parse(state.area_ids) as string[]).sort())
        : field === 'name' ? state.title : field === 'status' ? state.status : state.defer_until ?? '';
      return { note: null, value, seen: 0, hold: null, held: null, replaced: null };
    },
    put(id: string, field: BaselineField, baseline: Baseline) {
      db.prepare('INSERT OR REPLACE INTO gtd_project_fields VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, field, baseline.note, baseline.value, baseline.seen, baseline.hold, baseline.held, baseline.replaced);
    },
    changed: (id: string, field: BaselineField) => changed[field].get(id)?.value ?? 0,
    gave: (id: string, title: string) => !!db.prepare<[string, string], { found: number }>(`SELECT 1 AS found FROM gtd_project_journal
      WHERE project_id = ? AND request_id NOT LIKE 'obsidian:%' AND json_extract(after_value, '$.title') = ? LIMIT 1`).get(id, title),
    holds: () => db.prepare<[], { id: string; field: BaselineField; hold: string }>(
      'SELECT project_id AS id, field, hold FROM gtd_project_fields WHERE hold IS NOT NULL').all(),
    dropped(id: string, field: string, typed: string, at: number, expired: number) {
      db.prepare('DELETE FROM gtd_project_dropped WHERE at <= ?').run(expired);
      db.prepare('INSERT OR REPLACE INTO gtd_project_dropped VALUES (?, ?, ?, ?)').run(id, field, typed, at);
    },
    undrop(id: string, field: string) { db.prepare('DELETE FROM gtd_project_dropped WHERE project_id = ? AND field = ?').run(id, field); },
  };
}

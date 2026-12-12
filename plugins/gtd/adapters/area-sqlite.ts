import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { AreaJournalEntry, AreaJournalValue, AreaOutcome, AreaStandard, AreaState, AreaStore } from '../application/areas.ts';
import type { Area } from '../core/model.ts';
import { pathKey } from '../core/path-key.ts';
import { holdWords } from '../domain/hold-words.ts';
import { asRecorded, byReason, type UnreadableNotes } from '../application/unreadable-notes.ts';

type Db = ReturnType<BbPluginApi['storage']['database']>;
/** One Area as the import found it. `paths` are the earlier paths that refer to it. */
export type ImportedArea = { area: AreaState; generation: string; path: string; aliases: string[] };
type Row = { id: string; generation: string; title: string; parent_id: string | null; folder: number; path: string;
  revision: number; pending: number; failure: string | null; companion: number; companion_failure: string | null };

const state = (row: Row): AreaState => ({ id: row.id, title: row.title, parentId: row.parent_id, folder: row.folder === 1 });
/** The listing shape. `notePath` is where Obsidian has the Area. */
const listedArea = (row: Row, failure = row.failure): Area => ({ id: row.id, title: row.title, notePath: row.path,
  ...(row.parent_id && { parentId: row.parent_id }), ...(failure && { obsidian: 'not_updated' as const,
    obsidianReason: { code: failure, text: holdWords('area', 'note', failure) } }) });

/** Why a landing note waits for the owner in Obsidian: nothing GTD does alone changes it. */
const landingHolds = ['conflict', 'destination_occupied', 'duplicate_id', 'folder_missing'].map(reason => `'${reason}'`).join(', ');
/** `notes` gives the reason each list and count shows for an Area's note, from what GTD recorded. */
export function sqliteAreaStore(db: Db, notes: Pick<UnreadableNotes, 'reason'> = asRecorded) {
  const shown = (path: string, failure: string | null) => notes.reason('area', path, failure);
  db.exec(`
    CREATE TABLE IF NOT EXISTS gtd_area_catalog (slot INTEGER PRIMARY KEY CHECK(slot = 1), imported_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_areas (
      id TEXT PRIMARY KEY, generation TEXT NOT NULL UNIQUE, title TEXT NOT NULL, parent_id TEXT, folder INTEGER NOT NULL,
      path TEXT NOT NULL, revision INTEGER NOT NULL, pending INTEGER NOT NULL, failure TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_area_aliases (path TEXT PRIMARY KEY, path_key TEXT NOT NULL UNIQUE, area_id TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_area_requests (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, outcome TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_area_journal (
      sequence INTEGER PRIMARY KEY, request_id TEXT NOT NULL, area_id TEXT NOT NULL, command TEXT NOT NULL,
      before_value TEXT, after_value TEXT NOT NULL, at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_area_standards (
      area_id TEXT PRIMARY KEY, text TEXT NOT NULL, revision INTEGER NOT NULL, baseline TEXT NOT NULL, version TEXT,
      pending INTEGER NOT NULL, failure TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_area_standards_catalog (slot INTEGER PRIMARY KEY CHECK(slot = 1), imported_at INTEGER NOT NULL) STRICT;
  `);
  // An Area with a note has its companion folder once GTD has made it or found it there, and GTD never makes it again.
  // Why GTD could not make it is kept apart from the note's own hold, so a waiting folder holds nothing else up.
  const columns = new Set(db.prepare<[], { name: string }>('PRAGMA table_info(gtd_areas)').all().map(column => column.name));
  if (!columns.has('companion')) db.exec('ALTER TABLE gtd_areas ADD COLUMN companion INTEGER NOT NULL DEFAULT 0');
  if (!columns.has('companion_failure')) db.exec('ALTER TABLE gtd_areas ADD COLUMN companion_failure TEXT');
  // A top-level Area that is only a folder waits for the projection until GTD has made its landing note.
  db.prepare('UPDATE gtd_areas SET pending = 1 WHERE folder = 1 AND parent_id IS NULL AND pending = 0').run();
  type StandardRow = { area_id: string; text: string; revision: number; baseline: string; version: string | null; pending: number; failure: string | null };
  const standardOf = (row: StandardRow): AreaStandard => ({ text: row.text, revision: row.revision, baseline: row.baseline,
    version: row.version, pending: row.pending === 1, failure: row.failure });
  const standardsImported = () => !!db.prepare('SELECT 1 FROM gtd_area_standards_catalog WHERE slot = 1').get();
  const record = (id: string) => db.prepare<[string], Row>('SELECT * FROM gtd_areas WHERE id = ?').get(id);
  const rows = () => db.prepare<[], Row>('SELECT * FROM gtd_areas ORDER BY id').all();
  const ownerOf = (path: string) => db.prepare<[string], { area_id: string }>(
    'SELECT area_id FROM gtd_area_aliases WHERE path_key = ?').get(pathKey(path))?.area_id;
  const alias = (path: string, id: string) => {
    db.prepare('INSERT OR IGNORE INTO gtd_area_aliases VALUES (?, ?, ?)').run(path, pathKey(path), id);
    return ownerOf(path) === id;
  };
  const insert = (area: AreaState, generation: string, path: string, pending: number) => db.prepare(`INSERT INTO gtd_areas
    (id, generation, title, parent_id, folder, path, revision, pending) VALUES (?, ?, ?, ?, ?, ?, 1, ?)`)
    .run(area.id, generation, area.title, area.parentId, Number(area.folder), path, pending);
  const imported = () => !!db.prepare('SELECT 1 FROM gtd_area_catalog WHERE slot = 1').get();
  /** Every Area ID within this Area, itself included. */
  function family(id: string) {
    const all = rows();
    const ids = new Set([id]);
    for (let grew = true; grew;) {
      grew = false;
      for (const row of all) if (row.parent_id && ids.has(row.parent_id) && !ids.has(row.id)) { ids.add(row.id); grew = true; }
    }
    return [...ids];
  }
  /** A stable ID, then any path an Area has held. */
  const find = (id: string) => record(id) ?? record(ownerOf(id) ?? '');

  const store: AreaStore = {
    transaction: run => db.transaction(run).immediate(),
    list: () => rows().map(state),
    get(id) { const row = record(id); return row && state(row); },
    byPath(path) { const row = record(ownerOf(path) ?? ''); return row && state(row); },
    add(area, path) {
      // A child Area's Action owner is created with it; its generation is the Area's own. The projection checks its note.
      insert(area, area.id, path, 1);
      if (!alias(path, area.id)) throw new Error('Area path in use');
    },
    save(area) {
      db.prepare('UPDATE gtd_areas SET title = ?, parent_id = ?, revision = revision + 1, pending = 1 WHERE id = ?')
        .run(area.title, area.parentId, area.id);
    },
    request(id) {
      const row = db.prepare<[string], { fingerprint: string; outcome: string }>(
        'SELECT fingerprint, outcome FROM gtd_area_requests WHERE request_id = ?').get(id);
      return row && { fingerprint: row.fingerprint, outcome: JSON.parse(row.outcome) as AreaOutcome };
    },
    recordRequest(id, fingerprint, outcome) {
      db.prepare('INSERT INTO gtd_area_requests VALUES (?, ?, ?)').run(id, fingerprint, JSON.stringify(outcome));
    },
    journal({ requestId, areaId, command, before, after }: AreaJournalEntry) {
      db.prepare(`INSERT INTO gtd_area_journal (request_id, area_id, command, before_value, after_value, at) VALUES (?, ?, ?, ?, ?, ?)`)
        .run(requestId, areaId, command, before && JSON.stringify(before), JSON.stringify(after), Date.now());
    },
    standard(id) {
      const row = db.prepare<[string], StandardRow>('SELECT * FROM gtd_area_standards WHERE area_id = ?').get(id);
      return row && standardOf(row);
    },
    putStandard(id, value) {
      db.prepare('INSERT OR REPLACE INTO gtd_area_standards VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(id, value.text, value.revision, value.baseline, value.version, Number(value.pending), value.failure);
    },
  };

  return {
    store, imported,
    /** The Area a reference names, by ID or by a path it has held. */
    resolve(id: string) { const row = find(id); return row && { area: state(row), generation: row.generation, path: row.path }; },
    /** The earlier paths an Area has held. */
    aliases: (id: string) => db.prepare<[string], { path: string }>('SELECT path FROM gtd_area_aliases WHERE area_id = ?').all(id).map(row => row.path),
    generation: (id: string) => record(id)?.generation,
    owns: (generation: string) => !!db.prepare('SELECT 1 FROM gtd_areas WHERE generation = ?').get(generation),
    /** Every Area, as listed, with where Obsidian has it. */
    listed: () => rows().map(row => listedArea(row, shown(row.path, row.failure))),
    /** The path Obsidian last had the Area at, for writing links to it. */
    pathOf: (id: string) => record(id)?.path,
    /** The Area a path refers to, if any. */
    aliasOwner: ownerOf,
    /** The Area whose note or folder GTD last had at exactly this path. */
    areaAt: (path: string) => db.prepare<[string], { id: string }>('SELECT id FROM gtd_areas WHERE path = ?').get(path)?.id,
    /** Every path any Area has held, its current one included. */
    formerPaths: () => db.prepare<[], { path: string; id: string }>('SELECT path, area_id AS id FROM gtd_area_aliases').all(),
    isArea: (id: string) => !!record(id),
    /** Reserve a path for an Area before its note moves there. False if another Area has it. */
    claim: alias,
    /**
     * Record the landing note GTD made for an Area that was only a folder. From then on it is an Area with a note: GTD
     * never makes its note again, and a note that goes missing waits as any other does.
     */
    landed(id: string, path: string) {
      db.transaction(() => {
        db.prepare('UPDATE gtd_areas SET path = ?, folder = 0 WHERE id = ? AND folder = 1').run(path, id);
        alias(path, id);
      }).immediate();
    },
    /** One transaction, all or nothing: every Area, its aliases, and Project Area references rewritten from paths to IDs. */
    importAreas: (prepare: () => ImportedArea[], projectAreas: (toId: (path: string) => string | undefined) => void) =>
      db.transaction(() => {
        if (imported()) return false;
        let aliased = 0, skipped = 0;
        const areas = prepare();
        for (const { area, generation, path } of areas) {
          insert(area, generation, path, Number(area.folder && area.parentId === null));
          if (!alias(path, area.id)) throw new Error('Duplicate Area path');
        }
        // An earlier path refers to its Area unless a current one or another alias already claims it.
        for (const { area, aliases } of areas) for (const path of aliases) {
          if (ownerOf(path)) skipped++;
          else { alias(path, area.id); aliased++; }
        }
        projectAreas(path => ownerOf(path));
        db.prepare('INSERT INTO gtd_area_catalog VALUES (1, ?)').run(Date.now());
        return { areas: areas.length, aliased, skipped };
      }).immediate(),
    journal: (limit = 20) => db.prepare<[number], { request_id: string; area_id: string; command: string; before_value: string | null;
      after_value: string }>('SELECT * FROM gtd_area_journal ORDER BY sequence DESC LIMIT ?').all(limit)
      .map(row => ({ requestId: row.request_id, areaId: row.area_id, command: row.command,
        before: row.before_value === null ? null : JSON.parse(row.before_value) as AreaJournalValue, after: JSON.parse(row.after_value) as AreaJournalValue })),
    // Projection bookkeeping, as for Projects. A revision guards against clearing a mark for a later change.
    // A landing held for something in Obsidian is left out until the Areas folder's listing changes.
    pending: (limit: number, heldLandings = true) => db.prepare<[number, number], Row>(
      `SELECT * FROM gtd_areas WHERE pending = 1 AND (? OR NOT (folder = 1 AND failure IN (${landingHolds})))
       ORDER BY failure IS NOT NULL, revision LIMIT ?`).all(Number(heldLandings), limit)
      .map(row => ({ area: state(row), generation: row.generation, path: row.path, revision: row.revision })),
    /** Changes whenever an Area changes or its projection fails, so the panel refreshes. */
    revision: () => db.prepare<[], { value: number }>('SELECT coalesce(sum(revision), 0) + count(*) + count(failure) AS value FROM gtd_areas').get()!.value,
    pendingCount: () => db.prepare<[], { count: number }>('SELECT count(*) AS count FROM gtd_areas WHERE pending = 1').get()!.count,
    /** Record where the Area's note now is. A moved companion folder takes its children's notes with it. */
    projected(id: string, revision: number, path: string, moved: (areaIds: string[]) => void = () => {}) {
      db.transaction(() => {
        const before = record(id)!.path;
        if (before !== path) moved(family(id));
        db.prepare(`UPDATE gtd_areas SET path = ?, failure = NULL, pending = CASE WHEN revision = ? THEN 0 ELSE 1 END WHERE id = ?`)
          .run(path, revision, id);
        alias(path, id);
        const from = before.replace(/\/$|\.md$/, '') + '/', to = path.replace(/\/$|\.md$/, '') + '/';
        if (from === to) return;
        for (const child of rows().filter(row => row.path.startsWith(from))) {
          const moved = to + child.path.slice(from.length);
          // The child's Action owner follows its note in the next pass.
          db.prepare('UPDATE gtd_areas SET path = ?, pending = 1 WHERE id = ?').run(moved, child.id);
          alias(moved, child.id);
        }
      }).immediate();
    },
    /**
     * Areas whose note is in place and whose companion folder GTD has neither made nor found. One GTD could not make
     * waits for the Areas listing to change, or the hourly look, as a held landing does.
     */
    companions: (limit: number, held = true) => db.prepare<[number, number], Row>(
      `SELECT * FROM gtd_areas WHERE folder = 0 AND companion = 0 AND pending = 0 AND failure IS NULL
       AND (? OR companion_failure IS NULL) ORDER BY companion_failure IS NOT NULL, id LIMIT ?`).all(Number(held), limit)
      .map(row => ({ id: row.id, path: row.path })),
    /** The Area has its companion folder: GTD made it or found it. A folder the owner later removes is not made again. */
    companionMade(id: string) { db.prepare('UPDATE gtd_areas SET companion = 1, companion_failure = NULL WHERE id = ?').run(id); },
    companionHeld(id: string, reason: string) { db.prepare('UPDATE gtd_areas SET companion_failure = ? WHERE id = ?').run(reason, id); },
    reproject(generation: string) { db.prepare('UPDATE gtd_areas SET pending = 1 WHERE generation = ?').run(generation); },
    failed(id: string, reason: string) { db.prepare('UPDATE gtd_areas SET failure = ? WHERE id = ?').run(reason, id); },
    failures: () => byReason(db.prepare<[], { path: string; failure: string }>('SELECT path, failure FROM gtd_areas WHERE failure IS NOT NULL').all()
      .map(row => shown(row.path, row.failure)!)),
    /** Whether the first start has imported every Area's Standard. */
    standardsImported,
    /** Store every imported Standard and record the import, in one transaction, once. */
    importStandards: (write: () => void) => db.transaction(() => {
      if (standardsImported()) return;
      write();
      db.prepare('INSERT INTO gtd_area_standards_catalog VALUES (1, ?)').run(Date.now());
    }).immediate(),
    /** Standards the note does not show yet, with where the Area's note is. A hold that waits for the note to change is left out. */
    pendingStandards: (limit: number) => db.prepare<[number], StandardRow & { generation: string; path: string }>(`
      SELECT s.*, a.generation, a.path FROM gtd_area_standards s JOIN gtd_areas a ON a.id = s.area_id
      WHERE s.pending = 1 AND a.folder = 0 AND (s.failure IS NULL OR s.failure NOT IN ('section_refused', 'standard_edited', 'standard_invalid', 'section_unreadable', 'note_missing')) ORDER BY s.failure IS NOT NULL, s.revision LIMIT ?`).all(limit)
      .map(row => ({ areaId: row.area_id, generation: row.generation, path: row.path, text: row.text, baseline: row.baseline,
        revision: row.revision })),
    standardCounts: () => db.prepare<[], { standards: number; awaitingObsidian: number }>(
      "SELECT count(CASE WHEN text != '' THEN 1 END) AS standards, count(CASE WHEN pending = 1 THEN 1 END) AS awaitingObsidian FROM gtd_area_standards").get()!,
    /** Each Standard Obsidian's note does not show, by Area ID, and why. */
    standardFailures: () => db.prepare<[], { id: string; reason: string; path: string }>(
      'SELECT s.area_id AS id, s.failure AS reason, a.path FROM gtd_area_standards s JOIN gtd_areas a ON a.id = s.area_id WHERE s.failure IS NOT NULL ORDER BY s.area_id').all()
      .map(row => ({ id: row.id, reason: shown(row.path, row.reason)! })),
  };
}
export type SqliteAreas = ReturnType<typeof sqliteAreaStore>;

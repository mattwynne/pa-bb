import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { PeopleImport, PeopleJournalEntry, PeopleStore, PersonState, PhotoMime, ProfileCopy, RoleOutcome, RoleRow } from '../application/people.ts';
import { pathKey } from '../core/path-key.ts';
import { asRecorded, byReason, type UnreadableNotes } from '../application/unreadable-notes.ts';

type Db = ReturnType<BbPluginApi['storage']['database']>;
type RoleRecord = { owner_id: string; person_id: string; role: string; position: number; cell: string | null; line: string | null };
type TableRecord = { owner_id: string; baseline: string; revision: number; pending: number; failure: string | null };
type ProfileRecord = { note_path: string; version: string; copied_at: number; name: string; organization: string | null; bio: string | null;
  photo_path: string | null; photo_source: string | null; photo_mime: PhotoMime | null; photo: Uint8Array | null; photo_unavailable: number };
const roleRow = (row: RoleRecord): RoleRow => ({ personId: row.person_id, role: row.role, cell: row.cell, line: row.line });
const profileCopy = (row: ProfileRecord): ProfileCopy => ({ version: row.version, notePath: row.note_path, copiedAt: row.copied_at, name: row.name,
  organization: row.organization, bio: row.bio, photoUnavailable: !!row.photo_unavailable,
  photo: row.photo && row.photo_mime && row.photo_path ? { mime: row.photo_mime, base64: Buffer.from(row.photo).toString('base64'),
    path: row.photo_path, source: row.photo_source } : null });

/** `notes` gives the reason `catalog status` counts for a note, from what GTD recorded. */
export function sqlitePeopleStore(db: Db, notes: Pick<UnreadableNotes, 'reason'> = asRecorded) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gtd_people_catalog (slot INTEGER PRIMARY KEY CHECK(slot = 1), imported_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_people (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL, contact TEXT,
      declared INTEGER NOT NULL DEFAULT 0, version INTEGER NOT NULL DEFAULT 1, failure TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_person_aliases (path TEXT PRIMARY KEY, path_key TEXT NOT NULL UNIQUE, person_id TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_roles (
      owner_id TEXT NOT NULL, person_id TEXT NOT NULL, role TEXT NOT NULL, position INTEGER NOT NULL, cell TEXT, line TEXT,
      PRIMARY KEY (owner_id, person_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gtd_roles_person ON gtd_roles (person_id);
    CREATE TABLE IF NOT EXISTS gtd_role_tables (
      owner_id TEXT PRIMARY KEY, baseline TEXT NOT NULL, revision INTEGER NOT NULL, pending INTEGER NOT NULL, failure TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_role_requests (request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, outcome TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_person_profiles (
      person_id TEXT PRIMARY KEY, note_path TEXT NOT NULL, version TEXT NOT NULL, copied_at INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      name TEXT NOT NULL, organization TEXT, bio TEXT,
      photo_path TEXT, photo_source TEXT, photo_mime TEXT, photo BLOB, photo_unavailable INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_person_profiles_catalog (slot INTEGER PRIMARY KEY CHECK(slot = 1), filled_at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_people_journal (
      sequence INTEGER PRIMARY KEY, request_id TEXT NOT NULL, command TEXT NOT NULL, owner_id TEXT, person_id TEXT NOT NULL,
      before_value TEXT, after_value TEXT, at INTEGER NOT NULL
    ) STRICT;
  `);
  const person = (id: string) => db.prepare<[string], PersonState>('SELECT id, name, path, contact FROM gtd_people WHERE id = ?').get(id);
  const ownerOf = (path: string) => db.prepare<[string], { person_id: string }>(
    'SELECT person_id FROM gtd_person_aliases WHERE path_key = ?').get(pathKey(path))?.person_id;
  /** A path names the person whose note is there now; a new note at an earlier note's path takes it over. */
  const alias = (path: string, id: string) => db.prepare(`INSERT INTO gtd_person_aliases VALUES (?, ?, ?)
    ON CONFLICT (path_key) DO UPDATE SET path = excluded.path, person_id = excluded.person_id`).run(path, pathKey(path), id);
  const insertPerson = (row: PersonState) => {
    db.prepare('INSERT INTO gtd_people (id, name, path, contact) VALUES (?, ?, ?, ?)').run(row.id, row.name, row.path, row.contact);
    alias(row.path, row.id);
  };
  /** Mark an owner's table for projection. An owner with no table yet starts from no rows. */
  const mark = (ownerId: string) => db.prepare(`INSERT INTO gtd_role_tables VALUES (?, '', 1, 1, NULL)
    ON CONFLICT (owner_id) DO UPDATE SET revision = revision + 1, pending = 1`).run(ownerId);
  const imported = () => !!db.prepare('SELECT 1 FROM gtd_people_catalog WHERE slot = 1').get();

  const store: PeopleStore = {
    transaction: run => db.transaction(run).immediate(),
    person,
    byPath: path => person(ownerOf(path) ?? ''),
    addPerson: insertPerson,
    follow(id, path, name, relink) {
      db.prepare('UPDATE gtd_people SET path = ?, name = ?, version = version + 1 WHERE id = ?').run(path, name, id);
      alias(path, id);
      for (const row of db.prepare<[string], RoleRecord>('SELECT * FROM gtd_roles WHERE person_id = ?').all(id)) {
        db.prepare('UPDATE gtd_roles SET cell = ?, line = ? WHERE owner_id = ? AND person_id = ?')
          .run(row.cell && relink(row.cell), row.line && relink(row.line), row.owner_id, id);
        mark(row.owner_id);
      }
    },
    declare(id, declared) {
      db.prepare('UPDATE gtd_people SET declared = ?, version = version + 1 WHERE id = ? AND declared != ?').run(Number(declared), id, Number(declared));
    },
    flag(id, problem) {
      db.prepare('UPDATE gtd_people SET failure = ? WHERE id = ? AND failure IS NOT ?').run(problem, id, problem);
    },
    problem: id => db.prepare<[string], { failure: string | null }>('SELECT failure FROM gtd_people WHERE id = ?').get(id)?.failure ?? null,
    contact(id, contact) {
      db.prepare('UPDATE gtd_people SET contact = ?, version = version + 1 WHERE id = ? AND contact IS NOT ?').run(contact, id, contact);
    },
    everyone: () => db.prepare<[], PersonState & { version: string | null; copiedFrom: string | null; photoUnavailable: number | null }>(`SELECT p.id, p.name,
      p.path, p.contact, c.version, c.note_path AS copiedFrom, c.photo_unavailable AS photoUnavailable
      FROM gtd_people p LEFT JOIN gtd_person_profiles c ON c.person_id = p.id ORDER BY p.id`).all()
      .map(row => ({ ...row, photoUnavailable: row.photoUnavailable === 1 })),
    profile(id, photo = true) {
      // The directory and pills never read the photo itself.
      const row = db.prepare<[string], ProfileRecord>(`SELECT note_path, version, copied_at, name, organization, bio, photo_path, photo_source,
        photo_mime, ${photo ? 'photo' : 'NULL AS photo'}, photo_unavailable FROM gtd_person_profiles WHERE person_id = ?`).get(id);
      return row && profileCopy(row);
    },
    putProfile(id, { notePath, version, copiedAt, name, organization, bio, photo, photoUnavailable }) {
      db.prepare(`INSERT INTO gtd_person_profiles (person_id, note_path, version, copied_at, name, organization, bio, photo_path, photo_source,
        photo_mime, photo, photo_unavailable) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (person_id) DO UPDATE SET note_path = excluded.note_path, version = excluded.version, copied_at = excluded.copied_at, revision = revision + 1,
        name = excluded.name, organization = excluded.organization, bio = excluded.bio, photo_path = excluded.photo_path,
        photo_source = excluded.photo_source, photo_mime = excluded.photo_mime, photo = excluded.photo,
        photo_unavailable = excluded.photo_unavailable`).run(id, notePath, version, copiedAt, name, organization, bio, photo?.path ?? null,
        photo?.source ?? null, photo?.mime ?? null, photo ? Buffer.from(photo.base64, 'base64') : null, Number(photoUnavailable));
    },
    roles: ownerId => db.prepare<[string], RoleRecord>('SELECT * FROM gtd_roles WHERE owner_id = ? ORDER BY position').all(ownerId).map(roleRow),
    rolesOf: personId => db.prepare<[string], { owner_id: string; role: string }>(
      'SELECT owner_id, role FROM gtd_roles WHERE person_id = ? ORDER BY owner_id').all(personId).map(row => ({ ownerId: row.owner_id, role: row.role })),
    setRole(ownerId, personId, role) {
      db.prepare(`INSERT INTO gtd_roles (owner_id, person_id, role, position)
        VALUES (?, ?, ?, (SELECT coalesce(max(position), 0) + 1 FROM gtd_roles WHERE owner_id = ?))
        ON CONFLICT (owner_id, person_id) DO UPDATE SET role = excluded.role, line = NULL`).run(ownerId, personId, role, ownerId);
      mark(ownerId);
    },
    removeRole(ownerId, personId) {
      db.prepare('DELETE FROM gtd_roles WHERE owner_id = ? AND person_id = ?').run(ownerId, personId);
      mark(ownerId);
    },
    request(id) {
      const row = db.prepare<[string], { fingerprint: string; outcome: string }>(
        'SELECT fingerprint, outcome FROM gtd_role_requests WHERE request_id = ?').get(id);
      return row && { fingerprint: row.fingerprint, outcome: JSON.parse(row.outcome) as RoleOutcome };
    },
    recordRequest(id, fingerprint, outcome) {
      db.prepare('INSERT INTO gtd_role_requests VALUES (?, ?, ?)').run(id, fingerprint, JSON.stringify(outcome));
    },
    journal({ requestId, command, ownerId, personId, before, after }: PeopleJournalEntry) {
      db.prepare(`INSERT INTO gtd_people_journal (request_id, command, owner_id, person_id, before_value, after_value, at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(requestId, command, ownerId, personId, before, after, Date.now());
    },
  };

  const filled = () => !!db.prepare('SELECT 1 FROM gtd_person_profiles_catalog WHERE slot = 1').get();
  return {
    store, imported, filled,
    /** Write the first fill's copies and record it as done, in one transaction. */
    fill: (write: () => void) => db.transaction(() => {
      if (filled()) return;
      write();
      db.prepare('INSERT INTO gtd_person_profiles_catalog VALUES (1, ?)').run(Date.now());
    }).immediate(),
    profileCounts: () => db.prepare<[], { profiles: number; bios: number; photos: number; photoBytes: number; photosUnavailable: number }>(
      `SELECT count(*) AS profiles, count(bio) AS bios, count(photo) AS photos, coalesce(sum(length(photo)), 0) AS photoBytes,
      coalesce(sum(photo_unavailable), 0) AS photosUnavailable FROM gtd_person_profiles`).get()!,
    /** The Person IDs with a role on any of these Projects or Areas. */
    involvedIn: (ownerIds: string[]) => new Set(db.prepare<[string], { person_id: string }>(
      'SELECT DISTINCT person_id FROM gtd_roles WHERE owner_id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ownerIds))
      .map(row => row.person_id)),
    counts: () => db.prepare<[], { people: number; contacts: number; roles: number }>(`SELECT (SELECT count(*) FROM gtd_people) AS people,
      (SELECT count(contact) FROM gtd_people) AS contacts, (SELECT count(*) FROM gtd_roles) AS roles`).get()!,
    /**
     * One transaction: every Person with their note path as an alias, every role, and each table as the note had it.
     * Each Person starts undeclared, so the first projection writes their ID into their note.
     */
    importPeople: (prepare: () => PeopleImport) => db.transaction(() => {
      if (imported()) return false;
      const { people, roles, tables } = prepare();
      for (const row of people) insertPerson(row);
      const positions = new Map<string, number>();
      for (const row of roles) {
        const position = (positions.get(row.ownerId) ?? 0) + 1;
        positions.set(row.ownerId, position);
        db.prepare('INSERT INTO gtd_roles VALUES (?, ?, ?, ?, ?, ?)').run(row.ownerId, row.personId, row.role, position, row.cell, row.line);
      }
      for (const { ownerId, baseline } of tables) db.prepare('INSERT INTO gtd_role_tables VALUES (?, ?, 1, 0, NULL)').run(ownerId, baseline);
      db.prepare('INSERT INTO gtd_people_catalog VALUES (1, ?)').run(Date.now());
      return { people: people.length, roles: roles.length, tables: tables.length };
    }).immediate(),
    journal: (limit = 20) => db.prepare<[number], { request_id: string; command: PeopleJournalEntry['command']; owner_id: string | null;
      person_id: string; before_value: string | null; after_value: string | null }>(
      'SELECT * FROM gtd_people_journal ORDER BY sequence DESC LIMIT ?').all(limit)
      .map((row): PeopleJournalEntry => ({ requestId: row.request_id, command: row.command, ownerId: row.owner_id, personId: row.person_id,
        before: row.before_value, after: row.after_value })),
    // Projection bookkeeping, as for Projects and Areas. A revision guards against clearing a mark for a later change.
    pending: (limit: number) => db.prepare<[number], TableRecord>(
      'SELECT * FROM gtd_role_tables WHERE pending = 1 ORDER BY failure IS NOT NULL, revision LIMIT ?').all(limit)
      .map(row => ({ ownerId: row.owner_id, baseline: row.baseline, revision: row.revision,
        rows: store.roles(row.owner_id).map(role => ({ ...role, path: person(role.personId)!.path })) })),
    pendingCount: () => db.prepare<[], { count: number }>(`SELECT (SELECT count(*) FROM gtd_role_tables WHERE pending = 1) +
      (SELECT count(*) FROM gtd_people WHERE declared = 0 AND failure IS NOT 'note_missing') AS count`).get()!.count,
    /** Changes whenever a role or a Person changes or a projection fails, so the panel refreshes. */
    revision: () => db.prepare<[], { value: number }>(`SELECT
      (SELECT coalesce(sum(revision), 0) + count(failure) FROM gtd_role_tables) +
      (SELECT coalesce(sum(version), 0) + count(failure) FROM gtd_people) +
      (SELECT coalesce(sum(revision), 0) FROM gtd_person_profiles) AS value`).get()!.value,
    /** Record the table GTD wrote, or found already matching. */
    projected(ownerId: string, revision: number, baseline: string) {
      db.prepare(`UPDATE gtd_role_tables SET baseline = ?, failure = NULL, pending = CASE WHEN revision = ? THEN 0 ELSE 1 END
        WHERE owner_id = ?`).run(baseline, revision, ownerId);
    },
    failed(ownerId: string, reason: string) { db.prepare('UPDATE gtd_role_tables SET failure = ? WHERE owner_id = ?').run(reason, ownerId); },
    // A role table is in its Project's or Area's note.
    failures: () => byReason(db.prepare<[], { owner: 'project' | 'area' | 'person'; path: string | null; reason: string }>(`
      SELECT CASE WHEN p.id IS NOT NULL THEN 'project' ELSE 'area' END AS owner, coalesce(p.found, p.path, a.path) AS path, r.failure AS reason
        FROM gtd_role_tables r LEFT JOIN gtd_projects p ON p.id = r.owner_id LEFT JOIN gtd_areas a ON a.id = r.owner_id WHERE r.failure IS NOT NULL
      UNION ALL SELECT 'person', path, failure FROM gtd_people WHERE failure IS NOT NULL`).all().map(row => notes.reason(row.owner, row.path, row.reason))),
    /** People whose note does not yet declare their ID. A note GTD does not follow now, or that has gone, waits until it does. */
    pendingPeople: (limit: number) => db.prepare<[number], { id: string; path: string }>(`SELECT id, path FROM gtd_people
      WHERE declared = 0 AND (failure IS NULL OR failure NOT IN ('duplicate_note', 'note_missing')) ORDER BY failure IS NOT NULL, id LIMIT ?`).all(limit)
      .map(row => ({ personId: row.id, path: row.path })),
    /** The note declares the person's ID. */
    personProjected(id: string, path: string) {
      db.prepare('UPDATE gtd_people SET declared = 1, failure = NULL WHERE id = ? AND path = ?').run(id, path);
    },
    personFailed(id: string, reason: string) { db.prepare('UPDATE gtd_people SET failure = ? WHERE id = ?').run(reason, id); },
  };
}
export type SqlitePeople = ReturnType<typeof sqlitePeopleStore>;

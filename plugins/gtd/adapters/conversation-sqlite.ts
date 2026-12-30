import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { Conversation, ConversationOutcome, ConversationStore, ConversationSync, ThreadIdentity } from '../application/correspondence.ts';
import { gmailIdentity } from '../application/correspondence.ts';
import { asRecorded, type UnreadableNotes } from '../application/unreadable-notes.ts';

type Db = ReturnType<BbPluginApi['storage']['database']>;
type SyncRow = { project_id: string; revision: number; baseline: string; version: string | null; pending: number; failure: string | null };
/** Holds that wait for the note to change, or for a new change: the projection does not try them again. */
const waiting = ['section_refused', 'conversations_edited', 'conversations_invalid', 'section_unreadable', 'note_missing'];

// Index the Fastmail route without its optional message suffix. Keep the
// query and fragment verbatim, including the web account selector.
const fastmailRoute = "url GLOB 'https://app.fastmail.com/mail/*'";
const suffixAt = "instr(replace(url, '#', '?') || '?', '?')";
const path = `substr(url, 1, ${suffixAt} - 1)`;
const stem = `rtrim(${path}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-')`;
const conversationKey = `CASE WHEN substr(${stem}, -1) = '.' AND length(${stem}) < length(${path})
  THEN substr(${stem}, 1, length(${stem}) - 1) || substr(url, ${suffixAt}) ELSE url END`;

/** Each Project's saved conversations, with requests and journal entries in the Project store's tables. */
/** `notes` gives the reason `catalog status` shows for a Project's note, from what GTD recorded. */
export function sqliteConversationStore(db: Db, notes: Pick<UnreadableNotes, 'reason'> = asRecorded) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gtd_project_conversations (
      project_id TEXT NOT NULL, url TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL, return_date TEXT,
      position INTEGER NOT NULL, PRIMARY KEY (project_id, url)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_project_conversation_sync (
      project_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, baseline TEXT NOT NULL, version TEXT,
      pending INTEGER NOT NULL, failure TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_project_conversations_catalog (slot INTEGER PRIMARY KEY CHECK(slot = 1), imported_at INTEGER NOT NULL) STRICT;
  `);
  if (!db.prepare<[], { name: string }>('PRAGMA table_info(gtd_project_conversations)').all().some(col => col.name === 'identity'))
    db.exec('ALTER TABLE gtd_project_conversations ADD COLUMN identity TEXT');
  db.exec(`CREATE INDEX IF NOT EXISTS gtd_fastmail_conversation_key
    ON gtd_project_conversations (${conversationKey}, project_id) WHERE ${fastmailRoute}`);
  db.exec(`CREATE TABLE IF NOT EXISTS gtd_correspondence_message_baselines (
    provider TEXT NOT NULL, account_id TEXT NOT NULL, thread_id TEXT NOT NULL, latest TEXT NOT NULL,
    PRIMARY KEY (provider, account_id, thread_id)
  ) STRICT`);
  const imported = () => !!db.prepare('SELECT 1 FROM gtd_project_conversations_catalog').get();
  const failures = () => db.prepare<[], { id: string; reason: string }>(
    'SELECT project_id AS id, failure AS reason FROM gtd_project_conversation_sync WHERE failure IS NOT NULL ORDER BY project_id').all();
  const store: ConversationStore = {
    transaction: run => db.transaction(run).immediate(),
    imported,
    project: id => !!db.prepare('SELECT 1 FROM gtd_projects WHERE id = ?').get(id),
    list: id => db.prepare<[string], { url: string; title: string; state: Conversation['state']; return_date: string | null; identity: string | null }>(
      'SELECT url, title, state, return_date, identity FROM gtd_project_conversations WHERE project_id = ? ORDER BY position').all(id)
      .map(row => {
        const identity = row.identity ? JSON.parse(row.identity) as ThreadIdentity : gmailIdentity(row.url);
        return { url: row.url, title: row.title, state: row.state, ...(row.return_date && { returnDate: row.return_date }),
          ...(identity && { identity }) };
      }),
    sync(id) {
      const row = db.prepare<[string], SyncRow>('SELECT * FROM gtd_project_conversation_sync WHERE project_id = ?').get(id);
      return row && { revision: row.revision, baseline: JSON.parse(row.baseline), version: row.version, pending: !!row.pending, failure: row.failure };
    },
    save(id, conversations, sync: ConversationSync) {
      db.prepare('DELETE FROM gtd_project_conversations WHERE project_id = ?').run(id);
      const insert = db.prepare('INSERT INTO gtd_project_conversations (project_id, url, title, state, return_date, position, identity) VALUES (?, ?, ?, ?, ?, ?, ?)');
      conversations.forEach((row, position) => insert.run(id, row.url, row.title, row.state, row.returnDate ?? null, position, row.identity ? JSON.stringify(row.identity) : null));
      db.prepare('INSERT OR REPLACE INTO gtd_project_conversation_sync VALUES (?, ?, ?, ?, ?, ?)')
        .run(id, sync.revision, JSON.stringify(sync.baseline), sync.version, sync.pending ? 1 : 0, sync.failure);
    },
    request(id) {
      const row = db.prepare<[string], { fingerprint: string; outcome: string }>(
        'SELECT fingerprint, outcome FROM gtd_project_requests WHERE request_id = ?').get(id);
      return row && { fingerprint: row.fingerprint, outcome: JSON.parse(row.outcome) as ConversationOutcome };
    },
    recordRequest(id, fingerprint, outcome) {
      db.prepare('INSERT INTO gtd_project_requests VALUES (?, ?, ?)').run(id, fingerprint, JSON.stringify(outcome));
    },
    journal({ requestId, projectId, command, before, after }) {
      db.prepare(`INSERT INTO gtd_project_journal (request_id, project_id, command, before_value, after_value, at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(requestId, projectId, command, JSON.stringify(before), JSON.stringify(after), Date.now());
    },
  };
  return {
    store, imported,
    /** One local read of the catalogue and its filings, with no provider calls. */
    topicSnapshot: <T>(read: () => T) => db.transaction(read)(),
    matchingFastmailFilings(keys: string[], limit: number) {
      return db.prepare<[string, number], { key: string; projectId: string }>(`
        SELECT DISTINCT ${conversationKey} AS key, project_id AS projectId
        FROM gtd_project_conversations
        WHERE ${fastmailRoute} AND ${conversationKey} IN (SELECT value FROM json_each(?))
          AND EXISTS (SELECT 1 FROM gtd_projects WHERE id = project_id)
        LIMIT ?`).all(JSON.stringify(keys), limit);
    },
    identify(projectId: string, url: string, identity: ThreadIdentity) {
      db.prepare('UPDATE gtd_project_conversations SET identity = ? WHERE project_id = ? AND url = ?')
        .run(JSON.stringify(identity), projectId, url);
    },
    baseline<T>(identity: ThreadIdentity): T | undefined {
      const row = db.prepare<[string, string, string], { latest: string }>(
        'SELECT latest FROM gtd_correspondence_message_baselines WHERE provider = ? AND account_id = ? AND thread_id = ?')
        .get(identity.provider, identity.accountId, identity.threadId);
      return row && JSON.parse(row.latest) as T;
    },
    saveBaseline(identity: ThreadIdentity, latest: unknown) {
      db.prepare('INSERT OR REPLACE INTO gtd_correspondence_message_baselines VALUES (?, ?, ?, ?)')
        .run(identity.provider, identity.accountId, identity.threadId, JSON.stringify(latest));
    },
    /** Store every imported list and record the import, in one transaction, once. */
    importAll: (write: () => void) => db.transaction(() => {
      if (imported()) return;
      write();
      db.prepare('INSERT INTO gtd_project_conversations_catalog VALUES (1, ?)').run(Date.now());
    }).immediate(),
    /** Lists the note does not show yet, with the Project's note. A hold that waits for the note is left out. */
    pending: (limit: number) => db.prepare<unknown[], SyncRow & { generation: string; path: string }>(`
      SELECT s.*, p.generation, p.path FROM gtd_project_conversation_sync s JOIN gtd_projects p ON p.id = s.project_id
      WHERE s.pending = 1 AND p.path IS NOT NULL AND (s.failure IS NULL OR s.failure NOT IN (${waiting.map(() => '?').join(', ')}))
      ORDER BY s.failure IS NOT NULL, s.revision LIMIT ?`).all(...waiting, limit)
      .map(row => ({ projectId: row.project_id, generation: row.generation, path: row.path, revision: row.revision,
        baseline: JSON.parse(row.baseline) as Conversation[], conversations: store.list(row.project_id) })),
    /** The Project a generation belongs to, and its note. */
    byGeneration: (generation: string) => db.prepare<[string], { id: string; path: string | null }>(
      'SELECT id, path FROM gtd_projects WHERE generation = ?').get(generation),
    counts: () => db.prepare<[], { conversations: number; awaitingObsidian: number }>(`SELECT
      (SELECT count(*) FROM gtd_project_conversations) AS conversations,
      (SELECT count(*) FROM gtd_project_conversation_sync WHERE pending = 1) AS awaitingObsidian`).get()!,
    /** Each list Obsidian's note does not show, by Project ID, and why. */
    failures: () => db.prepare<[], { id: string; reason: string; path: string | null }>(`SELECT c.project_id AS id, c.failure AS reason,
      coalesce(p.found, p.path) AS path FROM gtd_project_conversation_sync c LEFT JOIN gtd_projects p ON p.id = c.project_id
      WHERE c.failure IS NOT NULL ORDER BY c.project_id`).all().map(row => ({ id: row.id, reason: notes.reason('project', row.path, row.reason) })),
    /** Changes whenever a list changes or a hold starts, ends or changes reason, so the panel refreshes. */
    revision: () => db.prepare<[], { value: number }>('SELECT coalesce(sum(revision), 0) AS value FROM gtd_project_conversation_sync').get()!.value +
      [...JSON.stringify(failures())].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) % 1e9, 0),
  };
}
export type SqliteConversations = ReturnType<typeof sqliteConversationStore>;

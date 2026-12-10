import type { BbPluginApi } from '@get-bb/plugin-sdk';
import type { LinkKind, RecordedLink, ThreadCopy, ThreadLink, ThreadLinkStore } from '../application/thread-links.ts';

type Db = ReturnType<BbPluginApi['storage']['database']>;
type Row = { thread_id: string; kind: LinkKind; source: string; gtd_id: string; title: string; archived: number; created_at: number; refreshed_at: number };
const recorded = (row: Row): RecordedLink => ({ threadId: row.thread_id, kind: row.kind, source: row.source, id: row.gtd_id, title: row.title,
  archived: !!row.archived, createdAt: row.created_at, refreshedAt: row.refreshed_at });
const placeholders = (values: unknown[]) => values.map(() => '?').join(', ');

/**
 * GTD's record of which BB thread belongs to which Project or Area, with a copy of each thread for display. BB owns the
 * thread; this copy follows it. Every call runs inside `transaction` or is a single statement.
 */
export function sqliteThreadLinkStore(db: Db): ThreadLinkStore {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gtd_thread_links (
      thread_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('project', 'area')), source TEXT NOT NULL, gtd_id TEXT NOT NULL,
      title TEXT NOT NULL, archived INTEGER NOT NULL, created_at INTEGER NOT NULL, refreshed_at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, kind)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gtd_thread_links_target ON gtd_thread_links (kind, source, gtd_id);
    CREATE TABLE IF NOT EXISTS gtd_thread_link_copy_failures (thread_id TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_thread_link_catalog (slot INTEGER PRIMARY KEY CHECK (slot = 1), imported_at INTEGER NOT NULL,
      links INTEGER NOT NULL) STRICT;
  `);
  const insert = (threadId: string, link: ThreadLink, copy: ThreadCopy, at: number) =>
    db.prepare('INSERT OR REPLACE INTO gtd_thread_links VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(threadId, link.kind, link.source, link.id, copy.title, copy.archived ? 1 : 0, copy.createdAt, at);
  return {
    transaction: run => db.transaction(run).immediate(),
    imported: () => !!db.prepare('SELECT 1 FROM gtd_thread_link_catalog').get(),
    set(threadId, link, copy, at) {
      db.prepare('DELETE FROM gtd_thread_links WHERE thread_id = ?').run(threadId);
      if (link) insert(threadId, link, copy, at);
    },
    links: threadIds => threadIds.length ? db.prepare<string[], Row>(
      `SELECT * FROM gtd_thread_links WHERE thread_id IN (${placeholders(threadIds)}) ORDER BY thread_id, kind`).all(...threadIds).map(recorded) : [],
    linkedTo: (kind, source, ids) => ids.length ? db.prepare<string[], Row>(
      `SELECT * FROM gtd_thread_links WHERE kind = ? AND source = ? AND gtd_id IN (${placeholders(ids)}) ORDER BY created_at DESC, thread_id`)
      .all(kind, source, ...ids).map(recorded) : [],
    refresh(threadId, copy, at) {
      const before = db.prepare<[string], Row>('SELECT * FROM gtd_thread_links WHERE thread_id = ? LIMIT 1').get(threadId);
      if (!before) return 'unrecorded';
      db.prepare('UPDATE gtd_thread_links SET title = ?, archived = ?, created_at = ?, refreshed_at = ? WHERE thread_id = ?')
        .run(copy.title, copy.archived ? 1 : 0, copy.createdAt, at, threadId);
      return before.title !== copy.title || !!before.archived !== copy.archived ? 'changed' : 'unchanged';
    },
    add: insert,
    remove(threadId) {
      db.prepare('DELETE FROM gtd_thread_link_copy_failures WHERE thread_id = ?').run(threadId);
      return db.prepare('DELETE FROM gtd_thread_links WHERE thread_id = ?').run(threadId).changes > 0;
    },
    stalest: limit => db.prepare<[number], { thread_id: string }>(
      'SELECT thread_id FROM gtd_thread_links GROUP BY thread_id ORDER BY min(refreshed_at), thread_id LIMIT ?').all(limit).map(row => row.thread_id),
    copyFailed(threadId, failed, at) {
      if (failed) db.prepare('INSERT OR REPLACE INTO gtd_thread_link_copy_failures VALUES (?, ?)').run(threadId, at);
      else db.prepare('DELETE FROM gtd_thread_link_copy_failures WHERE thread_id = ?').run(threadId);
    },
    copyFailures: () => db.prepare<[], { thread_id: string }>('SELECT thread_id FROM gtd_thread_link_copy_failures ORDER BY thread_id').all()
      .map(row => row.thread_id),
    import(links, keep, at) {
      const kept = [...keep];
      db.prepare(`DELETE FROM gtd_thread_links${kept.length ? ` WHERE thread_id NOT IN (${placeholders(kept)})` : ''}`).run(...kept);
      for (const link of links) if (!keep.has(link.threadId)) insert(link.threadId, link, link, at);
      db.prepare('INSERT OR REPLACE INTO gtd_thread_link_catalog VALUES (1, ?, ?)').run(at, links.length);
    },
    all: () => db.prepare<[], Row>('SELECT * FROM gtd_thread_links ORDER BY thread_id, kind').all().map(recorded),
  };
}

/**
 * GTD's thread starts, in the table its start command claims each request in before BB creates the thread: when it asked,
 * and which thread GTD recorded for a start whose answer it never heard.
 */
export function sqliteThreadStarts(db: Db) {
  threadRequestTable(db);
  return {
    pending: (since: number) => db.prepare<[number], { id: string; requested_at: number | null }>(`SELECT id, requested_at FROM thread_requests
      WHERE thread_id IS NULL AND recorded_thread_id IS NULL AND requested_at >= ? ORDER BY requested_at`).all(since)
      .map(row => ({ requestId: row.id, requestedAt: row.requested_at })),
    /** Mark the thread found for a start: false when the request was already answered or found. */
    found: (requestId: string, threadId: string) => db.prepare(
      'UPDATE thread_requests SET recorded_thread_id = ? WHERE id = ? AND thread_id IS NULL AND recorded_thread_id IS NULL').run(threadId, requestId).changes > 0,
  };
}

/** The table GTD's thread starts are claimed in, with when each was asked and the thread GTD recorded for it. */
export function threadRequestTable(db: Db) {
  db.exec('CREATE TABLE IF NOT EXISTS thread_requests (id TEXT PRIMARY KEY, reference TEXT NOT NULL, thread_id TEXT)');
  const columns = new Set(db.prepare<[], { name: string }>('PRAGMA table_info(thread_requests)').all().map(column => column.name));
  if (!columns.has('requested_at')) db.exec('ALTER TABLE thread_requests ADD COLUMN requested_at INTEGER');
  if (!columns.has('recorded_thread_id')) db.exec('ALTER TABLE thread_requests ADD COLUMN recorded_thread_id TEXT');
}

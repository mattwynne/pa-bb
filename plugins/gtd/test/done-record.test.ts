// The words for every way a Project is marked Done and every thread outcome, and the journal's three new columns: added
// once at start-up, every existing row left as it was, and the earlier build's statements still running on the new layout.
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { doneFromNoteWords, doneWords, type DoneRecord, type DoneThreads } from '../domain/hold-words.ts';
import { sqliteProjectStore } from '../adapters/project-sqlite.ts';

const at = Date.UTC(2026, 11, 12, 21, 2);
const ids = { archivedIds: [] };
const threads = (linked: number, archived: number, already = 0, leftOpen = 0): DoneThreads => ({ linked, archived, already, leftOpen, ...ids });
const words = (record: Partial<DoneRecord>) => doneWords({ at, route: 'gtd', threads: null, ...record });

test('the first sentence says when, in the owner\'s time, and which way', () => {
  assert.equal(words({}), 'Marked Done in GTD on 12 December 2026 at 2:02 pm.');
  assert.equal(words({ route: 'agent', threadId: 'thr_a' }), 'Marked Done on 12 December 2026 at 2:02 pm by an agent in a thread.');
  assert.equal(words({ route: 'agent' }), 'Marked Done on 12 December 2026 at 2:02 pm by an agent.');
  assert.equal(words({ route: 'note' }), 'Marked Done on 12 December 2026 at 2:02 pm because its note was moved into the Done folder in Obsidian.');
  // UTC−7 all year: midnight UTC on 1 July is 5 pm on 30 June.
  assert.equal(words({ at: Date.UTC(2026, 6, 1) }), 'Marked Done in GTD on 30 June 2026 at 5:00 pm.');
});

test('the thread sentence for every outcome, and none when GTD does not know or has nothing true to say', () => {
  const reopen = ' Reopening the project leaves its threads archived; unarchive any you want back in BB.';
  const cases: [DoneThreads | null, string][] = [
    [null, ''],
    [threads(0, 0), ' It had no linked threads.'],
    [threads(1, 1), ' 1 linked thread was archived.' + reopen],
    [threads(3, 3), ' 3 linked threads were archived.' + reopen],
    [threads(3, 1, 2), ' 1 linked thread was archived; 2 were already archived.' + reopen],
    [threads(2, 0, 2), ' 2 linked threads were already archived.'],
    [threads(3, 2, 0, 1), ' 2 linked threads were archived; 1 was left open so the agent could finish its turn.' + reopen],
    [threads(1, 0, 0, 1), ' 1 linked thread was left open so the agent could finish its turn.'],
    [threads(4, 1, 1, 2), ' 1 linked thread was archived; 2 were left open so the agent could finish its turn; 1 was already archived.' + reopen],
    // Linked in GTD's record, but BB no longer had it: nothing is said of it.
    [threads(1, 0), ''],
    [{ unconfirmed: true, ...ids }, ' GTD could not confirm that its linked threads were archived.' + reopen],
  ];
  for (const [outcome, expected] of cases) assert.equal(words({ threads: outcome }), 'Marked Done in GTD on 12 December 2026 at 2:02 pm.' + expected, JSON.stringify(outcome));
});

test('the Obsidian tab\'s words for a Done from a note say how to undo it', () => {
  assert.equal(doneFromNoteWords(threads(2, 2)), '2 linked threads were archived. To undo, reopen the project in GTD, then unarchive its threads in BB; reopening leaves them archived.');
  assert.equal(doneFromNoteWords(threads(0, 0)), 'It had no linked threads. To undo, reopen the project in GTD.');
  assert.equal(doneFromNoteWords({ unconfirmed: true, ...ids }),
    'GTD could not confirm that its linked threads were archived. To undo, reopen the project in GTD, then unarchive its threads in BB; reopening leaves them archived.');
  assert.equal(doneFromNoteWords(null), 'To undo, reopen the project in GTD; if any of its threads were archived, unarchive them in BB.');
});

test('start-up adds the journal\'s three columns once, leaves every row as it was, and the earlier build\'s statements still run', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE gtd_project_journal (sequence INTEGER PRIMARY KEY, request_id TEXT NOT NULL, project_id TEXT NOT NULL, command TEXT NOT NULL,
    before_value TEXT, after_value TEXT NOT NULL, at INTEGER NOT NULL) STRICT`);
  const insert = db.prepare(`INSERT INTO gtd_project_journal (request_id, project_id, command, before_value, after_value, at) VALUES (?, ?, ?, ?, ?, ?)`);
  insert.run('r1', 'p1', 'done', '{"status":"active"}', '{"status":"done"}', 1);
  insert.run('obsidian:r2', 'p2', 'activate', null, '{"status":"active"}', 2);
  const rows = () => db.prepare('SELECT sequence, request_id, project_id, command, before_value, after_value, at FROM gtd_project_journal ORDER BY sequence').all();
  const before = rows();
  sqliteProjectStore(db as never);
  sqliteProjectStore(db as never);
  const columns = (db.prepare('PRAGMA table_info(gtd_project_journal)').all() as { name: string }[]).map(column => column.name);
  assert.deepEqual(columns, ['sequence', 'request_id', 'project_id', 'command', 'before_value', 'after_value', 'at', 'route', 'thread_id', 'threads']);
  assert.deepEqual(rows(), before);
  assert.deepEqual(db.prepare('SELECT count(*) AS n FROM gtd_project_journal WHERE route IS NOT NULL OR thread_id IS NOT NULL OR threads IS NOT NULL').get(), { n: 0 });
  // The earlier build writes and reads by named columns only.
  insert.run('r3', 'p1', 'activate', null, '{"status":"active"}', 3);
  assert.equal(db.prepare('SELECT request_id, project_id, command, before_value, after_value FROM gtd_project_journal ORDER BY sequence DESC LIMIT ?').all(5).length, 3);
  // And the columns can be taken away again.
  for (const column of ['threads', 'thread_id', 'route']) db.exec(`ALTER TABLE gtd_project_journal DROP COLUMN ${column}`);
  assert.deepEqual(rows().slice(0, 2), before);
});

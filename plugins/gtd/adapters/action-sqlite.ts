import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { Action, ActionOwner } from '../domain/action.ts';
import { replayActionReceipt, type ActionDecision, type ActionState, type ActionStore } from '../application/action-store.ts';

// The caller owns the connection. Use one database per dataset in this proof.
export function sqliteActionStore(db: Pick<Database.Database, 'exec' | 'prepare' | 'transaction'>): ActionStore {
  db.transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS gtd_action_owners (
      kind TEXT NOT NULL CHECK (kind IN ('project', 'area')),
      id TEXT NOT NULL,
      action_order TEXT NOT NULL,
      PRIMARY KEY (kind, id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_action_rows (
      id TEXT PRIMARY KEY,
      owner_kind TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      title TEXT NOT NULL COLLATE BINARY,
      status TEXT NOT NULL CHECK (status IN ('todo', 'in_progress', 'done')),
      contexts TEXT NOT NULL,
      version INTEGER NOT NULL CHECK (version >= 1),
      present INTEGER NOT NULL CHECK (present IN (0, 1)),
      FOREIGN KEY (owner_kind, owner_id) REFERENCES gtd_action_owners(kind, id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS gtd_action_owner_rows ON gtd_action_rows(owner_kind, owner_id);
    CREATE UNIQUE INDEX IF NOT EXISTS gtd_action_live_title
      ON gtd_action_rows(owner_kind, owner_id, title) WHERE present = 1;
    CREATE TABLE IF NOT EXISTS gtd_action_requests (
      sequence INTEGER PRIMARY KEY,
      request_id TEXT NOT NULL UNIQUE,
      input_digest TEXT NOT NULL,
      owner_kind TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      command TEXT NOT NULL,
      source TEXT NOT NULL,
      decision TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_action_journal (
      sequence INTEGER PRIMARY KEY REFERENCES gtd_action_requests(sequence),
      effects TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS gtd_action_publications (
      sequence INTEGER PRIMARY KEY REFERENCES gtd_action_journal(sequence)
    ) STRICT;
  `)).immediate();

  const readOwner = db.prepare<[string, string], { action_order: string }>(
    'SELECT action_order FROM gtd_action_owners WHERE kind = ? AND id = ?');
  type SqlAction = Omit<Action, 'contexts' | 'present'> & { contexts: string; present: number };
  const readRows = db.prepare<[string, string], SqlAction>(`
    SELECT id, title, status, contexts, version, present FROM gtd_action_rows WHERE owner_kind = ? AND owner_id = ? ORDER BY rowid`);
  const upsertOwner = db.prepare(`
    INSERT INTO gtd_action_owners VALUES (?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET action_order = excluded.action_order`);
  const hideRow = db.prepare('UPDATE gtd_action_rows SET present = 0 WHERE id = ?');
  const insertRow = db.prepare('INSERT INTO gtd_action_rows VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING');
  const updateRow = db.prepare('UPDATE gtd_action_rows SET title = ?, status = ?, contexts = ?, version = ?, present = ? WHERE id = ?');
  const readReceipt = db.prepare<[string], { sequence: number; owner_kind: ActionOwner['kind']; owner_id: string; decision: string; input_digest: string }>(
    'SELECT sequence, owner_kind, owner_id, decision, input_digest FROM gtd_action_requests WHERE request_id = ?');
  const insertReceipt = db.prepare(`
    INSERT INTO gtd_action_requests(request_id, input_digest, owner_kind, owner_id, command, source, decision) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const insertJournal = db.prepare('INSERT INTO gtd_action_journal VALUES (?, ?)');
  const insertPublication = db.prepare('INSERT INTO gtd_action_publications VALUES (?)');

  function read({ kind, id }: ActionOwner): ActionState | null {
    const owner = readOwner.get(kind, id);
    if (!owner) return null;
    return {
      order: JSON.parse(owner.action_order),
      rows: readRows.all(kind, id).map(row => ({ ...row, present: row.present === 1, contexts: JSON.parse(row.contexts) })),
    };
  }

  const submit = db.transaction<ActionStore['submit']>((request, decide) => {
    const digest = createHash('sha256').update(request.input).digest('hex');
    const receipt = readReceipt.get(request.id);
    if (receipt) return replayActionReceipt(digest, receipt.input_digest, () => ({
      ...JSON.parse(receipt.decision) as ActionDecision, sequence: receipt.sequence,
      owner: { kind: receipt.owner_kind, id: receipt.owner_id },
    }));
    const { owner: { kind, id } } = request;
    const commit = decide(read(request.owner));
    if (commit.initializeOwner || commit.journal?.order) {
      upsertOwner.run(kind, id, JSON.stringify(commit.journal?.order?.after ?? []));
    }
    if (commit.journal) {
      // Free old titles before assigning any new ones inside the transaction.
      for (const { before, after } of commit.journal.changes) {
        if (before?.present && (!after.present || before.title !== after.title)) hideRow.run(before.id);
      }
      for (const { before, after } of commit.journal.changes) {
        const fields = [after.title, after.status, JSON.stringify(after.contexts), after.version, Number(after.present)];
        if (before) updateRow.run(...fields, after.id);
        else if (insertRow.run(after.id, kind, id, ...fields).changes === 0) {
          throw new Error('action_id_allocation_failed');
        }
      }
    }
    const sequence = Number(insertReceipt.run(request.id, digest, kind, id, request.kind, request.source,
      JSON.stringify(commit.decision)).lastInsertRowid);
    if (commit.journal) insertJournal.run(sequence, JSON.stringify(commit.journal));
    if (commit.publish) insertPublication.run(sequence);
    return { ...commit.decision, sequence, owner: { kind, id } };
  });

  return { read: db.transaction(read), submit: submit.immediate };
}

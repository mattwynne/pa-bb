import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import type { DeckState } from './deck.ts';
import { correspondenceDiagnostic, type CorrespondenceDiagnostic } from './review-diagnostics.ts';
import type { PreparedItem } from './review-execution.ts';

export const historyInput = z.strictObject({
  sessionId: z.uuid().optional(),
  after: z.number().int().nonnegative().optional(),
  before: z.number().int().positive().optional(),
  limit: z.number().int().min(1).max(100).default(50),
}).refine(input => input.sessionId ? input.before === undefined : input.after === undefined,
  'Use before to page sessions and after to page events for a session.');

export const historyMigration = `CREATE TABLE IF NOT EXISTS iz_review_history (
  seq INTEGER PRIMARY KEY, session TEXT NOT NULL, body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS iz_review_history_session ON iz_review_history (session, seq);
CREATE TABLE IF NOT EXISTS iz_review_sessions (
  seq INTEGER PRIMARY KEY, session TEXT UNIQUE NOT NULL, started INTEGER NOT NULL, parent TEXT
);
CREATE TABLE IF NOT EXISTS iz_review_archive_holds (
  message TEXT NOT NULL, session TEXT NOT NULL, conversation TEXT NOT NULL, PRIMARY KEY (message, session)
);
CREATE TABLE IF NOT EXISTS iz_review_follow_ups (
  session TEXT NOT NULL, conversation TEXT NOT NULL, revision TEXT NOT NULL, row_id TEXT NOT NULL,
  thread TEXT NOT NULL, blocks INTEGER NOT NULL, state TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (session, conversation, revision, row_id)
);`;

type ReviewEvent = {
  event: 'opened' | 'phase' | 'closed' | 'proposed' | 'revised' | 'removed' | 'validated' |
    'approval' | 'outcome' | 'manual_follow_up' | 'marked_done' | 'result_archived';
  state?: string;
  conversationId?: string;
  threadId?: string;
  messageIds?: string[];
  evidenceIds?: string[];
  proposalId?: string;
  revision?: string;
  previousRevision?: string;
  requestId?: string;
  intent?: string;
  operation?: string;
  blocksArchive?: boolean;
  diagnostic?: CorrespondenceDiagnostic;
  archiveState?: 'confirmed' | 'unconfirmed' | 'partial' | 'not_run';
};

function rowKey(row: PreparedItem) {
  return row.item.type === 'custom' ? row.item.id : row.type;
}

function grouping(row: PreparedItem): Pick<ReviewEvent, 'intent' | 'operation' | 'blocksArchive' | 'evidenceIds'> {
  const { item } = row;
  if (item.type === 'custom') {
    const op = item.operation;
    const reference = { evidenceIds: item.evidenceIds };
    if (op.kind === 'follow_up') return { ...reference, intent: op.intent, operation: op.kind, blocksArchive: op.blocksArchive };
    return { ...reference, intent: op.kind === 'link_conversation' ? 'file_conversation' : 'capture_action', operation: op.kind };
  }
  if (item.type === 'action') return { intent: 'capture_action', operation: 'add_action' };
  if (item.type === 'correspondence') return { intent: 'file_conversation', operation: 'link_conversation' };
  if (item.type === 'event') return { intent: 'schedule', operation: item.eventId ? 'move_event' : 'create_event' };
  return { intent: item.type, operation: item.type };
}

/** Compare deck transitions in the same transaction as the deck save. Only explicitly selected fields enter history. */
export function reviewHistory(db: ReturnType<BbPluginApi['storage']['database']>) {
  const insert = db.prepare('INSERT INTO iz_review_history (session, body) VALUES (?, ?)');
  const register = db.prepare('INSERT OR IGNORE INTO iz_review_sessions (session, started, parent) VALUES (?, ?, ?)');
  const updateParent = db.prepare('UPDATE iz_review_sessions SET parent=? WHERE session=?');
  const sessions = db.prepare('SELECT seq, session AS sessionId, started, parent AS parentThreadId FROM iz_review_sessions WHERE seq < ? ORDER BY seq DESC LIMIT ?');
  const events = db.prepare('SELECT seq, body FROM iz_review_history WHERE session=? AND seq > ? ORDER BY seq LIMIT ?');
  const sessionExists = db.prepare('SELECT 1 FROM iz_review_sessions WHERE session=?');

  const addHold = db.prepare('INSERT OR IGNORE INTO iz_review_archive_holds VALUES (?, ?, ?)');
  const removeHold = db.prepare('DELETE FROM iz_review_archive_holds WHERE message=? AND session=?');
  const clearConversationHold = db.prepare('DELETE FROM iz_review_archive_holds WHERE session=? AND conversation=?');
  const saveFollowUp = db.prepare(`INSERT INTO iz_review_follow_ups VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session,conversation,revision,row_id) DO UPDATE SET state=excluded.state, body=excluded.body`);
  const getFollowUp = db.prepare(`SELECT body, blocks FROM iz_review_follow_ups
    WHERE session=? AND conversation=? AND revision=? AND row_id=? AND thread=? AND state='pending'`);
  const finishFollowUp = db.prepare(`UPDATE iz_review_follow_ups SET state='done'
    WHERE session=? AND conversation=? AND revision=? AND row_id=? AND thread=?`);
  const blocker = db.prepare(`SELECT 1 FROM iz_review_follow_ups
    WHERE session=? AND conversation=? AND revision=? AND blocks=1 AND state!='done' LIMIT 1`);
  const getHold = db.prepare('SELECT 1 FROM iz_review_archive_holds WHERE message=? AND session!=?');
  const holdKey = (accountId: string, emailId: string) => createHash('sha256').update(JSON.stringify([accountId, emailId])).digest('hex');
  const held = (accountId: string, emailId: string, exceptSession = '') => Boolean(getHold.get(holdKey(accountId, emailId), exceptSession));

  function record(before: DeckState['session'], session: DeckState['session']) {
    const at = Date.now();
    const emit = (sessionId: string, event: ReviewEvent) => insert.run(sessionId, JSON.stringify({ at, ...event }));
    if (before && before.id !== session?.id && sessionExists.get(before.id)) emit(before.id, { event: 'closed' });
    if (!session) return;
    const previous = before?.id === session.id ? before : null;
    if (register.run(session.id, at, session.parentThreadId ?? null).changes)
      emit(session.id, { event: 'opened', state: previous ? 'observed_existing_session' : 'started' });
    if (session.parentThreadId && session.parentThreadId !== previous?.parentThreadId)
      updateParent.run(session.parentThreadId, session.id);
    if (session.phase !== previous?.phase || session.round !== previous?.round)
      emit(session.id, { event: 'phase', state: session.phase });
    const archivedCleanup = new Set(previous?.cleanup.archives.filter(row => row.resultArchived).map(row => row.emailId));
    for (const row of session.cleanup.archives) {
      if (row.resultArchived && !archivedCleanup.has(row.emailId))
        emit(session.id, { event: 'result_archived', messageIds: [row.emailId], state: 'done', archiveState: 'confirmed' });
    }
    const prior = new Map(previous?.conversations.map(item => [item.conversationId, item]));
    for (const item of session.conversations) {
      const old = prior.get(item.conversationId);
      if (item.resultArchived && !old?.resultArchived)
        emit(session.id, { event: 'result_archived', conversationId: item.conversationId, threadId: item.threadId,
          messageIds: (item.startingIds ?? item.emailIds).slice(-1), revision: item.revision,
          state: item.status, archiveState: item.result?.archiveState });
      if (item.revision === old?.revision && item.status === old?.status && item.apply?.requestId === old?.apply?.requestId &&
          isDeepStrictEqual(item.result, old?.result)) continue;
      const reference = {
        conversationId: item.conversationId, threadId: item.threadId, messageIds: item.emailIds.slice(-1),
        revision: item.revision ?? old?.revision,
      };
      const add = (event: ReviewEvent) => emit(session.id, { ...reference, ...event,
        ...(event.evidenceIds ? { evidenceIds: event.evidenceIds.filter(id => item.emailIds.includes(id)) } : {}) });
      if (item.revision !== old?.revision) {
        const current = new Map(item.items?.map(row => [rowKey(row), row]));
        const priorRows = new Map(old?.items?.map(row => [rowKey(row), row]));
        for (const [proposalId, row] of current) {
          const former = priorRows.get(proposalId);
          add({ event: former ? 'revised' : 'proposed', proposalId, ...grouping(row),
            previousRevision: old?.revision, state: former ? isDeepStrictEqual(former.item, row.item) &&
              former.label === row.label && former.detail === row.detail ? 'carried_forward' : 'corrected' : undefined });
          add({ event: 'validated', proposalId, ...grouping(row),
            state: !row.available && row.validation === 'verified' ? 'target_unverified'
              : row.validation ?? (row.available ? 'verified' : 'unavailable') });
        }
        for (const [proposalId, row] of priorRows)
          if (!current.has(proposalId)) add({ event: 'removed', proposalId, previousRevision: old?.revision, ...grouping(row) });
      }
      if (item.apply && !item.apply.resumeArchive && item.apply.requestId !== old?.apply?.requestId) {
        add({ event: 'approval', requestId: item.apply.requestId, operation: 'archive', state: 'approved' });
        for (const row of item.items ?? [])
          add({ event: 'approval', proposalId: rowKey(row), requestId: item.apply.requestId, ...grouping(row),
            state: item.apply.selected.includes(row.id) ? 'approved' : 'unselected' });
      }
      if (old?.apply && !item.apply && isDeepStrictEqual(item.result, old.result)) {
        for (const row of old.items ?? [])
          if (old.apply.selected.includes(row.id)) add({ event: 'outcome', proposalId: rowKey(row),
            requestId: old.apply.requestId, ...grouping(row), state: 'invalidated' });
      }
      if (item.result && !isDeepStrictEqual(item.result, old?.result)) {
        if (item.result.markedDoneAt && !old?.result?.markedDoneAt) {
          add({ event: 'marked_done', state: 'done', archiveState: item.result.archiveState });
          continue;
        }
        if (item.result.archiveHeld !== old?.result?.archiveHeld) {
          const changeHold = item.result.archiveHeld ? addHold : removeHold;
          for (const emailId of item.emailIds) {
            const key = holdKey(session.mailbox.accountId, emailId);
            if (changeHold === addHold) changeHold.run(key, session.id, item.conversationId);
            else changeHold.run(key, session.id);
          }
        }
        for (const result of item.result.items) {
          if (item.approvedRequestId === old?.approvedRequestId && old?.result?.items.some(row => isDeepStrictEqual(row, result))) continue;
          const row = item.items?.find(candidate => candidate.id === result.id);
          if (!row) continue;
          const details = { proposalId: rowKey(row), requestId: item.approvedRequestId ?? old?.apply?.requestId, ...grouping(row), state: result.status };
          const diagnostic = correspondenceDiagnostic.safeParse(result.diagnostic);
          add({ event: 'outcome', ...details, ...(diagnostic.success ? { diagnostic: diagnostic.data } : {}) });
          const manual = row.item.type === 'custom' && row.item.operation.kind === 'follow_up' ? row.item.operation : null;
          const event = { event: 'manual_follow_up' as const, ...details };
          if (result.status === 'pending' || result.status === 'needs_you' || manual && result.status === 'done') add(event);
          if (manual && item.revision && item.threadId)
            saveFollowUp.run(session.id, item.conversationId, item.revision, row.id, item.threadId, +manual.blocksArchive,
              result.status, JSON.stringify({ ...reference, ...event, archiveState: item.result.archiveState, evidenceIds: event.evidenceIds?.filter(id => item.emailIds.includes(id)) }));
        }
        if (!item.result.items.length && old?.apply) {
          for (const row of old.items ?? [])
            if (old.apply.selected.includes(row.id)) add({ event: 'outcome', proposalId: rowKey(row),
              requestId: old.apply.requestId, ...grouping(row), state: 'unconfirmed' });
        }
        if (!item.result.automatic && (item.result.archiveState !== old?.result?.archiveState ||
            item.result.archiveHeld !== old?.result?.archiveHeld || !old?.result)) add({ event: 'outcome', requestId: old?.apply?.requestId,
          operation: 'archive', archiveState: item.result.archiveState, state: item.result.archiveHeld ? 'held' : item.result.archiveState ?? 'unconfirmed' });
      }
    }
  }

  function read({ sessionId, after, before, limit }: z.output<typeof historyInput>) {
    if (sessionId) {
      const rows = events.all(sessionId, after ?? 0, limit + 1) as { seq: number; body: string }[];
      return { sessionId, recorded: Boolean(sessionExists.get(sessionId)), events: rows.slice(0, limit)
        .map(({ seq, body }) => ({ seq, ...JSON.parse(body) })), nextAfter: rows.length > limit ? rows[limit - 1].seq : null };
    }
    const rows = sessions.all(before ?? Number.MAX_SAFE_INTEGER, limit + 1) as
      { seq: number; sessionId: string; started: number; parentThreadId: string | null }[];
    return { sessions: rows.slice(0, limit), nextBefore: rows.length > limit ? rows[limit - 1].seq : null };
  }

  function completeDetached(threadId: string, sessionId: string, conversationId: string, revision: string, rowId: string) {
    const binding = [sessionId, conversationId, revision, rowId, threadId];
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = getFollowUp.get(...binding) as { body: string; blocks: number } | undefined;
      if (row) {
        finishFollowUp.run(...binding);
        const previous = JSON.parse(row.body) as ReviewEvent;
        for (const event of ['manual_follow_up', 'outcome'])
          insert.run(sessionId, JSON.stringify({ ...previous, event, state: 'done', at: Date.now() }));
        if (row.blocks && previous.archiveState !== 'not_run' && !blocker.get(sessionId, conversationId, revision)) {
          clearConversationHold.run(sessionId, conversationId);
          insert.run(sessionId, JSON.stringify({ event: 'outcome', state: 'manual_review_needed', operation: 'archive',
            conversationId, revision, threadId, at: Date.now() }));
        }
      }
      db.exec('COMMIT');
      return Boolean(row);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return { record, read, held, completeDetached };
}

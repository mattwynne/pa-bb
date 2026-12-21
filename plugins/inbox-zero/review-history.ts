import { isDeepStrictEqual } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { cleanupResults, coverageOf, deckVersion, planSteps, type DeckState } from './deck.ts';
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

/** Compare deck transitions in the same transaction as the deck save. Only explicitly selected fields enter history. */
export function reviewHistory(db: ReturnType<BbPluginApi['storage']['database']>) {
  const insert = db.prepare('INSERT INTO iz_review_history (session, body) VALUES (?, ?)');
  const register = db.prepare('INSERT OR IGNORE INTO iz_review_sessions (session, started, parent) VALUES (?, ?, ?)');
  const updateParent = db.prepare('UPDATE iz_review_sessions SET parent=? WHERE session=?');
  const sessions = db.prepare('SELECT seq, session AS sessionId, started, parent AS parentThreadId FROM iz_review_sessions WHERE seq < ? ORDER BY seq DESC LIMIT ?');
  const events = db.prepare('SELECT seq, body FROM iz_review_history WHERE session=? AND seq > ? ORDER BY seq LIMIT ?');
  const sessionExists = db.prepare('SELECT 1 FROM iz_review_sessions WHERE session=?');
  const finish = db.prepare(`SELECT MAX(json_extract(body, '$.at')) AS at FROM iz_review_history WHERE session=?
    AND json_extract(body, '$.conversationId')=? AND json_extract(body, '$.event') IN ('archive_outcome', 'marked_done')`);

  // The existing tables and legacy JSON events retain their original migration and layout.
  function lessonDiscussion(sessionId: string, threadId: string, turn: number) {
    insert.run(sessionId, JSON.stringify({ at: Date.now(), event: 'lesson_discussion', threadId, turn }));
  }
  function observeLegacy(session: NonNullable<DeckState['session']>) {
    if (register.run(session.id, Date.now(), session.parentThreadId ?? null).changes)
      insert.run(session.id, JSON.stringify({ at: Date.now(), event: 'opened', state: 'observed_existing_session' }));
  }

  function record(before: DeckState['session'], session: DeckState['session']) {
    const at = Date.now();
    const emit = (sessionId: string, event: string, details: object = {}) =>
      insert.run(sessionId, JSON.stringify({ at, event, ...details }));
    if (before && before.id !== session?.id && sessionExists.get(before.id))
      emit(before.id, 'closed', before.version !== deckVersion ? { state: 'cutover' } : {});
    if (!session) return;
    const previous = before?.id === session.id ? before : null;
    if (register.run(session.id, at, session.parentThreadId ?? null).changes) emit(session.id, 'opened', { state: 'started' });
    if (session.parentThreadId && session.parentThreadId !== previous?.parentThreadId)
      updateParent.run(session.parentThreadId, session.id);
    const archivedCleanup = new Set(previous && cleanupResults(previous.cleanup).filter(row => row.resultArchived).map(row => row.emailId));
    for (const row of cleanupResults(session.cleanup)) {
      if (row.resultArchived && !archivedCleanup.has(row.emailId))
        emit(session.id, 'result_archived', { messageIds: [row.emailId], state: 'done',
          ...(row.action === 'trash' ? { operation: 'trash' } : { archiveState: 'confirmed' }) });
    }
    const priorDone = new Map(previous?.done?.map(entry => [entry.id, entry]));
    for (const entry of session.done ?? []) {
      const old = priorDone.get(entry.id);
      if (!old) emit(session.id, 'done', { doneId: entry.id, kind: entry.kind, conversationId: entry.conversationId,
        threadId: entry.threadId, planId: entry.planId, messageIds: entry.emails.map(email => email.id), state: entry.thread,
        ...(entry.upgraded && { upgraded: true }) });
      else if (old.thread !== entry.thread) emit(session.id, 'done_thread', { doneId: entry.id, threadId: entry.threadId, state: entry.thread });
    }
    const prior = new Map(previous?.conversations.map(item => [item.conversationId, item]));
    for (const item of session.conversations) {
      const old = prior.get(item.conversationId);
      if (item.coveredBy) continue;
      const ref = { conversationId: item.conversationId, threadId: item.threadId, planId: item.planId,
        topicId: item.topicId, providerConversations: coverageOf(item).map(member => member.conversationId),
        messageIds: (item.startingIds ?? item.emailIds).slice(-1), covered: coverageOf(item), revision: item.revision,
        requestId: item.approved?.requestId };
      const add = (event: string, details: object = {}) => emit(session.id, event, { ...ref, ...details });
      if (old && (old.coveredBy || !isDeepStrictEqual(old.related?.map(member => member.conversationId) ?? [],
        item.related?.map(member => member.conversationId) ?? [])))
        add('review_regrouped', { previousCoverage: old.coveredBy ? [] : coverageOf(old), previousOwner: old.coveredBy });
      const todos = item.ownerPlan?.todos ?? item.todos;
      const priorTodos = old?.ownerPlan?.todos ?? old?.todos;
      const steps = todos && planSteps(todos);
      const previousSteps = priorTodos && planSteps(priorTodos);
      const ownerEdit = Boolean(old?.brief && old.status === 'ready' && item.status === 'ready' &&
        item.revision === old.revision && item.ownerPlan && item.ownerPlan.revision !== old.ownerPlan?.revision &&
        !item.archiveOnly && !isDeepStrictEqual(steps, previousSteps));
      const issue = item.ownerPlan ? undefined : item.checklistIssue;
      const previousIssue = old?.ownerPlan ? undefined : old?.checklistIssue;
      if (item.brief && !item.approved &&
          (item.revision !== old?.revision || !isDeepStrictEqual(steps, previousSteps) || issue !== previousIssue))
        add(old?.brief ? 'plan_revised' : 'plan_ready', {
          state: issue ?? 'available', steps,
          ...(ownerEdit && { ownerEdit, previousSteps }),
          revision: item.ownerPlan?.revision ?? item.revision, previousRevision: old?.ownerPlan?.revision ?? old?.revision,
        });
      for (const { conversationId } of coverageOf(item)) {
        const corrected = session.topics?.memberships[conversationId];
        const priorMembership = previous?.topics?.memberships[conversationId];
        if (corrected?.corrected && corrected.revision !== priorMembership?.revision &&
            !isDeepStrictEqual(corrected.topicIds, priorMembership?.topicIds))
          add('topics_corrected', { ownerEdit: true, providerConversationId: conversationId, topicIds: corrected.topicIds });
      }
      if (item.approved && item.approved.requestId !== old?.approved?.requestId)
        add('plan_approved', { fingerprint: item.approved.fingerprint, steps: item.approved.steps, archive: item.approved.archive, archiveIds: item.approved.archiveIds });
      if (item.approved && steps && old?.approved && !isDeepStrictEqual(steps, previousSteps) &&
          (!isDeepStrictEqual(steps, item.approved.steps) || previousSteps && !isDeepStrictEqual(previousSteps, item.approved.steps)))
        add('plan_changed', { approved: item.approved.steps, current: steps });
      if (item.approved && !isDeepStrictEqual(item.progress, old?.progress))
        add('plan_progress', { done: item.progress?.done, total: item.progress?.total, state: item.checklistIssue ?? 'available' });
      if ((item.requeues ?? 0) > (old?.requeues ?? 0))
        add('plan_requeued', { reason: (item.changes ?? 0) > (old?.changes ?? 0) ? 'changed' : 'new_mail' });
      if (item.attention && !isDeepStrictEqual(item.attention, old?.attention)) add('plan_needs_you');
      if (item.status === 'blocked' && old?.status !== 'blocked') add('preparation_needs_you');
      if (item.result?.archiveState && item.result.archiveState !== old?.result?.archiveState)
        add('archive_outcome', { archiveState: item.result.archiveState, archived: item.archivedCount ?? 0 });
      if (item.result?.markedDoneAt && !old?.result?.markedDoneAt)
        add('marked_done', { state: 'done', archiveState: item.result.archiveState });
      if (item.resultArchived && !old?.resultArchived)
        add('result_archived', { state: item.status, archiveState: item.result?.archiveState });
      if (item.chatArchive && item.chatArchive !== old?.chatArchive) add('chat_archive', { state: item.chatArchive });
      if (item.status === 'moved' && old?.status !== 'moved') add('outcome', { operation: 'mailbox_membership', state: 'moved' });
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

  function preserve(sessionId: string, details: object) {
    register.run(sessionId, Date.now(), null);
    insert.run(sessionId, JSON.stringify({ at: Date.now(), event: 'retired_review_evidence', ...details }));
  }

  /** When history last recorded a Plan finishing, for Outcomes saved before Done existed. */
  function finishedAt(sessionId: string, conversationId: string) {
    const at = (finish.get(sessionId, conversationId) as { at: number | null } | undefined)?.at;
    return typeof at === 'number' && Number.isSafeInteger(at) && at > 0 ? at : undefined;
  }

  return { record, read, observeLegacy, preserve, finishedAt, lessonDiscussion };
}

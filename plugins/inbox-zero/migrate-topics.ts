import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { archiveReviews } from './archive-review.ts';
import { coverageOf, deckVersion, type DeckState } from './deck.ts';
import { importStandingReceipts } from './standing-archive.ts';
import { triageTransaction } from './triage-decisions.ts';

type Db = ReturnType<BbPluginApi['storage']['database']>;
type Session = NonNullable<DeckState['session']>;
type Row = Session['conversations'][number];
type FormerRow = Row & {
  topicStatus?: Row['status']; round?: number; archiveExpected?: number;
  brief?: Row['brief'] & { project?: unknown; area?: unknown };
};
type FormerSession = Omit<Session, 'version' | 'conversations' | 'topics'> & {
  version: number; permanent?: true; topicPipeline?: true; phase?: string; round?: number; next?: unknown;
  conversations: FormerRow[]; topics?: Session['topics'];
};

export const topicsMigration = `
CREATE TABLE IF NOT EXISTS iz_topics_cutover (id INTEGER PRIMARY KEY CHECK(id=1));
`;

type Refusal = 'active_approval' | 'unresolved_effect' | 'unknown_state';
export class CutoverRefused extends Error {
  readonly reason: Refusal;
  constructor(reason: Refusal) {
    super(reason === 'active_approval' ?
      'Inbox Zero migration paused because an earlier Plan has an active Approval to settle.' :
      reason === 'unresolved_effect' ? 'Inbox Zero migration paused because an earlier effect needs reconciliation.' :
      'Inbox Zero could not verify the saved Mailbox format for migration.');
    this.reason = reason;
  }
}

function exactApproval(approval: Row['approved']) {
  return Boolean(approval?.planId && approval.fingerprint && approval.fingerprint === approval.version &&
    Array.isArray(approval.archiveIds) && approval.archive === (approval.archiveIds.length > 0));
}

export function migrateTopics(db: Db, history: {
  observeLegacy(session: Session): void; retireLegacy(session: Session): void; recordApprovals(session: Session): void;
  preserve(sessionId: string, evidence: object): void;
}) {
  triageTransaction(db, () => {
    if (db.prepare('SELECT 1 FROM iz_topics_cutover WHERE id=1').get()) return restoreArchiveReviews(db);
    const pipelines = db.prepare('SELECT id, body FROM iz_pipelines ORDER BY rowid').all() as { id: string; body: string }[];
    const singleton = db.prepare('SELECT body FROM decision_deck_v1 WHERE id=1').get() as { body: string } | undefined;
    const original = db.prepare('SELECT body FROM decision_review_v1 WHERE id=1').get() as { body: string } | undefined;
    const save = db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?');
    const remove = db.prepare('DELETE FROM iz_pipelines WHERE id=?');
    const active: string[] = [];

    function migrate(body: string, pipelineId?: string) {
      const state = JSON.parse(body) as { revision: number; session: FormerSession | null };
      const session = state.session;
      if (!session) { if (pipelineId) remove.run(pipelineId); return; }
      if (!Array.isArray(session.conversations) || !session.id || pipelineId && pipelineId !== session.id)
        throw new CutoverRefused('unknown_state');
      const enabled = Boolean(pipelineId && (session.permanent || session.topicPipeline));
      if (enabled && (session.version !== 7 || !session.mailbox || !session.cleanup)) throw new CutoverRefused('unknown_state');
      const validPlan = (row: FormerRow) => Boolean(row.planId && row.claim && (!row.topicId ||
        session.topics?.topics.some(topic => topic.id === row.topicId)));
      const exact = (row: FormerRow) => validPlan(row) && row.planId === row.approved?.planId && exactApproval(row.approved);
      for (const row of session.conversations) {
        if (row.topicStatus && row.status === 'blocked') row.status = row.topicStatus;
        delete row.topicStatus;
        delete row.round;
        if (row.status === 'applying' && (!enabled || !exact(row))) throw new CutoverRefused('active_approval');
        if ((!enabled || !exact(row)) && (row.archivePending || !['done', 'moved'].includes(row.status) &&
            (row.approved || row.archiveStarted || row.status === 'needs_you')))
          throw new CutoverRefused('unresolved_effect');
      }
      const observed = session as unknown as Session;
      history.observeLegacy(observed);
      if (session.mailbox && session.cleanup) history.recordApprovals(observed);
      const kept = new Set(enabled ? session.conversations.filter(row => !row.coveredBy &&
        (validPlan(row) && (!row.approved || exact(row)) || row.result?.automatic)).map(row => row.conversationId) : []);
      const retiredIds = new Set(session.retired);
      const screened = new Set(session.screenedEmailIds);
      const separate = new Set(session.separateConversations);
      const blocked: Row[] = [];
      let rediscover = false;
      for (const row of session.conversations) {
        if (row.separate) separate.add(row.providerConversationId ?? row.conversationId);
        if (kept.has(row.conversationId) || row.coveredBy && kept.has(row.coveredBy)) {
          if (row.brief) {
            delete row.brief.project;
            delete row.brief.area;
          }
          delete row.archiveExpected;
          continue;
        }
        const finished = row.status === 'done' || row.status === 'moved';
        const ids = row.startingIds ?? row.emailIds ?? [];
        if (finished && row.emailIds) for (const member of coverageOf(row)) for (const id of member.emailIds) retiredIds.add(id);
        const screenedCount = row.screened ?? (['found', 'screening'].includes(row.status) ? 0 : ids.length);
        for (const emailId of ids.slice(0, screenedCount)) screened.add(emailId);
        if (row.status === 'blocked' || row.threadId || row.ownerPlan || row.approved || row.result || row.attention || row.planId)
          history.preserve(session.id, { folder: session.folder, conversationId: row.conversationId, threadId: row.threadId, evidence: row });
        if (enabled && !row.coveredBy && row.status === 'blocked' && !row.approved && !row.archivePending && !row.archiveStarted) {
          blocked.push({ conversationId: row.conversationId, providerConversationId: row.providerConversationId,
            subject: row.subject, emailIds: [...row.emailIds], status: 'blocked', startingIds: row.startingIds,
            separate: row.separate, originalLink: row.originalLink, skim: row.skim, detail: row.detail ?? 'Preparation stopped before the update.',
            preparationNextStep: 'Recheck preparation to read the current email and prepare a new Plan.' });
        } else if (!finished) rediscover = true;
      }
      const receipts = Object.fromEntries(Object.entries(session.receipts ?? {}).filter(([, receipt]) =>
        enabled && exactApproval(receipt.approval)));
      for (const [requestId, receipt] of Object.entries(session.receipts ?? {}))
        if (!receipts[requestId]) history.preserve(session.id, { receipt });
      if (!enabled) {
        history.retireLegacy(observed);
        if (pipelineId) remove.run(pipelineId);
        return;
      }
      active.push(session.id);
      const { permanent, topicPipeline, phase, round, next, ...current } = session;
      const migrated: Session = { ...current, version: deckVersion, retired: [...retiredIds], receipts,
        screenedEmailIds: [...screened], separateConversations: [...separate],
        topics: session.topics ?? { topics: [], memberships: {}, related: [] },
        conversations: [...session.conversations.filter(row => kept.has(row.conversationId) || row.coveredBy && kept.has(row.coveredBy)), ...blocked],
      };
      if (rediscover) {
        migrated.discovery = { before: new Date().toISOString(), total: null, slots: [] };
        delete migrated.nextDiscoveryAt;
      }
      if (!kept.has(migrated.current ?? '')) delete migrated.current;
      if (migrated.reviewBatch) migrated.reviewBatch = migrated.reviewBatch.filter(id =>
        migrated.conversations.some(row => row.planId === id) || Object.values(receipts).some(receipt => receipt.approval.planId === id));
      save.run(JSON.stringify({ revision: state.revision + 1, session: migrated }), pipelineId);
    }
    for (const row of pipelines) migrate(row.body, row.id);
    if (singleton) {
      const earlier = JSON.parse(singleton.body).session as FormerSession | undefined;
      // The pipeline is authoritative after singleton import. This snapshot can contain
      // earlier edits and checklist references, so retain it without interpreting it again.
      if (earlier && pipelines.some(row => row.id === earlier.id))
        history.preserve(earlier.id, { earlierSingleton: earlier });
      else migrate(singleton.body);
    }
    if (original) {
      const evidence = JSON.parse(original.body);
      importStandingReceipts(db, evidence);
      const versionOneSession = '3bf382d7-33e1-45e7-b6d7-6b1a1c5a368d';
      history.preserve(versionOneSession, { earlierReview: evidence });
    }
    const selection = db.prepare('SELECT id FROM iz_pipeline_selection WHERE key=1').get() as { id: string | null } | undefined;
    if (!selection?.id || !active.includes(selection.id))
      db.prepare('INSERT INTO iz_pipeline_selection VALUES (1, ?) ON CONFLICT(key) DO UPDATE SET id=excluded.id').run(active[0] ?? null);
    db.exec('DROP TABLE decision_deck_v1; DROP TABLE decision_review_v1; INSERT INTO iz_topics_cutover VALUES (1);');
    restoreArchiveReviews(db);
  });
}

// Run after either a prior or a new cutover. Only the preserved row is evidence
// of archive intent. A retired ID, historical singleton or receipt alone isn't.
function restoreArchiveReviews(db: Db) {
  const missing = db.prepare(`SELECT id, body FROM iz_pipelines
    WHERE json_type(body, '$.session.archiveReviews') IS NULL`).all() as { id: string; body: string }[];
  const evidence = db.prepare(`SELECT json_extract(body, '$.evidence') AS row FROM iz_review_history
    WHERE session=? AND json_extract(body, '$.event')='retired_review_evidence'
    AND json_type(body, '$.evidence')='object' ORDER BY seq`);
  const save = db.prepare('UPDATE iz_pipelines SET body=? WHERE id=?');
  const states = missing.map(({ body }) => JSON.parse(body) as DeckState);
  for (const state of states) {
    const session = state.session!;
    const { id } = session;
    const retired = new Set(session.retired);
    const legacy = retired.size ? (evidence.all(id) as { row: string }[]).map(entry => JSON.parse(entry.row) as Row) : [];
    // A later disposition or live claim supersedes any earlier check for the same email.
    const seen = new Set<string>();
    session.archiveReviews = [];
    for (const rows of [session.conversations, legacy]) for (const row of rows.slice().reverse()) {
      if (row.coveredBy || !row.emailIds) continue;
      for (const review of archiveReviews(session, row)) {
        review.emailIds = review.emailIds.filter(emailId => !seen.has(emailId) && (rows !== legacy || retired.has(emailId)));
        if (review.emailIds.length) session.archiveReviews.push(review);
      }
      for (const member of coverageOf(row)) for (const emailId of member.emailIds) seen.add(emailId);
    }
    // Cross-Mailbox ownership arrived after legacy cutover. The owner
    // holds the only approval for its absorbed Conversations.
    for (const { session: peer } of states) {
      if (!peer || peer === session || peer.mailbox.accountId !== session.mailbox.accountId) continue;
      for (const row of peer.conversations.slice().reverse()) {
        if (row.coveredBy || !row.related?.length) continue;
        for (const review of archiveReviews(session, row, peer)) {
          review.emailIds = review.emailIds.filter(emailId => !seen.has(emailId));
          if (review.emailIds.length) session.archiveReviews.push(review);
        }
        for (const member of row.related) if (member.mailboxId === session.mailbox.mailboxId)
          for (const emailId of member.emailIds) seen.add(emailId);
      }
    }
    state.revision++;
    save.run(JSON.stringify(state), id);
  }
}

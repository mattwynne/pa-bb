import { isDeepStrictEqual } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { mailId } from './deck-contract.ts';
import type { DeckState } from './deck.ts';

const operationId = z.uuid().transform(value => value.toLowerCase());
const text = z.string().trim().min(1).max(4000);
const limit = z.number().int().min(1).max(20).default(10);
const cursor = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const ids = z.array(mailId).min(1).max(40).optional();
const manualDecision = z.strictObject({ operationId, emailId: mailId, conversationId: mailId.optional(),
  folder: z.string().trim().min(1).max(512), decision: text });

export const triageRead = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), emailIds: ids, conversationIds: ids, unresolved: z.boolean().optional(),
    accountId: mailId.optional(), before: cursor.optional(), limit }),
  z.strictObject({ action: z.literal('get'), operationId, afterRevision: z.number().int().nonnegative().default(0) }),
  z.strictObject({ action: z.literal('legacy'), offset: z.number().int().nonnegative().max(1024 * 1024).default(0) }),
]);

export const triageRecord = z.discriminatedUnion('action', [
  manualDecision.extend({ action: z.literal('begin'), basis: z.enum(['owner', 'standing_rule']), supersedes: operationId.optional() }),
  manualDecision.extend({ action: z.literal('recover_legacy') }),
  z.strictObject({ action: z.literal('outcome'), operationId, expectedRevision: z.number().int().nonnegative(),
    status: z.enum(['verified', 'blocked', 'partial', 'uncertain', 'unattempted']), evidence: text }),
]);

// Keep the recorded source offsets available when paging historical decisions.
const sourceSpan = z.strictObject({ path: z.string(), hash: z.hash('sha256'),
  start: z.number().int().nonnegative(), end: z.number().int().nonnegative(), bytes: z.number().int().nonnegative() });
const manifest = z.tuple([sourceSpan, sourceSpan, sourceSpan]);

export const triageMigration = `
CREATE TABLE IF NOT EXISTS iz_triage_decisions (
  seq INTEGER PRIMARY KEY, operation_key TEXT NOT NULL UNIQUE, source TEXT NOT NULL,
  created_at INTEGER NOT NULL, decision TEXT NOT NULL, status TEXT NOT NULL, execution TEXT, revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS iz_triage_targets (
  kind TEXT NOT NULL, target TEXT NOT NULL, decision_seq INTEGER NOT NULL,
  PRIMARY KEY (kind, target, decision_seq)
);
CREATE TABLE IF NOT EXISTS iz_triage_outcomes (
  decision_seq INTEGER NOT NULL, revision INTEGER NOT NULL, at INTEGER NOT NULL,
  outcome TEXT NOT NULL, PRIMARY KEY (decision_seq, revision)
);
CREATE TABLE IF NOT EXISTS iz_triage_legacy (
  id INTEGER PRIMARY KEY CHECK (id = 1), vault_id TEXT NOT NULL, path TEXT NOT NULL,
  hash TEXT NOT NULL, text TEXT NOT NULL, imported_at INTEGER NOT NULL
);`;

export const triageManifestMigration = `CREATE TABLE IF NOT EXISTS iz_triage_legacy_manifest (
  id INTEGER PRIMARY KEY CHECK (id = 1), sources TEXT NOT NULL
);`;

type Db = ReturnType<BbPluginApi['storage']['database']>;
type Session = DeckState['session'];
type DecisionRow = { seq: number; operation_key: string; source: 'manual' | 'review'; created_at: number;
  decision: string; status: string; execution: string | null; revision: number };
type LegacyRow = { vault_id: string; path: string; hash: string; text: string; imported_at: number };
const unresolved = ['pending', 'applying', 'needs_you', 'uncertain', 'partial'];
const reviewExecution = (item: NonNullable<Session>['conversations'][number]) => ({
  dispatch: item.approved?.dispatch, progress: item.progress, archiveStarted: item.archiveStarted,
  archivedCount: item.archivedCount, archivePending: item.archivePending?.source.emailId, archivedIds: item.archivedIds, archiveState: item.result?.archiveState, markedDoneAt: item.result?.markedDoneAt,
});
const decode = (row: DecisionRow) => ({ seq: row.seq, source: row.source, createdAt: row.created_at,
  ...JSON.parse(row.decision), status: row.status, revision: row.revision,
  execution: row.execution && JSON.parse(row.execution) });
const legacyRef = (row: LegacyRow) => ({ vaultId: row.vault_id, path: row.path, hash: row.hash, importedAt: row.imported_at });
const exactMention = (ids: string[], flags?: string) =>
  new RegExp('(?:^|[^A-Za-z0-9_-])(?:' + ids.join('|') + ')(?:$|[^A-Za-z0-9_-])', flags);

function legacyMatches(row: LegacyRow | undefined, ids: string[], flags?: string) {
  if (!row || !ids.length) return { excerpts: [], more: false };
  const mention = exactMention(ids, flags);
  const lines = row.text.split(/\r?\n/);
  const excerpts = [];
  let clipped = false;
  for (const [i, line] of lines.entries()) {
    if (!mention.test(line)) continue;
    if (excerpts.length === 5) return { excerpts, more: true };
    const excerpt = lines.slice(Math.max(0, i - 1), i + 4).join('\n');
    clipped ||= excerpt.length > 1200;
    excerpts.push({ line: i + 1, excerpt: excerpt.slice(0, 1200) });
  }
  return { excerpts, more: clipped };
}

export class TriageDecisionError extends Error {}

export function triageTransaction<T>(db: Db, work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function triageDecisions(db: Db) {
  const byKey = db.prepare('SELECT * FROM iz_triage_decisions WHERE operation_key = ?');
  const insert = db.prepare(`INSERT INTO iz_triage_decisions (operation_key, source, created_at, decision, status)
    VALUES (?, ?, ?, ?, 'pending')`);
  const target = db.prepare('INSERT OR IGNORE INTO iz_triage_targets VALUES (?, ?, ?)');
  const setExecution = db.prepare('UPDATE iz_triage_decisions SET status=?, execution=?, revision=? WHERE seq=?');
  const outcomes = db.prepare('SELECT revision, at, outcome FROM iz_triage_outcomes WHERE decision_seq=? AND revision>? ORDER BY revision LIMIT 21');
  const addOutcome = db.prepare('INSERT INTO iz_triage_outcomes VALUES (?, ?, ?, ?)');
  const getLegacy = db.prepare('SELECT * FROM iz_triage_legacy WHERE id=1');
  const getManifest = db.prepare('SELECT sources FROM iz_triage_legacy_manifest WHERE id=1');
  const list = db.prepare(`SELECT * FROM iz_triage_decisions
    WHERE seq < ? AND (? IS NULL OR status IN (SELECT value FROM json_each(?)))
    AND (? IS NULL OR source='manual' OR json_extract(decision, '$.accountId') = ?)
    AND (? = 0 OR seq IN (
      SELECT decision_seq FROM iz_triage_targets WHERE kind='email' AND target IN (SELECT value FROM json_each(?))
      UNION
      SELECT decision_seq FROM iz_triage_targets WHERE kind='conversation' AND target IN (SELECT value FROM json_each(?))
    )) ORDER BY seq DESC LIMIT ?`);
  const activeManual = db.prepare(`SELECT operation_key FROM iz_triage_targets t JOIN iz_triage_decisions d ON d.seq=t.decision_seq
    WHERE t.kind='email' AND t.target=? AND d.source='manual' AND d.status IN (SELECT value FROM json_each(?))`);
  const activeStates = JSON.stringify(unresolved);
  const manualKey = (id: string) => 'manual:' + id;
  const find = (key: string) => byKey.get(key) as DecisionRow | undefined;
  const legacy = () => getLegacy.get() as LegacyRow | undefined;
  function legacySources() {
    const row = getManifest.get() as { sources: string } | undefined;
    return row && manifest.parse(JSON.parse(row.sources));
  }

  function add(key: string, source: DecisionRow['source'], decision: object, emailIds: string[], conversationIds: string[]) {
    const rowId = insert.run(key, source, Date.now(), JSON.stringify(decision)).lastInsertRowid;
    for (const id of emailIds) target.run('email', id, rowId);
    for (const id of conversationIds) target.run('conversation', id, rowId);
    return find(key)!;
  }

  function record(input: z.output<typeof triageRecord>) {
    return triageTransaction(db, () => {
      const row = find(manualKey(input.operationId));
      if (input.action !== 'outcome') {
        const { action, ...fields } = input;
        const decision = action === 'recover_legacy' ? { ...fields, basis: 'legacy_recovery' } : fields;
        if (row) {
          if (!isDeepStrictEqual(JSON.parse(row.decision), decision))
            throw new TriageDecisionError('This operation ID already has a different decision. Read its saved entry.');
          return { receipt: 'existing', entry: decode(row) };
        }
        const active = activeManual.get(input.emailId, activeStates) as { operation_key: string } | undefined;
        if (active)
          return { receipt: 'unresolved', operationId: active.operation_key.slice('manual:'.length) };
        if (action === 'recover_legacy' && !legacyMatches(legacy(), [input.operationId], 'i').excerpts.length)
          throw new TriageDecisionError('This operation ID was not found in the imported snapshot.');
        if (action === 'begin' && input.supersedes) {
          const previous = find(manualKey(input.supersedes));
          if (!previous || JSON.parse(previous.decision).emailId !== input.emailId || unresolved.includes(previous.status))
            throw new TriageDecisionError('Reconcile the earlier decision for this exact email before replacing it.');
        }
        const saved = add(manualKey(input.operationId), 'manual', decision, [input.emailId],
          input.conversationId ? [input.conversationId] : []);
        return { receipt: action === 'begin' ? 'recorded' : 'recovery_recorded', entry: decode(saved) };
      }
      if (!row) throw new TriageDecisionError('Record a pending decision for this operation ID first.');
      const revision = input.expectedRevision + 1;
      const outcome = { status: input.status, evidence: input.evidence };
      if (row.revision >= revision) {
        const prior = (outcomes.all(row.seq, input.expectedRevision) as { revision: number; outcome: string }[])[0];
        if (prior?.revision === revision && isDeepStrictEqual(JSON.parse(prior.outcome), outcome))
          return { receipt: 'existing', entry: decode(row) };
        throw new TriageDecisionError('The outcome changed. Read this operation before recording new evidence.');
      }
      if (row.revision !== input.expectedRevision || !unresolved.includes(row.status))
        throw new TriageDecisionError('This operation is settled or has a different revision. Read its saved entry.');
      const at = Date.now();
      addOutcome.run(row.seq, revision, at, JSON.stringify(outcome));
      setExecution.run(input.status, JSON.stringify({ ...outcome, at }), revision, row.seq);
      return { receipt: 'recorded', entry: decode(find(row.operation_key)!) };
    });
  }

  function listDecisions({ emailIds, conversationIds, accountId, unresolved: onlyUnresolved, before, limit }: Extract<z.output<typeof triageRead>, { action: 'list' }>) {
    const statuses = onlyUnresolved ? activeStates : null;
    const rows = list.all(before ?? Number.MAX_SAFE_INTEGER, statuses, statuses, accountId ?? null, accountId ?? null,
      Number(Boolean(emailIds || conversationIds)),
      JSON.stringify(emailIds ?? []), JSON.stringify(conversationIds ?? []), limit + 1) as DecisionRow[];
    return { entries: rows.slice(0, limit).map(decode), nextBefore: rows.length > limit ? rows[limit - 1].seq : null };
  }

  function read(input: z.output<typeof triageRead>) {
    if (input.action === 'list') return { ...listDecisions(input), ...(!input.before && (input.emailIds || input.conversationIds)
      ? { legacy: legacyMatches(legacy(), [...input.emailIds ?? [], ...input.conversationIds ?? []]) } : {}) };
    if (input.action === 'legacy') {
      const row = legacy();
      if (!row) return { status: 'not_imported' };
      let end = input.offset + 6000;
      if (/[\uDC00-\uDFFF]/.test(row.text.charAt(end))) end--;
      return { status: 'imported', source: legacyRef(row), sources: legacySources(), text: row.text.slice(input.offset, end),
        nextOffset: end < row.text.length ? end : null };
    }
    const row = find(manualKey(input.operationId));
    if (!row) {
      const matches = legacyMatches(legacy(), [input.operationId], 'i');
      return matches.excerpts.length ? { status: 'legacy_evidence', ...matches } : { status: 'not_found' };
    }
    const events = outcomes.all(row.seq, input.afterRevision) as { revision: number; at: number; outcome: string }[];
    return { entry: decode(row), outcomes: events.slice(0, 20).map(({ revision, at, outcome }) =>
      ({ revision, at, ...JSON.parse(outcome) })), nextAfterRevision: events.length > 20 ? events[19].revision : null };
  }

  // The caller records these transitions in the same transaction as the approval and execution checkpoints.
  function recordReview(before: Session, session: Session) {
    if (!session) return;
    const prior = new Map(before?.id === session.id ? before.conversations.map(item => [item.conversationId, item]) : []);
    for (const item of session.conversations) {
      const old = prior.get(item.conversationId);
      const key = (approved: NonNullable<typeof item.approved>) =>
        ['review', session.id, item.conversationId, approved.requestId, approved.fingerprint].join(':');
      const id = item.approved && key(item.approved);
      const previousId = old?.approved && key(old.approved);
      if (previousId && previousId !== id) {
        const row = find(previousId);
        if (row && unresolved.includes(row.status))
          setExecution.run('requeued', JSON.stringify({ ...JSON.parse(row.execution ?? '{}'), at: Date.now() }), row.revision + 1, row.seq);
      }
      if (!item.approved || !id) continue;
      const { requestId, fingerprint, steps, archive, covered, planId, version, archiveIds } = item.approved;
      const execution = reviewExecution(item);
      if (old && previousId === id && item.status === old.status && isDeepStrictEqual(reviewExecution(old), execution))
        continue;
      const row = find(id) ?? add(id, 'review', { operationId: requestId, sessionId: session.id, threadId: item.threadId,
        accountId: session.mailbox.accountId, conversationId: item.conversationId, folder: session.folder,
        fingerprint, steps, archive, covered, planId, version, archiveIds }, covered.flatMap(member => member.emailIds), covered.map(member => member.conversationId));
      const persisted = JSON.stringify(execution);
      const last = row.execution && JSON.parse(row.execution);
      if (last) delete last.at;
      if (row.status !== item.status || !isDeepStrictEqual(last, JSON.parse(persisted)))
        setExecution.run(item.status, JSON.stringify({ ...execution, at: Date.now() }), row.revision + 1, row.seq);
    }
  }

  function screeningContext(accountId: string, emailId: string, conversationId: string) {
    const { entries, nextBefore } = listDecisions({ action: 'list', accountId, emailIds: [emailId], conversationIds: [conversationId], limit: 5 });
    const { excerpts, more } = legacyMatches(legacy(), [emailId, conversationId]);
    let clipped = false;
    const clip = (value: string) => {
      clipped ||= value.length > 1200;
      return value.slice(0, 1200);
    };
    return {
      entries: entries.map(entry =>
        ({ source: entry.source, status: entry.status, folder: entry.folder, basis: entry.basis, archive: entry.archive,
          decision: clip(entry.decision ?? entry.steps.join('\n')),
          execution: entry.source === 'manual' && entry.execution
            ? { status: entry.execution.status, evidence: clip(entry.execution.evidence) } : entry.execution })),
      more: nextBefore !== null || more || clipped,
      legacy: excerpts,
    };
  }

  return { record, read, recordReview, screeningContext };
}

import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { bodyUnavailable, mailId, type automaticArchive } from './deck-contract.ts';
import type { Membership } from './folder-review.ts';
import { type Diagnose, ReviewCheckError, reviewCheck } from './review-diagnostics.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const properties = z.record(z.string(), z.unknown());
const note = z.object({ hash, text: z.string().max(64000), properties,
  headings: z.array(z.object({ title: z.string(), depth: z.number(), start: z.number(), end: z.number() })) });
const inventory = z.object({ incomplete: z.boolean(), folders: z.array(z.string()),
  notes: z.array(z.object({ path: z.string(), properties, malformed: z.boolean() })) });
const children = z.object({ incomplete: z.boolean(), entries: z.array(z.object({ name: z.string(), kind: z.enum(['markdown', 'directory']) })) });
const receipt = z.object({ receipt: z.literal('saved_locally_pending_sync').nullable() });
const saved = z.object({ operationId: z.uuid(), outcome: z.enum(['saved_locally_pending_sync', 'not_saved', 'uncertain']) });
const ruleProperties = z.object({
  'inbox-zero-rule': z.literal(true),
  'rule-id': z.string().max(128).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  mode: z.enum(['preview', 'apply', 'disabled']),
  action: z.enum(['archive', 'route', 'capture-gtd', 'file-pdf', 'create-xero-bill', 'unsubscribe']),
  'match-mailboxes': z.array(z.string().min(1).max(512)).min(1).optional(),
  'match-from': z.email().optional(),
  'match-to': z.email().optional(),
  'match-attachment-extension': z.string().regex(/^[a-z0-9][a-z0-9_-]*$/i).optional(),
}).passthrough();
const metadata = z.object({
  accountId: mailId, emailId: mailId, mailboxIds: z.array(mailId), identity: hash, version: hash,
  sender: z.email().optional(),
  standingMetadata: z.object({ to: z.array(z.object({ email: z.email() })).nullable(),
    attachments: z.array(z.object({ name: z.string().nullable() })) }),
});
const evidence = metadata.extend({
  messages: z.array(z.object({ id: mailId, receivedAt: z.iso.datetime({ offset: true }), subject: z.string(),
    text: z.string(), url: z.url(), partial: z.literal(true).optional() })),
  coverage: z.object({ incomplete: z.boolean() }),
  bodyUnavailable: bodyUnavailable.optional(),
});
type Evidence = z.infer<typeof evidence>;
type Rule = ReturnType<typeof parseRule>;
export type CleanupConfig = { vaultId: string; rulesFolder: string; logFolder: string };
export type CleanupCandidate = { row: Membership; evidence: Evidence; rules: Rule[] };
export const screening = z.strictObject({ requestId: z.uuid(), decisions: z.array(z.discriminatedUnion('kind', [
  z.strictObject({ emailId: mailId, kind: z.literal('archive'), ruleId: z.string().max(128) }),
  z.strictObject({ emailId: mailId, kind: z.enum(['retain', 'ambiguous', 'unavailable']) }),
])).max(5) });
export type ScreenResult = z.infer<typeof screening>['decisions'];
type AutomaticArchive = z.infer<typeof automaticArchive>;
export type CleanupProgress = { stage: 'rules' | 'folder' | 'screening' | 'first_card' | 'done';
  screened: number; total: number | null; archived: number; automaticArchives?: AutomaticArchive[];
  ambiguous?: number; blocked: number; uncertain: number; issue?: string };
export type CleanupTarget = { sessionId: string; accountId: string; mailboxId: string; folder: string; inbox: boolean;
  projectId: string; rows: (Membership & { archived?: boolean })[] };
type Rpc = <T extends z.ZodType>(method: string, input: Exclude<Parameters<BbPluginApi['sdk']['plugins']['callRpc']>[0]['input'], undefined>,
  schema: T, signal?: AbortSignal) => Promise<z.output<T>>;
type Journal = { vaultId: string; path: string };
type Apply = (target: CleanupTarget, candidate: CleanupCandidate, input: { emailId: string; paths: string[]; operationId: string }, journal: Journal) => Promise<{ status: string }>;

function parseRule(path: string, source: z.infer<typeof note>) {
  const filters = ruleProperties.parse(source.properties);
  if (Object.keys(filters).some(key => key.startsWith('match-') && !Object.hasOwn(ruleProperties.shape, key)))
    throw new Error('Unknown filter');
  for (const title of ['When it matches', 'What to do']) {
    const matches = source.headings.filter(heading => heading.title.toLowerCase() === title.toLowerCase());
    if (matches.length !== 1 || matches[0].depth !== 2) throw new Error('Invalid rule heading');
    const next = source.headings.find(heading => heading.start > matches[0].start && heading.depth <= 2);
    const start = source.text.indexOf('\n', matches[0].start);
    if (start < 0 || !source.text.slice(start + 1, next?.start).trim()) throw new Error('Empty rule section');
  }
  return { id: filters['rule-id'], action: filters.action, mode: filters.mode, filters, path, text: source.text, hash: source.hash };
}

function applies(rule: Rule, source: z.infer<typeof metadata>) {
  const from = rule.filters['match-from']?.toLowerCase();
  const to = rule.filters['match-to']?.toLowerCase();
  const extension = rule.filters['match-attachment-extension']?.toLowerCase();
  const recipients = source.standingMetadata.to;
  const attachments = source.standingMetadata.attachments;
  if (from && source.sender && source.sender.toLowerCase() !== from ||
      to && recipients && !recipients.some(entry => entry.email.toLowerCase() === to)) return false;
  const hasExtension = extension && attachments.some(entry => entry.name?.toLowerCase().endsWith('.' + extension));
  if (extension && !hasExtension && attachments.every(entry => entry.name !== null)) return false;
  if (from && !source.sender || to && !recipients || extension && !hasExtension) return null;
  return true;
}

function logLine(emailId: string, operationId: string, detail: string) {
  return '- ' + new Date().toISOString() + ' · Fastmail message `' + emailId + '` · operation `' + operationId + '` · ' + detail;
}

function archiveReason(status: string) {
  switch (status) {
    case 'already_logged': case 'already_claimed': case 'scope_changed': case 'changed':
    case 'uncertain': case 'skipped': case 'retryable': case 'permanent':
      return status;
    default: return 'unconfirmed';
  }
}

function checkScope(stage: string, target: CleanupTarget, emailId: string, value: z.infer<typeof metadata>) {
  if (value.accountId !== target.accountId || value.emailId !== emailId)
    throw new ReviewCheckError(stage, 'source_mismatch');
  if (!value.mailboxIds.includes(target.mailboxId))
    throw new ReviewCheckError(stage, 'mailbox_membership_missing');
}

export function startupCleanup(ports: {
  config(): Promise<CleanupConfig | null>; notes: Rpc; mail: Rpc;
  screen: (target: CleanupTarget, config: CleanupConfig, candidates: CleanupCandidate[], signal: AbortSignal) => Promise<ScreenResult>;
  apply: Apply;
  recover: (target: CleanupTarget, emailId: string) => Promise<{
    status: string; operationId: string; journal: Journal;
  } | undefined>;
  serialize: <T>(work: () => Promise<T>) => Promise<T>;
  diagnose: Diagnose;
}) {
  const { notes, mail, diagnose } = ports;
  async function load(target: CleanupTarget, signal: AbortSignal) {
    const config = await ports.config();
    if (!config) return null;
    const listing = await notes('vaultInventory', { vaultId: config.vaultId, root: config.rulesFolder,
      fields: ['inbox-zero-rule'], metadataDepth: 1 }, inventory, signal);
    if (listing.incomplete || !listing.folders.includes(config.rulesFolder)) throw new Error('Incomplete rule inventory');
    const rules: Rule[] = [];
    for (const entry of listing.notes.filter(entry => posix.dirname(entry.path) === config.rulesFolder)) {
      if (entry.malformed) throw new Error('Malformed rule inventory');
      if (entry.properties['inbox-zero-rule'] !== true) continue;
      const source = await notes('inboxZeroReadNote', { vaultId: config.vaultId, path: entry.path }, note, signal);
      rules.push(parseRule(entry.path, source));
    }
    if (!rules.length || new Set(rules.map(rule => rule.id)).size !== rules.length) throw new Error('Invalid rule inventory');
    return { config, rules: rules.filter(({ mode, filters }) => mode !== 'disabled' &&
      (!filters['match-mailboxes'] || filters['match-mailboxes'].some(path => path === 'Inbox' ? target.inbox : path === target.folder))) };
  }

  async function read(target: CleanupTarget, emailId: string, signal: AbortSignal, stage: string) {
    const value = await reviewCheck(stage, () =>
      mail('inboxZeroEvidence', { accountId: target.accountId, emailId, standing: true, reportEmpty: true }, evidence, signal));
    checkScope(stage, target, emailId, value);
    if (!value.messages.length) throw new ReviewCheckError(stage, value.bodyUnavailable ?? 'no_readable_body');
    if (value.coverage.incomplete || value.messages.some(message => message.partial)) throw new ReviewCheckError(stage, 'incomplete_body');
    if (value.messages.filter(message => message.id === emailId).length !== 1)
      throw new ReviewCheckError(stage, 'message_evidence_mismatch');
    return value;
  }

  async function append(target: { vaultId: string; path: string }, expectedHash: string, text: string) {
    const operationId = randomUUID();
    const result = await notes('inboxZeroAppendDecision', { ...target, expectedHash, operationId, text }, saved).catch(() => undefined);
    if (result?.operationId === operationId && result.outcome === 'saved_locally_pending_sync') return;
    if (!result || result.outcome === 'uncertain') {
      const proof = await notes('noteEvidence', { ...target, operationId }, receipt);
      if (proof.receipt === 'saved_locally_pending_sync') {
        const fresh = await notes('inboxZeroReadNote', target, note);
        if (fresh.text.split(/\r?\n/).includes(text)) return;
      }
    }
    throw new Error('Decision log save unconfirmed');
  }

  async function logOutcome(address: Journal, emailId: string, operationId: string, status: string) {
    try {
      const journal = await notes('inboxZeroReadNote', address, note);
      const entries = journal.text.split(/\r?\n/).filter(line => line.includes(operationId));
      if (!entries.some(line => line.includes('execution pending'))) throw new Error('Pending decision lost');
      if (!entries.some(line => line.endsWith('archive result · ' + status)))
        await append(address, journal.hash, logLine(emailId, operationId, 'archive result · ' + status));
      return true;
    } catch {
      return false;
    }
  }

  async function archive(target: CleanupTarget, config: CleanupConfig, candidate: CleanupCandidate, rule: Rule, signal: AbortSignal) {
    return ports.serialize(async () => {
      signal.throwIfAborted();
      const { emailId } = candidate.row;
      const message = candidate.evidence.messages.find(row => row.id === emailId)!;
      const date = new Date(message.receivedAt).toISOString().slice(0, 10);
      const journalName = date + ' Inbox Zero.md';
      const oldName = 'Inbox Zero ' + date + '.md';
      const address = { vaultId: config.vaultId, path: config.logFolder + '/' + journalName };
      const listing = await reviewCheck('log_inventory', () => notes('listChildren', { vaultId: config.vaultId, folder: config.logFolder }, children, signal));
      if (listing.incomplete) throw new ReviewCheckError('log_inventory', 'incomplete');
      const names = new Set(listing.entries.filter(entry => entry.kind === 'markdown').map(entry => entry.name));
      const readLog = (journal: Journal) => reviewCheck('log_read', () => notes('inboxZeroReadNote', journal, note, signal));
      const old = names.has(oldName) ? await readLog({ ...address, path: config.logFolder + '/' + oldName }) : null;
      let journal = names.has(journalName) ? await readLog(address) : null;
      // The journal is shared with independent standing runs. Unstructured older entries are treated conservatively.
      const mention = new RegExp('(?:^|[^A-Za-z0-9_-])' + emailId + '(?:$|[^A-Za-z0-9_-])');
      const hasDecision = (text: string) => text.split(/\r?\n/).some(line => mention.test(line) &&
        (!/\bpreview only\b/i.test(line) || /\bpending\b/i.test(line)));
      if (hasDecision(old?.text ?? '') || hasDecision(journal?.text ?? '')) return { status: 'already_logged', logFailed: false };
      signal.throwIfAborted();
      if (!journal) {
        const operationId = randomUUID();
        const created = await reviewCheck('log_create', () => notes('createNote', { ...address, operationId, text: '# Inbox Zero · ' + date + '\n' }, saved));
        if (created.operationId !== operationId || created.outcome !== 'saved_locally_pending_sync')
          throw new ReviewCheckError('log_create', 'save_unconfirmed');
        journal = await readLog(address);
      }
      const operationId = randomUUID();
      const paths = [target.inbox ? 'Inbox' : target.folder];
      const pending = logLine(emailId, operationId,
        'execution pending · archive · mailbox ' + JSON.stringify(paths[0]) + ' · rule ' + rule.id +
        ' (' + JSON.stringify(rule.path) + ') · clear interactive standing rule match · unsubscribe not attempted');
      try { await append(address, journal.hash, pending); }
      catch { throw new ReviewCheckError('log_pending', 'save_unconfirmed'); }
      let status = 'blocked';
      let failure: ReviewCheckError | undefined;
      try {
        const freshRules = await reviewCheck('rules_recheck', () => load(target, signal));
        const fresh = await read(target, emailId, signal, 'evidence_recheck');
        const evidenceChanged = !isDeepStrictEqual(fresh, candidate.evidence);
        if (!evidenceChanged && isDeepStrictEqual(freshRules?.config, config) &&
            isDeepStrictEqual(freshRules?.rules.filter(rule => applies(rule, fresh) !== false), candidate.rules)) {
          signal.throwIfAborted();
          ({ status } = await reviewCheck('archive_apply', () => ports.apply(target, candidate, { emailId, paths, operationId }, address)));
        } else {
          status = 'changed';
          failure = new ReviewCheckError('archive_recheck',
            evidenceChanged ? 'message_evidence_changed' : 'rule_configuration_changed');
        }
      } catch (error) {
        failure = error instanceof ReviewCheckError ? error : new ReviewCheckError('archive_recheck', 'unavailable');
      }
      return { status, failure, logFailed: !await logOutcome(address, emailId, operationId, status) };
    });
  }

  return { load, async screen(target: CleanupTarget, loaded: Awaited<ReturnType<typeof load>>, signal: AbortSignal,
    offsetStart: number, report: (progress: { screened?: number; ambiguous?: number; blocked?: number; uncertain?: number }, archived?: AutomaticArchive) => void,
    continueOnScreenError = false) {
    const rules = loaded?.rules ?? [];
    const hasFilters = rules.some(({ filters }) => filters['match-from'] || filters['match-to'] || filters['match-attachment-extension']);
    const applicable = (source: z.infer<typeof metadata>) => rules.map(rule => ({ rule, match: applies(rule, source) }));
    const hasArchive = (matches: ReturnType<typeof applicable>) => matches.some(({ rule, match }) => rule.action === 'archive' && match !== false);
    const failure = (emailId: string, stage: string, reason: string, outcome: 'blocked' | 'uncertain' | 'ambiguous' = 'blocked') => {
      if (!signal.aborted) diagnose('review_cleanup_' + stage, reason, { sessionId: target.sessionId, emailId, outcome });
    };
    for (let offset = offsetStart; offset < target.rows.length; offset += 5) {
      if (signal.aborted) return;
      const batch = target.rows.slice(offset, offset + 5);
      const candidates: CleanupCandidate[] = [];
      let blocked = 0;
      let ambiguous = 0;
      let uncertain = 0;
      const observed = await Promise.allSettled(batch.map(async row => {
        if (row.archived) return;
        const prior = await reviewCheck('archive_recovery', () => ports.recover(target, row.emailId));
        if (prior) {
          const logged = await ports.serialize(() => logOutcome(prior.journal, row.emailId, prior.operationId, prior.status));
          if (prior.status !== 'confirmed') {
            const isUncertain = !logged || prior.status === 'uncertain';
            if (isUncertain) uncertain++;
            else blocked++;
            failure(row.emailId, logged ? 'archive_recovery' : 'log_outcome',
              logged ? archiveReason(prior.status) : 'save_unconfirmed', isUncertain ? 'uncertain' : 'blocked');
            return;
          }
          const membership = await reviewCheck('recovery_membership', () => mail('inboxZeroReviewMetadata', {
            accountId: target.accountId, mailboxId: target.mailboxId, emailIds: [row.emailId], skim: true }, z.object({ rows: z.array(z.object({
              emailId: mailId, conversationId: mailId, inFolder: z.boolean(),
              skim: z.object({ subject: z.string().max(400) }).optional(),
            })) }), signal));
          if (membership.rows.length === 1 && membership.rows[0].emailId === row.emailId &&
              membership.rows[0].conversationId === row.conversationId) {
            if (membership.rows[0].inFolder) throw new ReviewCheckError('recovery_membership', 'still_in_folder');
            if (!logged) failure(row.emailId, 'log_outcome', 'save_unconfirmed', 'uncertain');
            report({ uncertain: Number(!logged) }, { emailId: row.emailId, subject: membership.rows[0].skim?.subject ?? '' });
          } else throw new ReviewCheckError('recovery_membership', 'source_mismatch');
          return;
        }
        if (!loaded || !rules.some(rule => rule.action === 'archive')) return;
        const { accountId } = target;
        const { emailId } = row;
        if (hasFilters) {
          const source = await reviewCheck('standing_metadata', () => mail('inboxZeroStandingMetadata', { accountId, emailId }, metadata, signal));
          checkScope('standing_metadata', target, emailId, source);
          const matches = applicable(source);
          if (!hasArchive(matches)) return;
          if (matches.some(entry => entry.match === null))
            throw new ReviewCheckError('rule_filters', 'metadata_incomplete');
        }
        const original = await read(target, emailId, signal, 'conversation_evidence');
        const matches = applicable(original);
        if (!hasArchive(matches)) return;
        if (matches.some(entry => entry.match === null))
          throw new ReviewCheckError('rule_filters', 'evidence_incomplete');
        return { row, evidence: original, rules: matches.filter(entry => entry.match).map(entry => entry.rule) };
      }));
      for (const [index, result] of observed.entries()) {
        if (result.status === 'fulfilled' && result.value) candidates.push(result.value);
        if (result.status === 'rejected' && !signal.aborted) {
          blocked++;
          const error = result.reason instanceof ReviewCheckError ? result.reason : undefined;
          failure(batch[index].emailId, error?.stage ?? 'observation', error?.reason ?? 'unavailable');
        }
      }
      if (signal.aborted) return;
      let decisions: ScreenResult = [];
      if (loaded && candidates.length) {
        try { decisions = await ports.screen(target, loaded.config, candidates, signal); }
        catch {
          if (signal.aborted) return;
          for (const { row } of candidates) failure(row.emailId, 'rule_screen', 'unavailable');
          if (!continueOnScreenError) throw new ReviewCheckError('rule_screen', 'unavailable');
          report({ screened: offset + batch.length, ambiguous, blocked: blocked + candidates.length, uncertain });
          continue;
        }
      }
      for (const candidate of candidates) {
        if (signal.aborted) return;
        const { emailId } = candidate.row;
        const matches = decisions.filter(row => row.emailId === emailId);
        const decision = matches.length === 1 ? matches[0] : undefined;
        if (decision?.kind !== 'archive') {
          if (decision?.kind === 'ambiguous') {
            ambiguous++;
            failure(emailId, 'rule_result', 'ambiguous', 'ambiguous');
          } else if (decision?.kind !== 'retain') {
            blocked++;
            failure(emailId, 'rule_result', decision ? 'unavailable' : matches.length ? 'duplicate_decision' : 'missing_decision');
          }
          continue;
        }
        const rule = candidate.rules.find(rule => rule.id === decision.ruleId && rule.action === 'archive');
        if (!rule) {
          blocked++;
          failure(emailId, 'rule_result', 'archive_rule_mismatch');
          continue;
        }
        try {
          const result = await archive(target, loaded!.config, candidate, rule, signal);
          if (result.logFailed) failure(emailId, 'log_outcome', 'save_unconfirmed', 'uncertain');
          else if (result.status !== 'confirmed') failure(emailId, result.failure?.stage ?? 'archive_apply',
            result.failure?.reason ?? archiveReason(result.status), result.status === 'uncertain' ? 'uncertain' : 'blocked');
          if (result.status === 'confirmed') {
            const message = candidate.evidence.messages.find(message => message.id === emailId)!;
            const ruleTitle = posix.basename(rule.path, '.md').trim().slice(0, 400);
            report({ uncertain: Number(result.logFailed) }, {
              emailId, subject: message.subject.trim().slice(0, 400), ...(ruleTitle ? { ruleTitle } : {}),
            });
          } else if (result.status === 'uncertain' || result.logFailed) uncertain++;
          else blocked++;
        } catch (error) {
          if (!signal.aborted) {
            blocked++;
            failure(emailId, error instanceof ReviewCheckError ? error.stage : 'archive_apply',
              error instanceof ReviewCheckError ? error.reason : 'unavailable');
          }
        }
      }
      report({ screened: offset + batch.length, ambiguous, blocked, uncertain });
    }
  } };
}

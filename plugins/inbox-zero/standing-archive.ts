import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { mailId, standingAction } from './deck-contract.ts';
import { evidence } from './review-mail.ts';

export const standingScope = z.strictObject({
  emailId: mailId, paths: z.array(z.string().min(1).max(512)).min(1).max(25),
});
export const standing = standingScope.extend({ operationId: z.uuid() });
export type StandingMove = z.infer<typeof standing> & { action: z.infer<typeof standingAction> };
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const plan = z.object({
  accountId: mailId, emailId: mailId, mailboxIds: z.array(mailId).max(128),
  expectedMailboxIds: z.array(mailId).min(1).max(25), identity: hash, version: hash, threadVersion: hash.optional(),
});
const outcome = z.enum(['confirmed', 'skipped', 'changed', 'retryable', 'permanent', 'uncertain']);
const receipt = z.object({
  operationId: z.uuid(), plan, paths: standing.shape.paths, action: standingAction.optional(),
  journal: z.object({ vaultId: z.string(), path: z.string() }).optional(),
  status: z.enum([...outcome.options, 'pending', 'queued', 'retained']),
});
type Receipt = z.infer<typeof receipt>;
type Mail = <T extends z.ZodType>(method: string, input: Exclude<Parameters<BbPluginApi['sdk']['plugins']['callRpc']>[0]['input'], undefined>, schema: T) => Promise<z.output<T>>;
type Scope = z.infer<typeof standingScope>;

export function standingCleanup(db: ReturnType<BbPluginApi['storage']['database']>, mail: Mail,
  owns: (accountId: string, conversationId: string, emailId: string, mailboxIds?: string[], except?: string) => boolean, reviewMail = mail) {
  const query = db.prepare('SELECT body FROM standing_archive_v1 WHERE email_id = ?');
  const save = db.prepare('INSERT INTO standing_archive_v1 VALUES (?, ?) ON CONFLICT(email_id) DO UPDATE SET body = excluded.body');
  function previous(emailId: string, includeLegacy = true): Receipt | undefined {
    const row = query.get(emailId) as { body: string } | undefined;
    if (row) return receipt.parse(JSON.parse(row.body));
    if (!includeLegacy) return;
    // Retain guarded-standing receipts from the former Review database. Its other data stays untouched.
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'decision_review_v1'").get();
    if (!table) return;
    const legacy = db.prepare('SELECT body FROM decision_review_v1 WHERE id = 1').get() as { body: string } | undefined;
    if (!legacy) return;
    const { sources } = JSON.parse(legacy.body) as { sources: Record<string, Record<string, { standing?: unknown }>> };
    for (const entries of Object.values(sources)) {
      const candidate = entries['mail:' + emailId]?.standing;
      if (candidate !== undefined) return receipt.parse(candidate);
    }
  }
  async function dispatch(prior: Receipt, reconcile: boolean) {
    save.run(prior.plan.emailId, JSON.stringify({ ...prior, status: 'pending' }));
    try {
      const { accountId, emailId, identity, mailboxIds, expectedMailboxIds, threadVersion } = prior.plan;
      const call = prior.journal ? reviewMail : mail;
      const request = {
        accountId, emailId, identity, mailboxIds, removeMailboxIds: expectedMailboxIds, reconcile,
        ...(threadVersion ? { threadVersion } : {}),
      };
      // Existing pending receipts must verify the original Archive request.
      const status = prior.action
        ? await call('inboxZeroStandingMove', { ...request, action: prior.action }, outcome)
        : await call('archive', { ...request, archiveIfEmpty: prior.paths.length === 1 && prior.paths[0] === 'Inbox' }, outcome);
      save.run(prior.plan.emailId, JSON.stringify({ ...prior, status }));
      return { status };
    } catch {
      return { status: 'uncertain' };
    }
  }
  async function source(input: Scope, accountId?: string) {
    const result = await (accountId ? reviewMail : mail)('inboxZeroStandingSource',
      { emailId: input.emailId, paths: input.paths, ...(accountId ? { accountId } : {}) }, plan.extend({ conversationId: mailId }));
    if (result.emailId !== input.emailId) throw new Error('Unexpected standing cleanup evidence');
    return result;
  }
  async function readEvidence({ accountId, emailId, identity, mailboxIds, conversationId }: Awaited<ReturnType<typeof source>>) {
    const result = await mail('inboxZeroEvidence', { accountId, emailId, reportEmpty: true }, evidence);
    if (result.accountId !== accountId || result.emailId !== emailId || result.identity !== identity ||
        JSON.stringify(result.mailboxIds) !== JSON.stringify(mailboxIds) ||
        result.messages.some(message => new URL(message.url).pathname.split('/').at(-1)?.split('.')[0] !== conversationId))
      throw new Error('Standing cleanup evidence changed');
    return result;
  }
  async function move(input: StandingMove, review?: {
    accountId: string; mailboxId: string; conversationId: string; identity: string; threadVersion: string; mailboxIds: string[];
    journal: { vaultId: string; path: string };
    sessionId?: string;
  }) {
    const prior = previous(input.emailId);
    if (prior) {
      if (prior.operationId !== input.operationId) return { status: 'already_claimed' };
      if ((prior.action ?? 'archive') !== input.action || JSON.stringify(prior.paths) !== JSON.stringify(input.paths))
        return { status: 'scope_changed' };
      if (review && (prior.plan.accountId !== review.accountId || prior.plan.expectedMailboxIds.length !== 1 ||
          prior.plan.expectedMailboxIds[0] !== review.mailboxId)) return { status: 'scope_changed' };
      if (prior.status === 'pending' || prior.status === 'uncertain') return dispatch(prior, true);
      if (prior.status !== 'queued') return { status: prior.status };
    }
    const { conversationId, ...observed } = await source(input, review?.accountId);
    const affected = input.action === 'trash' ? observed.mailboxIds : observed.expectedMailboxIds;
    if (review) {
      if (observed.accountId !== review.accountId || conversationId !== review.conversationId ||
          observed.identity !== review.identity || observed.expectedMailboxIds.length !== 1 ||
          observed.expectedMailboxIds[0] !== review.mailboxId ||
          JSON.stringify(observed.mailboxIds) !== JSON.stringify(review.mailboxIds)) return { status: 'changed' };
      if (input.action === 'trash' && owns(observed.accountId, conversationId, observed.emailId, affected, review.sessionId))
        return { status: 'review_owned' };
    } else if (owns(observed.accountId, conversationId, observed.emailId, affected)) return { status: 'review_owned' };
    // A queued legacy receipt has not started. Check it against fresh evidence before dispatch.
    if (prior && JSON.stringify(prior.plan) !== JSON.stringify(observed)) return { status: 'changed' };
    let threadVersion = review?.threadVersion;
    if (!review) {
      const result = await readEvidence({ ...observed, conversationId });
      if (owns(observed.accountId, conversationId, observed.emailId, affected)) return { status: 'review_owned' };
      if (result.coverage.incomplete || result.coverage.total !== result.messages.length || result.messages.some(message => message.partial) ||
          result.messages.filter(message => message.id === observed.emailId).length !== 1) return { status: 'incomplete_body' };
      threadVersion = result.version;
    }
    return dispatch({ ...input, plan: { ...observed, threadVersion },
      ...(review ? { journal: review.journal } : {}), status: 'queued' }, false);
  }
  return Object.assign(move, {
    async readEvidence(input: Scope) { return readEvidence(await source(input)); },
    async reviewReceipt(accountId: string, mailboxId: string, emailId: string) {
      const prior = previous(emailId, false);
      if (!prior?.journal || prior.plan.accountId !== accountId ||
          prior.plan.expectedMailboxIds.length !== 1 || prior.plan.expectedMailboxIds[0] !== mailboxId) return;
      const { status } = prior.status === 'pending' || prior.status === 'uncertain'
        ? await dispatch(prior, true) : prior;
      return { status, action: prior.action ?? 'archive', operationId: prior.operationId, journal: prior.journal };
    },
  });
}

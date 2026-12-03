import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { mailId } from './deck-contract.ts';

export const standing = z.strictObject({
  emailId: mailId, paths: z.array(z.string().min(1).max(512)).min(1).max(25), operationId: z.uuid(),
});
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const plan = z.object({
  accountId: mailId, emailId: mailId, mailboxIds: z.array(mailId).max(128),
  expectedMailboxIds: z.array(mailId).min(1).max(25), identity: hash, version: hash,
});
const outcome = z.enum(['confirmed', 'skipped', 'changed', 'retryable', 'permanent', 'uncertain']);
const receipt = z.object({
  operationId: z.uuid(), plan, paths: standing.shape.paths, status: z.enum([...outcome.options, 'pending', 'queued', 'retained']),
});
type Receipt = z.infer<typeof receipt>;
type Mail = <T extends z.ZodType>(method: string, input: Exclude<Parameters<BbPluginApi['sdk']['plugins']['callRpc']>[0]['input'], undefined>, schema: T) => Promise<z.output<T>>;

export function standingArchive(db: ReturnType<BbPluginApi['storage']['database']>, mail: Mail,
  owns: (accountId: string, conversationId: string, emailId: string) => boolean) {
  const query = db.prepare('SELECT body FROM standing_archive_v1 WHERE email_id = ?');
  const save = db.prepare('INSERT INTO standing_archive_v1 VALUES (?, ?) ON CONFLICT(email_id) DO UPDATE SET body = excluded.body');
  function previous(emailId: string): Receipt | undefined {
    const row = query.get(emailId) as { body: string } | undefined;
    if (row) return receipt.parse(JSON.parse(row.body));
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
      const status = await mail('inboxZeroArchive', { ...prior.plan, filing: 'standing', operationId: prior.operationId, reconcile }, outcome);
      save.run(prior.plan.emailId, JSON.stringify({ ...prior, status }));
      return { status };
    } catch {
      return { status: 'uncertain' };
    }
  }
  return async (input: z.infer<typeof standing>) => {
    const prior = previous(input.emailId);
    if (prior) {
      if (prior.operationId !== input.operationId) return { status: 'already_claimed' };
      if (JSON.stringify(prior.paths) !== JSON.stringify(input.paths)) return { status: 'scope_changed' };
      if (prior.status === 'pending' || prior.status === 'uncertain') return dispatch(prior, true);
      if (prior.status !== 'queued') return { status: prior.status };
    }
    const { conversationId, ...observed } = await mail('inboxZeroStandingSource', { emailId: input.emailId, paths: input.paths },
      plan.extend({ conversationId: mailId }));
    if (observed.emailId !== input.emailId) throw new Error('Unexpected standing archive evidence');
    if (owns(observed.accountId, conversationId, observed.emailId)) return { status: 'review_owned' };
    // A queued legacy receipt has not started. Check it against fresh evidence before dispatch.
    if (prior && JSON.stringify(prior.plan) !== JSON.stringify(observed)) return { status: 'changed' };
    return dispatch({ ...input, plan: observed, status: 'queued' }, false);
  };
}

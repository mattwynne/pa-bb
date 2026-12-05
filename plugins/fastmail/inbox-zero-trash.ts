import { z } from 'zod';
import { completionCopyLimit, earliestVerifiedSave, scanCompletionCopies } from './archive-savedate.ts';
import { historyFailure, historyJobs, historyReceipts, retryableHistoryFailures } from './inbox-zero-completion.ts';
import { Jmap, JmapLabelError } from './jmap-labels.ts';

const count = z.number().int().min(0).max(completionCopyLimit);
const at = z.number().int().min(0).max(253402300799999);
const unavailable = z.strictObject({ status: z.literal('unavailable'),
  reason: z.enum(['settings', 'identity', 'changed', 'coverage_limit', 'read_failed']) });
const verified = z.strictObject({
  status: z.literal('verified'), asOf: at, distinct: count, copies: count, deletedCopies: count,
  dated: count, ambiguous: count, missing: count, firstSavedAt: at.nullable(), lastSavedAt: at.nullable(),
  minimums: z.array(count.min(1).nullable()).max(10000),
});
type Balance = z.infer<typeof unavailable | typeof verified>;
export const inboxZeroTrashContract = {
  inboxZeroTrashBalanceStart: {
    input: z.strictObject({ accountId: z.string().regex(/^[A-Za-z0-9_-]{1,255}$/),
      cutoffs: z.array(at).min(2).max(10000).refine(times =>
        times.at(-1)! <= Date.now() && times.every((time, i) => i === 0 || time > times[i - 1])) }),
    output: z.discriminatedUnion('status', [z.strictObject({ status: z.literal('started'), job: z.uuid() }), unavailable]),
  },
  inboxZeroTrashBalanceRead: {
    input: z.strictObject({ job: z.uuid() }),
    output: z.discriminatedUnion('status', [z.strictObject({ status: z.literal('running') }), unavailable, verified]),
  },
  inboxZeroTrashBalanceCancel: { input: z.strictObject({ job: z.uuid() }), output: z.null() },
};
export const trashBalanceJobs = () => historyJobs<Balance>(result => result.status === 'verified');

type Access = { username: string; password: string; signal: AbortSignal };
type Diagnose = (stage: string, category: string) => void;
function reject(stage: string, category: string): never {
  throw new JmapLabelError(stage, category, 'Fastmail Trash balance evidence is unavailable.', true);
}
async function trashMailbox(client: Jmap) {
  const { boxes } = await client.mailboxes();
  const matches = [...boxes.values()].filter(box => box.role === 'trash');
  if (matches.length !== 1 || matches[0].rights.mayReadItems !== true) reject('trash_balance_roles', 'role_unavailable');
  return matches[0].id;
}
async function membership(client: Jmap, mailbox: string) {
  const stage = 'trash_balance_membership';
  const result = await client.call('Email/query', {
    filter: { inMailbox: mailbox }, collapseThreads: false, limit: 0, calculateTotal: true,
  }, stage);
  const evidence = z.object({ ids: z.array(z.unknown()).length(0), position: z.literal(0),
    total: z.number().int().nonnegative(), queryState: z.string().min(1).max(1024) }).parse(result);
  if (evidence.total > completionCopyLimit) reject(stage, 'coverage_limit');
  return evidence;
}

export async function trashBalance(client: Jmap, cutoffs: number[], imap: Access, diagnose: Diagnose,
  scan = scanCompletionCopies): Promise<Balance> {
  if (!client.matchesLogin(imap.username, true)) {
    diagnose('trash_balance_identity', 'login_mismatch');
    return { status: 'unavailable', reason: 'identity' };
  }
  for (let attempt = 0; ; attempt++) {
    try {
      imap.signal.throwIfAborted();
      return await readBalance(client, cutoffs, imap, scan);
    } catch (error) {
      const { stage, category } = historyFailure(error);
      diagnose(stage, imap.signal.aborted ? 'interrupted' : category);
      if (attempt || imap.signal.aborted || !retryableHistoryFailures.has(category)) {
        return { status: 'unavailable', reason: category === 'coverage_limit' ? 'coverage_limit'
          : category === 'mailbox_mismatch' ? 'identity'
          : ['mailbox_changed', 'membership_changed'].includes(category) ? 'changed' : 'read_failed' };
      }
    }
  }
}

async function readBalance(client: Jmap, cutoffs: number[], imap: Access,
  scan: typeof scanCompletionCopies): Promise<Balance> {
  const mailbox = await trashMailbox(client);
  const before = await membership(client, mailbox);
  const asOf = Date.now();
  const { copies, deleted, deletedIds } = await scan({ ...imap, mailboxId: mailbox }, 'trash');
  const ids = [...new Set([...copies.keys(), ...deletedIds])];
  if (copies.size > before.total || before.total > ids.length) reject('trash_balance_membership', 'membership_changed');

  const dates: number[] = [];
  let ambiguous = 0, missing = 0, matched = 0, active = 0;
  for (let offset = 0; offset < ids.length; offset += 400) {
    const reads = [];
    for (let start = offset; start < Math.min(ids.length, offset + 400); start += 50) {
      reads.push(historyReceipts(client, ids.slice(start, start + 50), 'trash_balance_receipts', true));
    }
    for (const result of await Promise.allSettled(reads)) {
      if (result.status === 'rejected') throw result.reason;
      for (const row of result.value) {
        if (!Object.hasOwn(row.mailboxIds, mailbox)) continue;
        matched++;
        const group = copies.get(row.id);
        if (!group) continue; // JMAP may still see an IMAP copy marked Deleted.
        active++;
        const saved = earliestVerifiedSave(group, Date.parse(row.receivedAt), asOf);
        if (saved !== undefined) dates.push(saved);
        else if (group.some(copy => copy.saved !== undefined)) ambiguous++;
        else missing++;
      }
    }
  }
  const after = await membership(client, mailbox);
  if (matched !== before.total || active !== copies.size || before.total !== after.total ||
    before.queryState !== after.queryState || mailbox !== await trashMailbox(client)) {
    reject('trash_balance_membership', 'membership_changed');
  }
  imap.signal.throwIfAborted();
  dates.sort((a, b) => a - b);
  let datedAtCutoff = 0;
  const minimums = cutoffs.map(cutoff => {
    while (datedAtCutoff < dates.length && dates[datedAtCutoff] <= cutoff) datedAtCutoff++;
    return datedAtCutoff || null;
  });
  return { status: 'verified', asOf, distinct: copies.size,
    copies: [...copies.values()].reduce((sum, group) => sum + group.length, 0),
    deletedCopies: deleted, dated: dates.length, ambiguous, missing, firstSavedAt: dates[0] ?? null,
    lastSavedAt: dates.at(-1) ?? null, minimums };
}

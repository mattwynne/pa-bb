import { z } from 'zod';
import { original, scope } from './review-contract.ts';

const mailId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
export const subscriptionStatus = z.enum(['discovered', 'open', 'pending', 'confirmed', 'request_sent', 'unverified', 'manual', 'kept']);
export const subscriptionCandidate = z.strictObject({
  listId: z.string().min(1).max(253), listName: z.string().min(1).max(180).optional(),
  method: z.enum(['one_click', 'web', 'mailto']), fingerprint,
});
export const subscriptionReceipt = z.object({
  status: z.enum(['confirmed', 'request_sent', 'needs_user', 'unavailable', 'unverified', 'in_progress']),
  method: z.enum(['one_click', 'web_link', 'web_form', 'browser', 'mailto']).optional(),
  reason: z.string().max(128),
  draftMayRemain: z.boolean().optional(),
  diagnostics: z.object({ httpStatus: z.number().int().min(100).max(599).optional(),
    responseClass: z.enum(['informational', 'success', 'redirect', 'client_error', 'server_error', 'unknown']),
    nextStep: z.literal('manual_confirmation') }).optional(),
  guidance: z.string().max(1024).optional(),
});
export const subscriptionInspection = z.strictObject({
  candidate: subscriptionCandidate.nullable(),
  reason: z.enum(['verified', 'identity_unverified', 'method_unavailable', 'message_unavailable']),
  receipt: subscriptionReceipt.optional(),
});
const entry = subscriptionInspection.extend({
  emailId: mailId, original: original.optional(), status: subscriptionStatus,
  mailboxId: mailId.optional(), operationId: z.uuid().optional(), recoveryProof: fingerprint.optional(),
});
export type Subscription = z.infer<typeof entry>;
export type SubscriptionInspection = z.infer<typeof subscriptionInspection>;
export type SubscriptionReceipt = z.infer<typeof subscriptionReceipt>;

const roundEntry = entry.extend({
  openDecisions: z.array(z.string().max(1200)).max(5),
  suggestion: z.enum(['review_other_work', 'keep_account_updates', 'consider_unsubscribe', 'open_original']),
});
const round = z.strictObject({
  scope: scope.nullable(), offset: z.number().int().nonnegative(), email: z.array(roundEntry).max(5), unresolved: z.array(roundEntry).max(20), unresolvedCount: z.number().int().nonnegative(), next: z.boolean(), unavailable: z.number().int().min(0).max(5),
});
export const subscriptionRef = z.strictObject({ accountId: mailId, emailId: mailId });
const requested = subscriptionRef.extend({ fingerprint });
const close = subscriptionRef.extend({ proof: fingerprint });
export const subscriptionRpc = {
  subscriptionsRead: { input: z.null(), output: round },
  reviewSubscriptionsRead: { input: z.null(), output: round },
  subscriptionsStart: { input: scope, output: round },
  subscriptionsNext: { input: z.null(), output: round },
  subscriptionsBegin: { input: subscriptionRef, output: round },
  subscriptionsKeep: { input: subscriptionRef, output: round },
  subscriptionsApply: { input: requested, output: round },
  subscriptionsInspect: { input: subscriptionRef, output: entry },
  subscriptionsClose: { input: close, output: round },
};
export const subscriptionConfirmation = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('unsubscribe'), original, listId: z.string(), listName: z.string().optional(), method: subscriptionCandidate.shape.method }),
  z.strictObject({ kind: z.literal('close'), original, status: subscriptionStatus, receipt: subscriptionReceipt.optional() }),
]);

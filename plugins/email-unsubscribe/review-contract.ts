import { z } from 'zod';
import { contextStatuses } from './message.ts';
import { resultSchema } from './unsubscribe.ts';

const target = z.strictObject({
  account: z.string().regex(/^u[0-9a-f]{8}$/), emailId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
});
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const link = z.number().int().min(1).max(200);
export const contextualNomination = z.strictObject({
  fingerprint, link, kind: z.enum(['newsletter', 'recurring_promotion']),
});
const candidate = z.strictObject({
  listId: z.string().min(1).max(253), listName: z.string().min(1).max(180).optional(),
  method: z.enum(['one_click', 'web', 'mailto']), fingerprint,
});
export const unsubscribeReviewRpc = {
  unsubscribeReviewEvidence: { input: target.extend({ diagnosticsOnly: z.literal(true).optional() }), output: z.strictObject({
    context: z.strictObject({ fingerprint, text: z.string().max(48_000), links: z.array(link).max(200) }).nullable(),
    status: z.enum([...contextStatuses, 'account_missing', 'missing', 'ineligible', 'too_large',
      'provider_read_unavailable', 'mime_parse_unavailable', 'cancelled']),
  }) },
  unsubscribeReviewInspect: {
    input: target.extend({ nomination: contextualNomination.optional() }), output: z.strictObject({
      candidate: z.union([candidate, z.strictObject({ method: z.literal('website_review'), fingerprint })]).nullable(),
      reason: z.enum(['verified', 'identity_unverified', 'method_unavailable', 'message_unavailable']),
      receipt: resultSchema.optional(),
    }),
  },
  unsubscribeReviewApply: { input: target.extend({ fingerprint, nomination: contextualNomination.optional() }), output: resultSchema },
};

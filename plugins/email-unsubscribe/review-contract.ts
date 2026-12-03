import { z } from 'zod';
import { resultSchema } from './unsubscribe.ts';

const target = z.strictObject({
  account: z.string().regex(/^u[0-9a-f]{8}$/), emailId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/),
});
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const candidate = z.strictObject({
  listId: z.string().min(1).max(253), listName: z.string().min(1).max(180).optional(),
  method: z.enum(['one_click', 'web', 'mailto']), fingerprint,
});
export const unsubscribeReviewRpc = {
  unsubscribeReviewInspect: {
    input: target, output: z.strictObject({
      candidate: candidate.nullable(),
      reason: z.enum(['verified', 'identity_unverified', 'method_unavailable', 'message_unavailable']),
      receipt: resultSchema.optional(),
    }),
  },
  unsubscribeReviewApply: { input: target.extend({ fingerprint }), output: resultSchema },
};

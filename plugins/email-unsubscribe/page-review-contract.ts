import { z } from 'zod';

export const pageReviewRenderer = 'unsubscribe-page';
const host = z.string().min(1).max(255).regex(/^[a-z0-9.:[\]-]+$/);
export const pageReviewPayload = z.strictObject({
  operation: z.enum(['open', 'confirm']),
  from: z.email().max(320).nullable(),
  destinationHost: host,
  sharedDomain: host.optional(),
  couldNotCheck: z.boolean(),
});
export type PageReview = z.infer<typeof pageReviewPayload>;

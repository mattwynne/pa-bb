import { z } from 'zod';

export const pageReviewRenderer = 'unsubscribe-page';
export const pageReviewApproval = 'unsubscribe';
const host = z.string().min(1).max(255).regex(/^[a-z0-9.:[\]-]+$/);
export const pageReviewPayload = z.strictObject({
  relationship: z.enum(['different', 'same', 'unknown']),
  senderHost: host.nullable(),
  destinationHost: host,
  senderSite: host.max(48).nullable(),
  destinationSite: host.max(48).nullable(),
});
export type PageReview = z.infer<typeof pageReviewPayload>;

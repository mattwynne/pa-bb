import { z } from 'zod';

export const pageReviewRenderer = 'unsubscribe-page';
export const pageReviewApproval = 'unsubscribe';
export const recoveryApproval = 'revisit_unsubscribe_site';
export const redirectApproval = 'unsubscribe_at_redirect_destination';
export const listChoiceApproval = 'unsubscribe_selected_list';
const host = z.string().min(1).max(255).regex(/^[a-z0-9.:[\]-]+$/);
export const pageReviewPayload = z.strictObject({
  relationship: z.enum(['different', 'same', 'unknown']),
  senderHost: host.nullable(),
  destinationHost: host,
  senderSite: host.max(48).nullable(),
  destinationSite: host.max(48).nullable(),
  step: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('recovery'), legacy: z.literal(true).optional() }),
    z.strictObject({ kind: z.literal('redirect'), sourceHost: host }),
    z.strictObject({ kind: z.literal('list_choice'), label: z.string().max(100), position: z.number().int().positive() }),
  ]).optional(),
});
export type PageReview = z.infer<typeof pageReviewPayload>;

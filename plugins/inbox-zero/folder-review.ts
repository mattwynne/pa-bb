import { z } from 'zod';
import { mailId } from './deck-contract.ts';

export const pageSize = 25;
export const membership = z.object({ emailId: mailId, conversationId: mailId, subject: z.string().max(400) });
export const conversation = z.object({ rows: z.array(membership) });
export const page = z.discriminatedUnion('status', [
  z.object({ status: z.literal('changed') }),
  z.object({ status: z.literal('page'), state: z.string().min(1).max(4096), total: z.number().int().nonnegative(),
    rows: z.array(membership).max(pageSize) }),
]);
export const reviewMetadata = z.object({ rows: z.array(membership.omit({ subject: true }).extend({
  inFolder: z.boolean(),
  skim: z.object({ subject: membership.shape.subject, sender: z.email().nullable(),
    receivedAt: z.iso.datetime({ offset: true }), preview: z.string().max(256) }).optional(),
})).max(pageSize) });

export type Membership = z.infer<typeof membership>;
export type Discovery = {
  before: string;
  total: number | null;
  inventory?: { state: string; total: number; rows: Membership[] };
  loadingError?: true;
  // Absent in existing decks. Append-only slots survive a changed Fastmail query and archive receipts.
  slots?: string[];
};

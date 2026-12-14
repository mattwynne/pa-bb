import { z } from 'zod';

const providerId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const watermark = z.object({ at: z.number().int().nonnegative(), ids: z.array(providerId).min(1) }).strict();
export const fastmailProjectionResult = z.object({
  status: z.enum(['off', 'applied', 'incomplete', 'unavailable']),
  observations: z.array(z.object({
    url: z.string().max(2048),
    identity: z.object({ provider: z.literal('fastmail'), accountId: z.string().regex(/^u[0-9a-f]{8}$/), threadId: providerId }).strict(),
    latest: watermark.nullable(), drafts: z.array(providerId), sent: z.array(providerId),
  }).strict()),
}).strict();
export type FastmailProjectionResult = z.infer<typeof fastmailProjectionResult>;

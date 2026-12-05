import { z } from 'zod';

export const imageBase64 = z.base64().min(4).max(4 * Math.ceil((1024 * 1024) / 3));
export const sourcePage = z.url({ protocol: /^https?$/ }).max(2048)
  .refine(value => /^https?:\/\//i.test(value) && !/[\s<>\\\x00-\x1f\x7f]/.test(value) && !/^https?:\/\/[^/?#]*@/i.test(value));
export const avatarReceipt = z.object({
  operationId: z.string().uuid(),
  outcome: z.enum(['saved_locally_pending_sync', 'not_saved', 'uncertain']),
  reason: z.enum(['changed', 'invalid_section', 'invalid_image', 'attachment_conflict', 'busy']).optional(),
}).strict();

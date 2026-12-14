import { z } from 'zod';
import { projectionPollSeconds } from './domain/projection.ts';

export const fastmailAccount = z.object({
  provider: z.literal('fastmail'),
  accountId: z.string().regex(/^u[0-9a-f]{8}$/),
}).strict();
export const projectionInterval = z.number().int().min(projectionPollSeconds.min).max(projectionPollSeconds.max);

export const fastmailAccountCheck = z.discriminatedUnion('status', [
  z.object({ status: z.literal('verified'), accountId: fastmailAccount.shape.accountId,
    username: z.email().max(320).optional(), labels: z.enum(['ready', 'projects_missing', 'unavailable']) }),
  z.object({ status: z.enum(['token_missing', 'unavailable']) }),
]);

export const projectionChange = z.discriminatedUnion('action', [
  z.object({ action: z.literal('enable'), account: fastmailAccount }).strict(),
  z.object({ action: z.literal('disable'), account: fastmailAccount }).strict(),
  z.object({ action: z.literal('set_interval'), pollSeconds: projectionInterval }).strict(),
]);

export const projectionRpc = {
  correspondenceProjectionStatus: {
    input: z.null(),
    output: z.object({
      enabledAccounts: z.array(fastmailAccount),
      legacyAccount: z.boolean(),
      pollSeconds: projectionInterval,
      fastmail: fastmailAccountCheck,
      lastPass: z.enum(['applied', 'incomplete', 'unavailable']).nullable(),
    }),
  },
  changeCorrespondenceProjection: {
    input: projectionChange,
    output: z.object({ outcome: z.enum(['saved', 'account_unavailable', 'account_changed', 'labels_unavailable', 'settings_changed']) }),
  },
};

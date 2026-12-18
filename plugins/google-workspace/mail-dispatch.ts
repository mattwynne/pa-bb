/* Generated from shared/mail-dispatch/policy.ts. Do not edit this copy. */
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';

const policy = z.object({ draftOnly: z.boolean() }).strict();
export const blockReason = z.enum(['draft_only', 'mail_policy_unavailable']);
export type BlockReason = z.infer<typeof blockReason>;

export function draftGuidance(reason: BlockReason, manual = 'Save a draft for the owner to review and send in their email client.') {
  const explanation = reason === 'draft_only'
    ? 'Draft-only agent email is enabled.'
    : 'BB could not check the draft-only email setting in PA Mode.';
  return `${explanation} ${manual}`;
}

export async function mailSendBlock(bb: BbPluginApi, signal: AbortSignal): Promise<BlockReason | undefined> {
  let reason: BlockReason | undefined;
  try {
    const current = await bb.sdk.plugins.callRpc({
      pluginId: 'pa-mode', method: 'agentEmailPolicy', input: null, outputSchema: policy,
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (current.draftOnly) reason = 'draft_only';
  } catch {
    reason = 'mail_policy_unavailable';
  }
  signal.throwIfAborted();
  if (reason) bb.log.warn(`email_dispatch ${reason}`);
  return reason;
}

export function blockedSend(reason: BlockReason) {
  return { isError: true, content: [{ type: 'text' as const, text: draftGuidance(reason) }] };
}

import { createHmac, randomBytes } from 'node:crypto';
import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const correspondenceDiagnostic = z.object({
  stage: z.enum(['gtd_add', 'project_read', 'provider_verification', 'obsidian_save', 'gtd_read_back']),
  code: z.enum(['forbidden', 'not_found', 'conflict', 'invalid', 'invalid_json', 'invalid_input', 'handler_error', 'invalid_output',
    'non_json_result', 'unknown_method', 'transport_error', 'invalid_response', 'unknown_error', 'unsupported', 'invalid_section', 'mail_unverified', 'account_missing',
    'account_mismatch', 'incomplete', 'unavailable', 'changed', 'not_saved', 'uncertain',
    'receipt_mismatch', 'busy', 'cancelled', 'source_unavailable', 'invalid_source', 'invalid_configuration',
    'unconfigured', 'incompatible', 'cursor_expired', 'capacity', 'link_missing']),
  operationId: z.uuid(),
  outcome: z.enum(['not_saved', 'unconfirmed']),
});
export type CorrespondenceDiagnostic = z.infer<typeof correspondenceDiagnostic>;

export function rpcFailure(error: unknown) {
  if (error instanceof experimental_PluginRpcCallError) return error.code;
  return error instanceof z.ZodError ? 'invalid_output' : 'unavailable';
}

export type Diagnose = (stage: string, reason: string, scope?: {
  sessionId: string; emailId: string; outcome: 'blocked' | 'uncertain' | 'ambiguous';
}) => void;

export class ReviewCheckError extends Error {
  readonly stage: string;
  readonly reason: string;
  readonly emailId?: string;

  constructor(stage: string, reason: string, emailId?: string) {
    super('Review evidence could not be verified.');
    this.stage = stage;
    this.reason = reason;
    this.emailId = emailId;
  }
}

export async function reviewCheck<T>(stage: string, work: () => Promise<T>, emailId?: string): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (error instanceof ReviewCheckError) throw error;
    if ((stage === 'conversation_evidence' || stage === 'body_evidence') &&
        error instanceof experimental_PluginRpcCallError && error.code === 'conflict')
      throw new ReviewCheckError(stage, 'read_unstable', emailId);
    const invalid = error instanceof z.ZodError || error instanceof experimental_PluginRpcCallError &&
      (error.code === 'invalid_output' || error.code === 'invalid_response' || error.code === 'non_json_result');
    throw new ReviewCheckError(stage, invalid ? 'invalid_response' : 'unavailable', emailId);
  }
}

export function reviewDiagnostics(warn: (message: string) => void): Diagnose {
  const key = randomBytes(32);
  return (stage, reason, scope) => {
    if (!scope) { warn('Inbox Zero ' + stage + ' ' + reason); return; }
    const base = 'Inbox Zero stage=' + stage + ' reason=' + reason;
    const message = createHmac('sha256', key).update(JSON.stringify([scope.sessionId, scope.emailId])).digest('hex').slice(0, 24);
    warn(base + ' outcome=' + scope.outcome + ' session=' + scope.sessionId + ' message=' + message);
  };
}

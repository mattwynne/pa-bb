import { lookupCorrespondence, mailProvider, mailStatus, type MailStatus } from '../core/correspondence.ts';
import { correspondenceActions, correspondenceOf, conversationId, registerCorrespondenceTools } from '../core/correspondence-tools.ts';
import { experimental_PluginRpcRefusal, type BbPluginApi } from '@get-bb/plugin-sdk';
import { rpcContract } from '../contract.ts';
import { GtdError } from '../core/model.ts';
import type { Gtd } from './compose.ts';
import { type Handlers } from './answers.ts';

export function correspondenceSurface(guarded: BbPluginApi, gtd: Gtd) {
  const { writes, diagnose, localProject, conversations, imports, reactivationClock } = gtd;
  const pendingMail = new Map<string, Promise<MailStatus>>();
  const lookupMail = (url: string) => {
    const existing = pendingMail.get(url);
    if (existing) return existing;
    if (writes.closing() || pendingMail.size >= 4) return Promise.resolve({ status: 'unavailable' } as const);
    const fastmail = mailProvider(url) === 'fastmail';
    const lookup = guarded.sdk.plugins.callRpc<MailStatus>({
      pluginId: fastmail ? 'fastmail' : 'google-workspace',
      method: fastmail ? 'fastmailConversationStatus' : 'gmailConversationStatus', input: { url },
      outputSchema: mailStatus, signal: AbortSignal.timeout(20_000),
    }).catch(() => {
      diagnose('correspondence_mail', 'source_unavailable');
      return { status: 'unavailable' } as const;
    }).finally(() => pendingMail.delete(url));
    pendingMail.set(url, lookup);
    return lookup;
  };
  const mailActions = correspondenceActions(conversations, { project: ref => localProject(ref)?.project.id, verify: lookupMail },
    reactivationClock);
  registerCorrespondenceTools(guarded, mailActions);
  return { lookupMail, rpc: {
      async findArchivedMail({ query }, context) {
        try {
          return await guarded.sdk.plugins.callRpc({
            pluginId: 'msgvault', method: 'searchArchivedMail', input: { query, limit: 15 },
            outputSchema: rpcContract.findArchivedMail.output, signal: context.experimental_signal,
          });
        } catch {
          if (!context.experimental_signal.aborted) guarded.log.warn('GTD correspondence_archive_search unavailable');
          return { status: 'unavailable' } as const;
        }
      },
      async verifyArchivedMail(input, context) {
        try {
          const result = await guarded.sdk.plugins.callRpc({
            pluginId: 'msgvault', method: 'resolveArchivedConversation', input,
            outputSchema: rpcContract.verifyArchivedMail.output, signal: context.experimental_signal,
          });
          return result.status === 'verified' && !mailProvider(result.url) ? { status: 'unresolved' } as const : result;
        } catch {
          if (!context.experimental_signal.aborted) guarded.log.warn('GTD correspondence_archive_verify unavailable');
          return { status: 'unavailable' } as const;
        }
      },
      addCorrespondence: (input, context) => mailActions.add(input, context.experimental_signal),
      inspectReviewCorrespondence({ url, operationId, ...input }, context) {
        const caller = context.experimental_caller;
        if (caller.kind !== 'plugin' || caller.pluginId !== 'inbox-zero')
          throw new experimental_PluginRpcRefusal({ code: 'forbidden', message: 'Use Inbox Zero Review for this receipt check.' });
        // GTD's conversations and the outcome it recorded for the request.
        const current = mailActions.view(input);
        if (!current) return 'unavailable';
        if (current.conversations.some(row => row.url === url)) return 'linked';
        const outcome = operationId && conversations.outcome('conversation:' + operationId);
        return !outcome ? 'receipt_missing' : outcome.state === 'applied' || outcome.state === 'unchanged' ? 'saved_link_missing' : 'not_saved';
      },
      readCorrespondence(input) {
        const current = mailActions.view(input);
        if (current === null) return { waiting: imports.conversationWaiting() };
        if (!current) throw new GtdError('invalid_source');
        return correspondenceOf(current);
      },
      refreshCorrespondence: (input, context) => mailActions.refresh(input, context.experimental_signal),
      changeCorrespondenceSnooze: ({ url, change, ...input }, context) =>
        mailActions.change({ ...input, conversationId: conversationId(url) }, change, context.experimental_signal),
      readCorrespondenceStatus(input, context) {
        const current = mailActions.view(input);
        if (!current) throw new GtdError(current === null ? 'import_waiting' : 'invalid_source');
        return lookupCorrespondence(correspondenceOf(current).active.links, lookupMail, context.experimental_signal);
      },
  } satisfies Partial<Handlers> };
}
export type MailSurface = ReturnType<typeof correspondenceSurface>;

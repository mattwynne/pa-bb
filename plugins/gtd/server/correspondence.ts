import { mailProvider, mailStatus, type MailStatus } from '../core/correspondence.ts';
import { conversationId, registerCorrespondenceTools } from '../core/correspondence-tools.ts';
import { correspondenceOf, correspondenceOperations } from '../application/correspondence-operations.ts';
import { experimental_PluginRpcRefusal, type BbPluginApi } from '@get-bb/plugin-sdk';
import { msgvaultArchive } from '../adapters/mail-archive.ts';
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
  const mailActions = correspondenceOperations({ conversations, project: ref => localProject(ref)?.project.id, mail: lookupMail,
    waiting: imports.conversationWaiting, archive: msgvaultArchive(guarded.sdk), warn: stage => guarded.log.warn(`GTD ${stage} unavailable`),
    conversationId, clock: reactivationClock });
  registerCorrespondenceTools(guarded, mailActions);
  return { lookupMail, rpc: {
      findArchivedMail: ({ query }, context) => mailActions.findArchived(query, context.experimental_signal),
      verifyArchivedMail: (input, context) => mailActions.verifyArchived(input, context.experimental_signal),
      addCorrespondence: (input, context) => mailActions.add(input, context.experimental_signal),
      inspectReviewCorrespondence(input, context) {
        const caller = context.experimental_caller;
        if (caller.kind !== 'plugin' || caller.pluginId !== 'inbox-zero')
          throw new experimental_PluginRpcRefusal({ code: 'forbidden', message: 'Use Inbox Zero Review for this receipt check.' });
        return mailActions.inspectReview(input);
      },
      readCorrespondence(input) {
        const current = mailActions.read(input);
        if (current.state === 'waiting') return { waiting: current.waiting };
        if (current.state === 'unknown') throw new GtdError('invalid_source');
        return correspondenceOf(current);
      },
      refreshCorrespondence: (input, context) => mailActions.refresh(input, context.experimental_signal),
      changeCorrespondenceSnooze: ({ url, change, ...input }, context) =>
        mailActions.change({ ...input, conversationId: conversationId(url) }, change, context.experimental_signal),
  } satisfies Partial<Handlers> };
}
export type MailSurface = ReturnType<typeof correspondenceSurface>;

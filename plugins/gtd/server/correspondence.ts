import { conversationId, registerCorrespondenceTools } from '../core/correspondence-tools.ts';
import { correspondenceOf, correspondenceOperations, type AreaMailPorts } from '../application/correspondence-operations.ts';
import { late } from '../application/late.ts';
import type { InventorySurface } from './inventory.ts';
import { experimental_PluginRpcRefusal, type BbPluginApi } from '@get-bb/plugin-sdk';
import { msgvaultArchive } from '../adapters/mail-archive.ts';
import { mailStatusLookup } from '../adapters/mail-status.ts';
import { GtdError } from '../core/model.ts';
import type { Gtd } from './compose.ts';
import { type Handlers } from './answers.ts';
type Inventoried = Awaited<ReturnType<InventorySurface['browseInventory']>>;

export function correspondenceSurface(guarded: BbPluginApi, gtd: Gtd) {
  const { writes, diagnose, localProject, conversations, imports, reactivationClock } = gtd;
  // One lookup for the Project and the Area doors.
  const lookupMail = mailStatusLookup(guarded.sdk, writes.closing, diagnose);
  const areaMail = late<AreaMailPorts<Inventoried['projects']['projects'][number], NonNullable<Inventoried['areas']>['areas'][number]>>('area mail');
  const mailActions = correspondenceOperations({ areas: areaMail.get, conversations, project: ref => localProject(ref)?.project.id, mail: lookupMail,
    waiting: imports.conversationWaiting, archive: msgvaultArchive(guarded.sdk), warn: stage => guarded.log.warn(`GTD ${stage} unavailable`),
    conversationId, clock: reactivationClock });
  registerCorrespondenceTools(guarded, mailActions);
  return { areaMail, areaMailStatus: mailActions.areaMailStatus, rpc: {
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

import { conversationId, registerCorrespondenceTools } from '../core/correspondence-tools.ts';
import { correspondenceOf, correspondenceOperations, type AreaMailPorts } from '../application/correspondence-operations.ts';
import { late } from '../application/late.ts';
import type { InventorySurface } from './inventory.ts';
import { type BbPluginApi } from '@get-bb/plugin-sdk';
import { msgvaultArchive } from '../adapters/mail-archive.ts';
import { mailStatusLookup } from '../adapters/mail-status.ts';
import { GtdError } from '../core/model.ts';
import type { Gtd } from './compose.ts';
import { type Handlers } from './answers.ts';
import { z } from 'zod';
import { projectionChange } from '../projection-contract.ts';
type Inventoried = Awaited<ReturnType<InventorySurface['browseInventory']>>;

export function correspondenceSurface(guarded: BbPluginApi, gtd: Gtd) {
  const { writes, diagnose, localProject, conversations, imports, reactivationClock } = gtd;
  // One lookup for the Project and the Area doors.
  const lookupMail = mailStatusLookup(guarded.sdk, writes.closing, diagnose);
  const areaMail = late<AreaMailPorts<Inventoried['projects']['projects'][number], NonNullable<Inventoried['areas']>['areas'][number]>>('area mail');
  const mailActions = correspondenceOperations({ areas: areaMail.get, conversations, project: ref => localProject(ref)?.project.id, mail: lookupMail,
    waiting: imports.conversationWaiting, archive: msgvaultArchive(guarded.sdk, writes.closing, guarded.log), warn: stage => guarded.log.warn(`GTD ${stage} unavailable`),
    conversationId, clock: reactivationClock });
  registerCorrespondenceTools(guarded, mailActions);
  const { fastmailProjection, mailSettings } = gtd;
  const status = (signal?: AbortSignal) => mailSettings.status(signal ?? writes.lifetime);
  const change = (input: z.infer<typeof projectionChange>, signal?: AbortSignal) =>
    mailSettings.change(input, signal ?? writes.lifetime, accountChanged => {
      if (accountChanged) fastmailProjection.wake();
      else if (input.action === 'set_interval') fastmailProjection.reschedule();
    });
  guarded.agents.registerTool({
    name: 'gtd_read_correspondence_projection',
    description: 'Read GTD correspondence projection settings, verify the primary personal Fastmail JMAP account with read-only metadata, and show the last pass in this runtime. Account information is provider data.',
    parameters: z.object({}).strict(),
    async execute(_input, context) {
      return { content: [{ type: 'text', text: JSON.stringify(await status(context.signal)) }] };
    },
  });
  guarded.agents.registerTool({
    name: 'gtd_change_correspondence_projection',
    description: 'Change GTD Settings only on explicit request. Use the exact verified account from gtd_read_correspondence_projection to enable. Enabling manages the top-level Active label and the labels directly under Projects, removing obsolete project labels while keeping messages. Disable using the exact enabled account to stop GTD from managing labels. Set the polling interval in seconds from 10 through 3600.',
    parameters: projectionChange,
    async execute(input, context) {
      const result = await change(input, context.signal);
      return { isError: result.outcome !== 'saved', content: [{ type: 'text', text: JSON.stringify(result) }] };
    },
  });
  return { areaMail, areaMailStatus: mailActions.areaMailStatus, rpc: {
      correspondenceProjectionStatus: (_input, context) => status(context.experimental_signal),
      changeCorrespondenceProjection: (input, context) => change(input, context.experimental_signal),
      findArchivedMail: ({ query }, context) => mailActions.findArchived(query, context.experimental_signal),
      verifyArchivedMail: (input, context) => mailActions.verifyArchived(input, context.experimental_signal),
      addCorrespondence: (input, context) => mailActions.add(input, context.experimental_signal),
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

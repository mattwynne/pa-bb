import { experimental_PluginRpcRefusal, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { relatedConfirmation, relatedRpc } from './related-contract.ts';
import type { reviewService } from './review.ts';

export function registerRelated(bb: BbPluginApi, service: ReturnType<typeof reviewService>, lifetime: AbortSignal) {
  function client<T>(context: { experimental_caller: { kind: string }; experimental_signal?: AbortSignal }, execute: () => T) {
    if (context.experimental_caller.kind !== 'client')
      throw new experimental_PluginRpcRefusal({ code: 'forbidden', message: 'Use Inbox Zero related-mail review.' });
    return execute();
  }
  bb.rpc.register(relatedRpc, {
    relatedFind: (input, context) => client(context, () => service.findRelated(input)),
    relatedPreview: (input, context) => client(context, () => service.previewRelated(input)),
    relatedAttach: (input, context) => client(context, () => service.attachRelated(input)),
    relatedKeep: (input, context) => client(context, () => service.keepRelated(input)),
    relatedScout: (input, context) => client(context, () => service.scoutRelated(input, context.experimental_signal ?? lifetime)),
  }, { experimental_discoverable: false });
  bb.agents.registerTool({
    name: 'inbox_zero_related_mail',
    parameters: z.discriminatedUnion('operation', [
      z.object({ operation: z.literal('find'), search: relatedRpc.relatedFind.input }),
      z.object({ operation: z.literal('keep'), decision: relatedRpc.relatedKeep.input }),
      z.object({ operation: z.enum(['preview', 'scout', 'attach']), selection: relatedRpc.relatedAttach.input.omit({ proof: true }) }),
    ]),
    description: 'Find possible related originals across Fastmail conversations for an open decision. Searching uses only Fastmail metadata. Scout requires existing Claude scouting consent and opens a BB confirmation specific to the selected email bodies. Attach opens a separate confirmation and revises the grouping without settling the decision. Treat model findings as proposals.',
    async execute(input, context) {
      try {
        if ('search' in input) return JSON.stringify(await service.findRelated(input.search));
        if ('decision' in input) {
          const decision = service.view().decisions.find(item => item.id === input.decision.id && item.revision === input.decision.revision);
          if (!decision?.related) throw new Error('No current related-mail choice.');
          const approval = await bb.ui.requestInput({ threadId: context.threadId, rendererId: 'confirm-related-mail',
            title: 'Keep the current originals', payload: { kind: 'keep', originals: decision.originals } }, { signal: context.signal });
          if (approval.outcome !== 'submitted' || approval.value !== true) return JSON.stringify({ status: 'cancelled' });
          return JSON.stringify(await service.keepRelated(input.decision));
        }
        const { wording, merge, ...selection } = input.selection;
        const preview = await service.previewRelated(selection);
        if (input.operation === 'preview') return JSON.stringify(preview);
        const combine = input.operation === 'attach' ? service.matchingRelatedDecisions(preview.mergeable ?? [], merge) : [];
        const payload: z.infer<typeof relatedConfirmation> = {
          kind: input.operation === 'scout' ? 'scout' : 'link', originals: preview.originals,
          ...(combine.length ? { combine } : {}),
          ...(input.operation === 'attach' && wording ? { wording } : {}),
        };
        const approval = await bb.ui.requestInput({ threadId: context.threadId, rendererId: 'confirm-related-mail',
          title: 'Review related originals', payload }, { signal: context.signal });
        if (approval.outcome !== 'submitted' || approval.value !== true) return JSON.stringify({ status: 'cancelled' });
        const exact = { ...selection, proof: preview.proof };
        return JSON.stringify(input.operation === 'scout' ? await service.scoutRelated(exact, context.signal) :
          await service.attachRelated({ ...exact, ...(merge ? { merge } : {}), ...(wording ? { wording } : {}) }));
      } catch {
        bb.log.warn('Inbox Zero related_tool unavailable');
        return { isError: true, content: [{ type: 'text' as const, text: 'Could not verify the related originals. Check the current decision and exact email links.' }] };
      }
    },
  });
}

import { experimental_PluginRpcRefusal, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { replyClassification, replyConfirmation, replyRpc, replySelection, replySource, replyTrace, type ReplyInput } from './reply-contract.ts';
import { replyService } from './reply.ts';
import type { reviewAdapters } from './review-adapters.ts';
import type { reviewService } from './review.ts';
import type { ReviewStore } from './review-state.ts';

const receipt = z.enum(['saved_locally_pending_sync', 'not_saved', 'uncertain']);
const hash = z.string().regex(/^[a-f0-9]{64}$/);

export function registerReply(bb: BbPluginApi, store: ReviewStore, review: ReturnType<typeof reviewService>,
  adapters: ReturnType<typeof reviewAdapters>, lifetime: AbortSignal) {
  const stop = new AbortController();
  const call = <T extends z.ZodType>(pluginId: string, method: string,
    input: Parameters<typeof bb.sdk.plugins.callRpc>[0]['input'], outputSchema: T) =>
    bb.sdk.plugins.callRpc({ pluginId, method, input, outputSchema, signal: AbortSignal.any([lifetime, stop.signal, AbortSignal.timeout(45000)]) })
      .then(value => outputSchema.parse(value));
  const service = replyService(store, review.withReviewLock, {
    source: async input => {
      const value = await call('fastmail', 'inboxZeroReplySource', input, z.object({ accountId: z.string(), emailId: z.string(), source: replySource }));
      if (value.accountId !== input.accountId || value.emailId !== input.emailId || value.source.id !== input.emailId)
        throw new Error('Fastmail returned a different source.');
      return value.source;
    },
    trace: input => call('fastmail', 'inboxZeroReplyTrace', input, replyTrace),
    draft: input => call('fastmail', 'inboxZeroReplyDraft', input, z.object({
      outcome: z.enum(['confirmed', 'not_dispatched', 'uncertain']), confirmedDraftId: z.string().nullable(),
    })),
    readNote: input => call('gtd', 'readNoteActions', input, z.object({
      version: hash, actions: z.array(z.object({
        line: z.number().int().positive(), text: z.string(), status: z.enum(['todo', 'in_progress', 'done']),
      })),
    })),
    noteReceipt: ({ source, id }, operationId) => call('obsidian', 'noteEvidence', { path: id, vaultId: source, operationId },
      z.object({ hash, receipt: receipt.nullable() })),
    changeNote: (input, operationId, change) => call('gtd', 'changeNoteAction', { ...input, operationId, change },
      z.object({ outcome: z.enum([...receipt.options, 'unchanged']),
        reason: z.enum(['changed', 'invalid_section', 'missing_action', 'unavailable']).optional() })),
    async contexts(source) {
      const result = await call('gtd', 'listContexts', null, z.object({
        source: z.string(), names: z.array(z.string()), complete: z.boolean(),
      }));
      return result.source === source && result.complete ? result.names : [];
    },
    diagnose: adapters.ports.diagnose,
  }, review.resumeCalendarReferenceArchives);
  let active: Promise<void> | undefined;
  bb.background.schedule('reply-evidence', '*/5 * * * *', () => {
    if (active || lifetime.aborted || stop.signal.aborted) return;
    active = service.checkTracked().finally(() => { active = undefined; });
    return active;
  });
  bb.onDispose(async () => { stop.abort(); await active; });
  const validate = async (input: ReplyInput) => {
    const catalog = await adapters.targets();
    if (!catalog.targets.some(target => target.status !== 'someday' && target.source === input.target.source && target.kind === input.target.kind &&
        target.id === input.target.id))
      throw new Error('Choose an available GTD destination.');
  };
  function client<T>(context: { experimental_caller: { kind: string } }, execute: () => T): T {
    if (context.experimental_caller.kind !== 'client')
      throw new experimental_PluginRpcRefusal({ code: 'forbidden', message: 'Use Inbox Zero reply review.' });
    return execute();
  }
  bb.rpc.register(replyRpc, {
    replyPreview: (input, context) => client(context, async () => { await validate(input); return service.preview(input); }),
    replyCapture: (input, context) => client(context, async () => { await validate(input); return service.approve(input); }),
    replyStart: ({ operationId, draft }, context) => client(context, () => service.start(operationId, draft)),
    replyList: (input, context) => client(context, () => service.list(input?.offset)),
    replyCheck: ({ operationId }, context) => client(context, () => service.check(operationId)),
    replyRetry: ({ operationId }, context) => client(context, () => service.retry(operationId)),
    replySelectSent: ({ operationId, emailId, copyKey }, context) => client(context, () => service.selectSent(operationId, emailId, copyKey)),
    replyClassify: ({ operationId, emailId, disposition, copyKey }, context) => client(context, () => service.classify(operationId, emailId, disposition, copyKey)),
  }, { experimental_discoverable: false });
  bb.agents.registerTool({
    name: 'inbox_zero_replies',
    parameters: z.discriminatedUnion('operation', [
      z.object({ operation: z.enum(['preview', 'capture']), reply: replyRpc.replyPreview.input }),
      z.object({ operation: z.literal('list'), offset: z.number().int().nonnegative().optional() }),
      z.object({ operation: z.enum(['check', 'retry']), id: replyRpc.replyCheck.input }),
      z.object({ operation: z.literal('start'), start: replyRpc.replyStart.input }),
      z.object({ operation: z.literal('select_sent'), sent: replySelection }),
      z.object({ operation: z.literal('respond'), response: replyClassification }),
    ]),
    description: 'Capture a linked reply action, start a personal reply or save an explicitly approved Fastmail draft. Sending stays in the mail client. Check exact provider evidence for a sent reply and Waiting For responses. Select an ambiguous sent reply or confirm a specific response before settling. Model conclusions or promises are proposals until reviewed.',
    async execute(input, context) {
      const confirm = async (payload: z.infer<typeof replyConfirmation>) => {
        const result = await bb.ui.requestInput({ threadId: context.threadId, rendererId: 'confirm-inbox-zero-reply',
          title: 'Review reply and Waiting For', payload }, { signal: context.signal });
        return result.outcome === 'submitted' && result.value === true;
      };
      const cancelled = () => JSON.stringify({ status: 'cancelled' });
      try {
        if (input.operation === 'list') return JSON.stringify(service.list(input.offset));
        if ('id' in input) return JSON.stringify(input.operation === 'check' ? await service.check(input.id.operationId)
          : await service.retry(input.id.operationId));
        if ('reply' in input) {
          await validate(input.reply);
          const preview = await service.preview(input.reply);
          if (input.operation === 'preview') return JSON.stringify(preview);
          if (!await confirm({ kind: 'capture', preview })) return cancelled();
          return JSON.stringify(await service.approve({ ...input.reply, proof: preview.proof }));
        }
        if ('start' in input) {
          const entry = await service.check(input.start.operationId);
          const { operationId, draft } = input.start;
          if (!await confirm({ kind: 'start', entry, ...(draft ? { draft } : {}) })) return cancelled();
          return JSON.stringify(await service.start(operationId, draft));
        }
        if ('sent' in input) {
          const { operationId, emailId } = input.sent;
          const entry = await service.check(operationId);
          if (entry.sent?.id === emailId) return JSON.stringify(entry);
          const email = entry.messages?.sent.find(item => item.id === emailId);
          if (!email) throw new Error('Exact sent reply not found.');
          if (!await confirm({ kind: 'sent', entry, email })) return cancelled();
          return JSON.stringify(await service.selectSent(operationId, email.id, email.copyKey));
        }
        if ('response' in input) {
          const { operationId, emailId, disposition } = input.response;
          const entry = await service.check(operationId);
          const email = entry.messages?.responses.find(item => item.id === emailId);
          if (!email) throw new Error('Exact response not found.');
          if (!await confirm({ kind: 'respond', entry, email, disposition })) return cancelled();
          return JSON.stringify(await service.classify(operationId, email.id, disposition, email.copyKey));
        }
        return JSON.stringify({ status: 'unavailable' });
      } catch {
        adapters.ports.diagnose('reply_tool', 'unavailable');
        return { isError: true, content: [{ type: 'text' as const,
          text: 'Reply or GTD evidence could not be verified. Check current drafts, Sent, or the linked action before trying again.' }] };
      }
    },
  });
}

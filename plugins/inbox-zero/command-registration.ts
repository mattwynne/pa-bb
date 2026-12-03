import { experimental_PluginRpcRefusal, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { commandConfirmation, commandRef, commandRpc, commandSelection } from './command-contract.ts';
import type { reviewCommandService } from './commands.ts';

export function registerCommands(bb: BbPluginApi, service: ReturnType<typeof reviewCommandService>) {
  const client = <T>(context: { experimental_caller: { kind: string } }, run: () => T) => {
    if (context.experimental_caller.kind !== 'client')
      throw new experimental_PluginRpcRefusal({ code: 'forbidden', message: 'Use the Inbox Zero review panel or command tool.' });
    return run();
  };
  bb.rpc.register(commandRpc, {
    reviewCommands: (input, context) => client(context, () => service.list(input)),
    reviewCommandPreview: (input, context) => client(context, () => service.preview(input)),
    reviewCommandApply: (input, context) => client(context, () => service.apply(input.selection, input.proof)),
    reviewCommandRecovery: (input, context) => client(context, () => service.recover(input)),
    reviewCommandOutstanding: (_, context) => client(context, () => service.outstanding()),
  }, { experimental_discoverable: false });

  bb.agents.registerTool({
    name: 'inbox_zero_commands',
    parameters: z.discriminatedUnion('operation', [
      z.strictObject({ operation: z.literal('list'), ref: commandRef }),
      z.strictObject({ operation: z.enum(['preview', 'approve']), selection: commandSelection }),
      z.strictObject({ operation: z.literal('outstanding') }),
      z.strictObject({ operation: z.enum(['check', 'close']), operationId: z.uuid() }),
    ]),
    description: 'Review a current Inbox Zero conversation or original. List gives proposals with verified destinations and missing inputs. Preview selected proposal keys with any requested inputs. Approve opens a single BB confirmation for that selection. Review Archive separately after other work. Check or close uncertain writes by exact operation ID. Use inbox_zero_review open_thread to chat about any review item.',
    async execute(input, context) {
      const confirm = async (payload: z.infer<typeof commandConfirmation>) => {
        const response = await bb.ui.requestInput({ threadId: context.threadId, rendererId: 'confirm-inbox-zero-commands',
          title: 'Review Inbox Zero changes', payload }, { signal: context.signal });
        return response.outcome === 'submitted' && response.value === true;
      };
      try {
        if ('ref' in input) return JSON.stringify(await service.list(input.ref));
        if ('selection' in input) {
          const preview = await service.preview(input.selection);
          if (input.operation === 'preview' || preview.commands.some(row => row.state !== 'ready')) return JSON.stringify(preview);
          if (!await confirm({ kind: 'approve', preview })) return JSON.stringify({ state: 'cancelled' });
          return JSON.stringify(await service.apply(input.selection, preview.proof));
        }
        if ('operationId' in input) {
          const result = await service.recover({ operationId: input.operationId, action: 'check' });
          if (input.operation === 'check' || !result.proof) return JSON.stringify(result);
          if (!await confirm({ kind: 'close', receipt: result.receipt })) return JSON.stringify({ state: 'cancelled' });
          return JSON.stringify(await service.recover({ operationId: input.operationId, action: 'close', proof: result.proof }));
        }
        return JSON.stringify(service.outstanding());
      } catch {
        bb.log.warn('Inbox Zero commands_tool unavailable');
        return { isError: true, content: [{ type: 'text', text: 'The review or provider evidence changed or is unavailable. Refresh the exact item or inspect its existing receipt.' }] };
      }
    },
  });
}

import type { BbPluginApi, ExperimentalPluginRpcHandlersWithContext, PluginAgentToolContentPart, PluginAgentToolContext,
  PluginAgentToolRegistrationBase } from '@get-bb/plugin-sdk';
import type { z } from 'zod';
import type { rpcContract } from '../contract.ts';
import { safeError } from '../core/model.ts';

/** GTD's RPC handlers; each module supplies those of its subject. */
export type Handlers = ExperimentalPluginRpcHandlersWithContext<typeof rpcContract>;
export const toolText = (value: unknown) => ({ type: 'text' as const, text: JSON.stringify(value) });
export const plainText = (text: string) => ({ type: 'text' as const, text });
/** The refusal of a read that failed: its error code and what to do next. */
export const safeRefusal = (error: unknown, context: PluginAgentToolContext) => {
  const safe = safeError(error, context.signal);
  return toolText({ code: safe.code, nextAction: safe.hint });
};
/** A tool's refusal in its own words, whatever refusal the tool otherwise has. */
export class ToolRefusal extends Error {
  constructor(readonly words: string) { super(words); }
}
/** Registers a tool that answers its operation's result as JSON. Without a refusal an error propagates to BB, except a `ToolRefusal`. */
export function answerTool<S extends z.ZodType>(bb: BbPluginApi, tool: PluginAgentToolRegistrationBase & { parameters: S },
  run: (input: z.output<S>, context: PluginAgentToolContext) => unknown,
  refusal?: PluginAgentToolContentPart | ((error: unknown, context: PluginAgentToolContext) => PluginAgentToolContentPart)) {
  bb.agents.registerTool({ ...tool, async execute(input, context) {
    try { return { content: [toolText(await run(input, context))] }; }
    catch (error) {
      if (error instanceof ToolRefusal) return { isError: true, content: [plainText(error.words)] };
      if (!refusal) throw error;
      return { isError: true, content: [typeof refusal === 'function' ? refusal(error, context) : { ...refusal }] };
    }
  } });
}

import type { BbPluginApi, PluginAgentToolContext } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const agentEmailTool = 'pa_agent_email_policy';
export const approvalRenderer = 'allow-agent-email';
export const allowSending = 'allow-agent-email-sending';
const policy = z.object({ draftOnly: z.boolean() }).strict();

export function registerAgentEmailPolicy(bb: BbPluginApi) {
  const settings = bb.settings.define({
    draftOnlyAgentEmail: {
      type: 'boolean', label: 'Draft-only agent email', default: false,
      description: 'Let agents save Gmail and Fastmail drafts. Block direct sends through PA mail tools. Xero invoice email and Email Unsubscribe keep their existing approvals.',
    },
  });
  let revision = 0;
  settings.onChange(() => { revision++; });

  async function read() {
    return { draftOnly: (await settings.get()).draftOnlyAgentEmail };
  }
  bb.rpc.register({ agentEmailPolicy: { input: z.null(), output: policy } }, { agentEmailPolicy: read });

  async function update(draftOnly: boolean | undefined, context: PluginAgentToolContext) {
    const observed = revision;
    const current = await read();
    if (draftOnly === undefined || draftOnly === current.draftOnly) return current;
    if (!draftOnly) {
      const response = await bb.ui.requestInput({
        threadId: context.threadId, rendererId: approvalRenderer, payload: null,
        title: 'Allow agents to send email?', timeoutMs: 5 * 60_000,
      }, { signal: context.signal });
      if (response.outcome !== 'submitted' || response.value !== allowSending) {
        return { ...await read(), outcome: 'not_approved' };
      }
      if (revision !== observed) return { ...await read(), outcome: 'setting_changed' };
    }
    context.signal.throwIfAborted();
    const saved = await settings.experimental_set({ draftOnlyAgentEmail: draftOnly });
    return { draftOnly: saved.draftOnlyAgentEmail };
  }

  bb.agents.registerTool({
    name: agentEmailTool,
    description: 'Read Draft-only agent email in PA Mode Settings, or change it at the owner’s explicit request. Re-enabling sends requires the owner’s confirmation in BB.',
    parameters: policy.partial(),
    async execute({ draftOnly }, context) {
      try { return JSON.stringify(await update(draftOnly, context)); }
      catch {
        bb.log.warn(`PA Mode agent_email_policy ${context.signal.aborted ? 'cancelled' : 'unavailable'}`);
        return { isError: true, content: [{ type: 'text', text: 'BB could not read or confirm the change. Check Draft-only agent email in PA Mode Settings.' }] };
      }
    },
  });
}

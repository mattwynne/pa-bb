import { cliCommand, defineCli, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { agentEmailTool, registerAgentEmailPolicy } from './agent-email.ts';
import { setInput, sharedMode, windowInput } from './shared-mode.ts';

const getTool = 'pa_mode_get';
const setTool = 'pa_mode_set';

export default async function activate(bb: BbPluginApi) {
  const state = sharedMode(
    bb.storage.kv,
    (stage, category) => bb.log.warn(`PA Mode ${stage} failed (${category})`),
    check => bb.log.warn(`PA Mode inspect_controls failed (${check})`),
  );
  await state.retireDevices();

  // Content scripts run in all windows, even with the sidebar closed.
  bb.http.route('POST', '/mode', async context => {
    const result = windowInput.safeParse(await context.req.json().catch(() => null));
    if (!result.success) return context.json({ error: 'invalid_window_report' }, 400);
    const input = result.data;
    if ('closed' in input) {
      state.close(input.windowId);
      return context.body(null, 204);
    }
    state.observe(input.windowId, input.diagnostics);
    try {
      const mode = input.mode === undefined ? await state.get() : await state.set(input.mode);
      return context.json({ mode });
    } catch {
      return context.json({ error: 'mode_unavailable' }, 503);
    }
  }, { auth: 'local' });

  async function get(diagnostics = false) {
    const mode = await state.get();
    return diagnostics ? { mode, diagnostics: state.diagnostics() } : { mode };
  }

  bb.cli.register(defineCli({
    name: 'pa-mode',
    summary: 'Inspect or change the mode shared by every BB window',
    commands: {
      get: cliCommand({
        summary: 'Get the shared PA Mode',
        options: { diagnostics: { type: 'boolean', description: 'Include the most recent control report from open windows' } },
        async run({ options }) { return { exitCode: 0, stdout: JSON.stringify(await get(options.diagnostics), null, 2) }; },
      }),
      set: cliCommand({
        summary: 'Set Simple or Builder across all BB windows',
        positionals: [{ name: 'mode', description: 'simple or builder', required: true }],
        async run({ positionals }) {
          const parsed = setInput.safeParse(positionals);
          if (!parsed.success) return { exitCode: 2, stderr: 'Usage: bb pa-mode set <simple|builder>' };
          return { exitCode: 0, stdout: JSON.stringify({ mode: await state.set(parsed.data.mode) }) };
        },
      }),
    },
  }));
  bb.agents.registerTool({
    name: getTool,
    description: 'Get the Simple or Builder mode shared by every BB window. Request diagnostics to include bounded control reports keyed by temporary window IDs.',
    parameters: z.object({ diagnostics: z.boolean().optional() }).strict(),
    execute: async ({ diagnostics }) => ({
      content: [{ type: 'text', text: JSON.stringify(await get(diagnostics)) }],
    }),
  });
  bb.agents.registerTool({
    name: setTool,
    description: 'Set Simple or Builder for all BB windows at the user’s request.',
    parameters: setInput,
    execute: async ({ mode }) => ({
      content: [{ type: 'text', text: JSON.stringify({ mode: await state.set(mode) }) }],
    }),
  });
  registerAgentEmailPolicy(bb);
  bb.agents.configure(() => ({ tools: [getTool, setTool, agentEmailTool], skills: ['pa-mode'] }));
}

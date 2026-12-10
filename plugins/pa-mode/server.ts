import { cliCommand, defineCli, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { deviceInput, deviceOperations, setInput } from './devices.ts';

const listTool = 'pa_mode_list_devices';
const setTool = 'pa_mode_set_device_mode';

export default function activate(bb: BbPluginApi) {
  const devices = deviceOperations(
    bb.storage.kv,
    (stage, category) => bb.log.warn(`PA Mode ${stage} failed (${category})`),
    Date.now,
    check => bb.log.warn(`PA Mode inspect_controls failed (${check})`),
  );

  // Content scripts run in all windows, even with the sidebar closed.
  bb.http.route('POST', '/device', async context => {
    const result = deviceInput.safeParse(await context.req.json().catch(() => null));
    if (!result.success) return context.json({ error: 'invalid_device' }, 400);
    try {
      const device = await devices.observe(result.data);
      return context.json({ mode: device.mode });
    } catch {
      return context.json({ error: 'registry_unavailable' }, 503);
    }
  }, { auth: 'local' });

  bb.cli.register(defineCli({
    name: 'pa-mode',
    summary: 'Inspect or change PA Mode on a BB device',
    commands: {
      'list-devices': cliCommand({
        summary: 'List BB devices with their modes and last seen times',
        options: { diagnostics: { type: 'boolean', description: 'Include the latest control check reported by each device' } },
        async run({ options }) { return { exitCode: 0, stdout: JSON.stringify(await devices.list(options.diagnostics), null, 2) }; },
      }),
      'set-mode': cliCommand({
        summary: 'Set Simple or Builder for a device ID or unique name',
        positionals: [
          { name: 'device', description: 'Device ID or unique name', required: true },
          { name: 'mode', description: 'simple or builder', required: true },
        ],
        async run(input) {
          const parsed = setInput.safeParse(input.positionals);
          if (!parsed.success) return { exitCode: 2, stderr: 'Usage: bb pa-mode set-mode <device> <simple|builder>' };
          const result = await devices.set(parsed.data);
          return result.status === 'saved' ? { exitCode: 0, stdout: JSON.stringify(result) }
            : { exitCode: 2, stderr: result.message };
        },
      }),
    },
  }));
  bb.agents.registerTool({
    name: listTool,
    description: 'List BB devices registered with PA Mode, with their mode and last seen. Request diagnostics to include the latest fixed control names and failed checks for each device. A thread has no current device.',
    parameters: z.object({ diagnostics: z.boolean().optional() }).strict(),
    execute: async ({ diagnostics }) => ({
      content: [{ type: 'text', text: JSON.stringify(await devices.list(diagnostics)) }],
    }),
  });
  bb.agents.registerTool({
    name: setTool,
    description: 'Set Simple or Builder on an exact BB device at the user’s request. Use its listed device ID or unique name.',
    parameters: setInput,
    execute: async input => {
      const result = await devices.set(input);
      return {
        isError: result.status !== 'saved',
        content: [{ type: 'text', text: JSON.stringify(result) }],
      };
    },
  });
  bb.agents.configure(() => ({ tools: [listTool, setTool], skills: ['pa-mode'] }));
}

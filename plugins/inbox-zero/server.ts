import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';

const logFolder = z.string().max(1024).refine(path =>
  path === '' || (
    path === path.trim()
    && !/[:\\\\\x00-\x1f\x7f]/.test(path)
    && path.split('/').every(part => part && part !== '.' && part !== '..')
  ),
  'Enter a folder path relative to your Obsidian vault, or leave this blank.',
);

export default function inboxZero(bb: BbPluginApi) {
  const settings = bb.settings.define({
    logFolder: {
      type: 'string',
      label: 'Decision log folder',
      description: 'Path to an existing folder inside the Obsidian vault selected for the run.',
      default: '',
      experimental_schema: logFolder,
    },
  });

  bb.agents.registerTool({
    name: 'inbox_zero_log_folder',
    description: 'Read the Inbox Zero decision log folder in BB Settings. Supply logFolder to change it only at the user’s request, or an empty string to clear it.',
    parameters: z.object({ logFolder: logFolder.optional() }).strict(),
    async execute({ logFolder }) {
      const writing = logFolder !== undefined;
      try {
        const current = writing ? await settings.experimental_set({ logFolder }) : await settings.get();
        return JSON.stringify({ logFolder: current.logFolder || null });
      } catch {
        bb.log.warn(`Inbox Zero settings ${writing ? 'save' : 'read'} unavailable`);
        return {
          content: [{ type: 'text', text: writing
            ? 'The log folder save could not be confirmed. Read the current setting before trying again.'
            : 'The log folder setting could not be read. Check Inbox Zero Configuration in BB.' }],
          isError: true,
        };
      }
    },
  });
}

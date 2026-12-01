import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';

const vaultId = z.string().regex(/^[A-Za-z0-9-]{0,64}$/, 'Enter a connected Obsidian vault ID.');
const isRelativePath = (path: string) => path === path.trim()
  && !/[:\\\\\x00-\x1f\x7f]/.test(path)
  && path.split('/').every(part => part && part !== '.' && part !== '..');

const rulesNote = z.string().max(1024).refine(
  path => path === '' || (isRelativePath(path) && path.endsWith('.md')),
  'Enter the rules note path relative to the vault, including .md.',
);
const logFolder = z.string().max(1024).refine(
  path => path === '' || isRelativePath(path),
  'Enter a folder path relative to your Obsidian vault, or leave this blank.',
);
const config = z.object({ vaultId, rulesNote, logFolder }).strict();

export default function inboxZero(bb: BbPluginApi) {
  const settings = bb.settings.define({
    vaultId: {
      type: 'string',
      label: 'Obsidian vault ID',
      description: 'ID of the connected Obsidian vault that holds your rules and logs. Ask BB to list connected Obsidian vaults to find the ID.',
      default: '',
      experimental_schema: vaultId,
    },
    rulesNote: {
      type: 'string',
      label: 'Shared rules note',
      description: 'Path to a Markdown note inside that vault. Inbox Zero uses its rules for every mailbox it scans.',
      default: '',
      experimental_schema: rulesNote,
    },
    logFolder: {
      type: 'string',
      label: 'Decision log folder',
      description: 'Path to an existing folder inside that vault where Inbox Zero writes its dated logs.',
      default: '',
      experimental_schema: logFolder,
    },
  });

  async function readOrSave(changes: Partial<z.infer<typeof config>>, folderOnly = false) {
    const writing = Object.keys(changes).length > 0;
    try {
      const current = writing ? await settings.experimental_set(changes) : await settings.get();
      const folder = { logFolder: current.logFolder || null };
      return JSON.stringify(folderOnly ? folder : {
        vaultId: current.vaultId || null,
        rulesNote: current.rulesNote || null,
        ...folder,
      });
    } catch {
      bb.log.warn(`Inbox Zero settings ${writing ? 'save' : 'read'} unavailable`);
      return {
        content: [{ type: 'text' as const, text: writing
          ? 'The settings save could not be confirmed. Read the current settings before trying again.'
          : 'The settings could not be read. Check Inbox Zero Configuration in BB.' }],
        isError: true,
      };
    }
  }

  bb.agents.registerTool({
    name: 'inbox_zero_settings',
    description: 'Read the Inbox Zero vault ID, shared rules note and decision log folder from BB Settings. To make a user-requested change, supply only the fields to update. An empty string clears the selected field.',
    parameters: config.partial(),
    execute: changes => readOrSave(changes),
  });
  bb.agents.registerTool({
    name: 'inbox_zero_log_folder',
    description: 'Read the Inbox Zero decision log folder in BB Settings. Supply logFolder to change it only at the user’s request, or an empty string to clear it.',
    parameters: config.pick({ logFolder: true }).partial(),
    execute: changes => readOrSave(changes, true),
  });
}

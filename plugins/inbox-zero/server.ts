import { isRelativePath, legacyVaultChoices, providerPath, vaultChoices, vaultScope } from './vaults.ts';
import { registerFolderHistory } from './history.ts';
import { registerReview } from './review-registration.ts';
import { scoutConsentText } from './review-contract.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';

const noVault = '__none__';
const rulesFolder = z.string().max(1024).refine(
  path => path === '' || isRelativePath(path),
  'Enter the rules folder path relative to the vault.',
);
const logFolder = z.string().max(1024).refine(
  path => path === '' || isRelativePath(path),
  'Enter a folder path relative to your Obsidian vault, or leave this blank.',
);
const referenceFolder = logFolder;
export default async function inboxZero(bb: BbPluginApi) {
  const { vaults, available } = await vaultChoices(bb, true);
  const legacy = await legacyVaultChoices(bb, vaults);
  const labels = Object.fromEntries([...vaults, ...legacy].map(v => [v.vaultId, v.name]));
  const vaultDescription = !available
    ? 'Vaults could not be loaded. Check Obsidian settings, then reload Inbox Zero.'
    : vaults.length
      ? 'The Obsidian vault that holds your rules and logs. Reload Inbox Zero after connecting another vault.'
      : 'Connect a vault in Obsidian settings, then reload Inbox Zero.';
  const vaultId = z.string().refine(
    id => id === '' || Object.hasOwn(labels, id),
    'Choose a vault connected in Obsidian settings.',
  );
  const config = z.object({ vaultId, rulesFolder, logFolder, referenceFolder }).strict();
  const settings = bb.settings.define({
    claudeScouting: { type: 'boolean', label: 'Scout email with Anthropic Claude Code', description: scoutConsentText, default: false },
    vaultId: {
      type: 'select',
      label: 'Obsidian vault',
      description: vaultDescription,
      options: [noVault, ...Object.keys(labels)],
      experimental_optionLabels: { [noVault]: 'Choose a vault…', ...labels },
      default: noVault,
      experimental_schema: z.union([z.literal(noVault), vaultId]),
    },
    rulesFolder: {
      type: 'string',
      label: 'Rules folder',
      description: 'Path inside the vault containing the individual Inbox Zero rule notes.',
      default: '',
      experimental_schema: rulesFolder,
    },
    logFolder: {
      type: 'string',
      label: 'Decision log folder',
      description: 'Path to an existing folder inside that vault where Inbox Zero writes its dated logs.',
      default: '',
      experimental_schema: logFolder,
    },
    referenceFolder: { type: 'string', label: 'Reference notes folder', default: '',
      description: 'Optional folder in the selected vault where Inbox Zero checks for an exact note named in an email. Note content stays in BB.', experimental_schema: referenceFolder },
  });

  registerReview(bb, settings);
  registerFolderHistory(bb);

  async function readOrSave(changes: Partial<z.infer<typeof config>>, folderOnly = false) {
    const writing = Object.keys(changes).length > 0;
    if (changes.vaultId === '') changes = { ...changes, vaultId: noVault };
    try {
      const current = writing ? await settings.experimental_set(changes) : await settings.get();
      const selection = current.vaultId && current.vaultId !== noVault ? current.vaultId : null;
      const scope = selection ? vaultScope(selection) : null;
      const resolve = (path: string) => providerPath(scope?.root ?? '', path) || null;
      const folder = { logFolder: resolve(current.logFolder) };
      return JSON.stringify(folderOnly ? folder : {
        vaultId: scope?.vaultId ?? null,
        ...(scope?.root ? { selection, root: scope.root } : {}),
        rulesFolder: resolve(current.rulesFolder),
        ...(current.referenceFolder ? { referenceFolder: resolve(current.referenceFolder) } : {}),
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
    name: 'inbox_zero_list_vaults',
    description: 'List the connected Obsidian vaults offered in Inbox Zero Configuration.',
    parameters: z.object({}).strict(),
    async execute() {
      return JSON.stringify({ vaults, available, ...(legacy.length ? { legacy } : {}) });
    },
  });
  bb.agents.registerTool({
    name: 'inbox_zero_settings',
    description: 'Read the Obsidian connection ID and connection-relative folder paths for Obsidian tools. Set vaultId using a selection from inbox_zero_list_vaults. Folder inputs may be relative to that selection. To make a user-requested change, supply only the fields to update. An empty string clears the selected field.',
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

import { isRelativePath, providerPath, vaultChoices, vaultScope } from './vaults.ts';
import { registerFolderHistory } from './history.ts';
import { registerReview } from './review-registration.ts';
import { scoutConsentText } from './review-contract.ts';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { migrateFolders, noVault, previousSettings, refreshAfterStartup, upgradeKey, type Folders } from './vault-upgrade.ts';
const rulesFolder = z.string().max(1024).refine(
  path => path === '' || isRelativePath(path),
  'Enter the rules folder path relative to the vault.',
);
const logFolder = z.string().max(1024).refine(
  path => path === '' || isRelativePath(path),
  'Enter a folder path relative to your Obsidian vault, or leave this blank.',
);
const referenceFolder = logFolder;
const storedPaths = (folders: Partial<Folders>) => ({
  ...(folders.rulesFolder === undefined ? {} : { rulesPath: folders.rulesFolder }),
  ...(folders.logFolder === undefined ? {} : { logPath: folders.logFolder }),
  ...(folders.referenceFolder === undefined ? {} : { referencePath: folders.referenceFolder }),
});
export default async function inboxZero(bb: BbPluginApi) {
  const previous = await previousSettings(bb);
  if (!previous) return;
  let fallback = previous.vaultId;
  const { vaults, available } = await vaultChoices(bb, true);
  if (!available) refreshAfterStartup(bb);
  const lastKey = 'last-vault-selection';
  const last = await bb.storage.kv.get<string>(lastKey);
  const labels = Object.fromEntries(vaults.map(v => [v.vaultId, v.name]));
  if (last && last !== noVault && !Object.hasOwn(labels, last)) {
    labels[last] = 'Saved vault (currently unavailable)';
  }
  const hasPrevious = Boolean(previous.vaultId && previous.vaultId !== noVault);
  const needsChoice = hasPrevious && !migrateFolders(previous.vaultId, previous, vaults, available);
  const vaultDescription = !available
    ? 'Vaults could not be loaded. Check Obsidian settings, then reload Inbox Zero.'
    : needsChoice
      ? 'Your saved folders are still in use. To change your setup, choose a vault and review the folder paths below.'
    : vaults.length
      ? 'Choose the vault that holds your rules and logs.'
      : 'Connect a vault in Obsidian settings, then reload Inbox Zero.';
  const vaultId = z.string().refine(
    id => id === '' || Object.hasOwn(labels, id),
    'Choose a vault connected in Obsidian settings.',
  );
  const config = z.object({ vaultId, rulesFolder, logFolder, referenceFolder }).strict();
  const settings = bb.settings.define({
    claudeScouting: { type: 'boolean', label: 'Scout email with Anthropic Claude Code', description: scoutConsentText, default: false },
    vault: {
      type: 'select',
      label: 'Obsidian vault',
      description: vaultDescription,
      options: [noVault, ...Object.keys(labels)],
      experimental_optionLabels: { [noVault]: 'Choose a vault…', ...labels },
      // Absence distinguishes an existing setup from an explicitly cleared choice.
      experimental_schema: z.union([z.literal(noVault), vaultId]),
    },
    rulesPath: {
      type: 'string',
      label: 'Rules folder',
      description: 'Path inside the vault containing the individual Inbox Zero rule notes.',
      experimental_schema: rulesFolder,
    },
    logPath: {
      type: 'string',
      label: 'Decision log folder',
      description: 'Path to an existing folder inside that vault where Inbox Zero writes its dated logs.',
      experimental_schema: logFolder,
    },
    referencePath: { type: 'string', label: 'Reference notes folder',
      description: 'Optional folder in the selected vault where Inbox Zero checks for an exact note named in an email. Note content stays in BB.', experimental_schema: referenceFolder },
  });

  // The new picker key and all three folders are persisted together. If a
  // restart interrupts cleanup, a stored picker value wins over the old one.
  const current = await settings.get();
  if (current.vault === undefined) {
    const folders = {
      rulesFolder: current.rulesPath ?? previous.rulesFolder,
      logFolder: current.logPath ?? previous.logFolder,
      referenceFolder: current.referencePath ?? previous.referenceFolder,
    };
    const migration = migrateFolders(previous.vaultId, folders, vaults, available);
    if (migration) {
      await settings.experimental_set({ vault: migration.vault, ...storedPaths(migration) });
    } else if ((current.rulesPath === undefined && folders.rulesFolder) ||
        (current.logPath === undefined && folders.logFolder) || (current.referencePath === undefined && folders.referenceFolder)) {
      // Keep unresolved destinations editable without touching the keys that a
      // previous plugin instance can still read during a hot upgrade.
      await settings.experimental_set(storedPaths(folders));
    }
  }
  const remember = async (vault: string | undefined) => {
    if (vault === undefined) return;
    await bb.storage.kv.set(lastKey, vault);
    if (fallback && fallback !== noVault) {
      await bb.storage.kv.set(upgradeKey, { vaultId: noVault });
      fallback = noVault;
    }
  };
  await remember((await settings.get()).vault);
  settings.onChange((next, prev) => {
    if (next.vault !== prev.vault) void remember(next.vault).catch(() => bb.log.warn('Inbox Zero saved vault unavailable'));
  });
  function destinations(current: Awaited<ReturnType<typeof settings.get>>) {
    const selection = current.vault ?? fallback;
    const scope = selection && selection !== noVault ? vaultScope(selection) : null;
    const path = (value: string) => current.vault === undefined ? providerPath(scope?.root ?? '', value)
      : scope?.root && value ? scope.root + '/' + value : value;
    return { selection, scope, rulesFolder: path(current.rulesPath ?? ''), logFolder: path(current.logPath ?? ''),
      referenceFolder: path(current.referencePath ?? '') };
  }
  registerReview(bb, { ...settings, async get() {
    const prefs = await settings.get();
    const target = destinations(prefs);
    return { ...prefs, vaultId: target.selection, referenceFolder: target.referenceFolder };
  } });
  registerFolderHistory(bb);

  async function readOrSave(changes: Partial<z.infer<typeof config>>, folderOnly = false) {
    const writing = Object.keys(changes).length > 0;
    if (changes.vaultId === '') changes = { ...changes, vaultId: noVault };
    try {
      const { vaultId: vault, ...folders } = changes;
      // Agent reads use provider paths. Accept those same paths on write.
      const before = await settings.get();
      const chosen = vault ?? before.vault;
      if (chosen && chosen !== noVault) {
        const { root } = vaultScope(chosen);
        for (const key of ['rulesFolder', 'logFolder', 'referenceFolder'] as const) {
          const value = folders[key];
          if (root && value?.startsWith(root + '/')) folders[key] = value.slice(root.length + 1);
        }
      }
      const current = writing ? await settings.experimental_set({ ...storedPaths(folders), ...(vault === undefined ? {} : { vault }) }) : before;
      const { selection, scope, rulesFolder, referenceFolder, logFolder } = destinations(current);
      const folder = { logFolder: logFolder || null };
      return JSON.stringify(folderOnly ? folder : {
        vaultId: scope?.vaultId ?? null,
        ...(scope?.root ? { selection, root: scope.root } : {}),
        rulesFolder: rulesFolder || null,
        ...(referenceFolder ? { referenceFolder } : {}),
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
      return JSON.stringify({ vaults, available });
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

import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { GtdError } from '../core/model.ts';
import { ObsidianBackend, relativeFolder, rememberedVaults, vaultOptions, vaultSelectionSchema } from './obsidian.ts';

/** GTD's settings, with the vaults the Obsidian plugin offers as the Vault setting's choices. */
export async function gtdSettings(bb: BbPluginApi) {
  let choices: Awaited<ReturnType<typeof vaultOptions>> = { vaults: [], incomplete: true };
  try { choices = await vaultOptions(bb.sdk); } catch { bb.log.warn('GTD sources source_unavailable'); }
  // Keep the saved select value available during a discovery outage.
  choices = await rememberedVaults(bb.storage.kv, choices, () => bb.log.warn('GTD sources unknown'));
  const labels = Object.fromEntries(choices.vaults.map(v => [v.selection, choices.vaults.filter(other => other.name === v.name).length > 1 ? `${v.name} — ${v.id}/${v.root}` : v.name]));
  const settings = bb.settings.define({
    backend: { type: 'select', label: 'Backend', description: 'Read projects and Areas from your vault. First connect your vault in Obsidian settings.', options: ['obsidian'], experimental_optionLabels: { obsidian: 'Obsidian' }, default: 'obsidian' },
    vaultId: { type: 'select', label: 'Vault', description: choices.incomplete ? 'Vault discovery is unavailable or incomplete. Check Obsidian, then reload GTD to refresh this list. Existing settings are kept.' : 'Choose an Obsidian vault. After connecting another source, reload GTD to refresh this list.', options: ['__none__', ...choices.vaults.map(v => v.selection)], experimental_optionLabels: { '__none__': 'Choose a vault…', ...labels }, default: '__none__', experimental_schema: z.union([z.literal('__none__'), vaultSelectionSchema]) },
    areasFolder: { type: 'string', label: 'Areas folder', description: 'Relative to the vault, such as Areas. Immediate root notes and Area-named folders are Areas; matching note/folder pairs are one Area. Nested notes are supporting material. No status-container semantics apply.', default: 'Areas', experimental_schema: relativeFolder },
    projectsFolder: { type: 'string', label: 'Projects folder', description: 'Relative to the vault, such as Projects. Each project needs a Markdown note directly in this folder or in Active, Deferred, Someday or Done. A folder with the same name can hold supporting files.', default: 'Projects', experimental_schema: relativeFolder },
    automaticReactivation: { type: 'boolean', label: 'Automatically reactivate deferred projects', description: 'Move due projects and their supporting folders to Active, with their links and conversations. Checks daily after midnight Pacific and when GTD starts.', default: false },
    gravatarEnabled: { type: 'boolean', label: 'Include Gravatar in photo search', description: 'On request, search by a SHA-256 hash of the email saved in the People note.', default: true },
    braveImageKey: { type: 'string', label: 'Brave Image Search API key', description: 'Optional. Enables photo search by name and public organization. Use a key with Image Search access.', secret: true },
  });
  return { settings, choices };
}
export type Settings = Awaited<ReturnType<typeof gtdSettings>>['settings'];
export type Config = Awaited<ReturnType<Settings['get']>>;

/** The vault and folders the settings name. */
export const scopeFor = (config: Config) => {
  const [vaultId, ...path] = config.vaultId.split('/');
  return { vaultId, root: path.join('/'), folder: config.projectsFolder, areasFolder: config.areasFolder };
};

/** The configured source, checked, and one Obsidian backend per configuration, dropped when the settings change. */
export function sourceSelection(settings: Settings, sdk: BbPluginApi['sdk']) {
  const backends = new Map<string, ObsidianBackend>();
  let sourceSettings: string | undefined;
  const invalidate = () => { for (const backend of backends.values()) backend.invalidate(); };
  const configured = async (folder: 'projectsFolder' | 'areasFolder', includeAreas = false) => {
    const config = await settings.get();
    const key = JSON.stringify([config.backend, config.vaultId, config.projectsFolder, config.areasFolder, config.automaticReactivation]);
    if (sourceSettings !== key) { invalidate(); backends.clear(); sourceSettings = key; }
    if (!config.vaultId || config.vaultId === '__none__') throw new GtdError('unconfigured');
    if (config.backend !== 'obsidian' || !vaultSelectionSchema.safeParse(config.vaultId).success || !relativeFolder.safeParse(config[folder]).success ||
        (includeAreas && !relativeFolder.safeParse(config.areasFolder).success)) throw new GtdError('invalid_configuration');
    return { config, key };
  };
  const backendFor = ({ config, key }: Awaited<ReturnType<typeof configured>>) => {
    let backend = backends.get(key);
    if (!backend) {
      backend = new ObsidianBackend(sdk, scopeFor(config));
      backends.set(key, backend);
    }
    return backend;
  };
  return { configured, backendFor, invalidate };
}
export type SourceSelection = ReturnType<typeof sourceSelection>;

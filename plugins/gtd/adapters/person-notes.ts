import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { obsidianNoteHref } from '../app-routes.ts';
import { isPersonNotePath } from '../core/relationships.ts';
import { avatarSaved, bioSaved } from '../person-contract.ts';
import { ObsidianBackend, relativeFolder, vaultRpc } from './obsidian.ts';
import { scopeFor, type Config } from './settings.ts';

/** People notes in Obsidian, in the vault the settings name, as commands read them. */
export function personNotes(sdk: BbPluginApi['sdk']) {
  const backend = (config: Config) => new ObsidianBackend(sdk, scopeFor(config));
  return {
    /** The note's profile, with the email and links a command may search with. */
    read: (config: Config, path: string, signal: AbortSignal) => backend(config).readPerson(path, signal, true),
    /** The note's profile now, as GTD copies it. */
    profile: (config: Config, path: string, signal: AbortSignal) => backend(config).readProfile(path, signal),
    /** Obsidian's receipt for a photo save, checked against the contract; throws when it cannot be read. */
    saveAvatar: async (input: { vaultId: string; root: string; path: string; operationId: string; attachmentOperationId: string; expectedHash: string;
      base64: string; source?: string }, signal: AbortSignal) => avatarSaved.parse(await vaultRpc(sdk, 'savePersonAvatar', input, signal)),
    /** Obsidian's receipt for a bio save, checked against the contract; throws when it cannot be read. */
    saveBio: async (input: { vaultId: string; root: string; path: string; expectedHash: string; operationId: string; bio: string }, signal: AbortSignal) =>
      bioSaved.parse(await vaultRpc(sdk, 'savePersonBio', input, signal)),
  };
}

/**
 * The note a command reads or writes, in the configured vault: a note directly in its People folder, named by a safe
 * relative path. None for another source or any other path.
 */
export function personNoteTarget(vaultSelection: string | undefined, source: string, note: string) {
  const [vaultId, ...path] = (vaultSelection ?? '').split('/');
  const root = path.join('/');
  if (source !== vaultId || !relativeFolder.safeParse(note).success || !isPersonNotePath(note, posix.join(root, 'People'))) return undefined;
  return { vaultId, root, path: note };
}

/** A note's link in Obsidian, when the configured vault is one of the vaults Obsidian offers; otherwise none. */
export function obsidianNoteLink(vaults: { selection: string; name: string; root: string }[], selection: string | undefined, path: string) {
  const location = vaults.find(vault => vault.selection === selection);
  return location && obsidianNoteHref(path, { vault: location.name, root: location.root });
}

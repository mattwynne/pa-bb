import { posix } from 'node:path';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { obsidianNoteHref } from '../app-routes.ts';
import { isPersonNotePath } from '../core/relationships.ts';
import type { PersonEntry } from '../application/people.ts';
import { avatarSaved, bioSaved } from '../person-contract.ts';
import { ObsidianBackend, relativeFolder, vaultRpc } from './obsidian.ts';
import { scopeFor, type Config } from './settings.ts';
import { withinLimit } from './time-limit.ts';

/**
 * A command's read of a People note has 15 seconds and a role change's People listing 30. A save has 45, above Obsidian's
 * worst case of two writes each waiting up to 16 seconds for the vault; after that GTD answers it uncertain without
 * cancelling it, and the next People check shows whether it landed.
 */
const readLimit = 15_000, saveLimit = 45_000, listLimit = 30_000;

/** People notes in Obsidian, in the vault the settings name, as commands read them; each command's call within its own limit. */
export function personNotes(sdk: BbPluginApi['sdk'], log: Pick<BbPluginApi['log'], 'warn'>) {
  const backend = (config: Config) => new ObsidianBackend(sdk, scopeFor(config));
  return {
    /** The note's profile, with the email and links a command may search with. */
    read: (config: Config, path: string, signal: AbortSignal) => withinLimit(log, { service: 'obsidian', operation: 'readPerson', ms: readLimit },
      signal, limited => backend(config).readPerson(path, limited, true)),
    /** The note's profile now, as GTD copies it. */
    profile: (config: Config, path: string, signal: AbortSignal) => backend(config).readProfile(path, signal),
    /** Obsidian's receipt for a photo save, checked against the contract; throws when it cannot be read. */
    saveAvatar: async (input: { vaultId: string; root: string; path: string; operationId: string; attachmentOperationId: string; expectedHash: string;
      base64: string; source?: string }, signal: AbortSignal) => avatarSaved.parse(await withinLimit(log,
      { service: 'obsidian', operation: 'savePersonAvatar', ms: saveLimit, cancels: false }, signal, limited => vaultRpc(sdk, 'savePersonAvatar', input, limited))),
    /** Obsidian's receipt for a bio save, checked against the contract; throws when it cannot be read. */
    saveBio: async (input: { vaultId: string; root: string; path: string; expectedHash: string; operationId: string; bio: string }, signal: AbortSignal) =>
      bioSaved.parse(await withinLimit(log, { service: 'obsidian', operation: 'savePersonBio', ms: saveLimit, cancels: false }, signal,
        limited => vaultRpc(sdk, 'savePersonBio', input, limited))),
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

/**
 * The notes in the People folder now, from the configured vault, with the key of the settings they were listed under;
 * and that key now, so a listing made under settings that have since changed can be refused.
 */
export function peopleFolderNotes<S extends { key: string }>({ configured, backendFor, log }: { configured(folder: 'projectsFolder'): Promise<S>;
  backendFor(selection: S): { readPeople(signal: AbortSignal): Promise<{ complete: boolean; notes: PersonEntry[] }> };
  log: Pick<BbPluginApi['log'], 'warn'> }) {
  return {
    /** Within 30 seconds of its own. */
    list: async (signal: AbortSignal) => {
      const selection = await configured('projectsFolder');
      const directory = await withinLimit(log, { service: 'obsidian', operation: 'vaultInventory', ms: listLimit }, signal,
        limited => backendFor(selection).readPeople(limited));
      return { key: selection.key, complete: directory.complete, notes: directory.notes };
    },
    key: async () => (await configured('projectsFolder')).key,
  };
}

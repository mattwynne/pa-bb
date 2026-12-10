import { posix } from 'node:path';
import { obsidianNoteHref } from '../app-routes.ts';
import { isPersonNotePath } from '../core/relationships.ts';
import { relativeFolder } from './obsidian.ts';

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

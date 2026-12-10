import { obsidianNoteHref } from '../app-routes.ts';

/** A note's link in Obsidian, when the configured vault is one of the vaults Obsidian offers; otherwise none. */
export function obsidianNoteLink(vaults: { selection: string; name: string; root: string }[], selection: string | undefined, path: string) {
  const location = vaults.find(vault => vault.selection === selection);
  return location && obsidianNoteHref(path, { vault: location.name, root: location.root });
}

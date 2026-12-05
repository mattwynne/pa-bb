import { z } from 'zod';
import { noVault, vaultSelectionSchema } from './policy-vaults.ts';

export type PolicyNoteReference = { vaultId: string; path: string };

function reference(value: string): PolicyNoteReference | null {
  if (!value) return null;
  const slash = value.indexOf('/'), vaultId = value.slice(0, slash), path = value.slice(slash + 1);
  if (slash < 1 || !/^[A-Za-z0-9-]{1,64}$/.test(vaultId) || path.length > 1024
    || /[\\\x00-\x1f\x7f]/.test(path) || !/\.md$/i.test(path)
    || path.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return { vaultId, path };
}

export const policyNoteSchema = z.string().trim().max(1089).refine(value => !value || reference(value) !== null,
  'Use the Obsidian connection ID followed by / and the exact mirror-relative Markdown path, including any vault root; leave blank to clear.');

export function policyNoteSetting(value: string) {
  const note = policyNoteSchema.parse(value);
  return { note, reference: reference(note), noteAccess: 'not_checked' as const };
}

export const policyPathSchema = z.string().trim().max(1024).refine(value => !value || reference(`x/${value}`) !== null,
  'Use a Markdown note path inside the selected vault, without its name, ID or root prefix; leave blank to disable the reference.');
export const policyInput = z.object({ note: policyNoteSchema.optional(), vault: vaultSelectionSchema.optional(), path: policyPathSchema.optional() }).strict()
  .refine(value => value.note === undefined || (value.vault === undefined && value.path === undefined), 'Supply either a legacy note address or vault and path, not both.')
  .refine(value => (value.vault === undefined) === (value.path === undefined), 'Supply vault and path together.');

export function selectedPolicy(noteValue: string, vaultValue: string, legacyNote: string) {
  const raw = noteValue.trim();
  const vault = vaultValue === noVault ? null : vaultSelectionSchema.parse(vaultValue);
  if (!vault && raw && raw === legacyNote) return { ...policyNoteSetting(raw), vault: null, path: null, configuration: 'legacy_reference' as const };
  const path = policyPathSchema.parse(raw);
  if (!vault) return { ...policyNoteSetting(''), vault: null, path, configuration: path ? 'choose_vault' as const : 'no_note' as const };
  if (!path) return { ...policyNoteSetting(''), vault, path, configuration: 'no_note' as const };
  // A legacy full address must not accidentally be interpreted as a relative
  // path after a user picks a different vault. Require the path to be replaced.
  if (path === legacyNote) throw new Error('Replace the legacy address with a path inside the selected vault.');
  return { ...policyNoteSetting(`${vault}/${path}`), vault, path, configuration: 'configured' as const };
}

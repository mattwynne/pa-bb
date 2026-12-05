import { z } from 'zod';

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

import { createHash } from 'node:crypto';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { posix } from 'node:path';
import { z } from 'zod';

export type RulesLocation = { vaultId: string; rulesFolder: string };
export type NoteLocation = { vaultId: string; path: string };
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const noteRead = z.object({ text: z.string().max(64_000), hash });
const writeReceipt = z.object({ operationId: z.uuid(), outcome: z.enum(['saved_locally_pending_sync', 'not_saved', 'uncertain']) });
const rootListing = z.object({ incomplete: z.boolean(), folders: z.array(z.string()) });
const listing = z.object({ incomplete: z.boolean(), entries: z.array(z.object({
  name: z.string(), kind: z.enum(['directory', 'markdown']),
})) });
export const fingerprint = (text: string) => createHash('sha256').update(text).digest('hex');

export function coachingNotes(bb: BbPluginApi, lifetime: AbortSignal) {
  const rpc = async <T extends z.ZodType>(method: string, input: Record<string, string | string[]>, outputSchema: T) =>
    outputSchema.parse(await bb.sdk.plugins.callRpc({ pluginId: 'obsidian', method, input, outputSchema,
      signal: AbortSignal.any([lifetime, AbortSignal.timeout(10_000)]) }));

  async function location({ vaultId, rulesFolder }: RulesLocation) {
    const root = posix.dirname(rulesFolder) === '.' ? '' : posix.dirname(rulesFolder);
    const improvements = posix.join(root, 'Improvements');
    if (!root) {
      // listChildren requires a nonempty connection-relative folder.
      const result = await rpc('vaultInventory', { vaultId, root, fields: [] }, rootListing);
      if (result.incomplete || !result.folders.includes(rulesFolder)) throw new Error('incomplete');
      return { vaultId, directory: result.folders.includes(improvements) ? improvements : root };
    }
    const result = await rpc('listChildren', { vaultId, folder: root }, listing);
    const has = (name: string) => result.entries.some(entry => entry.kind === 'directory' && entry.name === name);
    if (result.incomplete || !has(posix.basename(rulesFolder))) throw new Error('incomplete');
    return { vaultId, directory: has('Improvements') ? improvements : root };
  }

  const read = (target: NoteLocation) => rpc('inboxZeroReadNote', target, noteRead);
  const create = (target: NoteLocation, operationId: string, text: string) =>
    rpc('createNote', { ...target, operationId, text }, writeReceipt);
  const append = (target: NoteLocation, expectedHash: string, operationId: string, text: string) =>
    rpc('inboxZeroAppendDecision', { ...target, expectedHash, operationId, text }, writeReceipt);
  return { location, read, create, append };
}

// Single-line private prose cannot introduce headings, HTML, links, or hidden instructions.
export function noteProse(text: string) {
  return text.trim().replace(/\s+/gu, ' ').replace(/[\\<>&[\]`*_~]/g, character => '\\' + character);
}

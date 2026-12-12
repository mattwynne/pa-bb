import { experimental_PluginRpcCallError } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { openActions } from '../core/actions.ts';
import { digest } from '../core/digest.ts';
import { noteEvidence } from './obsidian.ts';
import { Hold } from './owner-holds.ts';
import { sameIdentity, type Binding, type Registry } from './project-action-registry.ts';
import type { ObsidianCall, VaultAccess } from './vault-access.ts';

/**
 * Obsidian's reads of one owner's note: its version with its TODO section, its identity, its first open task, and the
 * receipt of a save GTD made to it. A checked read also confirms the selected folder and Obsidian's grant around it.
 */

const hash = noteEvidence.shape.hash;
/** A note's version and properties with its TODO section, as Obsidian reports it. */
export const noteSnapshot = noteEvidence.extend({ section: z.string().max(16000), sectionMissing: z.literal(true).optional(),
  sectionNewline: z.enum(['\n', '\r\n']).optional(),
}).refine(note => !note.sectionMissing || note.section === '' && note.sectionNewline !== undefined);
export type NoteSnapshot = z.infer<typeof noteSnapshot>;
/** A note's TODO section as the minute's look and its deliveries compare it: one digest of its text, newline and absence. */
export const sectionDigest = (note: NoteSnapshot) => digest([note.section, note.sectionNewline, note.sectionMissing]);
/** Whether a note's TODO section is the one GTD last read or wrote. */
export const sectionAsRead = (row: Pick<Registry, 'baseline'>, note: NoteSnapshot) => note.section === row.baseline.text &&
  note.sectionNewline === row.baseline.newline && note.sectionMissing === row.baseline.missing;
/** GTD's check of Obsidian's answer to `readSectionTask`. */
export const sectionTask = z.object({ text: z.string().max(16000).nullable() });
export const receiptEvidence = z.strictObject({ outcome: noteEvidence.shape.receipt.unwrap(), hash, previousHash: hash.nullable() });

export function ownerNotes({ rpc, access }: { rpc: ObsidianCall; access: Pick<VaultAccess, 'scope' | 'directory'> }) {
  const noteInput = ({ source, path }: Pick<Binding, 'source' | 'path'>) =>
    ({ vaultId: source, path, requireUnconflicted: true, reportMissing: true });
  async function snapshot(binding: Pick<Binding, 'source' | 'path'>, signal: AbortSignal) {
    const input = { ...noteInput(binding), requiredSection: 'TODO' };
    const evidence = await rpc('noteEvidence', { ...input, allowMissingSection: true }, signal).catch(error => {
      // Older Obsidian rejects the opt-in field. Its strict requiredSection
      // proof still works for existing headings.
      if (!(error instanceof experimental_PluginRpcCallError) || error.code !== 'invalid_input') throw error;
      return rpc('noteEvidence', input, signal);
    });
    if (evidence === null) throw new Hold('binding');
    return noteSnapshot.parse(evidence);
  }
  async function checkedNote<T extends { properties: Record<string, unknown> }>(
    binding: Registry, signal: AbortSignal, read: () => Promise<T>) {
    await access.scope(binding);
    await access.directory(binding, signal);
    const note = await read();
    if (!sameIdentity(binding, note.properties)) throw new Hold('binding');
    await access.scope(binding);
    return note;
  }
  const checkedSnapshot = (binding: Registry, signal: AbortSignal) =>
    checkedNote(binding, signal, () => snapshot(binding, signal));
  async function readIdentity(binding: Binding, signal: AbortSignal) {
    const evidence = await rpc('noteEvidence', noteInput(binding), signal);
    if (evidence === null) throw new Hold('binding');
    const note = noteEvidence.parse(evidence);
    if (!sameIdentity(binding, note.properties)) throw new Hold('binding');
    return note;
  }
  const checkedIdentity = (binding: Registry, signal: AbortSignal) =>
    checkedNote(binding, signal, () => readIdentity(binding, signal));
  async function verifyNext(binding: Binding, note: NoteSnapshot, signal: AbortSignal) {
    const { text } = sectionTask.parse(await rpc('readSectionTask',
      { vaultId: binding.source, path: binding.path, heading: 'TODO' }, signal));
    // The provider reads the first open item for a section. Area browsing
    // applies its existing rule for which items count as Next Actions.
    if ((openActions(note.section, 'project').find(row => row.next)?.text ?? null) !== text) throw new Hold('first_task');
  }
  const readReceipt = async (row: Binding, operationId: string, signal: AbortSignal) =>
    receiptEvidence.nullable().parse(await rpc('noteSaveReceipt',
      { vaultId: row.source, path: row.path, operationId }, signal));
  return { snapshot, checkedSnapshot, checkedIdentity, verifyNext, readReceipt };
}
export type OwnerNotes = ReturnType<typeof ownerNotes>;

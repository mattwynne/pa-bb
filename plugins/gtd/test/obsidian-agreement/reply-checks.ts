import type { z } from 'zod';
import { inventorySchema, noteEvidence, noteVersionReply, personEvidence, vaultLocationsReply } from '../../adapters/obsidian.ts';
import { areaGuardEvidence, guardEvidence } from '../../adapters/owner-inventory.ts';
import { noteSnapshot, receiptEvidence, sectionTask } from '../../adapters/owner-notes.ts';
import { checkedSectionEvidence, folderReply, moveReply, replyWithReason } from '../../adapters/project-obsidian.ts';
import { folderCounter } from '../../adapters/todo-minute.ts';
import { scopeEvidence } from '../../adapters/vault-access.ts';
import { noteSection, sectionSaveResult } from '../../contract.ts';
import { avatarSaved, bioSaved } from '../../person-contract.ts';

/**
 * GTD's own checks of the Obsidian plugin's answer to each call it makes, by the call's input, as each caller applies
 * them (Plan 071): imported from GTD's code, never copied. A missing note's `null` evidence is read before any check.
 */
export function replyChecks(method: string, input: any): Record<string, z.ZodType> | undefined {
  switch (method) {
    case 'noteEvidence':
      // The TODO snapshot (owner-notes), a projected section (project-obsidian), a checked read (project-obsidian and
      // owner-notes), and a version read (todo-minute, and the People notes' version in obsidian.ts).
      if (input?.requiredSection === 'TODO') return { noteSnapshot };
      if (input?.requiredSection) return { checkedSectionEvidence };
      return input?.requireUnconflicted ? { noteEvidence } : { noteEvidence, noteVersionReply };
    case 'noteSaveReceipt': return { 'receiptEvidence.nullable()': receiptEvidence.nullable() };
    case 'readNoteSection': return { noteSection };
    case 'readSectionTask': return { sectionTask };
    // A projected section keeps the TODO section as it is; the TODO section's own write is checked strictly.
    case 'writeNoteSection': return input?.preserveTodo ? { replyWithReason } : { sectionSaveResult };
    case 'replayLocalMutation': return { sectionSaveResult };
    case 'createNote': return { replyWithReason };
    case 'createFolder': return { folderReply };
    case 'movePath': case 'writeProperties': return { moveReply };
    case 'savePersonBio': return { bioSaved };
    case 'savePersonAvatar': return { avatarSaved };
    case 'readPerson': return { personEvidence };
    case 'vaultInventory': return { inventorySchema };
    case 'inventoryRevision': return { folderCounter };
    case 'gtdOwnershipScope': return { scopeEvidence };
    case 'gtdOwnershipEvidence': return input?.requireAreaIdentityExclusions ? { areaGuardEvidence } : { guardEvidence };
    case 'vaultLocations': return { vaultLocationsReply };
    default: return undefined;
  }
}

/** Each check that refuses an answer, by name, with the fields it refused. None when the call's answer is a missing note. */
export function refusals(method: string, input: unknown, value: unknown) {
  const checks = replyChecks(method, input);
  if (!checks) return [`GTD has no check for ${method}`];
  if (method === 'noteEvidence' && value === null) return [];
  return Object.entries(checks).flatMap(([name, check]) => {
    const parsed = check.safeParse(value);
    return parsed.success ? [] : [`${name} refuses ${parsed.error.issues.map(issue => issue.path.join('.') || '(answer)').join(', ')}`];
  });
}

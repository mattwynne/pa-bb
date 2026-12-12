import { noteConflict } from './obsidian.ts';
import type { HoldReason } from './project-action-registry.ts';
import { TodoSectionError } from './todo-section.ts';

/**
 * Why GTD holds a Project's or Area's Action owner: the error that names the hold, and how any failure while GTD reads or
 * writes the owner's note becomes a hold reason. Shared by every part of the owner sync.
 */
export class Hold extends Error { constructor(readonly reason: HoldReason) { super(reason); } }
/**
 * The note changed between the minute's look and GTD's read of it, or its TODO section has not settled: left, with no
 * hold, for the next look.
 */
export class Later extends Error { constructor(readonly generation: string) { super('later'); } }
export function reason(error: unknown): HoldReason {
  if (error instanceof Hold) return error.reason;
  if (error instanceof TodoSectionError) return error.reason === 'gtd_fault' ? 'gtd_fault' : 'section';
  return noteConflict(error) ? 'conflict' : 'unavailable';
}

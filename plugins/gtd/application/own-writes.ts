/**
 * Which owners GTD writes its own Action changes to at the minute's look, ahead of the rotation, and when it tries again
 * (Plan 062). Owners wait in the order GTD first found each one waiting; up to `ownWriteLimit` whose notes can be written
 * are taken each look. A write that met a note changing, or no answer, is tried once more at the next look; any other
 * failure, or a second in a row, waits until what GTD holds for the owner differs. No I/O and no clock: the caller says
 * which owners have changes still to write, and what GTD holds for each as a key. A fresh object knows nothing: after a
 * reload every owner waiting is checked again at the first look.
 */

/** How many owners' notes the minute writes GTD's own Action changes to ahead of the rotation. */
export const ownWriteLimit = 8;
/** Holds that do not stop GTD writing its own change at the next look: a note that changed while GTD wrote it, or no answer. */
export const retriedHolds = new Set<string>(['observation', 'unavailable']);

export function ownWrites() {
  /** Owners with Action changes GTD has still to write to their note, in the order GTD first found each waiting. */
  const unwritten = new Set<string>();
  /** What GTD held for an owner when writing its change at the look could not succeed: not tried again until it differs. */
  const tried = new Map<string, string>();
  /** Owners whose write at the last look met a note that changed or did not answer: tried once more, then left. */
  const retry = new Set<string>();
  return {
    /**
     * The owners with changes still to write, as GTD's records list them now, oldest first. An owner no longer waiting
     * is forgotten, with its tries.
     */
    waiting(undelivered: readonly string[]) {
      const now = new Set(undelivered);
      for (const generation of unwritten) if (!now.has(generation)) {
        unwritten.delete(generation);
        tried.delete(generation);
        retry.delete(generation);
      }
      for (const generation of now) unwritten.add(generation);
      return [...unwritten];
    },
    /**
     * Whether this look may try to write an owner GTD keeps the Actions of. Not while its identity is held, nor while it
     * is held for a reason other than those retried, nor while its note settles or waits to be read (that read writes
     * GTD's change with the owner's edit), nor while GTD holds what it held when the last try could not succeed.
     */
    mayWrite(owner: { generation: string; identityHeld: boolean; hold?: string; settling: boolean }, key: () => string) {
      return !owner.identityHeld && (!owner.hold || retriedHolds.has(owner.hold)) && !owner.settling && tried.get(owner.generation) !== key();
    },
    /** Whether the look has taken as many owners to write as it may. */
    full(picked: ReadonlyMap<string, string>) { return picked.size >= ownWriteLimit; },
    /**
     * The look checked an owner's note: the version to write to, null when the note has gone or Obsidian declines to show
     * it (tried, so not again until GTD's record differs), or undefined when its TODO section changed and now settles.
     */
    found(picked: Map<string, string>, generation: string, version: string | null | undefined, key: () => string) {
      if (version === null) tried.set(generation, key());
      else if (version !== undefined && picked.size < ownWriteLimit) picked.set(generation, version);
    },
    /**
     * After the minute's batch, for one owner it took to write. Written: its retry is cleared. Not reached, or left for
     * the next look because the note changed after the look checked it: nothing. A note that changed while GTD wrote it,
     * or did not answer, is tried once more; any other reason, or a second failure, waits for GTD's record to differ.
     */
    afterWrite(generation: string, outcome: { written: boolean; reached: boolean; hold?: string }, key: () => string) {
      if (outcome.written) return void retry.delete(generation);
      if (!outcome.reached) return;
      if (outcome.hold && retriedHolds.has(outcome.hold) && !retry.has(generation)) retry.add(generation);
      else { tried.set(generation, key()); retry.delete(generation); }
    },
  };
}
export type OwnWrites = ReturnType<typeof ownWrites>;

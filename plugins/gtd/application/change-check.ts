/**
 * When the minute checks every owner note's version (Plan 061). Obsidian's count of changes under the Projects and Areas
 * folders only says whether to look: when it has moved since the last complete check began, is null or was never read,
 * the minute compares each note's version with the one GTD last read, a page of `sweepLimit` notes at a time, and a
 * longer check continues the next minute. No I/O and no clock: the caller reads the counter and the notes, and logs the
 * events this returns. A fresh object knows nothing, so the first look after a start checks every note.
 */

/** How many owner notes' versions the minute's check compares at most; a longer check continues the next minute. */
export const sweepLimit = 200;
/** Minutes without a counter before GTD says, once, that it is unavailable. */
export const counterPatience = 3;
/** How long the folder counter, and each minute's check, may take before GTD moves on. */
export const counterTime = 5_000;
export const sweepTime = 10_000;

export type CounterEvent = { level: 'info' | 'warn'; outcome: 'available' | 'unanswered' | 'unavailable' };
export type CheckEvent = { level: 'info' | 'warn'; outcome: 'failed' | 'recovered' };

export function changeCheck() {
  /** The counter when the last complete check began, while nothing in it failed. */
  let checkedAt: string | undefined;
  let check: { counter: string | null; offset: number; failed: boolean } | undefined;
  let misses = 0, unavailable = false, reported = false, failing = false;
  return {
    /** The minute's counter, or null when Obsidian could not say: what to log about it. */
    counterSeen(counter: string | null) {
      const events: CounterEvent[] = [];
      if (!reported) events.push({ level: 'info', outcome: counter === null ? 'unanswered' : 'available' });
      else if (counter !== null && unavailable) events.push({ level: 'info', outcome: 'available' });
      reported = true;
      misses = counter === null ? misses + 1 : 0;
      if (misses === counterPatience) events.push({ level: 'warn', outcome: 'unavailable' });
      unavailable = misses >= counterPatience;
      return events;
    },
    /**
     * Whether this minute checks versions, given its counter: the place in GTD's owner list where this minute's page of
     * the check starts, or undefined for a quiet minute. A check under way always continues.
     */
    due(counter: string | null) {
      if (!check && counter !== null && counter === checkedAt) return undefined;
      check ??= { counter, offset: 0, failed: false };
      return check.offset;
    },
    /** A note in this minute's page went unanswered: the check cannot be counted as complete. */
    failed() { if (check) check.failed = true; },
    /**
     * This minute compared `done` of the `limit` notes it took from a page of `pageLength` (one more than `sweepLimit`
     * when more follow). Moves the check on, or ends it; what to log when it starts or stops failing.
     */
    paged(done: number, limit: number, pageLength: number): CheckEvent | undefined {
      if (!check) return undefined;
      if (done < limit) { check.offset += done; return undefined; }
      if (pageLength > sweepLimit) { check.offset += sweepLimit; return undefined; }
      const ended = check;
      checkedAt = ended.failed || ended.counter === null ? undefined : ended.counter;
      check = undefined;
      const changed = ended.failed !== failing;
      failing = ended.failed;
      return changed ? { level: ended.failed ? 'warn' : 'info', outcome: ended.failed ? 'failed' : 'recovered' } : undefined;
    },
  };
}
export type ChangeCheck = ReturnType<typeof changeCheck>;

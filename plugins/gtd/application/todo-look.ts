/**
 * What the minute's look remembers of each owner note, and what it decides from a note's version and its TODO section
 * (Plans 061 and 062). A changed TODO section waits until a later look, at least `settleTime` on, finds the same section,
 * so an edit part-way through, such as a line cut and not yet pasted, is not taken in; a further change starts the wait
 * again, and typing elsewhere in the note does not. Only then is the note queued to be read. No I/O and no clock: the
 * caller reads Obsidian, digests the section and passes `now`. Owners are generations; a section is its digest. A fresh
 * object knows nothing: after a reload every note is compared once again.
 */

/** How long a changed TODO section must stay the same, across two looks, before the minute's look takes it in. */
export const settleTime = 45_000;

/**
 * The holds a settled note's read may meet once the delivery has read the note, for which it is read again at the next
 * look, once. 'observation': the note changed while GTD read it, or GTD's write to it was refused because it changed,
 * or a note GTD does not keep differs from GTD's Actions with no request waiting, which another read does not clear.
 * 'unavailable': Obsidian did not answer, or anything else failed. 'receipt': a save's outcome was not yet certain. The
 * once-only bound keeps a hold another read does not clear to one wasted read per settled edit. Every other hold waits
 * for the rotation or for the owner's next change to the TODO section (Plan 061), as does an incomplete listing, which
 * reading the note again does not clear. GTD's own writes have their own set (own-writes.ts) without 'receipt': a save
 * whose outcome is uncertain is settled at a read, from its receipt or by replaying that same save, not by a new write.
 */
export const readAgainHolds: ReadonlySet<string> = new Set(['observation', 'unavailable', 'receipt']);

/** An owner as the look needs it: whether it is held, and the version of its note GTD last read or wrote. */
export type LookOwner = { generation: string; held: boolean; record: string };
/**
 * Whether a read may take in the TODO section it found, which differs from the one GTD last read or wrote (Plan 068):
 * asked by each read in the minute's batch and by a projection's rebind, with the note's version and section digest.
 */
export type SettledCheck = (owner: { generation: string; held: boolean }, version: string, section: string) => boolean;
type Settling = { version: string; section: string; look: number; at: number };
/** `unfollowed`: queued by `notFollowed` after Obsidian declined its version; a read it does not answer leaves it to the rotation. */
export type Queued = { version: string; section: string; unfollowed?: true };
/** What the look knew of a note before it read the note's TODO section. */
export type Prior = { waiting?: Queued; first?: Settling };

export function todoLook() {
  /** This process's count of looks. */
  let look = 0;
  /** Versions already looked at, by generation: GTD's own other writes, edits outside TODO, notes that held. */
  const examined = new Map<string, string>();
  /** Changed TODO sections seen once, waiting to be found the same at a later look, with the look and time that saw them. */
  const settling = new Map<string, Settling>();
  /** Changed notes that settled and wait to be read, in the order found, with the version and its TODO section's digest. */
  const queued = new Map<string, Queued>();
  /** The TODO section a held note had when GTD last read it for a change, by generation. */
  const held = new Map<string, string>();
  /** A version whose TODO section was compared and found as GTD last read or wrote it, with that record, by generation. */
  const matched = new Map<string, { version: string; record: string }>();
  /** Settled notes queued again after a read met a hold in `readAgainHolds`: each is read again once, then left. */
  const retried = new Set<string>();

  /** Stop waiting for an owner's note: it has gone, Obsidian declines it, or it is as GTD last read it. */
  const stopWaiting = (generation: string) => { settling.delete(generation); queued.delete(generation); };
  /** A section seen again: settled once found at a later look and at least `settleTime` after it was first seen. */
  function settle(generation: string, entry: Settling, now: number) {
    if (entry.look === look || now - entry.at < settleTime) return void settling.set(generation, entry);
    settling.delete(generation);
    queued.set(generation, { version: entry.version, section: entry.section });
  }
  /** A changed TODO section starts to settle; a read of it may be tried again once. */
  function startSettling(generation: string, version: string, section: string, now: number) {
    retried.delete(generation);
    settling.set(generation, { version, section, look, at: now });
  }

  return {
    /** A new look begins. */
    nextLook() { look++; },
    /** The owners settling or settled and waiting to be read, settling first: looked at again first each minute. */
    waitingOwners() { return [...new Set([...settling.keys(), ...queued.keys()])]; },
    /** Whether an owner's note is settling or settled and waiting to be read. */
    waiting(generation: string) { return settling.has(generation) || queued.has(generation); },
    /** The owners whose settled notes wait to be read, in the order found. */
    queuedOwners() { return [...queued.keys()]; },
    /**
     * The settled notes this look may read, in the order found. A note queued again for its one retry is read only at a
     * look that compared it, so a TODO section changed since its first read settles before it is taken in.
     */
    toRead(compared: ReadonlySet<string>) {
      return [...queued.keys()].filter(generation => !retried.has(generation) || compared.has(generation));
    },
    settlingCount() { return settling.size; },
    stopWaiting,
    /** A settled note no longer in the selected vault, or no longer GTD's to read, leaves the queue. */
    unqueue(generation: string) { queued.delete(generation); },
    /** A note that has gone, or whose TODO section Obsidian declines to show: it stops waiting, and its version, if any, is looked at. */
    notShown(generation: string, version?: string) {
      if (version !== undefined) examined.set(generation, version);
      stopWaiting(generation);
    },
    /**
     * The look found this version of an owner's note. Undefined when nothing more is to be done: it is the version
     * already waiting to be read, or one GTD has looked at or read, or a section seen again (settled or still settling).
     * Otherwise what the look knew, for `sectionFound` once the caller has read the note's TODO section.
     */
    versionFound(owner: LookOwner, version: string, now: number): Prior | undefined {
      const { generation } = owner;
      const waiting = queued.get(generation), first = settling.get(generation);
      if (waiting?.version === version) return;
      // A version GTD has already looked at or read, through this path, the rotation or another look: nothing waits.
      // A held note that changes is read even when it changes back to what GTD last took in: the read clears the hold.
      if (examined.get(generation) === version || !owner.held && version === owner.record) return void stopWaiting(generation);
      if (first?.version === version) return void settle(generation, first, now);
      return { waiting, first };
    },
    /**
     * The TODO section the look read, as its digest, and whether it is the section GTD last read or wrote. The same as
     * GTD's record, or as the section a held note held on, needs nothing; the same as the section waiting or settling
     * keeps its place; any other section starts to settle.
     */
    sectionFound(owner: LookOwner, prior: Prior, version: string, section: string, asRead: boolean, now: number) {
      const { generation } = owner;
      const same = owner.held ? held.get(generation) === section : asRead;
      if (same) {
        examined.set(generation, version);
        if (!owner.held) matched.set(generation, { version, record: owner.record });
        return stopWaiting(generation);
      }
      // Typing elsewhere in the note leaves a settled or settling TODO section as it is.
      if (prior.waiting?.section === section) return void queued.set(generation, { version, section });
      if (prior.first?.section === section) return settle(generation, { ...prior.first, version }, now);
      queued.delete(generation);
      startSettling(generation, version, section, now);
    },
    /**
     * Whether GTD may write its own change to the note at this version without reading its TODO section (Plan 062): a
     * save GTD started is settled from its receipt first; GTD's record; or a version matched to that same record.
     */
    writableVersion(owner: LookOwner & { saving: boolean }, version: string) {
      const match = matched.get(owner.generation);
      return owner.saving || version === owner.record || match?.version === version && match.record === owner.record;
    },
    /** The TODO section at this version: as GTD last read or wrote it, it may be written; otherwise it starts to settle. */
    writableSection(owner: LookOwner, version: string, section: string, asRead: boolean, now: number) {
      if (asRead) {
        examined.set(owner.generation, version);
        matched.set(owner.generation, { version, record: owner.record });
        return true;
      }
      startSettling(owner.generation, version, section, now);
      return false;
    },
    /**
     * A read found this TODO section, which differs from the one GTD last read or wrote: a read in the minute's batch or
     * a projection's rebind (Plan 068). `picked` is the version and section a settled note was picked from the queue
     * with. The read may take the section in when it is the one that settled or is queued, one first seen at an earlier
     * look at least `settleTime` before, or the one a held note held on. Otherwise it takes nothing in: the section starts
     * to settle, or goes on settling, and the look follows it from the next look.
     */
    readFound(owner: { generation: string; held: boolean }, version: string, section: string, now: number, picked?: Queued) {
      const { generation } = owner;
      if (picked ? picked.section === section : owner.held && held.get(generation) === section) return true;
      const first = settling.get(generation);
      if (!picked && queued.get(generation)?.section === section) return queued.delete(generation);
      if (first?.section === section && first.look !== look && now - first.at >= settleTime) return settling.delete(generation);
      // The look follows it: a version it had looked at is no longer one with nothing to do.
      examined.delete(generation);
      if (first?.section === section) settling.set(generation, { ...first, version });
      else {
        queued.delete(generation);
        startSettling(generation, version, section, now);
      }
      return false;
    },
    /**
     * The look could not compare an owner note's version: Obsidian declined to show it or did not answer (Plan 068). A
     * changed TODO section first seen at an earlier look, at least `settleTime` before, is queued to be read, as a
     * settled note is: the read takes it in if it finds the same section, and otherwise it starts to settle again. So a
     * note the look cannot follow still settles from one look to the next. Another note is left as it is, except that one
     * Obsidian `declined` stops waiting, as a note not shown does, unless it waits for that one read.
     */
    notFollowed(generation: string, now: number, declined = false) {
      const first = settling.get(generation);
      if (first && first.look !== look && now - first.at >= settleTime) {
        settling.delete(generation);
        return void queued.set(generation, { version: first.version, section: first.section, ...declined && { unfollowed: true as const } });
      }
      if (declined && !first && !queued.get(generation)?.unfollowed) stopWaiting(generation);
    },
    /** The settled notes the minute's batch picked to read, taken off the queue: picked once, read or held. */
    take(generations: string[]) {
      const picked = new Map<string, Queued>();
      for (const generation of generations) {
        const found = queued.get(generation);
        if (found) picked.set(generation, found);
      }
      for (const generation of picked.keys()) queued.delete(generation);
      return picked;
    },
    /**
     * After the minute's batch, for one picked note: the version the delivery read, if any, whether the batch reached it,
     * and the hold it has now. Not reached, or Obsidian did not answer before GTD read it: queued again for the next
     * minute; read and not answered, a note queued after Obsidian declined its version is left to the rotation. Read and
     * held for a reason another read can clear: queued again for the next look, where it is read without settling again,
     * once; held so a second time in a row, it is left. Otherwise its version is looked at, and a held note remembers the
     * TODO section the delivery read, or the one queued when it held before reading.
     */
    afterRead(generation: string, found: Queued, read: { version?: string; section?: string; reached: boolean; hold?: string }) {
      if (!read.version && (read.hold === 'unavailable' || !read.reached)) {
        if (read.reached && found.unfollowed) return;
        return void queued.set(generation, found);
      }
      if (read.version && read.hold && readAgainHolds.has(read.hold) && !retried.has(generation)) {
        retried.add(generation);
        held.delete(generation);
        return void queued.set(generation, found);
      }
      if (!read.hold) retried.delete(generation);
      examined.set(generation, read.version ?? found.version);
      if (read.hold) held.set(generation, read.section ?? found.section);
      else held.delete(generation);
    },
  };
}
export type TodoLook = ReturnType<typeof todoLook>;

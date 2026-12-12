import { posix } from 'node:path';
import { z } from 'zod';
import { changeCheck, counterTime, sweepLimit, sweepTime } from '../application/change-check.ts';
import { frontLimit, minuteBatch, minuteReads, rotationPage, rotationResumes } from '../application/minute-batch.ts';
import { ownWrites } from '../application/own-writes.ts';
import type { LookOwner, SettledCheck, TodoLook } from '../application/todo-look.ts';
import { digest } from '../core/digest.ts';
import { noteEvidence, rpcDeclined, type projectPlace } from './obsidian.ts';
import type { OwnerActions } from './owner-actions.ts';
import type { OwnerInventory } from './owner-inventory.ts';
import { sectionAsRead, sectionDigest, type OwnerNotes } from './owner-notes.ts';
import { ownerKind, type productionActionRegistry, type Registry } from './project-action-registry.ts';
import type { SqliteProjects } from './project-sqlite.ts';
import type { TodoAudit } from './todo-audit.ts';
import type { TodoDelivery } from './todo-delivery.ts';
import { scopeOf, type ObsidianCall, type Selected, type VaultAccess } from './vault-access.ts';

/**
 * The scheduled minute's TODO audit, in order: the notes whose Area or defer date was edited (Plan 058), the notes whose
 * TODO section changed and settled (Plan 061), the owners GTD has its own Action changes to write to (Plan 062), then
 * the rotation's page. It reads Obsidian's change signals for the look (the folder counter, note versions, TODO
 * sections), asks the decisions in application/ what each means, and remembers between minutes what they say. The
 * memory is this process's: a reload starts it empty.
 */

/** Taking in an Area or defer date typed into a Project note (Plan 058), which the scheduled look drives. */
export type NoteEditLook = {
  look(owner: { projectId: string; generation: string; source: string; root: string; path: string }, properties: Record<string, unknown>,
    signal: AbortSignal): Promise<void>;
  urgent(notes: { path: string; properties: Record<string, unknown> }[], limit: number,
    place: (path: string) => ReturnType<typeof projectPlace>): string[];
  passed(): void;
};
/** Obsidian's count of changes under the Projects and Areas folders, kept by its desktop watch; null when it cannot say. */
export const folderCounter = z.string().regex(/^[a-f0-9-]{36}:\d{1,16}$/).nullable();
type Registered = ReturnType<typeof productionActionRegistry>;
type Log = { info(message: string): void; warn(message: string): void };

export function todoMinute({ registry, serial, rpc, snapshot, access, listing, audit, delivery, owners, catalog, noteEdits, look, log, now }: {
  registry: Pick<Registered, 'generation' | 'page'>;
  serial: <T>(generation: string, run: () => Promise<T>) => Promise<T>;
  rpc: ObsidianCall; snapshot: OwnerNotes['snapshot'];
  access: Pick<VaultAccess, 'selection' | 'refreshAccess'>;
  listing: Pick<OwnerInventory, 'audit'>;
  audit: Pick<TodoAudit, 'syncRows'>;
  delivery: Pick<TodoDelivery, 'forgetLeftForLater' | 'leftForLater'>;
  owners: Pick<OwnerActions, 'undelivered' | 'ownsProject' | 'current'>;
  catalog?: Pick<SqliteProjects, 'generation' | 'imported'>;
  noteEdits?: Pick<NoteEditLook, 'urgent' | 'passed'>;
  /** What the look remembers of each note, made by the composition root, which a projection's rebind also asks. */
  look: TodoLook;
  log: Log; now: () => number }) {
  const { selection, refreshAccess } = access;
  const { syncRows } = audit;
  const { undelivered, ownsProject, current } = owners;
  const listingAudit = listing.audit;
  /** The Project owners whose notes the minute's fresh listing shows with an Area or defer date GTD has not looked at. */
  async function editedNotes(signal: AbortSignal) {
    if (!noteEdits || !catalog) return [];
    const selected = await selection().catch(() => undefined);
    const access = selected && await refreshAccess(selected, true);
    const audited = selected && access ? await listingAudit(selected, access, signal, false, 'project', 0) : undefined;
    if (!audited) return [];
    return noteEdits.urgent(audited.evidence.notes, frontLimit, audited.evidence.place).flatMap(id => {
      const generation = catalog.generation(id);
      const row = generation ? registry.generation(generation) : undefined;
      return row && row.active && !row.localOnly && ownerKind(row) === 'project' ? [row] : [];
    });
  }
  /**
   * Which owner notes' TODO sections changed since GTD last read them (Plan 061). Obsidian's folder counter only says
   * whether to look: when it has moved since the last complete check, is null or fails, GTD compares each note's version
   * with the one it last read, up to `sweepLimit` notes and `sweepTime` a minute, and reads the TODO section of a note
   * whose version differs. A section that differs from GTD's record waits until a later look, at least `settleTime` on,
   * finds the same section, so an edit part-way through, such as a line cut and not yet pasted, is not taken in; a
   * further change to the section starts the wait again. Only then is it queued. Kept in memory: a restart checks every
   * note once.
   */
  const check = changeCheck();
  const gtdWrites = ownWrites();
  async function readCounter(selected: Selected, signal: AbortSignal) {
    const folders = [...new Set([selected.projectsFolder, selected.areasFolder].map(folder => posix.join(selected.root, folder)))];
    const counter = await rpc('inventoryRevision', { vaultId: selected.source, folders }, AbortSignal.any([signal, AbortSignal.timeout(counterTime)]))
      .then(raw => folderCounter.parse(raw), () => null);
    for (const { level, outcome } of check.counterSeen(counter)) log[level](`GTD todo_changes stage=counter outcome=${outcome}`);
    return counter;
  }
  /**
   * Compare one owner note with GTD's record: a changed TODO section starts to settle, and is queued once a later look
   * finds the same section. A note that has gone is left to the rotation, as is one Obsidian declines to show, unless an
   * edit in it has settled. Throws when Obsidian did not answer.
   */
  async function compare(row: Registry, signal: AbortSignal) {
    const { generation } = row;
    const evidence = await rpc('noteEvidence', { vaultId: row.source, path: row.path, reportMissing: true }, signal)
      .catch(error => { if (rpcDeclined(error)) return undefined; throw error; });
    // A note Obsidian declines to show is left to the rotation; an edit the rotation found in it still settles.
    if (evidence === undefined) return look.notFollowed(generation, now(), true);
    if (evidence === null) return look.notShown(generation);
    const { hash } = noteEvidence.parse(evidence);
    const prior = look.versionFound(lookOwner(row), hash, now());
    if (!prior) return;
    // A note in a sync conflict waits for the rotation, which holds it with words.
    const note = await snapshot(row, signal).catch(error => { if (rpcDeclined(error)) return undefined; throw error; });
    if (!note) return look.notShown(generation, hash);
    look.sectionFound(lookOwner(row), prior, note.hash, sectionDigest(note), sectionAsRead(row, note), now());
  }
  /** An owner as the look needs it: whether it is held, and the version of its note GTD last read or wrote. */
  const lookOwner = (row: Registry): LookOwner => ({ generation: row.generation, held: !!row.hold, record: row.baseline.hash });
  /**
   * Whether GTD may write its own Action change to an owner's note at this look (Plan 062): the note's version when its
   * TODO section is the one GTD last read or wrote; null when the note has gone or Obsidian declines to show it; undefined
   * when the section changed, which then settles as any edit does and is read with GTD's change in one pass. A change
   * elsewhere in the note does not wait. Throws when Obsidian did not answer.
   */
  async function writable(row: Registry, signal: AbortSignal) {
    const evidence = await rpc('noteEvidence', { vaultId: row.source, path: row.path, reportMissing: true }, signal)
      .catch(error => { if (rpcDeclined(error)) return null; throw error; });
    if (evidence === null) return null;
    const { hash } = noteEvidence.parse(evidence);
    // A save GTD started and has not confirmed is settled from its receipt before anything else, so its text is not
    // mistaken for the owner's edit.
    if (look.writableVersion({ ...lookOwner(row), saving: !!row.attempt }, hash)) return hash;
    const note = await snapshot(row, signal).catch(error => { if (rpcDeclined(error)) return undefined; throw error; });
    if (!note) return null;
    if (look.writableSection(lookOwner(row), note.hash, sectionDigest(note), sectionAsRead(row, note), now())) return note.hash;
  }
  const triedKey = (row: Registry) => digest([current(row), row.baseline.hash, row.hold ?? null]);
  /** The owners whose Action changes GTD may write at this look, oldest first. Reads GTD only. */
  function unwrittenOwners(selected: Selected, access: string) {
    // A held note waits for the rotation, or for the owner's next change to its TODO section. A note settling or
    // settled is read, and GTD's change written with it, through the settle step.
    return gtdWrites.waiting(undelivered()).map(generation => registry.generation(generation)).filter((row): row is Registry =>
      ready(row, selected, access) && ownsProject(row) && gtdWrites.mayWrite({ generation: row.generation, identityHeld: !!row.identityHeld,
        hold: row.hold, settling: look.waiting(row.generation) }, () => triedKey(row)));
  }
  const ready = (row: Registry | undefined, selected: Selected, access: string): row is Registry => !!row && row.active &&
    !row.localOnly && !row.move && digest(scopeOf(row)) === digest(selected) && row.fingerprint === access;
  /** The owners whose notes' TODO sections changed, in the order found, and how many notes this minute's check compared. */
  async function changedNotes(signal: AbortSignal) {
    const selected = await selection().catch(() => undefined);
    const access = selected && await refreshAccess(selected, false);
    const own = new Map<string, string>();
    if (!selected || !access) return { rows: [], swept: 0, own };
    const counter = await readCounter(selected, signal);
    look.nextLook();
    let swept = 0;
    const compared = new Set<string>();
    const time = AbortSignal.any([signal, AbortSignal.timeout(sweepTime)]);
    const compareOne = (row: Registry) => compare(row, time).then(() => { compared.add(row.generation); return 'compared'; }, () => {
      if (time.aborted) return 'stopped';
      // Obsidian did not answer: an edit settling in the note is read once it has settled, without a comparison.
      look.notFollowed(row.generation, now());
      return 'failed';
    });
    // Notes settling or waiting to be read are looked at again first each minute, whether or not the counter moved.
    const again = look.waitingOwners().map(generation => {
      const row = registry.generation(generation);
      if (!ready(row, selected, access)) look.stopWaiting(generation);
      return row;
    }).filter(row => ready(row, selected, access));
    for (let i = 0; i < again.length && !time.aborted; i += 4)
      swept += (await Promise.all(again.slice(i, i + 4).map(compareOne))).filter(outcome => outcome === 'compared').length;
    // Then the owners with Action changes GTD has still to write, oldest first, as many as own-writes allows (Plan 062).
    const waiting = unwrittenOwners(selected, access);
    for (let i = 0; i < waiting.length && !gtdWrites.full(own) && !time.aborted; i += 4) {
      const batch = waiting.slice(i, i + 4);
      const versions = await Promise.all(batch.map(row => writable(row, time).catch(() => 'failed' as const)));
      for (const [index, version] of versions.entries()) {
        const row = batch[index]!;
        if (version === 'failed') continue;
        swept++;
        compared.add(row.generation);
        gtdWrites.found(own, row.generation, version, () => triedKey(row));
      }
    }
    const offset = check.due(counter);
    if (offset !== undefined) {
      const page = registry.page(sweepLimit + 1, offset, true);
      const limit = Math.min(page.length, sweepLimit);
      let done = 0;
      for (let i = 0; i < limit && !time.aborted; i += 4) {
        const batch = page.slice(i, Math.min(i + 4, limit));
        const outcomes = await Promise.all(batch.map(row => !ready(row, selected, access) || compared.has(row.generation) ? 'skipped' : compareOne(row)));
        // A batch the time limit cut short is compared again next minute.
        if (outcomes.includes('stopped')) break;
        swept += outcomes.filter(outcome => outcome === 'compared').length;
        if (outcomes.includes('failed')) check.failed();
        done = i + batch.length;
      }
      const event = check.paged(done, limit, page.length);
      if (event) log[event.level](`GTD todo_changes stage=check outcome=${event.outcome}`);
    }
    for (const generation of look.queuedOwners())
      if (!ready(registry.generation(generation), selected, access)) look.unqueue(generation);
    return { rows: look.toRead(compared).map(generation => registry.generation(generation)!), swept, own };
  }
  let observationOffset = 0;
  const syncScheduledPage = (signal: AbortSignal) => serial('audit', async () => {
    const page = registry.page(rotationPage + 1, observationOffset, true);
    // The minute's own record of what its batch read; a Project GTD keeps takes in its Area and defer date from it.
    const seen = minuteReads(generation => !!catalog?.imported(generation));
    try {
      // Notes whose listed Area or defer date changed go first, then notes whose TODO section changed, then notes GTD
      // has its own Action changes to write to; the rotation's page follows.
      const edited = await editedNotes(signal);
      const changed = await changedNotes(signal);
      const batch = minuteBatch(edited, changed.rows, [...changed.own.keys()], generation => registry.generation(generation)!, page);
      const { front: urgent, rows } = batch;
      // GTD's own change is written only to the note version the look found, so an edit begun since waits to settle.
      const writing = new Map(batch.writing.map(({ generation }) => [generation, changed.own.get(generation)!]));
      // Once picked, a version is not picked again, whether the read takes it in or holds it. A note this minute
      // never reached waits for the next.
      const fast = look.take(urgent.map(({ generation }) => generation));
      // Every read in the batch takes in a changed TODO section only once it has settled; a picked note, only the
      // section it settled with (Plan 068).
      const settled: SettledCheck = (owner, version, section) => look.readFound(owner, version, section, now(), fast.get(owner.generation));
      let inspected: Awaited<ReturnType<typeof syncRows>> = [];
      try {
        delivery.forgetLeftForLater();
        inspected = rows.length ? await syncRows(rows, signal, writing, seen, settled) : [];
      } finally {
        for (const [generation, found] of fast) {
          // A picked note whose section changed again has started to settle again.
          if (delivery.leftForLater(generation)) continue;
          const read = seen.lastRead(generation);
          const hold = registry.generation(generation)?.hold;
          look.afterRead(generation, found, { version: read?.version, section: read?.section, hold,
            reached: inspected.some(row => row.generation === generation) });
        }
      }
      if (writing.size) {
        const left = new Set(undelivered());
        for (const generation of writing.keys()) {
          const row = registry.generation(generation);
          const reached = !!row && !delivery.leftForLater(generation) && inspected.some(other => other.generation === generation);
          gtdWrites.afterWrite(generation, { written: !left.has(generation), reached, hold: row?.hold }, () => triedKey(row!));
        }
        const written = [...writing.keys()].filter(generation => !left.has(generation)).length;
        if (written) log.info(`GTD todo_changes stage=write outcome=written notes=${written} waiting=${left.size}`);
      }
      const read = inspected.filter(row => fast.has(row.generation) && !delivery.leftForLater(row.generation));
      if (read.length) log.info(`GTD todo_changes stage=look outcome=taken_in notes=${read.filter(row => row.state === 'owned').length} ` +
        `held=${read.filter(row => row.state !== 'owned').length} swept=${changed.swept} settling=${look.settlingCount()}`);
      observationOffset = rotationResumes(batch, { offset: observationOffset, pageLength: page.length, inspected: inspected.length,
        aborted: signal.aborted });
      return seen.reads();
    } finally {
      noteEdits?.passed();
    }
  });
  return { syncScheduledPage };
}

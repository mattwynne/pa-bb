import { holdWords, jobWords, type HoldOwner, type HoldPart } from '../domain/hold-words.ts';
import type { Checks, Job } from './checks.ts';
import type { AreaTarget, ListingCopy } from './listings.ts';

export type Hold = { owner: HoldOwner; id: string; name: string; part: HoldPart; reason: string };
/** GTD's records of what Obsidian does not show. */
export interface InStepStore {
  transaction<T>(run: () => T): T;
  /** Every hold, or one entity's, ordered by owner and name. */
  holds(id?: string): Hold[];
  /** Everything GTD has still to write and that holds nothing, as `kind:id`. */
  pending(): string[];
  /** The note paths GTD's Projects or People follow. */
  followed(owner: 'project' | 'person'): Set<string>;
}
export type InStepSources = {
  store: InStepStore;
  /** GTD's copies of the folder listings, absent before the first complete one; the Areas copy holds its folder's own entries. */
  copies: () => { projects?: ListingCopy<string>; people?: ListingCopy<string>; areas?: ListingCopy<AreaTarget> };
  /** The note each Area follows. */
  areaNotes: () => Set<string>;
  jobs: Checks;
  imported: () => boolean;
  /** The page of a Project, Area or person. */
  href: (owner: HoldOwner, id: string) => string;
  clock: () => number;
};

/** How long a change may wait to be written before the view counts it: a few passes of the minute's job. */
const waitingMs = 3 * 60_000;
/** The jobs whose runs the view's comparison rests on. */
const comparing: Job[] = ['listings', 'projection', 'people_follow', 'todo_audit'];
const noteName = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, '');

/**
 * Whether GTD and Obsidian agree, from GTD's own records and copies only: every hold in plain words, every entity whose
 * note has gone, every note in the Projects, Areas and People folders no entity follows, changes waiting to be written,
 * and checks that are overdue. It reads nothing from Obsidian and changes nothing.
 */
export function inStep(sources: InStepSources) {
  const firstSeen = new Map<string, number>();
  /** Note when each pending change was first seen, forgetting those written since. */
  function observe(keys = sources.store.pending()) {
    const now = sources.clock(), current = new Set(keys);
    for (const key of firstSeen.keys()) if (!current.has(key)) firstSeen.delete(key);
    for (const key of keys) if (!firstSeen.has(key)) firstSeen.set(key, now);
    return { count: keys.length, waiting: keys.filter(key => now - firstSeen.get(key)! > waitingMs).length };
  }
  const withWords = (hold: Hold) => ({ ...hold, words: holdWords(hold.owner, hold.part, hold.reason), href: sources.href(hold.owner, hold.id) });
  function unfollowed(copies: ReturnType<InStepSources['copies']>, store: InStepStore) {
    const notes = (folder: 'projects' | 'areas' | 'people', paths: string[], followed: Set<string>) => paths
      .filter(path => !followed.has(path)).map(path => ({ folder, path, name: noteName(path) }));
    return [
      ...notes('projects', copies.projects?.items ?? [], store.followed('project')),
      // The copy holds what is directly in the Areas folder; deeper notes are supporting material.
      ...notes('areas', (copies.areas?.items ?? []).filter(item => item.kind === 'note').map(item => item.path), sources.areaNotes()),
      ...notes('people', copies.people?.items ?? [], store.followed('person')),
    ];
  }
  return {
    observe: () => void observe(),
    /** One entity's holds on one part of its page, in the shape the page's status line takes. */
    hold(id: string, part: HoldPart) {
      const found = sources.store.holds(id).find(hold => hold.part === part);
      return found && { id, reason: found.reason };
    },
    read() {
      const { holds, pending, unlisted, copies } = sources.store.transaction(() => {
        const copies = sources.copies();
        return { holds: sources.store.holds(), pending: sources.store.pending(), unlisted: unfollowed(copies, sources.store), copies };
      });
      const status = sources.jobs.status(sources.imported());
      const gone = holds.filter(hold => hold.reason === 'note_missing' && (hold.part === 'note' || hold.part === 'person'));
      // A gone note's sections are gone with it.
      const goneIds = new Set(gone.map(hold => hold.id));
      const overdue = status.jobs.filter(job => job.overdue).map(job => ({ job: job.job, finishedAt: job.finishedAt, words: jobWords[job.job] }));
      const finished = comparing.map(job => status.jobs.find(run => run.job === job)!.finishedAt);
      const notListed = (['projects', 'areas', 'people'] as const).filter(folder => !copies[folder]);
      const writing = observe(pending);
      const entries = holds.filter(hold => !(hold.reason === 'note_missing' && goneIds.has(hold.id))).map(withWords);
      return {
        // Every comparison has run at least once since this time; null until each has.
        checkedAt: finished.includes(null) ? null : Math.min(...finished as number[]),
        agree: !entries.length && !gone.length && !unlisted.length && !writing.count && !notListed.length && !overdue.length,
        // What the tab counts: anything that waits for the owner or for longer than a few passes.
        attention: entries.length + gone.length + unlisted.length + writing.waiting + overdue.length,
        holds: entries,
        gone: gone.map(({ owner, id, name, part }) => ({ owner, id, name, words: holdWords(owner, part, 'note_missing'), href: sources.href(owner, id) })),
        unfollowed: unlisted,
        writing,
        notListed,
        overdue,
        jobs: status.jobs,
        auditRotation: status.auditRotation,
      };
    },
  };
}
export type InStep = ReturnType<typeof inStep>;

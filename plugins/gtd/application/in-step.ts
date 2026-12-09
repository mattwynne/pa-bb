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
  /** Every Project with a note, Area and person, with the note or folder each follows. */
  entities(): { owner: HoldOwner; id: string; name: string; path: string }[];
}
export type InStepSources = {
  store: InStepStore;
  /** GTD's copies of the folder listings, absent before the first complete one. */
  copies: () => { projects?: ListingCopy<string>; people?: ListingCopy<string>; areas?: ListingCopy<AreaTarget> };
  /** The owners whose actions the TODO audit has still to write, by generation. */
  undelivered: () => string[];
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
  const pending = () => [...sources.store.pending(), ...sources.undelivered().map(generation => `todo:${generation}`)];
  function observe(keys = pending()) {
    const now = sources.clock(), current = new Set(keys);
    for (const key of firstSeen.keys()) if (!current.has(key)) firstSeen.delete(key);
    for (const key of keys) if (!firstSeen.has(key)) firstSeen.set(key, now);
    return { count: keys.length, waiting: keys.filter(key => now - firstSeen.get(key)! > waitingMs).length };
  }
  const withWords = (hold: Hold) => ({ ...hold, words: holdWords(hold.owner, hold.part, hold.reason), href: sources.href(hold.owner, hold.id) });
  function compare(copies: ReturnType<InStepSources['copies']>, entities: ReturnType<InStepStore['entities']>, holds: Hold[]) {
    const followed = (owner: HoldOwner) => new Set(entities.filter(entity => entity.owner === owner).map(entity => entity.path));
    const notes = (folder: 'projects' | 'areas' | 'people', paths: string[], kept: Set<string>) => paths
      .filter(path => !kept.has(path)).map(path => ({ folder, path, name: noteName(path) }));
    const listed = {
      project: copies.projects && new Set(copies.projects.items),
      area: copies.areas && new Set(copies.areas.items.map(item => item.path)),
      person: copies.people && new Set(copies.people.items),
    };
    // An Area kept as a folder is followed by its folder path, which GTD stores with a trailing slash.
    const path = (entity: ReturnType<InStepStore['entities']>[number]) => entity.owner === 'area' ? entity.path.replace(/\/$/, '') : entity.path;
    // A note has gone when the projector found it missing, or when the latest complete listing of its folder lacks it.
    const missing = new Set(holds.filter(hold => hold.reason === 'note_missing' && (hold.part === 'note' || hold.part === 'person'))
      .map(hold => `${hold.owner}:${hold.id}`));
    return {
      gone: entities.filter(entity => missing.has(`${entity.owner}:${entity.id}`) || listed[entity.owner] && !listed[entity.owner]!.has(path(entity))),
      unfollowed: [
        ...notes('projects', copies.projects?.items ?? [], followed('project')),
        // Only notes directly in the Areas folder are Areas; deeper notes are supporting material or child Areas.
        ...notes('areas', (copies.areas?.items ?? []).filter(item => item.kind === 'note' &&
          item.path.slice(0, item.path.lastIndexOf('/')) === copies.areas!.folder).map(item => item.path), sources.areaNotes()),
        ...notes('people', copies.people?.items ?? [], followed('person')),
      ],
    };
  }
  return {
    observe: () => void observe(),
    /** One entity's holds on one part of its page, in the shape the page's status line takes. */
    hold(id: string, part: HoldPart) {
      const found = sources.store.holds(id).find(hold => hold.part === part);
      return found && { id, reason: found.reason };
    },
    read() {
      const { holds, waiting, gone, unlisted, copies } = sources.store.transaction(() => {
        const copies = sources.copies(), holds = sources.store.holds();
        const { gone, unfollowed } = compare(copies, sources.store.entities(), holds);
        return { holds, waiting: pending(), gone, unlisted: unfollowed, copies };
      });
      const status = sources.jobs.status(sources.imported());
      // A gone note's sections, and whatever waits on them, are gone with it.
      const goneIds = new Set(gone.map(entity => `${entity.owner}:${entity.id}`));
      const overdue = status.jobs.filter(job => job.overdue).map(job => ({ job: job.job, finishedAt: job.finishedAt, words: jobWords[job.job] }));
      const finished = comparing.map(job => status.jobs.find(run => run.job === job)!.finishedAt);
      const notListed = (['projects', 'areas', 'people'] as const).filter(folder => !copies[folder]);
      const writing = observe(waiting);
      const entries = holds.filter(hold => !goneIds.has(`${hold.owner}:${hold.id}`)).map(withWords);
      return {
        // Every comparison has run at least once since this time; null until each has.
        checkedAt: finished.includes(null) ? null : Math.min(...finished as number[]),
        agree: !entries.length && !gone.length && !unlisted.length && !writing.count && !notListed.length && !overdue.length,
        // What the tab counts: anything that waits for the owner or for longer than a few passes.
        attention: entries.length + gone.length + unlisted.length + writing.waiting + overdue.length,
        holds: entries,
        gone: gone.map(({ owner, id, name }) => ({ owner, id, name, words: holdWords(owner, owner === 'person' ? 'person' : 'note', 'note_missing'),
          href: sources.href(owner, id) })),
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

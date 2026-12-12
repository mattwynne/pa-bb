import { doneFromNoteWords, droppedWords, holdWords, jobWords, type DoneThreads, type HoldOwner, type HoldPart } from '../domain/hold-words.ts';
import { droppedMs } from './note-edits.ts';
import type { Checks, Job } from './checks.ts';
import type { AreaTarget, ListingCopy } from './listings.ts';
import { propertiesUnreadable, type UnreadableNotes } from './unreadable-notes.ts';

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
  /** Each edit in a Project note GTD's own later change replaced after `since`, ordered by name and field. */
  dropped(since: number): { id: string; name: string; field: string; typed: string; at: number }[];
  /** Each Project GTD marked Done after `since` because its note moved into the Done folder, while that is still its latest status change. */
  doneFromNotes(since: number): { id: string; name: string; at: number; threads: DoneThreads | null }[];
}
export type InStepSources = {
  store: InStepStore;
  /**
   * GTD's copies of the folder listings, absent before the first complete one, and the notes a listing lacked that GTD
   * last found held by an unresolved sync conflict.
   */
  copies: () => { projects?: ListingCopy<string>; people?: ListingCopy<string>; areas?: ListingCopy<AreaTarget>;
    conflicts?: ListingCopy<string> };
  /** The owners whose actions the TODO audit has still to write, by generation. */
  undelivered: () => string[];
  jobs: Checks;
  imported: () => boolean;
  /** The page of a Project, Area or person. */
  href: (owner: HoldOwner, id: string) => string;
  /** GTD's copy of the notes Obsidian cannot read the properties of, and the reason it shows for one. */
  unreadable: Pick<UnreadableNotes, 'reason'>;
  clock: () => number;
};

/** How long a change may wait to be written before the view counts it: a few passes of the minute's job. */
const waitingMs = 3 * 60_000;
/** The jobs whose runs the view's comparison rests on. */
const comparing: Job[] = ['listings', 'projection', 'people_follow', 'todo_audit'];
const folders = { project: 'projects', area: 'areas', person: 'people' } as const;

/**
 * Whether GTD and Obsidian agree, from GTD's own records and copies only: every hold in plain words, every entity whose
 * note has gone, every note in the Projects, Areas and People folders no entity follows, changes waiting to be written,
 * and checks that are overdue. It reads nothing from Obsidian and changes nothing.
 */
export function inStep(sources: InStepSources) {
  const firstSeen = new Map<string, number>();
  const pending = () => [...sources.store.pending(), ...sources.undelivered().map(generation => `todo:${generation}`)];
  /** Note when each pending change was first seen, forgetting those written since. */
  function observe(keys = pending()) {
    const now = sources.clock(), current = new Set(keys);
    for (const key of firstSeen.keys()) if (!current.has(key)) firstSeen.delete(key);
    for (const key of keys) if (!firstSeen.has(key)) firstSeen.set(key, now);
    return { count: keys.length, waiting: keys.filter(key => now - firstSeen.get(key)! > waitingMs).length };
  }
  /** Whether GTD shows properties_unreadable for an entity, from everything it recorded for it. */
  const unreadable = (owner: HoldOwner, path: string | undefined, recorded: string[]) =>
    sources.unreadable.reason(owner, path, recorded.join(',')) === propertiesUnreadable;
  function compare(holds: Hold[]) {
    const copies = sources.copies(), entities = sources.store.entities();
    // An Area kept as a folder is followed by its folder path, which GTD stores with a trailing slash.
    const followed = new Set(entities.map(entity => `${folders[entity.owner]}:${entity.path.replace(/\/$/, '')}`));
    // Only notes directly in the Areas folder are Areas; deeper notes are supporting material or child Areas.
    const listed = { projects: copies.projects?.items, people: copies.people?.items, areas: copies.areas?.items.map(item => item.path) };
    const notes = { ...listed, areas: copies.areas?.items.filter(item => item.kind === 'note' &&
      item.path.slice(0, item.path.lastIndexOf('/')) === copies.areas!.folder).map(item => item.path) };
    // A note has gone when the projector found it missing, or when the latest complete listing of its folder lacks it,
    // unless GTD found the note held by an unresolved sync conflict: that note is held, not gone.
    const missing = new Set(holds.filter(hold => hold.reason === 'note_missing' && (hold.part === 'note' || hold.part === 'person'))
      .map(hold => `${hold.owner}:${hold.id}`));
    const unlisted = entities.filter(entity => missing.has(`${entity.owner}:${entity.id}`) ||
      listed[folders[entity.owner]] && !listed[folders[entity.owner]]!.includes(entity.path.replace(/\/$/, '')));
    const conflicted = new Set(copies.conflicts?.items);
    return {
      copies, entities, gone: unlisted.filter(entity => !conflicted.has(entity.path)),
      conflicts: unlisted.filter(entity => conflicted.has(entity.path)),
      unfollowed: (['projects', 'areas', 'people'] as const).flatMap(folder => (notes[folder] ?? []).filter(path => !followed.has(`${folder}:${path}`))
        .map(path => ({ folder, path, name: path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/, '') }))),
    };
  }
  return {
    observe: () => void observe(),
    /** The notes of entities a listing lacks, to ask Obsidian whether a sync conflict holds them. */
    unlisted() {
      return sources.store.transaction(() => {
        const { gone, conflicts } = compare(sources.store.holds());
        return [...gone, ...conflicts].map(entity => entity.path).filter(path => path.endsWith('.md')).sort();
      });
    },
    /** One entity's hold on one part of its page, in the shape the page's status line takes. */
    hold(id: string, part: HoldPart) {
      return sources.store.transaction(() => {
        const recorded = sources.store.holds(id), found = recorded.find(hold => hold.part === part);
        if (!found) return undefined;
        const entity = sources.store.entities().find(one => one.owner === found.owner && one.id === id);
        return { id, reason: unreadable(found.owner, entity?.path, recorded.map(hold => hold.reason)) ? propertiesUnreadable : found.reason };
      });
    },
    read() {
      const { holds: recorded, waiting, compared: { copies, entities, gone: listedGone, conflicts, unfollowed }, replaced, notesDone } = sources.store.transaction(() => {
        const holds = sources.store.holds();
        return { holds, waiting: pending(), compared: compare(holds), replaced: sources.store.dropped(sources.clock() - droppedMs),
          notesDone: sources.store.doneFromNotes(sources.clock() - droppedMs) };
      });
      // A note held by a sync conflict is held on its note, once, whatever else GTD recorded for it.
      const part = (owner: HoldOwner): HoldPart => owner === 'person' ? 'person' : 'note';
      const order = (hold: Hold) => [hold.owner, hold.name, hold.part].join('\0');
      const conflicted = !conflicts.length ? recorded : [...recorded.filter(hold => !conflicts.some(entity => entity.owner === hold.owner &&
        entity.id === hold.id && hold.part === part(hold.owner))),
        ...conflicts.map(({ owner, id, name }) => ({ owner, id, name, part: part(owner), reason: 'conflict' }))];
      // A note Obsidian cannot read the properties of is held on its note, once, whatever else GTD recorded for it,
      // even that the note has gone; unless a sync conflict holds it.
      const key = (entry: { owner: HoldOwner; id: string }) => `${entry.owner}:${entry.id}`;
      const recordedFor = new Map<string, string[]>();
      for (const [entry, reason] of [...conflicted.map(hold => [hold, hold.reason] as const), ...listedGone.map(entity => [entity, 'note_missing'] as const)])
        recordedFor.set(key(entry), [...recordedFor.get(key(entry)) ?? [], reason]);
      const held = entities.filter(entity => recordedFor.has(key(entity)) && unreadable(entity.owner, entity.path, recordedFor.get(key(entity))!));
      const unreadableIds = new Set(held.map(key));
      const holds = !conflicts.length && !held.length ? recorded : [...conflicted.filter(hold => !unreadableIds.has(key(hold))),
        ...held.map(({ owner, id, name }) => ({ owner, id, name, part: part(owner), reason: propertiesUnreadable }))]
        .sort((a, b) => order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0);
      const gone = listedGone.filter(entity => !unreadableIds.has(key(entity)));
      const status = sources.jobs.status(sources.imported());
      // A gone note's sections, and whatever waits on them, are gone with it.
      const goneIds = new Set(gone.map(entity => `${entity.owner}:${entity.id}`));
      const entries = holds.filter(hold => !goneIds.has(`${hold.owner}:${hold.id}`))
        .map(hold => ({ ...hold, words: holdWords(hold.owner, hold.part, hold.reason), href: sources.href(hold.owner, hold.id) }));
      const overdue = status.jobs.filter(job => job.overdue).map(job => ({ job: job.job, okAt: job.okAt, words: jobWords[job.job]! }));
      const finished = comparing.map(job => status.jobs.find(run => run.job === job)!.okAt);
      const notListed = (['projects', 'areas', 'people'] as const).filter(folder => !copies[folder]);
      const writing = observe(waiting);
      // Edits GTD's own later change replaced: GTD and Obsidian agree, but the owner sees what was typed, for a week.
      const dropped = replaced.map(entry => ({ owner: 'project' as const, ...entry, words: droppedWords(entry.field, entry.typed),
        href: sources.href('project', entry.id) }));
      // Projects marked Done because their notes moved into the Done folder: information too, listed as replaced edits are.
      const doneFromNotes = notesDone.map(({ id, name, at, threads }) => ({ id, name, at, words: doneFromNoteWords(threads),
        href: sources.href('project', id) }));
      return {
        // Every comparison has run at least once since this time; null until each has.
        checkedAt: finished.includes(null) ? null : Math.min(...finished as number[]),
        agree: !entries.length && !gone.length && !unfollowed.length && !writing.count && !notListed.length && !overdue.length,
        // What the tab counts: anything that waits for the owner or for longer than a few passes.
        attention: entries.length + gone.length + unfollowed.length + writing.waiting + overdue.length + dropped.length + doneFromNotes.length,
        holds: entries,
        gone: gone.map(({ owner, id, name }) => ({ owner, id, name, words: holdWords(owner, owner === 'person' ? 'person' : 'note', 'note_missing'),
          href: sources.href(owner, id) })),
        unfollowed, writing, notListed, overdue, dropped, doneFromNotes, jobs: status.jobs, auditRotation: status.auditRotation,
      };
    },
  };
}

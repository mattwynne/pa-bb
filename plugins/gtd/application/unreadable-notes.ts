import type { HoldOwner } from '../domain/hold-words.ts';

/** What GTD shows for a note Obsidian lists but cannot read the properties at the top of (Plan 071). */
export const propertiesUnreadable = 'properties_unreadable';

/**
 * The notes the latest complete listing of each folder found Obsidian cannot read the properties of: GTD's copy, kept in
 * memory, so none until the first complete listing after a start. A listing that is incomplete or unanswered leaves the
 * copy as it was. GTD still records why it holds a note as it did; this changes only the reason it shows. For a note in
 * the copy, every place that gives a recorded reason gives properties_unreadable, unless GTD recorded a sync conflict or
 * found a conflict copy beside the note: those keep their own words.
 */
export function unreadableNotes(besideConflict: (path: string) => boolean = () => false) {
  const copies = new Map<HoldOwner, ReadonlySet<string>>();
  let changes = 0, conflicted: ReadonlySet<string> = new Set();
  const differs = (next: ReadonlySet<string>, before: ReadonlySet<string>) => next.size !== before.size || [...next].some(path => !before.has(path));
  // An Area kept as a folder is followed by its folder path, which GTD stores with a trailing slash; it has no note.
  const unreadable = (owner: HoldOwner, path: string | null | undefined) => !!path && !!copies.get(owner)?.has(path);
  return {
    /** Keep the notes a complete listing of the owner's folder found Obsidian cannot read the properties of. */
    listed(owner: HoldOwner, paths: Iterable<string>) {
      const next = new Set(paths);
      if (differs(next, copies.get(owner) ?? new Set())) changes++;
      copies.set(owner, next);
    },
    unreadable,
    /** The notes a sync conflict holds, as GTD last found them: one found or gone changes the reason shown, as the copy does. */
    conflicts(paths: Iterable<string>) {
      const next = new Set(paths);
      if (differs(next, conflicted)) changes++;
      conflicted = next;
    },
    /** Changes whenever the copy or the conflicts beside its notes do, so a page showing reasons refreshes (Plan 071). */
    revision: () => changes,
    /** The reason GTD shows for what it recorded about the note at `path`: none when it recorded none. */
    reason<R extends string | null | undefined>(owner: HoldOwner, path: string | null | undefined, recorded: R): R | typeof propertiesUnreadable {
      return recorded && !recorded.split(',').includes('conflict') && unreadable(owner, path) && !besideConflict(path!)
        ? propertiesUnreadable : recorded;
    },
  };
}
export type UnreadableNotes = ReturnType<typeof unreadableNotes>;
/** A note's reason as recorded, for the places built without GTD's copy. */
export const asRecorded: Pick<UnreadableNotes, 'reason'> = { reason: (_owner, _path, recorded) => recorded };
/** Shown reasons counted by reason, in reason order, as `catalog status` reports them. */
export function byReason(reasons: string[]) {
  const counts = new Map<string, number>();
  for (const reason of [...reasons].sort()) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [...counts].map(([reason, count]) => ({ reason, count }));
}
/** A Standard's or conversations' view, giving the reason GTD shows for its note in place of the one it recorded. */
export function showingReason<T extends { view(id: string): unknown }>(target: T, shown: (id: string, recorded: string) => string): T {
  return { ...target, view(id: string) {
    const view = target.view(id) as { notUpdated?: { id: string; reason: string } } | null | undefined;
    return view?.notUpdated ? { ...view, notUpdated: { ...view.notUpdated, reason: shown(id, view.notUpdated.reason) } } : view;
  } };
}

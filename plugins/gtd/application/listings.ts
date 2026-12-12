/** A Context as its source defines it: a name and, when it has one, its colour. */
export type ContextDefinition = { name: string; color: string | null };
/** A place under the Areas folder a Project can be filed in, or a folder to look in. */
export type AreaTarget = { path: string; kind: 'note' | 'folder' };
/** A copy of one listing: the source and folder it was taken from, and what it listed. */
export type ListingCopy<T> = { source: string; folder: string; items: T[] };

/** GTD's copies of the Contexts and Areas folder listings. */
export interface ListingStore {
  transaction<T>(run: () => T): T;
  contexts(): ListingCopy<ContextDefinition> | undefined;
  putContexts(copy: ListingCopy<ContextDefinition>): void;
  targets(): ListingCopy<AreaTarget> | undefined;
  putTargets(copy: ListingCopy<AreaTarget>): void;
  notes(kind: FolderKind): ListingCopy<string> | undefined;
  putNotes(kind: FolderKind, copy: ListingCopy<string>): void;
}
/**
 * Folders whose note paths GTD copies from listings it already reads (the TODO audit's and the People follow's), and the
 * notes a listing lacked that GTD found held by an unresolved sync conflict.
 */
export type FolderKind = 'projects' | 'people' | 'conflicts';
/** One listing of the Contexts and Areas folders. A part the source could not list completely is absent. */
export interface ListingSource {
  readListings(signal: AbortSignal): Promise<{ contexts?: ListingCopy<ContextDefinition>; targets?: ListingCopy<AreaTarget> }>;
}

const sameCopy = (a: ListingCopy<unknown> | undefined, b: ListingCopy<unknown>) => JSON.stringify(a) === JSON.stringify(b);

/**
 * The Contexts folder and the notes under the Areas folder are their source's. GTD keeps a copy of each, refreshed by
 * the scheduled pass, and shows only the copy. An incomplete listing leaves the copy as it was.
 */
export function listingCopies(store: ListingStore) {
  return {
    /** Replace each copy the listing gave completely. Returns which copies changed. */
    async refresh(source: ListingSource, signal: AbortSignal) {
      const { contexts, targets } = await source.readListings(signal);
      signal.throwIfAborted();
      return store.transaction(() => {
        const changed = { contexts: !!contexts && !sameCopy(store.contexts(), contexts), targets: !!targets && !sameCopy(store.targets(), targets) };
        if (changed.contexts) store.putContexts(contexts!);
        if (changed.targets) store.putTargets(targets!);
        return changed;
      });
    },
    /** Keep a complete listing of a folder's notes. Returns whether the copy changed. */
    copyNotes: (kind: FolderKind, copy: ListingCopy<string>) => store.transaction(() => {
      const items = [...copy.items].sort(), changed = !sameCopy(store.notes(kind), { ...copy, items });
      if (changed) store.putNotes(kind, { ...copy, items });
      return changed;
    }),
    notes: (kind: FolderKind) => store.transaction(() => store.notes(kind)),
    contexts: () => store.transaction(() => store.contexts()),
    /** The whole copy of the Areas folder, nested entries included. */
    areas: () => store.transaction(() => store.targets()),
    /** The notes and folders directly in `folder`, from the copy, in path order. */
    targets(folder?: string) {
      return store.transaction(() => {
        const copy = store.targets();
        return copy && { source: copy.source, root: copy.folder,
          entries: copy.items.filter(item => item.path.slice(0, item.path.lastIndexOf('/')) === (folder ?? copy.folder)) };
      });
    },
    /** How many Contexts and Areas folder entries the copies hold, `null` before the first listing. */
    counts: () => store.transaction(() => ({ contexts: store.contexts()?.items.length ?? null, areaTargets: store.targets()?.items.length ?? null })),
    /** Whether the copy has this note under the Areas folder. */
    /** Whether the copy of `folder` in `source` lists the note. A copy of another vault or folder lists nothing. */
    hasNote(source: string, folder: string, path: string) {
      return store.transaction(() => {
        const copy = store.targets();
        return copy?.source === source && copy.folder === folder && copy.items.some(item => item.kind === 'note' && item.path === path);
      });
    },
  };
}
export type ListingCopies = ReturnType<typeof listingCopies>;

type PeopleListing = { source: string; complete: boolean; notes: { path: string; malformed?: boolean }[] };
/**
 * The People source, with each complete listing it gives kept as GTD's copy of the People folder, and the notes in it
 * Obsidian cannot read the properties of.
 */
export function keepingPeople<T extends { peopleFolder: string; readPeople(signal: AbortSignal): Promise<PeopleListing> }>(
  source: T, copies: Pick<ReturnType<typeof listingCopies>, 'copyNotes'>, unreadable: (paths: string[]) => void = () => {}): T {
  return Object.create(source, { readPeople: { value: async (signal: AbortSignal) => {
    const listing = await source.readPeople(signal);
    if (listing.complete) {
      copies.copyNotes('people', { source: listing.source, folder: source.peopleFolder, items: listing.notes.map(note => note.path) });
      unreadable(listing.notes.filter(note => note.malformed).map(note => note.path));
    }
    return listing;
  } } }) as T;
}

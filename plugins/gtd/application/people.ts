/**
 * GTD's view of a person: its ID, a name, where its note is, and the contact it stands for in the People source, if any.
 * `path` is where the note was last seen; earlier paths still find the person. The profile is the source's, not GTD's.
 */
export type PersonState = { id: string; name: string; path: string; contact: string | null };
/** A person note as the People source lists it: its path, the Person ID it declares and its contact reference. */
export type PersonEntry = { path: string; id: string | null; contact: string | null };
/**
 * What GTD shows about a person, copied from the People source. The source owns it; GTD keeps a copy so that showing a
 * person never reads the source. `photoUnavailable` records an image the note embeds that could not be opened.
 */
export type Profile = { name: string; organization: string | null; bio: string | null;
  photo: { mime: PhotoMime; base64: string; path: string; source: string | null } | null; photoUnavailable: boolean };
export type PhotoMime = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
/** The type of image these bytes hold, by their signature. */
export function photoMime(bytes: Buffer): PhotoMime | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg';
  if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString('latin1'))) return 'image/gif';
  if (bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
}
/** A profile copy, the note it was copied from and that note's version. A renamed note is copied again for its name. */
export type ProfileCopy = Profile & { version: string; notePath: string; copiedAt: number };
/** The source refused to give a note's version, as Obsidian does for a note whose properties it cannot read. */
export class VersionRefused extends Error {}
/** Where GTD's People come from: the People folder today, a CRM plugin later. */
export interface PeopleSource {
  readPeople(signal: AbortSignal): Promise<{ complete: boolean; notes: PersonEntry[] }>;
  /** The version of the note at this path now, without reading its photo; `null` when there is no note. Throws
   * `VersionRefused` when the source refuses it. */
  noteVersion(path: string, signal: AbortSignal): Promise<string | null>;
  /** The profile the note at this path has now, with that note's version. */
  readProfile(path: string, signal: AbortSignal): Promise<Profile & { version: string }>;
}
/** One role on a Project or Area, in table order. `cell` and `line` keep the note's own text for an imported row. */
export type RoleRow = { personId: string; role: string; cell: string | null; line: string | null };
export type RoleChange = { person: string; operation: 'set'; role: string } | { person: string; operation: 'remove' };
export type RoleOutcome =
  | { state: 'applied' | 'unchanged' }
  | { state: 'invalid' | 'conflict' | 'person_missing' | 'outside_people_folder' };
export type PeopleJournalEntry = { requestId: string; command: 'set_role' | 'remove_role' | 'add_person' | 'follow_note'; ownerId: string | null;
  personId: string; before: string | null; after: string | null };

/** GTD's People and roles. Every call runs inside `transaction`. */
export interface PeopleStore {
  transaction<T>(run: () => T): T;
  person(id: string): PersonState | undefined;
  /** The Person a People note path refers to: their current note or an earlier one. */
  byPath(path: string): PersonState | undefined;
  addPerson(person: PersonState): void;
  /**
   * The person's note is now at `path`: it becomes the current alias, and each of their table rows is relinked and
   * marked for projection, so Obsidian links the note where it is now.
   */
  follow(id: string, path: string, name: string, relink: (text: string) => string): void;
  /** Whether the note is known to declare the person's ID. An undeclared person is marked for projection. */
  declare(id: string, declared: boolean): void;
  /** Why GTD does not follow the person's note now, or `null`. */
  flag(id: string, problem: string | null): void;
  problem(id: string): string | null;
  /** The contact the person's note stands for now. */
  contact(id: string, contact: string | null): void;
  /** Every Person, with the note path and version of their profile copy, if any. */
  everyone(): (PersonState & { version: string | null; copiedFrom: string | null; photoUnavailable: boolean })[];
  /** A person's profile copy; without `photo`, its photo is left out. */
  profile(id: string, photo?: boolean): ProfileCopy | undefined;
  putProfile(id: string, copy: ProfileCopy): void;
  roles(ownerId: string): RoleRow[];
  rolesOf(personId: string): { ownerId: string; role: string }[];
  /** Set a role and mark the owner's table for projection. An existing row keeps its place and link text. */
  setRole(ownerId: string, personId: string, role: string): void;
  removeRole(ownerId: string, personId: string): void;
  request(id: string): { fingerprint: string; outcome: RoleOutcome } | undefined;
  recordRequest(id: string, fingerprint: string, outcome: RoleOutcome): void;
  journal(entry: PeopleJournalEntry): void;
}

export const personName = (path: string) => path.slice(path.lastIndexOf('/') + 1).replace(/\.md$/u, '');
/** A table row's link to a renamed People note, pointed at its new name. Display text and the rest of the row are kept. */
const relink = (from: string, to: string) => (text: string) => text.replace(/\[\[([^|[\]\\]+)/u, (link, target: string) => {
  const md = target.endsWith('.md') ? '.md' : '';
  const stem = md ? target.slice(0, -3) : target;
  const folder = stem.slice(0, stem.lastIndexOf('/') + 1);
  return stem.slice(folder.length) === personName(from) ? `[[${folder}${personName(to)}${md}` : link;
});
/** How People note paths are recognised and compared. */
export type PeoplePaths = { isPerson(path: string): boolean; key(path: string): string };
/** A Relationships table read exactly, or `null`. Each row names a People note path and keeps its own text. */
export type ReadTable = (section: string) => { rows: { person: string; role: string; cell: string; line: string }[] } | null;

export function peopleCommands(store: PeopleStore, paths: PeoplePaths, newId: () => string,
  committed: (ownerId: string) => void = () => {}) {
  const isPersonPath = paths.isPerson;
  /** The person whose note is at this path now. An earlier path of a person whose note has moved names nobody. */
  const current = (path: string) => {
    const person = store.byPath(path);
    return person && paths.key(person.path) === paths.key(path) ? person : undefined;
  };
  const find = (ref: string) => store.person(ref) ?? store.byPath(ref);
  const add = (path: string, requestId: string, person: PersonState = { id: newId(), name: personName(path), path, contact: null }) => {
    store.addPerson(person);
    store.journal({ requestId, command: 'add_person', ownerId: null, personId: person.id, before: null, after: path });
    return person;
  };
  return {
    find: (ref: string) => store.transaction(() => find(ref)),
    /**
     * Of these People references, the note paths GTD has not seen, or that an earlier note had. The caller brings
     * GTD up to date with the People folder and checks they exist before giving them a role.
     */
    unseen: (changes: RoleChange[]) => store.transaction(() => changes.filter(change => change.operation === 'set' &&
      !store.person(change.person) && !current(change.person) && isPersonPath(change.person)).map(change => change.person)),
    /**
     * Bring GTD's view up to date with the People source. A note declaring a Person's ID is that person's note, so a
     * renamed note is followed. Two notes declaring one ID are both left alone. A note GTD has not seen becomes a
     * Person with its contact reference.
     */
    reconcile(entries: PersonEntry[]) {
      const declaring = new Map<string, number>();
      for (const entry of entries) if (entry.id) declaring.set(entry.id, (declaring.get(entry.id) ?? 0) + 1);
      store.transaction(() => {
        const requestId = 'reconcile:' + newId();
        for (const entry of entries) {
          if (!isPersonPath(entry.path)) continue;
          const owner = entry.id ? store.person(entry.id) : undefined;
          if (owner) {
            if (declaring.get(owner.id)! > 1) { store.flag(owner.id, 'duplicate_note'); continue; }
            if (owner.path !== entry.path) {
              // A note renamed onto another person's note: that person's note is gone.
              const displaced = current(entry.path);
              if (displaced && displaced.id !== owner.id) store.flag(displaced.id, 'note_missing');
              store.follow(owner.id, entry.path, personName(entry.path), relink(owner.path, entry.path));
              store.journal({ requestId, command: 'follow_note', ownerId: null, personId: owner.id, before: owner.path, after: entry.path });
            }
            store.flag(owner.id, null);
            store.declare(owner.id, true);
            if (owner.contact !== entry.contact) store.contact(owner.id, entry.contact);
            continue;
          }
          const known = current(entry.path);
          // A new note, including one at a path an earlier note had, is a new Person.
          if (!known) add(entry.path, requestId, { id: newId(), name: personName(entry.path), path: entry.path, contact: entry.contact });
          else {
            // A note renamed only in case is the same note.
            if (known.path !== entry.path) {
              store.follow(known.id, entry.path, personName(entry.path), relink(known.path, entry.path));
              store.journal({ requestId, command: 'follow_note', ownerId: null, personId: known.id, before: known.path, after: entry.path });
            }
            // A note that lost its ID, or declares another, is projected again; the projector never overwrites another ID.
            store.declare(known.id, false);
            if (store.problem(known.id) === 'note_missing') store.flag(known.id, null);
            if (known.contact !== entry.contact) store.contact(known.id, entry.contact);
          }
        }
        // A person whose note is not in the complete listing has no note now. Their copy is kept.
        // A person two notes still declare is left alone; once neither is listed, they have no note either.
        const listed = new Set(entries.map(entry => paths.key(entry.path)));
        for (const person of store.everyone())
          if (!listed.has(paths.key(person.path)) && !(store.problem(person.id) === 'duplicate_note' && declaring.has(person.id)))
            store.flag(person.id, 'note_missing');
      });
    },
    /**
     * Apply role changes to one Project or Area together, or none of them. `found` lists People note paths the caller
     * has just seen in the vault; any other unseen note is missing. Repeating a request returns its first outcome.
     */
    update({ requestId, ownerId, changes, found = [] }: { requestId: string; ownerId: string; changes: RoleChange[]; found?: string[] }): RoleOutcome {
      const key = JSON.stringify(['roles', ownerId, changes]);
      let changed = false;
      const outcome = store.transaction(() => {
        const prior = store.request(requestId);
        if (prior) return prior.fingerprint === key ? prior.outcome : { state: 'conflict' } as const;
        const result = ((): RoleOutcome => {
          const current = new Map(store.roles(ownerId).map(row => [row.personId, row.role]));
          const resolved = new Set<string>();
          const apply: (() => void)[] = [];
          for (const change of changes) {
            let person = find(change.person);
            if (change.operation === 'set' && !person) {
              if (!isPersonPath(change.person)) return { state: 'outside_people_folder' };
              if (!found.includes(change.person)) return { state: 'person_missing' };
              const seen: PersonState = { id: newId(), name: personName(change.person), path: change.person, contact: null };
              apply.push(() => add(seen.path, requestId, seen));
              person = seen;
            }
            if (!person) continue;
            if (resolved.has(person.id)) return { state: 'invalid' };
            resolved.add(person.id);
            const before = current.get(person.id) ?? null;
            const after = change.operation === 'set' ? change.role : null;
            if (before === after) continue;
            const id = person.id;
            apply.push(() => {
              if (after === null) store.removeRole(ownerId, id); else store.setRole(ownerId, id, after);
              store.journal({ requestId, command: after === null ? 'remove_role' : 'set_role', ownerId, personId: id, before, after });
            });
          }
          for (const run of apply) run();
          changed = apply.length > 0;
          return { state: changed ? 'applied' : 'unchanged' };
        })();
        store.recordRequest(requestId, key, result);
        return result;
      });
      if (changed) committed(ownerId);
      return outcome;
    },
    /** Who is involved in a Project or Area, in table order. */
    involved: (ownerId: string) => store.transaction(() => store.roles(ownerId).map(row => ({ person: store.person(row.personId)!, role: row.role }))),
    /** Everything a person is involved in. */
    involvedIn: (personId: string) => store.transaction(() => store.rolesOf(personId)),
  };
}
export type PeopleCommands = ReturnType<typeof peopleCommands>;

/** How long a refresh trusts that a copied note has not changed before it checks the note's version again. */
export const PROFILE_CHECK_MS = 5 * 60_000;
/** How many notes a fill or refresh reads at once. */
const READS = 8;
async function eachLimited<T>(items: T[], run: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(READS, items.length) }, async () => {
    while (next < items.length) await run(items[next++]!);
  }));
}

/**
 * GTD's copy of each person's profile, from the People source. Showing a person reads only the copy. The copy follows
 * the source: a fill once, a refresh on a schedule, and one person at once when a command finds their note changed.
 */
export function peopleProfiles(store: PeopleStore, commands: PeopleCommands, now = Date.now,
  /** Whether the latest complete People listing marks the note at this path as one whose properties Obsidian cannot read. */
  unreadable: (path: string) => boolean = () => false) {
  /** The People whose note GTD follows now: a person whose note has gone or been replaced has none. */
  const followed = () => store.transaction(() => store.everyone().filter(person =>
    store.problem(person.id) !== 'note_missing' && store.byPath(person.path)?.id === person.id));
  /**
   * Copy what the person's note at `path` gave. A background read started from the copy at version `from` writes only
   * if the copy is still that version, so it never replaces a save that finished while it was reading.
   */
  const put = (id: string, path: string, profile: Profile & { version: string }, from?: string | null) => store.transaction(() => {
    if (!store.person(id)) return false;
    // Obsidian reads a note whose properties it cannot read as one with none: a copy GTD has is kept (Plan 073).
    if (unreadable(path) && store.profile(id, false)) return false;
    if (from !== undefined && (store.profile(id, false)?.version ?? null) !== from) return false;
    store.putProfile(id, { ...profile, notePath: path, copiedAt: now() });
    return true;
  });
  /** Follow a complete listing. An incomplete one, or a source that cannot be reached, changes nothing. */
  const follow = async (source: PeopleSource, signal: AbortSignal) => {
    const listing = await source.readPeople(signal);
    if (listing.complete) commands.reconcile(listing.notes);
    return listing.complete;
  };
  return {
    follow,
    /** A person as GTD shows them: GTD's view, why their note is not followed, and their copy. */
    view: (id: string, photo = true) => store.transaction(() => {
      const person = store.person(id);
      return person && { person, problem: store.problem(id), profile: store.profile(id, photo) };
    }),
    /** Every Person with their copy, without photos. */
    directory: () => store.transaction(() => store.everyone().map(person =>
      ({ person, problem: store.problem(person.id), profile: store.profile(person.id, false) }))),
    /**
     * The first fill: copy every followed person's profile, all together, or name what it waits for. A note that
     * cannot be read makes it wait; a photo that cannot be opened is copied as unavailable.
     */
    async fill(source: PeopleSource, signal: AbortSignal, filled: (write: () => void) => void):
      Promise<{ state: 'filled' } | { state: 'waiting'; reason: string; problems?: { title: string; reason: string }[] }> {
      if (!await follow(source, signal)) return { state: 'waiting', reason: 'vault_incomplete' };
      const copies: { id: string; path: string; from: string | null; profile: Profile & { version: string } }[] = [];
      const problems: { title: string; reason: string }[] = [];
      await eachLimited(followed(), async person => {
        try { copies.push({ id: person.id, path: person.path, from: person.version, profile: await source.readProfile(person.path, signal) }); }
        catch { signal.throwIfAborted(); problems.push({ title: person.name, reason: 'note_unreadable' }); }
      });
      if (problems.length) return { state: 'waiting', reason: 'profiles', problems };
      filled(() => { for (const copy of copies) put(copy.id, copy.path, copy.profile, copy.from); });
      return { state: 'filled' };
    },
    /**
     * Follow the listing, copy anyone who has no copy yet, and, when `checkVersions`, re-read each note whose version
     * differs from its copy, and each copy whose photo could not be opened. A note that cannot be read keeps its copy.
     * Returns how many copies changed.
     */
    async refresh(source: PeopleSource, signal: AbortSignal, checkVersions: boolean) {
      if (!await follow(source, signal)) return { complete: false, copied: 0, unread: 0 };
      let copied = 0, unread = 0;
      await eachLimited(followed(), async person => {
        // A copy is kept, and its note not read, while the listing just taken marks it unreadable.
        if (person.version !== null && unreadable(person.path)) return;
        try {
          let refused = false;
          // A person with no copy, or whose note was renamed, is copied now; any other note only when its version changed.
          if (person.version !== null && person.copiedFrom === person.path) {
            if (!checkVersions) return;
            // A photo that could not be opened may open now; the note's text does not say.
            if (!person.photoUnavailable) {
              // A note whose version cannot be checked on its own is read whole.
              const version = await source.noteVersion(person.path, signal)
                .catch(error => { signal.throwIfAborted(); refused = error instanceof VersionRefused; return undefined; });
              if (version === person.version) return;
              if (version === null) { unread++; return; }
            }
          }
          const profile = await source.readProfile(person.path, signal);
          // Obsidian reads a note whose properties it cannot read as one with none, and refuses its version: a copy GTD has
          // is kept until the version can be read, and the note is checked again at the next version check, as before (Plan 073).
          if (refused && store.profile(person.id, false)) return;
          if (profile.version === person.version && person.copiedFrom === person.path && !(person.photoUnavailable && profile.photo)) return;
          if (put(person.id, person.path, profile, person.version)) copied++;
        } catch { signal.throwIfAborted(); unread++; }
      });
      return { complete: true, copied, unread };
    },
    /** A command read the note at `path`: bring the person's copy up to it, unless it is the version copied already. */
    seen(id: string, path: string, profile: Profile & { version: string }) {
      const copy = store.transaction(() => store.profile(id, false));
      if (copy?.version !== profile.version || copy.notePath !== path) put(id, path, profile);
    },
    /** A save the source confirmed: show the saved value at once, then copy the note as it is now. */
    async saved(id: string, path: string, change: Partial<Profile>, read: () => Promise<Profile & { version: string }>) {
      store.transaction(() => {
        const copy = store.profile(id);
        if (copy) store.putProfile(id, { ...copy, ...change, copiedAt: now() });
      });
      // The note now differs from the version copied; if it cannot be read now, the next version check copies it.
      try { put(id, path, await read()); } catch { /* The next refresh copies the note. */ }
    },
  };
}
export type PeopleProfiles = ReturnType<typeof peopleProfiles>;

/** A Project or Area as the import reads it: its note's Relationships section, `null` when it has no note. */
export type ImportOwner = { id: string; title: string; section: string | null; missing?: boolean };
export type PeopleImport = { people: PersonState[]; roles: (RoleRow & { ownerId: string })[]; tables: { ownerId: string; baseline: string }[] };

/**
 * Read every People note and Relationships table exactly, or name what makes the import wait. Each Person is marked
 * so the first projection writes their ID into their note; a note declaring an ID already keeps it and is held.
 * A missing or empty section is no roles. A row must link to a note directly in the People folder.
 */
export function preparePeopleImport(notes: PersonEntry[], owners: ImportOwner[], readTable: ReadTable, newId: () => string):
  { problems: { title: string; reason: string }[] } | { problems: []; prepared: PeopleImport } {
  const people = notes.map(note => ({ id: newId(), name: personName(note.path), path: note.path, contact: note.contact }));
  const byPath = new Map(people.map(person => [person.path, person]));
  const problems: { title: string; reason: string }[] = [];
  const roles: PeopleImport['roles'] = [];
  const tables: PeopleImport['tables'] = [];
  for (const owner of owners) {
    if (owner.missing) { problems.push({ title: owner.title, reason: 'note_missing' }); continue; }
    if (!owner.section?.trim()) continue;
    const table = readTable(owner.section);
    if (!table) { problems.push({ title: owner.title, reason: 'table_unreadable' }); continue; }
    if (table.rows.some(row => !byPath.has(row.person))) { problems.push({ title: owner.title, reason: 'person_missing' }); continue; }
    tables.push({ ownerId: owner.id, baseline: owner.section });
    for (const row of table.rows)
      roles.push({ ownerId: owner.id, personId: byPath.get(row.person)!.id, role: row.role, cell: row.cell, line: row.line });
  }
  return problems.length ? { problems } : { problems: [], prepared: { people, roles, tables } };
}

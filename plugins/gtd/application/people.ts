/**
 * GTD's view of a person: its ID, a name, where its note is, and the contact it stands for in the People source, if any.
 * `path` is where the note was last seen; earlier paths still find the person. The profile is the source's, not GTD's.
 */
export type PersonState = { id: string; name: string; path: string; contact: string | null };
/** A person note as the People source lists it: its path, the Person ID it declares and its contact reference. */
export type PersonEntry = { path: string; id: string | null; contact: string | null };
/** Where GTD's People come from: the People folder today, a CRM plugin later. A profile read can sit beside `readPeople`. */
export interface PeopleSource {
  readPeople(signal: AbortSignal): Promise<{ complete: boolean; notes: PersonEntry[] }>;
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
          }
        }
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

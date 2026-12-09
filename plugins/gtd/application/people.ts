/** A person GTD knows. `path` is where their People note was last seen; earlier paths still find them. */
export type PersonState = { id: string; name: string; path: string };
/** One role on a Project or Area, in table order. `cell` and `line` keep the note's own text for an imported row. */
export type RoleRow = { personId: string; role: string; cell: string | null; line: string | null };
export type RoleChange = { person: string; operation: 'set'; role: string } | { person: string; operation: 'remove' };
export type RoleOutcome =
  | { state: 'applied' | 'unchanged' }
  | { state: 'invalid' | 'conflict' | 'person_missing' | 'outside_people_folder' };
export type PeopleJournalEntry = { requestId: string; command: 'set_role' | 'remove_role' | 'add_person'; ownerId: string | null;
  personId: string; before: string | null; after: string | null };

/** GTD's People and roles. Every call runs inside `transaction`. */
export interface PeopleStore {
  transaction<T>(run: () => T): T;
  person(id: string): PersonState | undefined;
  /** The Person a People note path refers to: their current note or an earlier one. */
  byPath(path: string): PersonState | undefined;
  addPerson(person: PersonState): void;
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
/** A Relationships table read exactly, or `null`. Each row names a People note path and keeps its own text. */
export type ReadTable = (section: string) => { rows: { person: string; role: string; cell: string; line: string }[] } | null;

export function peopleCommands(store: PeopleStore, isPersonPath: (path: string) => boolean, newId: () => string,
  committed: (ownerId: string) => void = () => {}) {
  const find = (ref: string) => store.person(ref) ?? store.byPath(ref);
  const add = (path: string, requestId: string, person: PersonState = { id: newId(), name: personName(path), path }) => {
    store.addPerson(person);
    store.journal({ requestId, command: 'add_person', ownerId: null, personId: person.id, before: null, after: path });
    return person;
  };
  return {
    find: (ref: string) => store.transaction(() => find(ref)),
    /** Of these People references, the note paths GTD has not yet seen. The caller checks they exist before giving them a role. */
    unseen: (changes: RoleChange[]) => store.transaction(() => changes.filter(change => change.operation === 'set' &&
      !find(change.person) && isPersonPath(change.person)).map(change => change.person)),
    /** People notes GTD has not seen become People. */
    discover(paths: string[]) {
      store.transaction(() => {
        const requestId = 'discover:' + newId();
        for (const path of paths) if (isPersonPath(path) && !store.byPath(path)) add(path, requestId);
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
              const seen: PersonState = { id: newId(), name: personName(change.person), path: change.person };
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
 * Read every People note and Relationships table exactly, or name what makes the import wait.
 * A missing or empty section is no roles. A row must link to a note directly in the People folder.
 */
export function preparePeopleImport(peoplePaths: string[], owners: ImportOwner[], readTable: ReadTable, newId: () => string):
  { problems: { title: string; reason: string }[] } | { problems: []; prepared: PeopleImport } {
  const people = peoplePaths.map(path => ({ id: newId(), name: personName(path), path }));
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

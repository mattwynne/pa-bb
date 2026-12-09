import type { PeopleJournalEntry, PeopleStore, PersonState, RoleOutcome, RoleRow } from '../application/people.ts';
import { pathKey } from '../core/path-key.ts';

/** An in-memory People store. A failed transaction restores the previous state. */
export function memoryPeopleStore() {
  let people = new Map<string, PersonState>();
  let paths = new Map<string, string>();
  let roles = new Map<string, RoleRow[]>();
  let requests = new Map<string, { fingerprint: string; outcome: RoleOutcome }>();
  let entries: PeopleJournalEntry[] = [];
  const store: PeopleStore = {
    transaction(run) {
      const saved = { people: new Map(people), paths: new Map(paths), roles: structuredClone(roles), requests: new Map(requests),
        entries: [...entries] };
      try { return run(); }
      catch (error) {
        ({ people, paths, roles, requests, entries } = saved);
        throw error;
      }
    },
    person: id => people.get(id),
    byPath: path => people.get(paths.get(pathKey(path)) ?? ''),
    addPerson(person) {
      people.set(person.id, { ...person });
      paths.set(pathKey(person.path), person.id);
    },
    follow(id, path, name, relink) {
      Object.assign(people.get(id)!, { path, name });
      paths.set(pathKey(path), id);
      for (const rows of roles.values()) for (const row of rows) if (row.personId === id)
        Object.assign(row, { cell: row.cell && relink(row.cell), line: row.line && relink(row.line) });
    },
    // This store keeps no projection state.
    declare() {},
    flag() {},
    roles: ownerId => (roles.get(ownerId) ?? []).map(row => ({ ...row })),
    rolesOf: personId => [...roles].flatMap(([ownerId, rows]) => rows.filter(row => row.personId === personId).map(row => ({ ownerId, role: row.role }))),
    setRole(ownerId, personId, role) {
      const rows = roles.get(ownerId) ?? [];
      const row = rows.find(row => row.personId === personId);
      if (row) Object.assign(row, { role, line: null });
      else rows.push({ personId, role, cell: null, line: null });
      roles.set(ownerId, rows);
    },
    removeRole(ownerId, personId) {
      roles.set(ownerId, (roles.get(ownerId) ?? []).filter(row => row.personId !== personId));
    },
    request: id => requests.get(id),
    recordRequest: (id, fingerprint, outcome) => { requests.set(id, { fingerprint, outcome }); },
    journal: entry => { entries.push(structuredClone(entry)); },
  };
  return { store, journal: () => [...entries].reverse() };
}

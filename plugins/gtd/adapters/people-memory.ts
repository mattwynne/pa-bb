import type { PeopleJournalEntry, PeopleStore, PersonState, RoleOutcome, RoleRow } from '../application/people.ts';
import { pathKey } from '../core/path-key.ts';

/** An in-memory People store. A failed transaction restores the previous state. */
export function memoryPeopleStore() {
  let people = new Map<string, PersonState>();
  let paths = new Map<string, string>();
  let roles = new Map<string, RoleRow[]>();
  let requests = new Map<string, { fingerprint: string; outcome: RoleOutcome }>();
  let entries: PeopleJournalEntry[] = [];
  let pending = new Set<string>();
  let undeclared = new Set<string>();
  let problems = new Map<string, string>();
  const store: PeopleStore = {
    transaction(run) {
      const saved = { people: new Map(people), paths: new Map(paths), roles: structuredClone(roles), requests: new Map(requests),
        entries: [...entries], pending: new Set(pending), undeclared: new Set(undeclared), problems: new Map(problems) };
      try { return run(); }
      catch (error) {
        ({ people, paths, roles, requests, entries, pending, undeclared, problems } = saved);
        throw error;
      }
    },
    person: id => people.get(id),
    byPath: path => people.get(paths.get(pathKey(path)) ?? ''),
    addPerson(person) {
      if (paths.has(pathKey(person.path))) throw new Error('Person path in use');
      people.set(person.id, { ...person });
      paths.set(pathKey(person.path), person.id);
      undeclared.add(person.id);
    },
    follow(id, path, name) {
      Object.assign(people.get(id)!, { path, name });
      paths.set(pathKey(path), id);
      for (const rows of roles.values()) for (const row of rows) if (row.personId === id) Object.assign(row, { cell: null, line: null });
    },
    declare(id, declared) { if (declared) undeclared.delete(id); else undeclared.add(id); },
    flag(id, problem) { if (problem) problems.set(id, problem); else problems.delete(id); },
    roles: ownerId => (roles.get(ownerId) ?? []).map(row => ({ ...row })),
    rolesOf: personId => [...roles].flatMap(([ownerId, rows]) => rows.filter(row => row.personId === personId).map(row => ({ ownerId, role: row.role }))),
    setRole(ownerId, personId, role) {
      const rows = roles.get(ownerId) ?? [];
      const row = rows.find(row => row.personId === personId);
      if (row) Object.assign(row, { role, line: null });
      else rows.push({ personId, role, cell: null, line: null });
      roles.set(ownerId, rows);
      pending.add(ownerId);
    },
    removeRole(ownerId, personId) {
      roles.set(ownerId, (roles.get(ownerId) ?? []).filter(row => row.personId !== personId));
      pending.add(ownerId);
    },
    request: id => requests.get(id),
    recordRequest: (id, fingerprint, outcome) => { requests.set(id, { fingerprint, outcome }); },
    journal: entry => { entries.push(structuredClone(entry)); },
  };
  return { store, journal: () => [...entries].reverse(), pending: () => [...pending], undeclared: () => [...undeclared],
    problem: (id: string) => problems.get(id) };
}

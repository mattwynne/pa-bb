import type { JournalEntry, ProjectOutcome, ProjectState, ProjectStore } from '../application/projects.ts';

/** An in-memory Project store. A failed transaction restores the previous state. */
export function memoryProjectStore() {
  let projects = new Map<string, ProjectState>();
  let requests = new Map<string, { fingerprint: string; outcome: ProjectOutcome }>();
  let entries: JournalEntry[] = [];
  const store: ProjectStore = {
    transaction(run) {
      const saved = { projects: new Map(projects), requests: new Map(requests), entries: [...entries] };
      try { return run(); }
      catch (error) {
        ({ projects, requests, entries } = saved);
        throw error;
      }
    },
    list: () => [...projects.values()],
    get: id => projects.get(id),
    save: project => { projects.set(project.id, structuredClone(project)); },
    request: id => requests.get(id),
    recordRequest: (id, fingerprint, outcome) => { requests.set(id, { fingerprint, outcome }); },
    journal: entry => { entries.push(structuredClone(entry)); },
  };
  return { store, journal: () => [...entries].reverse() };
}

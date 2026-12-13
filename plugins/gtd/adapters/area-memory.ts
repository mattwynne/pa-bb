import type { AreaJournalEntry, AreaOutcome, AreaStandard, AreaState, AreaStore } from '../application/areas.ts';
import { pathKey } from '../core/path-key.ts';

/** An in-memory Area store. A failed transaction restores the previous state. */
export function memoryAreaStore(initial: { area: AreaState; path: string }[] = []) {
  let areas = new Map(initial.map(({ area }) => [area.id, structuredClone(area)]));
  let paths = new Map(initial.map(({ area, path }) => [pathKey(path), area.id]));
  let requests = new Map<string, { fingerprint: string; outcome: AreaOutcome }>();
  let entries: AreaJournalEntry[] = [];
  let standards = new Map<string, AreaStandard>();
  const store: AreaStore = {
    transaction(run) {
      const saved = { areas: new Map(areas), paths: new Map(paths), requests: new Map(requests), entries: [...entries], standards: new Map(standards) };
      try { return run(); }
      catch (error) {
        ({ areas, paths, requests, entries, standards } = saved);
        throw error;
      }
    },
    list: () => [...areas.values()],
    get: id => areas.get(id),
    byPath: path => areas.get(paths.get(pathKey(path)) ?? ''),
    save: area => { areas.set(area.id, structuredClone(area)); },
    request: id => requests.get(id),
    recordRequest: (id, fingerprint, outcome) => { requests.set(id, { fingerprint, outcome }); },
    journal: entry => { entries.push(structuredClone(entry)); },
    standard: id => structuredClone(standards.get(id)),
    putStandard: (id, value) => { standards.set(id, structuredClone(value)); },
  };
  return { store, seed(area: AreaState, path: string) {
    if (paths.has(pathKey(path))) throw new Error('Area path in use');
    areas.set(area.id, structuredClone(area));
    paths.set(pathKey(path), area.id);
  }, journal: () => [...entries].reverse() };
}

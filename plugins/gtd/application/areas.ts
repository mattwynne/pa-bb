import type { ProjectCommands, ProjectOutcome, ProjectStore } from './projects.ts';

/** An Area of focus. A child Area is a nested note a Project is filed in; `folder` marks an Area that is only a folder. */
export type AreaState = { id: string; title: string; parentId: string | null; folder: boolean };
export type AreaOutcome =
  | { state: 'applied' | 'unchanged'; area: AreaState }
  | { state: 'exists' | 'not_found' | 'invalid' | 'conflict' };
export type AreaJournalEntry = { requestId: string; areaId: string; command: string; before: AreaState | null; after: AreaState };
/** A nested note to record as a child Area when a Project is filed in it. */
export type ChildArea = { parentId: string; title: string; path: string };

/** GTD's Area catalog. Every call runs inside `transaction`. */
export interface AreaStore {
  transaction<T>(run: () => T): T;
  list(): AreaState[];
  get(id: string): AreaState | undefined;
  /** The Area a path refers to: its current note or an earlier one. */
  byPath(path: string): AreaState | undefined;
  /** Insert a new Area known by this path. It needs no projection: its note is already where it is. */
  add(area: AreaState, path: string): void;
  /** Update, and mark the Area as needing projection. */
  save(area: AreaState): void;
  request(id: string): { fingerprint: string; outcome: AreaOutcome } | undefined;
  recordRequest(id: string, fingerprint: string, outcome: AreaOutcome): void;
  journal(entry: AreaJournalEntry): void;
}

/** The Area's Action list, kept by the existing Action store. */
export interface AreaActions { create(areaId: string, path: string): void }

const titleKey = (title: string) => title.normalize('NFC').toLocaleLowerCase('und');

export function areaCommands(store: AreaStore, projectStore: ProjectStore, projects: ProjectCommands, actions: AreaActions,
  rules: { title(title: string): boolean }, newId: () => string, committed: (areaId: string) => void = () => {}) {
  return {
    /** Rename a top-level Area that has a note. Its ID, Projects, Actions and links stay with it. */
    rename({ requestId, id, title }: { requestId: string; id: string; title: string }): AreaOutcome {
      const name = title.trim();
      const key = JSON.stringify(['rename', id, name]);
      const outcome = store.transaction(() => {
        const prior = store.request(requestId);
        if (prior) return prior.fingerprint === key ? prior.outcome : { state: 'conflict' } as const;
        const result = ((): AreaOutcome => {
          const before = store.get(id);
          if (!before) return { state: 'not_found' };
          if (before.parentId !== null || before.folder || !rules.title(name)) return { state: 'invalid' };
          if (before.title === name) return { state: 'unchanged', area: before };
          if (store.list().some(other => other.id !== id && other.parentId === null && titleKey(other.title) === titleKey(name)))
            return { state: 'exists' };
          const after = { ...before, title: name };
          store.save(after);
          store.journal({ requestId, areaId: id, command: 'rename', before, after });
          return { state: 'applied', area: after };
        })();
        store.recordRequest(requestId, key, result);
        return result;
      });
      if (outcome.state === 'applied') committed(outcome.area.id);
      return outcome;
    },
    /** File a Project in Areas. A nested note GTD does not yet know becomes a child Area in the same transaction. */
    fileProject({ requestId, projectId, areaIds, children = [] }: { requestId: string; projectId: string; areaIds: string[];
      children?: ChildArea[] }): ProjectOutcome {
      try {
        return projectStore.transaction(() => store.transaction(() => {
          const created: AreaState[] = [];
          const ids = children.map(child => {
            const known = store.byPath(child.path);
            if (known) return known.id;
            if (!store.get(child.parentId) || !rules.title(child.title)) throw new FilingRefused({ state: 'invalid' });
            const area: AreaState = { id: newId(), title: child.title, parentId: child.parentId, folder: false };
            store.add(area, child.path);
            actions.create(area.id, child.path);
            created.push(area);
            return area.id;
          });
          if ([...areaIds, ...ids].some(id => !store.get(id))) throw new FilingRefused({ state: 'invalid' });
          const outcome = projects.assign({ requestId, id: projectId, areaIds: [...areaIds, ...ids] });
          if (outcome.state !== 'applied') {
            if (created.length) throw new FilingRefused(outcome);
            return outcome;
          }
          for (const area of created) store.journal({ requestId, areaId: area.id, command: 'file_child', before: null, after: area });
          return outcome;
        }));
      } catch (error) {
        if (error instanceof FilingRefused) return error.outcome;
        throw error;
      }
    },
  };
}

class FilingRefused extends Error {
  constructor(readonly outcome: ProjectOutcome) { super('Project filing refused'); }
}
export type AreaCommands = ReturnType<typeof areaCommands>;

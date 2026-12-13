export type ProjectStatus = 'active' | 'deferred' | 'someday' | 'done';
export type ProjectState = { id: string; title: string; status: ProjectStatus; areaIds: string[]; deferUntil: string | null };
export type ProjectOutcome =
  | { state: 'applied' | 'unchanged'; project: ProjectState }
  | { state: 'exists' | 'not_found' | 'invalid' | 'conflict' };
/**
 * Who changed a Project's status: GTD's own RPC, which GTD's pages call and nothing else tells apart from a direct call to
 * it (`gtd`); an agent's tool, with the thread it called from (`agent`); or a note moved between status folders (`note`).
 * `null` when GTD cannot say, such as a call from another plugin (Plan 077).
 */
export type StatusRoute = { route: 'gtd' | 'note' } | { route: 'agent'; threadId?: string } | null;
export type JournalEntry = { requestId: string; projectId: string; command: string; before: ProjectState | null; after: ProjectState;
  route?: StatusRoute };

/** GTD's Project catalog. Every call runs inside `transaction`. */
export interface ProjectStore {
  transaction<T>(run: () => T): T;
  list(): ProjectState[];
  get(id: string): ProjectState | undefined;
  /** Insert or update, and mark the Project as needing projection. */
  save(project: ProjectState): void;
  request(id: string): { fingerprint: string; outcome: ProjectOutcome } | undefined;
  recordRequest(id: string, fingerprint: string, outcome: ProjectOutcome): void;
  journal(entry: JournalEntry): void;
}

/** The Project's Action list, kept by the existing Action store. */
export interface ProjectActions {
  create(projectId: string): void;
  /** Remove one open Action of a Project, or of an Area, and return its title. */
  take(projectId: string, actionId: string, requestId: string, kind?: 'project' | 'area'): string | undefined;
}

/** How GTD compares Project titles: in one Unicode form, without regard to letter case. */
export const titleKey = (title: string) => title.normalize('NFC').toLocaleLowerCase('und');
export const inNextActions = (project: Pick<ProjectState, 'status'>) => project.status === 'active';

/** Validation supplied by the caller, so this layer has no schema dependency. */
export type ProjectRules = { title(title: string): boolean; date(date: string): boolean };

export function projectCommands(store: ProjectStore, actions: ProjectActions, rules: ProjectRules, newId: () => string,
  committed: (projectId: string) => void = () => {}) {
  function run(requestId: string, fingerprint: unknown[], apply: () => ProjectOutcome, onCreated?: () => void) {
    const key = JSON.stringify(fingerprint);
    let fresh = false;
    const outcome = store.transaction(() => {
      const prior = store.request(requestId);
      if (prior) return prior.fingerprint === key ? prior.outcome : { state: 'conflict' } as const;
      const result = apply();
      store.recordRequest(requestId, key, result);
      fresh = true;
      return result;
    });
    if (outcome.state === 'applied') {
      committed(outcome.project.id);
      if (fresh) onCreated?.();
    }
    return outcome;
  }
  function titleProblem(title: string, except?: string): ProjectOutcome | undefined {
    if (!rules.title(title)) return { state: 'invalid' };
    if (store.list().some(other => other.id !== except && titleKey(other.title) === titleKey(title))) return { state: 'exists' };
  }
  function write(requestId: string, command: string, before: ProjectState | null, after: ProjectState, route?: StatusRoute): ProjectOutcome {
    if (before && JSON.stringify(before) === JSON.stringify(after)) return { state: 'unchanged', project: before };
    store.save(after);
    store.journal({ requestId, projectId: after.id, command, before, after, ...(route !== undefined && { route }) });
    return { state: 'applied', project: after };
  }
  function change(requestId: string, id: string, command: string, fingerprint: unknown[],
    next: (project: ProjectState) => ProjectState | ProjectOutcome, route?: StatusRoute) {
    return run(requestId, [command, id, ...fingerprint], () => {
      const before = store.get(id);
      if (!before) return { state: 'not_found' };
      const after = next(before);
      return 'state' in after ? after : write(requestId, command, before, after, route);
    });
  }
  function insert(requestId: string, command: string, title: string, areaIds: string[]) {
    const problem = titleProblem(title);
    if (problem) return problem;
    const id = newId();
    const project: ProjectState = { id, title, status: 'active', areaIds, deferUntil: null };
    const outcome = write(requestId, command, null, project);
    actions.create(id);
    return outcome;
  }
  const areas = (areaIds: readonly string[]) => [...new Set(areaIds)];
  const validAreas = (areaIds: readonly string[]) => areaIds.length <= 8 && areaIds.every(id => !!id);

  return {
    create({ requestId, title, areaIds = [] }: { requestId: string; title: string; areaIds?: string[] }, onCreated?: () => void) {
      const name = title.trim();
      return run(requestId, ['create', name, areaIds], () =>
        validAreas(areaIds) ? insert(requestId, 'create', name, areas(areaIds)) : { state: 'invalid' }, onCreated);
    },
    /** Create a Project from an open Project Action, in the same Areas, and remove the Action. */
    convertAction({ requestId, projectId, areaId, actionId, title }: { requestId: string; projectId?: string; areaId?: string;
      actionId: string; title?: string }, onCreated?: () => void) {
      try {
        return run(requestId, areaId ? ['convert_area', areaId, actionId, title] : ['convert', projectId, actionId, title], () => {
          // An Area's Action becomes a Project in that Area; a Project's, a Project in the same Areas.
          const areaIds = areaId ? [areaId] : store.get(projectId!)?.areaIds;
          if (!areaIds) return { state: 'not_found' };
          const taken = actions.take(areaId ?? projectId!, actionId, requestId, areaId ? 'area' : 'project');
          if (taken === undefined) return { state: 'not_found' };
          const outcome = insert(requestId, 'convert', title?.trim() || taken.trim(), areaIds);
          // Keep the Action when the new Project cannot be created.
          if (outcome.state !== 'applied') throw new ConversionRefused(outcome);
          return outcome;
        }, onCreated);
      } catch (error) {
        if (error instanceof ConversionRefused) return error.outcome;
        throw error;
      }
    },
    rename({ requestId, id, title }: { requestId: string; id: string; title: string }) {
      const name = title.trim();
      return change(requestId, id, 'rename', [name], project => titleProblem(name, id) ?? { ...project, title: name });
    },
    assign({ requestId, id, areaIds }: { requestId: string; id: string; areaIds: string[] }) {
      return change(requestId, id, 'assign', [areaIds], project =>
        validAreas(areaIds) ? { ...project, areaIds: areas(areaIds) } : { state: 'invalid' });
    },
    /** Every status change records who made it; the route is not part of the request's fingerprint. */
    setStatus({ requestId, id, status, route }: { requestId: string; id: string; status: Exclude<ProjectStatus, 'deferred'>; route: StatusRoute }) {
      return change(requestId, id, status === 'active' ? 'activate' : status, [], project => ({ ...project, status, deferUntil: null }), route);
    },
    defer({ requestId, id, date }: { requestId: string; id: string; date: string }) {
      return change(requestId, id, 'defer', [date], project =>
        rules.date(date) ? { ...project, status: 'deferred', deferUntil: date } : { state: 'invalid' });
    },
    /** Reactivate every deferred Project whose date has arrived. `today` is the local calendar date. */
    reactivateDue(today: string) {
      return store.transaction(() => store.list())
        .filter(project => project.status === 'deferred' && project.deferUntil !== null && project.deferUntil <= today)
        .map(project => change(`reactivate:${project.id}:${project.deferUntil}`, project.id, 'reactivate', [project.deferUntil],
          current => current.status === 'deferred' && current.deferUntil === project.deferUntil
            ? { ...current, status: 'active', deferUntil: null } : current));
    },
  };
}

class ConversionRefused extends Error {
  constructor(readonly outcome: ProjectOutcome) { super('Project conversion refused'); }
}
export type ProjectCommands = ReturnType<typeof projectCommands>;

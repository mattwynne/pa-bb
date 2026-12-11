import { ActionChangedError, GtdError, safeError } from '../domain/errors.ts';
import type { ProjectCommands } from './projects.ts';

type Target = { kind: 'project' | 'area'; source: string; id: string };
type Status = 'todo' | 'in_progress' | 'done';
type Listed = { line: number; text: string; status: Status; complete: boolean };
/** A change to an Action list as a front door asks for it: add, edit, delete, or undo a completion. */
export type ActionChangeInput = Target & { operation: 'add' | 'edit' | 'delete' | 'undoCompletion'; status?: Status; complete?: boolean };
/** The change that marks an Action in progress when a thread starts working on it. */
type InProgress = Target & { operation: 'edit'; line: number; version: string; status: 'in_progress'; complete?: undefined };
/** The change that puts back an Action a conversion removed. */
type Restore = Target & { operation: 'add'; text: string; contexts: string[] };
/** What a change to a list GTD keeps came to; any other answer is the reason it was not saved. */
type ListState = 'local' | 'applied' | 'unchanged' | 'pending' | 'needs_attention' | 'unavailable' | 'changed' | 'missing_action'
  | 'nested_actions' | 'invalid_section';

/** What the Action operations need: GTD's Action lists and catalog, BB's threads and helpers, and write admission. */
export type ActionPorts<C extends ActionChangeInput> = {
  /** GTD's copy of a Project's or Area's list: its TODO text, version and Action IDs, when GTD keeps it. */
  view(target: Target, signal: AbortSignal): { text: string; hash: string; ids: string[] } | undefined;
  /** Change a list GTD keeps under a request ID; `completed` hears the status a completion replaced. */
  change(requestId: string, target: Target, change: C | InProgress | Restore, signal: AbortSignal,
    completed?: (previous: Status | undefined, completionVersion: string) => void): ListState;
  /** Whether GTD has imported what a list of this kind belongs to, and the error that says it waits. */
  imported(kind: Target['kind']): boolean; waiting(): Error;
  /** The ID GTD has for the Project or Area that holds a list. */
  owner(target: Target): string | undefined;
  /** Why Obsidian's note does not show this Project's or Area's list, when it does not. */
  hold(id: string): { id: string; reason: string } | undefined;
  convert: ProjectCommands['convertAction']; prefixEmoji(id: string, signal: AbortSignal): Promise<unknown>;
  /** A Project name for an Action's words, from BB's naming helper; undefined when it gives none. */
  nameProject(action: string, signal: AbortSignal): Promise<string | undefined>;
  /** The action text parser: a section's Actions, the Action a conversion takes, and an Action's words and Contexts. */
  text: { list(section: string): Listed[]; prepare(section: string, line: number): { state: 'ready'; action: string } | { state: 'changed' | 'has_details' };
    split(text: string): { body: string; names: string[] } };
  /** BB's thread starts, built after these operations and bound once they are. */
  threads(): { start(input: { source: string; id: string; requestId: string }, signal: AbortSignal,
    workflow: { kind: Target['kind']; purpose: 'action'; line: number; version: string; readText(): Promise<string>; onCreated(): Promise<void> })
    : Promise<{ threadId: string }> };
  withWrite<T>(run: () => Promise<T>): Promise<T>; lifetime: AbortSignal;
  diagnose(stage: 'actions_read' | 'action_project_create', code: string): void;
  newOperationId(): string; newToken(): string; now(): number;
};

/** Each user operation on an Action, for every front door that offers it. */
export function actionOperations<C extends ActionChangeInput>(ports: ActionPorts<C>) {
  const { withWrite } = ports;
  // What a conversion removed, for 60 seconds, by undo token.
  const removals = new Map<string, { target: Target; text: string; expiresAt: number }>();
  /** GTD's copy of a list, or the error that says why there is none. */
  async function read(input: Target, signal: AbortSignal) {
    try {
      // Project and Area Action lists are both kept by GTD.
      if (!ports.imported(input.kind)) throw ports.waiting();
      const view = ports.view(input, signal);
      if (!view) throw new GtdError('invalid_source');
      return view;
    } catch (error) {
      const safe = safeError(error, signal);
      if (safe.code !== 'cancelled') ports.diagnose('actions_read', safe.code);
      throw safe;
    }
  }
  /** A list's Actions and its version. */
  async function list(input: Target, signal: AbortSignal) {
    const view = await read(input, signal);
    const { ids } = view;
    return { version: view.hash, actions: ports.text.list(view.text).map((action, index) =>
      ids ? { ...action, id: ids[index] } : action) };
  }
  /** Change a list, with the operation ID the caller supplies or a new one; `offerUndo` adds a completion's undo. */
  const change = (input: C | InProgress, signal: AbortSignal, operationId = ports.newOperationId(), offerUndo = false) => withWrite(async () => {
    if (!ports.imported(input.kind)) return { outcome: 'not_saved', operationId, reason: 'unavailable' } as const;
    let undo: { previousStatus: 'todo' | 'in_progress'; completionVersion: string } | undefined;
    const state = ports.change('direct:' + operationId, input, input, signal, (previousStatus, completionVersion) => {
      if (offerUndo && (previousStatus === 'todo' || previousStatus === 'in_progress') && input.operation === 'edit' &&
          (input.status === 'done' || input.complete === true)) undo = { previousStatus, completionVersion };
    });
    // `applied` is a change saved through Obsidian while it owned the list, repeated; GTD's import took that list in.
    if (state === 'local' || state === 'applied') return { outcome: 'saved_in_gtd', operationId, reason: undefined, ...undo } as const;
    if (state === 'unchanged') return { outcome: 'unchanged', operationId, reason: undefined } as const;
    // No change is recorded pending or needing attention, and none can be any more.
    return { outcome: 'not_saved', operationId, reason: state === 'pending' || state === 'needs_attention' ? 'unavailable' : state } as const;
  });
  /** A list as the panel shows it: with why Obsidian does not show it, when it does not. */
  async function readNote(input: Target, signal: AbortSignal) {
    const snapshot = await list(input, signal), notUpdated = ports.hold(input.id);
    return { ...snapshot, ...(notUpdated && { notUpdated }) };
  }
  return {
    read, list, change, readNote,
    /** Suggest a Project name for an Action. No note is changed. */
    async suggestProjectName(input: Target & { line: number; version: string }, signal: AbortSignal) {
      const request = AbortSignal.any([signal, ports.lifetime]);
      try {
        const { text, hash } = await read(input, request);
        if (hash !== input.version) return { state: 'changed' } as const;
        const prepared = ports.text.prepare(text, input.line);
        if (prepared.state !== 'ready') return { state: prepared.state };
        const name = await ports.nameProject(prepared.action, request);
        return name ? { state: 'suggested', name } as const : { state: 'name_unavailable' } as const;
      } catch {
        return { state: 'blocked' } as const;
      }
    },
    /** Make an Action a Project and remove it from its list, with a 60-second undo. */
    convertToProject: (input: Target & { line: number; version: string; name: string; operationId?: string }, signal: AbortSignal) =>
      withWrite(async () => {
        try {
          if (!ports.imported(input.kind)) return { state: 'blocked' } as const;
          // A Project's Action becomes a Project in the same Areas; an Area's, a Project in that Area.
          const ownerId = ports.owner(input);
          const view = ports.view(input, signal);
          if (!ownerId || !view) return { state: 'blocked' } as const;
          if (view.hash !== input.version) return { state: 'changed' } as const;
          const prepared = ports.text.prepare(view.text, input.line);
          if (prepared.state !== 'ready') return { state: prepared.state };
          const listed = ports.text.list(view.text);
          const index = listed.findIndex(action => action.line === input.line);
          const outcome = ports.convert({ requestId: input.operationId ?? ports.newOperationId(),
            ...(input.kind === 'project' ? { projectId: ownerId } : { areaId: ownerId }), actionId: view.ids[index], title: input.name });
          if (outcome.state === 'exists') return { state: 'exists' } as const;
          if (outcome.state !== 'applied' && outcome.state !== 'unchanged') return { state: 'blocked' } as const;
          const undoToken = ports.newToken();
          for (const [token, undo] of removals) if (undo.expiresAt <= ports.now()) removals.delete(token);
          if (removals.size >= 128) removals.delete(removals.keys().next().value!);
          removals.set(undoToken, { target: { kind: input.kind, source: input.source, id: ownerId },
            text: listed[index].text, expiresAt: ports.now() + 60_000 });
          if (outcome.state === 'applied') await ports.prefixEmoji(outcome.project.id, signal);
          return { state: 'converted', id: outcome.project.id, undoToken } as const;
        } catch (error) {
          ports.diagnose('action_project_create', safeError(error, signal).code);
          return { state: 'blocked' } as const;
        }
      }),
    /** Put back the Action a conversion removed, within its undo window. The new Project stays. */
    restoreConverted: ({ undoToken, operationId = ports.newOperationId() }: { undoToken: string; operationId?: string }, signal: AbortSignal) =>
      withWrite(async () => {
        const undo = removals.get(undoToken);
        removals.delete(undoToken);
        if (!undo || undo.expiresAt <= ports.now()) return { state: 'unavailable' } as const;
        const { body, names } = ports.text.split(undo.text);
        const state = ports.change('direct:' + operationId, undo.target, { ...undo.target, operation: 'add', text: body, contexts: names }, signal);
        return { state: state === 'local' || state === 'applied' ? 'restored' as const : 'unavailable' as const };
      }),
    /** Whether an undo window still open touches a note, its folder or a note inside it, which makes the one-time import wait. */
    ownershipEvidence({ source, path }: { source: string; path: string }) {
      const key = (value: string) => value.normalize('NFC').toLocaleLowerCase('und');
      const touches = (value: string) => [path, path.slice(0, -3)].some(candidate =>
        key(value) === key(candidate) || key(value).startsWith(key(candidate) + '/') || key(candidate).startsWith(key(value) + '/'));
      return { held: [...removals.values()].some(row => row.expiresAt > ports.now() && row.target.source === source && touches(row.target.id)) };
    },
    /** Start a personal thread working on an Action and mark the Action in progress. Each request starts at most one. */
    startThread: ({ kind, source, id, requestId, version, line }: Target & { requestId: string; version: string; line: number },
      signal: AbortSignal) => withWrite(async () => {
      const target = { kind, source, id };
      let actionStatusWarning: string | undefined;
      try {
        const result = await ports.threads().start({ source, id, requestId }, signal, {
          kind, purpose: 'action',
          line, version, readText: async () => {
            const snapshot = await readNote(target, signal);
            const action = snapshot.actions.find(action => action.line === line);
            if (snapshot.version !== version || !action) throw new ActionChangedError();
            return ports.text.split(action.text).body;
          },
          async onCreated() {
            try {
              // A new operation ID, so the change is never a replay: saved, unchanged or not saved.
              const saved = await change({ ...target, operation: 'edit', line, version, status: 'in_progress' }, signal);
              if (saved.outcome === 'saved_in_gtd' || saved.outcome === 'unchanged') return;
            } catch {
              // The action write path logs its own failure. Keep the confirmed thread available.
            }
            actionStatusWarning = 'Thread started. Refresh the action to check its status.';
          },
        });
        return actionStatusWarning ? { ...result, actionStatusWarning } : result;
      } catch (error) {
        if (error instanceof ActionChangedError) return { changed: true } as const;
        throw error;
      }
    }),
  };
}
export type ActionOperations = ReturnType<typeof actionOperations>;

import type { ProjectCommands } from './projects.ts';

type Ref = { source: string; id: string };
type Target = Ref & { kind: 'project' | 'area' };
type Status = 'todo' | 'in_progress' | 'done';
/** A request another BB plugin makes of GTD, as its queue keeps it. */
export type PluginRequest = { requestId: string } & (
  | { kind: 'project'; area: Ref; projectId: string; name: string }
  | { kind: 'add_action'; target: Target; text: string; contexts?: string[]; afterProject?: string }
  | { kind: 'change_action'; action: { addedBy: string } | { target: Target; text: string }; status: Status });
type Delivery = 'applied' | 'needs_attention' | 'retry' | 'unresolved';
/** The change a delivery asks of an Action list GTD keeps. */
type ListChange = (Target & { operation: 'add'; text: string; contexts?: string[] })
  | { operation: 'editById'; actionId: string; status: Status } | { operation: 'editByText'; text: string; status: Status };

/** What the plugin-request operations need: the queue, GTD's catalog and Action lists, and write admission. */
export type PluginRequestPorts = {
  /** The request queue, which is built with these operations' delivery and bound once it is. */
  queue(): {
    prior(caller: string, request: PluginRequest): 'accepted' | 'rejected' | undefined;
    accept(caller: string, request: PluginRequest, scope: string, target: string, dependency?: string): 'accepted' | 'rejected';
    request(caller: string, id: string): { scope: string; command: PluginRequest } | undefined;
    outcome(caller: string, id: string): 'pending' | 'applied' | 'needs_attention' | 'not_found';
    ownershipEvidence(vault: string, touches: (path: unknown) => boolean): { held: boolean; rows: unknown[] };
  };
  scope(): { source: string } | undefined; areasImported(): boolean;
  /** The ID GTD has for a Project or Area reference. */
  project(ref: Ref): string | undefined; area(ref: Ref): string | undefined;
  createProject: ProjectCommands['create']; alias(path: string, id: string): boolean;
  /** The Action lists GTD keeps: a list's owner, a request recorded against one, and a change to one. */
  lists: { owner(target: Target): { generation: string } | undefined; request(id: string): { generation: string; action_id: string } | undefined;
    change(requestId: string, target: Target, change: ListChange, signal: AbortSignal): string };
  /** Whether an undo window still open touches a note. */
  undoOpen(source: string, touches: (path: unknown) => boolean): boolean;
  /** An Action's words with these Contexts linked, as GTD writes them; the parser is the one Inbox Zero also uses. */
  withContexts(text: string, contexts?: string[]): string;
  withWrite<T>(run: () => Promise<T>): Promise<T>; closing(): boolean; digest(value: string): string;
};

/** Each operation another BB plugin can ask of GTD's request queue, and the delivery the queue runs. */
export function pluginRequestOperations(ports: PluginRequestPorts) {
  const { queue, lists } = ports;
  /** The Action a change request names, by its words or by the request that added it. */
  function namedAction(caller: string, action: Extract<PluginRequest, { kind: 'change_action' }>['action']) {
    if ('target' in action) return { target: action.target, text: action.text };
    const addition = queue().request(caller, action.addedBy);
    if (addition?.command.kind !== 'add_action') return;
    return { target: addition.command.target, text: ports.withContexts(addition.command.text, addition.command.contexts) };
  }
  return {
    /** Accept a request, or answer what a request with its ID was answered. */
    submit: (caller: string, command: PluginRequest, signal: AbortSignal) => ports.withWrite(async () => {
      const prior = queue().prior(caller, command);
      if (prior) return prior;
      const dependency = command.kind === 'add_action' ? command.afterProject
        : command.kind === 'change_action' && 'addedBy' in command.action ? command.action.addedBy : undefined;
      const prerequisite = dependency ? queue().request(caller, dependency) : undefined;
      const originalTarget = command.kind === 'project' ? { kind: 'project' as const, source: command.area.source, id: command.projectId }
        : command.kind === 'add_action' ? command.target : 'target' in command.action ? command.action.target
          : prerequisite?.command.kind === 'add_action' ? prerequisite.command.target : undefined;
      if (!originalTarget || dependency && !prerequisite) return 'rejected' as const;
      if (command.kind === 'add_action' && prerequisite && (prerequisite.command.kind !== 'project' ||
          originalTarget.kind !== 'project' || prerequisite.command.projectId !== originalTarget.id || prerequisite.command.area.source !== originalTarget.source))
        return 'rejected' as const;
      const local = ports.scope();
      if (!local || signal.aborted || ports.closing() || originalTarget.source !== local.source) return 'rejected' as const;
      // Area Actions, and Projects filed in an Area, need the Areas imported.
      if ((originalTarget.kind === 'area' || command.kind === 'project') && !ports.areasImported()) return 'rejected' as const;
      if (command.kind === 'project' && !ports.area(command.area)) return 'rejected' as const;
      // An Action, or an edit of the Action a request added, may follow a Project request GTD has accepted but not yet created.
      const bound = originalTarget.kind === 'project' ? ports.project(originalTarget) : ports.area(originalTarget);
      const afterProject = prerequisite?.command.kind === 'project' || prerequisite?.command.kind === 'add_action' &&
        !!prerequisite.command.afterProject && queue().request(caller, prerequisite.command.afterProject)?.command.kind === 'project';
      if (command.kind !== 'project' && !bound && !afterProject) return 'rejected' as const;
      return queue().accept(caller, command, 'gtd-catalog', JSON.stringify([originalTarget.source, bound ?? originalTarget.id]), dependency);
    }),
    /** Deliver one accepted request; the queue calls this and records what it answers. */
    deliver: (command: PluginRequest, scope: string, caller: string, prepared: string | null, signal: AbortSignal) =>
      ports.withWrite(async (): Promise<Delivery> => {
        const actionTarget = command.kind === 'add_action' ? command.target
          : command.kind === 'change_action' ? namedAction(caller, command.action)?.target : undefined;
        // Requests wait for the one-time import; submit accepts none before it.
        if (!ports.scope() || actionTarget?.kind === 'area' && !ports.areasImported()) return 'retry';
        if (command.kind === 'project') {
          // A Project request from Inbox Zero is applied once GTD commits it. Its proposed path stays a reference.
          if (prepared || scope !== 'gtd-catalog') return 'needs_attention';
          if (!ports.areasImported()) return 'retry';
          const area = ports.area(command.area);
          if (!area) return 'needs_attention';
          const outcome = ports.createProject({ requestId: 'plugin:' + command.requestId, title: command.name, areaIds: [area] });
          if ((outcome.state === 'applied' || outcome.state === 'unchanged') && ports.alias(command.projectId, outcome.project.id)) return 'applied';
          return 'needs_attention';
        }
        if (!actionTarget) return 'needs_attention';
        const row = lists.owner(actionTarget);
        if (!row || prepared || scope !== 'gtd-catalog' && scope !== 'production:' + row.generation) return 'needs_attention';
        const action = command.kind === 'change_action' ? namedAction(caller, command.action) : undefined;
        const prerequisite = command.kind === 'change_action' && 'addedBy' in command.action
          ? lists.request('plugin:' + command.action.addedBy) : undefined;
        if (command.kind === 'change_action' && (!action || 'addedBy' in command.action && prerequisite?.generation !== row.generation))
          return 'needs_attention';
        const requestId = 'plugin:' + command.requestId;
        const state = command.kind === 'add_action'
          ? lists.change(requestId, actionTarget, { ...actionTarget, operation: 'add', text: command.text, contexts: command.contexts }, signal)
          : lists.change(requestId, actionTarget,
            prerequisite ? { operation: 'editById', actionId: prerequisite.action_id, status: command.status }
              : { operation: 'editByText', text: action!.text, status: command.status }, signal);
        // ADR 0010: a GTD-owned Action is applied at commit. Requests recorded earlier keep their outcome.
        if (state === 'pending') return 'retry';
        return state === 'local' || state === 'applied' || state === 'unchanged' ? 'applied' : 'needs_attention';
      }),
    /** Where a caller's request is: pending, applied, needing attention (its own or a request it waits on), or not found. */
    outcome: (caller: string, requestId: string) => queue().outcome(caller, requestId),
    /** Whether GTD's Action store has committed a caller's request. */
    commitState(caller: string, requestId: string) {
      const request = queue().request(caller, requestId);
      return request && lists.request('plugin:' + requestId) ? 'committed' as const : 'not_found' as const;
    },
    /** Accepted plugin requests and undo windows that touch a note, which make the one-time import wait. */
    ownershipEvidence({ source, path }: { source: string; path: string }) {
      const key = (value: string) => value.normalize('NFC').toLocaleLowerCase('und');
      const touches = (value: unknown) => typeof value === 'string' && [path, path.slice(0, -3)].some(candidate =>
        key(value) === key(candidate) || key(value).startsWith(key(candidate) + '/') || key(candidate).startsWith(key(value) + '/'));
      const commands = queue().ownershipEvidence(source, touches);
      const undo = ports.undoOpen(source, touches);
      return { revision: ports.digest(JSON.stringify(commands.rows)), held: commands.held || undo };
    },
  };
}

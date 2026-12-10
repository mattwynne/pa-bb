import { createHash, randomUUID } from 'node:crypto';
import { noteOperationId } from '../core/operation-id.ts';
import { nameActionProject } from '../core/action-project-name.ts';
import { registerActionTools } from '../core/action-tools.ts';
import { listActions, prepareActionProject, type ActionChange, type ActionTarget } from '../core/actions.ts';
import { experimental_PluginRpcRefusal, type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { mutations, type Command } from '../core/mutations.ts';
import { splitActionContexts, withActionContexts } from '../core/contexts.ts';
import { rpcContract } from '../contract.ts';
import { GtdError, safeError } from '../core/model.ts';
import type { Gtd } from './compose.ts';
import type { ProjectSurface } from './projects.ts';
import { type Handlers } from './answers.ts';
type NoteActionChange = z.output<typeof rpcContract.changeNoteAction.input>['change'];
type UndoCompletion = Extract<NoteActionChange, { operation: 'undoCompletion' }>;
type ActionProjectConversion = typeof rpcContract.createProjectFromAction;
type ActionProjectSuggestion = typeof rpcContract.suggestActionProjectName;
type ActionProjectUndo = typeof rpcContract.undoActionProjectRemoval;

type Observe = Parameters<typeof registerActionTools>[2];
export function actionSurface(guarded: BbPluginApi, gtd: Gtd, { prefixCatalogEmoji }: Pick<ProjectSurface, 'prefixCatalogEmoji'>, observeAction: Observe) {
  const { writes, diagnose, catalog, areaCatalog, ready, localProject, localArea, production, projects, inStepView, schedule, imports } = gtd;
  const actionRemovals = new Map<string, { target: ActionTarget; text: string; expiresAt: number }>();
  const suggestActionProjectName = async (input: z.output<ActionProjectSuggestion['input']>,
    signal: AbortSignal): Promise<z.output<ActionProjectSuggestion['output']>> => {
    const request = AbortSignal.any([signal, writes.lifetime]);
    try {
      const { text, hash } = await readActions(input, request);
      if (hash !== input.version) return { state: 'changed' };
      const prepared = prepareActionProject(text, input.line);
      if (prepared.state !== 'ready') return { state: prepared.state };
      const name = await nameActionProject(guarded, prepared.action, request);
      return name ? { state: 'suggested', name } : { state: 'name_unavailable' };
    } catch {
      return { state: 'blocked' };
    }
  };
  const createProjectFromAction = (input: z.output<ActionProjectConversion['input']>, signal: AbortSignal) =>
    writes.withWrite(async (): Promise<z.output<ActionProjectConversion['output']>> => {
      try {
        if (!catalog.scope() || input.kind === 'area' && !ready.areas()) return { state: 'blocked' };
        // A Project's Action becomes a Project in the same Areas; an Area's, a Project in that Area.
        const ownerId = input.kind === 'project' ? localProject(input)?.project.id : localArea(input)?.area.id;
        const view = production.localActions(input, signal);
        if (!ownerId || !view) return { state: 'blocked' };
        if (view.hash !== input.version) return { state: 'changed' };
        const prepared = prepareActionProject(view.text, input.line);
        if (prepared.state !== 'ready') return { state: prepared.state };
        const listed = listActions(view.text);
        const index = listed.findIndex(action => action.line === input.line);
        const outcome = projects.convertAction({ requestId: input.operationId ?? noteOperationId(),
          ...(input.kind === 'project' ? { projectId: ownerId } : { areaId: ownerId }), actionId: view.ids[index], title: input.name });
        if (outcome.state === 'exists') return { state: 'exists' };
        if (outcome.state !== 'applied' && outcome.state !== 'unchanged') return { state: 'blocked' };
        const undoToken = randomUUID();
        for (const [token, undo] of actionRemovals) if (undo.expiresAt <= Date.now()) actionRemovals.delete(token);
        if (actionRemovals.size >= 128) actionRemovals.delete(actionRemovals.keys().next().value!);
        actionRemovals.set(undoToken, { target: { kind: input.kind, source: input.source, id: ownerId },
          text: listed[index].text, expiresAt: Date.now() + 60_000 });
        if (outcome.state === 'applied') await prefixCatalogEmoji(outcome.project.id, signal);
        return { state: 'converted', id: outcome.project.id, undoToken };
      } catch (error) {
        diagnose('action_project_create', safeError(error, signal).code);
        return { state: 'blocked' };
      }
    });
  const undoActionProjectRemoval = ({ undoToken, operationId = noteOperationId() }: z.output<ActionProjectUndo['input']>, signal: AbortSignal) =>
    writes.withWrite(async (): Promise<z.output<ActionProjectUndo['output']>> => {
      const undo = actionRemovals.get(undoToken);
      actionRemovals.delete(undoToken);
      if (!undo || undo.expiresAt <= Date.now()) return { state: 'unavailable' };
      const { body, names } = splitActionContexts(undo.text);
      const state = production.changeLocal('direct:' + operationId, undo.target,
        { ...undo.target, operation: 'add', text: body, contexts: names }, signal);
      return { state: state === 'local' || state === 'applied' ? 'restored' : 'unavailable' };
    });
  const readActions = async (input: ActionTarget, signal: AbortSignal): Promise<{ text: string; hash: string; ids?: string[] }> => {
    try {
      // Project and Area Action lists are both kept by GTD.
      if (!catalog.scope() || input.kind === 'area' && !areaCatalog.imported()) throw imports.importWaiting();
      const view = production.localActions(input, signal);
      if (!view) throw new GtdError('invalid_source');
      return view;
    } catch (error) {
      const safe = safeError(error, signal);
      if (safe.code !== 'cancelled') diagnose('actions_read', safe.code);
      throw safe;
    }
  };
  const actionPorts = {
    async list(input: ActionTarget, signal: AbortSignal) {
      const view = await readActions(input, signal);
      const { ids } = view;
      return { version: view.hash, actions: listActions(view.text).map((action, index) =>
        ids ? { ...action, id: ids[index] } : action) };
    },
    change: (input: ActionChange | (ActionTarget & UndoCompletion), signal: AbortSignal,
      operationId = noteOperationId(), offerUndo = false) => writes.withWrite(async () => {
      if (!catalog.scope() || input.kind === 'area' && !areaCatalog.imported())
        return { outcome: 'not_saved', operationId, reason: 'unavailable' } as const;
      let undo: { previousStatus: 'todo' | 'in_progress'; completionVersion: string } | undefined;
      const state = production.changeLocal('direct:' + operationId, input, input, signal, (previousStatus, completionVersion) => {
        if (offerUndo && (previousStatus === 'todo' || previousStatus === 'in_progress') && input.operation === 'edit' &&
            (input.status === 'done' || input.complete === true)) undo = { previousStatus, completionVersion };
      });
      if (state === 'local') return { outcome: 'saved_in_gtd', operationId, reason: undefined, ...undo } as const;
      if (state === 'applied') return { outcome: 'saved_locally_pending_sync', operationId, reason: undefined } as const;
      if (state === 'unchanged') return { outcome: 'unchanged', operationId, reason: undefined } as const;
      if (state === 'pending' || state === 'needs_attention') return { outcome: 'uncertain', operationId, reason: undefined } as const;
      return { outcome: 'not_saved', operationId, reason: state } as const;
    }),
  };
  registerActionTools(guarded, actionPorts, observeAction);
  const readNoteActions = async (input: ActionTarget, signal: AbortSignal) => {
    try {
      const snapshot = await actionPorts.list(input, signal), notUpdated = inStepView.hold(input.id, 'todo');
      return { ...snapshot, ...(notUpdated && { notUpdated }) };
    } catch {
      if (input.kind === 'project') throw new Error('Could not load this Project’s actions. Open it from the GTD list.');
      throw new Error('Could not load actions. Check the Area note in Obsidian.');
    }
  };
  function commandAction(caller: string, action: Extract<Command, { kind: 'change_action' }>['action']) {
    if ('target' in action) return { target: action.target, text: action.text };
    const addition = mutationQueue.request(caller, action.addedBy);
    if (addition?.command.kind !== 'add_action') return;
    return { target: addition.command.target, text: withActionContexts(addition.command.text, '', addition.command.contexts) };
  }
  const mutationQueue: ReturnType<typeof mutations> = mutations(schedule.recorded, (command, scope, caller, prepared, signal) =>
    writes.withWrite(async () => {
      const actionTarget = command.kind === 'add_action' ? command.target
        : command.kind === 'change_action' ? commandAction(caller, command.action)?.target : undefined;
      // Requests wait for the one-time import; submitMutation accepts none before it.
      if (!catalog.scope() || actionTarget?.kind === 'area' && !areaCatalog.imported()) return 'retry';
      if (command.kind === 'project') {
        // A Project request from Inbox Zero is applied once GTD commits it. Its proposed path stays a reference.
        if (prepared || scope !== 'gtd-catalog') return 'needs_attention';
        if (!areaCatalog.imported()) return 'retry';
        const area = localArea(command.area);
        if (!area) return 'needs_attention';
        const outcome = projects.create({ requestId: 'plugin:' + command.requestId, title: command.name, areaIds: [area.area.id] });
        if ((outcome.state === 'applied' || outcome.state === 'unchanged') && catalog.alias(command.projectId, outcome.project.id)) return 'applied';
        return 'needs_attention';
      }
      if (!actionTarget) return 'needs_attention';
      const row = production.localRow(actionTarget);
      if (!row || prepared || scope !== 'gtd-catalog' && scope !== 'production:' + row.generation) return 'needs_attention';
      const action = command.kind === 'change_action' ? commandAction(caller, command.action) : undefined;
      const prerequisite = command.kind === 'change_action' && 'addedBy' in command.action
        ? production.request('plugin:' + command.action.addedBy) : undefined;
      if (command.kind === 'change_action' && (!action || 'addedBy' in command.action && prerequisite?.generation !== row.generation))
        return 'needs_attention';
      const requestId = 'plugin:' + command.requestId;
      const state = command.kind === 'add_action'
        ? production.changeLocal(requestId, actionTarget, { ...actionTarget, operation: 'add', text: command.text, contexts: command.contexts }, signal)
        : production.changeLocal(requestId, actionTarget,
          prerequisite ? { operation: 'editById', actionId: prerequisite.action_id, status: command.status }
            : { operation: 'editByText', text: action!.text, status: command.status }, signal);
      // ADR 0010: a GTD-owned Action is applied at commit. Requests recorded earlier keep their outcome.
      if (state === 'pending') return 'retry';
      return state === 'local' || state === 'applied' || state === 'unchanged' ? 'applied' : 'needs_attention';
    }));

  const submitMutation = (caller: string, command: Command, signal: AbortSignal) => writes.withWrite(async () => {
    const prior = mutationQueue.prior(caller, command);
    if (prior) return prior;
    const dependency = command.kind === 'add_action' ? command.afterProject
      : command.kind === 'change_action' && 'addedBy' in command.action ? command.action.addedBy : undefined;
    const prerequisite = dependency ? mutationQueue.request(caller, dependency) : undefined;
    const originalTarget = command.kind === 'project' ? { kind: 'project' as const, source: command.area.source, id: command.projectId }
      : command.kind === 'add_action' ? command.target : 'target' in command.action ? command.action.target
        : prerequisite?.command.kind === 'add_action' ? prerequisite.command.target : undefined;
    if (!originalTarget || dependency && !prerequisite) return 'rejected' as const;
    if (command.kind === 'add_action' && prerequisite && (prerequisite.command.kind !== 'project' ||
        originalTarget.kind !== 'project' || prerequisite.command.projectId !== originalTarget.id || prerequisite.command.area.source !== originalTarget.source))
      return 'rejected' as const;
    const local = catalog.scope();
    if (!local || signal.aborted || writes.closing() || originalTarget.source !== local.source) return 'rejected' as const;
    // Area Actions, and Projects filed in an Area, need the Areas imported.
    if ((originalTarget.kind === 'area' || command.kind === 'project') && !areaCatalog.imported()) return 'rejected' as const;
    if (command.kind === 'project' && !localArea(command.area)) return 'rejected' as const;
    // An Action, or an edit of the Action a request added, may follow a Project request GTD has accepted but not yet created.
    const bound = originalTarget.kind === 'project' ? localProject(originalTarget)?.project.id : localArea(originalTarget)?.area.id;
    const afterProject = prerequisite?.command.kind === 'project' || prerequisite?.command.kind === 'add_action' &&
      !!prerequisite.command.afterProject && mutationQueue.request(caller, prerequisite.command.afterProject)?.command.kind === 'project';
    if (command.kind !== 'project' && !bound && !afterProject) return 'rejected' as const;
    return mutationQueue.accept(caller, command, 'gtd-catalog', JSON.stringify([originalTarget.source, bound ?? originalTarget.id]), dependency);
  });
  function mutationCaller(caller: { kind: string; pluginId?: string }) {
    if (caller.kind !== 'plugin' || !caller.pluginId)
      throw new experimental_PluginRpcRefusal({ code: 'forbidden', message: 'Only BB plugins can submit or read these GTD commands.' });
    return caller.pluginId;
  }
  const changeNoteAction = async ({ operationId, change, ...input }: z.output<typeof rpcContract.changeNoteAction.input>,
    signal: AbortSignal, offerUndo = true): Promise<z.output<typeof rpcContract.changeNoteAction.output>> => {
    try {
      const result = await actionPorts.change({ ...input, ...change }, signal, operationId, offerUndo);
      const { outcome } = result;
      if (outcome === 'not_saved') {
        const { reason } = result;
        return reason ? { outcome, reason: reason === 'nested_actions' ? 'unavailable' : reason } : { outcome };
      }
      if ((outcome === 'saved_locally_pending_sync' || outcome === 'saved_in_gtd') && 'completionVersion' in result && result.completionVersion)
        return { outcome, completionVersion: result.completionVersion,
          ...(result.previousStatus === 'in_progress' ? { previousStatus: result.previousStatus } : {}) };
      return { outcome };
    } catch {
      return { outcome: 'not_saved', reason: 'unavailable' };
    }
  };
  /** Accepted plugin commands and undo windows that touch a note, which make the one-time import wait. */
  function ownershipEvidence({ source, path }: { source: string; path: string }) {
    const key = (value: string) => value.normalize('NFC').toLocaleLowerCase('und');
    const touches = (value: unknown) => typeof value === 'string' && [path, path.slice(0, -3)].some(candidate =>
      key(value) === key(candidate) || key(value).startsWith(key(candidate) + '/') || key(candidate).startsWith(key(value) + '/'));
    const commands = mutationQueue.ownershipEvidence(source, touches);
    const undo = [...actionRemovals.values()].some(row => row.expiresAt > Date.now() && row.target.source === source && touches(row.target.id));
    return { revision: createHash('sha256').update(JSON.stringify(commands.rows)).digest('hex'),
      held: commands.held || undo };
  }
  return { readActions, ownershipEvidence, actionPorts, readNoteActions, suggestActionProjectName, createProjectFromAction, undoActionProjectRemoval, mutationQueue, rpc: {
      requestProjectCreation: (input, context) => submitMutation(mutationCaller(context.experimental_caller),
        { ...input, kind: 'project' }, context.experimental_signal),
      addAction: (input, context) => submitMutation(mutationCaller(context.experimental_caller),
        { ...input, kind: 'add_action' }, context.experimental_signal),
      changeAction: (input, context) => submitMutation(mutationCaller(context.experimental_caller),
        { ...input, kind: 'change_action' }, context.experimental_signal),
      mutationOutcome: ({ requestId }, context) => mutationQueue.outcome(mutationCaller(context.experimental_caller), requestId),
      mutationCommitState: ({ requestId }, context) => {
        const request = mutationQueue.request(mutationCaller(context.experimental_caller), requestId);
        return request && production.request('plugin:' + requestId) ? 'committed' : 'not_found';
      },
      async listActions(input, context) {
        const result = await readNoteActions(input, context.experimental_signal);
        return result.actions.map(({ text, status }) => ({ text, status }));
      },
      readNoteActions: (input, context) => readNoteActions(input, context.experimental_signal),
      changeNoteAction: (input, context) => changeNoteAction(input, context.experimental_signal),
      suggestActionProjectName: (input, context) => suggestActionProjectName(input, context.experimental_signal),
      createProjectFromAction: (input, context) => createProjectFromAction(input, context.experimental_signal),
      undoActionProjectRemoval: (input, context) => undoActionProjectRemoval(input, context.experimental_signal),
      readAreaActions: (input, context) => readNoteActions({ ...input, kind: 'area' }, context.experimental_signal),
      changeAreaAction: (input, context) => changeNoteAction({ ...input, kind: 'area' }, context.experimental_signal, false),
  } satisfies Partial<Handlers> };
}
export type ActionSurface = ReturnType<typeof actionSurface>;

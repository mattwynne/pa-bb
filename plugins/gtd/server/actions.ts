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
import { actionOperations, type ActionChangeInput, type ActionPorts } from '../application/action-operations.ts';
import { pluginRequestOperations } from '../application/plugin-requests.ts';
import { late } from '../application/late.ts';
import type { Gtd } from './compose.ts';
import type { ProjectSurface } from './projects.ts';
import { type Handlers } from './answers.ts';
type NoteActionChange = z.output<typeof rpcContract.changeNoteAction.input>['change'];
type UndoCompletion = Extract<NoteActionChange, { operation: 'undoCompletion' }>;
type ThreadStarts = ReturnType<ActionPorts<ActionChangeInput>['threads']>;

type Observe = Parameters<typeof registerActionTools>[2];
/** Registers the Actions and plugin-request front doors. Each parses, calls one operation and formats its answer. */
export function actionSurface(guarded: BbPluginApi, gtd: Gtd, { prefixCatalogEmoji }: Pick<ProjectSurface, 'prefixCatalogEmoji'>, observeAction: Observe) {
  const { writes, diagnose, catalog, areaCatalog, ready, localProject, localArea, production, projects, inStepView, schedule, imports } = gtd;
  const threads = late<ThreadStarts>('action thread start');
  const actions = actionOperations<ActionChange | (ActionTarget & UndoCompletion)>({
    view: (target, signal) => production.localActions(target, signal), change: production.changeLocal,
    imported: kind => !!catalog.scope() && (kind !== 'area' || areaCatalog.imported()), waiting: imports.importWaiting,
    owner: target => target.kind === 'project' ? localProject(target)?.project.id : localArea(target)?.area.id,
    hold: id => inStepView.hold(id, 'todo'), convert: projects.convertAction, prefixEmoji: prefixCatalogEmoji,
    nameProject: (action, signal) => nameActionProject(guarded, action, signal),
    text: { list: listActions, prepare: prepareActionProject, split: splitActionContexts }, threads: threads.get,
    withWrite: writes.withWrite, lifetime: writes.lifetime, diagnose,
    newOperationId: () => noteOperationId(), newToken: () => randomUUID(), now: () => Date.now(),
  });
  const actionPorts = { list: actions.list, change: actions.change };
  registerActionTools(guarded, actionPorts, observeAction);
  const queue = late<ReturnType<typeof mutations>>('plugin request queue');
  const requests = pluginRequestOperations({ queue: queue.get, scope: catalog.scope, areasImported: areaCatalog.imported,
    project: ref => localProject(ref)?.project.id, area: ref => localArea(ref)?.area.id,
    createProject: projects.create, alias: catalog.alias,
    lists: { owner: production.localRow, request: production.request, change: production.changeLocal },
    undoOpen: actions.undoOpen, withContexts: (text, contexts) => withActionContexts(text, '', contexts),
    withWrite: writes.withWrite, closing: writes.closing, digest: value => createHash('sha256').update(value).digest('hex') });
  const mutationQueue = mutations(schedule.recorded, requests.deliver);
  queue.bind(mutationQueue);
  function mutationCaller(caller: { kind: string; pluginId?: string }) {
    if (caller.kind !== 'plugin' || !caller.pluginId)
      throw new experimental_PluginRpcRefusal({ code: 'forbidden', message: 'Only BB plugins can submit or read these GTD commands.' });
    return caller.pluginId;
  }
  /** The panel's and Inbox Zero's list reads, in words for the kind of note when GTD cannot read it. */
  async function noteRead<T>(kind: ActionTarget['kind'], read: () => Promise<T>) {
    try { return await read(); }
    catch {
      if (kind === 'project') throw new Error('Could not load this Project’s actions. Open it from the GTD list.');
      throw new Error('Could not load actions. Check the Area note in Obsidian.');
    }
  }
  /** A change as the panel shows it: no operation ID, nested actions as unavailable, and a completion's undo. */
  async function noteChange(save: () => ReturnType<typeof actions.change>): Promise<z.output<typeof rpcContract.changeNoteAction.output>> {
    try {
      const result = await save();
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
  }
  return { readActions: actions.read, ownershipEvidence: requests.ownershipEvidence, actionPorts, actions: { ...actions, threads }, mutationQueue, rpc: {
      requestProjectCreation: (input, context) => requests.submit(mutationCaller(context.experimental_caller),
        { ...input, kind: 'project' } satisfies Command, context.experimental_signal),
      addAction: (input, context) => requests.submit(mutationCaller(context.experimental_caller),
        { ...input, kind: 'add_action' } satisfies Command, context.experimental_signal),
      changeAction: (input, context) => requests.submit(mutationCaller(context.experimental_caller),
        { ...input, kind: 'change_action' } satisfies Command, context.experimental_signal),
      mutationOutcome: ({ requestId }, context) => requests.outcome(mutationCaller(context.experimental_caller), requestId),
      mutationCommitState: ({ requestId }, context) => requests.commitState(mutationCaller(context.experimental_caller), requestId),
      async listActions(input, context) {
        const result = await noteRead(input.kind, () => actions.readNote(input, context.experimental_signal));
        return result.actions.map(({ text, status }) => ({ text, status }));
      },
      readNoteActions: (input, context) => noteRead(input.kind, () => actions.readNote(input, context.experimental_signal)),
      changeNoteAction: ({ operationId, change, ...input }, context) =>
        noteChange(() => actions.change({ ...input, ...change }, context.experimental_signal, operationId, true)),
      suggestActionProjectName: (input, context) => actions.suggestProjectName(input, context.experimental_signal),
      createProjectFromAction: (input, context) => actions.convertToProject(input, context.experimental_signal),
      undoActionProjectRemoval: (input, context) => actions.restoreConverted(input, context.experimental_signal),
      readAreaActions: (input, context) => noteRead('area', () => actions.readNote({ ...input, kind: 'area' }, context.experimental_signal)),
      changeAreaAction: ({ operationId, change, ...input }, context) =>
        noteChange(() => actions.change({ ...input, kind: 'area', ...change }, context.experimental_signal, operationId, false)),
  } satisfies Partial<Handlers> };
}
export type ActionSurface = ReturnType<typeof actionSurface>;

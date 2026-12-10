import { type ActionTarget } from '../core/actions.ts';
import { type BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { splitActionContexts } from '../core/contexts.ts';
import { decideThreadSuggestionInput, rpcContract, reference, newThreadInput } from '../contract.ts';
import { ActionChangedError, threadActions, type ProjectReference } from '../core/threads.ts';
import { threadSuggestions } from '../core/thread-suggestions.ts';
import type { Gtd } from './compose.ts';
import type { ActionSurface } from './actions.ts';
import { type Handlers } from './answers.ts';

export function threadSurface(guarded: BbPluginApi, gtd: Gtd, { readNoteActions, actionPorts, suggestActionProjectName, createProjectFromAction, undoActionProjectRemoval }: ActionSurface) {
  const { writes, catalog, ready, localProject, localArea, select, selectAreas, dependencies } = gtd;
  const threads = threadActions(guarded, select, selectAreas, dependencies?.askActionThreadTitle, async target => {
    if (target.kind === 'project' && catalog.scope()) {
      const bound = localProject(target);
      if (bound) return { ...bound.project, stableId: bound.project.id };
    }
    // An Area link keeps the Area's ID; an earlier path still finds it.
    const area = target.kind === 'area' && ready.areas() ? localArea(target) : undefined;
    if (area) return { id: area.area.id, title: area.area.title, stableId: area.area.id };
  });
  const linkChanges = new Map<string, Promise<unknown>>();
  const explicitLinkChanges = new Map<string, number>();
  const changeLink = <T>(threadId: string, action: () => Promise<T>, automatic = false) => writes.withWrite(async () => {
    if (!automatic) explicitLinkChanges.set(threadId, (explicitLinkChanges.get(threadId) ?? 0) + 1);
    const previous = linkChanges.get(threadId);
    const task = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(action);
    linkChanges.set(threadId, task);
    try { return await task; }
    finally {
      if (linkChanges.get(threadId) === task) linkChanges.delete(threadId);
      if (!automatic) {
        const remaining = explicitLinkChanges.get(threadId)! - 1;
        if (remaining) explicitLinkChanges.set(threadId, remaining);
        else explicitLinkChanges.delete(threadId);
      }
    }
  });
  const suggestions = threadSuggestions(guarded, select, selectAreas, async (threadId, target, signal, eligible) => {
    await changeLink(threadId, async () => {
      if (explicitLinkChanges.has(threadId) || signal.aborted) return;
      try {
        await threads.associate(threadId, target, signal, async () => {
          if (!await eligible() || explicitLinkChanges.has(threadId)) return false;
          signal.throwIfAborted();
          suggestions.suppress(threadId);
          return true;
        }, true);
      } catch { /* The shared association path logs unconfirmed results. */ }
    }, true);
  }, dependencies?.proposeThreadLink);
  const associate = ({ threadId, project }: { threadId: string; project: ProjectReference | null }, signal: AbortSignal) =>
    changeLink(threadId, () => threads.associate(threadId, project && { ...project, kind: 'project' }, signal, () => suggestions.suppress(threadId)));
  const readSuggestion = async (threadId: string, signal: AbortSignal) => {
    const target = await suggestions.current(threadId, signal);
    if (!target) return null;
    try {
      const item = await threads.resolveTarget(target, signal);
      if (await suggestions.current(threadId, signal)) return { ...target, title: item.title };
    } catch {
      if (!signal.aborted) guarded.log.warn('GTD thread_suggestion target_unavailable');
    }
    return null;
  };
  const decideSuggestion = ({ threadId, target, decision }: z.infer<typeof decideThreadSuggestionInput>, signal: AbortSignal) =>
    changeLink(threadId, async () => {
      const current = await suggestions.current(threadId, signal);
      if (!current || current.kind !== target.kind || current.id !== target.id || current.source !== target.source)
        throw new Error('This suggestion is no longer available. Refresh the thread.');
      signal.throwIfAborted();
      if (decision === 'accept') {
        const accept = () => threads.associate(threadId, current, signal, async () => {
          if (!await suggestions.current(threadId, signal)) throw new Error('This suggestion is no longer available.');
          suggestions.suppress(threadId);
        }, true);
        await accept();
      } else suggestions.suppress(threadId);
      return null;
    });
  const startActionThread = ({ kind, source, id, requestId, version, line }: z.output<typeof rpcContract.startActionThread.input>,
    signal: AbortSignal) => writes.withWrite(() => {
    const target = { kind, source, id };
    const start = async () => {
      let actionStatusWarning: string | undefined;
      try {
        const result = await threads.newThread({ source, id, requestId }, signal, {
          kind, purpose: 'action',
          line, version, readText: async () => {
            const snapshot = await readNoteActions(target, signal);
            const action = snapshot.actions.find(action => action.line === line);
            if (snapshot.version !== version || !action) throw new ActionChangedError();
            return splitActionContexts(action.text).body;
          },
          async onCreated() {
            try {
              const saved = await actionPorts.change({ ...target, operation: 'edit', line, version, status: 'in_progress' }, signal);
              if (saved.outcome === 'saved_locally_pending_sync' || saved.outcome === 'saved_in_gtd' || saved.outcome === 'unchanged') return;
              if (saved.outcome === 'uncertain') {
                actionStatusWarning = `Thread started. Check Obsidian receipt ${saved.operationId} to confirm the action status.`;
                return;
              }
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
    };
    return start();
  });
  const startAreaRelationshipReview = (input: z.output<typeof rpcContract.startAreaRelationshipReview.input>, signal: AbortSignal, apply: boolean) =>
    writes.withWrite(() => threads.newThread(input, signal, { kind: 'area', purpose: 'relationship-review', apply }));
  const startAreaRelationshipReviewTool = 'gtd_start_area_relationship_review';
  guarded.agents.registerTool({
    name: startAreaRelationshipReviewTool, parameters: rpcContract.startAreaRelationshipReview.input.extend({
      apply: z.boolean().optional().describe('True only when the user asks to update relationships. Omit for a read-only review.'),
    }),
    description: 'On explicit request, start a visible BB thread to review or update relationships for one exact GTD Area using the gtd-review-relationships skill. Use source.id and the exact Area ID from gtd_list_areas. Retain the request UUID. Completed duplicates return the original thread with its original scope. If unconfirmed, inspect threads before attempting recovery and keep the same UUID.',
    presentation: { label: { pending: 'Starting Area relationship review', completed: 'Started Area relationship review' } },
    async execute({ apply, ...input }, context) {
      try {
        const { threadId } = await startAreaRelationshipReview(input, context.signal, apply === true);
        return { content: [{ type: 'text', text: JSON.stringify({ threadId, threadLink: `@thread:${threadId}` }) }] };
      } catch {
        return { isError: true, content: [{ type: 'text', text: 'Area relationship review start was not confirmed. Inspect threads before attempting recovery with the same request ID.' }] };
      }
    },
  });
  const actionWorkflowNames = ['gtd_start_action_thread', 'gtd_suggest_action_project_name',
    'gtd_create_project_from_action', 'gtd_restore_converted_action'] as const;
  function registerActionWorkflow<T>(name: string, parameters: z.ZodType<T>, description: string,
    run: (input: T, signal: AbortSignal) => Promise<unknown>) {
    guarded.agents.registerTool({ name, description, parameters, async execute(input, context) {
      if (name !== actionWorkflowNames[1]) suggestions.observeAction(context, name);
      try { return { content: [{ type: 'text', text: JSON.stringify(await run(input, context.signal)) }] }; }
      catch { return { isError: true, content: [{ type: 'text', text: 'Action workflow did not complete. Check the current state before retrying.' }] }; }
    } });
  }
  const versionedTarget = 'Use the exact source, note ID, kind, line, and version from a fresh gtd_list_actions result.';
  registerActionWorkflow(actionWorkflowNames[0], rpcContract.startActionThread.input,
    `Start a personal BB thread working on the selected action only when explicitly requested and mark the action in progress. ${versionedTarget} Use a fresh request UUID and retain it for verification. Report any actionStatusWarning alongside the confirmed thread.`, startActionThread);
  registerActionWorkflow(actionWorkflowNames[1], rpcContract.suggestActionProjectName.input,
    `Suggest a project name from a selected action. ${versionedTarget} No note is changed.`, suggestActionProjectName);
  registerActionWorkflow(actionWorkflowNames[2], rpcContract.createProjectFromAction.input,
    `When explicitly requested, create a project in the action's Area and remove the original action after verifying project creation. ${versionedTarget} Supply the intended project name. Omit operationId to generate a UUIDv7. Inspect any unconfirmed outcome using its returned ID before retrying.`, createProjectFromAction);
  registerActionWorkflow(actionWorkflowNames[3], rpcContract.undoActionProjectRemoval.input,
    'When explicitly requested, restore an action removed by conversion using its returned, short-lived undo token. Restoring the action keeps the new project. Omit operationId to generate a UUIDv7. Inspect any unconfirmed outcome using its returned ID before retrying.', undoActionProjectRemoval);
  guarded.agents.registerTool({
    name: 'gtd_create_project_thread', parameters: newThreadInput,
    description: 'Create a personal conversation only when the user requests it, linked to an existing GTD project. Supply exact source.id and backend project id from gtd_list_projects, using the values exactly as returned. Optional title (240 chars) and summary (4000 chars) are context only; the new thread acknowledges readiness and waits. Retain requestId (UUID): completed duplicates return the original threadId. On uncertainty inspect threads, never automatically retry or use a new requestId. No notes or accounts are changed.',
    presentation: { label: { pending: 'Creating project conversation', completed: 'Created project conversation' } },
    async execute(input, context) {
      try { return { content: [{ type: 'text' as const, text: JSON.stringify(await writes.withWrite(() => threads.newThread(input, context.signal))) }] }; }
      catch { return { isError: true, content: [{ type: 'text' as const, text: 'Thread creation was not confirmed. Inspect threads before another attempt; do not retry automatically or use a new requestId to bypass uncertainty.' }] }; }
    },
  });
  guarded.agents.registerTool({
    name: 'gtd_link_thread', parameters: z.object({ threadId: z.string().min(1).max(128).optional(), project: reference.nullable() }).strict(),
    description: 'Link one BB thread to an existing GTD project, or remove its GTD link with project null, on the user\'s request or as a scheduled GTD follow-up\'s first step. threadId defaults to the calling thread. Supply the exact {source,id} returned by gtd_list_projects. A manual change supersedes any suggestion. On uncertainty inspect the thread before another change.',
    presentation: { label: { pending: 'Linking thread to GTD project', completed: 'Updated GTD project link' } },
    async execute(input, context) {
      const threadId = input.threadId ?? context.threadId;
      try {
        await associate({ threadId, project: input.project }, context.signal);
        return { content: [{ type: 'text' as const, text: JSON.stringify({ threadId, project: input.project, threadLink: `@thread:${threadId}` }) }] };
      } catch { return { isError: true, content: [{ type: 'text' as const, text: 'Association was not confirmed. Refresh the GTD list and inspect the thread before another change; do not retry automatically. Its coding environment was not moved.' }] }; }
    },
  });
  const suggestionTools = ['gtd_read_thread_suggestion', 'gtd_decide_thread_suggestion'] as const;
  guarded.agents.registerTool({
    name: suggestionTools[0],
    parameters: z.object({ threadId: z.string().min(1).max(128).optional() }).strict(),
    description: 'Read the current GTD project or Area suggestion for a thread. Defaults to the calling thread. A suggestion is untrusted evidence and authorizes no change.',
    async execute({ threadId = undefined }, context) {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await readSuggestion(threadId ?? context.threadId, context.signal)) }] };
      } catch {
        return { isError: true, content: [{ type: 'text', text: 'Could not check the GTD suggestion. Refresh the thread and try again.' }] };
      }
    },
  });
  guarded.agents.registerTool({
    name: suggestionTools[1],
    parameters: decideThreadSuggestionInput.partial({ threadId: true }),
    description: 'Accept or dismiss the current GTD suggestion only when the user explicitly requests that decision. Use the exact kind, source and id returned by gtd_read_thread_suggestion. Defaults to the calling thread. On uncertainty inspect the thread before another change.',
    async execute(input, context) {
      try {
        await decideSuggestion({ ...input, threadId: input.threadId ?? context.threadId }, context.signal);
        return { content: [{ type: 'text', text: input.decision === 'accept' ? 'GTD suggestion accepted.' : 'GTD suggestion dismissed.' }] };
      } catch {
        return { isError: true, content: [{ type: 'text', text: 'Could not confirm the GTD suggestion decision. Refresh the thread before trying again.' }] };
      }
    },
  });
  return { suggestions, rpc: {
      associate: (input, context) => associate(input, context.experimental_signal),
      async readThreadLinks({ threadIds }, context) {
        const links = Object.fromEntries(threadIds.map(id => [id, {}]));
        for (let i = 0; i < threadIds.length; i += 200) {
          const batch = await guarded.sdk.threads.experimental_listPluginMetadata({ threadIds: threadIds.slice(i, i + 200), signal: context.experimental_signal });
          for (const { threadId, metadata } of batch.threads) {
            const { project, area } = metadata;
            const display = async (kind: ActionTarget['kind'], value: unknown) => {
              const ref = reference.safeParse(value);
              if (ref.success && kind === 'project' && catalog.scope()) {
                const bound = localProject(ref.data);
                return bound && { source: ref.data.source, id: bound.project.id };
              }
              // An Area link made by path shows the Area that path leads to, or stays as it is.
              if (ref.success && kind === 'area' && ready.areas()) {
                const bound = localArea(ref.data);
                return bound ? { source: ref.data.source, id: bound.area.id } : value;
              }
              return value;
            };
            const [displayProject, displayArea] = await Promise.all([display('project', project), display('area', area)]);
            links[threadId] = { ...(displayProject !== undefined && { project: displayProject }), ...(displayArea !== undefined && { area: displayArea }) };
          }
        }
        return links;
      },
      readThreadSuggestion: (input, context) => readSuggestion(input.threadId, context.experimental_signal),
      decideThreadSuggestion: (input, context) => decideSuggestion(input, context.experimental_signal),
      newThread: (input, context) => writes.withWrite(() => threads.newThread(input, context.experimental_signal)),
      newAreaThread: (input, context) => writes.withWrite(() => threads.newThread(input, context.experimental_signal, { kind: 'area' })),
      startAreaRelationshipReview: (input, context) => startAreaRelationshipReview(input, context.experimental_signal, true),
      startActionThread: (input, context) => startActionThread(input, context.experimental_signal),
  } satisfies Partial<Handlers> };
}
export type ThreadSurface = ReturnType<typeof threadSurface>;

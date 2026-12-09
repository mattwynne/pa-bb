import { cliCommand, PluginCliError, type BbPluginApi, type PluginAgentToolContext } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { actionInputs, actionMarkers, actionToolNames, type ActionChange, type ActionTarget, type listActions } from './actions.ts';
import { contextFilters, contextName, matchesActionContexts, splitActionContexts } from './contexts.ts';
import { actionStatus, openActionStatus, type rpcContract, type sectionSaveResult } from '../contract.ts';

type WriteResult = z.infer<typeof sectionSaveResult> | {
  outcome: 'unchanged' | 'not_saved' | 'saved_in_gtd';
  operationId?: string;
  reason?: 'missing_action' | 'nested_actions' | 'invalid_section' | 'changed' | 'unavailable';
};
type Ports = {
  list(input: ActionTarget, signal: AbortSignal): Promise<{ version: string; actions: ReturnType<typeof listActions> }>;
  change(input: ActionChange, signal: AbortSignal, operationId?: string): Promise<WriteResult>;
};
type BrowsePorts = {
  listContexts(signal: AbortSignal): Promise<z.output<typeof rpcContract.listContexts.output>>;
  browseActions(signal: AbortSignal): Promise<z.output<typeof rpcContract.browseActions.output>>;
};
export const actionBrowseToolNames = ['gtd_list_contexts', 'gtd_browse_actions'] as const;
const offsetLimit = 10_000_000;
const paging = z.object({ offset: z.number().int().min(0).max(offsetLimit).optional(), limit: z.number().int().min(1).max(200).optional() }).strict();
const browseInput = paging.extend({
  mode: z.enum(['next', 'all']).optional(),
  status: openActionStatus.optional().describe('Filter by open action status. Defaults to searching all open actions when supplied.'),
  context: contextName.nullable().optional().describe('Exact context name, null for actions with no context, or omit for all contexts.'),
  contexts: contextFilters.optional().describe('Match any of these exact context names. Include null to also match untagged actions.'),
}).refine(input => input.context === undefined || input.contexts === undefined, 'Supply context or contexts.');
function page<T>(rows: T[], { limit = 100, offset = 0 }: z.input<typeof paging>) {
  const items: T[] = [];
  let bytes = 0;
  for (const row of rows.slice(offset, offset + limit)) {
    bytes += Buffer.byteLength(JSON.stringify(row));
    if (bytes > 48 * 1024 && items.length) break;
    items.push(row);
  }
  const end = offset + items.length;
  return { items, nextOffset: end < rows.length ? end : null };
}

export function actionBrowseSurfaces(bb: BbPluginApi, ports: BrowsePorts) {
  const contexts = async (input: z.input<typeof paging>, signal: AbortSignal) => {
    const { source, complete, names, colors } = await ports.listContexts(signal);
    const { items, nextOffset } = page(names, input);
    return { source, complete, names: items,
      colors: Object.fromEntries(items.filter(name => Object.hasOwn(colors, name)).map(name => [name, colors[name]])), nextOffset };
  };
  const actions = async (input: z.input<typeof browseInput>, signal: AbortSignal) => {
    const { source, complete, nextComplete, projectsOnly, actions: all } = await ports.browseActions(signal);
    const mode = input.mode ?? (input.status ? 'all' : 'next');
    const selected = input.contexts ?? (input.context === undefined ? [] : [input.context]);
    const rows = all.flatMap(action => {
      const { body, names } = splitActionContexts(action.text);
      return (mode === 'all' || action.next)
        && (input.status === undefined || action.status === input.status)
        && matchesActionContexts(names, selected)
        ? [{ ...action, text: body, contexts: names }] : [];
    });
    const { items, nextOffset } = page(rows, input);
    const coverageComplete = mode === 'next' && input.status === undefined ? nextComplete : complete;
    return { source, complete: coverageComplete, mode, actions: items, nextOffset, ...(projectsOnly && { projectsOnly }) };
  };
  const failure = 'Could not read the GTD list. Check the configured Obsidian source and try again.';
  function register<T>(name: string, parameters: z.ZodType<T>, description: string,
    read: (input: T, signal: AbortSignal) => Promise<unknown>) {
    bb.agents.registerTool({ name, parameters, description, async execute(input, context) {
      try { return { content: [{ type: 'text', text: JSON.stringify(await read(input, context.signal)) }] }; }
      catch { return { isError: true, content: [{ type: 'text', text: failure }] }; }
    } });
  }
  register(actionBrowseToolNames[0], paging,
    'List Obsidian context note names and their configured colors. Pass nextOffset as offset until null. Use exact names to tag actions.', contexts);
  register(actionBrowseToolNames[1], browseInput,
    'List todo and in-progress GTD actions across active projects and Areas. Defaults to Next Actions. Supply status to filter all open actions unless mode is also specified. A text-only fallback can return a null status. Filter by any of the selected exact context names, with null for untagged. Pass nextOffset as offset with the same filters until null. For edits, get a fresh note version from gtd_list_actions.', actions);

  const options = {
    offset: { type: 'integer', min: 0, max: offsetLimit, description: 'Continue from the returned nextOffset' },
    limit: { type: 'integer', min: 1, max: 200, description: 'Maximum rows per page (default 100)' },
    json: { type: 'boolean', description: 'Emit structured results and continuation offset' },
  } as const;
  const footer = (result: { complete: boolean; nextOffset: number | null }) => [
    ...(!result.complete ? ['Some results could not be loaded.'] : []),
    ...(result.nextOffset === null ? [] : [`Continue with --offset ${result.nextOffset}`]),
  ];
  return {
    contexts: cliCommand({ summary: 'List GTD contexts in Obsidian', options, async run(input, context) {
      const { json, ...query } = input.options;
      try {
        const result = await contexts(query, context.signal ?? AbortSignal.timeout(30000));
        return { exitCode: result.complete ? 0 : 2, stdout: json ? JSON.stringify(result)
          : [...result.names.map(name => JSON.stringify(name)), ...footer(result)].join('\n') };
      } catch { throw new PluginCliError(failure, { code: 'source_unavailable' }); }
    } }),
    'actions browse': cliCommand({ summary: 'Browse open actions across GTD projects and Areas', options: {
      ...options,
      mode: { type: 'enum', values: ['next', 'all'], description: 'Choose next actions or all open actions' },
      status: { type: 'enum', values: openActionStatus.options, description: 'Filter open actions by status, across all open actions by default' },
      context: { type: 'string', description: 'Filter by exact context note name without .md' },
      contexts: { type: 'string', description: 'JSON array of exact context names to match, with null for untagged actions' },
      'no-context': { type: 'boolean', description: 'Show actions with no context' },
    }, async run(input, context) {
      const { json, 'no-context': noContext, context: name, contexts: selected, ...query } = input.options;
      let filters: unknown;
      if (selected !== undefined) {
        try { filters = JSON.parse(selected); }
        catch { throw new PluginCliError('--contexts requires a JSON array.', { code: 'invalid_input' }); }
      }
      const parsed = browseInput.safeParse({ ...query, context: noContext ? null : name, contexts: filters });
      if (!parsed.success || (noContext && name !== undefined))
        throw new PluginCliError('Use one of --context, --contexts or --no-context.', { code: 'invalid_input' });
      try {
        const result = await actions(parsed.data, context.signal ?? AbortSignal.timeout(30000));
        return { exitCode: result.complete ? 0 : 2, stdout: json ? JSON.stringify(result)
          : [...result.actions.map(action => `- ${action.status ? `[${actionMarkers[action.status]}] ` : ''}${JSON.stringify(action.title)} — ${JSON.stringify(action.text)}`), ...footer(result)].join('\n') };
      } catch { throw new PluginCliError(failure, { code: 'source_unavailable' }); }
    } }),
  };
}

const messages = {
  unavailable: 'Could not prepare the action change. Check the GTD source and TODO section.',
  busy: 'The iCloud mirror is still busy. Try again once the current operation finishes.',
  changed: 'The note changed. List its actions again before editing or deleting.',
  missing_action: 'That line does not identify an action. List the actions again.',
  nested_actions: 'Remove or move the actions nested under this one before deleting it.',
  invalid_section: 'Check the TODO section’s formatting and size in Obsidian.',
};
const readError = 'Could not read the TODO section. Check the GTD reference and the note in Obsidian.';
const writeError = 'Could not prepare the action change. Check the GTD reference and the TODO section in Obsidian.';

export function registerActionTools(bb: BbPluginApi, ports: Ports, observe: (context: PluginAgentToolContext,
  tool: string, target: ActionTarget) => ((receipt?: string, uncertain?: boolean) => void) | undefined) {
  function register<T>(name: string, parameters: z.ZodType<T>, description: string,
    execute: (input: T, context: PluginAgentToolContext) => Promise<unknown>, failure: string) {
    bb.agents.registerTool({ name, parameters, description, async execute(input, context) {
      try {
        return { content: [{ type: 'text', text: JSON.stringify(await execute(input, context)) }] };
      } catch {
        return { isError: true, content: [{ type: 'text', text: failure }] };
      }
    } });
  }
  const write = async (change: ActionChange, context: PluginAgentToolContext, operationId?: string) => {
    const { kind, source, id, operation } = change;
    const finish = observe(context, `gtd_${operation}_action`, { kind, source, id });
    let result: WriteResult | undefined;
    try {
      result = await ports.change(change, context.signal, operationId);
      return result;
    } finally {
      finish?.(operation !== 'delete' && (result?.outcome === 'saved_locally_pending_sync' || result?.outcome === 'saved_in_gtd') ? result.operationId : undefined,
        !result || result.outcome === 'uncertain');
    }
  };
  const correlation = { operationId: z.uuidv7().optional().describe('Fresh UUIDv7 for this attempt. Retain it before calling so a lost tool reply can be investigated.') };
  const target = 'Use the kind and exact source and ID returned by GTD inventory.';
  const version = 'Use the line and version from gtd_list_actions. List again after a confirmed change. After uncertainty, repeat the same request with the same operation ID: GTD returns its first outcome.';
  register(actionToolNames[0], actionInputs.list, `List checkbox actions and their states (todo, in_progress, done) for a Project or Area. ${target}`, (input, context) => ports.list(input, context.signal), readError);
  register(actionToolNames[1], actionInputs.add.safeExtend(correlation), `Add an explicitly requested unchecked action to a project or Area’s Obsidian TODO section, creating the section if needed. ${target} Supply exact Contexts note names without .md when tagging. After uncertainty, repeat the same request with the same operation ID: GTD returns its first outcome.`,
    ({ operationId, ...input }, context) => write({ ...input, operation: 'add' }, context, operationId), writeError);
  register(actionToolNames[2], actionInputs.edit.safeExtend(correlation), `On request, edit an action’s text, contexts or state (todo, in_progress, done). Supply exact Contexts note names without .md when tagging, or an empty array to clear contexts. ${target} ${version}`,
    ({ operationId, ...input }, context) => write({ ...input, operation: 'edit' }, context, operationId), writeError);
  register(actionToolNames[3], actionInputs.delete.safeExtend(correlation), `Delete one explicitly requested checkbox action from a project or Area’s Obsidian TODO section. ${target} ${version}`,
    ({ operationId, ...input }, context) => write({ ...input, operation: 'delete' }, context, operationId), writeError);
}

export function actionCommands(ports: Ports) {
  const target = {
    kind: { type: 'enum', values: ['project', 'area'], required: true, description: 'Kind of GTD note' },
    source: { type: 'string', required: true, description: 'Exact vault source ID from GTD inventory' },
    id: { type: 'string', required: true, description: 'Exact Markdown note ID from GTD inventory' },
    json: { type: 'boolean', description: 'Emit structured results' },
  } as const;
  const identity = {
    ...target,
    line: { type: 'integer', min: 1, max: 16000, required: true, description: 'Action line within TODO, returned by actions list' },
    version: { type: 'string', required: true, description: 'Note version returned by actions list' },
  } as const;
  const text = { type: 'string', description: 'Single line of action text' } as const;
  const contexts = { type: 'string', description: 'JSON array of exact context names without .md. Pass [] to clear on edit.' } as const;
  const parseContexts = (value: string | undefined) => {
    if (value === undefined) return undefined;
    try { return JSON.parse(value) as unknown; }
    catch { throw new PluginCliError('--contexts must be a JSON array of context names.', { code: 'invalid_input' }); }
  };
  const parse = <T>(schema: z.ZodType<T>, input: unknown): T => {
    const result = schema.safeParse(input);
    if (!result.success) throw new PluginCliError('Invalid action options. Check the command’s help.', { code: 'invalid_input' });
    return result.data;
  };
  const write = async (input: ActionChange, json: boolean | undefined, signal: AbortSignal) => {
    let result: WriteResult;
    try { result = await ports.change(input, signal); }
    catch { throw new PluginCliError(writeError, { code: 'source_unavailable' }); }
    const { outcome, reason } = result;
    const operation = 'operationId' in result ? ` Operation ID: ${result.operationId}` : '';
    const message = outcome === 'saved_in_gtd' ? 'Action saved in GTD.'
      : outcome === 'saved_locally_pending_sync' ? 'Action saved locally in Obsidian.'
      : outcome === 'unchanged' ? 'Action already matches.'
        : outcome === 'uncertain' ? 'Save unconfirmed. Inspect its receipt before trying again.'
          : reason ? messages[reason] : 'Could not save the action.';
    return { exitCode: outcome === 'not_saved' || outcome === 'uncertain' ? 1 : 0,
      stdout: json ? JSON.stringify(result) : message + operation };
  };
  return {
    'actions list': cliCommand({ summary: 'List checkbox actions from a GTD note’s TODO section', options: target, async run(input, context) {
      const { json, ...options } = input.options;
      const query = parse(actionInputs.list, options);
      try {
        const result = await ports.list(query, context.signal ?? AbortSignal.timeout(30000));
        const lines = result.actions.map(action => `${action.line}. [${actionMarkers[action.status]}] ${action.text}`);
        return { exitCode: 0, stdout: json ? JSON.stringify(result) : [...(lines.length ? lines : ['No actions recorded.']), `Version: ${result.version}`].join('\n') };
      } catch { throw new PluginCliError(readError, { code: 'source_unavailable' }); }
    } }),
    'actions add': cliCommand({ summary: 'Add an unchecked action', options: { ...target, text: { ...text, required: true }, contexts }, async run(input, context) {
      const { json, contexts, ...options } = input.options;
      return write({ ...parse(actionInputs.add, { ...options, contexts: parseContexts(contexts) }), operation: 'add' }, json, context.signal ?? AbortSignal.timeout(30000));
    } }),
    'actions edit': cliCommand({ summary: 'Edit action text, contexts or state', options: {
      ...identity, text, contexts, status: { type: 'enum', values: [...actionStatus.options, 'open', 'complete'], description: 'Set the action state. Open and complete are aliases for todo and done.' },
    }, async run(input, context) {
      const { json, status, contexts, ...options } = input.options;
      const actionStatusValue = status === 'open' ? 'todo' : status === 'complete' ? 'done' : status;
      return write({ ...parse(actionInputs.edit, { ...options, contexts: parseContexts(contexts), status: actionStatusValue }),
        operation: 'edit' }, json, context.signal ?? AbortSignal.timeout(30000));
    } }),
    'actions delete': cliCommand({ summary: 'Delete a checkbox action', options: identity, async run(input, context) {
      const { json, ...options } = input.options;
      return write({ ...parse(actionInputs.delete, options), operation: 'delete' }, json, context.signal ?? AbortSignal.timeout(30000));
    } }),
  };
}

import {
  actionStatuses, actionTextCharacters, actionTextLimit, duplicateTitle, sameOrder, sameValues,
  type Action, type ActionOwner, type ActionValues, type BoundAction,
} from '../domain/action.ts';
import type { ActionCommit, ActionDetails, ActionOutcome, ActionRefusal, ActionState, ActionStore } from './action-store.ts';
import { reconcileActions } from './reconcile-actions.ts';

type Target = { actionId: string; expectedVersion?: number };
export type ActionCommand = { requestId: string; owner: ActionOwner } & (
  | { kind: 'add'; title: string; contexts?: readonly string[] }
  | ({ kind: 'edit'; patch: Partial<ActionValues>; restore?: true } & Target)
  | ({ kind: 'delete' } & Target)
  | { kind: 'reconcile'; actions: readonly ActionValues[]; baseline?: readonly BoundAction[] }
);

export interface ActionCommands {
  execute(command: ActionCommand): ActionOutcome;
}

export interface ActionQueries {
  list(owner: ActionOwner): readonly Action[];
  open(owner: ActionOwner, contexts?: readonly (string | null)[]): readonly Action[];
  next(owner: ActionOwner, eligibleProjectActions?: ReadonlySet<string>): readonly Action[];
}

function canonicalValues<T extends Partial<ActionValues>>(values: T): T {
  if (values == null) return values;
  const { title, contexts } = values;
  return {
    ...values,
    ...(typeof title === 'string' && { title: title.trim() }),
    ...(Array.isArray(contexts) && { contexts: [...new Set(contexts)] }),
  };
}

function canonicalCommand(command: ActionCommand): ActionCommand {
  switch (command.kind) {
    case 'add': return canonicalValues({ ...command, contexts: command.contexts === undefined ? [] : command.contexts });
    case 'edit': return { ...command, patch: canonicalValues(command.patch) };
    case 'reconcile': return {
      ...command, actions: command.actions.map(canonicalValues), baseline: command.baseline?.map(canonicalValues),
    };
    case 'delete': return command;
  }
}

function validValues(action: ActionValues) {
  return typeof action?.title === 'string' && action.title.length <= actionTextLimit && actionTextCharacters.test(action.title)
    && actionStatuses.includes(action.status) && Array.isArray(action.contexts)
    && action.contexts.every(context => typeof context === 'string' && !!context.trim());
}

function liveActions(state: ActionState | null): Action[] {
  if (!state) return [];
  const rows = new Map(state.rows.filter(row => row.present).map(row => [row.id, row]));
  return state.order.flatMap(id => rows.get(id) ?? []);
}

function directChange(
  command: Exclude<ActionCommand, { kind: 'reconcile' }>, rows: Map<string, Action>, order: string[], allocate: () => string,
): ({ status: 'accepted' } & ActionDetails) | ActionRefusal {
  if (command.kind === 'add') {
    const { title, contexts = [] } = command;
    const action: ActionValues = { title, status: 'todo', contexts };
    if (!validValues(action)) return { status: 'rejected', reason: 'invalid_values' };
    const id = allocate();
    rows.set(id, { ...action, id, present: true, version: 1 });
    order.unshift(id);
    return { status: 'accepted', actionId: id };
  }

  const row = rows.get(command.actionId);
  if (!row || (!row.present && !(command.kind === 'edit' && (command.restore || command.patch.status === 'done')))) {
    return { status: 'rejected', reason: 'missing_action' };
  }
  if (command.expectedVersion !== undefined && command.expectedVersion !== row.version) {
    return { status: 'rejected', reason: 'version_changed' };
  }

  if (command.kind === 'delete') rows.set(row.id, { ...row, present: false });
  else {
    const { title = row.title, status = row.status, contexts = row.contexts } = command.patch;
    const edited = { ...row, present: true, title, status, contexts };
    if (!validValues(edited)) {
      return { status: 'rejected', reason: 'invalid_values' };
    }
    rows.set(row.id, edited);
  }
  return { status: 'accepted', actionId: row.id };
}

function decide(command: ActionCommand, current: ActionState | null, newId: () => string): ActionCommit {
  const previous = new Map(current?.rows.map(action => [action.id, action]));
  const rows = new Map(previous);
  const order = [...(current?.order ?? [])];
  const allocate = () => {
    const id = newId();
    if (!id || rows.has(id)) throw new Error('action_id_allocation_failed');
    return id;
  };

  let result;
  if (command.kind === 'reconcile') {
    const { actions, baseline } = command;
    if (!actions.every(validValues)) return { decision: { status: 'rejected', reason: 'invalid_values' } };
    const duplicate = duplicateTitle(actions);
    if (duplicate !== undefined) return { decision: { status: 'rejected', reason: 'duplicate_title', title: duplicate } };
    if (baseline === undefined ? current !== null : current === null || baseline.some(action => !validValues(action) || !rows.has(action.id))
      || duplicateTitle(baseline) !== undefined || new Set(baseline.map(({ id }) => id)).size !== baseline.length) {
      return { decision: { status: 'rejected', reason: 'invalid_baseline' } };
    }
    result = reconcileActions(rows, order, actions, baseline ?? [], allocate);
  } else result = directChange(command, rows, order, allocate);

  if (result.status !== 'accepted') return { decision: result };
  const final = liveActions({ rows: [...rows.values()], order });
  const duplicate = duplicateTitle(final);
  if (duplicate !== undefined) return { decision: { status: 'rejected', reason: 'duplicate_title', title: duplicate } };

  const changes = [...rows.values()].flatMap(action => {
    const before = previous.get(action.id) ?? null;
    if (before && before.present === action.present && sameValues(before, action)) return [];
    const after = before ? { ...action, version: before.version + 1 } : action;
    return [{ before, after }];
  });
  const beforeOrder = current?.order ?? [];
  const orderChange = sameOrder(beforeOrder, order) ? undefined : { before: beforeOrder, after: order };
  const { status: _accepted, ...details } = result;
  if (!changes.length && !orderChange) {
    return { decision: { ...details, status: 'unchanged' }, initializeOwner: current === null ? true : undefined };
  }

  const publish = command.kind !== 'reconcile'
    || final.length !== command.actions.length || final.some((row, i) => !sameValues(row, command.actions[i]));
  return {
    decision: { ...details, status: 'committed' }, initializeOwner: current === null ? true : undefined,
    journal: { changes, ...(orderChange && { order: orderChange }) }, publish: publish ? true : undefined,
  };
}

function requestInput(command: ActionCommand) {
  const owner = [command.owner.kind, command.owner.id];
  const values = (action: ActionValues) => action && [action.title, action.status, action.contexts];
  switch (command.kind) {
    case 'add':
      return JSON.stringify([owner, command.kind, command.title, command.contexts]);
    case 'edit':
      return JSON.stringify([owner, command.kind, command.actionId, command.expectedVersion,
        { title: command.patch.title, status: command.patch.status, contexts: command.patch.contexts, restore: command.restore }]);
    case 'delete':
      return JSON.stringify([owner, command.kind, command.actionId, command.expectedVersion]);
    case 'reconcile':
      return JSON.stringify([owner, command.kind, command.actions.map(values),
        command.baseline?.map(action => [action?.id, values(action)])]);
  }
}

export function actionApplication(store: ActionStore, newId: () => string): { commands: ActionCommands; queries: ActionQueries } {
  return {
    commands: {
      execute(input) {
        const command = canonicalCommand(input);
        return store.submit({
          id: command.requestId, owner: command.owner, kind: command.kind, input: requestInput(command),
          source: command.kind === 'reconcile' ? 'observation' : 'direct',
        }, current => decide(command, current, newId));
      },
    },
    queries: {
      list: owner => liveActions(store.read(owner)),
      open: (owner, contexts = []) => liveActions(store.read(owner)).filter(action => action.status !== 'done'
        && (!contexts.length || contexts.some(context => context === null ? !action.contexts.length : action.contexts.includes(context)))),
      next(owner, eligibleProjectActions) {
        const open = liveActions(store.read(owner)).filter(action => action.status !== 'done');
        if (owner.kind === 'area') return open;
        const first = open.find(action => !eligibleProjectActions || eligibleProjectActions.has(action.id));
        return first ? [first] : [];
      },
    },
  };
}

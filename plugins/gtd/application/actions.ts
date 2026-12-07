import {
  actionStatuses, actionTextCharacters, actionTextLimit, duplicateTitle, sameOrder, sameValues,
  type Action, type ActionOwner, type ActionValues, type BoundAction,
} from '../domain/action.ts';
import { liveActions, type ActionCommit, type ActionDecision, type ActionOutcome, type ActionState, type ActionStore } from './action-store.ts';
import { reconcileActions } from './reconcile-actions.ts';

type Target = { actionId: string; expectedVersion?: number };
export type ActionCommand = { requestId: string; owner: ActionOwner } & (
  | { kind: 'add'; title: string; contexts?: readonly string[] }
  | ({ kind: 'edit'; patch: Partial<ActionValues> } & Target)
  | ({ kind: 'delete' } & Target)
  | { kind: 'reconcile'; actions: readonly ActionValues[]; baseline?: readonly BoundAction[] }
);

export interface ActionCommands {
  execute(command: ActionCommand): ActionOutcome;
}

export interface ActionQueries {
  list(owner: ActionOwner): readonly Action[];
  open(owner: ActionOwner, contexts?: readonly (string | null)[]): readonly Action[];
}

function validValues(action: ActionValues) {
  return typeof action?.title === 'string' && !!action.title.trim() && actionTextCharacters.test(action.title)
    && actionStatuses.includes(action.status) && Array.isArray(action.contexts)
    && action.contexts.every(context => typeof context === 'string' && !!context.trim());
}

function directChange(
  command: Exclude<ActionCommand, { kind: 'reconcile' }>, rows: Map<string, Action>, order: string[], allocate: () => string,
): ActionDecision {
  if (command.kind === 'add') {
    const title = command.title.trim();
    const action: ActionValues = { title, status: 'todo', contexts: [...new Set(command.contexts)] };
    if (title.length > actionTextLimit || !validValues(action)) return { status: 'rejected', reason: 'invalid_values' };
    const id = allocate();
    rows.set(id, { ...action, id, present: true, version: 1 });
    order.unshift(id);
    return { status: 'unchanged', actionId: id };
  }

  const row = rows.get(command.actionId);
  if (!row || (!row.present && !(command.kind === 'edit' && command.patch.status === 'done'))) {
    return { status: 'rejected', reason: 'missing_action' };
  }
  if (command.expectedVersion !== undefined && command.expectedVersion !== row.version) {
    return { status: 'rejected', reason: 'version_changed' };
  }

  if (command.kind === 'delete') rows.set(row.id, { ...row, present: false });
  else {
    const { title, status, contexts } = command.patch;
    const edited = {
      ...row, present: true, title: title?.trim() ?? row.title, status: status ?? row.status,
      contexts: contexts === undefined ? row.contexts : [...new Set(contexts)],
    };
    if ((title !== undefined && edited.title.length > actionTextLimit) || !validValues(edited)) {
      return { status: 'rejected', reason: 'invalid_values' };
    }
    rows.set(row.id, edited);
  }
  return { status: 'unchanged', actionId: row.id };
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

  let decision: ActionDecision;
  if (command.kind === 'reconcile') {
    const { actions, baseline } = command;
    if (!actions.every(validValues)) return { decision: { status: 'rejected', reason: 'invalid_values' } };
    const duplicate = duplicateTitle(actions);
    if (duplicate !== undefined) return { decision: { status: 'rejected', reason: 'duplicate_title', title: duplicate } };
    if (baseline === undefined ? current !== null : current === null || baseline.some(action => !validValues(action) || !rows.has(action.id))
      || duplicateTitle(baseline) !== undefined || new Set(baseline.map(({ id }) => id)).size !== baseline.length) {
      return { decision: { status: 'rejected', reason: 'invalid_baseline' } };
    }
    decision = reconcileActions(rows, order, actions, baseline ?? [], allocate);
  } else decision = directChange(command, rows, order, allocate);

  if (decision.status === 'rejected') return { decision };
  const actions = [...rows.values()];
  const duplicate = duplicateTitle(actions.filter(action => action.present));
  if (duplicate !== undefined) return { decision: { status: 'rejected', reason: 'duplicate_title', title: duplicate } };

  const changes = actions.flatMap(action => {
    const before = previous.get(action.id) ?? null;
    if (before && before.present === action.present && sameValues(before, action)) return [];
    const after = before ? { ...action, version: before.version + 1 } : action;
    rows.set(after.id, after);
    return [{ before, after }];
  });
  const state = { rows: [...rows.values()], order };
  const final = liveActions(state);
  const beforeOrder = liveActions(current).map(({ id }) => id);
  const afterOrder = final.map(({ id }) => id);
  const orderChange = sameOrder(beforeOrder, afterOrder) ? undefined : { before: beforeOrder, after: afterOrder };
  if (!changes.length && !orderChange) return { decision, state: current === null ? state : undefined };

  const publish = decision.status !== 'unresolved' && (command.kind !== 'reconcile'
    || final.length !== command.actions.length || final.some((row, i) => !sameValues(row, command.actions[i])));
  return {
    decision: decision.status === 'unchanged' ? { ...decision, status: 'committed' } : decision,
    state, journal: { changes, ...(orderChange && { order: orderChange }) }, publish: publish ? true : undefined,
  };
}

function requestInput(command: ActionCommand) {
  const owner = [command.owner.kind, command.owner.id];
  const values = ({ title, status, contexts }: ActionValues) => [title, status, contexts];
  switch (command.kind) {
    case 'add':
      return JSON.stringify([owner, command.kind, command.title, command.contexts]);
    case 'edit':
      return JSON.stringify([owner, command.kind, command.actionId, command.expectedVersion,
        command.patch.title, command.patch.status, command.patch.contexts]);
    case 'delete':
      return JSON.stringify([owner, command.kind, command.actionId, command.expectedVersion]);
    case 'reconcile':
      return JSON.stringify([owner, command.kind, command.actions.map(values),
        command.baseline?.map(action => [action.id, ...values(action)])]);
  }
}

export function actionApplication(store: ActionStore, newId: () => string): { commands: ActionCommands; queries: ActionQueries } {
  return {
    commands: {
      execute(command) {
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
    },
  };
}

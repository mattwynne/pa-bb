import { sameOrder, sameValues, type Action, type ActionValues, type BoundAction } from '../domain/action.ts';
import type { ActionDecision } from './action-store.ts';

export function reconcileActions(
  rows: Map<string, Action>, order: string[], incoming: readonly ActionValues[],
  baseline: readonly BoundAction[], allocate: () => string,
): ActionDecision {
  const beforeByTitle = new Map(baseline.map(action => [action.title, action]));
  const incomingTitles = new Set(incoming.map(action => action.title));
  const removed = baseline.filter(action => !incomingTitles.has(action.title));
  const added = incoming.filter(action => !beforeByTitle.has(action.title));
  const rename = removed.length === 1 && added.length === 1 && incoming.length === baseline.length
    && incoming.every((action, index) => sameValues(action === added[0] ? { ...action, title: removed[0].title } : action, baseline[index]));
  const ambiguous = !rename && removed.length > 0 && added.length > 0;
  if (rename) beforeByTitle.set(added[0].title, removed[0]);

  if (!rename && !ambiguous) {
    for (const { id } of removed) {
      const row = rows.get(id)!;
      rows.set(id, { ...row, present: false });
    }
  }

  const observed: BoundAction[] = [];
  const inserted = new Set<string>();
  for (const { title, status, contexts } of incoming) {
    const action = { title, status, contexts };
    const before = beforeByTitle.get(action.title);
    if (before) {
      const row = rows.get(before.id)!;
      const statusChanged = action.status !== before.status;
      rows.set(row.id, {
        ...row,
        title: action.title === before.title ? row.title : action.title,
        status: statusChanged ? action.status : row.status,
        contexts: sameOrder(action.contexts, before.contexts) ? row.contexts : action.contexts,
        present: row.present || (statusChanged && action.status === 'done'),
      });
      observed.push({ ...action, id: row.id });
    } else if (!ambiguous) {
      const id = allocate();
      rows.set(id, { ...action, id, present: true, version: 1 });
      observed.push({ ...action, id });
      inserted.add(id);
    }
  }

  const retained = observed.filter(({ id }) => !inserted.has(id) && rows.get(id)!.present);
  reconcileOrder(order, retained, baseline);

  // Place runs of new actions against their next surviving observed neighbor.
  // An insertion at the end follows its previous surviving neighbor.
  let pending: string[] = [];
  let previous: string | undefined;
  for (const { id } of observed) {
    if (inserted.has(id)) pending.push(id);
    else if (rows.get(id)!.present) {
      if (pending.length) order.splice(order.indexOf(id), 0, ...pending);
      pending = [];
      previous = id;
    }
  }
  if (pending.length) order.splice(previous === undefined ? order.length : order.indexOf(previous) + 1, 0, ...pending);

  return ambiguous
    ? { status: 'unresolved', reason: 'ambiguous_rename', removedIds: removed.map(({ id }) => id), addedTitles: added.map(({ title }) => title) }
    : { status: 'unchanged', baseline: observed };
}

// An inversion is a changed pair of surviving actions. Apply those constraints
// first, using current order to break ties. A pair repeated from the baseline
// cannot undo an independent reorder that already arrived through GTD.
function reconcileOrder(order: string[], observed: readonly BoundAction[], baseline: readonly BoundAction[]) {
  const baselineIndex = new Map(baseline.map(({ id }, index) => [id, index]));
  const items = observed.map(({ id }, index) => ({ id, index, before: baselineIndex.get(id)!, blockedBy: 0 }));
  if (items.every(({ before }, index) => !index || items[index - 1].before < before)) return;

  const moved = new Set<string>();
  for (const [index, left] of items.entries()) {
    for (let right = index + 1; right < items.length; right++) {
      if (left.before > items[right].before) {
        items[right].blockedBy++;
        moved.add(left.id);
        moved.add(items[right].id);
      }
    }
  }
  const byId = new Map(items.map(item => [item.id, item]));
  const slots = order.flatMap((id, index) => moved.has(id) ? [index] : []);
  const pending = slots.map(index => byId.get(order[index])!);
  for (const slot of slots) {
    // The constraints follow the observed order, so this always finds a row.
    const [next] = pending.splice(pending.findIndex(item => item.blockedBy === 0), 1);
    order[slot] = next.id;
    for (const item of pending) {
      if (next.index < item.index && next.before > item.before) item.blockedBy--;
    }
  }
}

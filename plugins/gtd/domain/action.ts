export const openActionStatuses = ['todo', 'in_progress'] as const;
export const actionStatuses = [...openActionStatuses, 'done'] as const;
export type ActionStatus = typeof actionStatuses[number];
export const actionTextLimit = 2000;
export const actionTextCharacters = /^[^\u0000-\u001f\u007f]+$/u;

export type ActionOwner = { id: string; kind: 'project' | 'area' };
export type ActionValues = { title: string; status: ActionStatus; contexts: readonly string[] };
export type BoundAction = ActionValues & { id: string };
export type Action = BoundAction & { version: number; present: boolean };

export function sameOrder<T>(left: readonly T[], right: readonly T[]) {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

export function sameValues(left: ActionValues, right: ActionValues) {
  return left.title === right.title && left.status === right.status && sameOrder(left.contexts, right.contexts);
}

export function duplicateTitle(actions: readonly ActionValues[]) {
  const titles = new Set<string>();
  for (const action of actions) {
    if (titles.has(action.title)) return action.title;
    titles.add(action.title);
  }
}

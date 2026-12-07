import { sameOrder, sameValues, type ActionValues, type BoundAction } from '../domain/action.ts';

export type ActionEffect = { actionId: string; values: Partial<ActionValues> | null };
export type DeliveryOutcome = 'applied' | 'unchanged' | 'needs_attention';

export function actionEffectOutcome(effect: ActionEffect, confirmed: readonly BoundAction[], saved: boolean): DeliveryOutcome {
  const action = confirmed.find(row => row.id === effect.actionId);
  const expected = effect.values;
  const satisfied = expected === null ? !action : !!action &&
    (expected.title === undefined || expected.title === action.title) &&
    (expected.status === undefined || expected.status === action.status) &&
    (expected.contexts === undefined || sameOrder(expected.contexts, action.contexts));
  if (!satisfied) return 'needs_attention';
  return saved ? 'applied' : 'unchanged';
}

export function hasActionProjection(current: readonly BoundAction[], baseline: readonly BoundAction[]) {
  return current.length !== baseline.length ||
    current.some((row, index) => row.id !== baseline[index].id || !sameValues(row, baseline[index]));
}

export function checkedSaveOutcome(expectedHash: string, evidence: {
  receipt: string | null;
  receiptHash?: string;
  receiptPreviousHash?: string | null;
}): { state: 'saved'; hash: string } | { state: 'refused' | 'unresolved' } {
  if (evidence.receiptPreviousHash === expectedHash) {
    if (evidence.receipt === 'not_saved') return { state: 'refused' };
    if (evidence.receipt === 'saved_locally_pending_sync' && evidence.receiptHash && evidence.receiptHash !== expectedHash)
      return { state: 'saved', hash: evidence.receiptHash };
  }
  return { state: 'unresolved' };
}

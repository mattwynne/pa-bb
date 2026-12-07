import type { Action, ActionOwner, BoundAction } from '../domain/action.ts';

export type ActionState = {
  // Keep removed rows and their placement so a later completion can restore the same ID.
  rows: readonly Action[];
  order: readonly string[];
};
export type ActionDecision =
  | { status: 'committed' | 'unchanged'; actionId?: string; baseline?: readonly BoundAction[] }
  | { status: 'unresolved'; reason: 'ambiguous_rename'; removedIds: readonly string[]; addedTitles: readonly string[] }
  | { status: 'rejected'; reason: 'invalid_values' | 'invalid_baseline' | 'missing_action' | 'version_changed' }
  | { status: 'rejected'; reason: 'duplicate_title'; title: string };

export type ActionOutcome = ActionDecision & { sequence: number; owner: ActionOwner };
export type ActionJournal = {
  changes: readonly { before: Action | null; after: Action }[];
  order?: { before: readonly string[]; after: readonly string[] };
};
export type ActionCommit = {
  decision: ActionDecision;
  state?: ActionState;
  journal?: ActionJournal;
  publish?: true;
};

export type ActionRequest = {
  id: string;
  owner: ActionOwner;
  kind: string;
  source: 'direct' | 'observation';
  input: string;
};

export interface ActionStore {
  read(owner: ActionOwner): ActionState | null;
  // Run the decision once under a serial transaction, or return the original receipt.
  submit(request: ActionRequest, decide: (current: ActionState | null) => ActionCommit): ActionOutcome;
}

export function liveActions(state: ActionState | null): Action[] {
  if (!state) return [];
  const rows = new Map(state.rows.filter(row => row.present).map(row => [row.id, row]));
  return state.order.flatMap(id => {
    const row = rows.get(id);
    return row ? [row] : [];
  });
}

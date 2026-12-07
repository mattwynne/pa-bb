import type { Action, ActionOwner, BoundAction } from '../domain/action.ts';

export type ActionState = {
  // Keep removed rows and their placement so a later completion can restore the same ID.
  rows: readonly Action[];
  order: readonly string[];
};
export type ActionDetails = { actionId?: string; baseline?: readonly BoundAction[] };
export type ActionRefusal =
  | { status: 'unresolved'; reason: 'ambiguous_rename'; removedIds: readonly string[]; addedTitles: readonly string[] }
  | { status: 'rejected'; reason: 'invalid_values' | 'invalid_baseline' | 'missing_action' | 'version_changed' }
  | { status: 'rejected'; reason: 'duplicate_title'; title: string };
export type ActionDecision = ({ status: 'committed' | 'unchanged' } & ActionDetails) | ActionRefusal;

export type ActionOutcome = ActionDecision & { sequence: number; owner: ActionOwner };
export type ActionJournal = {
  changes: readonly { before: Action | null; after: Action }[];
  order?: { before: readonly string[]; after: readonly string[] };
};
export type ActionCommit = {
  decision: ActionDecision;
  initializeOwner?: true;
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

export function replayActionReceipt(input: string, savedInput: string, outcome: () => ActionOutcome): ActionOutcome {
  if (input !== savedInput) throw new Error('action_request_reused');
  return outcome();
}

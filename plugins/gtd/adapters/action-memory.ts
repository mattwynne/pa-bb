import type { ActionOwner } from '../domain/action.ts';
import type { ActionCommit, ActionOutcome, ActionRequest, ActionState, ActionStore } from '../application/action-store.ts';

export function memoryActionStore(): ActionStore {
  const states = new Map<string, ActionState>();
  const ids = new Set<string>();
  const receipts = new Map<string, { request: ActionRequest; outcome: ActionOutcome; commit: ActionCommit }>();
  const ownerKey = ({ kind, id }: ActionOwner) => JSON.stringify([kind, id]);
  return {
    read(owner) {
      return structuredClone(states.get(ownerKey(owner)) ?? null);
    },
    submit(request, decide) {
      const prior = receipts.get(request.id);
      if (prior) {
        if (prior.request.input !== request.input) throw new Error('action_request_reused');
        return structuredClone(prior.outcome);
      }
      const key = ownerKey(request.owner);
      const commit = structuredClone(decide(structuredClone(states.get(key) ?? null)));
      const created = commit.journal?.changes.filter(change => !change.before).map(change => change.after.id) ?? [];
      if (created.some(id => ids.has(id))) throw new Error('action_id_allocation_failed');
      const outcome = { ...commit.decision, owner: structuredClone(request.owner), sequence: receipts.size + 1 };
      if (commit.state) states.set(key, commit.state);
      for (const id of created) ids.add(id);
      receipts.set(request.id, { request: structuredClone(request), outcome, commit });
      return structuredClone(outcome);
    },
  };
}

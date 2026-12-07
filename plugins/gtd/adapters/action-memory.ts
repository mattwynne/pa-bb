import type { ActionOwner } from '../domain/action.ts';
import { replayActionReceipt, type ActionOutcome, type ActionState, type ActionStore } from '../application/action-store.ts';

export function memoryActionStore(): ActionStore {
  const states = new Map<string, ActionState>();
  const ids = new Set<string>();
  const receipts = new Map<string, { input: string; outcome: ActionOutcome }>();
  const ownerKey = ({ kind, id }: ActionOwner) => JSON.stringify([kind, id]);
  return {
    read(owner) {
      return structuredClone(states.get(ownerKey(owner)) ?? null);
    },
    submit(request, decide) {
      const prior = receipts.get(request.id);
      if (prior) return replayActionReceipt(request.input, prior.input, () => structuredClone(prior.outcome));
      const key = ownerKey(request.owner);
      const current = states.get(key) ?? null;
      const commit = structuredClone(decide(structuredClone(current)));
      const changes = commit.journal?.changes ?? [];
      const created = changes.filter(change => !change.before).map(change => change.after.id);
      if (created.some(id => ids.has(id))) throw new Error('action_id_allocation_failed');
      const outcome = { ...commit.decision, owner: structuredClone(request.owner), sequence: receipts.size + 1 };
      if (commit.initializeOwner || commit.journal) {
        const rows = new Map(current?.rows.map(row => [row.id, row]));
        for (const { after } of changes) rows.set(after.id, after);
        states.set(key, { rows: [...rows.values()], order: commit.journal?.order?.after ?? current?.order ?? [] });
      }
      for (const id of created) ids.add(id);
      receipts.set(request.id, { input: request.input, outcome });
      return structuredClone(outcome);
    },
  };
}

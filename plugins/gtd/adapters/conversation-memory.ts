import type { Conversation, ConversationOutcome, ConversationStore, ConversationSync } from '../application/correspondence.ts';

/** An in-memory store of saved conversations. A failed transaction restores the previous state. */
export function memoryConversationStore(project: (id: string) => boolean) {
  let lists = new Map<string, { conversations: Conversation[]; sync: ConversationSync }>();
  let requests = new Map<string, { fingerprint: string; outcome: ConversationOutcome }>();
  let entries: Parameters<ConversationStore['journal']>[0][] = [];
  let imported = false;
  const store: ConversationStore = {
    transaction(run) {
      const saved = { lists: new Map(lists), requests: new Map(requests), entries: [...entries] };
      try { return run(); }
      catch (error) { ({ lists, requests, entries } = saved); throw error; }
    },
    imported: () => imported,
    project,
    list: id => structuredClone(lists.get(id)?.conversations ?? []),
    sync: id => structuredClone(lists.get(id)?.sync),
    save: (id, conversations, sync) => { lists.set(id, structuredClone({ conversations, sync })); },
    request: id => requests.get(id),
    recordRequest: (id, fingerprint, outcome) => { requests.set(id, { fingerprint, outcome }); },
    journal: entry => { entries.push(structuredClone(entry)); },
  };
  return { store, markImported: () => { imported = true; }, journal: () => [...entries].reverse() };
}

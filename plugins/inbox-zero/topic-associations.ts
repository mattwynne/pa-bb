import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import type { deckRpc } from './deck-contract.ts';
import { DeckChanged, DeckError } from './deck-errors.ts';
import { sameTarget } from './gtd-matching.ts';
import type { Diagnose } from './review-diagnostics.ts';
import { automaticTargetChanged, chooseAssociation, conversationKey, coversTopicCorrespondence, topicConversations,
  topicEvidenceLimit, ownerDecided, resolveTopic,
  type Inventory, type Original, type Topic } from './topics.ts';

export type InventoryReader = (hints: {
  titles: string[]; indexLinks: boolean; review?: 'prepare' | 'verify'; keys?: string[];
}) => Promise<Inventory | undefined>;

export type TopicMetadata = {
  accountId: string;
  topics: readonly Topic[];
  originalsFor(topic: Topic): Original[];
};

export function originalsForLookup(metadata: TopicMetadata, topic: Topic) {
  if (ownerDecided(topic) || topic.independent) return [];
  const preview = structuredClone(topic);
  const originals = metadata.originalsFor(preview);
  return preview.independent ? [] : topicConversations(preview, originals).slice(-topicEvidenceLimit);
}

/** Coordinate only overlapping writes to the same Topic in the same account. */
export function trackTopicLookups() {
  const latest = new Map<string, symbol>();
  return (accountId: string, ids: string[]) => {
    const token = Symbol();
    const keys = new Map(ids.map(id => [id, JSON.stringify([accountId, id])]));
    for (const key of keys.values()) latest.set(key, token);
    return {
      current: (id: string) => latest.get(keys.get(id)!) === token,
      finish() {
        for (const key of keys.values()) if (latest.get(key) === token) latest.delete(key);
      },
    };
  };
}

export function topicAssociations(store: {
  read(sessionId: string): TopicMetadata;
  edit(sessionId: string, change: (metadata: TopicMetadata) => void): void;
}, ports: { inventory?: InventoryReader; diagnose: Diagnose }, stopped: AbortSignal, track = trackTopicLookups()) {
  let inventory: Inventory | undefined;
  let nextInventoryAt = 0;
  let inventoryTask: Promise<void> | undefined;
  let topicCursor = 0;

  function requireRunning() {
    if (stopped.aborted) throw new DeckError('Inbox Zero is reloading. Read the Mailbox again.');
  }

  function currentTopic(metadata: TopicMetadata, id: string, revision: string) {
    const topic = metadata.topics.find(topic => topic.id === id && topic.revision === revision);
    if (!topic) throw new DeckChanged('The Topic changed. Open it again.');
    return topic;
  }

  async function readInventory(titles: string[], indexLinks: boolean, review?: 'prepare' | 'verify', originals?: Original[]) {
    const keys = originals?.map(row => conversationKey(row.url));
    try { inventory = await ports.inventory?.({ titles, indexLinks, review, ...(keys && { keys }) }); }
    catch {
      inventory = undefined;
      if (!stopped.aborted) ports.diagnose('topic_gtd_lookup', 'unavailable');
    }
    return inventory;
  }

  async function readForTopicEdit<T>(accountId: string, ids: string[], request: Parameters<typeof readInventory>,
    apply: (inventory: Inventory | undefined, isCurrent: (id: string) => boolean) => T) {
    const lookup = track(accountId, ids);
    try { return apply(await readInventory(...request), lookup.current); }
    finally { lookup.finish(); }
  }

  function checkInventory(sessionId: string) {
    if (stopped.aborted || !ports.inventory || Date.now() < nextInventoryAt) return;
    if (inventoryTask) return inventoryTask;
    const metadata = store.read(sessionId);
    const topics = metadata.topics.filter(topic => !ownerDecided(topic));
    if (!topics.length) return;
    nextInventoryAt = Date.now() + 60_000;
    const batch = Array.from({ length: Math.min(32, topics.length) }, () => topics[topicCursor++ % topics.length]!);
    const originals = batch.flatMap(topic => originalsForLookup(metadata, topic));
    const titles = batch.map(topic => topic.title);
    inventoryTask = readForTopicEdit(metadata.accountId, batch.map(topic => topic.id), [titles, true, undefined, originals], (next, isCurrent) => {
      if (stopped.aborted) return;
      // An incomplete refill cannot establish a filing change. The verified
      // catalogue can still show that a saved target was deleted or renamed.
      const checking = next?.complete && !next.correspondenceKeys && !next.linksComplete && !next.linksUnavailable ?
        batch.filter(topic => automaticTargetChanged(topic, next)) : batch;
      if (!checking.length) return;
      store.edit(sessionId, metadata => {
        for (const prior of checking) {
          if (!isCurrent(prior.id)) continue;
          const topic = metadata.topics.find(topic => topic.id === prior.id && topic.revision === prior.revision);
          if (topic && isDeepStrictEqual(topic.finding, prior.finding)) resolveTopic(topic, metadata.originalsFor(topic), next);
        }
      });
    }).catch(error => {
      if (!stopped.aborted) ports.diagnose('topic_metadata_save', error instanceof DeckChanged ? 'conflict' : 'unavailable');
    })
      .finally(() => { inventoryTask = undefined; });
    return inventoryTask;
  }

  // Also serve older ambiguous Topics immediately, without rewriting a Plan or
  // waiting for the background rotation to reach this Topic.
  async function associationOptions({ sessionId, topicId, revision }: z.output<typeof deckRpc.deckAssociationOptions.input>) {
    const before = store.read(sessionId);
    const original = currentTopic(before, topicId, revision);
    const check = !ownerDecided(original) && !original.independent;
    const current = await readInventory([], check, check ? 'verify' : undefined, check ? originalsForLookup(before, original) : []);
    const metadata = store.read(sessionId);
    const preview = structuredClone(currentTopic(metadata, topicId, revision));
    const originals = metadata.originalsFor(preview);
    const covered = coversTopicCorrespondence(current, preview, topicConversations(preview, originals));
    resolveTopic(preview, originals, current);
    return { choices: current?.complete ? current.entries : [], shortlist: preview.shortlist ?? [],
      unavailable: !current?.complete || (check && !preview.independent && !covered) };
  }

  async function associations(sessionId: string) {
    requireRunning();
    store.read(sessionId);
    const current = await readInventory([], false, undefined, []);
    requireRunning();
    if (!current?.complete) throw new DeckError('GTD’s Projects and Areas could not be verified. Try again when GTD is available.');
    return current.entries;
  }

  async function changeAssociation({ sessionId, topicId, revision, target }: z.output<typeof deckRpc.deckChangeAssociation.input>) {
    const selected = target ? (await associations(sessionId)).find(row =>
      sameTarget(row, target)) : undefined;
    requireRunning();
    if (target && !selected) throw new DeckChanged('That GTD Project or Area is no longer in the verified list.');
    store.edit(sessionId, metadata => chooseAssociation(currentTopic(metadata, topicId, revision), selected));
  }

  async function recheckAssociation({ sessionId, topicId, revision }: z.output<typeof deckRpc.deckRecheckAssociation.input>) {
    requireRunning();
    const before = store.read(sessionId);
    const previous = currentTopic(before, topicId, revision);
    if (ownerDecided(previous))
      throw new DeckChanged('The Topic changed. Open it again.');
    const originals = originalsForLookup(before, previous);
    await readForTopicEdit(before.accountId, [topicId], [[previous.title], true, 'verify', originals], (current, isCurrent) => {
      requireRunning();
      if (!isCurrent(topicId)) throw new DeckChanged('The Topic was checked again. Open it again.');
      store.edit(sessionId, metadata => {
        const topic = currentTopic(metadata, topicId, revision);
        resolveTopic(topic, metadata.originalsFor(topic), current);
      });
    });
  }

  return { associations, associationOptions, changeAssociation, recheckAssociation, checkInventory, readInventory, readForTopicEdit,
    inventoryComplete: () => Boolean(inventory?.complete && inventory.linksComplete),
    drain: async () => { await inventoryTask; } };
}

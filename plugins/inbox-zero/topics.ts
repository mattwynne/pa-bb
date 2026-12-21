import { createHash, randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { association, reviewMessage, topicClaim } from './deck-contract.ts';

export type Association = z.output<typeof association>;
export type Claim = z.output<typeof topicClaim>;

// Old workers and saved Plans used question. Leave the stored evidence intact.
export function withHeading(claim: Claim) {
  if ('heading' in claim) return claim;
  const { question, ...rest } = claim;
  return { ...rest, heading: question };
}

export type Original = z.output<typeof reviewMessage>;
export type Topic = {
  id: string;
  revision: string;
  title: string;
  association?: Association;
  associationState: 'automatic' | 'owner' | 'removed' | 'unresolved' | 'uncaptured';
  areaContext?: string;
  uncaptured?: boolean;
  lookupDigest?: string;
  lookupEvidence?: Original[];
  independent?: true;
};
export type Topics = {
  topics: Topic[];
  memberships: Record<string, { revision: string; topicIds: string[]; corrected?: true; evidence: Original[] }>;
  related: { from: string; to: string; reason: string }[];
};
export type Inventory = {
  revision: string;
  entries: Association[];
  correspondence: { project: Association; urls: string[] }[];
  complete: boolean;
  linksComplete?: boolean;
};

export const normalizedTitle = (title: string) =>
  title.normalize('NFKC').replace(/^\p{Extended_Pictographic}[\uFE0F\s]*/u, '').trim().toLowerCase();

export function newTopic(title: string, claim?: Claim): Topic {
  return { id: randomUUID(), revision: randomUUID(), title, associationState: 'unresolved',
    ...(claim?.areaContext && { areaContext: claim.areaContext }), ...(claim?.uncaptured && { uncaptured: true }) };
}

export function resolveTopic(topic: Topic, originals: Original[], inventory: Inventory | undefined) {
  if (topic.associationState === 'removed' || topic.associationState === 'owner') return;
  const exact = inventory?.entries.filter(entry => normalizedTitle(entry.title) === normalizedTitle(topic.title)) ?? [];
  // Provider-verified URLs have a message suffix. A saved link may point at a different message in the same Conversation.
  const conversation = (url: string) => url.replace(/\.[A-Za-z0-9_-]+(?=$|[?#])/u, '');
  const evidence = new Map((topic.lookupEvidence ?? []).map(row => [row.id, row]));
  for (const original of originals) evidence.set(original.id, original);
  topic.lookupEvidence = [...evidence.values()];
  const links = new Set(topic.lookupEvidence.map(row => conversation(row.url)));
  const saved = !topic.independent && inventory?.linksComplete ? inventory.correspondence.filter(row => row.urls.some(url => links.has(conversation(url))))
    .map(row => row.project) : [];
  // Saved correspondence can itself concern multiple Topics. A named exact
  // Project is stronger evidence than a link shared by multiple Projects.
  const namedProjects = exact.filter(entry => entry.kind === 'project');
  const projects = [...namedProjects, ...saved.filter(entry =>
    !namedProjects.some(named => named.source === entry.source && named.id === entry.id))];
  const candidates = projects.length ? projects : exact.filter(entry => entry.kind === 'area');
  const digest = createHash('sha256').update(JSON.stringify([inventory?.complete, inventory?.linksComplete, candidates])).digest('hex');
  if (topic.lookupDigest === digest) return;
  topic.lookupDigest = digest;
  if (inventory?.complete && candidates.length === 1) topic.association = candidates[0];
  else delete topic.association;
  topic.associationState = topic.association ? 'automatic' :
    inventory?.complete && inventory.linksComplete && !candidates.length && topic.uncaptured ? 'uncaptured' : 'unresolved';
  topic.revision = randomUUID();
}

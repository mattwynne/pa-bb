import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import type { association, reviewMessage, topicClaim, topicMatch } from './deck-contract.ts';

import { sameTarget, validateTarget, type Target } from './gtd-matching.ts';

export type Match = z.output<typeof topicMatch>;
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
  associationState: 'automatic' | 'owner' | 'removed' | 'unresolved' | 'uncaptured' | 'ambiguous' | 'unavailable' | 'no_clear_match';
  finding?: Finding;
  areaContext?: string;
  lookupEvidence?: Original[];
  independent?: true;
};
export type Topics = {
  topics: Topic[];
  memberships: Record<string, { revision: string; topicIds: string[]; corrected?: true; evidence: Original[] }>;
  related: { from: string; to: string; reason: string }[];
};
type Finding = ({ state: 'ambiguous' | 'no_clear_match' | 'uncaptured' } | { state: 'matched'; target: Association; applicableAreaIds?: string[] }) &
  { evidenceIds: string[] };

export type Inventory = {
  revision: string;
  entries: Association[];
  correspondence: { project: Association; urls: string[] }[];
  complete: boolean;
  linksComplete?: boolean;
  projectDetails?: Record<string, { status?: string; areaIds: string[] }>;
};

export const normalizedTitle = (title: string) =>
  title.normalize('NFKC').replace(/^\p{Extended_Pictographic}[\uFE0F\s]*/u, '').trim().toLowerCase();

export function newTopic(title: string, claim?: Claim): Topic {
  return { id: randomUUID(), revision: randomUUID(), title, associationState: 'unresolved',
    ...(claim?.areaContext && { areaContext: claim.areaContext }) };
}

const ownerDecided = (topic: Topic) => topic.associationState === 'owner' || topic.associationState === 'removed';

// Earlier findings have no Area scope. Keep the original checks for those
// and for verified correspondence, which is independent of semantic matching.
function validateFinding(inventory: Inventory, { target, applicableAreaIds }: { target: Target; applicableAreaIds?: string[] }) {
  if (target.kind === 'area' || !applicableAreaIds) return validateTarget(inventory.entries, target);
  const areas = new Set(inventory.entries.filter(entry => entry.kind === 'area').map(entry => entry.id));
  const applicable = new Set(applicableAreaIds);
  const eligible = (id: string) => {
    const membership = inventory.projectDetails?.[id]?.areaIds;
    return !membership?.length || membership.some(area => applicable.has(area));
  };
  if (!inventory.entries.some(entry => sameTarget(entry, target))) return { state: 'missing' as const };
  if (applicableAreaIds.some(id => !areas.has(id)) || !eligible(target.id)) return { state: 'ambiguous' as const };
  return validateTarget(inventory.entries.filter(entry => entry.kind === 'project' && eligible(entry.id)), target);
}

/** Accept a finding only against the inventory and original reads issued to this preparation. */
export function assessTopic(topic: Topic, match: Match | undefined, issuedRevision: string | undefined,
  originals: Original[], inventory: Inventory | undefined) {
  if (ownerDecided(topic) || !match || !inventory?.complete || issuedRevision !== inventory.revision ||
      match.inventoryRevision !== issuedRevision || match.evidenceIds.some(id => !originals.some(original => original.id === id))) return;
  if (match.state === 'matched') {
    // A new assigned Project needs a verified overlap. Never infer responsibility from its title.
    const applicableAreaIds = match.target.kind === 'project' ? match.applicableAreaIds ?? [] : undefined;
    const verified = validateFinding(inventory, { target: match.target, applicableAreaIds });
    if (verified.state === 'missing') return;
    const previous = topic.finding?.state === 'matched' && topic.finding.target;
    if (previous && verified.state === 'matched' && !sameTarget(previous, verified.target) &&
        inventory.entries.some(entry => sameTarget(entry, previous))) {
      if (previous.kind === 'project' && verified.target.kind === 'area') return;
      if (previous.kind === verified.target.kind) {
        topic.finding = { state: 'ambiguous', evidenceIds: [...new Set([...topic.finding!.evidenceIds, ...match.evidenceIds])].slice(-25) };
        return;
      }
    }
    topic.finding = { ...verified, evidenceIds: match.evidenceIds,
      ...(verified.state === 'matched' && applicableAreaIds && { applicableAreaIds }) };
  } else if (match.state === 'ambiguous' || topic.finding?.state !== 'matched') {
    topic.finding = { state: match.state, evidenceIds: match.evidenceIds };
  }
}

export function resolveTopic(topic: Topic, originals: Original[], inventory: Inventory | undefined) {
  if (ownerDecided(topic)) return;
  const before = { state: topic.associationState, association: topic.association };
  const remembered = topic.finding?.state === 'matched' ? topic.finding : undefined;
  const verified = remembered && inventory?.complete ? validateFinding(inventory, remembered) : undefined;
  // Provider-verified URLs can point at different messages in the same Conversation.
  const conversation = (url: string) => url.replace(/\.[A-Za-z0-9_-]+(?=$|[?#])/u, '');
  const evidence = [...new Map([...(topic.lookupEvidence ?? []), ...originals].map(row => [row.id, row])).values()].slice(-100);
  if (evidence.length) topic.lookupEvidence = evidence;
  const links = new Set(evidence.map(row => conversation(row.url)));
  const saved = !topic.independent && inventory?.complete && inventory.linksComplete ?
    inventory.correspondence.filter(row => row.urls.some(url => links.has(conversation(url)))).map(row => row.project) : [];
  const savedProject = saved.length === 1 && inventory ? validateTarget(inventory.entries, saved[0]!) : undefined;
  const matched = verified?.state === 'matched' ? verified.target : undefined;
  const stale = verified?.state === 'missing';
  const ambiguous = topic.finding?.state === 'ambiguous' || verified?.state === 'ambiguous' ||
    saved.length > 1 || savedProject?.state === 'ambiguous' ||
    (matched?.kind === 'project' && savedProject?.state === 'matched' && !sameTarget(matched, savedProject.target));
  const selected = !ambiguous && !stale && inventory?.complete ?
    (savedProject?.state === 'matched' ? savedProject.target : matched) : undefined;
  if (selected) topic.association = selected;
  else delete topic.association;
  topic.associationState = selected ? 'automatic' : !inventory?.complete ? 'unavailable' :
    ambiguous ? 'ambiguous' : !stale && topic.finding?.state === 'uncaptured' && inventory.linksComplete ? 'uncaptured' : 'no_clear_match';
  if (!isDeepStrictEqual(before, { state: topic.associationState, association: topic.association })) topic.revision = randomUUID();
}

import { createHash, randomUUID } from 'node:crypto';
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
  shortlist?: Alternative[];
  areaContext?: string;
  lookupEvidence?: Original[];
  lookupEvidenceIncomplete?: true;
  independent?: true;
};
export type Topics = {
  topics: Topic[];
  memberships: Record<string, { revision: string; topicIds: string[]; corrected?: true; evidence: Original[] }>;
  related: { from: string; to: string; reason: string }[];
};
type Alternative = { target: Association; reason: string };
type Finding = ({ state: 'no_clear_match' | 'uncaptured' } |
  { state: 'ambiguous'; alternatives?: Alternative[]; applicableAreaIds?: string[] } |
  { state: 'matched'; target: Association; applicableAreaIds?: string[]; reviewed?: string; reason?: string }) &
  { evidenceIds: string[]; evidenceConversations?: Record<string, string> };

export type Inventory = {
  revision: string;
  entries: Association[];
  correspondence: { project: Association; urls: string[] }[];
  complete: boolean;
  linksComplete?: boolean;
  linksUnavailable?: boolean;
  /** Conversation keys checked across every Project, for this request only. */
  correspondenceKeys?: ReadonlySet<string>;
  projectDetails?: Record<string, { status?: string; areaIds: string[] }>;
};

export const normalizedTitle = (title: string) =>
  title.normalize('NFKC').replace(/^\p{Extended_Pictographic}[\uFE0F\s]*/u, '').trim().toLowerCase();

export function newTopic(title: string, claim?: Claim): Topic {
  return { id: randomUUID(), revision: randomUUID(), title, associationState: 'unresolved',
    ...(claim?.areaContext && { areaContext: claim.areaContext }) };
}

export const ownerDecided = (topic: Topic) => topic.associationState === 'owner' || topic.associationState === 'removed';

export function automaticTargetChanged(topic: Topic, inventory: Inventory) {
  const target = topic.associationState === 'automatic' ? topic.association : undefined;
  return target !== undefined && !inventory.entries.some(entry => sameTarget(entry, target) && entry.title === target.title);
}

export function topicEvidence(topic: Topic, memberships: Topics['memberships'], peers: readonly Topics['memberships'][]) {
  const graphs = [memberships, ...peers];
  const ids = new Set(graphs.flatMap(graph => Object.keys(graph).filter(id => graph[id]!.topicIds.includes(topic.id))));
  const evidence: Original[] = [];
  for (const id of ids) {
    const members = graphs.flatMap(graph => graph[id] ? [graph[id]!] : []);
    const corrections = members.filter(member => member.corrected);
    // A corrected assignment can supersede an older membership in another Mailbox.
    if (corrections.some(member => !member.topicIds.includes(topic.id))) continue;
    const assigned = members.filter(member => member.topicIds.includes(topic.id));
    if (members.some(member => member.topicIds.some(id => id !== topic.id &&
        corrections.every(correction => correction.topicIds.includes(id))))) topic.independent = true;
    for (const member of assigned) for (const original of member.evidence) evidence.push(original);
  }
  return evidence;
}

export function chooseAssociation(topic: Topic, selected: Association | undefined) {
  topic.revision = randomUUID();
  if (selected) topic.association = selected;
  else delete topic.association;
  topic.associationState = selected ? 'owner' : 'removed';
  delete topic.finding;
  delete topic.shortlist;
}

export function withdrawTopicEvidence(topic: Topic, removed: ReadonlySet<string>) {
  if (ownerDecided(topic)) return;
  if (topic.finding?.evidenceIds.some(id => removed.has(id))) delete topic.finding;
  topic.lookupEvidence = topic.lookupEvidence?.filter(original => !removed.has(original.id));
  delete topic.association;
  delete topic.shortlist;
  topic.associationState = 'unresolved';
  topic.revision = randomUUID();
}

type EvidenceIdentity = { id: string; url?: string; conversationId?: string };

// Fastmail's original read verifies this exact Conversation and message route.
// Preserve the exact-ID fallback for legacy originals without a verified route.
function originalConversation({ id, url }: EvidenceIdentity) {
  if (!url) return;
  try {
    const parsed = new URL(url);
    if (parsed.origin !== 'https://app.fastmail.com' || parsed.username || parsed.password || !parsed.pathname.startsWith('/mail/')) return;
    const match = /^([A-Za-z0-9_-]{1,256})\.([A-Za-z0-9_-]{1,256})$/u.exec(parsed.pathname.split('/').at(-1) ?? '');
    if (match?.[2] === id) return match[1];
  } catch { /* No verified Conversation route. */ }
}

export function topicEvidenceAllowed(topicId: string, memberships: readonly Topics['memberships'][]) {
  const withdrawn = memberships.flatMap(graph => Object.entries(graph)
    .filter(([, member]) => member.corrected && !member.topicIds.includes(topicId)));
  const conversations = new Set(withdrawn.map(([id]) => id));
  const originals = new Set(withdrawn.flatMap(([, member]) => member.evidence.map(row => row.id)));
  return (row: EvidenceIdentity) =>
    !originals.has(row.id) && !conversations.has(row.conversationId ?? originalConversation(row) ?? '');
}

export function withdrawExcludedTopicEvidence(topic: Topic, allowed: (row: EvidenceIdentity) => boolean, membershipChanged = false) {
  if (ownerDecided(topic)) return;
  const withdrawn = new Set(topic.lookupEvidence?.filter(row => !allowed(row)).map(row => row.id));
  for (const id of topic.finding?.evidenceIds ?? []) {
    if (!allowed({ id, conversationId: topic.finding?.evidenceConversations?.[id] })) withdrawn.add(id);
  }
  if (membershipChanged || withdrawn.size) withdrawTopicEvidence(topic, withdrawn);
}

export function topicAssociationChanged(before: Topic | undefined, after: Topic) {
  return !before || before.revision !== after.revision || !isDeepStrictEqual(before.finding, after.finding) ||
    before.independent !== after.independent || before.lookupEvidenceIncomplete !== after.lookupEvidenceIncomplete;
}

export function adoptTopicAssociation(topic: Topic, next: Topic) {
  if (ownerDecided(topic) && !ownerDecided(next)) return false;
  if (next.independent) topic.independent = true;
  topic.revision = next.revision;
  topic.associationState = next.associationState;
  if (next.association) topic.association = next.association;
  else delete topic.association;
  if (next.shortlist) topic.shortlist = next.shortlist;
  else delete topic.shortlist;
  topic.lookupEvidence = next.lookupEvidence;
  if (next.lookupEvidenceIncomplete) topic.lookupEvidenceIncomplete = true;
  if (next.finding) topic.finding = next.finding;
  else delete topic.finding;
  return true;
}

// Earlier findings have no Area scope. Keep the original checks for those
// and for verified correspondence, which is independent of semantic matching.
function validateFinding(inventory: Inventory, { target, applicableAreaIds }: { target: Target; applicableAreaIds?: string[] },
  mode: 'automatic' | 'choice' = 'automatic') {
  // Equal titles block automatic selection. The owner can distinguish exact
  // records in the picker, which also shows their IDs in that case.
  const validate = (entries: Association[]) => {
    if (mode === 'automatic') return validateTarget(entries, target);
    const entry = entries.find(item => sameTarget(item, target));
    return entry ? { state: 'matched' as const, target: entry } : { state: 'missing' as const };
  };
  if (target.kind === 'area' || !applicableAreaIds) return validate(inventory.entries);
  const areas = new Set(inventory.entries.filter(entry => entry.kind === 'area').map(entry => entry.id));
  const applicable = new Set(applicableAreaIds);
  const eligible = (id: string) => {
    const membership = inventory.projectDetails?.[id]?.areaIds;
    return !membership?.length || membership.some(area => applicable.has(area));
  };
  if (!inventory.entries.some(entry => sameTarget(entry, target))) return { state: 'missing' as const };
  if (applicableAreaIds.some(id => !areas.has(id)) || !eligible(target.id)) return { state: 'ambiguous' as const };
  return validate(inventory.entries.filter(entry => entry.kind === 'project' && eligible(entry.id)));
}

// Different message links can identify the same Conversation in the same
// account. Normalize the path only, as GTD's SQLite index does.
export function conversationKey(url: string) {
  const suffix = url.search(/[?#]/u);
  const end = suffix < 0 ? url.length : suffix;
  return url.slice(0, end).replace(/\.[A-Za-z0-9_-]+$/u, '') + url.slice(end);
}

export const topicEvidenceLimit = 100;

export function topicConversations(topic: Topic, originals: Original[]) {
  const byId = new Map([...(topic.lookupEvidence ?? []), ...originals].map(row => [row.id, row]));
  const compare = (a: Original, b: Original) =>
    (a.receivedAt ?? '').localeCompare(b.receivedAt ?? '') || a.id.localeCompare(b.id);
  const byConversation = new Map<string, Original>();
  for (const row of byId.values()) {
    const key = conversationKey(row.url);
    const current = byConversation.get(key);
    if (!current || compare(current, row) < 0) byConversation.set(key, row);
  }
  return [...byConversation.values()].sort(compare);
}

export function coversCorrespondence(inventory: Inventory | undefined, originals: Original[]) {
  if (!inventory?.complete) return false;
  if (inventory.linksComplete) return true;
  const keys = inventory.correspondenceKeys;
  return Boolean(keys && !inventory.linksUnavailable && originals.every(row => keys.has(conversationKey(row.url))));
}

export function coversTopicCorrespondence(inventory: Inventory | undefined, topic: Topic, conversations: Original[]) {
  return !topic.lookupEvidenceIncomplete && conversations.length <= topicEvidenceLimit && coversCorrespondence(inventory, conversations);
}

export function savedMatches(originals: Original[], inventory: Inventory) {
  if (!coversCorrespondence(inventory, originals)) return [];
  return indexedMatches(originals, inventory);
}

function indexedMatches(originals: Original[], inventory: Inventory) {
  return inventory.correspondence.flatMap(({ project, urls }) => {
    const links = new Set(inventory.correspondenceKeys ? urls : urls.map(conversationKey));
    const evidenceIds = originals.filter(row => links.has(conversationKey(row.url))).map(row => row.id);
    const target = evidenceIds.length && inventory.entries.find(entry => sameTarget(entry, project));
    return target ? [{ target, evidenceIds }] : [];
  });
}

export type CorrespondenceReview = { id: string; saved: ReturnType<typeof savedMatches>; originals: Original[] };

// Recheck the actual filings and decision after submission. The catalogue
// revision checks what the reviewer saw when issuing a new finding.
function signature(choice: Association, saved: CorrespondenceReview['saved'], originals: Original[]) {
  const links = new Map(originals.map(row => [row.id, conversationKey(row.url)]));
  const pairs = saved.flatMap(({ target, evidenceIds }) => evidenceIds.filter(id => links.has(id))
    .map(id => JSON.stringify([target.source, target.id, target.title, links.get(id)])));
  return createHash('sha256').update(JSON.stringify([choice.kind, choice.source, choice.id, choice.title, [...new Set(pairs)].sort()])).digest('hex');
}

function reviewedMatch(match: Extract<Match, { state: 'matched' }>, target: Association, review?: CorrespondenceReview) {
  if (!review || !match.reason || match.correspondenceReview !== review.id) return;
  const cited = review.originals.filter(row => match.evidenceIds.includes(row.id));
  if (cited.length !== new Set(match.evidenceIds).size) return;
  const relevant = review.saved.filter(row => row.evidenceIds.some(id => match.evidenceIds.includes(id)));
  if (!relevant.length || (relevant.length === 1 && sameTarget(target, relevant[0].target))) return;
  return signature(target, relevant, cited);
}

const semanticReason = 'The reviewer linked this work to the Topic.';
const savedReason = 'A supporting conversation is filed on this Project.';

/** Accept a finding only against the inventory and original reads issued to this preparation. */
export function assessTopic(topic: Topic, match: Match | undefined, issuedRevision: string | undefined,
  originals: Original[], inventory: Inventory | undefined, review?: CorrespondenceReview, resolutionOriginals = originals) {
  if (ownerDecided(topic) || !match || !inventory?.complete || issuedRevision !== inventory.revision ||
      match.inventoryRevision !== issuedRevision || match.evidenceIds.some(id => !originals.some(original => original.id === id))) return;
  if (inventory.correspondenceKeys) {
    if (!review || match.evidenceIds.some(id => {
      const current = originals.find(row => row.id === id);
      const issued = review.originals.find(row => row.id === id);
      return !current || !issued || current.url !== issued.url || current.subject !== issued.subject ||
        current.receivedAt !== issued.receivedAt;
    })) return;
    const cited = originals.filter(row => match.evidenceIds.includes(row.id));
    if (!coversCorrespondence(inventory, cited) || !topic.independent &&
        !coversTopicCorrespondence(inventory, topic, topicConversations(topic, resolutionOriginals))) return;
  }
  function remember(finding: Finding) {
    const evidenceConversations = Object.fromEntries(finding.evidenceIds.flatMap(id => {
      const original = originals.find(row => row.id === id);
      const conversationId = (original && originalConversation(original)) ?? topic.finding?.evidenceConversations?.[id];
      return conversationId ? [[id, conversationId]] : [];
    }));
    topic.finding = { ...finding, ...(Object.keys(evidenceConversations).length && { evidenceConversations }) };
    return true;
  }
  if (match.state === 'matched') {
    // A new assigned Project needs a verified overlap. Never infer responsibility from its title.
    const applicableAreaIds = match.target.kind === 'project' ? match.applicableAreaIds ?? [] : undefined;
    const verified = validateFinding(inventory, { target: match.target, applicableAreaIds });
    if (verified.state === 'missing') return;
    const reviewed = verified.state === 'matched' && !topic.independent ? reviewedMatch(match, verified.target, review) : undefined;
    const previous = topic.finding?.state === 'matched' && topic.finding.target;
    if (previous && verified.state === 'matched' && !sameTarget(previous, verified.target) &&
        inventory.entries.some(entry => sameTarget(entry, previous))) {
      if (previous.kind === 'project' && verified.target.kind === 'area') return;
      if (previous.kind === verified.target.kind && !reviewed) {
        return remember({ state: 'ambiguous', alternatives: [
          { target: previous, reason: 'An earlier review identified this work.' },
          { target: verified.target, reason: match.reason ?? semanticReason },
        ], evidenceIds: [...new Set([...topic.finding!.evidenceIds, ...match.evidenceIds])].slice(-25) });
      }
    }
    return remember({ ...verified, evidenceIds: match.evidenceIds,
      ...(verified.state === 'matched' && { applicableAreaIds, reviewed, reason: match.reason }) });
  } else if (match.state === 'ambiguous') {
    const applicableAreaIds = match.applicableAreaIds ?? [];
    const alternatives = match.alternatives?.flatMap(({ target, reason }) => {
      const verified = validateFinding(inventory, { target, applicableAreaIds }, 'choice');
      return verified.state === 'matched' ? [{ target: verified.target, reason }] : [];
    });
    return remember({ state: 'ambiguous', evidenceIds: match.evidenceIds, alternatives, applicableAreaIds });
  } else if (topic.finding?.state !== 'matched') {
    return remember({ state: match.state, evidenceIds: match.evidenceIds });
  }
}

export function resolveTopic(topic: Topic, originals: Original[], inventory: Inventory | undefined) {
  if (ownerDecided(topic)) return;
  const snapshot = () => ({ state: topic.associationState, association: topic.association, shortlist: topic.shortlist });
  const before = snapshot();
  const finding = topic.finding;
  const remembered = finding?.state === 'matched' ? finding : undefined;
  const verified = remembered && inventory?.complete ? validateFinding(inventory, remembered) : undefined;
  const evidence = topicConversations(topic, originals);
  // Remember clipping across reloads. Rechecking a retained subset cannot
  // show whether a discarded Conversation has a competing filing.
  if (evidence.length > topicEvidenceLimit) topic.lookupEvidenceIncomplete = true;
  if (evidence.length) topic.lookupEvidence = evidence.slice(-topicEvidenceLimit);
  const reviewed = remembered?.reviewed && !topic.independent;
  const covered = coversTopicCorrespondence(inventory, topic, evidence);
  const cold = !topic.independent && !topic.lookupEvidenceIncomplete && inventory?.complete && !inventory.correspondenceKeys &&
    inventory.linksComplete === false && !inventory.linksUnavailable;
  const previous = cold && topic.associationState === 'automatic' ? topic.association : undefined;
  const retained = previous && inventory ? remembered && sameTarget(previous, remembered.target) ? verified :
    validateFinding(inventory, { target: previous }) : undefined;
  // A partial index can show competing filings. It cannot establish that a
  // filing disappeared or that a previously reviewed choice lost its basis.
  const saved = !topic.independent && inventory?.complete && (covered || retained?.state === 'matched' && !reviewed) ?
    indexedMatches(evidence, inventory) : [];
  const savedProject = saved.length === 1 && inventory ? validateTarget(inventory.entries, saved[0]!.target) : undefined;
  const matched = verified?.state === 'matched' ? verified.target : undefined;
  const stale = verified?.state === 'missing';
  const informed = reviewed && covered && matched && remembered.reviewed === signature(matched, saved, evidence);
  const ambiguous = finding?.state === 'ambiguous' || verified?.state === 'ambiguous' || retained?.state === 'ambiguous' ||
    saved.length > 1 || savedProject?.state === 'ambiguous' || (reviewed && !cold && !informed) ||
    (matched?.kind === 'project' && savedProject?.state === 'matched' && !sameTarget(matched, savedProject.target));
  const unavailable = !inventory?.complete || (!topic.independent && !covered &&
    (topic.lookupEvidenceIncomplete || inventory.correspondenceKeys || inventory.linksUnavailable || (reviewed && !retained) ||
      topic.associationState === 'ambiguous' || topic.associationState === 'unavailable'));
  const previousChoice = retained?.state === 'matched' ? retained.target : undefined;
  const verifiedFiling = covered && savedProject?.state === 'matched' ? savedProject.target : undefined;
  const selected = unavailable || stale ? undefined : informed && matched ? matched :
    ambiguous ? undefined : previousChoice ?? verifiedFiling ?? (reviewed ? undefined : matched);
  if (selected) topic.association = selected;
  else delete topic.association;
  topic.associationState = selected ? 'automatic' : unavailable ? 'unavailable' :
    ambiguous ? 'ambiguous' : !stale && finding?.state === 'uncaptured' && covered ? 'uncaptured' : 'no_clear_match';

  delete topic.shortlist;
  if (topic.associationState === 'ambiguous' && inventory) {
    const choices: Alternative[] = [];
    function add(target: Association, reason: string) {
      if (choices.length < 5 && !choices.some(row => sameTarget(row.target, target))) choices.push({ target, reason });
    }
    if (finding?.state === 'ambiguous') {
      for (const { target, reason } of finding.alternatives ?? []) {
        const valid = validateFinding(inventory, { target, applicableAreaIds: finding.applicableAreaIds }, 'choice');
        if (valid.state === 'matched') add(valid.target, reason);
      }
    }
    if (matched) add(matched, remembered?.reason ?? semanticReason);
    if (choices.length < 2) for (const { target } of saved) add(target, savedReason);
    if (choices.length) topic.shortlist = choices;
  }
  if (!isDeepStrictEqual(before, snapshot())) topic.revision = randomUUID();
}

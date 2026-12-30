import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DeckChanged } from './deck-errors.ts';
import type { Conversation, Session } from './deck.ts';
import type { PlanMailChanges } from './plan-mail-evidence.ts';
import { lookup, memberKey, membersOf, providerId, type Member } from './plan-rows.ts';
import type { ConversationUpdate } from './review-mail.ts';
import type { Original } from './topics.ts';

/** What opening a Ready Topic found in Fastmail. */
export type CheckOutcome = 'current' | 'unverified' | 'moved' | 'requeued' | 'keeps_changing' | 'skipped';
/** Review prepares a Topic again automatically at most this many times. */
export const requeueLimit = 3;
export const changedNotice = 'This email changed. BB is updating the plan.';
export const keepsChanging = 'This email keeps changing in Fastmail.';

export type ApprovedPlan = Conversation & { approved: NonNullable<Conversation['approved']> };

export const finishPlan = (item: Conversation, archiveState: NonNullable<Conversation['result']>['archiveState'], sentence: string) => {
  item.status = 'done';
  item.result = { status: 'done', archiveState, sentence };
  delete item.attention;
  delete item.ownerAction;
};

/** Apply verified evidence to the live Ready revision after the coordinator checks its identity. */
export function reviseReadyPlan(row: Conversation, current: Session, found: PlanMailChanges, background: boolean): CheckOutcome {
  delete row.checked;
  const { additions, update, changed, departed, sources } = found;
  // A deferred Plan with surviving or new mail keeps its revision until Resume.
  if (background && row.later && (sources.length || changed || additions.size || row.topicUpdate)) return 'skipped';
  if (additions.size || row.topicUpdate) {
    delete row.topicUpdate;
    return requeueRow(row, current, additions, update);
  }
  // Every email has left the Mailbox. The Plan's steps are not run and nothing is archived.
  if (!sources.length && !changed) {
    finishPlan(row, 'already_moved', `Already moved out of ${folderName(current)}.`);
    delete row.notice;
    delete row.later;
    return 'moved';
  }
  if (changed || departed) return requeueRow(row, current, undefined, {}, true);
  return 'current';
}

export const approvalNeedsRevision = (row: Conversation, found: PlanMailChanges) =>
  row.pendingTopicMembers?.length || found.additions.size || found.changed || found.departed;

/**
 * Prepare the updated conversation again in the same review thread.
 * New mail always does. A changed email does at most requeueLimit times automatically; the next change stops for the owner.
 */
function requeueRow(row: Conversation, current: Session, additions: ReadonlyMap<string, string[]> | undefined, update: ConversationUpdate,
  changed = false) {
  const receipt = row.approved && current.receipts?.[row.approved.requestId];
  if (receipt?.approval.learn) receipt.learningSettled = true;
  for (const key of ['approved', 'ownerAction', 'attention', 'awaitingInteraction', 'originalLink'] as const) delete row[key];
  delete row.archiveOnly;
  // New mail in the folder joins the review, so the next plan's archive covers it.
  for (const member of membersOf(row)) {
    member.emailIds = [...new Set([...member.emailIds, ...(additions?.get(memberKey(current, member)) ?? additions?.get(providerId(member)) ?? [])])];
    const claimed = lookup(current, member.conversationId);
    if (claimed?.coveredBy === row.conversationId) {
      claimed.emailIds = member.emailIds;
      claimed.startingIds = [...new Set([...(claimed.startingIds ?? []), ...member.emailIds])];
    }
  }
  if (row.startingIds) row.startingIds = [...new Set([...row.startingIds, ...row.emailIds])];
  if (changed && (row.changes ?? 0) >= requeueLimit) {
    stopRequeue(row);
    return 'keeps_changing' as const;
  }
  // Keep the owner's unapproved edits. The updated card asks the owner to check them.
  reprepareWithEdits(row, changed ? changedNotice : newMailNotice(update, true), update);
  if (changed) row.changes = (row.changes ?? 0) + 1;
  return 'requeued' as const;
}

function mergePendingTopicMembers(current: Session, row: Conversation) {
  mergeTopicMembers(current, row, row.pendingTopicMembers ?? []);
  delete row.pendingTopicMembers;
}

export function reviseBeforeDispatch(row: ApprovedPlan, current: Session, found: PlanMailChanges) {
  if (row.pendingTopicMembers?.length) mergePendingTopicMembers(current, row);
  // These steps were approved but never dispatched. Restore them as a proposal.
  const approved = row.approved;
  if (approved.revised) {
    const incoming = row.ownerPlan;
    row.ownerPlan = { revision: randomUUID(), todos: approved.steps.map(content => ({ content, status: 'pending' })) };
    mergeOwnerEdits(row, incoming);
  }
  const outcome = requeueRow(row, current, found.additions, found.update, Boolean(found.changed || found.departed));
  return outcome === 'keeps_changing' ? 'limit' : found.additions.size ? 'new_mail' : 'changed';
}

export function reviseCompletedWork(row: ApprovedPlan, current: Session, found?: PlanMailChanges) {
  rememberCompletedSteps(row, row.approved.steps);
  mergePendingTopicMembers(current, row);
  requeueRow(row, current, found?.additions, found?.update ?? {}, Boolean(found?.changed));
}

function rememberCompletedSteps(row: Conversation, steps: string[]) {
  row.completedWork = [...new Set([...(row.completedWork ?? []), ...steps])];
}

export function offerRemainingArchive(row: Conversation, completedSteps: string[]) {
  rememberCompletedSteps(row, completedSteps);
  row.status = 'ready';
  row.archiveOnly = true;
  row.revision = randomUUID();
  row.notice = 'The other work is complete. Review the remaining archive.';
  if (row.lesson) row.lesson = { ...row.lesson, revision: randomUUID(), pending: false };
  delete row.approved;
  delete row.archiveStarted;
  row.ownerPlan = { revision: randomUUID(), todos: [] };
}

export function deferDiscoveredMail(lead: Conversation, item: Conversation, emailId: string) {
  const member = membersOf(lead).find(member => member.conversationId === item.conversationId);
  if (member && !lead.pendingTopicMembers?.some(pending => pending.emailIds.includes(emailId)))
    deferTopicMembers(lead, [{ ...member, emailIds: [emailId], source: undefined }]);
}

export function includeDiscoveredMail(lead: Conversation, item: Conversation, emailId: string) {
  const member = membersOf(lead).find(member => member.conversationId === item.conversationId)!;
  member.emailIds = [...member.emailIds, emailId];
  item.emailIds = member.emailIds;
  item.startingIds = [...new Set([...(item.startingIds ?? []), ...item.emailIds])];
  if (lead.status === 'ready')
    reprepareWithEdits(lead, 'New email arrived. Inbox Zero is updating the plan.', {});
}

const mergeOriginals = (a: Original[] = [], b: Original[] = []) =>
  [...new Map([...a, ...b].map(message => [message.id, message])).values()];

function mergeOwnerEdits(owner: Conversation, incoming: Conversation['ownerPlan']) {
  const conflict = owner.ownerPlan && incoming &&
    !isDeepStrictEqual({ ...owner.ownerPlan, revision: null }, { ...incoming, revision: null });
  owner.ownerPlan ??= incoming;
  if (conflict) {
    owner.topicDispute = true;
    owner.editConflict = incoming;
  }
  return conflict;
}

export function absorbTopic(ownerSession: Session, owner: Conversation, sourceSession: Session, source: Conversation) {
  const topicId = owner.topicId!;
  const topic = ownerSession.topics.topics.find(row => row.id === topicId);
  if (!topic) throw new DeckChanged('The owning Topic changed.');
  const accepted = Boolean(owner.approved || owner.archivePending || owner.archiveStarted || ['applying', 'needs_you'].includes(owner.status));
  const claimed = [...membersOf(owner), ...(owner.pendingTopicMembers ?? [])];
  const additions = membersOf(source).flatMap(member => {
    const mailboxId = member.mailboxId ?? sourceSession.mailbox.mailboxId;
    const known = new Set(claimed.filter(row => (row.mailboxId ?? ownerSession.mailbox.mailboxId) === mailboxId)
      .flatMap(row => row.emailIds));
    const ids = member.emailIds.filter(id => !known.has(id));
    return ids.length ? [{ ...member, emailIds: ids, mailboxId, folder: member.folder ?? sourceSession.folder }] : [];
  });
  for (const member of membersOf(source)) {
    const id = providerId(member);
    const local = sourceSession.topics.memberships[id];
    const prior = ownerSession.topics.memberships[id];
    if (!local?.topicIds.includes(topicId)) continue;
    if (prior?.corrected && !prior.topicIds.includes(topicId)) continue;
    ownerSession.topics.memberships[id] = {
      revision: randomUUID(), topicIds: [...new Set([...(prior?.topicIds ?? []).filter(id =>
        ownerSession.topics.topics.some(topic => topic.id === id)), topicId])],
      evidence: mergeOriginals(prior?.evidence, local.evidence), ...(prior?.corrected && { corrected: true }),
    };
  }
  if (source.completedWork)
    owner.completedWork = [...new Set([...(owner.completedWork ?? []), ...source.completedWork])];
  owner.evidence = mergeOriginals(owner.evidence, source.evidence);
  owner.originalsRead = mergeOriginals(owner.originalsRead, source.originalsRead);
  const conflict = mergeOwnerEdits(owner, source.ownerPlan);
  if (accepted) {
    deferTopicMembers(owner, additions);
  } else if (additions.length || conflict || source.ownerPlan) {
    mergeTopicMembers(ownerSession, owner, additions);
    owner.revision = randomUUID();
    if (owner.lesson) owner.lesson = { ...owner.lesson, revision: randomUUID(), pending: false };
    owner.notice = conflict ? 'This Topic has conflicting owner edits. Resolve them before approving.' :
      'New evidence arrived for this Topic. Review the updated Plan.';
    if (owner.later) owner.topicUpdate = true;
    if (!owner.later && !conflict) {
      owner.status = 'preparing';
      owner.prep = 'pending';
      owner.prompts = 0;
      owner.newMail = {};
      delete owner.preparationId;
      delete owner.groupChecked;
      delete owner.refresh;
    }
  }
  source.coveredBy = owner.conversationId;
  source.topicOwner = { sessionId: ownerSession.id, conversationId: owner.conversationId };
  if (source.threadId && source.threadId !== owner.threadId) source.archiveThread = true;
  delete source.later;
}

function deferTopicMembers(row: Conversation, additions: Member[]) {
  row.pendingTopicMembers = [...(row.pendingTopicMembers ?? []), ...additions];
  row.notice = 'New evidence is waiting for the approved work to settle.';
}

function mergeTopicMembers(session: Session, owner: Conversation, additions: Member[]) {
  if (!additions.length) return;
  const bySource = new Map(membersOf(owner).map(member => [memberKey(session, member), member]));
  for (const member of additions) {
    const existing = bySource.get(memberKey(session, member));
    if (existing) {
      existing.emailIds = [...new Set([...existing.emailIds, ...member.emailIds])];
      if (!member.source || !existing.emailIds.every(id => existing.source?.sources.some(source => source.emailId === id)))
        delete existing.source;
    } else {
      (owner.related ??= []).push(member);
      bySource.set(memberKey(session, member), member);
    }
  }
}

export function newMailNotice({ incomingSender, ownerReply }: ConversationUpdate, preparing: boolean) {
  const update = incomingSender ? `New email from ${incomingSender}.` :
    ownerReply ? 'You replied.' : 'This conversation changed.';
  return preparing ? update : `${update} Review the updated plan.`;
}

export function reprepare(item: Conversation, notice: string) {
  item.status = 'preparing';
  item.prep = 'pending';
  item.notice = notice;
  if (item.lesson) item.lesson = { ...item.lesson, revision: randomUUID(), pending: false };
  for (const key of ['source', 'brief', 'revision', 'todos', 'ownerPlan', 'progress', 'checklistIssue', 'refresh', 'preparationId', 'checked'] as const) delete item[key];
}

function reprepareWithEdits(row: Conversation, notice: string, update: ConversationUpdate) {
  const ownerPlan = row.ownerPlan;
  reprepare(row, notice);
  if (ownerPlan) row.ownerPlan = ownerPlan;
  row.newMail = update;
  row.requeues = (row.requeues ?? 0) + 1;
  row.prompts = 0;
}

/** Automatic re-preparation stopped. The owner checks the email and rechecks preparation. */
function stopRequeue(item: Conversation) {
  item.status = 'blocked';
  item.detail = keepsChanging;
  item.preparationNextStep = 'Check the email in Fastmail, then recheck preparation.';
  for (const key of ['notice', 'refresh', 'checked'] as const) delete item[key];
}

export const folderName = (session: Session) => session.folder.split('/').at(-1) || session.folder;

export function applyMembership(item: Conversation, emailIds: string[], countMoved = true) {
  // A partially reduced queue entry still needs the normal conversation read before screening.
  if (item.status !== 'found' || !emailIds.length) item.startingIds ??= item.emailIds;
  if (countMoved) item.moved = (item.moved ?? 0) + item.emailIds.length - emailIds.length;
  if (!isDeepStrictEqual(item.emailIds, emailIds)) delete item.originalLink;
  item.emailIds = emailIds;
  if (!emailIds.length && !item.related?.some(member => member.emailIds.length)) {
    item.status = 'moved';
    if (item.threadId) item.archiveThread = true;
    for (const key of ['notice', 'refresh'] as const) delete item[key];
  }
}

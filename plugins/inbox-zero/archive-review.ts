import { randomUUID } from 'node:crypto';
import type { Session } from './deck.ts';
import type { Membership } from './folder-review.ts';

type Row = Session['conversations'][number];
export type ArchiveReview = {
  conversationId: string; emailIds: string[]; markedDoneAt: number; completedWork: string[]; topicId?: string;
};

// Legacy approvals omitted archiveIds when the entire coverage was approved.
// A manual finish by itself says nothing about whether an archive was intended.
export function archiveReviews(session: Session, row: Row, owner = session): ArchiveReview[] {
  const { approved, result } = row;
  if (owner.mailbox.accountId !== session.mailbox.accountId ||
      row.status !== 'done' || row.coveredBy || row.later || row.topicDispute || row.archivePending ||
      row.awaitingInteraction || row.ownerAction || result?.automatic || !result?.markedDoneAt ||
      result.archiveState !== 'not_run' || !approved?.archive || approved.dispatch !== 'sent' ||
      !Array.isArray(approved.steps) || !Array.isArray(approved.covered) ||
      row.todos?.some(todo => todo.status !== 'completed')) return [];

  const mailboxId = session.mailbox.mailboxId;
  const completedWork = [...new Set([...(row.completedWork ?? []), ...approved.steps,
    ...(row.todos ?? []).map(todo => todo.content)])];
  const reviews: ArchiveReview[] = [];
  for (const member of [row, ...(row.related ?? [])]) {
    const folder = ('mailboxId' in member ? member.mailboxId : undefined) ?? owner.mailbox.mailboxId;
    if (folder !== mailboxId) continue;
    const conversationId = member.providerConversationId ?? member.conversationId;
    const ids = member.emailIds.filter(id => !row.archivedIds?.includes(id) &&
      approved.covered.some(scope => scope.conversationId === conversationId && scope.emailIds.includes(id)) &&
      (!approved.archiveIds || approved.archiveIds.includes(id)) &&
      (!approved.removals || approved.removals.some(removal => removal.emailId === id && removal.mailboxIds.includes(mailboxId))));
    if (ids.length) reviews.push({ conversationId, emailIds: ids, completedWork, markedDoneAt: result.markedDoneAt,
      ...(row.topicId && { topicId: row.topicId }) });
  }
  return reviews;
}

// Consume the check in the same save as the new row. A missing email, even if
// later moved back, and a subsequent manual finish cannot revive the old approval.
export function returnRemainingMail(session: Session, inventory: Membership[], peers: Session[]) {
  const observed = new Map(inventory.map(row => [row.emailId, row]));
  const busy = new Set<string>();
  const claimed = new Set<string>();
  const topics = new Set<string>();
  for (const board of [session, ...peers]) for (const row of board.conversations) {
    if (row.coveredBy || ['done', 'moved'].includes(row.status)) continue;
    if (row.topicId) topics.add(row.topicId);
    for (const member of [row, ...(row.related ?? []), ...(row.pendingTopicMembers ?? [])]) {
      busy.add(member.providerConversationId ?? member.conversationId);
      for (const id of member.emailIds) claimed.add(id);
    }
  }
  const before = Date.parse(session.discovery.before);
  const pending: ArchiveReview[] = [];
  const screened = new Set(session.screenedEmailIds);
  for (const review of session.archiveReviews ?? []) {
    if (before < review.markedDoneAt) { pending.push(review); continue; }
    const { conversationId, topicId } = review;
    const emailIds = review.emailIds.filter(id => observed.get(id)?.conversationId === conversationId);
    if (!emailIds.length) continue;
    if (busy.has(conversationId) || topicId && topics.has(topicId) || emailIds.some(id => claimed.has(id))) {
      pending.push({ ...review, emailIds });
      continue;
    }
    // These messages already passed standing cleanup. Use normal preparation,
    // membership and original reads, with a new binding and no execution state.
    const subject = observed.get(emailIds.at(-1)!)!.subject;
    session.conversations.push({
      conversationId: randomUUID(), providerConversationId: conversationId, subject,
      emailIds, startingIds: emailIds, status: 'found', completedWork: review.completedWork,
      ...(topicId && session.topics.memberships[conversationId]?.topicIds.includes(topicId) && { topicId }),
      ...(session.separateConversations?.includes(conversationId) && { separate: true }),
      notice: 'The earlier archive did not run. Review the email still in this folder.',
    });
    busy.add(conversationId);
    for (const id of emailIds) {
      screened.add(id);
      if (!session.discovery.slots.includes(id)) session.discovery.slots.push(id);
    }
  }
  session.screenedEmailIds = [...screened];
  session.archiveReviews = pending;
}

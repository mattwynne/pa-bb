import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { standingResultSentence, type DoneEntry, type doneQuery } from './deck-contract.ts';
import type { Conversation, Session } from './deck.ts';
import { membersOf } from './plan-rows.ts';
import { withHeading } from './topics.ts';

type Cleanup = Session['cleanup'];
type CleanupResult = Cleanup['archives'][number];
export const cleanupResults = ({ archives, trashes }: Cleanup) => [...archives, ...(trashes ?? [])];

// A Plan is Done once its effects, including any final archive, are verified. Done entries are snapshots, so
// they keep their exact BB Thread when discovery later retires the row or reuses its Conversation ID.
function planEntry(session: Session, item: Conversation, finishedAt: number | null, upgraded: boolean): DoneEntry {
  const messages = membersOf(item).flatMap(member => member.source ? member.source.messages?.length ?
    member.source.messages : [member.source.mail.message] : []);
  const unique = [...new Map(messages.map(message => [message.id, message])).values()];
  const mails = membersOf(item).flatMap(member => member.source ? [member.source.mail] : []);
  const senders = [...new Set([...unique.map(message => message.sender), ...mails.map(mail => mail.sender),
    ...(item.originalsRead ?? []).filter(row => unique.some(message => message.id === row.id)).map(row => row.sender),
    item.skim?.sender ?? undefined].filter((sender): sender is string => Boolean(sender)))];
  const emails = unique.length ? unique.map(({ id, subject, url }) => ({ id, subject, url })) :
    item.originalLink ? [{ id: item.originalLink.emailId, subject: item.subject, url: item.originalLink.url }] : [];
  const topic = session.topics?.topics.find(row => row.id === item.topicId)?.title;
  const approved = item.approved;
  const plan = approved && {
    brief: session.planVersions?.[approved.fingerprint]?.brief ?? item.brief?.brief ?? '',
    steps: [...approved.steps],
    archiveIds: [...approved.archiveIds],
    ...(approved.removals && { removals: approved.removals.map(
      ({ emailId, mailboxIds }) => ({ emailId, mailboxIds: [...mailboxIds] })) }),
  };
  const preference = approved && session.receipts?.[approved.requestId]?.example?.preference;
  return {
    ...(plan && { plan }), ...(preference && { preference }),
    id: randomUUID(), kind: 'plan', finishedAt: item.result?.markedDoneAt ?? finishedAt,
    outcome: item.result?.sentence ?? 'Done.', ...(item.result?.markedDoneAt && { markedDone: true as const }),
    ...(topic && { topic }), ...(item.claim && { heading: withHeading(item.claim).heading }),
    subject: item.subject, senders, emails, conversationId: item.conversationId, ...(item.planId && { planId: item.planId }),
    ...(item.threadId && { threadId: item.threadId,
      thread: item.chatArchive === 'archived' ? 'archived' as const : 'waiting' as const }),
    ...(upgraded && { upgraded: true as const }),
  };
}
const ruleEntry = (row: CleanupResult, finishedAt: number | null, upgraded: boolean): DoneEntry => ({
  id: randomUUID(), kind: 'rule', finishedAt, outcome: standingResultSentence(row), subject: row.subject,
  senders: row.sender ? [row.sender] : [], emails: [{ id: row.emailId, subject: row.subject, ...(row.url && { url: row.url }) }], ...(row.ruleTitle !== undefined && { ruleTitle: row.ruleTitle }),
  ...(row.action && { action: row.action }), ...(upgraded && { upgraded: true as const }),
});
/** Record newly finished work in its current save, or bring forward Outcomes from version 8. */
export function recordDone(session: Session, legacy?: {
  finishedAt?(sessionId: string, conversationId: string): number | undefined;
}) {
  const upgraded = legacy !== undefined;
  const entries: DoneEntry[] = [];
  for (const item of session.conversations) {
    if (item.coveredBy || item.doneId || item.resultArchived || item.status !== 'done' || !item.result || item.result.automatic) continue;
    const finishedAt = upgraded ? legacy.finishedAt?.(session.id, item.conversationId) ?? null : Date.now();
    const entry = planEntry(session, item, finishedAt, upgraded);
    entries.push(entry);
    item.doneId = entry.id;
  }
  for (const row of cleanupResults(session.cleanup)) {
    if (row.doneId || row.resultArchived) continue;
    const entry = ruleEntry(row, upgraded ? null : Date.now(), upgraded);
    entries.push(entry);
    row.doneId = entry.id;
  }
  if (upgraded) {
    // Oldest first, so the newest upgraded result leads Done. Unknown finish times sort first.
    entries.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
  }
  if (upgraded || entries.length) {
    const done = session.done ??= [];
    for (const entry of entries) done.push(entry);
  }
}

export function listDone(session: Session, { query, before }: z.output<typeof doneQuery>) {
  const all = session.done ?? [];
  const needle = query?.toLocaleLowerCase();
  const matches = (entry: DoneEntry) => !needle || [entry.topic, entry.heading, entry.subject, entry.ruleTitle,
    ...entry.senders, ...entry.emails.map(email => email.subject)].some(value => value?.toLocaleLowerCase().includes(needle));
  const entries: DoneEntry[] = [];
  let nextBefore: number | null = null;
  let total = 0;
  for (let index = all.length - 1; index >= 0; index--) {
    if (!matches(all[index])) continue;
    total++;
    if (index >= (before ?? all.length)) continue;
    if (entries.length < 25) entries.push(all[index]);
    else nextBefore ??= index + 1;
  }
  return { entries, total, nextBefore };
}

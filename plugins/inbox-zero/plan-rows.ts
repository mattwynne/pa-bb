import type { Conversation, Session } from './deck.ts';
import type { MailSnapshot } from './review-mail.ts';

export type Member = { conversationId: string; mailboxId?: string; folder?: string; providerConversationId?: string; emailIds: string[]; source?: MailSnapshot };
export type Preparation = { source?: MailSnapshot; related?: Member[] };

export const lookup = (session: Session, id: string) => session.conversations.find(item => item.conversationId === id);
export const providerId = (member: Member) => member.providerConversationId ?? member.conversationId;
export const membersOf = (item: Member & { related?: Member[] }) => [item, ...(item.related ?? [])];
export const memberKey = (session: Session, member: Member) => JSON.stringify([member.mailboxId ?? session.mailbox.mailboxId, providerId(member)]);
export const outstanding = (item: Conversation) => !item.coveredBy && !['done', 'moved'].includes(item.status);
export const coverageOf = (item: Member & { related?: Member[] }) =>
  membersOf(item).map(member => ({ conversationId: providerId(member), emailIds: member.emailIds }));

export function reviewThreadBinding(session: Session, threadId: string, conversationId: string) {
  const row = lookup(session, conversationId);
  return (row?.threadId === threadId ? row.threadBinding : undefined) ?? conversationId;
}

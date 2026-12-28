import type { Conversation, DeckPorts, Session } from './deck.ts';
import { pageSize } from './folder-review.ts';
import { ReviewCheckError, reviewCheck } from './review-diagnostics.ts';
import type { ConversationUpdate, MailSnapshot, MailTarget } from './review-mail.ts';
import { memberKey, membersOf, providerId, type Member, type Preparation } from './plan-rows.ts';

export type PlanMailChanges = {
  sources: MailSnapshot['sources']; additions: Map<string, string[]>; update: ConversationUpdate;
  changed?: 'membership_changed' | 'source_changed'; departed: boolean;
};

export function planMailEvidence(ports: Pick<DeckPorts, 'conversation' | 'membership' | 'review' | 'diagnose'>) {
  const target = (session: Session, item: Member, emailIds = item.emailIds): MailTarget => ({
    accountId: session.mailbox.accountId, mailboxId: item.mailboxId ?? session.mailbox.mailboxId, conversationId: providerId(item),
    emailIds, anchorId: emailIds.at(-1)!,
  });

  function readMember(session: Session, member: Member, emailIds: string[],
    onOriginal?: Parameters<DeckPorts['review']['readMail']>[1]) {
    return ports.review.readMail(target(session, member, emailIds), onOriginal);
  }

  async function presentIds(session: Session, item: Member) {
    const eligible = new Set<string>();
    for (let offset = 0; offset < item.emailIds.length; offset += pageSize) {
      const batch = item.emailIds.slice(offset, offset + pageSize);
      const rows = await reviewCheck('membership', () => ports.membership({ ...session.mailbox, mailboxId: item.mailboxId ?? session.mailbox.mailboxId }, batch), batch[0]);
      for (const row of rows) {
        if (!row.inFolder) continue;
        if (row.conversationId !== providerId(item)) throw new ReviewCheckError('membership', 'conversation_mismatch', row.emailId);
        eligible.add(row.emailId);
      }
    }
    return item.emailIds.filter(id => eligible.has(id));
  }

  async function conversationMembers(session: Session, item: Conversation, signal: AbortSignal) {
    const { rows } = await reviewCheck('conversation_membership', () =>
      ports.conversation(session.mailbox, session.discovery.before, providerId(item), signal), item.emailIds[0]);
    const observed = new Set(rows.map(row => row.emailId));
    if (rows.some(row => row.conversationId !== providerId(item)) || observed.size !== rows.length)
      throw new ReviewCheckError('conversation_membership', 'source_mismatch');
    return { rows, observed };
  }

  async function refreshMembers(session: Session, item: Conversation) {
    if (!item.related?.length) return;
    const related: Member[] = [];
    for (const member of item.related) {
      const emailIds = await presentIds(session, member);
      const source = emailIds.length ? await readMember(session, member, emailIds) : undefined;
      related.push({ ...member, emailIds, source });
    }
    return related;
  }

  async function refresh(session: Session, item: Conversation) {
    const emailIds = await presentIds(session, item);
    const related = await refreshMembers(session, item);
    const preparation: Preparation = { related, source: emailIds.length ? await readMember(session, item, emailIds) : undefined };
    return { emailIds, preparation };
  }

  async function describeConversationUpdate(mail: Pick<MailTarget, 'accountId' | 'anchorId'>, ids: string[]): Promise<ConversationUpdate> {
    try { return await ports.review.conversationUpdate(mail, ids); }
    catch (error) {
      ports.diagnose('conversation_update', error instanceof ReviewCheckError ? error.reason : 'unavailable');
      return {};
    }
  }

  /** Compare a Topic's emails with Fastmail: what can still be archived, new mail, changes in place and departures. */
  async function changes(session: Session, item: Conversation, signal: AbortSignal): Promise<PlanMailChanges> {
    const found: PlanMailChanges = { sources: [], additions: new Map(), update: {}, departed: false };
    const rememberUpdate = ({ incomingSender, ownerReply }: ConversationUpdate) => {
      if (incomingSender) found.update.incomingSender ??= incomingSender;
      if (ownerReply) found.update.ownerReply ??= ownerReply;
    };
    for (const original of membersOf(item)) {
      const ids = original.emailIds.filter(id => !item.archivedIds?.includes(id));
      if (!ids.length) continue;
      const member = ids.length === original.emailIds.length ? original : {
        ...original, emailIds: ids, source: original.source && { ...original.source,
          sources: original.source.sources.filter(source => ids.includes(source.emailId)) },
      };
      const mail = target(session, member);
      const mailbox = { ...session.mailbox, mailboxId: mail.mailboxId };
      const present = await presentIds(session, member);
      const inFolder = async () => {
        const { rows } = await reviewCheck('conversation_membership', () =>
          ports.conversation(mailbox, new Date().toISOString(), providerId(member), signal), member.emailIds[0]);
        if (rows.some(row => row.conversationId !== providerId(member)))
          throw new ReviewCheckError('archive', 'conversation_mismatch');
        return rows.map(row => row.emailId);
      };
      if (!present.length) {
        if (member.emailIds.length) found.departed = true;
        const ids = await inFolder();
        if (ids.length) {
          found.additions.set(memberKey(session, member), ids);
          rememberUpdate(await describeConversationUpdate(mail, ids));
        }
        else if (item.related?.length && member.source) {
          // Another member can still be waiting even though these messages moved elsewhere.
          const check = await ports.review.movedSource(mail, member.source);
          if (check.status === 'new_mail') {
            found.additions.set(memberKey(session, member), []);
            rememberUpdate(check);
          }
        }
      } else if (present.length !== member.emailIds.length || !member.source) {
        found.changed = 'membership_changed';
      } else {
        const snapshot = await ports.review.readMail(mail);
        const check = await ports.review.archiveSource(mail, member.source, snapshot);
        if (check.status === 'changed') found.changed ??= 'source_changed';
        else if (check.status === 'new_mail') {
          found.additions.set(memberKey(session, member), await inFolder());
          rememberUpdate(check);
        } else found.sources.push(...snapshot.sources);
      }
    }
    return found;
  }

  return { readMember, presentIds, conversationMembers, refreshMembers, refresh, changes, describeConversationUpdate };
}

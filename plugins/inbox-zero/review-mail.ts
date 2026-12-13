import { isDeepStrictEqual } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { bodyUnavailable, mailCard, mailId, reviewMessage, reviewSearch, reviewSearchPage } from './deck-contract.ts';
import { ReviewCheckError, reviewCheck } from './review-diagnostics.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const exactSource = z.object({ accountId: mailId, emailId: mailId, identity: hash, mailboxIds: z.array(mailId).max(128) });
const source = exactSource.extend({ version: hash });
const previewSource = exactSource.extend({ conversationId: mailId });
const conversationSource = source.extend({ conversationId: mailId, memberIds: z.array(mailId).min(1) });
const original = reviewMessage;
export const evidence = source.extend({
  messages: z.array(original.extend({ text: z.string().max(12000), partial: z.literal(true).optional() })).max(100),
  coverage: z.object({ total: z.number().int().positive(), incomplete: z.boolean() }),
  sender: z.email().optional(),
  bodyUnavailable: bodyUnavailable.optional(),
});
const ownMessages = z.object({ own: z.array(mailId).max(20), others: z.array(z.object({ id: mailId,
  sender: z.object({ email: z.email(), name: z.string().max(120).optional() }).nullable() })).max(20) });
const archiveResult = z.enum(['confirmed', 'skipped', 'changed', 'retryable', 'permanent', 'uncertain']);
type RpcInput = Exclude<Parameters<BbPluginApi['sdk']['plugins']['callRpc']>[0]['input'], undefined>;
type Call = <T extends z.ZodType>(method: string, input: RpcInput, schema: T, signal?: AbortSignal) => Promise<z.output<T>>;
export type MailTarget = { accountId: string; mailboxId: string; conversationId: string; emailIds: string[]; anchorId: string };
export type MailSnapshot = { mail: z.infer<typeof mailCard>; messages: z.infer<typeof original>[];
  sources: z.infer<typeof source>[]; memberIds?: string[] };
/** unchanged: archive as reviewed. new_mail: someone else wrote in the conversation. changed: anything else. */
export type SourceCheck = { status: 'unchanged' | 'changed' } | { status: 'new_mail'; sender?: string };

export function reviewMail(mail: Call) {
  const search = (scope: { accountId: string; mailboxId: string }, input: z.output<typeof reviewSearch>) =>
    reviewCheck('account_search', () => mail('searchReviewMail', { ...scope, ...input }, reviewSearchPage));

  async function readRelated(accountId: string, candidate: { emailId: string; conversationId: string }, expected?: z.infer<typeof source>) {
    const { emailId, conversationId } = candidate;
    const detail = await reviewCheck('body_evidence', () => mail('readMailEvidence', { accountId, emailId }, evidence), emailId);
    if (expected && (detail.identity !== expected.identity || detail.version !== expected.version ||
        !isDeepStrictEqual(detail.mailboxIds, expected.mailboxIds)))
      throw new ReviewCheckError('body_evidence', 'selected_evidence_changed', emailId);
    const message = detail.messages.find(row => row.id === emailId);
    if (detail.accountId !== accountId || detail.emailId !== emailId || !message ||
        new URL(message.url).pathname.split('/').at(-1) !== conversationId + '.' + emailId)
      throw new ReviewCheckError('body_evidence', 'source_mismatch', emailId);
    return { ...message, sender: detail.sender ?? null, coverage: detail.coverage };
  }

  async function readOriginal(target: MailTarget) {
    const { accountId, anchorId: emailId, conversationId } = target;
    const metadata = await reviewCheck('original_metadata', () => mail('inboxZeroOriginal', { accountId, emailId },
      source.extend({ original, sender: z.email().optional() })), emailId);
    if (metadata.accountId !== accountId || metadata.emailId !== emailId || metadata.original.id !== emailId)
      throw new ReviewCheckError('original_metadata', 'source_mismatch', emailId);
    const card = mailCard.safeParse({ message: metadata.original, ...(metadata.sender ? { sender: metadata.sender } : {}) });
    if (!card.success) throw new ReviewCheckError('card_evidence', 'invalid_response', emailId);
    if (new URL(card.data.message.url).pathname.split('/').at(-1) !== conversationId + '.' + emailId)
      throw new ReviewCheckError('original_metadata', 'conversation_link_mismatch', emailId);
    return { identity: metadata.identity, mail: card.data };
  }

  /** Card metadata and source fingerprints. Cards do not read message bodies; the agent supplies the quote. */
  async function readMail(target: MailTarget, rememberOriginal?: (link: { emailId: string; url: string }) => void): Promise<MailSnapshot> {
    const { accountId, mailboxId, emailIds } = target;
    const anchor = { accountId, emailId: target.anchorId };
    const originalRead = readOriginal(target).then(metadata => {
      rememberOriginal?.({ emailId: metadata.mail.message.id, url: metadata.mail.message.url });
      return metadata;
    });
    const [metadata, conversation, previews] = await Promise.all([
      originalRead,
      reviewCheck('conversation_evidence', () => mail('readMailConversation', anchor, conversationSource), anchor.emailId),
      Promise.all(emailIds.map(emailId =>
        reviewCheck('archive_preview', () => mail('previewArchive', { accountId, emailId, mailboxId }, previewSource), emailId))),
    ]).catch(async error => {
      // A failed preview can finish before the exact original read. Keep that verified link on the flagged card.
      if (rememberOriginal) await originalRead.catch(() => {});
      throw error;
    });
    const members = new Set(conversation.memberIds);
    if (conversation.accountId !== accountId || conversation.emailId !== anchor.emailId ||
        conversation.conversationId !== target.conversationId || members.size !== conversation.memberIds.length ||
        !emailIds.every(emailId => members.has(emailId)))
      throw new ReviewCheckError('conversation_evidence', 'source_mismatch', anchor.emailId);
    for (const [index, row] of previews.entries()) {
      const emailId = emailIds[index];
      if (row.accountId !== accountId || row.emailId !== emailId || row.conversationId !== target.conversationId)
        throw new ReviewCheckError('archive_preview', 'source_mismatch', emailId);
      if (!row.mailboxIds.includes(mailboxId))
        throw new ReviewCheckError('archive_preview', 'mailbox_membership_missing', emailId);
    }
    const exactAnchor = previews.find(row => row.emailId === anchor.emailId);
    if (metadata.identity !== exactAnchor?.identity || conversation.identity !== exactAnchor.identity ||
        !isDeepStrictEqual(conversation.mailboxIds, exactAnchor.mailboxIds))
      throw new ReviewCheckError('original_metadata', 'source_mismatch', anchor.emailId);
    const sources = previews.map(({ conversationId: _, ...row }) => ({ ...row, version: conversation.version }));
    const messages = [metadata.mail.message];
    for (const row of sources) {
      if (row.emailId === anchor.emailId) continue;
      const exact = await readOriginal({ ...target, anchorId: row.emailId });
      if (exact.identity !== row.identity) throw new ReviewCheckError('original_metadata', 'source_mismatch', row.emailId);
      messages.push(exact.mail.message);
    }
    return { sources, messages, mail: metadata.mail, memberIds: [...members].sort() };
  }

  /**
   * The plan's drafts, and replies or forwards the owner sends, can add conversation members.
   * Fastmail verifies which additions are the owner's own drafts or sent copies. Any other addition is new mail.
   */
  async function checkAdditions(target: MailTarget, old: string[], latest: string[]): Promise<SourceCheck> {
    const unchanged = { status: 'unchanged' } as const, changed = { status: 'changed' } as const;
    if (isDeepStrictEqual(old, latest)) return unchanged;
    const added = latest.filter(id => !old.includes(id));
    if (!old.length || !added.length) return changed;
    // Check the newest additions. More than 20 new messages is new mail whatever they are.
    const { own, others } = await reviewCheck('archive_own_messages', () => mail('inboxZeroOwnMessages',
      { accountId: target.accountId, emailId: target.anchorId, emailIds: added.slice(-20) }, ownMessages), target.anchorId);
    if (added.length <= 20 && added.every(id => own.includes(id))) return old.every(id => latest.includes(id)) ? unchanged : changed;
    const sender = [...others].reverse().find(row => row.sender)?.sender;
    return { status: 'new_mail', ...(sender ? { sender: sender.name || sender.email } : {}) };
  }

  async function archiveSource(target: MailTarget, before: MailSnapshot, after: MailSnapshot): Promise<SourceCheck> {
    if (!isDeepStrictEqual(before.sources.map(({ version, ...row }) => row), after.sources.map(({ version, ...row }) => row)))
      return { status: 'changed' };
    if (isDeepStrictEqual(before.sources, after.sources) && isDeepStrictEqual(before.memberIds, after.memberIds))
      return { status: 'unchanged' };
    if (isDeepStrictEqual(before.memberIds, after.memberIds)) return { status: 'changed' };
    return checkAdditions(target, before.memberIds ?? [], after.memberIds ?? []);
  }

  async function movedSource(target: MailTarget, before: MailSnapshot): Promise<SourceCheck> {
    const { accountId, anchorId: emailId, conversationId } = target;
    const detail = await reviewCheck('conversation_evidence', () => mail('readMailConversation',
      { accountId, emailId }, conversationSource), emailId);
    const anchor = before.sources.find(source => source.emailId === emailId);
    if (detail.accountId !== accountId || detail.emailId !== emailId || detail.conversationId !== conversationId ||
        detail.identity !== anchor?.identity || new Set(detail.memberIds).size !== detail.memberIds.length)
      throw new ReviewCheckError('conversation_evidence', 'source_mismatch', emailId);
    return checkAdditions(target, before.memberIds ?? [], [...detail.memberIds].sort());
  }

  function archive(row: MailSnapshot['sources'][number], mailboxId: string, signal: AbortSignal) {
    const { version, ...source } = row;
    return mail('archive', { ...source, removeMailboxIds: [mailboxId], threadVersion: version }, archiveResult, signal);
  }

  return { search, readMail, readRelated, archiveSource, movedSource, archive };
}

import { isDeepStrictEqual } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { bodyUnavailable, emailDetail, mailCard, mailId, reviewMessage, reviewSearch, reviewSearchPage } from './deck-contract.ts';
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
const detailEvidence = evidence.extend({ standingMetadata: z.object({
  attachments: emailDetail.shape.attachments.unwrap(),
}).optional() });
const sentReply = z.object({ id: mailId, sentAt: z.iso.datetime().optional() });
const ownMessages = z.object({ own: z.array(mailId).max(20), others: z.array(z.object({ id: mailId,
  incoming: z.literal(true).optional(),
  sender: z.object({ email: z.email(), name: z.string().max(120).optional() }).nullable() })).max(20),
  sentReplies: z.array(sentReply).max(20).optional() });
const archiveResult = z.enum(['confirmed', 'skipped', 'changed', 'retryable', 'permanent', 'uncertain']);
type RpcInput = Exclude<Parameters<BbPluginApi['sdk']['plugins']['callRpc']>[0]['input'], undefined>;
type Call = <T extends z.ZodType>(method: string, input: RpcInput, schema: T, signal?: AbortSignal) => Promise<z.output<T>>;
export type MailTarget = { accountId: string; mailboxId: string; conversationId: string; emailIds: string[]; anchorId: string };
export type MailSnapshot = { mail: z.infer<typeof mailCard>; messages: z.infer<typeof original>[];
  sources: z.infer<typeof source>[]; memberIds?: string[] };
export type ConversationUpdate = { incomingSender?: string; ownerReply?: z.infer<typeof sentReply> };
/** Only unchanged sources can be archived. New mail returns the plan to preparation. */
export type SourceCheck = { status: 'unchanged' | 'changed' } | ({ status: 'new_mail' } & ConversationUpdate);

function describeUpdate(evidence: z.infer<typeof ownMessages>, ids: string[]): ConversationUpdate {
  const sender = [...evidence.others].reverse().find(row => ids.includes(row.id) && row.incoming && row.sender)?.sender;
  const ownerReply = evidence.sentReplies?.filter(row => ids.includes(row.id))
    .sort((a, b) => (Date.parse(b.sentAt ?? '') || 0) - (Date.parse(a.sentAt ?? '') || 0))[0];
  return { ...(sender ? { incomingSender: sender.name || sender.email } : {}), ...(ownerReply ? { ownerReply } : {}) };
}

export function reviewMail(mail: Call) {
  const search = (scope: { accountId: string; mailboxId: string }, input: z.output<typeof reviewSearch>) =>
    reviewCheck('account_search', () => mail('searchReviewMail', { ...scope, ...input }, reviewSearchPage));
  const classify = (target: Pick<MailTarget, 'accountId' | 'anchorId'>, ids: string[]) =>
    reviewCheck('archive_own_messages', () => mail('inboxZeroOwnMessages',
      { accountId: target.accountId, emailId: target.anchorId, emailIds: ids }, ownMessages), target.anchorId);

  async function conversationUpdate(target: Pick<MailTarget, 'accountId' | 'anchorId'>, emailIds: string[]) {
    const ids = emailIds.slice(-20);
    return describeUpdate(await classify(target, ids), ids);
  }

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

  /**
   * Read a card's exact email. Pass conversationVersion: false only after verifying that every message added to
   * the conversation is the owner's own reply or draft.
   */
  async function readDetail(accountId: string, { emailId, conversationId }: { emailId: string; conversationId: string },
    expected: z.infer<typeof source>, { conversationVersion = true } = {}): Promise<z.output<typeof emailDetail>> {
    const detail = await reviewCheck('body_evidence', () => mail('inboxZeroEvidence',
      { accountId, emailId, standing: true, reportEmpty: true }, detailEvidence), emailId);
    if (detail.accountId !== accountId || detail.emailId !== emailId || detail.identity !== expected.identity ||
        conversationVersion && detail.version !== expected.version || !isDeepStrictEqual(detail.mailboxIds, expected.mailboxIds))
      throw new ReviewCheckError('body_evidence', 'selected_evidence_changed', emailId);
    const message = detail.messages.find(row => row.id === emailId);
    const fallback = message ? undefined : await readOriginal({ accountId, mailboxId: '', anchorId: emailId, emailIds: [emailId], conversationId });
    if (fallback && fallback.identity !== expected.identity)
      throw new ReviewCheckError('body_evidence', 'selected_evidence_changed', emailId);
    const metadata = message ?? fallback!.mail.message;
    if (new URL(metadata.url).pathname.split('/').at(-1) !== conversationId + '.' + emailId)
      throw new ReviewCheckError('body_evidence', 'source_mismatch', emailId);
    return { ...metadata, text: message?.text ?? '', sender: detail.sender ?? null,
      ...(message?.partial || detail.coverage.incomplete ? { partial: true as const } : {}),
      ...(detail.standingMetadata ? { attachments: detail.standingMetadata.attachments } : {}) };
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
    // Keep the archive exception bounded. More than 20 additions always requires fresh review.
    const ids = added.slice(-20);
    const evidence = await classify(target, ids);
    const { own } = evidence;
    if (added.length <= 20 && added.every(id => own.includes(id))) return old.every(id => latest.includes(id)) ? unchanged : changed;
    return { status: 'new_mail', ...describeUpdate(evidence, ids) };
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

  function archive(row: MailSnapshot['sources'][number], mailboxId: string | string[], signal: AbortSignal) {
    const { version, ...source } = row;
    return mail('archive', { ...source, removeMailboxIds: Array.isArray(mailboxId) ? mailboxId : [mailboxId], threadVersion: version }, archiveResult, signal);
  }

  function reconcileArchive(row: MailSnapshot['sources'][number], mailboxId: string | string[], signal: AbortSignal) {
    const { version, ...source } = row;
    return mail('archive', { ...source, removeMailboxIds: Array.isArray(mailboxId) ? mailboxId : [mailboxId], reconcile: true }, archiveResult, signal);
  }

  return { reconcileArchive, search, readMail, readRelated, readDetail, archiveSource, movedSource, conversationUpdate, archive };
}

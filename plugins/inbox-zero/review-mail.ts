import { isDeepStrictEqual } from 'node:util';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { bodyUnavailable, mailCard, mailId } from './deck-contract.ts';
import { ReviewCheckError, reviewCheck } from './review-diagnostics.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const exactSource = z.object({ accountId: mailId, emailId: mailId, identity: hash, mailboxIds: z.array(mailId).max(128) });
const source = exactSource.extend({ version: hash });
const previewSource = exactSource.extend({ conversationId: mailId });
const conversationSource = source.extend({ conversationId: mailId, memberIds: z.array(mailId).min(1) });
const original = z.object({ id: mailId, subject: z.string().max(400), url: z.string(), receivedAt: z.iso.datetime({ offset: true }) });
export const evidence = source.extend({
  messages: z.array(original.extend({ text: z.string().max(12000), partial: z.literal(true).optional() })).max(100),
  coverage: z.object({ total: z.number().int().positive(), incomplete: z.boolean() }),
  sender: z.email().optional(),
  bodyUnavailable: bodyUnavailable.optional(),
});
const replySource = z.object({ source: z.object({ identity: hash, receivedAt: original.shape.receivedAt, correspondent: z.email() }) });
const replyMessage = mailCard.shape.message;
const replyTrace = z.object({ drafts: z.array(replyMessage).max(10), sent: z.array(replyMessage).max(10), incomplete: z.boolean() });
const archiveResult = z.enum(['confirmed', 'skipped', 'changed', 'retryable', 'permanent', 'uncertain']);
type RpcInput = Exclude<Parameters<BbPluginApi['sdk']['plugins']['callRpc']>[0]['input'], undefined>;
type Call = <T extends z.ZodType>(method: string, input: RpcInput, schema: T, signal?: AbortSignal) => Promise<z.output<T>>;
export type MailTarget = { accountId: string; mailboxId: string; conversationId: string; emailIds: string[]; anchorId: string };
export type MailSnapshot = { mail: z.infer<typeof mailCard>; sources: z.infer<typeof source>[]; memberIds?: string[] };
const related = z.object({ matches: z.array(z.object({ original })).max(10), incomplete: z.boolean() });
export type RelatedSnapshot = z.output<typeof related>;

export function reviewMail(mail: Call) {
  async function readRelated(accountId: string, candidate: { emailId: string; conversationId: string }, expected?: z.infer<typeof source>) {
    const { emailId, conversationId } = candidate;
    const detail = await reviewCheck('body_evidence', () => mail('readMailEvidence', { accountId, emailId }, evidence), emailId);
    if (expected && (detail.identity !== expected.identity || detail.version !== expected.version ||
        !isDeepStrictEqual(detail.mailboxIds, expected.mailboxIds)))
      throw new ReviewCheckError('body_evidence', 'selected_evidence_changed', emailId);
    const message = detail.messages.find(row => row.id === emailId);
    if (detail.accountId !== accountId || detail.emailId !== emailId || !message ||
        new URL(message.url).pathname.split('/').at(-1)?.split('.')[0] !== conversationId)
      throw new Error('Related original could not be verified');
    return { ...message, sender: detail.sender ?? null };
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
    return { sources, mail: metadata.mail, memberIds: [...members].sort() };
  }

  async function traceReply(anchor: MailSnapshot['sources'][number]) {
    const input = { accountId: anchor.accountId, emailId: anchor.emailId };
    const { source: reply } = await mail('inboxZeroReplySource', input, replySource);
    if (reply.identity !== anchor.identity) throw new ReviewCheckError('archive_freshness', 'source_mismatch');
    return mail('inboxZeroReplyTrace', { ...input, identity: anchor.identity, since: reply.receivedAt }, replyTrace);
  }


  async function readRelatedSnapshot(target: MailTarget, snapshot: MailSnapshot) {
    const query = snapshot.mail.message.subject.replace(/^(?:(?:re|fwd?):\s*)+/i, '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 160);
    return mail('inboxZeroRelated', { accountId: target.accountId, emailId: target.anchorId, query: query || '(no subject)' }, related);
  }

  /** A native reply draft can add a thread member. Verify that every addition is a reply draft for this exact source. */
  async function archiveSource(target: MailTarget, before: MailSnapshot, after: MailSnapshot) {
    if (!isDeepStrictEqual(before.sources.map(({ version, ...row }) => row), after.sources.map(({ version, ...row }) => row))) return false;
    if (isDeepStrictEqual(before.sources, after.sources) && isDeepStrictEqual(before.memberIds, after.memberIds)) return true;
    const old = before.memberIds ?? [];
    const latest = after.memberIds ?? [];
    const added = latest.filter(id => !old.includes(id));
    if (!old.length || !added.length || old.some(id => !latest.includes(id))) return false;
    const trace = await traceReply(after.sources.find(row => row.emailId === target.anchorId)!);
    return !trace.incomplete && added.every(id => trace.drafts.some(draft => draft.id === id));
  }

  function archive(row: MailSnapshot['sources'][number], mailboxId: string, signal: AbortSignal) {
    const { version, ...source } = row;
    return mail('archive', { ...source, removeMailboxIds: [mailboxId], threadVersion: version }, archiveResult, signal);
  }

  return { readMail, readRelated, readRelatedSnapshot, archiveSource, archive };
}

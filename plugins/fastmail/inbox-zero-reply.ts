import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { messageWebUrl } from './email-url.ts';
import { Jmap, JmapLabelError } from './jmap-labels.ts';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const exact = z.strictObject({ accountId: z.string().regex(/^u[0-9a-f]{8}$/), emailId: id });
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const messageId = z.string().min(1).max(998).regex(/^[^\x00-\x20<>\x7f]+$/);
const address = z.email().max(320);
const original = z.strictObject({ id, subject: z.string().max(400), receivedAt: z.iso.datetime(),
  url: z.string().regex(/^https:\/\/app\.fastmail\.com\/mail\/Archive\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\?u=[a-f0-9]{8}$/) });
const source = original.extend({ identity: hash, rfcId: messageId, correspondent: address, mailboxIds: z.array(id).max(128) });
const candidate = original.extend({ rfcId: messageId, copyKey: hash });
const sourceOutput = exact.extend({ source });
export const inboxZeroReplyContract = {
  inboxZeroReplySource: { input: exact, output: sourceOutput },
  inboxZeroReplyTrace: { input: exact.extend({ identity: hash, since: z.iso.datetime(), sentEmailId: id.optional() }),
    output: z.strictObject({ drafts: z.array(candidate).max(10), sent: z.array(candidate).max(10),
      responses: z.array(candidate).max(10), incomplete: z.boolean() }) },
  inboxZeroReplyDraft: { input: exact.extend({ identity: hash,
    body: z.string().trim().min(1).max(10000).regex(/^[^\x00]+$/) }),
    output: z.strictObject({ confirmedDraftId: id.nullable(), outcome: z.enum(['confirmed', 'not_dispatched', 'uncertain']) }) },
};
type Anchor = z.infer<typeof exact>;
const addresses = z.array(z.object({ email: address })).max(64).nullable();
const headers = z.array(messageId).max(24).nullable();
const message = z.object({
  id, blobId: id, threadId: id, subject: z.string().max(2048).nullable(), receivedAt: z.iso.datetime(),
  mailboxIds: z.record(id, z.literal(true)), keywords: z.record(z.string(), z.literal(true)),
  messageId: headers, inReplyTo: headers, from: addresses, replyTo: addresses, to: addresses, cc: addresses,
  bcc: addresses.optional(),
});
const props = Object.keys(message.shape);
type Message = z.infer<typeof message>;

const invalid = (category: string): never => {
  throw new JmapLabelError('inbox_zero_reply', category, 'Fastmail could not verify the exact reply evidence.', true);
};
const addressOf = (values: z.infer<typeof addresses>) => values?.length === 1 ? values[0].email.toLowerCase() : undefined;
const recipients = (values: z.infer<typeof addresses>) => [...new Set((values ?? []).map(value => value.email.toLowerCase()))].sort();
const addressedTo = (row: Message, address: string) => [...recipients(row.to), ...recipients(row.cc)].includes(address);
const exactAddresses = (actual: z.infer<typeof addresses>, expected: string[]) =>
  isDeepStrictEqual((actual ?? []).map(value => value.email.toLowerCase()).sort(), [...expected].sort());
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function copies(rows: z.infer<typeof candidate>[], preferredId?: string) {
  const chosen = new Map<string, z.infer<typeof candidate>>();
  for (const row of rows) {
    const prior = chosen.get(row.copyKey);
    if (!prior || (prior.id !== preferredId && (row.id === preferredId || row.id < prior.id))) chosen.set(row.copyKey, row);
  }
  return [...chosen.values()];
}
const asOriginal = (row: Message, accountId: string) => ({
  id: row.id, subject: (row.subject ?? '(no subject)').slice(0, 400), receivedAt: row.receivedAt,
  url: messageWebUrl(row.threadId, row.id, accountId),
});

export async function inboxZeroReply(token: string | undefined, fetcher: typeof fetch, signal: AbortSignal, anchor: Anchor) {
  if (!token || token.length > 8192 || /[^\x21-\x7e]/.test(token)) return invalid('token_missing_or_invalid');
  const client = new Jmap(token, fetcher, signal);
  await client.open(true);
  if (client.accountId !== anchor.accountId) return invalid('account_mismatch');
  async function messages(ids: string[], includeBcc = false) {
    if (!ids.length) return [];
    const results = z.object({ list: z.array(message).length(ids.length), notFound: z.array(id).length(0) })
      .parse(await client.call('Email/get', { ids, properties: includeBcc ? props : props.filter(p => p !== 'bcc') }, 'inbox_zero_reply_metadata'));
    if (new Set(results.list.map(row => row.id)).size !== ids.length || !results.list.every(row => ids.includes(row.id)))
      return invalid('message_mismatch');
    return results.list;
  }
  const [incoming] = await messages([anchor.emailId]);
  const correspondent = addressOf(incoming.replyTo?.length ? incoming.replyTo : incoming.from);
  if (!correspondent || incoming.messageId?.length !== 1) return invalid('ambiguous_reply_target');
  const boxes = (await client.mailboxes()).boxes;
  const archiveSafeCandidate = (row: Message) => !row.keywords.$junk && Object.keys(row.mailboxIds).length > 0 &&
    Object.keys(row.mailboxIds).every(mid => boxes.has(mid) && !['trash', 'junk'].includes(boxes.get(mid)!.role ?? ''));
  if (!archiveSafeCandidate(incoming)) return invalid('unavailable_reply_source');
  const source = { ...asOriginal(incoming, anchor.accountId), correspondent, rfcId: incoming.messageId[0],
    mailboxIds: Object.keys(incoming.mailboxIds).sort(),
    identity: digest([incoming.id, incoming.blobId, incoming.threadId]) };
  const role = (name: string) => [...boxes.values()].find(item => item.role === name && item.rights.mayReadItems === true)?.id;
  const draftsBox = role('drafts'), sentBox = role('sent');
  let identities: Promise<Set<string>> | undefined;
  const sendingAddresses = () => identities ??= client.verifiedSendingAddresses();
  const verifiedOutgoing = (row: Message, mailboxId: string, expectedDraft: boolean, identities: Set<string>) => archiveSafeCandidate(row) &&
    Boolean(row.mailboxIds[mailboxId]) && Boolean(row.keywords.$draft) === expectedDraft && row.inReplyTo?.length === 1 &&
    row.inReplyTo[0] === source.rfcId && addressedTo(row, source.correspondent) && row.messageId?.length === 1 &&
    identities.has(addressOf(row.from) ?? '');
  const candidateOf = (row: Message) => ({ ...asOriginal(row, anchor.accountId), rfcId: row.messageId![0],
    copyKey: digest([anchor.accountId, row.messageId, row.inReplyTo, addressOf(row.from), recipients(row.to), recipients(row.cc), row.subject]) });
  async function query(ref: string, since: string, folder?: string, includeBcc = false) {
    const result = await client.call('Email/query', {
      filter: { header: ['In-Reply-To', ref], after: since, ...(folder ? { inMailbox: folder } : {}) }, collapseThreads: false,
      limit: 10, calculateTotal: true, sort: [{ property: 'receivedAt', isAscending: false }],
    }, 'inbox_zero_reply_query');
    const resultPage = z.object({ ids: z.array(id).max(10), total: z.number().int().nonnegative().optional() }).parse(result);
    return { rows: await messages(resultPage.ids, includeBcc), incomplete: resultPage.total !== resultPage.ids.length };
  }
  return {
    source,
    threadId: incoming.threadId,
    originalRecipients: { to: recipients(incoming.to), cc: recipients(incoming.cc) },
    sendingAddresses,
    async explicitReplyHistory(from: string, to: string[], cc: string[]) {
      if (!draftsBox || !sentBox) return invalid('reply_folders_unavailable');
      const [drafts, sent] = await Promise.all([
        query(source.rfcId, source.receivedAt, draftsBox), query(source.rfcId, source.receivedAt, sentBox),
      ]);
      const repliesToAnchor = (row: Message) => row.inReplyTo?.length === 1 && row.inReplyTo[0] === source.rfcId;
      return {
        // A competing draft makes it unsafe to reconcile a lost draft receipt.
        hasDraft: drafts.rows.some(repliesToAnchor),
        sentIds: sent.rows.filter(row => repliesToAnchor(row) && addressOf(row.from) === from &&
          exactAddresses(row.to, to) && exactAddresses(row.cc, cc)).map(row => row.id),
        incomplete: drafts.incomplete || sent.incomplete,
      };
    },
    async matchingDraft(from: string, to: string[], cc: string[], after: number, expectedId?: string) {
      if (!draftsBox || !sentBox) return invalid('reply_folders_unavailable');
      const page = await query(source.rfcId, source.receivedAt, draftsBox, true);
      if (page.incomplete) return { state: 'waiting' as const };
      const replies = page.rows.filter(row => row.threadId === incoming.threadId && row.inReplyTo?.length === 1 && row.inReplyTo[0] === source.rfcId);
      if (!replies.length) return { state: 'waiting' as const };
      if (replies.length !== 1) return { state: 'conflict' as const };
      const [row] = replies;
      if (expectedId && row.id !== expectedId || !archiveSafeCandidate(row) || !row.mailboxIds[draftsBox] ||
          row.mailboxIds[sentBox] || !row.keywords.$draft || row.messageId?.length !== 1 || addressOf(row.from) !== from ||
          row.bcc === undefined || row.bcc?.length || !exactAddresses(row.to, to) || !exactAddresses(row.cc, cc) ||
          !expectedId && Date.parse(row.receivedAt) < Math.floor(after / 1000) * 1000)
        return { state: 'conflict' as const };
      return { state: 'matched' as const, draft: { emailId: row.id, threadId: row.threadId, url: asOriginal(row, anchor.accountId).url } };
    },
    async trace(since: string, sentEmailId?: string) {
      if (!draftsBox || !sentBox) return invalid('reply_folders_unavailable');
      const [maybeDrafts, maybeSent, identities] = await Promise.all([
        query(source.rfcId, since, draftsBox), query(source.rfcId, since, sentBox), sendingAddresses(),
      ]);
      if (!identities.size) return invalid('sending_identity_unavailable');
      const drafts = maybeDrafts.rows.filter(row => verifiedOutgoing(row, draftsBox, true, identities)).map(candidateOf);
      const sent = copies(maybeSent.rows.filter(row => verifiedOutgoing(row, sentBox, false, identities)).map(candidateOf), sentEmailId);
      let incomplete = maybeDrafts.incomplete || maybeSent.incomplete;
      const sentMatch = sentEmailId ? sent.find(item => item.id === sentEmailId) : sent.length === 1 && !incomplete ? sent[0] : undefined;
      let responses: ReturnType<typeof candidateOf>[] = [];
      const conflictingAncestry = sentMatch && sent.some(item => item.rfcId === sentMatch.rfcId && item.copyKey !== sentMatch.copyKey);
      if (conflictingAncestry) incomplete = true;
      if (sentMatch && !conflictingAncestry) {
        const sendingAddress = addressOf(maybeSent.rows.find(row => row.id === sentMatch.id)?.from ?? null);
        const answers = await query(sentMatch.rfcId, sentMatch.receivedAt);
        incomplete ||= answers.incomplete;
        responses = copies(answers.rows.filter(row => archiveSafeCandidate(row) && !row.keywords.$draft && !row.mailboxIds[sentBox] &&
          row.inReplyTo?.length === 1 && row.inReplyTo[0] === sentMatch.rfcId && row.messageId?.length === 1 &&
          addressOf(row.from) === source.correspondent && sendingAddress && addressedTo(row, sendingAddress)).map(candidateOf));
      }
      return { drafts, sent, responses, incomplete };
    },
    async exactDraft(emailId: string) {
      if (!draftsBox) return false;
      const [rows, identities] = await Promise.all([messages([emailId]), sendingAddresses()]);
      return verifiedOutgoing(rows[0], draftsBox, true, identities);
    },
  };
}

export function draftedEmailId(result: unknown) {
  const parsed = z.object({ isError: z.boolean().optional(), content: z.array(z.object({ type: z.string(), text: z.string().optional() })).max(8),
    structuredContent: z.unknown().optional() }).parse(result);
  if (parsed.isError) return undefined;
  const values = [];
  if (parsed.structuredContent !== undefined) values.push(parsed.structuredContent);
  for (const part of parsed.content) {
    if (part.type !== 'text' || !part.text || part.text.length > 16384) continue;
    try { values.push(JSON.parse(part.text)); } catch { /* No receipt. */ }
  }
  const details = values.map(value => z.object({ id }).safeParse(value));
  if (!details.length || details.some(value => !value.success || !isDeepStrictEqual(value.data, details[0]?.data))) return undefined;
  return details[0].data?.id;
}

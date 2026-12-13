import { createHash } from 'node:crypto';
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
  inboxZeroOwnMessages: { input: exact.extend({ emailIds: z.array(id).min(1).max(20) }),
    output: z.strictObject({ own: z.array(id).max(20),
      others: z.array(z.strictObject({ id, incoming: z.literal(true).optional(),
        sender: z.strictObject({ email: address, name: z.string().max(120).optional() }).nullable() })).max(20),
      sentReplies: z.array(z.strictObject({ id, sentAt: z.iso.datetime().optional() })).max(20) }) },
};
type Anchor = z.infer<typeof exact>;
const addresses = z.array(z.object({ email: address })).max(64).nullable();
const headers = z.array(messageId).max(24).nullable();
const message = z.object({
  id, blobId: id, threadId: id, subject: z.string().max(2048).nullable(), receivedAt: z.iso.datetime(),
  mailboxIds: z.record(id, z.literal(true)), keywords: z.record(z.string(), z.literal(true)),
  messageId: headers, inReplyTo: headers, from: addresses, replyTo: addresses, to: addresses, cc: addresses,
});
const props = Object.keys(message.shape);
type Message = z.infer<typeof message>;

const invalid = (category: string): never => {
  throw new JmapLabelError('inbox_zero_reply', category, 'Fastmail could not verify the exact reply evidence.', true);
};
const addressOf = (values: z.infer<typeof addresses>) => values?.length === 1 ? values[0].email.toLowerCase() : undefined;
const recipients = (values: z.infer<typeof addresses>) => [...new Set((values ?? []).map(value => value.email.toLowerCase()))].sort();
const addressedTo = (row: Message, address: string) => [...recipients(row.to), ...recipients(row.cc)].includes(address);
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
  async function messages(ids: string[]) {
    if (!ids.length) return [];
    const results = z.object({ list: z.array(message).length(ids.length), notFound: z.array(id).length(0) })
      .parse(await client.call('Email/get', { ids, properties: props }, 'inbox_zero_reply_metadata'));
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
  async function query(ref: string, since: string, folder?: string) {
    const result = await client.call('Email/query', {
      filter: { header: ['In-Reply-To', ref], after: since, ...(folder ? { inMailbox: folder } : {}) }, collapseThreads: false,
      limit: 10, calculateTotal: true, sort: [{ property: 'receivedAt', isAscending: false }],
    }, 'inbox_zero_reply_query');
    const resultPage = z.object({ ids: z.array(id).max(10), total: z.number().int().nonnegative().optional() }).parse(result);
    return { rows: await messages(resultPage.ids), incomplete: resultPage.total !== resultPage.ids.length };
  }
  return {
    source,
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
  };
}

/**
 * Read-only. Of the given messages, return those the owner wrote in the anchor's conversation:
 * a draft only in the Drafts role mailbox, or a sent copy only in the Sent role mailbox, from one
 * verified sending identity. Received mail, missing messages and anything else are not returned as own.
 * Separately describe updates for display. A Sent copy can carry a custom label
 * without qualifying for the archive exception above.
 */
export async function inboxZeroOwnMessages(token: string | undefined, fetcher: typeof fetch, signal: AbortSignal,
  { emailIds, ...anchor }: z.infer<typeof inboxZeroReplyContract.inboxZeroOwnMessages.input>) {
  if (!token || token.length > 8192 || /[^\x21-\x7e]/.test(token)) return invalid('token_missing_or_invalid');
  const client = new Jmap(token, fetcher, signal);
  await client.open(true);
  if (client.accountId !== anchor.accountId) return invalid('account_mismatch');
  const ids = [...new Set([anchor.emailId, ...emailIds])];
  const named = z.array(z.object({ email: address, name: z.string().nullable().optional() })).max(64).nullable();
  const result = z.object({ list: z.array(message.pick({ id: true, threadId: true, mailboxIds: true, keywords: true })
    .extend({ from: named, sentAt: z.unknown().optional(), inReplyTo: z.unknown().optional() }))
    .max(ids.length), notFound: z.array(id).max(ids.length) })
    .parse(await client.call('Email/get', { ids, properties: ['id', 'threadId', 'mailboxIds', 'keywords', 'from', 'sentAt', 'inReplyTo'] },
      'inbox_zero_own_messages'));
  const rows = new Map(result.list.map(row => [row.id, row]));
  if (rows.size !== result.list.length || result.list.length + result.notFound.length !== ids.length ||
      ![...rows.keys(), ...result.notFound].every(value => ids.includes(value))) return invalid('message_mismatch');
  const source = rows.get(anchor.emailId);
  if (!source) return invalid('unavailable_reply_source');
  const boxes = (await client.mailboxes()).boxes;
  const identities = await client.verifiedSendingAddresses();
  const own = emailIds.filter(emailId => {
    const row = rows.get(emailId);
    const mailboxIds = Object.keys(row?.mailboxIds ?? {});
    if (!row || row.threadId !== source.threadId || row.keywords.$junk || !mailboxIds.length) return false;
    const roles = new Set(mailboxIds.map(mailboxId => boxes.get(mailboxId)?.role ?? null));
    const draft = Boolean(row.keywords.$draft);
    if (roles.size !== 1 || ![...roles][0] || (draft ? !roles.has('drafts') : !roles.has('sent'))) return false;
    return identities.has(addressOf(row.from) ?? '');
  });
  const others: z.infer<typeof inboxZeroReplyContract.inboxZeroOwnMessages.output>['others'] = [];
  const sentReplies: z.infer<typeof inboxZeroReplyContract.inboxZeroOwnMessages.output>['sentReplies'] = [];
  for (const emailId of emailIds) {
    const row = rows.get(emailId);
    if (!row) continue;
    const from = row.from?.length === 1 ? row.from[0] : undefined;
    const email = from?.email.toLowerCase();
    const memberships = Object.keys(row.mailboxIds).map(id => boxes.get(id));
    if (row.threadId === source.threadId && email && identities.size && !row.keywords.$draft && !row.keywords.$junk &&
        memberships.length && memberships.every(box => box !== undefined)) {
      const sent = memberships.some(box => box?.role === 'sent');
      if (identities.has(email)) {
        const replyTo = headers.safeParse(row.inReplyTo).data;
        if (sent && memberships.every(box => box?.role === 'sent' || box?.role === null) && replyTo?.length) {
          const sentAt = z.iso.datetime().safeParse(row.sentAt).data;
          sentReplies.push({ id: emailId, ...(sentAt ? { sentAt } : {}) });
        }
      } else if (!sent && memberships.every(box => box?.role !== 'drafts' && box?.role !== 'junk')) {
        const name = from?.name?.replace(/[\x00-\x1f\x7f\s]+/g, ' ').trim().slice(0, 120);
        others.push({ id: emailId, incoming: true, sender: { email, ...(name ? { name } : {}) } });
        continue;
      }
    }
    if (!own.includes(emailId)) others.push({ id: emailId, sender: null });
  }
  return { own, others, sentReplies };
}

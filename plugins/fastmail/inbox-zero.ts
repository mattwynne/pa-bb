import { createHash } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { Jmap, JmapLabelError } from './jmap-labels.ts';
import { archivePoll, arrivalCounts, inboxZeroFlowContract, readArchiveCycles, type ReadArchiveDates } from './inbox-zero-flow.ts';
import { completionHistory, completionPoll, inboxZeroCompletionContract } from './inbox-zero-completion.ts';
import { inboxZeroTrashContract, trashBalance } from './inbox-zero-trash.ts';
import { messageWebUrl } from './email-url.ts';
import { bodyFetchLimit, bodyParts, bodyText, bodyUnavailable, bodyValues, completeBody, evidenceTextLimit, htmlExcerpt } from './inbox-zero-body.ts';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const account = z.object({ accountId: id });
const exact = account.extend({ emailId: id }).strict();
const count = z.number().int().nonnegative().nullable();
const counts = z.object({ Screener: count, Inbox: count, Feed: count, Paperwork: count, Archive: count, Trash: count }).strict();
const box = z.object({ id, path: z.string().min(1).max(512), inbox: z.boolean() });
const observed = z.object({
  id, blobId: id, threadId: id, receivedAt: z.iso.datetime({ offset: true }),
  mailboxIds: z.record(id, z.literal(true)), keywords: z.record(z.string(), z.literal(true)),
});
const evidence = z.object({
  id, receivedAt: observed.shape.receivedAt, url: z.string().max(2048), subject: z.string().max(400),
  text: z.string().max(evidenceTextLimit), partial: z.literal(true).optional(),
});
const evidenceLimit = 100;
const from = z.array(z.object({ email: z.email().max(320), name: z.string().max(512).nullable().optional() })).max(10).nullable();
const standingMetadata = z.object({
  to: from,
  attachments: z.array(z.object({ name: z.string().max(1024).nullable() })).max(100),
});
const coverage = z.object({ total: z.number().int().positive(), incomplete: z.boolean() });
const messageSource = exact.extend({ mailboxIds: z.array(id).max(128), identity: hash }).strict();
const observedSource = messageSource.extend({ version: hash });
const previewFields = { before: z.array(z.string()).max(128), after: z.array(z.string()).max(128), removed: z.string() };
const archivePreviewInput = exact.extend({ mailboxId: id });
const searchTerm = z.string().trim().min(1).max(256);
const searchFilter = z.strictObject({ text: searchTerm.optional(), subject: searchTerm.optional(),
  from: searchTerm.optional(), to: searchTerm.optional() }).refine(value => Object.values(value).some(Boolean));
const searchCursor = z.object({ state: z.string().min(1).max(4096), offset: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
const searchRole = z.enum(['inbox', 'archive', 'sent', 'drafts', 'trash', 'junk']);
const accountSearch = {
  input: account.extend({ mailboxId: id, filter: searchFilter, cursor: searchCursor.optional() }).strict(),
  output: z.discriminatedUnion('status', [
    z.object({ status: z.literal('changed') }),
    z.object({ status: z.literal('page'), rows: z.array(z.object({
      emailId: id, conversationId: id, subject: evidence.shape.subject, receivedAt: observed.shape.receivedAt,
      inFolder: z.boolean(), sender: z.email().nullable(), roles: z.array(searchRole),
    })).max(25), next: searchCursor.nullable() }),
  ]),
};
const mailEvidence = {
  input: exact.extend({ standing: z.literal(true).optional(), reportEmpty: z.literal(true).optional() }),
  output: observedSource.extend({ messages: z.array(evidence).max(evidenceLimit), coverage, sender: z.email().optional(),
    standingMetadata: standingMetadata.optional(), bodyUnavailable: bodyUnavailable.optional() }),
};
export const mailReadContract = {
  searchReviewMail: accountSearch,
  readEmailPermalink: { input: exact, output: z.discriminatedUnion('status', [
    z.object({ status: z.literal('verified'), accountId: id, emailId: id, conversationId: id, identity: hash,
      subject: evidence.shape.subject, receivedAt: evidence.shape.receivedAt, url: z.url() }),
    z.object({ status: z.literal('unavailable') }),
  ]) },
  readMailEvidence: { input: exact, output: mailEvidence.output.omit({ standingMetadata: true }) },
  previewArchive: { input: archivePreviewInput, output: messageSource.extend({ conversationId: id, ...previewFields }) },
  readMailConversation: { input: exact, output: observedSource.extend({ conversationId: id, memberIds: z.array(id).min(1) }) },
};
const archivePlan = z.strictObject({
  ...exact.shape,
  identity: hash.describe('SHA-256 of the JSON array [email ID, blob ID, thread ID].'),
  mailboxIds: z.array(id).min(1).max(128).describe('Complete mailbox memberships before the change.'),
  removeMailboxIds: z.array(id).min(1).max(25).describe('Exact Inbox or custom mailbox IDs to remove.'),
  threadVersion: hash.optional().describe('Optional Fastmail conversation fingerprint for the pre-write check.'),
  archiveIfEmpty: z.boolean().optional().describe('Add the system Archive if no memberships would remain. Defaults to true.'),
  reconcile: z.boolean().optional().describe('Only check current identity and mailbox memberships. Performs no write.'),
});
const archiveResult = z.enum(['confirmed', 'skipped', 'changed', 'retryable', 'permanent', 'uncertain']);
const standingMove = archivePlan.omit({ archiveIfEmpty: true }).extend({ action: z.enum(['archive', 'trash']), threadVersion: hash });
type StandingAction = z.infer<typeof standingMove>['action'];
export const archiveContract = { archive: { input: archivePlan, output: archiveResult,
  experimental_description: 'Remove exact Fastmail mailbox memberships from one message based on its prior state. After an uncertain result, use reconcile for a read-only check.' } };
const updateResult = z.object({
  updated: z.record(id, z.object({}).nullable()).nullish(),
  notUpdated: z.record(id, z.object({ type: z.string().min(1) })).nullish(),
});
const thread = z.object({ id, emailIds: z.array(id).min(1) });
const reviewPageSize = 25;
const queryState = z.string().min(1).max(4096);
const reviewFolder = account.extend({ mailboxId: id });
const reviewRow = z.object({ emailId: id, conversationId: id, subject: z.string().max(400) });
const reviewCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const rawBody = observed.extend({
  subject: z.string().nullable(),
  textBody: bodyParts.optional().catch(undefined), htmlBody: bodyParts.optional().catch(undefined), bodyValues,
});

export const inboxZeroMailContract = {
  ...inboxZeroFlowContract,
  ...inboxZeroCompletionContract,
  ...inboxZeroTrashContract,
  inboxZeroCounts: { input: z.null(), output: account.extend({ counts }) },
  inboxZeroFolders: { input: z.null(), output: account.extend({ folders: z.array(box).max(2048) }) },
  inboxZeroQueue: { input: account.extend({ mailboxId: id, order: z.enum(['oldest', 'newest']), offset: z.number().int().min(0).max(10000), includeConversations: z.literal(true).optional() }).strict(),
    output: z.object({ ids: z.array(id).max(5), conversations: z.array(z.object({
      emailId: id, conversationId: id, subject: z.string().max(400),
    })).max(5).optional() }) },
  inboxZeroReviewPage: {
    input: reviewFolder.extend({ order: z.enum(['oldest', 'newest']), before: observed.shape.receivedAt,
      cursor: z.object({ state: queryState, offset: reviewCount }).optional() }).strict(),
    output: z.discriminatedUnion('status', [
      z.object({ status: z.literal('changed') }),
      z.object({ status: z.literal('page'), state: queryState, total: reviewCount,
        rows: z.array(reviewRow).max(reviewPageSize) }),
    ]),
  },
  inboxZeroReviewConversation: {
    input: reviewFolder.extend({ conversationId: id, before: observed.shape.receivedAt,
      order: z.enum(['oldest', 'newest']) }).strict(),
    output: z.object({ rows: z.array(reviewRow) }),
  },
  inboxZeroReviewMetadata: {
    input: reviewFolder.extend({ emailIds: z.array(id).min(1).max(reviewPageSize), skim: z.boolean() }).strict(),
    output: z.object({ rows: z.array(z.object({
      emailId: id, conversationId: id, inFolder: z.boolean(),
      skim: z.object({ subject: z.string().max(400), sender: z.email().max(320).nullable(),
        receivedAt: observed.shape.receivedAt, preview: z.string().max(256) }).optional(),
    })).max(reviewPageSize) }),
  },
  inboxZeroOriginal: { input: exact, output: observedSource.extend({ original: evidence.omit({ text: true }), sender: z.email().optional() }) },
  inboxZeroSourceState: { input: exact, output: observedSource },
  inboxZeroArchivePreview: { input: archivePreviewInput, output: observedSource.extend(previewFields) },
  inboxZeroEvidence: mailEvidence,
  inboxZeroStandingMetadata: { input: exact, output: observedSource.extend({
    sender: z.email().optional(), standingMetadata,
  }) },
  inboxZeroStandingSource: { input: z.strictObject({ emailId: id, accountId: id.optional(), paths: z.array(z.string().min(1).max(512)).min(1).max(25) }),
    output: observedSource.extend({ conversationId: id, expectedMailboxIds: z.array(id).min(1).max(25) }) },
  inboxZeroStandingMove: { input: standingMove, output: archiveResult },
};
type Exact = z.infer<typeof exact>;
type ArchivePlan = z.infer<typeof archivePlan>;
type Diagnose = (stage: string, code: string) => void;
function invalid(category = 'invalid_evidence'): never {
  throw new JmapLabelError('inbox_zero_read', category, 'Fastmail evidence could not be verified.', true);
}
const properties = ['id', 'blobId', 'threadId', 'mailboxIds', 'keywords', 'receivedAt'];
const sorted = (values: string[]) => [...values].sort();
const same = (left: string[], right: string[]) => JSON.stringify(sorted(left)) === JSON.stringify(sorted(right));

function getRows<T extends z.ZodType>(result: Record<string, unknown>, schema: T, ids: string[]): z.infer<T>[] {
  const expected = new Set(ids);
  const { list } = z.object({ list: z.array(schema).length(ids.length), notFound: z.array(id).length(0) }).parse(result);
  for (const row of list) {
    if (!expected.delete((row as { id: string }).id)) invalid();
  }
  return list;
}
function identityOf(email: z.infer<typeof observed>) {
  return createHash('sha256').update(JSON.stringify([email.id, email.blobId, email.threadId])).digest('hex');
}
function reviewable(role: string | null) { return role === null || role === 'inbox'; }

export function inboxZeroMail(token: string | undefined, fetcher: typeof fetch, signal: AbortSignal, diagnose: Diagnose) {
  async function connect(expected?: string) {
    if (!token || token.length > 8192 || /[^\x21-\x7e]/.test(token)) invalid('token_missing_or_invalid');
    const client = new Jmap(token, fetcher, signal);
    await client.open(true);
    if (expected !== undefined && client.accountId !== expected) invalid('account_mismatch');
    return client;
  }
  async function reviewFolderAccess(accountId: string, mailboxId: string) {
    const client = await connect(accountId);
    const { boxes } = await client.mailboxes();
    const box = boxes.get(mailboxId);
    if (!box || !reviewable(box.role) || box.rights.mayReadItems !== true) invalid('mailbox_unavailable');
    return { client, boxes };
  }
  const connectReviewFolder = async (accountId: string, mailboxId: string) =>
    (await reviewFolderAccess(accountId, mailboxId)).client;
  const standingFields = ['from', 'to', 'attachments'];
  const metadataObservation = observed.extend({ from: from.optional(), to: standingMetadata.shape.to.optional(),
    attachments: standingMetadata.shape.attachments.optional() });
  async function singleObservation(client: Jmap, input: Exact, standing = false, stage = 'inbox_zero_source') {
    const read = await client.call('Email/get', { ids: [input.emailId],
      properties: standing ? [...properties, ...standingFields] : properties }, stage);
    const [primary] = getRows(read, metadataObservation, [input.emailId]);
    const state = z.string().min(1).parse(read.state);
    const mailboxIds = sorted(Object.keys(primary.mailboxIds));
    if (!mailboxIds.length || mailboxIds.length > 128) invalid();
    const identity = identityOf(primary);
    return { state, primary, mailboxIds, identity, version: identity };
  }
  async function retryChangedRead<T>(read: () => Promise<T>): Promise<T> {
    // Retry only conflicting observations of this read. The RPC signal also bounds transport.
    for (const delay of [0, 50, 150]) {
      signal.throwIfAborted();
      if (delay) await wait(delay, undefined, { signal });
      try { return await read(); }
      catch (error) {
        if (!(error instanceof JmapLabelError) || error.category !== 'state_changed') throw error;
      }
    }
    return invalid('read_unstable');
  }
  async function threadMembers(client: Jmap, conversationId: string) {
    const result = await client.call('Thread/get', { ids: [conversationId], properties: ['id', 'emailIds'] }, 'inbox_zero_thread');
    const [{ emailIds }] = getRows(result, thread, [conversationId]);
    if (new Set(emailIds).size !== emailIds.length) invalid();
    return emailIds;
  }
  async function verifyThread(client: Jmap, conversationId: string, members: string[]) {
    if (!same(members, await threadMembers(client, conversationId))) invalid('state_changed');
  }
  async function observation(client: Jmap, input: Exact, standing = false, conditionalWrite = false) {
    const initial = await client.call('Email/get', { ids: [input.emailId], properties: [...properties, ...(standing ? standingFields : ['from'])] }, 'inbox_zero_source');
    const [primary] = getRows(initial, metadataObservation, [input.emailId]);
    const emailIds = await threadMembers(client, primary.threadId);
    if (!emailIds.includes(primary.id)) invalid();
    const state = z.string().min(1).parse(initial.state);
    const selected = [primary.id, ...emailIds.filter(id => id !== primary.id).slice(-(evidenceLimit - 1))];
    const rows: z.infer<typeof observed>[] = [];
    for (let offset = 0; offset < selected.length; offset += 5) {
      const ids = selected.slice(offset, offset + 5);
      const read = await client.call('Email/get', { ids, properties }, 'inbox_zero_evidence_metadata');
      const batchState = queryState.parse(read.state);
      if (conditionalWrite && batchState !== state) invalid('state_changed');
      rows.push(...getRows(read, observed, ids));
    }
    rows.sort((a, b) => a.id.localeCompare(b.id));
    const anchor = rows.find(row => row.id === primary.id)!;
    if (rows.some(row => row.threadId !== primary.threadId) || anchor.blobId !== primary.blobId) invalid();
    if (!same(Object.keys(primary.mailboxIds), Object.keys(anchor.mailboxIds))) invalid('state_changed');
    const members = rows.map(row => [row.id, row.blobId, row.threadId]);
    // For a capped read, the full member list identifies the conversation
    // independently of which anchor determined the metadata/body sample.
    const version = createHash('sha256').update(JSON.stringify(rows.length === emailIds.length ? members : sorted(emailIds))).digest('hex');
    const mailboxIds = sorted(Object.keys(primary.mailboxIds));
    if (!mailboxIds.length || mailboxIds.length > 128) invalid();
    return { state, primary, mailboxIds, identity: identityOf(primary), version, rows, memberIds: emailIds, total: emailIds.length };
  }
  async function readConversation(client: Jmap, input: Exact, conditionalWrite = false) {
    return retryChangedRead(async () => {
      const detail = await observation(client, input, false, conditionalWrite);
      // JMAP message IDs, blob IDs and thread IDs are immutable. The member list
      // brackets their reads. Mutable archive memberships are checked separately.
      await verifyThread(client, detail.primary.threadId, detail.memberIds);
      return detail;
    });
  }
  async function preview(client: Jmap, mailboxId: string, mailboxIds: string[]) {
    const { boxes } = await client.mailboxes();
    const removed = boxes.get(mailboxId);
    if (!mailboxIds.includes(mailboxId) || !removed || !reviewable(removed.role) || !removed.rights.mayRemoveItems)
      invalid('mailbox_unavailable');
    const remaining = mailboxIds.filter(id => id !== mailboxId);
    if (!remaining.length) {
      const archive = [...boxes.values()].find(box => box.role === 'archive');
      if (!archive?.rights.mayAddItems) invalid('mailbox_unavailable');
      remaining.push(archive.id);
    }
    const paths = (ids: string[]) => ids.map(id => boxes.get(id)?.path ?? invalid('mailbox_unavailable'));
    return { before: paths(mailboxIds), after: paths(remaining), removed: removed.path };
  }
  async function readEvidence(client: Jmap, { standing, reportEmpty, ...input }: z.infer<typeof mailEvidence.input>) {
    const { primary, rows, total, version, mailboxIds, identity, memberIds } = await observation(client, input, standing);
    const preferred = [...rows].sort((a, b) => Number(b.id === input.emailId) - Number(a.id === input.emailId) ||
      Date.parse(b.receivedAt) - Date.parse(a.receivedAt) || a.id.localeCompare(b.id));
    const messages: z.infer<typeof evidence>[] = [];
    let unavailable: z.infer<typeof bodyUnavailable> | undefined;
    let remaining = 240_000;
    async function readBodies(ids: string[], html: boolean) {
      const stage = html ? 'inbox_zero_html_evidence' : 'inbox_zero_evidence';
      try {
        const read = await client.call('Email/get', { ids, properties: [...properties, 'subject', 'textBody', 'bodyValues',
          ...(html ? ['htmlBody'] : [])], bodyProperties: ['partId', 'type'],
          fetchTextBodyValues: true, ...(html ? { fetchHTMLBodyValues: true } : {}), maxBodyValueBytes: bodyFetchLimit }, stage);
        queryState.parse(read.state);
        return getRows(read, observed.passthrough(), ids).map(row => {
          if (row.threadId !== primary.threadId || row.blobId !== rows.find(mail => mail.id === row.id)?.blobId) invalid();
          return [row.id, rawBody.safeParse(row).data] as const;
        });
      } catch (error) {
        if (!(error instanceof JmapLabelError) || error.category !== 'response_limit') throw error;
        diagnose(stage, 'response_limit');
      }
    }
    for (let offset = 0; offset < preferred.length && remaining > 0; offset += 5) {
      const ids = preferred.slice(offset, offset + 5).map(row => row.id);
      const batch = await readBodies(ids, false);
      const bodies = new Map(batch);
      for (const id of ids) {
        if (!remaining) break;
        let row = batch ? bodies.get(id) : (await readBodies([id], false))?.[0][1];
        const plain = bodyText(row?.textBody, row?.bodyValues ?? {}, false);
        let content: { text: string; partial?: true } | undefined = completeBody(plain) ? { text: plain.text } : undefined;
        let reason: typeof unavailable;
        if (!content) {
          // JMAP's preferred text rendition can itself contain HTML-only sections.
          // Read both representations for just this message, in their original part order.
          const fallback = await readBodies([id], true);
          row = fallback?.[0][1];
          const preferred = bodyText(row?.textBody, row?.bodyValues ?? {}, true);
          const alternative = bodyText(row?.htmlBody, row?.bodyValues ?? {}, true);
          const complete = [preferred, alternative].find(completeBody);
          content = complete ? { text: complete.text } : htmlExcerpt(preferred) ?? htmlExcerpt(alternative);
          if (!fallback) reason = 'body_fetch_limit';
          else if ([plain, preferred, alternative].some(body => body.tooManyParts)) reason = 'body_parts_limit';
          else if ([plain, preferred, alternative].some(body => body.text.length > evidenceTextLimit)) reason = 'text_limit';
          else if (preferred.incomplete && preferred.html || alternative.incomplete && alternative.html) reason = 'incomplete_html';
          else if (preferred.html || alternative.html) reason = 'no_visible_html';
          else reason = 'no_readable_body';
        }
        const size = content ? Buffer.byteLength(content.text) : 0;
        if (!row || !content || size > remaining) {
          if (id === input.emailId) unavailable = size > remaining ? 'text_limit' : reason;
          continue;
        }
        remaining -= size;
        messages.push({ id, receivedAt: row.receivedAt, url: messageWebUrl(row.threadId, row.id, client.accountId),
          subject: (row.subject ?? '(no subject)').slice(0, 400), ...content });
      }
    }
    // Bodies are bound to immutable blobs. Recheck the mutable source membership
    // and the complete thread member list after the last body or HTML read.
    const current = await singleObservation(client, input);
    if (current.identity !== identity) invalid();
    if (!same(current.mailboxIds, mailboxIds)) invalid('state_changed');
    await verifyThread(client, primary.threadId, memberIds);
    messages.sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt) || a.id.localeCompare(b.id));
    const incomplete = messages.length !== total || messages.some(message => message.partial);
    // Only Review callers that classify empty evidence themselves can receive it.
    if (!messages.length && !reportEmpty) invalid(unavailable ?? 'incomplete_body');
    if (incomplete && messages.length && !(standing && reportEmpty)) diagnose('inbox_zero_evidence', 'incomplete_body');
    return { ...input, mailboxIds, version, identity, messages, coverage: { total, incomplete },
      ...(unavailable ? { bodyUnavailable: unavailable } : {}),
      ...(standing ? { standingMetadata: standingMetadata.parse(primary) } : {}),
      ...(primary.from?.length === 1 ? { sender: primary.from[0].email } : {}) };
  }
  return {
    async searchReviewMail({ accountId, mailboxId, filter, cursor }: z.infer<typeof accountSearch.input>) {
      const { client, boxes } = await reviewFolderAccess(accountId, mailboxId);
      const query = { filter, sort: [{ property: 'receivedAt', isAscending: false }] };
      const offset = cursor?.offset ?? 0;
      const response = await client.call('Email/query', { ...query, position: offset, limit: reviewPageSize, calculateTotal: true }, 'review_search_query');
      const state = queryState.parse(response.queryState);
      if (cursor && cursor.state !== state) return { status: 'changed' as const };
      const { ids, total } = z.object({ ids: z.array(id).max(reviewPageSize), position: z.literal(offset), total: reviewCount }).parse(response);
      if (new Set(ids).size !== ids.length || offset + ids.length > total || (!ids.length && offset !== total)) invalid();
      const metadata = observed.pick({ id: true, threadId: true, mailboxIds: true, receivedAt: true })
        .extend({ subject: z.string().nullable(), from });
      const rows = ids.length ? getRows(await client.call('Email/get', {
        ids, properties: ['id', 'threadId', 'mailboxIds', 'receivedAt', 'subject', 'from'],
      }, 'review_search_metadata'), metadata, ids) : [];
      const verified = await client.call('Email/query', { ...query, limit: 1 }, 'review_search_verify');
      if (queryState.parse(verified.queryState) !== state) return { status: 'changed' as const };
      const byId = new Map(rows.map(row => [row.id, row]));
      return { status: 'page' as const, next: offset + ids.length < total ? { state, offset: offset + ids.length } : null,
        rows: ids.map(emailId => {
          const row = byId.get(emailId)!;
          const roles = searchRole.options.filter(role => Object.keys(row.mailboxIds).some(id => boxes.get(id)?.role === role));
          return { emailId, conversationId: row.threadId, subject: (row.subject ?? '').slice(0, 400),
            receivedAt: row.receivedAt, sender: row.from?.[0]?.email ?? null, roles,
            inFolder: Object.hasOwn(row.mailboxIds, mailboxId) };
        }) };
    },
    async completionPoll(input: Parameters<typeof completionPoll>[1], imap: Parameters<typeof completionPoll>[2]) {
      return completionPoll(await connect(input.accountId), input, imap, diagnose);
    },
    async completionHistory(accountId: string, range: Parameters<typeof completionHistory>[1], imap: Parameters<typeof completionHistory>[2]) {
      return completionHistory(await connect(accountId), range, imap, diagnose);
    },
    async trashBalance(accountId: string, cutoffs: number[], imap: Parameters<typeof trashBalance>[2]) {
      return trashBalance(await connect(accountId), cutoffs, imap, diagnose);
    },
    async arrivalCounts({ accountId, ranges }: z.infer<typeof inboxZeroFlowContract.inboxZeroArrivalCounts.input>) {
      return arrivalCounts(await connect(accountId), ranges, diagnose);
    },
    async archivePoll({ accountId, cursor, previousStartedAt }: z.infer<typeof inboxZeroFlowContract.inboxZeroArchivePoll.input>,
      readDates?: ReadArchiveDates) {
      return archivePoll(await connect(accountId), cursor, diagnose, previousStartedAt, readDates);
    },
    async archiveCycleRead(accountId: string, username: string, scan: Parameters<typeof readArchiveCycles>[2]) {
      return readArchiveCycles(await connect(accountId), username, scan, diagnose);
    },
    async counts() {
      const client = await connect();
      const { boxes, inbox } = await client.mailboxes(true);
      const count = (name: string, role?: string) => {
        const matches = [...boxes.values()].filter(box => role ? box.role === role :
          box.role === null && box.name === name && (box.parentId === null || box.parentId === inbox));
        return matches.length === 1 && matches[0].rights.mayReadItems === true ? matches[0].totalEmails ?? null : null;
      };
      return { accountId: client.accountId, counts: {
        Screener: count('Screener'), Inbox: count('Inbox', 'inbox'), Feed: count('Feed'),
        Paperwork: count('Paperwork'), Archive: count('Archive', 'archive'), Trash: count('Trash', 'trash'),
      } };
    },
    async folders() {
      const client = await connect();
      const { boxes, inbox } = await client.mailboxes();
      return { accountId: client.accountId, folders: [...boxes.values()].filter(box => reviewable(box.role) && box.rights.mayReadItems === true)
        .map(box => ({ id: box.id, path: box.path, inbox: box.id === inbox })).sort((a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id)) };
    },
    async queue({ accountId, mailboxId, order, offset, includeConversations }: z.infer<typeof inboxZeroMailContract.inboxZeroQueue.input>) {
      const client = await connectReviewFolder(accountId, mailboxId);
      const result = await client.call('Email/query', {
        filter: { inMailbox: mailboxId }, sort: [{ property: 'receivedAt', isAscending: order === 'oldest' }],
        position: offset, limit: 5,
      }, 'inbox_zero_queue');
      const page = z.object({ ids: z.array(id).max(5), position: z.literal(offset) }).parse(result);
      if (new Set(page.ids).size !== page.ids.length) invalid();
      if (!includeConversations) return { ids: page.ids };
      if (!page.ids.length) return { ids: [], conversations: [] };
      const metadata = await client.call('Email/get', {
        ids: page.ids, properties: ['id', 'threadId', 'subject', 'mailboxIds'],
      }, 'inbox_zero_queue_metadata');
      const rows = getRows(metadata, observed.pick({ id: true, threadId: true, mailboxIds: true })
        .extend({ subject: z.string().nullable() }), page.ids);
      return { ids: page.ids, conversations: page.ids.flatMap(emailId => {
        const row = rows.find(item => item.id === emailId)!;
        return Object.hasOwn(row.mailboxIds, mailboxId) ? [{ emailId, conversationId: row.threadId, subject: (row.subject ?? '').slice(0, 400) }] : [];
      }) };
    },
    async reviewPage({ accountId, mailboxId, order, before, cursor }: z.infer<typeof inboxZeroMailContract.inboxZeroReviewPage.input>) {
      const client = await connectReviewFolder(accountId, mailboxId);
      const query = { filter: { inMailbox: mailboxId, before }, sort: [{ property: 'receivedAt', isAscending: order === 'oldest' }] };
      const offset = cursor?.offset ?? 0;
      const response = await client.call('Email/query', {
        ...query, position: offset, limit: reviewPageSize, calculateTotal: true,
      }, 'inbox_zero_review_query');
      const state = queryState.parse(response.queryState);
      if (cursor && cursor.state !== state) return { status: 'changed' as const };
      const { ids, total } = z.object({
        ids: z.array(id).max(reviewPageSize), position: z.literal(offset), total: reviewCount,
      }).parse(response);
      if (new Set(ids).size !== ids.length || offset + ids.length > total || (!ids.length && offset !== total)) invalid();
      const metadata = ids.length ? await client.call('Email/get', {
        ids, properties: ['id', 'threadId', 'subject', 'mailboxIds'],
      }, 'inbox_zero_review_membership') : undefined;
      const verified = await client.call('Email/query', { ...query, limit: 1 }, 'inbox_zero_review_verify');
      if (queryState.parse(verified.queryState) !== state) return { status: 'changed' as const };
      const rows = metadata ? getRows(metadata, observed.pick({ id: true, threadId: true, mailboxIds: true })
        .extend({ subject: z.string().nullable() }), ids) : [];
      const byId = new Map(rows.map(row => [row.id, row]));
      return { status: 'page' as const, state, total, rows: ids.map(emailId => {
        const row = byId.get(emailId)!;
        if (!Object.hasOwn(row.mailboxIds, mailboxId)) invalid('state_changed');
        return { emailId, conversationId: row.threadId, subject: (row.subject ?? '').slice(0, 400) };
      }) };
    },
    async reviewMetadata({ accountId, mailboxId, emailIds, skim }: z.infer<typeof inboxZeroMailContract.inboxZeroReviewMetadata.input>) {
      const client = await connectReviewFolder(accountId, mailboxId);
      const expected = new Set(emailIds);
      if (expected.size !== emailIds.length) invalid();
      const response = await client.call('Email/get', {
        ids: emailIds, properties: ['id', 'threadId', 'mailboxIds', ...(skim ? ['subject', 'from', 'receivedAt', 'preview'] : [])],
      }, skim ? 'inbox_zero_review_skim' : 'inbox_zero_review_membership');
      const shape = observed.pick({ id: true, threadId: true, mailboxIds: true });
      const parsed = z.object({ list: z.array(shape.passthrough()).max(reviewPageSize), notFound: z.array(id).max(reviewPageSize) }).parse(response);
      for (const emailId of [...parsed.notFound, ...parsed.list.map(row => row.id)]) {
        if (!expected.delete(emailId)) invalid();
      }
      if (expected.size) invalid();
      return { rows: parsed.list.map(row => {
        const fields = skim ? z.object({ subject: z.string().nullable(), from, receivedAt: observed.shape.receivedAt,
          preview: z.string() }).safeParse(row) : undefined;
        return { emailId: row.id, conversationId: row.threadId, inFolder: Object.hasOwn(row.mailboxIds, mailboxId),
          ...(fields?.success ? { skim: { subject: (fields.data.subject ?? '').slice(0, 400),
            sender: fields.data.from?.[0]?.email ?? null, receivedAt: fields.data.receivedAt,
            preview: fields.data.preview.slice(0, 256) } } : {}) };
      }) };
    },
    async reviewConversation({ accountId, mailboxId, conversationId, before, order }:
      z.infer<typeof inboxZeroMailContract.inboxZeroReviewConversation.input>) {
      const client = await connectReviewFolder(accountId, mailboxId);
      const readThread = async () => {
        const result = await client.call('Thread/get', { ids: [conversationId], properties: ['id', 'emailIds'] }, 'inbox_zero_review_thread');
        const { list, notFound } = z.object({ list: z.array(thread).max(1), notFound: z.array(id).max(1) }).parse(result);
        if (!list.length && notFound[0] === conversationId) return [];
        const [row] = getRows(result, thread, [conversationId]);
        if (new Set(row.emailIds).size !== row.emailIds.length) invalid();
        return row.emailIds;
      };
      const ids = await readThread();
      if (!ids.length) return { rows: [] };
      const shape = observed.pick({ id: true, threadId: true, mailboxIds: true, receivedAt: true })
        .extend({ subject: z.string().nullable() });
      const rows: z.output<typeof shape>[] = [];
      let state: string | undefined;
      for (let offset = 0; offset < ids.length; offset += reviewPageSize) {
        const batch = ids.slice(offset, offset + reviewPageSize);
        const result = await client.call('Email/get', {
          ids: batch, properties: ['id', 'threadId', 'mailboxIds', 'receivedAt', 'subject'],
        }, 'inbox_zero_review_thread_membership');
        const observedState = queryState.parse(result.state);
        if (state !== undefined && state !== observedState) invalid('state_changed');
        state = observedState;
        rows.push(...getRows(result, shape, batch));
      }
      if (rows.some(row => row.threadId !== conversationId) || !same(ids, await readThread())) invalid('state_changed');
      const direction = order === 'oldest' ? 1 : -1;
      const position = new Map(ids.map((id, index) => [id, index]));
      return { rows: rows.filter(row => Object.hasOwn(row.mailboxIds, mailboxId) && Date.parse(row.receivedAt) < Date.parse(before))
        .sort((a, b) => direction * (Date.parse(a.receivedAt) - Date.parse(b.receivedAt) || position.get(a.id)! - position.get(b.id)!))
        .map(row => ({ emailId: row.id, conversationId, subject: (row.subject ?? '').slice(0, 400) })) };
    },
    async original(input: Exact) {
      const client = await connect(input.accountId);
      const raw = await client.call('Email/get', { ids: [input.emailId], properties: [...properties, 'subject', 'from'] }, 'inbox_zero_original');
      const [mail] = getRows(raw, observed.extend({ subject: z.string().nullable(), from: from.optional() }), [input.emailId]);
      const mailboxIds = sorted(Object.keys(mail.mailboxIds));
      if (!mailboxIds.length || mailboxIds.length > 128) invalid();
      const identity = identityOf(mail);
      return { ...input, conversationId: mail.threadId, mailboxIds, identity, version: identity, ...(mail.from?.length === 1 ? { sender: mail.from[0].email } : {}), original: {
        id: mail.id, receivedAt: mail.receivedAt, subject: (mail.subject ?? '(no subject)').slice(0, 400),
        url: messageWebUrl(mail.threadId, mail.id, client.accountId),
      } };
    },
    async sourceState(input: Exact) {
      const { mailboxIds, identity, version } = await readConversation(await connect(input.accountId), input);
      return { ...input, mailboxIds, identity, version };
    },
    async readMailConversation(input: Exact) {
      const { mailboxIds, identity, version, primary, memberIds } = await readConversation(await connect(input.accountId), input);
      return { ...input, mailboxIds, identity, version, conversationId: primary.threadId, memberIds };
    },
    async previewArchive({ mailboxId, ...input }: z.infer<typeof archivePreviewInput>) {
      const client = await connect(input.accountId);
      const { mailboxIds, identity, primary } = await singleObservation(client, input);
      return { ...input, mailboxIds, identity, conversationId: primary.threadId, ...await preview(client, mailboxId, mailboxIds) };
    },
    async archivePreview({ mailboxId, ...input }: z.infer<typeof archivePreviewInput>) {
      const client = await connect(input.accountId);
      const { mailboxIds, identity, version } = await readConversation(client, input);
      return { ...input, mailboxIds, identity, version, ...await preview(client, mailboxId, mailboxIds) };
    },
    async evidence(input: z.infer<typeof mailEvidence.input>) {
      const client = await connect(input.accountId);
      return retryChangedRead(() => readEvidence(client, input));
    },

    async standingMetadata(input: Exact) {
      const { primary, identity, version, mailboxIds } = await singleObservation(await connect(input.accountId), input, true);
      return { ...input, identity, version, mailboxIds, standingMetadata: standingMetadata.parse(primary),
        ...(primary.from?.length === 1 ? { sender: primary.from[0].email } : {}) };
    },
    async standing(input: z.infer<typeof inboxZeroMailContract.inboxZeroStandingSource.input>, verifiedAccountId: string) {
      const client = await connect(verifiedAccountId);
      const exactInput = { accountId: client.accountId, emailId: input.emailId };
      const { mailboxIds, version, identity, primary } = await singleObservation(client, exactInput);
      const { boxes, inbox } = await client.mailboxes();
      const expectedMailboxIds = input.paths.map(path => {
        const matches = [...boxes.values()].filter(box => reviewable(box.role) && (path === 'Inbox' ? box.id === inbox : box.path === path));
        if (matches.length !== 1 || !mailboxIds.includes(matches[0].id)) invalid('mailbox_unavailable');
        return matches[0].id;
      });
      if (new Set(expectedMailboxIds).size !== expectedMailboxIds.length) invalid('ambiguous_mailbox');
      return { ...exactInput, mailboxIds, version, identity, conversationId: primary.threadId, expectedMailboxIds };
    },
    async archive(input: ArchivePlan, standingAction?: StandingAction): Promise<z.infer<typeof archiveResult>> {
      const action = standingAction ?? 'archive';
      let dispatched = input.reconcile === true;
      try {
        const client = await connect(input.accountId);
        const { boxes } = await client.mailboxes();
        const { removeMailboxIds: sources, mailboxIds: before } = input;
        if (new Set(before).size !== before.length || new Set(sources).size !== sources.length ||
            !sources.every(id => before.includes(id))) return 'permanent';
        const isTrash = action === 'trash';
        const expected = isTrash ? [] : before.filter(box => !sources.includes(box));
        if (!expected.length) {
          const destination = [...boxes.values()].find(box => box.role === action);
          if (!destination || input.archiveIfEmpty === false) return input.reconcile && standingAction ? 'uncertain' : 'permanent';
          expected.push(destination.id);
        }
        const remove = before.filter(box => !expected.includes(box));
        const readMembership = (stage: string) => singleObservation(client, input, false, stage);
        const actual = input.threadVersion && !input.reconcile ? await readConversation(client, input, true) : await readMembership(action + '_preflight');
        if (input.reconcile) return input.identity === actual.identity && same(expected, actual.mailboxIds) ? 'confirmed' : 'uncertain';
        if (input.threadVersion && input.threadVersion !== actual.version) return 'changed';
        if (!sources.every(box => actual.mailboxIds.includes(box))) return 'skipped';
        if (input.identity !== actual.identity || !same(before, actual.mailboxIds)) return 'changed';
        if (!sources.every(box => {
          const entry = boxes.get(box);
          return entry && reviewable(entry.role) && entry.rights.mayRemoveItems === true;
        }) || remove.some(box => boxes.get(box)?.rights.mayRemoveItems !== true) ||
          expected.some(box => !before.includes(box) && boxes.get(box)?.rights.mayAddItems !== true)) return 'permanent';
        const patch = Object.fromEntries([
          ...remove.map(box => ['mailboxIds/' + box, null]),
          ...expected.filter(box => !before.includes(box)).map(box => ['mailboxIds/' + box, true]),
        ]);
        signal.throwIfAborted();
        const writeDeadline = AbortSignal.timeout(15_000);
        client.signal = AbortSignal.any([signal, writeDeadline]);
        dispatched = true;
        try {
          const result = await client.call('Email/set', {
            ifInState: actual.state, update: { [input.emailId]: patch },
          }, action + '_write');
          const response = updateResult.safeParse(result);
          if (response.success) {
            const updated = Object.keys(response.data.updated ?? {});
            const rejected = Object.keys(response.data.notUpdated ?? {});
            if (updated.length === 1 && updated[0] === input.emailId && !rejected.length) {
              if (!standingAction) return 'confirmed';
            } else if (rejected.length === 1 && rejected[0] === input.emailId && !updated.length) {
              diagnose(action + '_write', 'provider_refusal');
              return 'permanent';
            } else diagnose(action + '_write', 'invalid_response');
          } else diagnose(action + '_write', 'invalid_response');
        } catch (error) {
          if (error instanceof JmapLabelError && error.definitive) {
            diagnose(action + '_write', error.category);
            return error.category === 'stateMismatch' ? 'retryable' : 'permanent';
          }
          diagnose(action + '_write', writeDeadline.aborted ? 'timeout' : error instanceof JmapLabelError ? error.category : 'unknown');
        }
        const deadline = AbortSignal.timeout(3_000);
        const verification = AbortSignal.any([signal, deadline]);
        client.signal = verification;
        let reason = 'unavailable';
        for (const delay of [0, 150, 500]) {
          try {
            if (delay) await wait(delay, undefined, { signal: verification });
            verification.throwIfAborted();
            const after = await readMembership(action + '_readback');
            if (after.identity !== actual.identity) { reason = 'identity_mismatch'; break; }
            if (!same(expected, after.mailboxIds)) {
              reason = remove.some(box => after.mailboxIds.includes(box)) ? 'source_membership_remains' : 'mailbox_membership_changed';
            } else if (!same(Object.keys(after.primary.keywords), Object.keys(actual.primary.keywords))) {
              reason = 'keywords_changed';
            } else return 'confirmed';
          } catch (error) {
            reason = signal.aborted ? 'cancelled' : deadline.aborted ? 'timeout' :
              error instanceof JmapLabelError ? error.category : 'invalid_response';
            if (verification.aborted) break;
          }
        }
        diagnose(action + '_readback', reason);
        return 'uncertain';
      } catch (error) {
        diagnose(action + (input.reconcile ? '_reconcile' : '_preflight'), error instanceof JmapLabelError ? error.category : 'unavailable');
        return dispatched ? 'uncertain' : error instanceof JmapLabelError && error.definitive && error.category !== 'read_unstable' ? 'permanent' : 'retryable';
      }
    },
  };
}

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Jmap, JmapLabelError } from './jmap-labels.ts';
import { messageWebUrl } from './email-url.ts';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const account = z.object({ accountId: id });
const exact = account.extend({ emailId: id }).strict();
const count = z.number().int().nonnegative().nullable();
const counts = z.object({ Screener: count, Inbox: count, Feed: count, Paperwork: count, Archive: count }).strict();
const box = z.object({ id, path: z.string().min(1).max(512), inbox: z.boolean() });
const observed = z.object({
  id, blobId: id, threadId: id, receivedAt: z.iso.datetime({ offset: true }),
  mailboxIds: z.record(id, z.literal(true)), keywords: z.record(z.string(), z.literal(true)),
});
const evidence = z.object({
  id, receivedAt: observed.shape.receivedAt, url: z.string().max(2048), subject: z.string().max(400),
  text: z.string().max(12000),
});
const observedSource = exact.extend({ mailboxIds: z.array(id).max(128), identity: hash, version: hash }).strict();
const archivePlan = observedSource.extend({
  expectedMailboxIds: z.array(id).min(1).max(25), filing: z.enum(['review', 'standing', 'paperwork']), destMailboxId: id.optional(),
}).strict();
const archiveResult = z.enum(['confirmed', 'skipped', 'changed', 'retryable', 'permanent', 'uncertain']);
const thread = z.object({ id, emailIds: z.array(id).min(1).max(5) });
const rawBody = observed.extend({
  subject: z.string().nullable(),
  textBody: z.array(z.object({ partId: z.string().min(1).max(128), type: z.string() })).max(8),
  bodyValues: z.record(z.string().min(1).max(128), z.object({ value: z.string().max(12000), isTruncated: z.boolean(), isEncodingProblem: z.boolean() })),
});

export const inboxZeroMailContract = {
  inboxZeroCounts: { input: z.null(), output: account.extend({ counts }) },
  inboxZeroFolders: { input: z.null(), output: account.extend({ folders: z.array(box).max(2048) }) },
  inboxZeroRelated: { input: exact.extend({ query: z.string().trim().min(1).max(160).regex(/^[^\x00-\x1f\x7f]+$/) }),
    output: z.object({ matches: z.array(z.object({ original: evidence.omit({ text: true }), mailboxIds: z.array(id).max(128) })).max(10),
      incomplete: z.boolean() }) },
  inboxZeroQueue: { input: account.extend({ mailboxId: id, order: z.enum(['oldest', 'newest']), offset: z.number().int().min(0).max(10000) }).strict(),
    output: z.object({ ids: z.array(id).max(5) }) },
  inboxZeroOriginal: { input: exact, output: observedSource.extend({ original: evidence.omit({ text: true }) }) },
  inboxZeroSourceState: { input: exact, output: observedSource },
  inboxZeroEvidence: { input: exact, output: observedSource.extend({ messages: z.array(evidence).min(1).max(5) }) },
  inboxZeroStandingSource: { input: z.strictObject({ emailId: id, paths: z.array(z.string().min(1).max(512)).min(1).max(25) }),
    output: observedSource.extend({ expectedMailboxIds: z.array(id).min(1).max(25) }) },
  inboxZeroArchive: { input: archivePlan.extend({ operationId: z.uuid(), reconcile: z.boolean() }), output: archiveResult },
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
  async function singleObservation(client: Jmap, input: Exact) {
    const read = await client.call('Email/get', { ids: [input.emailId], properties }, 'inbox_zero_source');
    const [primary] = getRows(read, observed, [input.emailId]);
    const state = z.string().min(1).parse(read.state);
    const mailboxIds = sorted(Object.keys(primary.mailboxIds));
    if (!mailboxIds.length || mailboxIds.length > 128) invalid();
    const identity = identityOf(primary);
    return { state, primary, mailboxIds, identity, version: identity };
  }
  async function observation(client: Jmap, input: Exact, body: boolean) {
    const initial = await client.call('Email/get', { ids: [input.emailId], properties }, 'inbox_zero_source');
    const [primary] = getRows(initial, observed, [input.emailId]);
    const threadRead = await client.call('Thread/get', { ids: [primary.threadId], properties: ['id', 'emailIds'] }, 'inbox_zero_thread');
    const [{ emailIds }] = getRows(threadRead, thread, [primary.threadId]);
    if (!emailIds.includes(primary.id) || new Set(emailIds).size !== emailIds.length) invalid();
    const read = await client.call('Email/get', {
      ids: emailIds,
      properties: body ? [...properties, 'subject', 'textBody', 'bodyValues'] : properties,
      ...(body ? { fetchTextBodyValues: true, maxBodyValueBytes: 12000 } : {}),
    }, 'inbox_zero_evidence');
    const state = z.string().min(1).parse(read.state);
    if (initial.state !== state) invalid('state_changed');
    const rows = getRows(read, observed, emailIds).sort((a, b) => a.id.localeCompare(b.id));
    if (rows.some(row => row.threadId !== primary.threadId) || rows.find(row => row.id === primary.id)?.blobId !== primary.blobId) invalid();
    const version = createHash('sha256').update(JSON.stringify(rows.map(row => [row.id, row.blobId, row.threadId]))).digest('hex');
    const mailboxIds = sorted(Object.keys(primary.mailboxIds));
    if (!mailboxIds.length || mailboxIds.length > 128) invalid();
    return { state, primary, mailboxIds, identity: identityOf(primary), version, read, emailIds };
  }
  return {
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
        Paperwork: count('Paperwork'), Archive: count('Archive', 'archive'),
      } };
    },
    async folders() {
      const client = await connect();
      const { boxes, inbox } = await client.mailboxes();
      return { accountId: client.accountId, folders: [...boxes.values()].filter(box => reviewable(box.role) && box.rights.mayReadItems === true)
        .map(box => ({ id: box.id, path: box.path, inbox: box.id === inbox })).sort((a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id)) };
    },
    async queue({ accountId, mailboxId, order, offset }: z.infer<typeof inboxZeroMailContract.inboxZeroQueue.input>) {
      const client = await connect(accountId);
      const { boxes } = await client.mailboxes();
      const box = boxes.get(mailboxId);
      if (!box || !reviewable(box.role) || box.rights.mayReadItems !== true) invalid('mailbox_unavailable');
      const result = await client.call('Email/query', {
        filter: { inMailbox: mailboxId }, sort: [{ property: 'receivedAt', isAscending: order === 'oldest' }],
        position: offset, limit: 5,
      }, 'inbox_zero_queue');
      const page = z.object({ ids: z.array(id).max(5), position: z.literal(offset) }).parse(result);
      if (new Set(page.ids).size !== page.ids.length) invalid();
      return { ids: page.ids };
    },
    async related(input: z.infer<typeof inboxZeroMailContract.inboxZeroRelated.input>) {
      const client = await connect(input.accountId);
      const anchorRows = await client.call('Email/get', {
        ids: [input.emailId], properties: [...properties, 'messageId', 'inReplyTo', 'references'],
      }, 'inbox_zero_related_source');
      const headerIds = z.array(z.string().min(1).max(998).regex(/^[^\x00-\x20\x7f]+$/)).max(30).nullable();
      const [anchor] = getRows(anchorRows, observed.extend({ messageId: headerIds, inReplyTo: headerIds, references: headerIds }),
        [input.emailId]);
      const received = Date.parse(anchor.receivedAt);
      const ids = [...new Set([...(anchor.messageId ?? []), ...(anchor.inReplyTo ?? []), ...(anchor.references ?? [])])].slice(0, 6);
      const criteria = [
        { subject: input.query },
        ...ids.flatMap(value => ['Message-ID', 'In-Reply-To', 'References'].map(name => ({ header: [name, value] }))),
      ];
      const { boxes } = await client.mailboxes();
      const result = await client.call('Email/query', { filter: { operator: 'AND', conditions: [
        { after: new Date(received - 30 * 86400000).toISOString(), before: new Date(received + 30 * 86400000).toISOString() },
        { operator: 'OR', conditions: criteria },
      ] }, sort: [{ property: 'receivedAt', isAscending: false }], limit: 10, calculateTotal: true }, 'inbox_zero_related_query');
      const page = z.object({ ids: z.array(id).max(10), total: z.number().int().nonnegative().optional() }).parse(result);
      if (!page.ids.length) return { matches: [], incomplete: (page.total ?? 0) > 0 };
      const raw = await client.call('Email/get', {
        ids: page.ids, properties: [...properties, 'subject'],
      }, 'inbox_zero_related_metadata');
      const rows = getRows(raw, observed.extend({ subject: z.string().nullable() }), page.ids)
        .sort((left, right) => page.ids.indexOf(left.id) - page.ids.indexOf(right.id));
      const threadIds = new Set<string>();
      let incomplete = page.total === undefined || page.total > page.ids.length;
      const matches = rows.flatMap(mail => {
        const mailboxIds = sorted(Object.keys(mail.mailboxIds));
        if (mail.threadId === anchor.threadId || mailboxIds.length > 128 || mail.keywords.$draft || mail.keywords.$junk ||
            mailboxIds.some(box => !boxes.has(box) || ['junk', 'trash', 'sent', 'drafts'].includes(boxes.get(box)!.role ?? ''))) return [];
        if (!threadIds.has(mail.threadId) && threadIds.size === 3) { incomplete = true; return []; }
        threadIds.add(mail.threadId);
        return [{ mailboxIds, original: { id: mail.id, receivedAt: mail.receivedAt, subject: (mail.subject ?? '(no subject)').slice(0, 400),
          url: messageWebUrl(mail.threadId, mail.id, client.accountId) } }];
      });
      return { matches, incomplete };
    },
    async original(input: Exact) {
      const client = await connect(input.accountId);
      const raw = await client.call('Email/get', { ids: [input.emailId], properties: [...properties, 'subject'] }, 'inbox_zero_original');
      const [mail] = getRows(raw, observed.extend({ subject: z.string().nullable() }), [input.emailId]);
      const mailboxIds = sorted(Object.keys(mail.mailboxIds));
      if (!mailboxIds.length || mailboxIds.length > 128) invalid();
      const identity = identityOf(mail);
      return { ...input, mailboxIds, identity, version: identity, original: {
        id: mail.id, receivedAt: mail.receivedAt, subject: (mail.subject ?? '(no subject)').slice(0, 400),
        url: messageWebUrl(mail.threadId, mail.id, client.accountId),
      } };
    },
    async sourceState(input: Exact) {
      const client = await connect(input.accountId);
      const { mailboxIds, identity, version } = await observation(client, input, false);
      return { ...input, mailboxIds, identity, version };
    },
    async evidence(input: Exact) {
      const client = await connect(input.accountId);
      const { read, version, mailboxIds, identity, emailIds } = await observation(client, input, true);
      const messages = getRows(read, rawBody, emailIds).map(row => {
        const parts = row.textBody.map(({ partId, type }) => {
          const value = row.bodyValues[partId];
          if (type !== 'text/plain' || !value || value.isTruncated || value.isEncodingProblem) invalid('incomplete_body');
          return value.value;
        });
        const text = parts.join('\n\n');
        if (!text.trim() || text.length > 12000) invalid('incomplete_body');
        return { id: row.id, receivedAt: row.receivedAt, url: messageWebUrl(row.threadId, row.id, client.accountId),
          subject: (row.subject ?? '(no subject)').slice(0, 400), text };
      });
      return { ...input, mailboxIds, version, identity, messages };
    },
    async standing(input: z.infer<typeof inboxZeroMailContract.inboxZeroStandingSource.input>, verifiedAccountId: string) {
      const client = await connect(verifiedAccountId);
      const exactInput = { accountId: client.accountId, emailId: input.emailId };
      const { mailboxIds, version, identity } = await singleObservation(client, exactInput);
      const { boxes, inbox } = await client.mailboxes();
      const expectedMailboxIds = input.paths.map(path => {
        const matches = [...boxes.values()].filter(box => reviewable(box.role) && (path === 'Inbox' ? box.id === inbox : box.path === path));
        if (matches.length !== 1 || !mailboxIds.includes(matches[0].id)) invalid('mailbox_unavailable');
        return matches[0].id;
      });
      if (new Set(expectedMailboxIds).size !== expectedMailboxIds.length) invalid('ambiguous_mailbox');
      return { ...exactInput, mailboxIds, version, identity, expectedMailboxIds };
    },
    async archive(input: ArchivePlan & { reconcile: boolean }): Promise<z.infer<typeof archiveResult>> {
      let dispatched = input.reconcile;
      try {
        const client = await connect(input.accountId);
        const { boxes, inbox } = await client.mailboxes();
        const { expectedMailboxIds: remove, mailboxIds: before } = input;
        const expected = before.filter(box => !remove.includes(box));
        const archive = [...boxes.values()].find(box => box.role === 'archive');
        if (new Set(remove).size !== remove.length || !remove.every(box => before.includes(box))) return 'permanent';
        if (input.filing === 'paperwork') {
          const candidates = [...boxes.values()].filter(box => box.role === null && box.name === 'Paperwork' && (box.parentId === null || box.parentId === inbox));
          if (candidates.length !== 1 || candidates[0].id !== input.destMailboxId || remove.length !== 1 || remove.includes(candidates[0].id)) return 'permanent';
          if (!expected.includes(candidates[0].id)) expected.push(candidates[0].id);
        } else if (input.destMailboxId) return 'permanent';
        else if (!expected.length) {
          if (!archive || (input.filing === 'standing' && (remove.length !== 1 || remove[0] !== inbox))) return 'permanent';
          expected.push(archive.id);
        }
        const readMembership = () => input.filing === 'review' ? observation(client, input, false) : singleObservation(client, input);
        const actual = await readMembership();
        if (input.reconcile) return input.identity === actual.identity && same(expected, actual.mailboxIds) ? 'confirmed' : 'uncertain';
        if (!remove.every(box => actual.mailboxIds.includes(box))) return 'skipped';
        if (input.identity !== actual.identity || input.version !== actual.version || !same(before, actual.mailboxIds)) return 'changed';
        if (!remove.every(box => {
          const entry = boxes.get(box);
          return entry && reviewable(entry.role) && entry.rights.mayRemoveItems === true;
        }) || expected.some(box => !before.includes(box) && boxes.get(box)?.rights.mayAddItems !== true)) return 'permanent';
        const patch = Object.fromEntries([
          ...remove.map(box => ['mailboxIds/' + box, null]),
          ...expected.filter(box => !before.includes(box)).map(box => ['mailboxIds/' + box, true]),
        ]);
        signal.throwIfAborted();
        dispatched = true;
        try {
          const result = await client.call('Email/set', {
            ifInState: actual.state, update: { [input.emailId]: patch },
          }, 'inbox_zero_archive');
          const rejection = z.record(id, z.object({ type: z.string() })).safeParse(result.notUpdated);
          const type = rejection.data?.[input.emailId]?.type;
          if (type && !Object.hasOwn((result.updated ?? {}) as object, input.emailId)) {
            if (['forbidden', 'invalidProperties', 'notFound', 'willDestroy'].includes(type)) {
              diagnose('inbox_zero_archive', 'provider_refusal');
              return 'permanent';
            }
          }
        } catch (error) {
          if (error instanceof JmapLabelError && error.definitive) {
            diagnose('inbox_zero_archive', error.category);
            return error.category === 'stateMismatch' ? 'retryable' : 'permanent';
          }
          diagnose('inbox_zero_archive', 'dispatch_uncertain');
        }
        const after = await readMembership();
        if (same(expected, after.mailboxIds) && after.primary.blobId === actual.primary.blobId &&
          same(Object.keys(after.primary.keywords), Object.keys(actual.primary.keywords))) return 'confirmed';
        diagnose('inbox_zero_archive', 'readback_diverged');
        return 'uncertain';
      } catch (error) {
        diagnose('inbox_zero_archive', error instanceof JmapLabelError ? error.category : 'unavailable');
        return dispatched ? 'uncertain' : error instanceof JmapLabelError && error.definitive && error.category !== 'state_changed' ? 'permanent' : 'retryable';
      }
    },
  };
}

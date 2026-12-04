import { createHash } from 'node:crypto';
import { z } from 'zod';
import { Jmap, JmapLabelError } from './jmap-labels.ts';
import { archiveScanLimit, type ArchiveCandidate, type ArchiveWindow, type scanArchiveSaveDates } from './archive-savedate.ts';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const state = z.string().min(1).max(1024);
const timestamp = z.number().int().min(0).max(253402300799999);
const count = z.number().int().nonnegative();
const cursor = z.strictObject({ mailboxId: id, state });
const account = { accountId: id };
const range = z.strictObject({ from: timestamp, to: timestamp }).refine(({ from, to }) => from < to);
const changeLimit = 250;
const memberLimit = 50_000;
const member = z.string().regex(/^[a-f0-9]{64}$/);
const fingerprint = (id: string) => createHash('sha256').update(id).digest('hex');

export const inboxZeroFlowContract = {
  inboxZeroArrivalCounts: {
    input: z.strictObject({ ...account, ranges: z.array(range).min(1).max(32) }),
    output: z.array(z.number().int().nonnegative().nullable()).max(32),
  },
  inboxZeroArchivePoll: {
    input: z.strictObject({ ...account, cursor: cursor.optional(), previousStartedAt: timestamp.optional() }),
    output: z.discriminatedUnion('status', [
      z.strictObject({ status: z.literal('unavailable') }),
      z.strictObject({ status: z.literal('baseline'), cursor, startedAt: timestamp, members: z.array(member).max(memberLimit) }),
      z.strictObject({ status: z.literal('observed'), cursor, startedAt: timestamp, checkedAt: timestamp, previousState: state,
        total: z.number().int().nonnegative(), removed: z.array(member).max(changeLimit),
        added: z.array(z.strictObject({ member, receivedAt: timestamp.nullable(), savedAt: timestamp.optional() })).max(changeLimit) }),
    ]),
  },
  inboxZeroArchiveCycleRead: {
    input: z.strictObject({ ...account, from: timestamp, to: timestamp })
      .refine(({ from, to }) => from < to && to <= Date.now() && to - from <= 7 * 86_400_000),
    output: z.discriminatedUnion('status', [
      z.strictObject({ status: z.literal('unavailable'),
        reason: z.enum(['settings', 'identity', 'archive', 'changed', 'coverage_limit', 'read_failed']) }),
      z.strictObject({ status: z.literal('verified'), searched: count.max(archiveScanLimit), candidates: count.max(archiveScanLimit),
        pairs: z.array(z.strictObject({ savedAt: timestamp, durationMs: timestamp.positive() })).max(archiveScanLimit) }),
    ]),
  },
};

type Diagnose = (stage: string, category: string) => void;
export type ReadArchiveDates = (client: Jmap, mailboxId: string, candidates: ArchiveCandidate[], window: ArchiveWindow,
  confirm: () => Promise<boolean>) => Promise<Map<string, number>>;
const wireDate = (ms: number) => new Date(Math.ceil(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
const category = (error: unknown) => error instanceof JmapLabelError ? error.category : 'invalid_response';
const receiptRow = z.object({ id, mailboxIds: z.record(id, z.literal(true)), receivedAt: z.iso.datetime({ offset: true }) });

export async function readArchiveCycles(client: Jmap, username: string,
  scan: (mailboxId: string) => ReturnType<typeof scanArchiveSaveDates>, diagnose: Diagnose):
  Promise<z.infer<typeof inboxZeroFlowContract.inboxZeroArchiveCycleRead.output>> {
  if (!client.matchesLogin(username, true)) {
    diagnose('archive_cycle_identity', 'login_mismatch');
    return { status: 'unavailable', reason: 'identity' };
  }
  const { boxes } = await client.mailboxes();
  const archive = [...boxes.values()].find(box => box.role === 'archive');
  if (!archive || archive.rights.mayReadItems !== true) {
    diagnose('archive_cycle_identity', 'archive_unavailable');
    return { status: 'unavailable', reason: 'archive' };
  }
  const queryState = async () => state.parse((await client.call('Email/query', {
    filter: { inMailbox: archive.id }, collapseThreads: false, limit: 0,
  }, 'archive_cycle_query')).queryState);
  const before = await queryState();
  const { dates, searched, candidates } = await scan(archive.id);
  const ids = [...dates.keys()];
  const pairs = [];
  for (let offset = 0; offset < ids.length; offset += 50) {
    const batch = ids.slice(offset, offset + 50);
    const response = await client.call('Email/get', {
      ids: batch, properties: ['id', 'mailboxIds', 'receivedAt'],
    }, 'archive_cycle_receipts');
    const rows = z.object({ list: z.array(receiptRow).max(batch.length), notFound: z.array(id).max(batch.length) }).parse(response);
    const remaining = new Set(batch);
    if ([...rows.list.map(row => row.id), ...rows.notFound].some(id => !remaining.delete(id)) || remaining.size) {
      throw new JmapLabelError('archive_cycle_receipts', 'invalid_response', 'Archive cycle evidence could not be verified.', true);
    }
    for (const row of rows.list) {
      const date = dates.get(row.id);
      const received = Date.parse(row.receivedAt);
      // JMAP receipt and the chosen IMAP copy's INTERNALDATE must agree at IMAP precision.
      if (row.mailboxIds[archive.id] && date && Math.floor(received / 1000) * 1000 === date.internal && received < date.saved) {
        pairs.push({ savedAt: date.saved, durationMs: date.saved - received });
      }
    }
  }
  if (await queryState() !== before) {
    diagnose('archive_cycle_query', 'archive_changed');
    return { status: 'unavailable', reason: 'changed' };
  }
  return { status: 'verified', searched, candidates, pairs };
}

export async function arrivalCounts(client: Jmap, ranges: z.infer<typeof inboxZeroFlowContract.inboxZeroArrivalCounts.input>['ranges'],
  diagnose: Diagnose) {
  const { boxes } = await client.mailboxes();
  const sent = [...boxes.values()].find(box => box.role === 'sent');
  if (!sent || sent.rights.mayReadItems !== true) {
    diagnose('inbox_zero_arrivals', 'sent_unavailable');
    return ranges.map(() => null);
  }
  const exclude = [...boxes.values()].filter(box => box.role === 'sent' || box.role === 'drafts')
    .map(box => ({ inMailbox: box.id }));
  const results: (number | null)[] = [];
  let failure: string | undefined;
  // Only totals are requested. Bound concurrent queries for older, wider ranges.
  for (let offset = 0; offset < ranges.length; offset += 4) {
    results.push(...await Promise.all(ranges.slice(offset, offset + 4).map(async ({ from, to }) => {
      const after = wireDate(from);
      const before = wireDate(to);
      if (after === before) return 0;
      try {
        const result = await client.call('Email/query', {
          collapseThreads: false, calculateTotal: true, limit: 0,
          filter: { operator: 'AND', conditions: [
            { after, before, notKeyword: '$draft' },
            { operator: 'NOT', conditions: exclude },
          ] },
        }, 'inbox_zero_arrivals_query');
        return z.number().int().nonnegative().parse(result.total);
      } catch (error) { failure ??= category(error); return null; }
    })));
  }
  if (failure) diagnose('inbox_zero_arrivals_query', failure);
  return results;
}

export async function archivePoll(client: Jmap, prior: z.infer<typeof cursor> | undefined,
  diagnose: Diagnose, previousStartedAt?: number, readDates?: ReadArchiveDates):
  Promise<z.infer<typeof inboxZeroFlowContract.inboxZeroArchivePoll.output>> {
  const { boxes } = await client.mailboxes();
  const archive = [...boxes.values()].find(box => box.role === 'archive');
  if (!archive || archive.rights.mayReadItems !== true) {
    diagnose('inbox_zero_archive_poll', 'archive_unavailable');
    return { status: 'unavailable' };
  }
  const query = { filter: { inMailbox: archive.id }, sort: [{ property: 'receivedAt', isAscending: true }], collapseThreads: false };
  if (prior?.mailboxId === archive.id) {
    const startedAt = Date.now();
    let result;
    try {
      result = await client.call('Email/queryChanges', {
        ...query, sinceQueryState: prior.state, maxChanges: changeLimit, calculateTotal: true,
      }, 'inbox_zero_archive_changes');
    } catch (error) {
      const reason = category(error);
      if (reason === 'unsupportedFilter' || reason === 'unknownMethod') {
        diagnose('inbox_zero_archive_changes', reason);
        return { status: 'unavailable' };
      }
      if (reason !== 'cannotCalculateChanges' && reason !== 'tooManyChanges') throw error;
      diagnose('inbox_zero_archive_changes', reason);
    }
    if (result) {
      const checkedAt = Date.now();
      const page = z.object({ oldQueryState: z.literal(prior.state), newQueryState: state, total: z.number().int().nonnegative(),
        added: z.array(z.object({ id, index: z.number().int().nonnegative() })).max(changeLimit),
        removed: z.array(id).max(changeLimit),
      }).parse(result);
      const ids = [...new Set(page.added.map(item => item.id))];
      const receipts = new Map<string, number>();
      let failure: string | undefined;
      for (let offset = 0; offset < ids.length; offset += 50) {
        const batch = ids.slice(offset, offset + 50);
        try {
          const result = await client.call('Email/get', { ids: batch, properties: ['id', 'mailboxIds', 'receivedAt'] },
            'inbox_zero_archive_receipts');
          const { list } = z.object({ list: z.array(receiptRow).max(batch.length) }).parse(result);
          const expected = new Set(batch);
          if (list.some(row => !expected.delete(row.id))) throw new Error('Invalid receipt identities');
          const dates = new Map(list.filter(row => row.mailboxIds[archive.id]).map(row => [row.id, Date.parse(row.receivedAt)]));
          for (const id of batch) {
            const at = timestamp.safeParse(dates.get(id));
            if (at.success && at.data <= checkedAt) receipts.set(id, at.data);
          }
        } catch (error) { failure ??= category(error); }
      }
      if (failure) diagnose('inbox_zero_archive_receipts', failure);
      const saved = readDates && receipts.size && previousStartedAt !== undefined && previousStartedAt < startedAt
        ? await readDates(client, archive.id, [...receipts].map(([id, receivedAt]) => ({ id, receivedAt })),
          { after: previousStartedAt, checkedAt }, async () => {
            const result = await client.call('Email/query', { ...query, limit: 0 }, 'inbox_zero_archive_confirm');
            return result.queryState === page.newQueryState;
          })
        : undefined;
      const added = ids.map(id => {
        const savedAt = saved?.get(id);
        return { member: fingerprint(id), receivedAt: receipts.get(id) ?? null, ...(savedAt === undefined ? {} : { savedAt }) };
      });
      return { status: 'observed', cursor: { mailboxId: archive.id, state: page.newQueryState }, startedAt, checkedAt,
        previousState: page.oldQueryState, added, removed: [...new Set(page.removed)].map(fingerprint), total: page.total };
    }
  }

  const startedAt = Date.now();
  const pageShape = z.object({ queryState: state, canCalculateChanges: z.boolean(),
    position: z.number().int().nonnegative(), ids: z.array(id).max(2000), total: z.number().int().nonnegative().optional() });
  const members = new Set<string>();
  let queryState: string | undefined;
  let total: number | undefined;
  // A stable baseline distinguishes real entries from Cyrus remove-and-reinsert changes.
  for (let page = 0; page < 50; page++) {
    const result = pageShape.parse(await client.call('Email/query', {
      ...query, limit: 2000, position: members.size, calculateTotal: page === 0,
    }, 'inbox_zero_archive_baseline'));
    queryState ??= result.queryState;
    total ??= result.total;
    if (!result.canCalculateChanges || total === undefined || total > memberLimit) {
      diagnose('inbox_zero_archive_baseline', !result.canCalculateChanges ? 'changes_unsupported' : 'coverage_limit');
      return { status: 'unavailable' };
    }
    const next = new Set(result.ids);
    if (result.queryState !== queryState || result.position !== members.size || next.size !== result.ids.length ||
        result.ids.some(id => members.has(id)) || members.size + result.ids.length > total) {
      diagnose('inbox_zero_archive_baseline', 'baseline_changed');
      return { status: 'unavailable' };
    }
    for (const id of result.ids) members.add(id);
    if (members.size === total) {
      return { status: 'baseline', cursor: { mailboxId: archive.id, state: queryState }, startedAt,
        members: [...members].map(fingerprint) };
    }
    if (!result.ids.length) break;
  }
  diagnose('inbox_zero_archive_baseline', 'incomplete_baseline');
  return { status: 'unavailable' };
}

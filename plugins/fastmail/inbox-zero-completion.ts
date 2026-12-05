import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { archiveDateFailure, completionSaveDates, earliestVerifiedSave, scanCompletionCopies } from './archive-savedate.ts';
import { Jmap, JmapLabelError } from './jmap-labels.ts';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,255}$/);
const key = z.string().regex(/^[a-f0-9]{64}$/);
const state = z.string().min(1).max(1024);
const count = z.number().int().nonnegative();
const time = count.max(253402300799999);
const role = z.enum(['archive', 'trash', 'unknown']);
const folders = ['archive', 'trash'] as const;
const memberLimit = 100_000;
const changeLimit = 250;
const cursor = z.strictObject({ archive: id, trash: id, state });
const poll = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unavailable') }),
  z.strictObject({ status: z.literal('baseline'), cursor, startedAt: time, members: z.array(key).max(memberLimit) }),
  z.strictObject({ status: z.literal('observed'), cursor, previousState: state, startedAt: time, checkedAt: time,
    total: count.max(memberLimit), removed: z.array(key).max(changeLimit),
    added: z.array(z.strictObject({ key, role, savedAt: time.optional() })).max(changeLimit) }),
]);
const snapshot = z.strictObject({
  checkedAt: time, distinct: count.max(memberLimit), copies: count.max(memberLimit), usable: count.max(memberLimit),
  ambiguous: count.max(memberLimit), missing: count.max(memberLimit),
  entries: z.array(z.tuple([key, time, role])).max(memberLimit),
});
const reason = z.enum(['settings', 'identity', 'changed', 'coverage_limit', 'read_failed']);
const history = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unavailable'), reason }),
  z.strictObject({ status: z.literal('verified'), ...snapshot.shape }),
]);
const historyItem = snapshot.shape.entries.element;
const historyJobState = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('running') }),
  z.strictObject({ status: z.literal('unavailable'), reason }),
  z.strictObject({ status: z.literal('page'), ...snapshot.omit({ entries: true }).shape,
    total: count.max(memberLimit), offset: count.max(memberLimit), entries: z.array(historyItem).max(1000) }),
]);
export const inboxZeroCompletionContract = {
  inboxZeroCompletionPoll: {
    input: z.strictObject({ accountId: id, cursor: cursor.optional(), previousStartedAt: time.optional() }),
    output: poll,
  },
  inboxZeroCompletionHistoryStart: {
    input: z.strictObject({ accountId: id, from: time, to: time })
      .refine(({ from, to }) => from < to && to <= Date.now() && to - from <= 733 * 86_400_000),
    output: z.discriminatedUnion('status', [
      z.strictObject({ status: z.literal('started'), job: z.uuid() }),
      z.strictObject({ status: z.literal('unavailable'), reason }),
    ]),
  },
  inboxZeroCompletionHistoryPage: {
    input: z.strictObject({ job: z.uuid(), offset: count.max(memberLimit) }),
    output: historyJobState,
  },
  inboxZeroCompletionHistoryCancel: {
    input: z.strictObject({ job: z.uuid() }),
    output: z.null(),
  },
};

type Role = z.infer<typeof role>;
type Diagnostics = (stage: string, category: string) => void;
type Imap = { username: string; password: string; signal: AbortSignal };
type Boxes = Record<typeof folders[number], string>;
type Receipt = z.infer<typeof receipt>;
const receipt = z.object({ id, mailboxIds: z.record(id, z.literal(true)), receivedAt: z.iso.datetime({ offset: true }) });
const queryShape = z.object({ queryState: state, position: count, ids: z.array(id).max(1000),
  total: count.optional(), canCalculateChanges: z.boolean() });
export const completionKey = (accountId: string, message: string) =>
  createHash('sha256').update(JSON.stringify(['inbox-zero-completion', accountId, message])).digest('hex');

function reject(stage: string, category: string): never {
  throw new JmapLabelError(stage, category, 'Fastmail completion evidence is unavailable.', true);
}
export function historyFailure(error: unknown) {
  if (error instanceof JmapLabelError) return { stage: error.stage, category: error.category };
  if (error instanceof z.ZodError) return { stage: 'completion_response', category: 'invalid_response' };
  return archiveDateFailure(error);
}
async function readBoxes(client: Jmap): Promise<Boxes> {
  const { boxes } = await client.mailboxes();
  const archive = [...boxes.values()].find(box => box.role === 'archive' && box.rights.mayReadItems === true);
  const trash = [...boxes.values()].find(box => box.role === 'trash' && box.rights.mayReadItems === true);
  if (!archive || !trash) reject('completion_roles', 'role_unavailable');
  return { archive: archive.id, trash: trash.id };
}
const member = (row: Receipt, mailbox: string) => Object.hasOwn(row.mailboxIds, mailbox);
export async function historyReceipts(client: Jmap, ids: string[], stage = 'completion_receipts', allowMissing = false) {
  const response = await client.call('Email/get', { ids, properties: ['id', 'mailboxIds', 'receivedAt'] }, stage);
  const rows = z.object({ list: z.array(receipt).max(ids.length), notFound: z.array(id).max(ids.length) }).parse(response);
  const remaining = new Set(ids);
  if (rows.list.some(row => !remaining.delete(row.id)) || rows.notFound.some(id => !remaining.delete(id)) || remaining.size) {
    reject(stage, 'invalid_response');
  }
  if (!allowMissing && rows.notFound.length) reject(stage, 'membership_changed');
  return rows.list;
}

export function firstCompletion(when: { archive?: number; trash?: number }, inArchive: boolean, inTrash: boolean) {
  const savedAt = Math.min(when.archive ?? Infinity, when.trash ?? Infinity);
  const role: Role = inArchive && inTrash
    ? when.archive === undefined || when.trash === undefined || when.archive === when.trash ? 'unknown'
      : when.archive < when.trash ? 'archive' : 'trash'
    : inArchive ? 'archive' : inTrash ? 'trash' : 'unknown';
  return { role, ...(Number.isFinite(savedAt) ? { savedAt } : {}) };
}

export async function completionPoll(client: Jmap, { cursor: prior, previousStartedAt }:
  z.infer<typeof inboxZeroCompletionContract.inboxZeroCompletionPoll.input>, imap: Imap | undefined, diagnose: Diagnostics):
  Promise<z.infer<typeof poll>> {
  const boxes = await readBoxes(client);
  const query = { filter: { operator: 'OR', conditions: folders.map(role => ({ inMailbox: boxes[role] })) },
    sort: [{ property: 'receivedAt', isAscending: true }], collapseThreads: false };
  const startedAt = Date.now();
  if (prior?.archive === boxes.archive && prior.trash === boxes.trash && previousStartedAt !== undefined) {
    let response;
    try {
      response = await client.call('Email/queryChanges', { ...query, sinceQueryState: prior.state, maxChanges: changeLimit,
        calculateTotal: true }, 'completion_changes');
    } catch (error) {
      if (!['cannotCalculateChanges', 'tooManyChanges'].includes(historyFailure(error).category)) throw error;
      diagnose('completion_changes', historyFailure(error).category);
    }
    if (response) {
      const checkedAt = Date.now();
      const page = z.object({ oldQueryState: z.literal(prior.state), newQueryState: state, total: count.max(memberLimit),
        added: z.array(z.object({ id, index: count })).max(changeLimit), removed: z.array(id).max(changeLimit) }).parse(response);
      const addedIds = [...new Set(page.added.map(row => row.id))];
      if (addedIds.length !== page.added.length || new Set(page.removed).size !== page.removed.length) {
        reject('completion_changes', 'invalid_response');
      }
      const rows: Receipt[] = [];
      for (let offset = 0; offset < addedIds.length; offset += 50) rows.push(...await historyReceipts(client, addedIds.slice(offset, offset + 50)));
      if (rows.some(row => !folders.some(role => member(row, boxes[role])))) reject('completion_changes', 'membership_changed');
      const dated = await Promise.all(folders.map(async role => {
        if (!imap || !client.matchesLogin(imap.username, true) || previousStartedAt >= startedAt) return new Map<string, number>();
        const candidates = rows.filter(row => member(row, boxes[role])).map(row => ({ id: row.id, receivedAt: Date.parse(row.receivedAt) }));
        try {
          return await completionSaveDates({ ...imap, mailboxId: boxes[role], candidates,
            window: { after: previousStartedAt, checkedAt } }, role);
        } catch (error) {
          const info = historyFailure(error);
          diagnose(info.stage, info.category);
          return new Map<string, number>();
        }
      }));
      const final = await client.call('Email/query', { ...query, limit: 0 }, 'completion_confirm');
      if (final.queryState !== page.newQueryState) reject('completion_confirm', 'membership_changed');
      return { status: 'observed', cursor: { ...boxes, state: page.newQueryState }, previousState: prior.state,
        startedAt, checkedAt, total: page.total,
        removed: page.removed.map(id => completionKey(client.accountId, id)),
        added: rows.map(row => ({ key: completionKey(client.accountId, row.id),
          ...firstCompletion({ archive: dated[0].get(row.id), trash: dated[1].get(row.id) },
            member(row, boxes.archive), member(row, boxes.trash)) })) };
    }
  }

  const collected = new Set<string>();
  let first: { state: string; total: number } | undefined;
  for (let page = 0; page < 200; page++) {
    const response = queryShape.parse(await client.call('Email/query', { ...query, limit: 1000, position: collected.size,
      calculateTotal: page === 0 }, 'completion_baseline'));
    if (!first && response.total !== undefined) first = { state: response.queryState, total: response.total };
    if (!first || first.total > memberLimit || !response.canCalculateChanges) reject('completion_baseline', 'coverage_limit');
    if (response.queryState !== first.state || response.position !== collected.size ||
      new Set(response.ids).size !== response.ids.length || response.ids.some(id => collected.has(id))) {
      reject('completion_baseline', 'membership_changed');
    }
    for (const id of response.ids) collected.add(id);
    if (collected.size === first.total) {
      const final = await client.call('Email/query', { ...query, limit: 0 }, 'completion_baseline_confirm');
      if (final.queryState !== first.state) reject('completion_baseline', 'membership_changed');
      return { status: 'baseline', cursor: { ...boxes, state: first.state }, startedAt,
        members: [...collected].map(id => completionKey(client.accountId, id)) };
    }
    if (!response.ids.length || collected.size > first.total) break;
  }
  reject('completion_baseline', 'incomplete_baseline');
}

export const retryableHistoryFailures = new Set(['membership_changed', 'mailbox_changed', 'incomplete_fetch', 'transport',
  'http_status=429', 'http_status=502', 'http_status=503', 'http_status=504']);

export async function completionHistory(client: Jmap, range: { from: number; to: number }, imap: Imap,
  diagnose: Diagnostics, scan = scanCompletionCopies): Promise<z.infer<typeof history>> {
  if (!client.matchesLogin(imap.username, true)) {
    diagnose('completion_identity', 'login_mismatch');
    return { status: 'unavailable', reason: 'identity' };
  }
  for (let attempt = 0; ; attempt++) {
    try {
      return { status: 'verified', ...await readHistory(client, range, imap, scan) };
    } catch (error) {
      const info = historyFailure(error);
      diagnose(info.stage, info.category);
      if (attempt || imap.signal.aborted || !retryableHistoryFailures.has(info.category)) {
        const reason = info.category === 'coverage_limit' ? 'coverage_limit'
          : ['mailbox_changed', 'membership_changed'].includes(info.category) ? 'changed' : 'read_failed';
        return { status: 'unavailable', reason };
      }
    }
  }
}

async function readHistory(client: Jmap, range: { from: number; to: number }, imap: Imap, scan: typeof scanCompletionCopies) {
  const boxes = await readBoxes(client);
  async function mailboxSnapshot(role: typeof folders[number]) {
    const { ids, position, total, queryState } = queryShape.parse(await client.call('Email/query', {
      filter: { inMailbox: boxes[role] }, collapseThreads: false, limit: 0, calculateTotal: true,
    }, 'completion_history_membership'));
    if (total === undefined || ids.length || position !== 0) reject('completion_history_membership', 'invalid_response');
    if (total > 50_000) reject('completion_history_membership', 'coverage_limit');
    return { total, queryState };
  }
  const before = await Promise.all(folders.map(mailboxSnapshot));
  const checkedAt = Date.now();
  const scans = await Promise.allSettled(folders.map(role => scan({ ...imap, mailboxId: boxes[role] }, role)));
  const [archive, trash] = scans.map((result, index) => {
    if (result.status === 'rejected') throw result.reason;
    const copies = result.value.copies;
    if (copies.size !== before[index].total) reject('completion_history_membership', 'membership_changed');
    return copies;
  });
  const ids = [...new Set([...archive.keys(), ...trash.keys()])];
  let usable = 0, ambiguous = 0, missing = 0;
  const entries: z.infer<typeof snapshot>['entries'] = [];
  for (let offset = 0; offset < ids.length; offset += 400) {
    const reads = [];
    for (let start = offset; start < Math.min(ids.length, offset + 400); start += 50) {
      const batch = ids.slice(start, start + 50);
      reads.push((async () => {
        try { return await historyReceipts(client, batch); }
        catch (error) {
          if (!retryableHistoryFailures.has(historyFailure(error).category) || imap.signal.aborted) throw error;
          return historyReceipts(client, batch);
        }
      })());
    }
    for (const result of await Promise.allSettled(reads)) {
      if (result.status === 'rejected') throw result.reason;
      for (const row of result.value) {
        const a = archive.get(row.id), t = trash.get(row.id);
        if (Boolean(a) !== member(row, boxes.archive) || Boolean(t) !== member(row, boxes.trash)) {
          reject('completion_history_receipts', 'membership_changed');
        }
        const received = Date.parse(row.receivedAt);
        if (!Number.isFinite(received)) reject('completion_history_receipts', 'invalid_response');
        const { savedAt, role } = firstCompletion({
          archive: earliestVerifiedSave(a, received, checkedAt), trash: earliestVerifiedSave(t, received, checkedAt),
        }, Boolean(a), Boolean(t));
        if (savedAt === undefined) {
          if (a?.some(copy => copy.saved !== undefined) || t?.some(copy => copy.saved !== undefined)) ambiguous++;
          else missing++;
        } else {
          usable++;
          if (savedAt >= range.from && savedAt < range.to) entries.push([completionKey(client.accountId, row.id), savedAt, role]);
        }
      }
    }
  }
  const after = await Promise.all(folders.map(mailboxSnapshot));
  const roles = await readBoxes(client);
  if (after.some((row, index) => row.total !== before[index].total || row.queryState !== before[index].queryState) ||
    folders.some(role => roles[role] !== boxes[role])) reject('completion_history_membership', 'membership_changed');
  imap.signal.throwIfAborted();
  return { checkedAt, distinct: ids.length, copies: [...archive.values(), ...trash.values()].reduce((sum, group) => sum + group.length, 0),
    ambiguous, missing, usable, entries };
}

type JobResult = z.infer<typeof history>;

export function historyJobs<Result>(reusable: (result: Result) => boolean) {
  type Job = { job: string; request: string; expiresAt: number; controller: AbortController;
    result?: Result | { status: 'unavailable'; reason: 'read_failed' }; running: Promise<void>; reusable: boolean };
  let current: Job | undefined;

  function start(request: string, read: (signal: AbortSignal) => Promise<Result>):
    z.infer<typeof inboxZeroCompletionContract.inboxZeroCompletionHistoryStart.output> {
    if (current && current.expiresAt > Date.now()) {
      if (!current.result || (current.request === request && current.reusable)) {
        return current.request === request ? { status: 'started', job: current.job } : { status: 'unavailable', reason: 'changed' };
      }
    }
    const job = randomUUID();
    const controller = new AbortController();
    const entry: Job = { job, request, controller, expiresAt: Infinity, running: Promise.resolve(), reusable: false };
    current = entry;
    entry.running = Promise.resolve().then(() => read(AbortSignal.any([controller.signal, AbortSignal.timeout(230_000)])))
      .then(result => { entry.result = result; entry.reusable = reusable(result); },
        () => { entry.result = { status: 'unavailable', reason: 'read_failed' }; })
      .finally(() => { entry.expiresAt = Date.now() + 5 * 60_000; });
    return { status: 'started', job };
  }

  function read(job: string) {
    if (current?.job !== job || current.expiresAt <= Date.now()) return { status: 'unavailable', reason: 'changed' } as const;
    return current.result ?? { status: 'running' } as const;
  }

  async function cancel(job?: string) {
    const entry = current;
    if (!entry || (job !== undefined && entry.job !== job)) return;
    entry.controller.abort();
    await entry.running;
    if (current === entry) current = undefined;
  }

  return { start, read, cancel };
}

export function completionHistoryJobs() {
  const { start, read, cancel } = historyJobs<JobResult>(result => result.status === 'verified');
  return { start, cancel, page(job: string, offset: number): z.infer<typeof historyJobState> {
    const result = read(job);
    if (result.status !== 'verified') return result;
    const { entries, status: _, ...evidence } = result;
    if (offset > entries.length) return { status: 'unavailable', reason: 'read_failed' };
    return { status: 'page', ...evidence, offset, total: entries.length, entries: entries.slice(offset, offset + 1000) };
  } };
}

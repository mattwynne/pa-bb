import { z } from 'zod';
import { trashProvenance, trashReconstruction, trashTime } from './trash-history.ts';

export const folderNames = ['Archive', 'Paperwork', 'Feed', 'Inbox', 'Screener', 'Trash'] as const;
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const folderCounts = z.strictObject({ Screener: count.nullable(), Inbox: count.nullable(), Feed: count.nullable(),
  Paperwork: count.nullable(), Archive: count.nullable(), Trash: count.nullable().optional() });
export type Counts = z.infer<typeof folderCounts>;
export const samplePeriod = 15 * 60 * 1000;
export const importLimit = 2 * 1024 * 1024;
const historicalRow = z.strictObject({
  date: z.iso.datetime({ offset: true }),
  totals: z.strictObject({ messages: count, unseen: count.optional() }),
  mailboxes: z.array(z.strictObject({ name: z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/), messages: count, unseen: count.optional() })).min(1).max(100),
});
export function parseHistory(text: string) {
  if (new TextEncoder().encode(text).length > importLimit) throw new Error('The history file is too large.');
  const rows = new Map<number, Counts>();
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let value;
    try { value = historicalRow.parse(JSON.parse(line)); }
    catch { throw new Error('Invalid history record on line ' + (index + 1) + '.'); }
    const date = Date.parse(value.date);
    const folders = new Map(value.mailboxes.map(entry => [entry.name === 'INBOX' ? 'Inbox' : entry.name, entry.messages]));
    if (!Number.isFinite(date) || folders.size !== value.mailboxes.length ||
        (value.totals.unseen ?? 0) > value.totals.messages ||
        value.mailboxes.some(mailbox => (mailbox.unseen ?? 0) > mailbox.messages) ||
        [...folders.values()].reduce((sum, total) => sum + total, 0) !== value.totals.messages) {
      throw new Error('Conflicting fields in history record on line ' + (index + 1) + '.');
    }
    const counts: Counts = {
      Screener: folders.get('Screener') ?? null, Inbox: folders.get('Inbox') ?? null,
      Feed: folders.get('Feed') ?? null, Paperwork: folders.get('Paperwork') ?? null, Archive: folders.get('Archive') ?? null,
    };
    if (rows.has(date) && JSON.stringify(rows.get(date)) !== JSON.stringify(counts)) {
      throw new Error('Conflicting observations for the same timestamp on line ' + (index + 1) + '.');
    }
    rows.set(date, counts);
  }
  if (!rows.size) throw new Error('The file contains no folder observations.');
  return rows;
}

export const archiveProvenance = z.strictObject({
  method: z.literal('Current Archive members with IMAP SAVEDATE strictly later than INTERNALDATE'),
  asOf: z.iso.datetime({ offset: true }), members: count, eligible: count, equal: count, other: count, measuredChecks: count,
});
export const archiveBackfill = archiveProvenance.extend({
  source: z.string().regex(/^fastmail:[A-Za-z0-9_-]{1,256}$/),
  observations: z.array(z.strictObject({ capturedAt: count, archiveLowerBound: count })).min(1).max(10000),
});
export const distinctArchive = z.strictObject({
  source: archiveBackfill.shape.source, asOf: archiveProvenance.shape.asOf,
  observations: z.array(z.strictObject({ capturedAt: count, archiveLowerBound: count, distinctEmails: count })).min(1).max(10000),
});
const sample = z.strictObject({ capturedAt: z.number().int(), counts: folderCounts, archiveLowerBound: count.optional(), archiveDistinctEmails: count.optional(), archiveEstimate: count.optional(), trashReconstruction: trashReconstruction.optional(), historical: z.literal(true).optional() });
const seriesId = z.string().regex(/^(imported|fastmail:[A-Za-z0-9_-]{1,256})$/);
export const historyRpc = {
  historySources: { input: z.null(), output: z.array(z.strictObject({
    id: seriesId, archiveAsOf: z.string().optional(), archiveOffset: z.number().int().optional(), trashAsOf: trashTime.optional(),
    first: z.number().int(), last: z.number().int(),
  })) },
  historyRead: { input: z.strictObject({ source: seriesId, limit: z.number().int().min(1).max(10000).optional(), from: z.number().int(), to: z.number().int() })
    .refine(({ from, to }) => to > from), output: z.strictObject({ archiveProvenance: archiveProvenance.optional(), archiveOffset: z.number().int().optional(), distinctAsOf: z.string().optional(), trashProvenance: trashProvenance.optional(), samples: z.array(sample).max(10000), truncated: z.boolean() }) },
  applyDistinctArchive: { input: distinctArchive, output: z.strictObject({ added: count, existing: count }) },
  applyArchiveBounds: { input: archiveBackfill, output: z.strictObject({ added: count, existing: count }) },
  historyImport: { input: z.strictObject({ ndjson: z.string().max(importLimit) }),
    output: z.strictObject({ added: z.number().int(), existing: z.number().int() }) },
};

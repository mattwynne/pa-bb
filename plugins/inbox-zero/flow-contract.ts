import { z } from 'zod';
import { completionMeasure } from './completion-contract.ts';

const count = z.number().int().nonnegative();
const timestamp = count.max(253402300799999);
const endpoints = z.strictObject({ from: timestamp, to: timestamp });
const fastmailSource = z.string().regex(/^fastmail:[A-Za-z0-9_-]{1,256}$/);
export const flowBounds = endpoints.refine(({ from, to }) => from < to);
export type FlowBounds = z.infer<typeof flowBounds>;
export const archiveCursor = z.strictObject({
  mailboxId: z.string().regex(/^[A-Za-z0-9_-]{1,256}$/), state: z.string().min(1).max(1024),
});
const member = z.string().regex(/^[a-f0-9]{64}$/);
export const archivePoll = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unavailable') }),
  z.strictObject({ status: z.literal('baseline'), cursor: archiveCursor, startedAt: timestamp, members: z.array(member).max(50_000) }),
  z.strictObject({ status: z.literal('observed'), cursor: archiveCursor, startedAt: timestamp, checkedAt: timestamp, previousState: archiveCursor.shape.state,
    total: count, removed: z.array(member).max(250),
    added: z.array(z.strictObject({ member, receivedAt: timestamp.nullable(), savedAt: timestamp.optional() })).max(250) }),
]);
export const arrivalCounts = z.array(count.nullable()).max(32);
const backfillReason = z.enum(['settings', 'identity', 'archive', 'changed', 'coverage_limit', 'read_failed']);
export const archiveCycleEvidence = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unavailable'), reason: backfillReason }),
  z.strictObject({ status: z.literal('verified'), searched: count.max(2500), candidates: count.max(2500),
    pairs: z.array(z.strictObject({ savedAt: timestamp, durationMs: timestamp.positive() })).max(2500) }),
]);
export const cycleBackfillRpc = {
  flowBackfillCycles: {
    input: endpoints.extend({ source: fastmailSource, apply: z.boolean().optional() })
      .refine(({ from, to }) => from < to && to <= Date.now() && to - from <= 7 * 86_400_000),
    output: z.strictObject({
      status: z.enum(['preview', 'saved', 'empty', 'no_range', 'unavailable']),
      reason: backfillReason.or(z.literal('busy')).or(z.literal('storage_unavailable')).optional(),
      requested: endpoints, eligible: endpoints.nullable(),
      lastCompleted: endpoints.extend({ checkedAt: timestamp }).nullable(),
      backfilledPairs: count, liveExactPairs: count, pollBoundedPairs: count,
      liveObservedMs: count, remainderGapMs: count,
      searched: count.optional(), candidates: count.optional(),
    }),
  },
};
const measure = z.strictObject({ count, coveredDays: z.number().nonnegative(), perDay: z.number().nonnegative() });
export const flowRpc = {
  flowRead: {
    input: endpoints.extend({ source: z.string().regex(/^(imported|fastmail:[A-Za-z0-9_-]{1,256})$/) })
      .refine(({ from, to }) => from < to),
    output: z.strictObject({
      selectedDays: z.number().positive(), arrivals: measure.nullable(),
      arrivalStatus: z.enum(['available', 'partial', 'unavailable', 'outside']),
      completed: completionMeasure.nullable(),
      archive: measure.nullable(), observedEntries: count, survivingEntries: count,
      observedDays: z.number().nonnegative(), survivingDays: z.number().nonnegative(),
      cycle: z.strictObject({ paired: count, exact: count, backfilled: count, lowerMs: z.number().nonnegative(), upperMs: z.number().nonnegative() }).nullable(),
      bins: z.array(endpoints.extend({ arrivals: count.nullable(), archive: count.nullable(), completed: count.nullable() })).max(32),
    }),
  },
};
export type Flow = z.infer<typeof flowRpc.flowRead.output>;

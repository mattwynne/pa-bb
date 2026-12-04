import { z } from 'zod';

const count = z.number().int().nonnegative();
const time = count.max(253402300799999);
const id = z.string().regex(/^[A-Za-z0-9_-]{1,255}$/);
const key = z.string().regex(/^[a-f0-9]{64}$/);
const role = z.enum(['archive', 'trash', 'unknown']);
const state = z.string().min(1).max(1024);
const maxMembers = 100_000;
const maxChanges = 250;
export const completionBounds = z.strictObject({ from: time, to: time });
export const completionCursor = z.strictObject({ archive: id, trash: id, state });
export const completionPoll = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('unavailable') }),
  z.strictObject({ status: z.literal('baseline'), cursor: completionCursor, startedAt: time,
    members: z.array(key).max(maxMembers) }),
  z.strictObject({ status: z.literal('observed'), cursor: completionCursor, previousState: state, startedAt: time, checkedAt: time,
    total: count.max(maxMembers), removed: z.array(key).max(maxChanges),
    added: z.array(z.strictObject({ key, role, savedAt: time.optional() })).max(maxChanges) }),
]);
export const completionSnapshot = z.strictObject({
  checkedAt: time, distinct: count.max(maxMembers), copies: count.max(maxMembers), usable: count.max(maxMembers),
  ambiguous: count.max(maxMembers), missing: count.max(maxMembers),
});
const unavailable = z.strictObject({ status: z.literal('unavailable'), reason: z.enum(['settings', 'identity', 'changed', 'coverage_limit', 'read_failed']) });
const historyEntry = z.tuple([key, time, role]);
export const completionHistory = z.discriminatedUnion('status', [
  unavailable,
  z.strictObject({ status: z.literal('verified'), ...completionSnapshot.shape, entries: z.array(historyEntry).max(maxMembers) }),
]);
export const completionHistoryStart = z.discriminatedUnion('status', [
  unavailable, z.strictObject({ status: z.literal('started'), job: z.uuid() }),
]);
export const completionHistoryPage = z.discriminatedUnion('status', [
  unavailable, z.strictObject({ status: z.literal('running') }),
  z.strictObject({ status: z.literal('page'), ...completionSnapshot.shape, total: count.max(maxMembers), offset: count.max(maxMembers),
    entries: z.array(historyEntry).max(1000) }),
]);
export const completionEvidence = z.strictObject({
  ...completionBounds.shape, ...completionSnapshot.shape, entries: count, earliest: time.nullable(), latest: time.nullable(),
});
const days = z.number().nonnegative();
export const completionMeasure = z.strictObject({
  count, coveredDays: days, perDay: days, archived: count, trashed: count, unattributed: count,
  observed: count, observedExact: count, observedDays: days, reconstructed: count, reconstructedDays: days,
  history: z.array(completionEvidence).max(16),
});

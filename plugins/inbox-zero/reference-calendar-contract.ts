import { z } from 'zod';
import { decisionRef, original } from './review-contract.ts';

const id = z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/);
const token = z.string().regex(/^[0-9a-f]{64}$/);
const query = z.string().trim().min(1).max(240).regex(/^[^\x00-\x1f\x7f]+$/);
const window = z.strictObject({ after: z.iso.datetime(), before: z.iso.datetime() })
  .refine(({ after, before }) => Date.parse(before) > Date.parse(after) && Date.parse(before) - Date.parse(after) <= 31 * 86400000);
export const calendarEvent = z.strictObject({
  eventId: id, calendarId: id, calendarName: query, title: query,
  start: z.iso.datetime({ local: true }), timeZone: z.string().min(1).max(128),
  duration: z.iso.duration(), attendeeCount: z.number().int().nonnegative().nullable(),
});
const localTime = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/).refine(value =>
  z.iso.datetime({ local: true }).safeParse(value.length === 16 ? value + ':00' : value).success);
export const noteTarget = z.strictObject({
  vaultId: z.string().min(1).max(1100).regex(/^[^\x00-\x1f\x7f]+$/), path: z.string().min(1).max(1024).regex(/\.md$/i), heading: id,
});
const targetEdit = noteTarget.extend({
  oldText: z.string().trim().min(1).max(2000).optional(),
  text: z.string().trim().min(1).max(2000),
});
export const calendarSearch = decisionRef.extend({ emailId: id, query, window });
const timedChange = calendarSearch.extend({ eventId: id, calendarId: id, proposedStart: localTime, note: targetEdit.optional() });
const referenceChange = decisionRef.extend({ emailId: id, note: targetEdit });
export const calendarPreviewInput = z.union([timedChange, referenceChange]);
const referenceDisplay = targetEdit.extend({
  sourceLinks: z.array(original).min(1).max(5),
});
export const calendarPreview = z.strictObject({
  ref: decisionRef, token, invitation: original, event: calendarEvent.optional(), proposedStart: localTime.optional(), note: referenceDisplay.optional(),
});
const referenceStatus = z.enum(['queued', 'pending', 'verified', 'changed', 'permanent', 'uncertain', 'not_requested']);
const calendarStatus = z.enum(['waiting', 'unchanged', 'different', 'verified', 'unavailable', 'not_requested']);
export const calendarReferenceEntry = z.strictObject({
  operationId: z.uuid(), preview: calendarPreview, referenceStatus,
  calendarStatus, resolvedRevision: z.number().int().positive().optional(), sourceChanged: z.literal(true).optional(), referenceDrift: z.literal(true).optional(), observed: calendarEvent.optional(), closed: z.literal(true).optional(), recoveryProof: token.optional(),
});
const pagination = z.strictObject({ offset: z.number().int().nonnegative(), decisionId: z.uuid().optional() });
const entries = z.strictObject({ entries: z.array(calendarReferenceEntry).max(25), nextOffset: z.number().int().nonnegative().nullable() });
export const calendarReferenceRpc = {
  calendarReferenceVaults: { input: z.null(), output: z.array(z.object({ vaultId: z.string().min(1).max(1100).regex(/^[^\x00-\x1f\x7f]+$/), name: z.string().max(1400).nullable() })).max(2000) },
  calendarReferenceFind: { input: calendarSearch,
    output: z.strictObject({ events: z.array(calendarEvent).max(25), incomplete: z.boolean() }) },
  calendarReferencePreview: { input: calendarPreviewInput, output: calendarPreview },
  calendarReferenceApprove: { input: z.union([timedChange.extend({ token }), referenceChange.extend({ token })]), output: calendarReferenceEntry },
  calendarReferenceList: { input: z.union([z.null(), pagination]), output: entries },
  calendarReferenceCheck: { input: z.strictObject({ operationId: z.uuid() }), output: calendarReferenceEntry },
  calendarReferenceResolveKept: { input: z.strictObject({ operationId: z.uuid() }), output: calendarReferenceEntry },
  calendarReferenceClose: { input: z.strictObject({ operationId: z.uuid(), recoveryProof: token }), output: calendarReferenceEntry },
};
export const calendarReferenceConfirmation = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('approve'), preview: calendarPreview }),
  z.strictObject({ kind: z.enum(['close', 'resolve_kept']), entry: calendarReferenceEntry }),
]);
export type CalendarPreview = z.infer<typeof calendarPreview>;
export type CalendarPreviewInput = z.infer<typeof calendarPreviewInput>;
export type CalendarReferenceEntry = z.infer<typeof calendarReferenceEntry>;
export type CalendarEvent = z.infer<typeof calendarEvent>;
export type CalendarSearch = z.infer<typeof calendarSearch>;
export type NoteTarget = z.infer<typeof noteTarget>;

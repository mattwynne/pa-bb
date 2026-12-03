import { z } from 'zod';
import { action, decisionRef, destination, original } from './review-contract.ts';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const operationId = z.uuid();
const item = z.strictObject({ operationId });
const validText = z.string().trim().min(1).max(500).regex(/^[^\x00-\x1f\x7f]+$/);
const dateTime = z.string().regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?$/);
const proposedReply = decisionRef.extend({
  emailId: id, target: destination, label: action, waitFor: validText.optional(), directReplySettles: z.literal(true).optional(),
});
export const replySource = original.extend({
  identity: digest, rfcId: z.string().min(1).max(998), correspondent: z.email().max(320), mailboxIds: z.array(id).max(128),
});
export const relatedReply = original.extend({ rfcId: z.string().min(1).max(998), copyKey: digest });
export const replyTrace = z.strictObject({
  drafts: z.array(relatedReply).max(10), sent: z.array(relatedReply).max(10),
  responses: z.array(relatedReply).max(10), incomplete: z.boolean(),
});
export const replyDraftBody = z.string().trim().min(1).max(10000).regex(/^[^\x00]+$/);
const start = item.extend({ draft: replyDraftBody.optional() });
const select = item.extend({ emailId: id });
const disposition = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('promise'), due: z.iso.date(), summary: validText }),
  z.strictObject({ kind: z.literal('confirmed_time'), time: dateTime, summary: validText }),
  z.strictObject({ kind: z.literal('fulfilled'), summary: validText }),
]);
const classify = select.extend({ disposition });
const status = z.enum(['queued', 'pending', 'verified', 'retryable', 'refused', 'uncertain']);
export const replyPreview = z.strictObject({
  proof: digest, original, recipient: z.email().max(320), label: action, target: destination, waitFor: validText.optional(), directReplySettles: z.literal(true).optional(),
});
export const replyEntry = z.strictObject({
  operationId, preview: replyPreview, started: z.boolean(), actionStatus: z.enum(['todo', 'in_progress', 'done']).nullable(),
  effectStatus: status.optional(), draftStatus: z.enum(['queued', 'pending', 'ready', 'uncertain', 'manual']).optional(),
  draft: relatedReply.optional(), sent: relatedReply.optional(), messages: replyTrace.optional(),
  waitingStatus: z.enum(['pending', 'open', 'promise', 'fulfilled', 'uncertain']).optional(),
  promise: z.strictObject({ date: z.iso.date(), summary: validText, email: original }).optional(),
  confirmedTime: z.strictObject({ time: dateTime, summary: validText, email: original, decisionId: z.uuid().optional(), revision: z.number().int().positive().optional(), mailboxIds: z.array(id).max(128).optional() }).optional(),
});
const replyPage = z.strictObject({ entries: z.array(replyEntry).max(25), nextOffset: z.number().int().nonnegative().nullable() });
const pagination = z.strictObject({ offset: z.number().int().nonnegative() });
export const replyRpc = {
  replyPreview: { input: proposedReply, output: replyPreview },
  replyCapture: { input: proposedReply.extend({ proof: digest }), output: replyEntry },
  replyStart: { input: start, output: replyEntry },
  replyList: { input: z.union([z.null(), pagination]), output: replyPage },
  replyCheck: { input: item, output: replyEntry },
  replyRetry: { input: item, output: replyEntry },
  replySelectSent: { input: select.extend({ copyKey: digest }), output: replyEntry },
  replyClassify: { input: classify.extend({ copyKey: digest }), output: replyEntry },
};
export const replySelection = select;
export const replyClassification = classify;
export const replyConfirmation = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('capture'), preview: replyPreview }),
  z.strictObject({ kind: z.literal('start'), entry: replyEntry, draft: replyDraftBody.optional() }),
  z.strictObject({ kind: z.literal('sent'), entry: replyEntry, email: relatedReply }),
  z.strictObject({ kind: z.literal('respond'), entry: replyEntry, email: relatedReply, disposition }),
]);
export type ReplyInput = z.infer<typeof proposedReply>;
export type ReplyEntry = z.infer<typeof replyEntry>;
export type ReplyPreview = z.infer<typeof replyPreview>;
export type ReplySource = z.infer<typeof replySource>;
export type ReplyCandidate = z.infer<typeof relatedReply>;
export type ReplyTrace = z.infer<typeof replyTrace>;
export type ReplyDisposition = z.infer<typeof disposition>;

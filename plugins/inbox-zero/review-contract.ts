import { z } from 'zod';

const mailId = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/);
const uuid = z.uuid();
export const order = z.enum(['oldest', 'newest']);
export const scope = z.strictObject({ accountId: mailId, mailboxId: mailId, order });
export const destination = z.strictObject({
  kind: z.enum(['area', 'project']), source: z.string().min(1).max(1100), id: z.string().min(1).max(1024),
});
export const original = z.object({
  id: mailId, receivedAt: z.iso.datetime({ offset: true }), subject: z.string().max(400),
  url: z.string().regex(/^https:\/\/app\.fastmail\.com\/mail\/Archive\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\?u=[a-f0-9]{8}$/).max(2048),
});
export const source = z.object({
  accountId: mailId, emailId: mailId, mailboxIds: z.array(mailId).max(128), identity: z.string().regex(/^[a-f0-9]{64}$/), version: z.string().regex(/^[a-f0-9]{64}$/),
});
export const folders = z.object({
  accountId: mailId, folders: z.array(z.object({ id: mailId, path: z.string(), inbox: z.boolean() })).max(2048),
});
export const evidence = source.extend({ messages: z.array(original.extend({ text: z.string().max(12000) })).min(1).max(5) });
export const action = z.string().trim().min(1).max(400).regex(/^[^\x00-\x1f\x7f]+$/);
const explanation = z.string().trim().min(1).max(1200);
const selectedSources = z.array(mailId).min(1).max(5);
export const finding = z.strictObject({
  summary: explanation, uncertainty: explanation.optional(), action: action.optional(), sourceIds: selectedSources,
});
const recoveryEntry = z.object({ operationId: uuid, kind: z.enum(['capture', 'archive']), label: z.string().max(1024) });
const unresolvedOutcome = z.enum(['queued', 'pending', 'uncertain', 'confirmed', 'retryable', 'permanent', 'retained']);
export const recoveryPreview = recoveryEntry.extend({
  evidence: z.string().regex(/^[a-f0-9]{64}$/),
  observed: z.enum(['confirmed', 'not_saved', 'action_present', 'action_absent', 'mailbox_state']),
  target: destination.optional(),
  removedMailboxIds: z.array(mailId).max(25).optional(),
  currentMailboxIds: z.array(mailId).max(128).optional(),
  originals: z.array(original).max(5),
});
export const proposal = finding.extend({
  id: uuid, revision: z.number().int().positive(), state: z.enum(['open', 'approved', 'settled']),
  originals: z.array(original).max(5),
  reviewNeeded: z.array(z.object({ original, mailboxIds: z.array(mailId).max(128) })).max(5).optional(),
  replyVerified: z.literal(true).optional(),
  calendarReferenceVerified: z.literal(true).optional(), keptAfterCalendar: z.literal(true).optional(), outcome: unresolvedOutcome.optional(), recoveryBlocked: z.literal(true).optional(),
});
export const reviewState = z.object({
  selected: scope.nullable(), offset: z.number(), batch: z.enum(['idle', 'loading', 'ready', 'unavailable', 'empty']),
  mail: z.array(z.object({
    emailId: mailId, original: original.optional(), threadId: z.string().optional(),
    scout: z.enum(['pending', 'running', 'complete', 'failed', 'unavailable']),
    subscriptionBlocked: z.literal(true).optional(),
    archive: z.enum([...unresolvedOutcome.options, 'skipped', 'changed']).optional(),
  })).max(5),
  decisions: z.array(proposal), recovery: z.array(recoveryEntry).max(8),
});
export const decisionRef = z.strictObject({ id: uuid, revision: z.number().int().positive() });
export const approval = decisionRef.extend({ target: destination, action });
export const outcome = z.enum(['confirmed', 'retryable', 'permanent', 'uncertain']);
export const archiveOutcome = z.enum([...outcome.options, 'skipped', 'changed']);
export const archivePlan = source.extend({ expectedMailboxIds: z.array(mailId).min(1).max(25), filing: z.enum(['review', 'standing']) });
export const standing = z.strictObject({ emailId: mailId, paths: z.array(z.string().min(1).max(512)).min(1).max(25), operationId: uuid });
export const manual = z.strictObject({ emailId: mailId, findings: z.array(finding).min(1).max(8) });
export const discovery = z.object({
  available: z.boolean(), scouting: z.boolean(), catalog: folders.optional(),
  targets: z.array(destination.extend({ title: z.string().max(1024) })),
  targetsComplete: z.boolean(),
});
export const reviewRpc = {
  reviewSetup: { input: z.null(), output: discovery },
  reviewState: { input: z.null(), output: reviewState },
  reviewStart: { input: scope, output: reviewState },
  reviewNext: { input: z.null(), output: reviewState },
  reviewRecheck: { input: z.null(), output: reviewState },
  reviewInspectRecovery: { input: z.strictObject({ operationId: uuid }), output: recoveryPreview },
  reviewCloseRecovery: { input: z.strictObject({ operationId: uuid, evidence: recoveryPreview.shape.evidence }), output: reviewState },
  reviewSourceStart: { input: decisionRef.extend({ emailId: mailId, mailboxId: mailId }), output: reviewState },
  reviewOpenThread: { input: z.strictObject({ emailId: mailId }), output: z.object({ threadId: z.string().nullable() }) },
  reviewRecord: { input: manual, output: reviewState },
  reviewApprove: { input: approval, output: reviewState },
  reviewDismiss: { input: decisionRef, output: reviewState },
  reviewSplit: { input: decisionRef.extend({ items: z.array(finding).min(2).max(8) }), output: reviewState },
};

export const confirmation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('capture'), decision: proposal, targetTitle: z.string(), action }),
  z.object({ kind: z.literal('dismiss'), decision: proposal }),
  z.object({ kind: z.literal('enable') }),
  z.object({ kind: z.literal('recovery'), preview: recoveryPreview }),
]);
export const scoutConsentText = 'Send the subjects, plain-text message bodies, receipt times and temporary source citations for each selected email and its bounded Fastmail conversation to Anthropic using the Claude Code login on this BB server.';

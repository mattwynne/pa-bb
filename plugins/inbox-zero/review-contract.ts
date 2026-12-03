import { z } from 'zod';
import { commandDraft } from './command-contract.ts';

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
export const isPaperworkFolder = (path: string, inboxPath?: string) => path === 'Paperwork' || Boolean(inboxPath && path === inboxPath + '/Paperwork');
export const coverage = z.object({ total: z.number().int().positive(), incomplete: z.boolean() });
export const evidence = source.extend({ messages: z.array(original.extend({ text: z.string().max(12000) })).max(100),
  coverage: coverage.optional(), sender: z.email().optional() });
export const action = z.string().trim().min(1).max(400).regex(/^[^\x00-\x1f\x7f]+$/);
const explanation = z.string().trim().min(1).max(1200);
const selectedSources = z.array(mailId).min(1).max(100);
export const subjectTerms = z.string().trim().min(1).max(160).regex(/^[^\x00-\x1f\x7f]+$/);
const shortHint = z.string().trim().min(1).max(240).regex(/^[^\x00-\x1f\x7f]+$/);
const localTimeHint = z.string().refine(value => /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value) &&
  z.iso.datetime({ local: true }).safeParse(value + ':00').success);
export const hints = z.strictObject({
  kind: z.enum(['one_off', 'existing_project', 'new_project', 'agenda', 'someday', 'defer', 'quick_done', 'news', 'calendar_reference']).optional(),
  relatedQuery: subjectTerms.optional(), projectTitle: shortHint.optional(), areaTitle: shortHint.optional(),
  grouping: z.strictObject({ subject: subjectTerms, purpose: z.enum(['signup', 'deadline', 'event', 'news']) }).optional(),
  existingAction: action.optional(), projectOutcome: shortHint.optional(),
  calendar: z.strictObject({ title: shortHint, originalDate: z.iso.date().optional(), proposedStart: localTimeHint, invitationSourceId: mailId.optional() }).optional(),
  reference: z.strictObject({ title: shortHint, heading: shortHint, text: explanation, previous: explanation.optional() }).optional(),
});
export const finding = z.strictObject({
  summary: explanation, uncertainty: explanation.optional(), action: action.optional(), sourceIds: selectedSources, hints: hints.optional(),
  commands: z.array(commandDraft).max(8).optional(),
  updates: uuid.optional(),
});
export const relatedCandidates = z.strictObject({
  matches: z.array(z.strictObject({ original, mailboxIds: z.array(mailId).max(128) })).max(10), incomplete: z.boolean(),
});
export const proactiveRelated = relatedCandidates.extend({ query: subjectTerms });
export const suggestedTarget = destination.extend({ title: shortHint, areas: z.array(shortHint).max(8).optional(),
  basis: z.enum(['correspondence', 'named_project', 'named_area', 'agenda', 'someday']) });
export const destinationScout = z.object({
  matches: z.array(suggestedTarget).max(8),
  incomplete: z.boolean(),
});
export const calendarSuggestion = z.object({
  emailId: mailId, from: z.iso.date(), to: z.iso.date(), incomplete: z.boolean(),
  events: z.array(z.object({ eventId: shortHint, calendarId: shortHint, calendarName: shortHint,
    title: shortHint, start: z.iso.datetime({ local: true }), timeZone: shortHint, duration: z.iso.duration(), attendeeCount: z.number().int().nonnegative().nullable(),
  })).max(25),
  note: z.object({ vaultId: z.string().min(1).max(1100).regex(/^[^\x00-\x1f\x7f]+$/), path: z.string().max(1024), heading: shortHint, oldText: explanation.optional(), text: explanation }).optional(),
});
const recoveryEntry = z.object({ operationId: uuid, kind: z.enum(['capture', 'archive', 'filing']), label: z.string().max(1024) });
const unresolvedOutcome = z.enum(['queued', 'pending', 'uncertain', 'confirmed', 'retryable', 'permanent', 'retained']);
export const recoveryPreview = recoveryEntry.extend({
  evidence: z.string().regex(/^[a-f0-9]{64}$/),
  observed: z.enum(['confirmed', 'not_saved', 'action_present', 'action_absent', 'mailbox_state']),
  target: destination.optional(),
  removedMailboxIds: z.array(mailId).max(25).optional(),
  currentMailboxIds: z.array(mailId).max(128).optional(),
  originals: z.array(original).max(100),
});
export const proposal = finding.extend({
  id: uuid, revision: z.number().int().positive(), state: z.enum(['open', 'approved', 'settled']),
  originals: z.array(original).max(100),
  changes: z.object({ previous: explanation, newOriginals: z.array(original).max(100) }).optional(),
  coverage: coverage.optional(),
  related: proactiveRelated.optional(), suggestedTarget: suggestedTarget.optional(), suggestedCalendar: calendarSuggestion.optional(), acknowledged: z.literal(true).optional(),
  destinationScout: destinationScout.optional(),
  previousCapture: destination.optional(),
  reviewNeeded: z.array(z.object({ original, mailboxIds: z.array(mailId).max(128) })).max(100).optional(),
  replyVerified: z.literal(true).optional(),
  calendarReferenceVerified: z.literal(true).optional(), keptAfterCalendar: z.literal(true).optional(), outcome: unresolvedOutcome.optional(), recoveryBlocked: z.literal(true).optional(),
});
const reviewMail = z.object({
  emailId: mailId, original: original.optional(), threadId: z.string().optional(),
  scout: z.enum(['pending', 'running', 'complete', 'failed', 'unavailable']),
  subscriptionBlocked: z.literal(true).optional(),
  archive: z.enum([...unresolvedOutcome.options, 'skipped', 'changed']).optional(),
  paperwork: z.enum([...unresolvedOutcome.options, 'skipped', 'changed']).optional(),
  commandReview: z.literal(true).optional(), coverage: coverage.optional(),
});
export const reviewState = z.object({
  selected: scope.nullable(), offset: z.number(), batch: z.enum(['idle', 'loading', 'ready', 'unavailable', 'empty']),
  legacyScope: scope.optional(),
  mail: z.array(reviewMail).max(5),
  decisions: z.array(proposal), recovery: z.array(recoveryEntry).max(8),
  navigation: z.object({
    current: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('finding'), id: uuid }),
      z.object({ kind: z.literal('subscription'), emailId: mailId }),
      z.object({ kind: z.literal('original'), mail: reviewMail }),
    ]).nullable(),
    scouting: z.boolean(), back: z.boolean(), next: z.boolean(),
    end: z.enum(['outstanding', 'clear', 'incomplete']).optional(),
  }).optional(),
});
export const decisionRef = z.strictObject({ id: uuid, revision: z.number().int().positive() });
export const projectOutcome = shortHint.refine(value => !value.startsWith('.') && !/[<>:"/\\|?*#\[\]]/.test(value) &&
  new TextEncoder().encode(value).length <= 252, 'Choose a valid project title.');
export const correction = z.strictObject({ line: z.number().int().positive().max(16000), version: z.string().regex(/^[a-f0-9]{64}$/), previous: z.string().min(1).max(2000) });
export const priorAction = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('verified'), target: destination, correction }),
  z.strictObject({ state: z.literal('ambiguous'), target: destination }),
]);
export const approval = decisionRef.extend({ target: destination, action, correction: correction.optional(), project: projectOutcome.optional(), additionalAction: z.literal(true).optional() })
  .refine(input => !((input.project || input.additionalAction) && input.correction) && (!input.project || input.target.kind === 'area'));
export const correctionOptions = z.object({ version: correction.shape.version,
  actions: z.array(z.object({ line: correction.shape.line, text: correction.shape.previous })).max(1000) });
export const outcome = z.enum(['confirmed', 'retryable', 'permanent', 'uncertain']);
export const archiveOutcome = z.enum([...outcome.options, 'skipped', 'changed']);
export const archivePlan = source.extend({ expectedMailboxIds: z.array(mailId).min(1).max(25), filing: z.enum(['review', 'standing', 'paperwork']), destMailboxId: mailId.optional() });
export const standing = z.strictObject({ emailId: mailId, paths: z.array(z.string().min(1).max(512)).min(1).max(25), operationId: uuid });
export const manual = z.strictObject({ emailId: mailId, findings: z.array(finding).min(1).max(8) });
export const discovery = z.object({
  available: z.boolean(), scouting: z.boolean(), catalog: folders.optional(),
  targets: z.array(destination.extend({ title: z.string().max(1024), status: z.enum(['active', 'someday']).optional() })),
  targetsComplete: z.boolean(),
});
export const reviewRpc = {
  reviewSetup: { input: z.null(), output: discovery },
  reviewState: { input: z.null(), output: reviewState },
  reviewStart: { input: scope, output: reviewState },
  reviewNext: { input: z.null(), output: reviewState },
  reviewBack: { input: z.null(), output: reviewState },
  reviewReturnOutstanding: { input: z.null(), output: reviewState },
  reviewRecheck: { input: z.null(), output: reviewState },
  reviewInspectRecovery: { input: z.strictObject({ operationId: uuid }), output: recoveryPreview },
  reviewCloseRecovery: { input: z.strictObject({ operationId: uuid, evidence: recoveryPreview.shape.evidence }), output: reviewState },
  reviewSourceStart: { input: decisionRef.extend({ emailId: mailId, mailboxId: mailId }), output: reviewState },
  reviewOpenThread: { input: z.strictObject({ emailId: mailId }), output: z.object({ threadId: z.string().nullable() }) },
  reviewRecord: { input: manual, output: reviewState },
  reviewApprove: { input: approval, output: reviewState },
  reviewPriorAction: { input: decisionRef, output: priorAction.nullable() },
  reviewCorrectionOptions: { input: destination, output: correctionOptions },
  reviewPaperworkPreview: { input: z.object({ emailId: mailId }), output: z.object({ original, from: z.string(), to: z.string(), proof: z.string().regex(/^[a-f0-9]{64}$/) }) },
  reviewPaperwork: { input: z.object({ emailId: mailId, proof: z.string().regex(/^[a-f0-9]{64}$/) }), output: reviewState },
  reviewDismiss: { input: decisionRef, output: reviewState },
  reviewSplit: { input: decisionRef.extend({ items: z.array(finding).min(2).max(8) }), output: reviewState },
};

export const confirmation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('capture'), decision: proposal, targetTitle: z.string(), action,
    correction: correction.optional(), project: projectOutcome.optional(), additionalAction: z.literal(true).optional() }),
  z.object({ kind: z.literal('dismiss'), decision: proposal }),
  z.object({ kind: z.literal('enable') }),
  z.object({ kind: z.literal('recovery'), preview: recoveryPreview }),
  z.object({ kind: z.literal('paperwork'), preview: reviewRpc.reviewPaperworkPreview.output }),
]);
export const scoutConsentText = 'Send the subjects, plain-text message bodies, receipt times and temporary source citations for each selected email and its bounded Fastmail conversation to Anthropic using the Claude Code login on this BB server.';

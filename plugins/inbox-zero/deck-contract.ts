import { z } from 'zod';

export const mailId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const id = z.uuid();
const fingerprint = z.hash('sha256');
const stepText = z.string().min(1).max(300).refine(text => text.trim().length > 0);
export const todo = z.object({
  content: stepText, status: z.enum(['pending', 'in_progress', 'completed']), activeForm: stepText.optional(),
});
const todos = z.array(todo).max(50);
export const checklist = z.object({ todos, pinned: z.boolean() });
export const progress = z.object({
  done: z.number().int().min(0).max(50), total: z.number().int().min(0).max(50), active: stepText.optional(),
}).refine(({ done, total, active }) => done <= total && (!active || done < total));
export const keyedProgress = z.record(z.string(), progress);
export const lessonText = z.string().trim().min(1).max(600);
export const lessonConsent = z.strictObject({ id, text: lessonText });
export const lessonProposal = z.object({ revision: id, text: lessonText.optional(), pending: z.boolean().optional() });
export const association = z.strictObject({
  source: z.string().min(1).max(1100), id: z.string().min(1).max(1024),
  kind: z.enum(['project', 'area']), title: z.string().min(1).max(400),
});
const associationTarget = association.pick({ kind: true, source: true, id: true });
const matchReason = z.string().trim().min(1).max(180);
const areaScope = z.array(association.shape.id).max(500).optional();
const shortlist = z.array(z.strictObject({ target: association, reason: matchReason })).max(5);
const matchFields = {
  inventoryRevision: z.string().min(1).max(80),
  evidenceIds: z.array(mailId).min(1).max(25),
};
export const topicMatch = z.discriminatedUnion('state', [
  z.strictObject({ ...matchFields, state: z.literal('matched'), target: associationTarget,
    applicableAreaIds: areaScope, correspondenceReview: id.optional(), reason: matchReason.optional() }),
  z.strictObject({ ...matchFields, state: z.literal('ambiguous'), applicableAreaIds: areaScope,
    alternatives: z.array(z.strictObject({ target: associationTarget, reason: matchReason })).min(2).max(5).optional() }),
  z.strictObject({ ...matchFields, state: z.enum(['no_clear_match', 'uncaptured']) }),
]);
export const planReady = z.strictObject({
  brief: z.string().trim().min(1).max(4000),
  excerpt: z.string().trim().min(1).max(600).optional(),
  refreshId: id.optional(),
  recheckKey: fingerprint.optional(),
  lesson: lessonText.optional(),
  topicMatch: topicMatch.optional(),
});
export const ownerAction = z.strictObject({
  reason: stepText, nextStep: stepText,
});
export type Todo = z.output<typeof todo>;
export type PlanReady = z.output<typeof planReady>;
export type OwnerAction = z.output<typeof ownerAction>;

export const catalog = z.object({ accountId: mailId, folders: z.array(z.object({
  id: mailId, path: z.string().min(1).max(512), inbox: z.boolean(),
})).max(2048) });
export const mailbox = z.strictObject({ accountId: mailId, mailboxId: mailId });
const url = z.string().max(2048).refine(value => {
  try {
    const parsed = new URL(value);
    return parsed.origin === 'https://app.fastmail.com' && parsed.pathname.startsWith('/mail/') && !parsed.username && !parsed.password;
  } catch { return false; }
}, 'Use a resolved Fastmail link.');
/** A Fastmail web link to one email. */
export const mailUrl = url;
// Reasons Fastmail gives when it cannot read a body as text. Standing rules use them; cards do not read bodies.
export const bodyUnavailable = z.enum(['no_visible_html', 'incomplete_html', 'body_fetch_limit', 'text_limit', 'body_parts_limit', 'no_readable_body']);
const message = z.object({
  id: mailId, subject: z.string().max(400), url, receivedAt: z.iso.datetime({ offset: true }), sender: z.email().optional(),
});
export const reviewMessage = message;
/** Card metadata. The quote comes from the preparing agent's excerpt. */
export const mailCard = z.object({ message, sender: z.email().optional() });
const recheckStatus = z.enum(['queued', 'working', 'recovered', 'failed']);
const attentionThread = z.discriminatedUnion('state', [
  z.object({ state: z.literal('open'), threadId: z.string() }),
  z.object({ state: z.literal('start') }),
]);
export const conversationStatus = z.enum(['found', 'screening', 'preparing', 'ready', 'applying', 'done', 'needs_you', 'blocked', 'moved']);
export const standingAction = z.enum(['archive', 'trash']);
const result = z.object({
  status: z.enum(['done', 'needs_you']), sentence: z.string().max(600),
  archiveState: z.enum(['confirmed', 'unconfirmed', 'partial', 'not_run', 'already_moved']).optional(),
  automatic: z.string().max(400).optional(),
  standingAction: standingAction.optional(),
  markedDoneAt: z.number().int().positive().optional(),
});
export const lanes = ['up_next', 'preparing', 'now', 'applying'] as const;
const count = z.number().int().nonnegative();
const reviewCounts = z.object({
  up_next: count, screening: count, preparing: count, now: count, applying: count, attention: count, later: count,
});
export const laneCounts = reviewCounts.partial({ screening: true, attention: true, later: true });
const folderCount = z.object({ at: z.number(), total: count });
const mailboxStatus = {
  folderCount: folderCount.nullable(),
  discovery: z.enum(['loading', 'retrying', 'verified']),
  activity: z.array(z.enum(['rules', 'discovering', 'screening', 'preparing', 'applying'])),
  reviewCounts, stageEmails: reviewCounts,
};
const pipeline = z.object({
  id, mailbox, folder: z.string(), enabled: z.boolean(), counts: laneCounts, total: z.number().int().nonnegative(),
  ...mailboxStatus,
});
export const mailboxList = z.object({ selected: id.nullable(), mailboxes: z.array(pipeline) });
export const mailboxSelection = z.strictObject({ sessionId: id });
export const skim = z.object({ sender: z.email().nullable(), receivedAt: message.shape.receivedAt });
export const emailDetail = message.extend({
  sender: z.email().nullable(), text: z.string(), partial: z.literal(true).optional(),
  attachments: z.array(z.object({ name: z.string().nullable() })).optional(),
});
const explanation = z.string().trim().min(1).max(600);
const topicFields = z.strictObject({
  topicId: id.optional(), title: z.string().trim().min(1).max(400),
  reason: explanation, evidenceIds: z.array(mailId).min(1).max(25),
  conversationIds: z.array(mailId).min(1).max(25).optional(),
  screening: z.strictObject({ handling: explanation, routing: explanation, responsible: explanation, remaining: explanation }),
  areaContext: z.string().trim().min(1).max(400).optional(),
  uncaptured: z.boolean().optional(),
  topicMatch: topicMatch.optional(),
});
export const topicClaim = z.union([
  topicFields.extend({ heading: explanation.describe('A concise headline with the news, advice or a helpful question for this Plan.') }),
  topicFields.extend({ question: explanation.describe('Legacy field for older workers. Use heading for new Plans.') }),
]);

const topic = z.object({
  id, title: z.string(), revision: id, association: association.optional(),
  shortlist: shortlist.optional(),
  associationState: z.enum(['automatic', 'owner', 'removed', 'unresolved', 'uncaptured', 'ambiguous', 'unavailable', 'no_clear_match']),
  areaContext: z.string().optional(),
});
export const fileScope = z.array(message);
const row = z.object({
  conversationId: mailId, subject: z.string().max(400), status: conversationStatus,
  lane: z.enum(lanes).nullable(),
  lesson: lessonProposal.optional(),
  archiveUncertain: z.literal(true).optional(),
  planId: mailId.optional(), later: z.literal(true).optional(),
  heading: z.string().optional(), question: z.string().optional(),
  topics: z.array(topic).optional(), relatedTopics: z.array(topic.extend({ reason: z.string() })).optional(),
  topicMemberships: z.array(z.object({ conversationId: mailId, revision: id, topics: z.array(topic) })).optional(),
  evidence: z.array(message).optional(), reason: z.string().optional(), screening: topicFields.shape.screening.optional(),
  completedWork: z.array(z.string()).optional(),
  previousApproval: z.object({ steps: z.array(z.string()), covered: z.array(z.object({ conversationId: mailId, emailIds: z.array(mailId) })) }).optional(),
  earlier: z.array(z.object({ brief: z.string(), steps: z.array(z.string()), outcome: z.string().optional() })).optional(),
  originals: z.array(z.object({ conversationId: mailId, messages: z.array(message) })).optional(),
  archiveScope: fileScope.optional(),
  archiveRemovals: z.array(z.object({ emailId: mailId, folders: z.array(z.string()) })).optional(),
  topicDispute: z.literal(true).optional(),
  editConflict: z.object({ kept: z.array(stepText), incoming: z.array(stepText) }).optional(),
  held: z.array(z.object({ emailId: mailId, plans: z.array(mailId), others: z.array(z.string()).optional() })).optional(),
  work: z.enum(['queued', 'running', 'archive']).optional(),
  attention: z.object({ reason: z.string(), nextStep: z.string(), thread: attentionThread }).optional(),
  chatArchive: z.enum(['checking', 'busy', 'dependent', 'unconfirmed', 'archived']).optional(),
  threadId: z.string().optional(), emailCount: z.number().int().nonnegative(),
  covered: z.array(z.object({ conversationId: mailId, emailIds: z.array(mailId) })).optional(),
  markDoneKey: z.hash('sha256').optional(),
  recheckKey: z.hash('sha256').optional(),
  recheck: z.object({ status: recheckStatus }).optional(),
  mail: mailCard.optional(), skim: skim.optional(), sourceUrl: url.optional(), revision: id.optional(),
  card: z.object({ brief: z.string(), excerpt: z.string().optional(), archive: z.boolean(),
    plan: z.discriminatedUnion('state', [
      z.object({ state: z.literal('available'), todos, fingerprints: z.object({ archive: fingerprint }),
        undoIndex: z.number().int().min(0).max(49).optional() }),
      z.object({ state: z.literal('unavailable') }),
    ]),
  }).optional(),
  progress: progress.optional(),
  planUnavailable: z.literal(true).optional(),
  planChange: z.object({ approved: z.array(stepText).max(50), current: z.array(stepText).max(50) }).optional(),
  refresh: z.discriminatedUnion('status', [
    z.object({ status: z.literal('working') }),
    z.object({ status: z.literal('failed'), message: z.string().max(300) }),
  ]).optional(),
  notice: z.string().max(300).optional(), detail: z.string().max(300).optional(), result: result.optional(),
  /** Opening this Ready card could not check its email in Fastmail. */
  freshness: z.literal('unverified').optional(),
});
export const automaticResult = z.object({
  emailId: mailId, subject: z.string().max(400), ruleTitle: z.string().max(400).optional(),
  action: standingAction.optional(), sender: z.email().optional(), url: url.optional(),
});
export function standingResultSentence({ action, ruleTitle }: z.infer<typeof automaticResult>) {
  return (action === 'trash' ? 'Trashed by ' : 'Archived by ') + (ruleTitle ?? 'a standing rule') + '.';
}
const view = z.object({
  revision: z.number(),
  learning: z.enum(['requested', 'unavailable', 'saved']).optional(),
  session: z.object({
    id, mailbox, folder: z.string(),
    emailCounts: laneCounts.optional(),
    parentThreadId: z.string().optional(),
    learningAvailable: z.boolean().optional(),
    current: mailId.nullable(),
    topicCatalog: z.array(topic).optional(),
    topicLinks: z.array(z.object({ sessionId: id, conversationId: mailId, topicId: id.optional(), folder: z.string(), title: z.string() })).optional(),
    observations: z.array(folderCount).optional(),
    reviewProgress: z.object({ total: z.number(), approved: z.number(), completed: z.number().optional(), newReady: z.number() }).optional(),
    recentOutcomes: z.array(z.object({ id, planId: mailId, title: z.string(), outcome: z.string(), preference: lessonText.optional() })).optional(),
    attentionCount: z.number().int().nonnegative(),
    counts: z.object({ total: z.number().int().nonnegative(), finished: z.number().int().nonnegative(),
      automatic: z.number().int().nonnegative(), moved: z.number().int().nonnegative(), complete: z.boolean() }),
    ...mailboxStatus,
    doneCount: z.number().int().nonnegative(),
    cleanup: z.object({ archives: z.array(automaticResult), trashes: z.array(automaticResult).optional(),
      archived: z.number().int().nonnegative(),
      ambiguous: z.number().int().nonnegative(), blocked: z.number().int().nonnegative(),
      uncertain: z.number().int().nonnegative(), issue: z.string().optional() }),
    conversations: z.array(row),
  }).nullable(),
});
export type View = z.output<typeof view>;
export const approval = z.strictObject({
  sessionId: id, conversationId: mailId, requestId: id, fingerprint, archive: z.boolean(),
  learn: z.boolean().optional(),
  lesson: lessonConsent.optional(),
});
export const skip = z.strictObject({ sessionId: id, conversationId: mailId });
export const reviseLesson = skip.extend({ fingerprint, revision: id, change: z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('request') }),
  z.strictObject({ action: z.literal('cancel') }),
  z.strictObject({ action: z.literal('propose'), text: lessonText }),
]) });
const stepIndex = z.number().int().min(0).max(49);
export const revisePlan = skip.extend({ fingerprint, change: z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('edit'), index: stepIndex, text: z.string().trim().min(1).max(300) }),
  z.strictObject({ action: z.literal('remove'), index: stepIndex }),
  z.strictObject({ action: z.literal('undo') }),
]) });
export const refresh = skip.extend({ revision: id });
export const recheck = skip.extend({ recheckKey: z.hash('sha256') });
const searchTerm = z.string().trim().min(1).max(256);
const searchCursor = z.object({ state: z.string().min(1).max(4096), offset: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });
export const reviewSearch = z.strictObject({
  filter: z.strictObject({ text: searchTerm.optional(), subject: searchTerm.optional(), from: searchTerm.optional(),
    to: searchTerm.optional() }).refine(value => Object.values(value).some(Boolean)),
  cursor: searchCursor.optional(),
});
export const reviewSearchPage = z.discriminatedUnion('status', [
  z.object({ status: z.literal('changed') }),
  z.object({ status: z.literal('page'), rows: z.array(z.object({
    emailId: mailId, conversationId: mailId, subject: message.shape.subject, receivedAt: message.shape.receivedAt,
    inFolder: z.boolean(), sender: z.email().nullable(), roles: z.array(z.enum(['inbox', 'archive', 'sent', 'drafts', 'trash', 'junk'])),
  })).max(25), next: searchCursor.nullable() }),
]);
export const groupSelection = z.strictObject({
  conversationIds: z.array(mailId).max(25),
  topic: topicClaim, independent: z.array(topicClaim).max(4).optional(),
  related: z.array(z.strictObject({ topicId: id, reason: explanation })).max(8).optional(),
});
export const regroup = z.strictObject({ action: z.enum(['add', 'split']), conversationId: mailId, revision: id });
const resultKey = z.hash('sha256');
/**
 * What happened to a Done entry's BB Thread. Waiting: Inbox Zero archives it once it is verifiably idle and no
 * other Plan depends on it. Checking: an archive was dispatched and is being read back. Unconfirmed: BB could not
 * confirm the archive, so the Thread stays visible and is not archived again automatically. Reopening, reopened and
 * reopen_unconfirmed follow the owner's Reopen; none of them is archived again automatically.
 */
export const doneThread = z.enum(['waiting', 'checking', 'archived', 'unconfirmed', 'reopening', 'reopened', 'reopen_unconfirmed']);
export const doneEntry = z.object({
  preference: lessonText.optional(),
  plan: z.object({ brief: z.string(), steps: z.array(stepText), archiveIds: z.array(mailId),
    removals: z.array(z.object({ emailId: mailId, mailboxIds: z.array(mailId) })).optional(),
  }).optional(),
  id, kind: z.enum(['plan', 'rule']), finishedAt: z.number().int().positive().nullable(),
  outcome: z.string().max(600), markedDone: z.literal(true).optional(),
  topic: z.string().max(400).optional(), heading: z.string().max(600).optional(), subject: z.string().max(400),
  senders: z.array(z.email()).max(1000),
  emails: z.array(z.object({ id: mailId, subject: message.shape.subject, url: url.optional() })).max(1000),
  ruleTitle: z.string().max(400).optional(), action: standingAction.optional(),
  conversationId: mailId.optional(), planId: mailId.optional(),
  threadId: z.string().min(1).max(256).optional(), thread: doneThread.optional(),
  reopenedAt: z.number().int().positive().optional(), upgraded: z.literal(true).optional(),
});
export type DoneEntry = z.output<typeof doneEntry>;
export const doneQuery = z.strictObject({
  sessionId: id, query: searchTerm.optional(),
  /** Continue with nextBefore from the previous page. */
  before: z.number().int().nonnegative().optional(),
});
export const donePage = z.object({
  entries: z.array(doneEntry).max(25), total: z.number().int().nonnegative(), nextBefore: z.number().int().nonnegative().nullable(),
});
export const doneReopen = z.strictObject({ sessionId: id, doneId: id });
const deckOpenOutput = z.object({ view, outcome: z.enum(['current', 'unverified', 'moved', 'requeued', 'keeps_changing', 'skipped']) });
export const deckRpc = {
  deckFolders: { input: z.null(), output: catalog },
  deckMailboxes: { input: z.null(), output: mailboxList },
  deckSelect: { input: mailboxSelection, output: view },
  deckRead: { input: mailboxSelection.nullable(), output: view },
  deckThreadReview: {
    input: z.strictObject({ threadId: z.string().min(1).max(256) }),
    output: z.object({ sessionId: id, conversationId: mailId, folder: z.string(), row,
      progress: view.shape.session.unwrap().shape.reviewProgress, learningAvailable: z.boolean(),
      synced: z.boolean() }).nullable(),
  },
  deckSyncChecklist: { input: skip.extend({ fingerprint }), output: z.object({ requested: z.literal(true) }) },
  deckStart: { input: mailbox, output: view },
  deckEmail: { input: refresh.extend({ emailId: mailId }), output: emailDetail },
  deckOpenTopic: {
    input: skip,
    output: deckOpenOutput,
  },
  deckApprove: { input: approval, output: view },
  deckResolveEdits: { input: refresh.extend({ choice: z.enum(['keep', 'use']) }), output: view },
  deckReviseLesson: { input: reviseLesson, output: view },
  deckRevisePlan: { input: revisePlan, output: view },
  deckSkip: { input: skip, output: view },
  deckReviewNext: { input: mailboxSelection, output: view },
  deckLater: { input: refresh, output: view },
  deckResume: { input: refresh, output: deckOpenOutput },
  deckRecheckAssociation: { input: mailboxSelection.extend({ topicId: id, revision: id }), output: view },
  deckAssociationOptions: { input: mailboxSelection.extend({ topicId: id, revision: id }),
    output: z.object({ choices: z.array(association), shortlist, unavailable: z.boolean() }) },
  deckAssociations: { input: mailboxSelection, output: z.array(association) },
  deckChangeAssociation: { input: mailboxSelection.extend({ topicId: id, revision: id,
    target: associationTarget.nullable() }), output: view },
  deckCorrectTopics: { input: mailboxSelection.extend({ conversationId: mailId, revision: id,
    topicIds: z.array(id).max(25), newTitle: topicFields.shape.title.optional() }), output: view },
  deckRefresh: { input: refresh, output: view },
  deckReconcileArchive: { input: skip, output: view },
  deckRecheck: { input: recheck, output: z.object({ status: recheckStatus, view }) },
  deckOpenThread: {
    input: skip,
    output: z.object({ view, outcome: z.enum(['opened', 'started', 'unconfirmed']), threadId: z.string().optional() }),
  },
  deckMarkDone: {
    input: skip.extend({ resultKey }),
    output: z.object({ view, outcome: z.literal('done') }),
  },
  deckDone: { input: doneQuery, output: donePage },
  deckReopen: {
    input: doneReopen,
    output: z.object({ outcome: z.enum(['opened', 'unconfirmed']), threadId: z.string().optional(), entry: doneEntry }),
  },
};

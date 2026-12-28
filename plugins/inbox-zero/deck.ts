import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { archiveReviews, returnRemainingMail, type ArchiveReview } from './archive-review.ts';
import type { z } from 'zod';
import type { approval, automaticResult, deckRpc, DoneEntry, doneQuery, doneReopen, laneCounts, mailbox, OwnerAction, PlanReady, progress, recheck, refresh, regroup, reviewSearch, reviewSearchPage, reviseLesson, revisePlan, skip, skim, Todo, View } from './deck-contract.ts';
import { standingResultSentence, groupSelection } from './deck-contract.ts';
import { archiveAction, checklistPrompt, matchesChecklist, ordinarySteps, proposedChecklist } from './review-checklist.ts';
import { approvedPrompt, preparePrompt } from './deck-prompts.ts';
import { pageSize, type conversation, type Discovery, type Membership, type page, type reviewMetadata } from './folder-review.ts';
import { isStandingAction, type CleanupTarget, type startupCleanup } from './startup-cleanup.ts';
import type { ConversationUpdate, MailSnapshot, MailTarget, reviewMail } from './review-mail.ts';
import { type Diagnose, ReviewCheckError, reviewCheck } from './review-diagnostics.ts';
import { exampleMatch, type ReadPlanExamples, type StoredPlanExample } from './coaching-evidence.ts';
import type { ThreadArchiveOutcome } from './thread-archive.ts';

import { matchingCandidateLimit, sameTarget } from './gtd-matching.ts';
import { savedMatches, type CorrespondenceReview, assessTopic, newTopic, normalizedTitle, resolveTopic, withHeading, type Claim, type Inventory, type Original, type Topic, type Topics } from './topics.ts';

type Mailbox = z.infer<typeof mailbox>;
type Status = NonNullable<View['session']>['conversations'][number]['status'];
type Row = NonNullable<View['session']>['conversations'][number];
type Result = NonNullable<NonNullable<View['session']>['conversations'][number]['result']>;
type ArchiveOutcome = ThreadArchiveOutcome;
type AttentionThread = NonNullable<Row['attention']>['thread'];
type Opened = Omit<z.output<typeof deckRpc.deckOpenThread.output>, 'view'>;
type Member = { conversationId: string; mailboxId?: string; folder?: string; providerConversationId?: string; emailIds: string[]; source?: MailSnapshot };
type Preparation = { source?: MailSnapshot; related?: Member[] };
type RefreshRequest = { id: string; requestedAt: number };
type ContextRefresh = (RefreshRequest & ({ status: 'queued' } |
  { status: 'sent'; preparation: Preparation; emailIds: string[] })) | { status: 'failed'; message: string };
type PreparationRecheck = { key: string } & (
  { status: 'queued' | 'recovered' | 'failed' } | { status: 'working'; dispatchedAt: number });
type Progress = z.output<typeof progress>;
type Approved = {
  requestId: string; fingerprint: string; archive: boolean; steps: string[];
  revised?: true;
  archiveTodo?: Todo;
  archiveIds: string[];
  removals?: { emailId: string; mailboxIds: string[] }[];
  planId: string; version: string;
  covered: ReturnType<typeof coverageOf>;
  learn?: true;
  learning?: { scope: string; epoch?: string; held: string[]; lesson?: { id: string; text: string } };
  dispatch: 'queued' | 'sending' | 'sent' | 'uncertain';
};
type Conversation = {
  conversationId: string; providerConversationId?: string; subject: string; emailIds: string[]; status: Status;
  planId?: string; later?: true;
  topicId?: string;
  topicOwner?: { sessionId: string; conversationId: string };
  topicDispute?: true;
  editConflict?: NonNullable<Conversation['ownerPlan']>;
  pendingTopicMembers?: Member[];
  topicUpdate?: true;
  claim?: Claim; evidence?: Original[]; originalsRead?: Original[];
  lesson?: { revision: string; text?: string; pending?: boolean; scope?: string; epoch?: string };
  archiveOnly?: true;
  archivePending?: { source: MailSnapshot['sources'][number]; requestId: string; mailboxId?: string; removeMailboxIds?: string[] };
  completedWork?: string[];
  archivedIds?: string[];
  startingIds?: string[]; screened?: number; moved?: number;
  threadId?: string; threadBinding?: string; prep?: 'pending' | 'sent'; prompts?: number; spawnUnconfirmed?: true;
  recheck?: PreparationRecheck; preparationNextStep?: string;
  originalLink?: { emailId: string; url: string };
  source?: MailSnapshot; related?: Member[]; coveredBy?: string; separate?: true;
  skim?: z.output<typeof skim>;
  preparationId?: string; groupChecked?: string; selected?: true;
  /** Prepared again because the conversation gained messages after approval. */
  newMail?: ConversationUpdate; requeues?: number;
  /** Automatic re-preparations because an email changed in place. Limited to requeueLimit; new mail is not counted. */
  changes?: number;
  refresh?: ContextRefresh;
  brief?: Pick<PlanReady, 'brief' | 'excerpt'>; revision?: string;
  ownerPlan?: { revision: string; todos: Todo[]; removed?: { index: number; todo: Todo } };
  todos?: Todo[]; checklistIssue?: 'unavailable' | 'invalid_response'; progress?: Progress;
  approved?: Approved;
  ownerAction?: OwnerAction; attention?: OwnerAction; awaitingInteraction?: true;
  archiveStarted?: true; archivedCount?: number; markDoneReceipt?: string;
  result?: Result; archiveThread?: true; notice?: string; detail?: string;
  chatArchive?: Exclude<ArchiveOutcome, 'unavailable'> | 'checking';
  /** Legacy: the owner removed this result from Outcomes before Done replaced it. */
  resultArchived?: true;
  /** The Done entry recorded when this Plan finished. */
  doneId?: string;
  finishChecklist?: true;
  /** The last open check of this revision could not read Fastmail. */
  checked?: { revision: string; status: 'unverified' };
};
type CleanupResult = z.infer<typeof automaticResult> & { resultArchived?: true; doneId?: string };
type Cleanup = { archived: number; archives: CleanupResult[]; trashes?: CleanupResult[];
  ambiguous: number; blocked: number; uncertain: number; issue?: string };
export const cleanupResults = ({ archives, trashes }: Cleanup) => [...archives, ...(trashes ?? [])];
type Next = { mailbox: Mailbox; folder: string; projectId: string; inbox: boolean };
export const deckVersion = 9;
export type Session = {
  version: typeof deckVersion; id: string; mailbox: Mailbox; folder: string; projectId: string; inbox: boolean;
  current?: string;
  parentThreadId?: string; discovery: Discovery & { slots: string[] }; cleanup: Cleanup;
  conversations: Conversation[];
  nextDiscoveryAt?: number;
  retired?: string[];
  archiveReviews?: ArchiveReview[];
  screenedEmailIds?: string[];
  separateConversations?: string[];
  topics: Topics;
  retiredPlans?: Earlier[];
  planVersions?: Record<string, PlanVersion>;
  reviewBatch?: string[];
  observations?: { at: number; total: number }[];
  folderCount?: { at: number; total: number };
  receipts?: Record<string, { conversationId: string; approval: Approved; example?: StoredPlanExample; learningSettled?: true }>;
  /** Finished Plans and standing-rule results, oldest first. Entries are only appended. */
  done?: DoneEntry[];
};
type Earlier = { planId: string; topicId: string; brief: string; steps: string[]; outcome?: string };
type PlanVersion = { planId: string; brief: string; steps: string[]; covered: ReturnType<typeof coverageOf>; archiveIds: string[] };
export type DeckState = { revision: number; session: Session | null };
/** idle is true only when BB reports the Thread's status as exactly idle. */
type ThreadState = { busy: boolean; pending: string[]; failed?: boolean; archived?: true; interaction?: boolean; idle?: boolean };
export type DeckPorts = {
  folder(mailbox: Mailbox): Promise<{ folder: string; projectId: string; inbox?: boolean }>;
  cleanup?: ReturnType<typeof startupCleanup>;
  page(mailbox: Mailbox, before: string, cursor: { state: string; offset: number } | undefined, signal: AbortSignal): Promise<z.output<typeof page>>;
  conversation(mailbox: Mailbox, before: string, conversationId: string, signal: AbortSignal): Promise<z.output<typeof conversation>>;
  membership(mailbox: Mailbox, emailIds: string[]): Promise<z.output<typeof reviewMetadata>['rows']>;
  skim?(mailbox: Mailbox, emailIds: string[]): Promise<z.output<typeof reviewMetadata>['rows']>;
  find(projectId: string, sessionId: string, conversationId: string): Promise<string | undefined>;
  parent(projectId: string, sessionId: string): Promise<string | undefined>;
  spawn(projectId: string, sessionId: string, conversationId: string, prompt: string, subject: string, parentThreadId?: string): Promise<string>;
  /** Unarchive a thread Review needs again. Resolves true when the thread is open. */
  reopen(threadId: string): Promise<boolean>;
  archive(threadId: string, sessionId: string, conversationId: string): Promise<ArchiveOutcome>;
  state(threadId: string): Promise<ThreadState>;
  matches(threadId: string, sessionId: string, conversationId: string, newBinding?: boolean): Promise<boolean>;
  send(threadId: string, prompt: string): Promise<void>;
  checklist(threadId: string): Promise<{ todos: Todo[]; pinned: boolean }>;
  progress(keys: string[]): Promise<Record<string, Progress>>;
  diagnose: Diagnose;
  learningScope?(sessionId: string, parent?: string): string | undefined;
  learningEpoch?(sessionId: string): string;
  planExamples?: ReadPlanExamples;
  inventory?(hints: { titles: string[]; indexLinks: boolean; review?: 'prepare' | 'verify' }): Promise<Inventory | undefined>;
  review: ReturnType<typeof reviewMail>;
};
export class DeckError extends Error {}
/** The Topic's email changed in Fastmail. Reading it again cannot succeed until Review settles the change. */
export class DeckChanged extends DeckError {}
/** BB RPC refusal code. The card offers no retry for a conflict. */
export const refusalCode = (error: unknown) => error instanceof DeckChanged ? 'conflict' as const : 'invalid' as const;
/** What opening a Ready Topic found in Fastmail. */
export type CheckOutcome = 'current' | 'unverified' | 'moved' | 'requeued' | 'keeps_changing' | 'skipped';
type Freshness = {
  sources: MailSnapshot['sources']; additions: Map<string, string[]>; update: ConversationUpdate;
  changed?: 'membership_changed' | 'source_changed'; departed: boolean;
};

const lookAhead = 5;
/** Review prepares a Topic again automatically at most this many times. */
export const requeueLimit = 3;
const recentCheck = 60_000;
export const changedNotice = 'This email changed. BB is updating the plan.';
export const keepsChanging = 'This email keeps changing in Fastmail.';
const refreshTimeout = 5 * 60_000;
const findThreadStep = 'Open this email’s conversation and check its status, then recheck preparation.';
const openStatuses: Status[] = ['found', 'screening', 'preparing', 'ready'];
const isOpen = (item: Conversation) => !item.later && !item.coveredBy && openStatuses.includes(item.status);
const providerId = (member: Member) => member.providerConversationId ?? member.conversationId;
const membersOf = (item: Member & { related?: Member[] }) => [item, ...(item.related ?? [])];
const memberKey = (session: Session, member: Member) => JSON.stringify([member.mailboxId ?? session.mailbox.mailboxId, providerId(member)]);
export const outstanding = (item: Conversation) => !item.coveredBy && !['done', 'moved'].includes(item.status);
export const ownsTopic = (item: Conversation) => outstanding(item) && !item.topicOwner && Boolean(item.topicId && item.planId);
const mergeOriginals = (a: Original[] = [], b: Original[] = []) =>
  [...new Map([...a, ...b].map(message => [message.id, message])).values()];

function mergeOwnerEdits(owner: Conversation, incoming: Conversation['ownerPlan']) {
  const conflict = owner.ownerPlan && incoming &&
    !isDeepStrictEqual({ ...owner.ownerPlan, revision: null }, { ...incoming, revision: null });
  owner.ownerPlan ??= incoming;
  if (conflict) {
    owner.topicDispute = true;
    owner.editConflict = incoming;
  }
  return conflict;
}

export function absorbTopic(ownerSession: Session, owner: Conversation, sourceSession: Session, source: Conversation) {
  const topicId = owner.topicId!;
  const topic = ownerSession.topics.topics.find(row => row.id === topicId);
  if (!topic) throw new DeckChanged('The owning Topic changed.');
  const accepted = Boolean(owner.approved || owner.archivePending || owner.archiveStarted || ['applying', 'needs_you'].includes(owner.status));
  const claimed = [...membersOf(owner), ...(owner.pendingTopicMembers ?? [])];
  const additions = membersOf(source).flatMap(member => {
    const mailboxId = member.mailboxId ?? sourceSession.mailbox.mailboxId;
    const known = new Set(claimed.filter(row => (row.mailboxId ?? ownerSession.mailbox.mailboxId) === mailboxId)
      .flatMap(row => row.emailIds));
    const ids = member.emailIds.filter(id => !known.has(id));
    return ids.length ? [{ ...member, emailIds: ids, mailboxId, folder: member.folder ?? sourceSession.folder }] : [];
  });
  for (const member of membersOf(source)) {
    const id = providerId(member);
    const local = sourceSession.topics.memberships[id];
    const prior = ownerSession.topics.memberships[id];
    if (!local?.topicIds.includes(topicId)) continue;
    ownerSession.topics.memberships[id] = {
      revision: randomUUID(), topicIds: [...new Set([...(prior?.topicIds ?? []).filter(id =>
        ownerSession.topics.topics.some(topic => topic.id === id)), topicId])],
      evidence: mergeOriginals(prior?.evidence, local.evidence), ...(prior?.corrected && { corrected: true }),
    };
  }
  if (source.completedWork)
    owner.completedWork = [...new Set([...(owner.completedWork ?? []), ...source.completedWork])];
  owner.evidence = mergeOriginals(owner.evidence, source.evidence);
  owner.originalsRead = mergeOriginals(owner.originalsRead, source.originalsRead);
  const conflict = mergeOwnerEdits(owner, source.ownerPlan);
  if (accepted) {
    owner.pendingTopicMembers = [...(owner.pendingTopicMembers ?? []), ...additions];
    owner.notice = 'New evidence is waiting for the approved work to settle.';
  } else if (additions.length || conflict || source.ownerPlan) {
    mergeTopicMembers(ownerSession, owner, additions);
    owner.revision = randomUUID();
    if (owner.lesson) owner.lesson = { ...owner.lesson, revision: randomUUID(), pending: false };
    owner.notice = conflict ? 'This Topic has conflicting owner edits. Resolve them before approving.' :
      'New evidence arrived for this Topic. Review the updated Plan.';
    if (owner.later) owner.topicUpdate = true;
    if (!owner.later && !conflict) {
      owner.status = 'preparing';
      owner.prep = 'pending';
      owner.prompts = 0;
      owner.newMail = {};
      delete owner.preparationId;
      delete owner.groupChecked;
      delete owner.refresh;
    }
  }
  source.coveredBy = owner.conversationId;
  source.topicOwner = { sessionId: ownerSession.id, conversationId: owner.conversationId };
  if (source.threadId && source.threadId !== owner.threadId) source.archiveThread = true;
  delete source.later;
}

function mergeTopicMembers(session: Session, owner: Conversation, additions: Member[]) {
  const bySource = new Map(membersOf(owner).map(member => [memberKey(session, member), member]));
  for (const member of additions) {
    const existing = bySource.get(memberKey(session, member));
    if (existing) {
      existing.emailIds = [...new Set([...existing.emailIds, ...member.emailIds])];
      if (!member.source || !existing.emailIds.every(id => existing.source?.sources.some(source => source.emailId === id)))
        delete existing.source;
    } else {
      (owner.related ??= []).push(member);
      bySource.set(memberKey(session, member), member);
    }
  }
}

export const coverageOf = (item: Member & { related?: Member[] }) =>
  membersOf(item).map(member => ({ conversationId: providerId(member), emailIds: member.emailIds }));
const emailCount = (item: Conversation) => new Set(membersOf(item).flatMap(member => member.emailIds)).size;
const pendingRecheck = (item: Conversation) =>
  item.recheck?.status === 'queued' || item.recheck?.status === 'working' ? item.recheck : undefined;
type Task = { controller: AbortController; done: Promise<void> };

function markDoneKey(item: Conversation) {
  const result = item.result;
  if (item.markDoneReceipt) return item.markDoneReceipt;
  if (item.archivePending) return;
  if (result?.automatic || (item.status !== 'needs_you' && item.status !== 'blocked' &&
      !(item.status === 'applying' && item.attention && !item.archiveStarted && !item.awaitingInteraction))) return;
  return createHash('sha256').update(JSON.stringify([
    item.threadId, item.emailIds, item.revision, item.approved?.requestId,
    item.attention, item.detail, result?.archiveState,
  ])).digest('hex');
}

function preparationRecheckKey(item: Conversation) {
  if (item.status !== 'blocked' || item.resultArchived || item.result || item.approved) return;
  return createHash('sha256').update(JSON.stringify([
    item.conversationId, item.emailIds, item.startingIds, item.threadId, item.prep, item.prompts,
    item.detail, item.recheck?.key,
  ])).digest('hex');
}

function resultControls(item: Conversation) {
  const markDone = item.status !== 'done' && !item.resultArchived ? markDoneKey(item) : undefined;
  return markDone ? { markDoneKey: markDone } : {};
}

function newMailNotice({ incomingSender, ownerReply }: ConversationUpdate, preparing: boolean) {
  const update = incomingSender ? `New email from ${incomingSender}.` :
    ownerReply ? 'You replied.' : 'This conversation changed.';
  return preparing ? update : `${update} Review the updated plan.`;
}

function attentionFor(item: Conversation, recheckKey: string | undefined): OwnerAction | undefined {
  if (item.attention) return item.attention;
  if (item.status !== 'blocked') return;
  return {
    reason: item.detail ?? 'Inbox Zero could not prepare a plan.',
    nextStep: item.preparationNextStep ?? (recheckKey ? 'Recheck preparation to try again.' : 'Open the email’s conversation.'),
  };
}

export function planSteps(todos: Todo[]) {
  return todos.map(todo => todo.content);
}

function fingerprint(sessionId: string, item: Conversation, planId: string, todos: Todo[], archiveIds: string[]) {
  return createHash('sha256').update(JSON.stringify([
    sessionId, item.conversationId, item.revision, coverageOf(item),
    membersOf(item).map(member => member.source?.sources), planSteps(todos), archiveIds.length > 0,
    ...(item.ownerPlan ? [item.ownerPlan.revision] : []),
    planId, archiveIds,
    ...(membersOf(item).some(member => member.mailboxId) ? [membersOf(item).map(member => [member.mailboxId, member.emailIds])] : []),
  ])).digest('hex');
}

export function planProgress(todos: Todo[]): Progress {
  const current = todos.find(todo => todo.status === 'in_progress');
  return { total: todos.length, done: todos.filter(todo => todo.status === 'completed').length,
    ...(current ? { active: current.activeForm ?? current.content } : {}) };
}

function laneFor(item: Conversation): Row['lane'] {
  if (item.later) return null;
  // Done Plans leave Activity. They are listed in Done.
  if (item.resultArchived || item.result?.automatic || item.status === 'moved' || item.status === 'done') return null;
  if (item.status === 'ready' && (!item.refresh || item.refresh.status === 'failed')) return 'now';
  if (item.status === 'found') return 'up_next';
  // A blocked preparation may retain an earlier approval after a card was invalidated.
  // The saved needs_you status is written by application and follow-up handling.
  if (item.status === 'applying' || item.status === 'needs_you') return 'applying';
  return 'preparing';
}

export function pipelineSummary(session: Session, checkingRules = false) {
  const counts: z.output<typeof laneCounts> = { up_next: 0, preparing: 0, now: 0, applying: 0 };
  const reviewCounts = { ...counts, screening: 0, attention: 0, later: 0 };
  const counted = new Set<string>();
  const stageEmails = { ...reviewCounts };
  const byStage = new Map<keyof typeof reviewCounts, Set<string>>();
  // Count work independently of unique email. Two independent Plans can share one email.
  for (const item of session.conversations) {
    if (!outstanding(item)) continue;
    const lane = laneFor(item);
    const stage = item.later ? 'later' : !lane ? null :
      item.attention || item.status === 'blocked' || item.status === 'needs_you' ? 'attention' :
      item.status === 'screening' ? 'screening' : lane;
    if (!stage) continue;
    reviewCounts[stage]++;
    // The meter assigns each email once. Each stage reports its own distinct
    // coverage, even when another Plan also needs that email.
    const covered = byStage.get(stage) ?? new Set<string>();
    byStage.set(stage, covered);
    for (const member of membersOf(item)) for (const id of member.emailIds) {
      covered.add(id);
      if (counted.has(id)) continue;
      counted.add(id);
      counts[stage] = (counts[stage] ?? 0) + 1;
    }
  }
  for (const [stage, emails] of byStage) stageEmails[stage] = emails.size;
  const discovery = session.discovery.loadingError ? 'retrying' as const :
    session.discovery.total === null ? 'loading' as const : 'verified' as const;
  const activity: NonNullable<View['session']>['activity'] = [];
  if (checkingRules) activity.push('rules');
  if (discovery === 'loading') activity.push('discovering');
  for (const stage of ['screening', 'preparing', 'applying'] as const)
    if (reviewCounts[stage]) activity.push(stage);
  const folderCount = session.folderCount ?? session.observations?.at(-1) ?? null;
  return { id: session.id, mailbox: session.mailbox, folder: session.folder, enabled: true as const,
    counts, total: counted.size, folderCount, discovery, activity, reviewCounts, stageEmails };
}

export function decisionDeck(store: { read(): DeckState; save(state: DeckState, topicsOnly?: true): void }, ports: DeckPorts,
  options: { discoveryInterval?: number;
    accountPeers?(session: Session): Session[];
    checkPeerPlans?(sessionId: string, mailbox: Mailbox, present: ReadonlySet<string>): Promise<void>;
    /** When an Outcome recorded before Done finished, if history knows. */
    finishedAt?(sessionId: string, conversationId: string): number | undefined } = {}) {
  let disposed = false;
  let working: Promise<void> | undefined;
  let scan: Task | undefined;
  let cleanupRun: Task | undefined;
  const screening = new Set<string>();
  let execution: Task | undefined;
  let retryScanAt = 0;
  let rules: { sessionId: string; loaded: Awaited<ReturnType<NonNullable<DeckPorts['cleanup']>['load']>> } | undefined;
  const launches = new Map<string, Promise<void>>();
  let parenting: { sessionId: string; done: Promise<string | undefined> } | undefined;
  const warnings = new Map<string, string>();
  const resultTasks = new Map<string, { done: Promise<void> }>();
  const threadTasks = new Map<string, Promise<unknown>>();
  const doneRetryAt = new Map<string, number>();
  let doneRun: Promise<void> | undefined;
  const opening = new Map<string, Promise<Opened>>();
  type SearchRow = Extract<z.output<typeof reviewSearchPage>, { status: 'page' }>['rows'][number];
  const searches = new Map<string, { id: string; results: Map<string, SearchRow>; read: Set<string>;
    evidence: Map<string, Original>; searched: boolean; inventoryRevision?: string; review?: CorrespondenceReview; topicId?: string }>();
  let inventory: Inventory | undefined;
  let nextInventoryAt = 0;
  let inventoryTask: Promise<void> | undefined;

  let topicCursor = 0;
  const automaticallyChecked = (topic: Topic) => !['removed', 'owner'].includes(topic.associationState);
  function topicOriginals(session: Session, topic: Topic, peers = options.accountPeers?.(session) ?? []) {
    const memberships = Object.entries(session.topics.memberships).filter(([, member]) => member.topicIds.includes(topic.id));
    if (memberships.some(([id, member]) => member.topicIds.length > 1 ||
        peers.some(peer => peer.topics.memberships[id]?.topicIds.some(other => other !== topic.id)))) topic.independent = true;
    return memberships.flatMap(([, member]) => member.evidence);
  }
  function saveTopicMetadata(sessionId: string, change: (graph: Topics, session: Session) => void) {
    const state = read();
    if (disposed || state.session?.id !== sessionId || !state.session.topics) return;
    const graph = state.session.topics;
    const before = structuredClone(graph.topics);
    change(graph, state.session);
    if (isDeepStrictEqual(before, graph.topics)) return;
    state.revision++;
    store.save(state, true);
  }

  async function readInventory(titles: string[], indexLinks: boolean, review?: 'prepare' | 'verify') {
    try { inventory = await ports.inventory?.({ titles, indexLinks, review }); }
    catch { inventory = undefined; ports.diagnose('topic_gtd_lookup', 'unavailable'); }
    return inventory;
  }

  function checkInventory(sessionId: string) {
    if (!ports.inventory || Date.now() < nextInventoryAt) return;
    if (inventoryTask) return inventoryTask;
    const topics = read().session?.topics?.topics.filter(automaticallyChecked);
    if (!topics?.length) return;
    nextInventoryAt = Date.now() + 60_000;
    const batch = Array.from({ length: Math.min(32, topics.length) }, () => topics[topicCursor++ % topics.length]!);
    inventoryTask = readInventory(batch.map(topic => topic.title), true).then(next => {
      // A cold index still filling in the background cannot overturn a saved decision.
      if (next?.complete && !next.linksComplete && !next.linksUnavailable) return;
      saveTopicMetadata(sessionId, (graph, session) => {
        const peers = options.accountPeers?.(session) ?? [];
        for (const prior of batch) {
          const topic = graph.topics.find(topic => topic.id === prior.id && topic.revision === prior.revision);
          if (topic && isDeepStrictEqual(topic.finding, prior.finding)) resolveTopic(topic, topicOriginals(session, topic, peers), next);
        }
      });
    }).catch(() => { inventory = undefined; ports.diagnose('topic_gtd_lookup', 'unavailable'); })
      .finally(() => { inventoryTask = undefined; });
    return inventoryTask;
  }
  function searchRun(threadId: string, id: string) {
    let run = searches.get(threadId);
    if (!run || run.id !== id) {
      run = { id, results: new Map(), read: new Set(), evidence: new Map(), searched: false };
      searches.set(threadId, run);
    }
    return run;
  }

  function runResultTask(conversationId: string, work: () => Promise<void>) {
    const done = Promise.resolve().then(work).finally(() => { resultTasks.delete(conversationId); });
    resultTasks.set(conversationId, { done });
    return done;
  }

  function read(): DeckState {
    const state = store.read();
    if (state.session && state.session.version !== deckVersion)
      throw new DeckError('Inbox Zero could not verify this Mailbox’s saved version.');
    return state;
  }
  const lookup = (session: Session, id: string) => session.conversations.find(item => item.conversationId === id);
  const matches = (threadId: string, sessionId: string, conversationId: string, newBinding?: boolean) => {
    const session = live(sessionId);
    const row = lookup(session, conversationId);
    const binding = row?.threadId === threadId ? row.threadBinding : undefined;
    return ports.matches(threadId, sessionId, binding ?? conversationId, newBinding);
  };
  const queue = (session: Session) => session.conversations.filter(isOpen);
  function windowOf(session: Session) {
    const open = queue(session);
    const limit = 1 + lookAhead;
    // Existing cards occupy slots wherever they appear in the queue.
    let available = limit - open.filter(item => item.status !== 'found').length;
    return open.filter(item => {
      if (item.status !== 'found') return true;
      if (available <= 0) return false;
      available--;
      return true;
    });
  }

  // One synchronous pass only. A later view, approval or archive checkpoint
  // must see any claims added or released in the meantime.
  function planClaims(session: Session, peers = options.accountPeers?.(session) ?? []) {
    type Claimant = { local: boolean; conversationId: string };
    const byEmail = new Map<string, Claimant[]>();
    for (const mailbox of [session, ...peers]) for (const row of mailbox.conversations) {
      if (!outstanding(row)) continue;
      const claim = { local: mailbox === session, conversationId: row.conversationId };
      for (const member of [...membersOf(row), ...(row.pendingTopicMembers ?? [])]) {
        for (const id of member.emailIds) {
          const claims = byEmail.get(id);
          if (!claims) byEmail.set(id, [claim]);
          // A single Plan can cover the same email in multiple folders.
          else if (claims.at(-1) !== claim) claims.push(claim);
        }
      }
    }
    const other = (item: Conversation) => (claim: Claimant) => !claim.local || claim.conversationId !== item.conversationId;
    const otherPlans = (item: Conversation, emailId: string) =>
      byEmail.get(emailId)?.filter(other(item)).map(claim => claim.conversationId) ?? [];
    const archiveScope = (item: Conversation) => [...new Set(membersOf(item).flatMap(member => member.emailIds))]
      .filter(id => !item.archivedIds?.includes(id) && !byEmail.get(id)?.some(other(item)));
    return { otherPlans, archiveScope };
  }
  function removals(session: Session, item: Conversation, emailIds: string[]) {
    return emailIds.map(emailId => ({ emailId, mailboxIds: [...new Set(membersOf(item)
      .filter(member => member.emailIds.includes(emailId)).map(member => member.mailboxId ?? session.mailbox.mailboxId))].sort() }));
  }
  function proposalFingerprint(session: Session, item: Conversation, todos: Todo[], archiveIds = planClaims(session).archiveScope(item)) {
    if (!item.planId) throw new DeckError('This work has no saved Plan.');
    return fingerprint(session.id, item, item.planId, todos, archiveIds);
  }
  function earlier(item: Conversation): Earlier | undefined {
    if (!item.planId || !item.topicId || !item.brief || (!item.approved && item.status !== 'done')) return;
    return { planId: item.planId, topicId: item.topicId, brief: item.brief.brief,
      steps: item.approved?.steps ?? [], ...(item.result && { outcome: item.result.sentence }) };
  }

  function eligible(_session: Session, item: Conversation): item is Conversation & { planId: string } {
    return Boolean(item.planId && item.topicId && item.claim && !item.topicDispute && !item.later && !item.coveredBy && item.status === 'ready');
  }
  const currentOf = (session: Session) => {
    const current = session.current ? lookup(session, session.current) : undefined;
    if (current && eligible(session, current)) return current.conversationId;
    return session.conversations.find(item => eligible(session, item))?.conversationId;
  };
  function update<T>(change: (state: DeckState) => T, state = read()) {
    // Keep the visible card when updating a session saved before Now was persisted.
    if (state.session) state.session.current ??= currentOf(state.session);
    const result = change(state);
    if (state.session) {
      const session = state.session;
      recordDone(session);
      session.current = currentOf(session);
      let claims: ReturnType<typeof planClaims> | undefined;
      for (const item of session.conversations) {
        const todos = item.ownerPlan?.todos ?? item.todos;
        if (!item.planId || item.status !== 'ready' || !item.revision || !item.brief || !todos) continue;
        claims ??= planClaims(session);
        const archiveIds = claims.archiveScope(item);
        const key = proposalFingerprint(session, item, todos, archiveIds);
        const versions = session.planVersions ??= {};
        versions[key] ??= { planId: item.planId, brief: item.brief.brief, steps: planSteps(todos),
          covered: coverageOf(item), archiveIds };
      }
    }
    state.revision++;
    store.save(state);
    return result;
  }
  function live(sessionId: string) {
    const session = read().session;
    if (!session || session.id !== sessionId) throw new DeckError('The Mailbox changed. Read it again.');
    return session;
  }
  function edit<T>(sessionId: string, conversationId: string, change: (item: Conversation, session: Session) => T) {
    return update(state => {
      const session = state.session;
      const item = session?.id === sessionId ? lookup(session, conversationId) : undefined;
      if (!session || !item) throw new DeckError('The Mailbox changed. Read it again.');
      return change(item, session);
    });
  }

  function flag(item: Conversation) {
    const lane = laneFor(item);
    const recheckKey = preparationRecheckKey(item);
    const found = lane ? attentionFor(item, recheckKey) : undefined;
    const thread: AttentionThread = item.threadId ? { state: 'open', threadId: item.threadId } : { state: 'start' };
    return { lane, recheckKey, attention: found ? { ...found, thread } : undefined };
  }

  function currentLesson(session: Session, item: Conversation) {
    const lesson = item.lesson;
    const scope = ports.learningScope?.(session.id, session.parentThreadId);
    if (scope && lesson?.scope === scope && lesson.epoch === ports.learningEpoch?.(session.id)) return lesson;
    return { revision: lesson?.revision ?? item.revision! };
  }

  const summary = (session: Session) => pipelineSummary(session, Boolean(ports.cleanup && rules?.sessionId !== session.id));

  function view(): View {
    const { revision, session } = read();
    if (!session) return { revision, session: null };
    const visible = session.conversations.filter(item => !item.coveredBy);
    const peers = session.conversations.length ? options.accountPeers?.(session) ?? [] : [];
    const claims = planClaims(session, peers);
    const topicLinks = session.conversations.flatMap(item => {
      const owner = item.topicOwner;
      if (!owner || owner.sessionId === session.id) return [];
      const peer = peers.find(peer => peer.id === owner.sessionId);
      const target = peer?.conversations.find(row => row.conversationId === owner.conversationId && outstanding(row));
      if (!peer || !target) return [];
      return [{ ...owner, topicId: target.topicId, folder: peer.folder, title: target.claim?.title ?? target.subject }];
    });
    const reviewable = visible.filter(item => !item.result?.automatic);
    const { counts: emailCounts, activity, reviewCounts, stageEmails, folderCount, discovery } = summary(session);
    const current = currentOf(session);
    const earlierByTopic = new Map<string | undefined, Earlier[]>();
    for (const decision of [...(session.retiredPlans ?? []), ...visible.flatMap(row => earlier(row) ?? [])]) {
      const history = earlierByTopic.get(decision.topicId);
      if (history) history.push(decision);
      else earlierByTopic.set(decision.topicId, [decision]);
    }
    const approvals = new Map<string | undefined, Approved>(
      Object.values(session.receipts ?? {}).map(({ approval }) => [approval.planId, approval]));
    const conversations: Row[] = visible.map(item => {
      const { lane, recheckKey, attention } = flag(item);
      const enrich = (message: Original) => {
        const sender = item.originalsRead?.find(row => row.id === message.id)?.sender;
        return sender ? { ...message, sender } : message;
      };
      const originals = membersOf(item).flatMap(member => member.source ?
        [{ conversationId: providerId(member), messages: (member.source.messages ?? [member.source.mail.message]).map(enrich) }] : []);
      const sourceMessages = originals.flatMap(member => member.messages);
      const archiveIds = item.planId ? claims.archiveScope(item) : [];
      const graph = session.topics;
      const memberships = coverageOf(item).flatMap(({ conversationId }) => {
        const membership = graph?.memberships[conversationId];
        return membership ? [{ conversationId, revision: membership.revision,
          topics: graph!.topics.filter(topic => membership.topicIds.includes(topic.id)) }] : [];
      });
      const topics = graph?.topics.filter(topic => topic.id === item.topicId ||
        memberships.some(membership => membership.topics.some(other => other.id === topic.id)))
        .sort((a, b) => Number(b.id === item.topicId) - Number(a.id === item.topicId));
      const decisions = (earlierByTopic.get(item.topicId) ?? []).filter(row => row.planId !== item.planId).slice(-10)
        .map(row => ({ ...row, steps: [...row.steps] }));
      const previous = item.status === 'ready' ? approvals.get(item.planId) : undefined;
      const work = item.status === 'applying' && !attention ? item.archiveStarted ? 'archive' :
        item.approved?.dispatch === 'queued' ? 'queued' : 'running' : undefined;
      const steps = item.todos && planSteps(item.todos);
      const drift = item.approved && steps && !isDeepStrictEqual(item.approved.steps, steps);
      const proposal = item.ownerPlan?.todos ?? (item.checklistIssue ? undefined : item.todos);
      const mail = membersOf(item).find(member => member.source)?.source?.mail;
      const heading = item.claim && withHeading(item.claim).heading;
      return {
        conversationId: item.conversationId, subject: item.subject, status: lane === 'applying' && !attention ? 'applying' : item.status,
        emailCount: emailCount(item), ...(item.related?.length || item.providerConversationId ? { covered: coverageOf(item) } : {}),
        lane, ...(item.completedWork && { completedWork: item.completedWork }),
        ...(previous && { previousApproval: { steps: previous.steps, covered: previous.covered } }),
        ...(item.planId && { planId: item.planId }),
        ...(item.revision && { lesson: currentLesson(session, item) }),
        // Keep the alias for clients still displaying the previous row format.
        ...(item.claim && { heading, question: heading, reason: item.claim.reason, screening: item.claim.screening }),
          ...(topics && { topics }), topicMemberships: memberships,
          ...(graph && { relatedTopics: graph.related.flatMap(relation => {
            const other = relation.from === item.topicId ? relation.to : relation.to === item.topicId ? relation.from : undefined;
            const topic = graph?.topics.find(entry => entry.id === other);
            return topic ? [{ ...topic, reason: relation.reason }] : [];
          }) }),
          ...(item.evidence && { evidence: item.evidence }), earlier: decisions,
          originals,
          ...(item.topicDispute && { topicDispute: true as const }),
          ...(item.editConflict && item.ownerPlan && { editConflict: {
            kept: planSteps(item.ownerPlan.todos), incoming: planSteps(item.editConflict.todos),
          } }),
          archiveScope: [...new Map(sourceMessages.filter(message => (item.approved?.archiveIds ?? archiveIds).includes(message.id))
            .map(message => [message.id, message])).values()],
          archiveRemovals: (item.approved?.removals ?? removals(session, item, item.approved?.archiveIds ?? archiveIds)).map(removal => ({
            emailId: removal.emailId, folders: removal.mailboxIds.map(id => id === session.mailbox.mailboxId ? session.folder :
              membersOf(item).find(member => member.mailboxId === id)?.folder ?? id),
          })),
          held: [...new Set(coverageOf(item).flatMap(member => member.emailIds))].flatMap(id => {
            const plans = claims.otherPlans(item, id);
            return plans.length ? [{ emailId: id, plans }] : [];
          }), ...(item.later ? { later: item.later } : {}), ...(item.skim ? { skim: item.skim } : {}), ...(work ? { work } : {}), ...(attention ? { attention } : {}),
        ...(item.chatArchive ? { chatArchive: item.chatArchive } : {}),
        ...(item.threadId ? { threadId: item.threadId } : {}),
        ...(mail ? { mail } :
          item.originalLink && item.originalLink.emailId === item.emailIds.at(-1) ? { sourceUrl: item.originalLink.url } : {}),
        ...(item.revision ? { revision: item.revision } : {}),
        ...(item.archivePending && item.status === 'needs_you' && { archiveUncertain: true as const }),
        ...(item.brief && item.planId && item.status === 'ready' ? { card: {
          brief: item.brief.brief, ...(item.brief.excerpt ? { excerpt: item.brief.excerpt } : {}), archive: archiveIds.length > 0,
          plan: !item.topicId || item.topicDispute || !item.claim || !proposal || archiveIds.some(id => !sourceMessages.some(message => message.id === id)) ? { state: 'unavailable' as const } : {
            state: 'available' as const, todos: proposal,
            fingerprints: { archive: proposalFingerprint(session, item, proposal, archiveIds) },
            ...(item.ownerPlan?.removed && { undoIndex: item.ownerPlan.removed.index }),
          },
        } } : {}),
        ...(item.progress ? { progress: item.progress } : {}),
        ...(item.checklistIssue && !(item.ownerPlan && item.status === 'ready') ? { planUnavailable: true as const } : {}),
        ...(drift && item.status === 'applying' ? { planChange: { approved: item.approved!.steps, current: steps } } : {}),
        ...(item.refresh ? { refresh: item.refresh.status === 'failed' ? item.refresh : { status: 'working' as const } } : {}),
        ...resultControls(item),
        ...(recheckKey ? { recheckKey } : {}),
        ...(item.recheck ? { recheck: { status: item.recheck.status } } : {}),
        ...(item.notice ? { notice: item.notice } : {}),
        ...(item.status === 'ready' && item.checked && item.checked.revision === item.revision ? { freshness: item.checked.status } : {}),
        ...(item.detail ? { detail: item.detail } : {}),
        ...(item.result ? { result: item.result } : {}),
      };
    });
    const { total } = session.discovery;
    const cleanupRows = (rows: CleanupResult[]) => rows.map(({ resultArchived: _archived, doneId: _done, ...row }) => row);
    return { revision, session: {
      id: session.id, mailbox: session.mailbox, folder: session.folder,
      emailCounts, reviewCounts, stageEmails, folderCount,
      ...(session.parentThreadId ? { parentThreadId: session.parentThreadId } : {}),
      learningAvailable: Boolean(ports.learningScope?.(session.id, session.parentThreadId)),
      current: current ?? null,
      ...(session.topics && { topicCatalog: session.topics.topics }),
      ...(session.observations && { observations: session.observations }),
      ...(session.reviewBatch ? { reviewProgress: { total: session.reviewBatch.length,
        approved: new Set(Object.values(session.receipts ?? {}).map(receipt => receipt.approval.planId)
          .filter(id => session.reviewBatch!.includes(id))).size,
        completed: new Set((session.done ?? []).filter(entry => !entry.markedDone && entry.planId &&
          session.reviewBatch!.includes(entry.planId)).map(entry => entry.planId)).size,
        newReady: visible.filter(item => eligible(session, item) && !session.reviewBatch!.includes(item.planId)).length,
      } } : {}),
      recentOutcomes: (session.done ?? []).filter(entry => entry.planId).slice(-5).reverse().map(entry => ({
        id: entry.id, planId: entry.planId!, title: entry.heading ?? entry.topic ?? entry.subject,
        outcome: entry.outcome, ...(entry.preference && { preference: entry.preference }),
      })),
      attentionCount: conversations.filter(row => row.attention).length,
      doneCount: session.done?.length ?? 0,
      counts: {
        total: reviewable.length, finished: reviewable.filter(item => !isOpen(item) && item.status !== 'applying').length,
        automatic: session.conversations.filter(item => item.result?.automatic).length,
        moved: reviewable.filter(item => item.status === 'moved').length, complete: total !== null,
      },
      discovery,
      activity, cleanup: { ...session.cleanup, archives: cleanupRows(session.cleanup.archives),
        ...(session.cleanup.trashes ? { trashes: cleanupRows(session.cleanup.trashes) } : {}) },
      conversations,
      topicLinks: [...new Map(topicLinks.map(link => [link.sessionId + '/' + link.conversationId, link])).values()],
    } };
  }

  const target = (session: Session, item: Member, emailIds = item.emailIds): MailTarget => ({
    accountId: session.mailbox.accountId, mailboxId: item.mailboxId ?? session.mailbox.mailboxId, conversationId: providerId(item),
    emailIds, anchorId: emailIds.at(-1)!,
  });
  function reprepare(item: Conversation, notice: string) {
    item.status = 'preparing';
    item.prep = 'pending';
    item.notice = notice;
    if (item.lesson) item.lesson = { ...item.lesson, revision: randomUUID(), pending: false };
    for (const key of ['source', 'brief', 'revision', 'todos', 'ownerPlan', 'progress', 'checklistIssue', 'refresh', 'preparationId', 'checked'] as const) delete item[key];
  }
  /** Automatic re-preparation stopped. The owner checks the email and rechecks preparation. */
  function stopRequeue(item: Conversation) {
    item.status = 'blocked';
    item.detail = keepsChanging;
    item.preparationNextStep = 'Check the email in Fastmail, then recheck preparation.';
    for (const key of ['notice', 'refresh', 'checked', 'approved', 'ownerAction', 'attention', 'awaitingInteraction'] as const) delete item[key];
  }
  const folderName = (session: Session) => session.folder.split('/').at(-1) || session.folder;
  function applyMembership(item: Conversation, emailIds: string[], countMoved = true) {
    // A partially reduced queue entry still needs the normal conversation read before screening.
    if (item.status !== 'found' || !emailIds.length) item.startingIds ??= item.emailIds;
    if (countMoved) item.moved = (item.moved ?? 0) + item.emailIds.length - emailIds.length;
    if (!isDeepStrictEqual(item.emailIds, emailIds)) delete item.originalLink;
    item.emailIds = emailIds;
    if (!emailIds.length && !item.related?.some(member => member.emailIds.length)) {
      item.status = 'moved';
      if (item.threadId) item.archiveThread = true;
      for (const key of ['notice', 'refresh'] as const) delete item[key];
    }
  }
  function diagnose(session: Session, item: Conversation, stage: string, reason: string, outcome: 'blocked' | 'uncertain', emailId = item.emailIds[0]) {
    const key = session.id + ':' + item.conversationId;
    if (!emailId || warnings.get(key) === stage + '/' + reason) return;
    warnings.set(key, stage + '/' + reason);
    ports.diagnose('prepare_' + stage, reason, { sessionId: session.id, emailId, outcome });
  }

  function newSession(next: Next): Session {
    searches.clear();
    return { version: deckVersion, id: randomUUID(), mailbox: next.mailbox, folder: next.folder, projectId: next.projectId, inbox: next.inbox,
      conversations: [], archiveReviews: [], topics: { topics: [], memberships: {}, related: [] },
      discovery: { before: new Date().toISOString(), total: null, slots: [] },
      cleanup: { archived: 0, archives: [], ambiguous: 0, blocked: 0, uncertain: 0 } };
  }

  function halt() {
    scan?.controller.abort();
    cleanupRun?.controller.abort();
  }

  async function start(input: Mailbox) {
    const previous = read().session;
    if (previous) {
      if (!isDeepStrictEqual(previous.mailbox, input)) throw new DeckError('Choose the other Mailbox in Mailboxes.');
      return view();
    }
    const { folder, projectId, inbox } = await ports.folder(input);
    if (disposed) throw new DeckError('Inbox Zero is reloading. Open Review again.');
    update(state => { state.session = newSession({ mailbox: input, folder, projectId, inbox: inbox === true }); });
    wake();
    return view();
  }

  function savePlan(item: Conversation, todos: Todo[] | undefined, issue?: Conversation['checklistIssue'], keyed?: Progress) {
    item.todos = todos;
    const summary = todos && planProgress(todos);
    item.progress = isDeepStrictEqual(keyed, summary) ? keyed : summary;
    item.checklistIssue = issue;
  }

  async function readChecklist(threadId: string) {
    try {
      const { todos: raw, pinned } = await ports.checklist(threadId);
      return { todos: ordinarySteps(raw), raw, pinned };
    }
    catch (error) {
      const issue = checklistFailure(error);
      return { issue } as const;
    }
  }

  async function revise(input: z.output<typeof revisePlan>) {
    const { sessionId, conversationId, change } = input;
    const changed = () => {
      ports.diagnose('plan_revision', 'fingerprint_mismatch');
      return new DeckError('The plan changed. Review the current steps before editing.');
    };
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    const editable = (session: Session, item: Conversation) => !disposed && eligible(session, item) && !item.refresh;
    if (!item?.threadId || !item.brief || !editable(session, item)) throw changed();
    if (!await matches(item.threadId, sessionId, conversationId))
      throw new DeckError('The email’s BB conversation could not be verified.');
    const observed = item.ownerPlan ?? await readPlan(item.threadId);
    if (!observed.todos) {
      observeChecklist(sessionId, item, observed);
      throw new DeckError('The plan is unavailable. Check Checklist in BB and try again.');
    }
    if (proposalFingerprint(session, item, observed.todos) !== input.fingerprint) {
      if (!item.ownerPlan) observeChecklist(sessionId, item, observed);
      throw changed();
    }
    const proposedTodos = observed.todos;
    edit(sessionId, conversationId, (current, session) => {
      if (!editable(session, current) || current.revision !== item.revision ||
          proposalFingerprint(session, current, proposedTodos) !== input.fingerprint) throw changed();
      const todos = [...proposedTodos];
      let removed = current.ownerPlan?.removed;
      if (change.action === 'undo') {
        if (!removed) throw changed();
        todos.splice(removed.index, 0, removed.todo);
        removed = undefined;
      } else {
        const todo = todos[change.index];
        if (!todo) throw changed();
        if (change.action === 'remove') {
          todos.splice(change.index, 1);
          removed = { index: change.index, todo };
        } else {
          todos[change.index] = todo.content === change.text ? todo : { content: change.text, status: 'pending' };
        }
      }
      current.ownerPlan = { revision: randomUUID(), todos, removed };
    });
    return view();
  }

  async function changeLesson(input: z.output<typeof reviseLesson>, callingThread?: string) {
    const { sessionId, conversationId, change } = input;
    const updated = edit(sessionId, conversationId, (item, session) => {
      const todos = item.ownerPlan?.todos ?? item.todos;
      if (!eligible(session, item) || item.refresh || !todos || !item.threadId ||
          input.revision !== (item.lesson?.revision ?? item.revision) ||
          input.fingerprint !== proposalFingerprint(session, item, todos) ||
          callingThread && callingThread !== item.threadId)
        throw new DeckChanged('The Plan or proposed wording changed. Look again.');
      const scope = ports.learningScope?.(session.id, session.parentThreadId);
      if (change.action !== 'cancel' && !scope) throw new DeckError('Mailbox coaching is unavailable.');
      const epoch = ports.learningEpoch?.(session.id);
      if (change.action === 'propose' && item.lesson?.pending &&
          (item.lesson.scope !== scope || item.lesson.epoch !== epoch))
        throw new DeckChanged('The Mailbox changed while this wording was being prepared.');
      item.lesson = { revision: randomUUID(), ...(change.action === 'propose' &&
        { text: change.text, scope, epoch }),
        ...(change.action === 'request' && { pending: true, scope, epoch }) };
      return { threadId: item.threadId, revision: item.lesson.revision };
    });
    if (change.action === 'request') {
      const prompt = 'Propose exact wording for a recommendations-only preference for this Plan and Mailbox. Include its scope and exceptions. No effects are authorized. ' +
        'Use inbox_review_revise_lesson with action propose, the current Plan fingerprint and this exact lesson revision: ' + updated.revision +
        '. If the revision is rejected, leave the current proposal alone.';
      try { await ports.send(updated.threadId, prompt); }
      catch { ports.diagnose('lesson_request', 'unconfirmed'); }
    }
    return view();
  }

  async function approve(input: z.output<typeof approval>, callingThread?: string, requirePinned = false) {
    const { sessionId, conversationId, requestId, archive } = input;
    // Settle an open check first. A Topic it moves or prepares again is no longer eligible.
    await checks.get(sessionId + '/' + conversationId)?.catch(() => {});
    const changed = () => {
      ports.diagnose('plan_approval', 'fingerprint_mismatch');
      return new DeckError('The plan changed, look again.');
    };
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    const response = (approved: Approved, inThread: boolean, saved = false, settled = false) => ({
      view: view(), approved, inThread,
      ...(approved.learn && { learning: saved ? 'saved' as const : approved.learning && !settled ? 'requested' as const : 'unavailable' as const }),
    });
    const readReceipt = (session: Session) => {
      const receipt = session.receipts?.[requestId];
      if (!receipt) return;
      if (receipt.conversationId !== conversationId || receipt.approval.fingerprint !== input.fingerprint ||
          receipt.approval.archive !== archive || Boolean(receipt.approval.learn) !== Boolean(input.learn || input.lesson) ||
          !isDeepStrictEqual(receipt.approval.learning?.lesson, input.lesson)) throw changed();
      return response(receipt.approval, false, Boolean(receipt.example), receipt.learningSettled);
    };
    const receipt = readReceipt(session);
    if (receipt) return receipt;
    if (input.learn && !input.lesson) throw new DeckChanged('Approve the exact proposed wording or continue without learning.');
    if (disposed || !item || !eligible(session, item) || !item.threadId || !item.brief ||
        item.refresh) throw changed();
    if (await checkTopic(sessionId, conversationId) !== 'current') throw changed();
    const inThread = !item.archiveOnly && callingThread === item.threadId;
    const threadId = item.threadId;
    if (!await matches(threadId, sessionId, conversationId)) throw new DeckError('The email’s BB conversation could not be verified.');
    const widget = await readPlan(threadId);
    const observed = item.ownerPlan ?? widget;
    const host = await ports.state(threadId);
    if (host.pending.length || callingThread !== threadId && !idle(host)) throw changed();
    if (host.failed) throw changed();
    const checkedSession = live(sessionId);
    const existing = readReceipt(checkedSession);
    if (existing) return existing;
    const current = lookup(checkedSession, conversationId);
    if (!current || !eligible(checkedSession, current) || current.revision !== item.revision ||
        current.ownerPlan?.revision !== item.ownerPlan?.revision ||
        current.refresh) throw changed();
    if (!observed.todos) {
      observeChecklist(sessionId, current, observed);
      throw new DeckError('The plan is unavailable. Check Checklist in BB and look again.');
    }
    if (observed.todos.some(todo => current.completedWork?.includes(todo.content)))
      throw new DeckError('Leave completed work out of the revised Plan.');
    const archiveIds = planClaims(checkedSession).archiveScope(current);
    if (archive !== Boolean(archiveIds.length) || proposalFingerprint(checkedSession, current, observed.todos, archiveIds) !== input.fingerprint) {
      if (!item.ownerPlan) observeChecklist(sessionId, current, observed);
      throw changed();
    }
    // The banner approves only what is actually pinned, including saved owner edits.
    const expected = observed.todos.map(({ content }) => ({ content, status: 'pending' as const }));
    const final = archive ? archiveAction(archiveIds.length) : undefined;
    const projected = 'raw' in widget && widget.raw && (widget.pinned || !widget.raw.length) && matchesChecklist(final ? [...expected, final] : expected, widget.raw);
    if (requirePinned && !projected) throw changed();
    const approved: Approved = { requestId, fingerprint: input.fingerprint, archive, steps: planSteps(observed.todos), covered: coverageOf(current),
      planId: current.planId, version: input.fingerprint, archiveIds, removals: removals(checkedSession, current, archiveIds),
      ...(item.ownerPlan && { revised: true as const }),
      ...(projected && final && { archiveTodo: final }),
      dispatch: inThread || item.archiveOnly || projected && final && !expected.length ? 'sent' : 'queued' };
    edit(sessionId, conversationId, (live, review) => {
      if (!eligible(review, live) || live.revision !== item.revision ||
          proposalFingerprint(review, live, observed.todos!) !== input.fingerprint || review.receipts?.[requestId] ||
          ('pending' in currentLesson(review, live) && live.lesson?.pending) || live.lesson?.revision !== item.lesson?.revision) throw changed();
      if (input.learn || input.lesson) {
        approved.learn = true;
        const scope = ports.learningScope?.(review.id, review.parentThreadId);
        const epoch = ports.learningEpoch?.(review.id);
        if (input.lesson && (!scope || scope !== live.lesson?.scope || input.lesson.id !== live.lesson.revision ||
            input.lesson.text !== live.lesson.text || live.lesson.epoch !== epoch)) throw changed();
        if (scope) {
          const archivedOrApproved = new Set([...(live.archivedIds ?? []), ...archiveIds]);
          const held = [...new Set(approved.covered.flatMap(member => member.emailIds))]
            .filter(id => !archivedOrApproved.has(id));
          approved.learning = { scope, held, epoch, ...(input.lesson && { lesson: input.lesson }) };
        }
      }
      savePlan(live, approved.revised ? approved.steps.map(content => ({ content, status: 'pending' })) : observed.todos);
      (review.receipts ??= {})[requestId] = { conversationId, approval: { ...approved } };
      (review.planVersions ??= {})[approved.fingerprint] ??= {
        planId: approved.planId, brief: live.brief!.brief, steps: approved.steps,
        covered: approved.covered, archiveIds,
      };
      live.approved = approved;
      delete live.ownerPlan;
      live.status = 'applying';
      delete live.refresh;
      delete live.notice;
    });
    wake();
    return response(approved, inThread);
  }

  /** Why a card's revision can no longer be read or approved, or undefined while it is still current. */
  function changeReason(sessionId: string, conversationId: string, revision: string) {
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    if (!item || item.coveredBy) return 'This email no longer has its own entry in Inbox Zero.';
    if (item.status === 'ready' && item.revision === revision) return;
    if (item.status === 'done' && item.result) return item.result.sentence;
    if (item.status === 'blocked' && item.detail === keepsChanging) return keepsChanging;
    if (item.status === 'preparing' && item.newMail) return changedNotice;
    return 'The email changed. Open the current Plan.';
  }

  async function email({ sessionId, conversationId, revision, emailId }: z.output<typeof deckRpc.deckEmail.input>) {
    const session = live(sessionId);
    const exact = () => {
      const reason = changeReason(sessionId, conversationId, revision);
      if (reason) throw new DeckChanged(reason);
      const item = lookup(live(sessionId), conversationId)!;
      if (item.refresh) throw new DeckError('The email changed. Open the current Plan.');
      const member = membersOf(item).find(member => member.emailIds.includes(emailId));
      const source = member?.source?.sources.find(row => row.emailId === emailId);
      if (!member || !source) throw new DeckError('This email is outside the current Plan.');
      return { member, source };
    };
    const { member, source } = exact();
    const read = (conversationVersion: boolean) => ports.review.readDetail(session.mailbox.accountId,
      { emailId, conversationId: providerId(member) }, source, { conversationVersion });
    let detail: Awaited<ReturnType<typeof read>>;
    try { detail = await read(true); }
    catch (error) {
      if (!(error instanceof ReviewCheckError && error.reason === 'selected_evidence_changed')) throw error;
      // Settle what changed, as when the owner opens the Topic, so reading never dead-ends on a stale card.
      const outcome = await checkTopic(sessionId, conversationId).catch(() => 'unverified' as const);
      exact();
      if (outcome !== 'current') throw new ReviewCheckError('body_evidence', 'unavailable', emailId);
      // Only the owner's own replies or drafts joined the conversation since the Plan was prepared.
      detail = await read(false);
    }
    exact();
    return detail;
  }

  // Open check ------------------------------------------------------------
  const checks = new Map<string, Promise<CheckOutcome>>();
  const lastChecked = new Map<string, { revision: string; at: number }>();
  const checkable = (session: Session, item: Conversation | undefined): item is Conversation & { revision: string } =>
    Boolean(!disposed && item && !item.coveredBy && item.status === 'ready' && item.revision &&
      membersOf(item).some(member => member.source) && (!item.refresh || item.refresh.status === 'failed') &&
      !launches.has(item.conversationId) && !resultTasks.has(item.conversationId));

  function checkTopic(sessionId: string, conversationId: string, background = false) {
    const key = sessionId + '/' + conversationId;
    let task = checks.get(key);
    if (!task) {
      task = runCheck(sessionId, conversationId, background).finally(() => { checks.delete(key); });
      checks.set(key, task);
    }
    return task;
  }

  async function runCheck(sessionId: string, conversationId: string, background: boolean): Promise<CheckOutcome> {
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    const available = (session: Session, row: Conversation | undefined): row is Conversation & { revision: string } =>
      checkable(session, row) && (!background || (!row.approved && !row.archivePending && !row.archiveStarted &&
        !row.topicDispute && !row.attention && !row.refresh && !row.pendingTopicMembers?.length));
    if (!available(session, item)) return 'skipped';
    const { revision } = item;
    const still = (row: Conversation, current: Session) => available(current, row) && row.revision === revision;
    let found: Freshness;
    try { found = await freshness(session, item, AbortSignal.timeout(refreshTimeout)); }
    catch (error) {
      if (disposed) return 'skipped';
      diagnose(session, item, 'open_check', error instanceof ReviewCheckError ? error.reason : 'unavailable', 'uncertain');
      return edit(sessionId, conversationId, (row, current) => {
        if (!still(row, current)) return 'skipped';
        row.checked = { revision, status: 'unverified' };
        return 'unverified';
      });
    }
    const outcome = edit(sessionId, conversationId, (row, current): CheckOutcome => {
      if (!still(row, current)) return 'skipped';
      delete row.checked;
      const { additions, update, changed, departed, sources } = found;
      // A deferred Plan with surviving or new mail keeps its revision until Resume.
      if (background && row.later && (sources.length || changed || additions.size || row.topicUpdate)) return 'skipped';
      if (additions.size || row.topicUpdate) {
        delete row.topicUpdate;
        return requeueRow(row, current, additions, update);
      }
      // Every email has left the Mailbox. The Plan's steps are not run and nothing is archived.
      if (!sources.length && !changed) {
        finished(row, 'already_moved', `Already moved out of ${folderName(current)}.`);
        delete row.notice;
        delete row.later;
        return 'moved';
      }
      if (changed || departed) return requeueRow(row, current, new Map(), {}, true);
      return 'current';
    });
    lastChecked.set(sessionId + '/' + conversationId, { revision, at: Date.now() });
    if (outcome === 'requeued' || outcome === 'keeps_changing')
      ports.diagnose('plan_requeue', outcome === 'requeued' ? (found.additions.size ? 'new_mail' : 'changed') : 'limit');
    if (outcome !== 'current' && outcome !== 'skipped') wake();
    return outcome;
  }

  /** The Ready Topic the owner is likely to open after this one. */
  function nextInNow(session: Session, conversationId: string) {
    const index = session.conversations.findIndex(row => row.conversationId === conversationId);
    const rows = session.conversations.filter(row => row.conversationId !== conversationId &&
      eligible(session, row) && checkable(session, row));
    return rows.find(row => session.conversations.indexOf(row) > index) ?? rows[0];
  }

  /**
   * The owner or an authorized agent opens a Topic. A Ready Topic is checked against Fastmail first,
   * and the next Topic in Now is checked in the background. Applying Topics are not checked again.
   */
  async function open({ sessionId, conversationId }: z.infer<typeof skip>) {
    const session = live(sessionId);
    if (!lookup(session, conversationId)) throw new DeckError('This email no longer has its own entry in Inbox Zero.');
    for (const [key, { at }] of lastChecked) if (Date.now() - at >= recentCheck) lastChecked.delete(key);
    const next = nextInNow(session, conversationId);
    const recent = next && lastChecked.get(sessionId + '/' + next.conversationId);
    if (next && !(recent && recent.revision === next.revision && Date.now() - recent.at < recentCheck))
      void checkTopic(sessionId, next.conversationId).catch(() => {});
    const outcome = await checkTopic(sessionId, conversationId);
    return { outcome, view: view() };
  }

  function skipCard(input: z.infer<typeof skip>) {
    update(state => {
      const session = state.session;
      const item = session?.id === input.sessionId ? lookup(session, input.conversationId) : undefined;
      if (!session || !item || !isOpen(item)) throw new DeckError('This email is no longer waiting for review.');
      if (item.refresh && item.refresh.status !== 'failed') throw new DeckError('Wait for the context refresh to finish before skipping.');
      session.conversations = [...session.conversations.filter(row => row !== item), item];
      if (session.current === item.conversationId) delete session.current;
    });
    wake();
    return view();
  }

  function refreshCard(input: z.infer<typeof refresh>) {
    edit(input.sessionId, input.conversationId, (item, session) => {
      if (item.later || item.status !== 'ready' ||
          item.revision !== input.revision || !item.threadId || !item.brief) throw new DeckError('This Plan changed. Read the current version before refreshing it.');
      if (item.refresh && item.refresh.status !== 'failed') return;
      item.refresh = { status: 'queued', id: randomUUID(), requestedAt: Date.now() };
      delete item.notice;
    });
    wake();
    return view();
  }

  function recheckPreparation({ sessionId, conversationId, recheckKey }: z.infer<typeof recheck>) {
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    if (disposed) throw new DeckError('Inbox Zero is reloading. Read the Mailbox again.');
    if (item?.recheck?.key === recheckKey) return { status: item.recheck.status, view: view() };
    if (!item || preparationRecheckKey(item) !== recheckKey)
      throw new DeckError('This preparation flag changed or is unavailable for recheck. Read the Mailbox again.');
    if (launches.has(conversationId) || resultTasks.has(conversationId))
      throw new DeckError('Inbox Zero is still updating this conversation. Wait for it to settle, then read the Mailbox again.');
    edit(sessionId, conversationId, current => {
      reprepare(current, 'Preparation rechecked. Review the new plan.');
      current.prompts = 0;
      // The owner asked for this preparation, so automatic re-preparation starts counting again.
      delete current.requeues;
      delete current.changes;
      current.recheck = { key: recheckKey, status: 'queued' };
    });
    wake();
    return { status: 'queued' as const, view: view() };
  }

  async function bound(threadId: string, sessionId: string, conversationId: string) {
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    const newBinding = !item?.threadId && item?.spawnUnconfirmed && item.prep === 'sent';
    if (!item || !newBinding && item.threadId !== threadId ||
        !await matches(threadId, sessionId, conversationId, newBinding))
      throw new DeckError('This thread no longer owns the Inbox Zero Plan.');
  }

  async function preparation(threadId: string, sessionId: string, conversationId: string) {
    await bound(threadId, sessionId, conversationId);
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    const id = item?.refresh?.status === 'sent' ? item.refresh.id : item?.preparationId;
    if (disposed || !item || item.coveredBy || !id ||
        (item.status !== 'preparing' && item.status !== 'ready'))
      throw new DeckError('This thread is no longer preparing a Plan.');
    return { session, item, run: searchRun(threadId, id) };
  }

  async function searchMail(threadId: string, sessionId: string, conversationId: string, input: z.output<typeof reviewSearch>) {
    const { session, run } = await preparation(threadId, sessionId, conversationId);
    const page = await ports.review.search(session.mailbox, input);
    if (page.status === 'page') {
      run.searched = true;
      for (const row of page.rows) run.results.set(row.emailId, row);
      // Keep bounded evidence references in memory for this preparation.
      while (run.results.size > 1000) {
        const oldest = run.results.keys().next().value!;
        run.results.delete(oldest);
        run.read.delete(oldest);
      }
    }
    return page;
  }

  async function screenedCandidate(session: Session, conversationId: string) {
    const timeout = AbortSignal.timeout(35_000);
    let current = live(session.id);
    let row = lookup(current, conversationId);
    if ((!row) && current.discovery.total === null) {
      // A search can reach a later page before the folder scan does.
      const rows = await ports.conversation(session.mailbox, session.discovery.before, conversationId, timeout);
      if (!rows.rows.length) return;
      while (!disposed && current.discovery.total === null &&
          (!row)) {
        await delay(100, undefined, { signal: timeout });
        current = live(session.id);
        row = lookup(current, conversationId);
      }
    }
    if (!row || disposed) return;
    while (row.status === 'found' || row.status === 'screening') {
      if (!cleanupRun) startScreening(current, [row], rules?.sessionId === current.id ? rules.loaded : null);
      await cleanupRun?.done;
      current = live(session.id);
      row = lookup(current, conversationId);
      if (!row || disposed) return;
      timeout.throwIfAborted();
    }
    if (!row.emailIds.length || row.coveredBy || !isOpen(row)) return;
    const emailIds = await members(current, row);
    if (emailIds.length) return { row, member: { conversationId, emailIds, source: await ports.review.readMail(target(current, row, emailIds)) } };
  }

  function attach(lead: Conversation, other: Conversation, member: Member) {
    (lead.related ??= []).push(member);
    other.coveredBy = lead.conversationId;
    if (other.threadId) {
      other.archiveThread = true;
      delete other.chatArchive;
    }
  }

  async function selectGroup(threadId: string, sessionId: string, conversationId: string,
    { conversationIds: ids, topic, independent, related }: z.output<typeof groupSelection>) {
    if (!topic) throw new DeckError('Supply verified Topic findings before preparing a Plan.');
    const { session, item, run } = await preparation(threadId, sessionId, conversationId);
    if (item.groupChecked === run.id) throw new DeckError('This preparation already chose its conversations. Use the chat regrouping tool for an owner correction.');
    if (!run.searched) throw new DeckError('Search the Fastmail account before choosing the conversations for this Plan.');
    const wanted = [...new Set(ids)].filter(id => id !== conversationId && !item.related?.some(member => member.conversationId === id));
    const evidenced = new Set([...run.read].map(id => run.results.get(id)?.conversationId));
    if (wanted.some(id => !evidenced.has(id))) throw new DeckError('Read a verified search result from each conversation you want to add.');
    const candidates: (NonNullable<Awaited<ReturnType<typeof screenedCandidate>>> & { idleReady: boolean })[] = [];
    for (const id of wanted) {
      const candidate = item.separate ? undefined : await screenedCandidate(session, id);
      if (!candidate) continue;
      const { row } = candidate;
      const idleReady = row.status === 'ready' && !!row.threadId && !row.related?.length &&
        idle(await ports.state(row.threadId));
      candidates.push({ ...candidate, idleReady });
    }
    const assigned = item.topicId && !topic.topicId && !item.separate &&
      session.topics.memberships[providerId(item)]?.topicIds.length === 1 ? { ...topic, topicId: item.topicId } : topic;
    const claims = [assigned, ...(independent ?? [])].map(withHeading);
    if (claims.some(claim => !claim.evidenceIds.length || claim.evidenceIds.some(id => !run.evidence.has(id))))
      throw new DeckError('Read each cited original before selecting its Topic.');
    const checkedInventory = await readInventory(claims.map(claim => claim.title), true, run.review?.saved.length ? 'verify' : undefined);
    const result = edit(sessionId, conversationId, (lead, current) => {
      const refreshId = lead.refresh?.status === 'sent' ? lead.refresh.id : undefined;
      if (disposed || lead.coveredBy || lead.archivePending ||
          lead.groupChecked === run.id || (refreshId ?? lead.preparationId) !== run.id || (lead.status !== 'preparing' && !refreshId))
        throw new DeckError('This preparation changed. Read the Mailbox again.');
      const added: string[] = [];
      for (const { row, member, idleReady } of candidates) {
        const other = lookup(current, row.conversationId);
        if (!other || other.coveredBy || other.separate || other.spawnUnconfirmed ||
            launches.has(other.conversationId) || other.approved || other.refresh || other.related?.length ||
            !isDeepStrictEqual(other.emailIds, row.emailIds)) continue;
        const unassigned = other.status === 'preparing' && other.prep === 'pending' && !other.threadId;
        const youngerReady = idleReady && other.status === 'ready' && other.revision === row.revision &&
          other.threadId === row.threadId && current.conversations.indexOf(other) > current.conversations.indexOf(lead) &&
          !eligible(current, other);
        if (!unassigned && !youngerReady) continue;
        attach(lead, other, member);
        if (lead.refresh?.status === 'sent') (lead.refresh.preparation.related ??= []).push(member);
        for (const id of member.emailIds) run.read.delete(id);
        added.push(other.conversationId);
      }
      lead.selected = true;
      lead.groupChecked = run.id;
      const discovery = saveTopics(current, lead, claims, related ?? [], run.evidence, run.inventoryRevision, checkedInventory, run.review);
      run.topicId = lead.topicId;
      return { covered: coverageOf(lead), unavailable: wanted.filter(id => !added.includes(id)),
        discovery };
    });
    wake();
    const owner = lookup(live(sessionId), conversationId)?.topicOwner;
    return owner ? { ...result, owner } : result;
  }

  function matchingTopics(session: Session, ids: Set<string>, originals: Set<string>) {
    const matches = new Map<string, Topic>();
    for (const peer of [session, ...(options.accountPeers?.(session) ?? [])]) {
      const topicIds = new Set(Object.entries(peer.topics.memberships).flatMap(([id, membership]) =>
        ids.has(id) || membership.evidence.some(original => originals.has(original.id)) ? membership.topicIds : []));
      for (const topic of peer.topics.topics) {
        const previous = matches.get(topic.id);
        if (topicIds.has(topic.id) && (!previous || automaticallyChecked(previous) && !automaticallyChecked(topic)))
          matches.set(topic.id, topic);
      }
    }
    return [...matches.values()];
  }

  async function topicContext(threadId: string, sessionId: string, conversationId: string) {
    const { session, item, run } = await preparation(threadId, sessionId, conversationId);
    const topics = matchingTopics(session, new Set([providerId(item)]), run.read);
    const matches = new Set(topics.map(topic => topic.id));
    const decisions = [session, ...(options.accountPeers?.(session) ?? [])].flatMap(peer =>
      [...(peer.retiredPlans ?? []), ...peer.conversations.flatMap(row => earlier(row) ?? [])]);
    const scope = ports.learningScope?.(session.id, session.parentThreadId);
    const assigned = item.refresh?.status === 'sent' ? { ...item, ...item.refresh.preparation, emailIds: item.refresh.emailIds } : item;
    const originals = coverageOf(assigned).flatMap(member => member.emailIds.flatMap(id => run.evidence.get(id) ?? []));
    const examples = scope && originals.length ? ports.planExamples?.(session.id, scope, { planId: item.planId, originals }) : undefined;
    return { topics, earlier: decisions.filter(row => matches.has(row.topicId)).slice(-10),
      ...(examples?.length && { examples }) };
  }

  async function matchCandidates(threadId: string, sessionId: string, conversationId: string) {
    const { run } = await preparation(threadId, sessionId, conversationId);
    if (!run.evidence.size) throw new DeckError('Read a verified original before checking GTD matches.');
    const originals = [...run.evidence.values()];
    const current = await readInventory([], true, 'prepare');
    delete run.review;
    if (!current?.complete || !current.linksComplete || current.entries.length > matchingCandidateLimit) {
      delete run.inventoryRevision;
      return { state: 'unavailable' };
    }
    run.inventoryRevision = current.revision;
    const candidates = [
      ...current.entries.filter(entry => entry.kind === 'area'),
      ...current.entries.filter(entry => entry.kind === 'project').map(entry =>
        ({ ...entry, ...current.projectDetails?.[entry.id] })),
    ];
    run.review = { id: randomUUID(), saved: savedMatches(originals, current), originals };
    return { state: 'available', inventoryRevision: current.revision, candidates,
      correspondenceReview: run.review.id, savedCorrespondence: run.review.saved };
  }

  function saveTopics(session: Session, lead: Conversation, claims: ReturnType<typeof withHeading>[],
    related: NonNullable<z.output<typeof groupSelection>['related']>, originals: Map<string, Original>, issuedRevision: string | undefined, inventory: Inventory | undefined, review?: CorrespondenceReview) {
    const graph = session.topics ??= { topics: [], memberships: {}, related: [] };
    const groups = coverageOf(lead);
    const selected: Topic[] = [];
    for (const [index, claim] of claims.entries()) {
      const conversations = claim.conversationIds ?? groups.map(member => member.conversationId);
      if (conversations.some(id => !groups.some(member => member.conversationId === id)) ||
          index === 0 && !conversations.includes(providerId(lead)))
        throw new DeckError('Assign the Topic to whole Conversations already covered by this Plan.');
      const evidence = claim.evidenceIds.flatMap(id => {
        const original = originals.get(id);
        return original ? [{ id, subject: original.subject, url: original.url, receivedAt: original.receivedAt }] : [];
      });
      const linked = graph.topics.filter(topic => Object.entries(graph.memberships).some(([id, member]) =>
        member.topicIds.includes(topic.id) && (conversations.includes(id) ||
          member.evidence.some(original => evidence.some(cited => cited.id === original.id)))));
      const matched = claim.topicId ? matchingTopics(session, new Set(conversations), new Set(claim.evidenceIds))
        .find(topic => topic.id === claim.topicId) : undefined;
      const existing = claim.topicId ? linked.find(topic => topic.id === claim.topicId) ?? matched :
        linked.find(topic => conversations.some(id => graph.memberships[id]?.topicIds.includes(topic.id)) &&
          normalizedTitle(topic.title) === normalizedTitle(claim.title));
      if (claim.topicId && !existing)
        throw new DeckError('Use an existing Topic only with verified evidence of that match.');
      const chosen = existing ?? newTopic(claim.title, claim);
      if (claims.length > 1 && index === 0 && lead.providerConversationId)
        throw new DeckError('An assigned independent Plan cannot add more Plans.');
      if (claims.length > 1 || lead.providerConversationId || conversations.some(id =>
        graph.memberships[id]?.topicIds.some(other => other !== chosen.id))) chosen.independent = true;
      if (!graph.topics.some(topic => topic.id === chosen.id)) graph.topics.push(chosen);
      for (const id of conversations) {
        const membership = graph.memberships[id] ??= { revision: randomUUID(), topicIds: [], evidence: [] };
        if (!membership.topicIds.includes(chosen.id)) {
          if (membership.corrected) throw new DeckError('The owner corrected this Conversation’s Topics. Use its saved membership.');
          membership.topicIds.push(chosen.id);
          membership.revision = randomUUID();
        }
        const matchingSources = membersOf(lead).filter(member => providerId(member) === id);
        const sourceMessages = matchingSources.flatMap(member => member.source?.messages ?? []);
        const merged = new Map(membership.evidence.map(message => [message.id, message]));
        for (const message of sourceMessages) merged.set(message.id, message);
        membership.evidence = [...merged.values()];
      }
      assessTopic(chosen, claim.topicMatch, issuedRevision, evidence, inventory, review);
      resolveTopic(chosen, [...evidence, ...topicOriginals(session, chosen)], inventory);
      if (index === 0) {
        lead.planId ??= randomUUID();
        Object.assign(lead, { topicId: chosen.id, claim, evidence });
      } else {
        const item = membersOf(lead).find(member => providerId(member) === conversations[0])!;
        const duplicate = session.conversations.some(row => row !== lead && row.topicId === chosen.id &&
          row.claim &&
          membersOf(row).some(member => member.emailIds.some(id => item.emailIds.includes(id))));
        if (duplicate || chosen.id === lead.topicId)
          throw new DeckError('Give each independent decision a distinct Topic and check the saved Plans for duplicates.');

        const planId = randomUUID();
        session.conversations.push({
          conversationId: planId, providerConversationId: providerId(item), planId, subject: chosen.title,
          emailIds: [...item.emailIds], startingIds: [...item.emailIds], source: item.source, status: 'preparing',
          related: membersOf(lead).filter(member => member !== item && conversations.includes(providerId(member)))
            .map(member => ({ ...member, emailIds: [...member.emailIds] })),
          prep: 'pending', selected: true, topicId: chosen.id, claim, evidence,
        });
      }
      selected.push(chosen);
    }
    for (const relation of related) {
      const from = selected[0].id;
      if (relation.topicId === from || !graph.topics.some(topic => topic.id === relation.topicId))
        throw new DeckError('Choose a different saved Topic to relate.');
      graph.related = graph.related.filter(edge => edge.from !== from || edge.to !== relation.topicId);
      graph.related.push({ from, to: relation.topicId, reason: relation.reason });
    }
    return { topics: selected, earlier: [...(session.retiredPlans ?? []),
      ...session.conversations.flatMap(item => earlier(item) ?? [])]
      .filter(decision => selected.some(topic => topic.id === decision.topicId)).slice(-10),
      inventoryComplete: Boolean(inventory?.complete && inventory.linksComplete) };
  }

  // Also serve older ambiguous Topics immediately, without rewriting a Plan or
  // waiting for the background rotation to reach this Topic.
  async function associationOptions({ sessionId, topicId, revision }: z.output<typeof deckRpc.deckAssociationOptions.input>) {
    const original = live(sessionId).topics.topics.find(row => row.id === topicId);
    if (!original || original.revision !== revision) throw new DeckChanged('The Topic changed. Open it again.');
    const check = automaticallyChecked(original) && !original.independent;
    const current = await readInventory([], check, check ? 'verify' : undefined);
    const session = live(sessionId);
    const topic = session.topics.topics.find(row => row.id === topicId);
    if (!topic || topic.revision !== revision) throw new DeckChanged('The Topic changed. Open it again.');
    const preview = structuredClone(topic);
    resolveTopic(preview, topicOriginals(session, preview), current);
    return { choices: current?.complete ? current.entries : [], shortlist: preview.shortlist ?? [],
      unavailable: !current?.complete || (check && !current.linksComplete) };
  }

  async function associations(sessionId: string) {
    live(sessionId);
    const current = await readInventory([], false);
    if (!current?.complete) throw new DeckError('GTD’s Projects and Areas could not be verified. Try again when GTD is available.');
    return current.entries;
  }

  async function changeAssociation({ sessionId, topicId, revision, target }: z.output<typeof deckRpc.deckChangeAssociation.input>) {
    const selected = target ? (await associations(sessionId)).find(row =>
      sameTarget(row, target)) : undefined;
    if (target && !selected) throw new DeckChanged('That GTD Project or Area is no longer in the verified list.');
    saveTopicMetadata(sessionId, graph => {
      const topic = graph.topics.find(row => row.id === topicId);
      if (!topic || topic.revision !== revision) throw new DeckChanged('The Topic changed. Open it again.');
      topic.revision = randomUUID();
      if (selected) topic.association = selected;
      else delete topic.association;
      topic.associationState = selected ? 'owner' : 'removed';
      delete topic.finding;
      delete topic.shortlist;
    });
    return view();
  }

  async function recheckAssociation({ sessionId, topicId, revision }: z.output<typeof deckRpc.deckRecheckAssociation.input>) {
    const previous = live(sessionId).topics.topics.find(topic => topic.id === topicId);
    if (!previous || previous.revision !== revision || !automaticallyChecked(previous))
      throw new DeckChanged('The Topic changed. Open it again.');
    const current = await readInventory([previous.title], true, 'verify');
    saveTopicMetadata(sessionId, (graph, session) => {
      const topic = graph.topics.find(row => row.id === topicId);
      if (!topic || topic.revision !== revision) throw new DeckChanged('The Topic changed. Open it again.');
      resolveTopic(topic, topicOriginals(session, topic), current);
    });
    return view();
  }

  function correctTopics({ sessionId, conversationId, revision, topicIds, newTitle }: z.output<typeof deckRpc.deckCorrectTopics.input>) {
    update(state => {
      const session = state.session?.id === sessionId ? state.session : undefined;
      const graph = session?.topics;
      const membership = graph?.memberships[conversationId];
      if (!graph || !membership || !session || membership.revision !== revision)
        throw new DeckChanged('The Conversation’s Topics changed. Read the current evidence.');
      if (topicIds.some(id => !graph.topics.some(topic => topic.id === id)))
        throw new DeckError('Choose existing Topics or name a new Topic.');
      if (newTitle) {
        const topic = newTopic(newTitle);
        graph.topics.push(topic);
        topicIds = [...topicIds, topic.id];
      }
      const removed = new Set(membership.evidence.map(original => original.id));
      for (const topic of graph.topics.filter(topic => membership.topicIds.includes(topic.id) && !topicIds.includes(topic.id))) {
        if (!automaticallyChecked(topic)) continue;
        if (topic.finding?.evidenceIds.some(id => removed.has(id))) delete topic.finding;
        topic.lookupEvidence = topic.lookupEvidence?.filter(original => !removed.has(original.id));
        delete topic.association;
        delete topic.shortlist;
        topic.associationState = 'unresolved';
        topic.revision = randomUUID();
      }
      membership.revision = randomUUID();
      membership.corrected = true;
      membership.topicIds = [...new Set(topicIds)];
      for (const item of session.conversations) {
        if (item.status !== 'ready' || !coverageOf(item).some(member => member.conversationId === conversationId)) continue;
        if (!membership.topicIds.includes(item.topicId ?? '')) item.topicId = membership.topicIds.length === 1 ? membership.topicIds[0] : undefined;
        item.revision = randomUUID();
        item.notice = item.topicId ? 'The Conversation’s Topics changed. Check the Plan before approving.' :
          'Choose a Topic for this Plan under Why? before approving.';
      }
    });
    return view();
  }

  function resolveEdits(input: z.output<typeof deckRpc.deckResolveEdits.input>) {
    edit(input.sessionId, input.conversationId, row => {
      if (!outstanding(row) || row.revision !== input.revision || !row.ownerPlan || !row.editConflict || row.approved)
        throw new DeckChanged('The conflicting edits changed. Open the current Plan.');
      row.ownerPlan = { ...(input.choice === 'use' ? row.editConflict : row.ownerPlan), revision: randomUUID() };
      delete row.editConflict;
      delete row.topicDispute;
      row.revision = randomUUID();
      if (row.later) row.topicUpdate = true;
      else {
        row.status = 'preparing';
        row.prep = 'pending';
        row.newMail = {};
        row.prompts = 0;
        delete row.preparationId;
        delete row.groupChecked;
      }
      row.notice = 'Your choice was saved. Review the proposal again after its evidence is checked.';
    });
    wake();
    return view();
  }

  function reviewNext(sessionId: string) {
    const session = live(sessionId);
    if (!session.reviewBatch || session.reviewBatch.every(id =>
      session.done?.some(entry => entry.planId === id) ||
      Object.values(session.receipts ?? {}).some(({ approval }) => approval.planId === id))) {
      update(state => { state.session!.reviewBatch = session.conversations.filter(item => eligible(session, item)).map(item => item.planId); });
    }
    return view();
  }

  function later(input: z.output<typeof refresh>) {
    edit(input.sessionId, input.conversationId, (item, session) => {
      if (!eligible(session, item) || item.revision !== input.revision || item.refresh)
        throw new DeckChanged('The Plan changed. Read it again before choosing Later.');
      item.later = true;
      if (item.lesson) item.lesson = { ...item.lesson, revision: randomUUID(), pending: false };
    });
    wake();
    return view();
  }

  async function resume(input: z.output<typeof refresh>) {
    const current = lookup(live(input.sessionId), input.conversationId);
    if (!current?.later || current.revision !== input.revision) throw new DeckChanged('The Plan changed. Read the current Plan.');
    const checking = checks.get(input.sessionId + '/' + input.conversationId);
    const outcome = checking && await checking === 'moved' ? 'moved' : await checkTopic(input.sessionId, input.conversationId);
    if (outcome !== 'unverified' && outcome !== 'skipped') edit(input.sessionId, input.conversationId, item => {
      if (item.status !== 'ready' || item.revision === input.revision) delete item.later;
    });
    wake();
    return { view: view(), outcome };
  }

  async function regroupReview(threadId: string, sessionId: string, leadId: string, input: z.output<typeof regroup>) {
    await bound(threadId, sessionId, leadId);
    const session = live(sessionId);
    const { action, conversationId, revision } = input;
    const before = lookup(session, leadId);
    if (before?.status !== 'ready' || before.coveredBy || before.refresh || before.revision !== revision)
      throw new DeckError('The plan changed. Read the current Plan before changing its conversations.');
    const candidate = action === 'add' && conversationId !== leadId ? await screenedCandidate(session, conversationId) : undefined;
    if (candidate?.row.threadId && !idle(await ports.state(candidate.row.threadId)))
      throw new DeckError('The other Plan’s BB Thread is still active. Try again once it finishes.');
    const result = edit(sessionId, leadId, (lead, current) => {
      if (disposed || lead.coveredBy || lead.status !== 'ready' || lead.refresh || lead.revision !== revision)
        throw new DeckError('The plan changed. Read the current Plan before changing its conversations.');
      if (action === 'add') {
        const other = lookup(current, conversationId);
        if (!other || !candidate || other.coveredBy || other.related?.length ||
            !['preparing', 'ready'].includes(other.status) || launches.has(conversationId) ||
            other.prep === 'sent' && !other.threadId || other.approved ||
            other.threadId !== candidate.row.threadId || other.revision !== candidate.row.revision ||
            !isDeepStrictEqual(other.emailIds, candidate.row.emailIds))
          throw new DeckError('That conversation is no longer available to add. Read the Mailbox again.');
        attach(lead, other, candidate.member);
      } else {
        const remaining = lead.related ?? [];
        const split = (member: Member) => {
          const other = lookup(current, member.conversationId);
          if (!other || other.coveredBy !== leadId) throw new DeckError('The covered conversation changed.');
          if (resultTasks.has(other.conversationId)) throw new DeckError('The earlier thread is still being closed. Try splitting again once it settles.');
          delete other.coveredBy;
          delete other.archiveThread;
          delete other.chatArchive;
          other.emailIds = member.emailIds;
          other.separate = true;
          other.prompts = 0;
          reprepare(other, 'Separated from the earlier Plan.');
          return other;
        };
        if (conversationId === leadId && remaining.length) {
          const ordered = current.conversations.flatMap(row => remaining.filter(member => member.conversationId === row.conversationId));
          const [first, ...rest] = ordered;
          if (!first) throw new DeckError('The covered conversations changed.');
          const next = split(first);
          for (const member of rest) {
            const other = lookup(current, member.conversationId)!;
            attach(next, other, member);
          }
          lead.related = [];
          lead.separate = true;
        } else {
          const member = remaining.find(row => row.conversationId === conversationId);
          if (!member) throw new DeckError('That conversation is outside this Plan.');
          split(member);
          lead.related = remaining.filter(row => row !== member);
        }
      }
      reprepare(lead, 'Inbox Zero is updating the plan for the changed group.');
      return { covered: coverageOf(lead) };
    });
    wake();
    return result;
  }

  async function ready(threadId: string, sessionId: string, conversationId: string, input: PlanReady) {
    await bound(threadId, sessionId, conversationId);
    const before = lookup(live(sessionId), conversationId);
    const observed = await readPlan(threadId);
    const { refreshId, recheckKey, lesson, topicMatch, ...brief } = input;
    const discoveryRun = searches.get(threadId);
    const checkedInventory = topicMatch ? await readInventory([], false, discoveryRun?.review?.saved.length ? 'verify' : undefined) : undefined;
    edit(sessionId, conversationId, (item, session) => {
      if (disposed || item.coveredBy || item.threadId && item.threadId !== threadId ||
          (item.status !== 'preparing' && item.status !== 'ready') || !membersOf(item).some(member => member.source) ||
          item.status === 'preparing' && item.prep !== 'sent' || item.revision !== before?.revision)
        throw new DeckError('This thread is no longer preparing a Plan.');
      const refresh = item.refresh;
      const recheck = pendingRecheck(item);
      if (refreshId !== (refresh?.status === 'sent' ? refresh.id : undefined) ||
          refresh?.status === 'queued' || recheckKey !== recheck?.key)
        throw new DeckError('The preparation request changed. Read its current message.');
      if (!item.planId || !item.topicId || !item.claim || !session.topics?.topics.some(topic => topic.id === item.topicId))
        throw new DeckError('This Plan needs a verified Topic.');
      if (item.groupChecked !== (refreshId ?? item.preparationId))
        throw new DeckError('Search for related mail and choose the conversations before marking the plan ready.');
      const run = searches.get(threadId);
      if (observed.todos?.some(todo => item.completedWork?.includes(todo.content)))
        throw new DeckError('Leave completed work out of the revised Plan.');
      const assigned = refresh?.status === 'sent' ? { ...item, ...refresh.preparation, emailIds: refresh.emailIds } : item;
      if ((item.status === 'preparing' || refreshId) && (!run || run.id !== item.groupChecked || membersOf(assigned).some(member => member.emailIds.some(id => !run.read.has(id)))))
        throw new DeckError('Read every covered message before marking the plan ready.');
      // The result belongs to the Topic selected in this preparation. An owner correction can move
      // the Plan while an inventory read is pending. Approved work and old readiness calls have no matching authority.
      if (topicMatch && run && run === discoveryRun && run.id === item.groupChecked && run.topicId === item.topicId &&
          !item.approved && (item.status === 'preparing' || refreshId)) {
        const graph = session.topics;
        const topic = graph.topics.find(topic => topic.id === item.topicId)!;
        const originals = [...new Set([...coverageOf(assigned).flatMap(member => member.emailIds), ...item.claim.evidenceIds])]
          .flatMap(id => run.evidence.get(id) ?? []);
        assessTopic(topic, topicMatch, run.inventoryRevision, originals, checkedInventory, run.review);
        resolveTopic(topic, [...originals, ...topicOriginals(session, topic)], checkedInventory);
      }
      if (refresh?.status === 'sent') {
        Object.assign(item, refresh.preparation);
        item.emailIds = refresh.emailIds;
        delete item.refresh;
      } else if (refresh?.status === 'failed') delete item.refresh;
      if (recheck) item.recheck = { key: recheck.key, status: 'recovered' };
      if (refresh || !isDeepStrictEqual(item.brief, brief) || item.status !== 'ready' ||
          !item.ownerPlan && !isDeepStrictEqual(item.todos && planSteps(item.todos), observed.todos && planSteps(observed.todos)))
        item.revision = randomUUID();
      if (run) {
        item.originalsRead = coverageOf(item).flatMap(member => member.emailIds).flatMap(id => {
          const row = run.evidence.get(id);
          return row ? [{ id: row.id, subject: row.subject, url: row.url, receivedAt: row.receivedAt,
            ...(row.sender && { sender: row.sender }) }] : [];
        });
      }
      const scope = ports.learningScope?.(session.id, session.parentThreadId);
      if (lesson && scope && !item.lesson)
        item.lesson = { revision: randomUUID(), text: lesson, scope, epoch: ports.learningEpoch?.(session.id) };
      if (item.lesson && item.revision !== before?.revision)
        item.lesson = { ...item.lesson, revision: randomUUID(), pending: false };
      item.brief = brief;
      item.threadId = threadId;
      item.status = 'ready';
      if (item.newMail) item.notice = newMailNotice(item.newMail, false);
      if (item.ownerPlan && (refresh || item.newMail))
        item.notice = [item.notice, 'Your edited steps were kept. Check them against the updated context before approving.'].filter(Boolean).join(' ');
      delete item.newMail;
      delete item.detail;
      delete item.spawnUnconfirmed;
      if (observed.issue && item.checklistIssue !== observed.issue) ports.diagnose('plan_read', observed.issue);
      savePlan(item, observed.todos, observed.issue);
    });
    searches.delete(threadId);
    const row = view().session!.conversations.find(row => row.conversationId === conversationId);
    return { ready: true, available: !observed.issue, checklist: row && proposedChecklist(row), sessionId, conversationId };
  }

  async function waitForOwner(threadId: string, sessionId: string, conversationId: string, action?: OwnerAction) {
    await bound(threadId, sessionId, conversationId);
    edit(sessionId, conversationId, item => {
      if (item.status !== 'applying' || item.archiveStarted) throw new DeckError('This plan is no longer being carried out.');
      item.ownerAction = action;
      if (!action) delete item.attention;
    });
    return { saved: true };
  }

  async function reviewOriginal(threadId: string, sessionId: string, conversationId: string, emailId: string) {
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    await bound(threadId, sessionId, conversationId);
    if (!item || item.coveredBy)
      throw new DeckError('This message is outside this thread’s Plan.');
    const inputs = item.refresh?.status === 'sent' ? { ...item, ...item.refresh.preparation, emailIds: item.refresh.emailIds } : item;
    const member = membersOf(inputs).find(row => row.emailIds.includes(emailId));
    const id = item.refresh?.status === 'sent' ? item.refresh.id : item.preparationId;
    const run = id && (item.status === 'preparing' || item.status === 'ready') ? searchRun(threadId, id) : undefined;
    const candidate = run?.results.get(emailId);
    if (!member && (!candidate || item.status !== 'preparing' && item.status !== 'ready'))
      throw new DeckError('Read an assigned message or a result from this thread’s Fastmail search.');
    const result = await ports.review.readRelated(session.mailbox.accountId,
      { emailId, conversationId: member ? providerId(member) : candidate!.conversationId }, member?.source?.sources.find(row => row.emailId === emailId));
    let ownerReply = item.newMail?.ownerReply?.id === emailId ? item.newMail.ownerReply : undefined;
    if (!ownerReply && candidate?.roles.includes('sent')) {
      ({ ownerReply } = await describeConversationUpdate({ accountId: session.mailbox.accountId, anchorId: emailId }, [emailId]));
    }
    run?.read.add(emailId);
    run?.evidence.set(emailId, { id: result.id, subject: result.subject, url: result.url, receivedAt: result.receivedAt,
      ...(result.sender && { sender: result.sender }) });
    return { ...result, ...(ownerReply ? { ownerReply } : {}) };
  }

  async function resolveThread(sessionId: string, conversationId: string): Promise<Opened> {
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    if (!item || item.coveredBy || item.resultArchived) throw new DeckError('This email no longer has its own entry in Inbox Zero.');
    const existing = item.threadId ?? await ports.find(session.projectId, session.id, conversationId);
    if (existing) {
      if (!await matches(existing, sessionId, conversationId) || !await ports.reopen(existing))
        return { outcome: 'unconfirmed' };
      if (!item.threadId) edit(sessionId, conversationId, current => { current.threadId = existing; delete current.spawnUnconfirmed; });
      return { outcome: 'opened', threadId: existing };
    }
    if (item.status !== 'blocked' || item.spawnUnconfirmed || launches.has(conversationId)) return { outcome: 'unconfirmed' };
    const parent = await ensureParent(session);
    if (!parent) return { outcome: 'unconfirmed' };
    edit(sessionId, conversationId, current => { current.spawnUnconfirmed = true; });
    try {
      const threadId = await ports.spawn(session.projectId, sessionId, conversationId,
        'This conversation belongs to the selected Inbox Zero email. Preparation stopped. Read the Mailbox for its reason and help the owner recover.',
        item.subject, parent);
      edit(sessionId, conversationId, current => { current.threadId = threadId; delete current.spawnUnconfirmed; });
      return { outcome: 'started', threadId };
    } catch {
      ports.diagnose('review_thread_spawn', 'unconfirmed');
      return { outcome: 'unconfirmed' };
    }
  }

  async function openThread({ sessionId, conversationId }: z.infer<typeof skip>) {
    const session = live(sessionId);
    if (disposed) throw new DeckError('Inbox Zero is reloading. Read the Mailbox again.');
    const key = sessionId + '/' + conversationId;
    let task = opening.get(key);
    if (!task) {
      task = resolveThread(sessionId, conversationId).finally(() => { opening.delete(key); });
      opening.set(key, task);
    }
    return { ...await task, view: view() };
  }

  async function markDone({ sessionId, conversationId, resultKey }: z.output<typeof deckRpc.deckMarkDone.input>) {
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    if (!item || item.resultArchived || markDoneKey(item) !== resultKey)
      throw new DeckError('This result changed. Read the Mailbox again.');
    if (!item.result?.markedDoneAt) {
      if (disposed || resultTasks.has(conversationId))
        throw new DeckError('Inbox Zero is updating this conversation. Try again once it finishes.');
      if (item.status === 'applying' && item.threadId && !idle(await ports.state(item.threadId)))
        throw new DeckError('The email’s BB conversation is still active or waiting for a response.');
      edit(sessionId, conversationId, (current, board) => {
        if (markDoneKey(current) !== resultKey) throw new DeckError('This result changed. Read the Mailbox again.');
        const stopped = current.result?.archiveState === 'not_run';
        current.status = 'done';
        current.markDoneReceipt = resultKey;
        delete current.attention;
        current.result = { ...(current.result ?? { sentence: 'Handled manually.', archiveState: 'not_run' }),
          status: 'done', markedDoneAt: Date.now() };
        if (stopped) (board.archiveReviews ??= []).push(...archiveReviews(board, current));
      });
    }
    return { view: view(), outcome: 'done' as const };
  }

  function owns(accountId: string, conversationId: string, emailId: string, mailboxIds: string[] = []) {
    const session = read().session;
    if (session?.mailbox.accountId !== accountId) return false;
    if (session.discovery.total === null && mailboxIds.includes(session.mailbox.mailboxId)) return true;
    return session.conversations.some(row => {
      if (row.coveredBy || !membersOf(row).some(member => providerId(member) === conversationId || member.emailIds.includes(emailId))) return false;
      return row.status === 'applying' || row.status === 'needs_you' && (row.approved?.archive || row.planId) ||
        pendingRecheck(row) || isOpen(row) || row.later;
    });
  }

  // Done ------------------------------------------------------------------
  // A Plan is Done once its effects, including any final archive, are verified. Done entries are snapshots, so
  // they keep their exact BB Thread when discovery later retires the row or reuses its Conversation ID.
  function planEntry(session: Session, item: Conversation, finishedAt: number | null, upgraded = false): DoneEntry {
    const messages = membersOf(item).flatMap(member => member.source ? member.source.messages?.length ?
      member.source.messages : [member.source.mail.message] : []);
    const unique = [...new Map(messages.map(message => [message.id, message])).values()];
    const mails = membersOf(item).flatMap(member => member.source ? [member.source.mail] : []);
    const senders = [...new Set([...unique.map(message => message.sender), ...mails.map(mail => mail.sender),
      ...(item.originalsRead ?? []).filter(row => unique.some(message => message.id === row.id)).map(row => row.sender),
      item.skim?.sender ?? undefined].filter((sender): sender is string => Boolean(sender)))];
    const emails = unique.length ? unique.map(({ id, subject, url }) => ({ id, subject, url })) :
      item.originalLink ? [{ id: item.originalLink.emailId, subject: item.subject, url: item.originalLink.url }] : [];
    const topic = session.topics?.topics.find(row => row.id === item.topicId)?.title;
    const approved = item.approved;
    const plan = approved && session.planVersions?.[approved.fingerprint];
    return {
      ...(approved && { plan: { brief: plan?.brief ?? item.brief?.brief ?? '', steps: approved.steps,
        archiveIds: approved.archiveIds, ...(approved.removals && { removals: approved.removals }) } }),
      ...(item.approved && session.receipts?.[item.approved.requestId]?.example?.preference &&
        { preference: session.receipts[item.approved.requestId].example!.preference }),
      id: randomUUID(), kind: 'plan', finishedAt: item.result?.markedDoneAt ?? finishedAt,
      outcome: item.result?.sentence ?? 'Done.', ...(item.result?.markedDoneAt && { markedDone: true as const }),
      ...(topic && { topic }), ...(item.claim && { heading: withHeading(item.claim).heading }),
      subject: item.subject, senders, emails, conversationId: item.conversationId, ...(item.planId && { planId: item.planId }),
      ...(item.threadId && { threadId: item.threadId,
        thread: item.chatArchive === 'archived' ? 'archived' as const : 'waiting' as const }),
      ...(upgraded && { upgraded: true as const }),
    };
  }
  const ruleEntry = (row: CleanupResult, finishedAt: number | null, upgraded = false): DoneEntry => ({
    id: randomUUID(), kind: 'rule', finishedAt, outcome: standingResultSentence(row), subject: row.subject,
    senders: row.sender ? [row.sender] : [], emails: [{ id: row.emailId, subject: row.subject, ...(row.url && { url: row.url }) }], ...(row.ruleTitle !== undefined && { ruleTitle: row.ruleTitle }),
    ...(row.action && { action: row.action }), ...(upgraded && { upgraded: true as const }),
  });
  /** Record each newly finished Plan and standing-rule result in Done, in the same save as the change. */
  function recordDone(session: Session) {
    for (const item of session.conversations) {
      if (item.coveredBy || item.doneId || item.resultArchived || item.status !== 'done' || !item.result || item.result.automatic) continue;
      const entry = planEntry(session, item, Date.now());
      (session.done ??= []).push(entry);
      item.doneId = entry.id;
    }
    for (const row of cleanupResults(session.cleanup)) {
      if (row.doneId || row.resultArchived) continue;
      const entry = ruleEntry(row, Date.now());
      (session.done ??= []).push(entry);
      row.doneId = entry.id;
    }
  }
  /**
   * Move existing Outcomes into Done once. Results the owner already removed from Outcomes stay out of Done.
   * Receipts, results and history are kept as they were.
   */
  function upgradeOutcomes(session: Session) {
    const entries: DoneEntry[] = [];
    for (const item of session.conversations) {
      if (item.coveredBy || item.doneId || item.resultArchived || item.status !== 'done' || !item.result || item.result.automatic) continue;
      const entry = planEntry(session, item, options.finishedAt?.(session.id, item.conversationId) ?? null, true);
      entries.push(entry);
      item.doneId = entry.id;
    }
    for (const row of cleanupResults(session.cleanup)) {
      if (row.doneId || row.resultArchived) continue;
      const entry = ruleEntry(row, null, true);
      entries.push(entry);
      row.doneId = entry.id;
    }
    // Oldest first, so the newest upgraded result leads Done. Unknown finish times sort first.
    entries.sort((a, b) => (a.finishedAt ?? 0) - (b.finishedAt ?? 0));
    session.done = [...(session.done ?? []), ...entries];
    session.version = deckVersion;
  }

  function doneList({ sessionId, query, before }: z.output<typeof doneQuery>) {
    const all = live(sessionId).done ?? [];
    const needle = query?.toLocaleLowerCase();
    const matches = (entry: DoneEntry) => !needle || [entry.topic, entry.heading, entry.subject, entry.ruleTitle,
      ...entry.senders, ...entry.emails.map(email => email.subject)].some(value => value?.toLocaleLowerCase().includes(needle));
    const entries: DoneEntry[] = [];
    let nextBefore: number | null = null;
    let total = 0;
    for (let index = all.length - 1; index >= 0; index--) {
      if (!matches(all[index])) continue;
      total++;
      if (index >= (before ?? all.length)) continue;
      if (entries.length < 25) entries.push(all[index]);
      else nextBefore ??= index + 1;
    }
    return { entries, total, nextBefore };
  }

  function editDone<T>(sessionId: string, doneId: string, change: (entry: DoneEntry, session: Session) => T) {
    return update(state => {
      const session = state.session;
      const entry = session?.id === sessionId ? session.done?.find(row => row.id === doneId) : undefined;
      if (!session || !entry) throw new DeckError('This Done entry changed. Read Done again.');
      return change(entry, session);
    });
  }
  /** Another outstanding Plan uses this Thread or Conversation, so its Thread stays open. */
  const dependsOn = (session: Session, entry: DoneEntry) => session.conversations.some(row => outstanding(row) &&
    (row.threadId === entry.threadId || membersOf(row).some(member => member.conversationId === entry.conversationId)));
  /** Serialize archives and Reopen for the BB Thread, including when different rows share it. */
  const threadTask = <T>(threadId: string, work: () => Promise<T>) => {
    const prior = threadTasks.get(threadId);
    const task: Promise<T> = (prior ? prior.catch(() => {}).then(work) : work()).finally(() => {
      if (threadTasks.get(threadId) === task) threadTasks.delete(threadId);
    });
    threadTasks.set(threadId, task);
    return task;
  };
  const sharing = (session: Session, entry: DoneEntry) => (session.done ?? []).filter(row => row.threadId === entry.threadId);
  const retryDone = (entry: DoneEntry, wait: number) => { doneRetryAt.set(entry.id, Date.now() + wait); };

  /** Archive a Done entry's BB Thread once it is verifiably idle. An unconfirmed archive is read back, never repeated. */
  function archiveDone(sessionId: string, entry: DoneEntry & { threadId: string; conversationId: string }) {
    return threadTask(entry.threadId, async () => {
      const host = await ports.state(entry.threadId);
      if (host.archived) {
        if (!await matches(entry.threadId, sessionId, entry.conversationId)) return retryDone(entry, 300_000);
        return editDone(sessionId, entry.id, live => { if (live.thread === 'waiting') live.thread = 'archived'; });
      }
      if (!host.idle || host.busy || host.failed || host.interaction || host.pending.length) return retryDone(entry, 30_000);
      // Checklist has a read-only RPC. Its thread agent owns todo_write.
      // Consume this display request once, after every approved removal was verified.
      const item = lookup(live(sessionId), entry.conversationId);
      if (item?.finishChecklist && item.doneId === entry.id && item.approved?.archiveTodo) {
        if (!await matches(entry.threadId, sessionId, entry.conversationId)) return retryDone(entry, 300_000);
        const claimed = edit(sessionId, entry.conversationId, (row, session) => {
          if (!row.finishChecklist || row.doneId !== entry.id || dependsOn(session, entry) ||
              !session.done?.some(other => other.id === entry.id && other.thread === 'waiting')) return false;
          delete row.finishChecklist;
          return true;
        });
        if (claimed) {
          const todos: Todo[] = item.approved.steps.map(content => ({ content, status: 'completed' }));
          todos.push({ ...item.approved.archiveTodo, status: 'completed' });
          try { await ports.send(entry.threadId, checklistPrompt(todos, true)); }
          catch { ports.diagnose('checklist_finish', 'unconfirmed'); }
        }
        return retryDone(entry, 10_000);
      }
      // Checkpoint before dispatch. A lost reply or restart is settled by reading BB.
      const claimed = editDone(sessionId, entry.id, (live, session) => {
        // A Reopen of any entry for this Thread keeps it open.
        if (live.thread !== 'waiting' || dependsOn(session, live) ||
            sharing(session, live).some(row => row.thread === 'reopening')) return false;
        live.thread = 'checking';
        return true;
      });
      if (!claimed || disposed) return;
      const outcome = await ports.archive(entry.threadId, sessionId,
        lookup(live(sessionId), entry.conversationId)?.threadBinding ?? entry.conversationId).catch(() => 'unconfirmed' as const);
      if (outcome === 'busy' || outcome === 'dependent' || outcome === 'unavailable') {
        // Nothing was dispatched. Look again later.
        editDone(sessionId, entry.id, live => { if (live.thread === 'checking') live.thread = 'waiting'; });
        return retryDone(entry, outcome === 'busy' ? 30_000 : outcome === 'unavailable' ? 60_000 : 300_000);
      }
      editDone(sessionId, entry.id, live => { if (live.thread === 'checking') live.thread = outcome; });
      if (outcome === 'unconfirmed') ports.diagnose('done_thread_archive', 'unconfirmed');
    });
  }
  /** Settle an archive interrupted by a restart: read BB once, and never dispatch again. */
  function readBackDone(sessionId: string, entry: DoneEntry & { threadId: string; conversationId: string }) {
    return threadTask(entry.threadId, async () => {
      const bound = await matches(entry.threadId, sessionId, entry.conversationId);
      const archived = bound && (await ports.state(entry.threadId)).archived;
      editDone(sessionId, entry.id, live => { if (live.thread === 'checking') live.thread = archived ? 'archived' : 'unconfirmed'; });
      if (!archived) ports.diagnose('done_thread_archive', 'unconfirmed');
    });
  }
  function settleDone(sessionId: string) {
    if (doneRun || disposed) return;
    doneRun = (async () => {
      const now = Date.now();
      let attempts = 0;
      for (const entry of live(sessionId).done ?? []) {
        if (disposed || attempts >= 3) return;
        if (!entry.threadId || !entry.conversationId || threadTasks.has(entry.threadId)) continue;
        const bound = entry as DoneEntry & { threadId: string; conversationId: string };
        if (entry.thread === 'reopening') {
          // A Reopen was interrupted before BB confirmed it. Report it honestly; the owner can reopen again.
          editDone(sessionId, entry.id, live => { if (live.thread === 'reopening') live.thread = 'reopen_unconfirmed'; });
          continue;
        }
        if (entry.thread === 'checking' && (doneRetryAt.get(entry.id) ?? 0) <= now) {
          attempts++;
          await readBackDone(sessionId, bound).catch(() => { retryDone(entry, 60_000); });
          continue;
        }
        if (entry.thread !== 'waiting' || (doneRetryAt.get(entry.id) ?? 0) > now) continue;
        if (dependsOn(live(sessionId), entry)) {
          retryDone(entry, 30_000);
          continue;
        }
        attempts++;
        // A failed read leaves the entry waiting. Look again later rather than on every tick.
        await archiveDone(sessionId, bound).catch(() => {
          retryDone(entry, 60_000);
          if (!disposed) ports.diagnose('done_thread_archive', 'unavailable');
        });
      }
    })().catch(() => { if (!disposed) ports.diagnose('done_thread_archive', 'unavailable'); })
      .finally(() => { doneRun = undefined; });
  }

  /** Unarchive and return a Done entry's BB Thread. Earlier effects are never repeated or approved again. */
  async function reopenDone({ sessionId, doneId }: z.output<typeof doneReopen>) {
    if (disposed) throw new DeckError('Inbox Zero is reloading. Read Done again.');
    const entry = live(sessionId).done?.find(row => row.id === doneId);
    if (!entry) throw new DeckError('This Done entry is unavailable. Read Done again.');
    const { threadId, conversationId } = entry;
    if (!threadId || !conversationId) throw new DeckError('This Done entry has no BB Thread to reopen.');
    // Saved before any request, so no later tick or restart archives this Thread again, including for another
    // Done entry that shares it. An attempt interrupted by a restart is reported as unconfirmed.
    editDone(sessionId, doneId, (live, session) => {
      live.thread = 'reopening';
      for (const row of sharing(session, live)) if (row.thread === 'waiting') row.thread = 'reopening';
    });
    // Runs after any archive already in flight for this Thread.
    const opened = await threadTask(threadId, async () => {
      let confirmed = false;
      try { confirmed = await matches(threadId, sessionId, conversationId) && await ports.reopen(threadId); }
      catch { confirmed = false; }
      editDone(sessionId, doneId, (live, session) => {
        live.thread = confirmed ? 'reopened' : 'reopen_unconfirmed';
        if (confirmed) live.reopenedAt = Date.now();
        // Entries sharing the Thread show its state. An archive read back after a restart is still settled first.
        for (const row of sharing(session, live)) {
          if (row === live || row.thread === 'checking') continue;
          if (row.thread === 'reopening') row.thread = live.thread;
          else if (confirmed) row.thread = 'reopened';
        }
      });
      if (!confirmed) ports.diagnose('done_thread_reopen', 'unconfirmed');
      return confirmed;
    });
    const current = structuredClone(live(sessionId).done!.find(row => row.id === doneId)!);
    return { outcome: opened ? 'opened' as const : 'unconfirmed' as const, ...(opened && { threadId }), entry: current };
  }

  // Discovery -------------------------------------------------------------
  function addPage(session: Session, rows: Membership[]) {
    const { slots } = session.discovery;
    const seen = new Set(slots);
    const retired = new Set(session.retired);
    for (const row of rows) {
      if (seen.has(row.emailId) || retired.has(row.emailId)) continue;
      const candidates = session.conversations.filter(item => providerId(item) === row.conversationId);
      if (candidates.some(item => (item.startingIds ?? item.emailIds).includes(row.emailId))) continue;
      let item = candidates.find(outstanding) ?? candidates.at(-1);
      let knownTopic: string | undefined;
      if (item?.topicOwner?.sessionId && item.topicOwner.sessionId !== session.id) {
        knownTopic = item.topicId;
        item = undefined;
      }
      if (item) {
        const lead = item.coveredBy ? lookup(session, item.coveredBy) : item;
        if (!lead || (item.startingIds ?? item.emailIds).includes(row.emailId) ||
            membersOf(lead).some(member => member.emailIds.includes(row.emailId))) continue;
        if (lead.status === 'done' || lead.status === 'moved') {
          if (session.conversations.some(other => other !== lead && providerId(other) === row.conversationId && outstanding(other))) continue;
          // Keep old decisions/receipts and do not assign completed mail to the next plan.
          const finished = session.conversations.filter(other => other === lead || other.coveredBy === lead.conversationId);
          for (const other of finished) {
            for (const id of [...(other.startingIds ?? []), ...membersOf(other).flatMap(member => member.emailIds)]) retired.add(id);
          }
          session.retired = [...retired];
          knownTopic = lead.topicId;
          item = undefined;
        } else if (lead.later) {
          lead.notice = 'New email arrived. Inbox Zero will check it on Resume.';
          continue;
        } else if (lead.status === 'applying' || lead.status === 'needs_you') {
          const member = membersOf(lead).find(member => member.conversationId === item!.conversationId);
          if (member && !lead.pendingTopicMembers?.some(pending => pending.emailIds.includes(row.emailId))) {
            (lead.pendingTopicMembers ??= []).push({ ...member, emailIds: [row.emailId], source: undefined });
            lead.notice = 'New evidence is waiting for the approved work to settle.';
          }
          continue;
        } else if (lead.status === 'ready' && !lead.refresh ||
            lead.status === 'preparing' && lead.prep === 'pending' && lead.newMail && !launches.has(lead.conversationId)) {
          const member = membersOf(lead).find(member => member.conversationId === item!.conversationId)!;
          member.emailIds = [...member.emailIds, row.emailId];
          item.emailIds = member.emailIds;
          item.startingIds = [...new Set([...(item.startingIds ?? []), ...item.emailIds])];
          if (lead.status === 'ready') {
            const ownerPlan = lead.ownerPlan;
            reprepare(lead, 'New email arrived. Inbox Zero is updating the plan.');
            lead.ownerPlan = ownerPlan;
            lead.requeues = (lead.requeues ?? 0) + 1;
            lead.newMail = {};
            lead.prompts = 0;
          }
        } else if (lead.status !== 'found') continue;
      }
      // Membership is frozen when screening starts.
      if (item?.startingIds) continue;
      if (item) item.emailIds.push(row.emailId);
      else {
        const topicId = session.topics.memberships[row.conversationId]?.topicIds.length === 1 ? knownTopic : undefined;
        const previous = topicId && session.conversations.filter(row =>
          row.topicId === topicId && row.status === 'done' && row.threadId).at(-1);
        const reusable = previous && !session.conversations.some(row => row.threadId === previous.threadId && outstanding(row)) &&
          !session.done?.some(entry => entry.threadId === previous.threadId &&
            ['checking', 'unconfirmed', 'reopening', 'reopen_unconfirmed'].includes(entry.thread ?? ''));
        session.conversations.push({ conversationId: candidates.length ? randomUUID() : row.conversationId,
          ...(candidates.length && { providerConversationId: row.conversationId }), subject: row.subject, emailIds: [row.emailId],
          ...(topicId && { topicId }),
          ...(reusable && previous.threadId && { threadId: previous.threadId, threadBinding: previous.threadBinding ?? previous.conversationId }),
          status: 'found', ...(session.separateConversations?.includes(row.conversationId) && { separate: true as const }) });
      }
      slots.push(row.emailId);
      seen.add(row.emailId);
    }
  }

  // A complete inventory is a hint. Mail can return or a reply can arrive after the query cutoff.
  // Check each owning Plan once, including Plans that hold messages from a peer Mailbox.
  async function checkDepartures(mailbox: Mailbox, present: ReadonlySet<string>) {
    const session = read().session;
    if (disposed || !session || session.mailbox.accountId !== mailbox.accountId) return;
    for (const row of session.conversations) {
      if (!checkable(session, row) || !membersOf(row).some(member =>
        (member.mailboxId ?? session.mailbox.mailboxId) === mailbox.mailboxId &&
        member.emailIds.some(id => !present.has(id) && !row.archivedIds?.includes(id)))) continue;
      if (disposed) return;
      try { await checkTopic(session.id, row.conversationId, true); }
      catch { ports.diagnose('review_departures', 'unavailable'); }
    }
  }

  // Verify waiting mail in bounded batches before freeing slots for screening. These rows have
  // no Plan yet, so a departure is a move, with no Done entry or standing-rule action.
  async function checkQueue(session: Session, present: ReadonlySet<string>, signal: AbortSignal) {
    const waiting = (row: Conversation) => row.status === 'found' && isOpen(row) && !screening.has(row.conversationId) &&
      !row.approved && !row.attention && !row.topicOwner &&
      !row.archivePending && !row.archiveStarted && !row.topicDispute && !row.related?.length;
    const missing = new Map<string, string>();
    for (const row of session.conversations.filter(waiting))
      for (const id of row.emailIds) if (!present.has(id)) missing.set(id, providerId(row));
    const ids = [...missing.keys()];
    const departed = new Set<string>();
    for (let offset = 0; offset < ids.length; offset += pageSize) {
      if (signal.aborted) return;
      const batch = ids.slice(offset, offset + pageSize);
      try {
        const rows = await ports.membership(session.mailbox, batch);
        // Fastmail verifies every requested id, omitting only confirmed notFound messages.
        const absent = new Set(batch);
        if (rows.some(row => !batch.includes(row.emailId) || row.conversationId !== missing.get(row.emailId)) ||
            new Set(rows.map(row => row.emailId)).size !== rows.length) {
          ports.diagnose('review_queue_membership', 'inconsistent');
          continue;
        }
        for (const row of rows) if (row.inFolder) absent.delete(row.emailId);
        for (const id of absent) departed.add(id);
      } catch { if (!signal.aborted) ports.diagnose('review_queue_membership', 'unavailable'); }
    }
    if (!departed.size || signal.aborted) return;
    update(state => {
      if (state.session?.id !== session.id) return;
      for (const row of state.session.conversations.filter(waiting)) {
        const remaining = row.emailIds.filter(id => !departed.has(id) || missing.get(id) !== providerId(row));
        if (remaining.length !== row.emailIds.length) applyMembership(row, remaining);
      }
    });
  }

  async function scanPage(session: Session, signal: AbortSignal) {
    const discovery = session.discovery;
    const save = (change: (current: Session) => void) => {
      if (signal.aborted || disposed) return;
      update(state => { if (state.session?.id === session.id) change(state.session); });
    };
    try {
      const previous = discovery.inventory;
      const next = await ports.page(session.mailbox, discovery.before, previous && { state: previous.state, offset: previous.rows.length }, signal);
      if (next.status === 'changed') return save(current => { delete current.discovery.inventory; });
      const rows = [...(previous?.rows ?? []), ...next.rows];
      if (previous && (previous.state !== next.state || previous.total !== next.total) ||
          new Set(rows.map(row => row.emailId)).size !== rows.length || rows.length > next.total ||
          (!next.rows.length && rows.length !== next.total)) {
        save(current => { delete current.discovery.inventory; });
        ports.diagnose('review_inventory', 'inconsistent');
        throw new DeckError('The folder inventory changed.');
      }
      let skims: Awaited<ReturnType<NonNullable<DeckPorts['skim']>>> = [];
      if (ports.skim) {
        const known = new Set([...(session.retired ?? []), ...session.conversations.flatMap(item => item.startingIds ?? item.emailIds)]);
        const fresh = next.rows.filter(row => !known.has(row.emailId)).map(row => row.emailId);
        if (fresh.length) {
          try { skims = await ports.skim(session.mailbox, fresh); }
          catch { if (!signal.aborted) ports.diagnose('review_mailbox_metadata', 'unavailable'); }
        }
      }
      // A new message can replace an older result. Let an in-flight thread archive settle first.
      while (resultTasks.size && !signal.aborted) await Promise.allSettled([...resultTasks.values()].map(task => task.done));
      save(current => {
        delete current.discovery.loadingError;
        addPage(current, next.rows);
        for (const { emailId, conversationId, inFolder, skim } of skims) {
          const item = lookup(current, conversationId);
          if (skim && inFolder && item?.emailIds.at(-1) === emailId) item.skim = skim;
        }
        if (rows.length === next.total) {
          if (current.archiveReviews?.length)
            returnRemainingMail(current, rows, options.accountPeers?.(current) ?? []);
          current.discovery.total = current.discovery.slots.length;
          delete current.discovery.inventory;
          current.nextDiscoveryAt = Date.now() + (options.discoveryInterval ?? 60_000);
          const at = Date.parse(discovery.before);
          // The trend is sampled. Always expose the last complete provider inventory.
          current.folderCount = { at, total: next.total };
          const observations = current.observations ??= [];
          if (!observations.length || at - observations.at(-1)!.at >= 60_000)
            current.observations = [...observations.slice(-2879), { at, total: next.total }];
        } else current.discovery.inventory = { state: next.state, total: next.total, rows };
      });
      if (signal.aborted || rows.length !== next.total) return;
      const present = new Set(rows.map(row => row.emailId));
      try {
        await checkQueue(live(session.id), present, signal);
        if (signal.aborted) return;
        await Promise.all([checkDepartures(session.mailbox, present),
          options.checkPeerPlans?.(session.id, session.mailbox, present)]);
      } catch { if (!signal.aborted) ports.diagnose('review_departures', 'unavailable'); }
    } catch {
      if (signal.aborted) return;
      retryScanAt = Date.now() + 3000;
      save(current => { current.discovery.loadingError = true; });
    }
  }

  function scanFolder(session: Session) {
    const { discovery } = session;
    if (discovery.total === null && !scan && Date.now() >= retryScanAt) {
      const controller = new AbortController();
      scan = { controller, done: scanPage(session, controller.signal).finally(() => { scan = undefined; }) };
    }
  }

  async function members(session: Session, item: Member) {
    const eligible = new Set<string>();
    for (let offset = 0; offset < item.emailIds.length; offset += pageSize) {
      const batch = item.emailIds.slice(offset, offset + pageSize);
      const rows = await reviewCheck('membership', () => ports.membership({ ...session.mailbox, mailboxId: item.mailboxId ?? session.mailbox.mailboxId }, batch), batch[0]);
      for (const row of rows) {
        if (!row.inFolder) continue;
        if (row.conversationId !== providerId(item)) throw new ReviewCheckError('membership', 'conversation_mismatch', row.emailId);
        eligible.add(row.emailId);
      }
    }
    return item.emailIds.filter(id => eligible.has(id));
  }

  async function conversationMembers(session: Session, item: Conversation, signal: AbortSignal) {
    const { rows } = await reviewCheck('conversation_membership', () =>
      ports.conversation(session.mailbox, session.discovery.before, providerId(item), signal), item.emailIds[0]);
    const observed = new Set(rows.map(row => row.emailId));
    if (rows.some(row => row.conversationId !== providerId(item)) || observed.size !== rows.length)
      throw new ReviewCheckError('conversation_membership', 'source_mismatch');
    return { rows, observed };
  }

  function freezeMembership(session: Session, item: Conversation, evidence: Awaited<ReturnType<typeof conversationMembers>>) {
    const { rows, observed } = evidence;
    if (session.conversations.some(other => other !== item && outstanding(other) &&
      (other.startingIds ?? other.emailIds).some(id => observed.has(id))))
      throw new ReviewCheckError('conversation_membership', 'source_mismatch');
    const { slots } = session.discovery;
    const known = new Set(slots);
    slots.push(...rows.filter(row => !known.has(row.emailId)).map(row => row.emailId));
    // Keep discovered messages that have since moved for receipt recovery and membership checks.
    const retired = new Set([...(session.retired ?? []), ...session.conversations
      .filter(other => other !== item && !outstanding(other))
      .flatMap(other => other.startingIds ?? other.emailIds)]);
    item.emailIds = [...new Set([...rows.map(row => row.emailId), ...item.emailIds])].filter(id => !retired.has(id));
    item.startingIds = item.emailIds;
    if (session.discovery.total !== null) session.discovery.total = slots.length;
  }

  // Standing cleanup ------------------------------------------------------
  function cleanupTarget(session: Session, items: Conversation[]): CleanupTarget {
    const screened = new Set(session.screenedEmailIds);
    return { ...session.mailbox, sessionId: session.id, folder: session.folder, inbox: session.inbox, projectId: session.projectId,
      rows: items.flatMap(item => (item.startingIds ?? item.emailIds)
        .filter(emailId => !screened.has(emailId))
        .map(emailId => ({ emailId, conversationId: providerId(item), subject: item.subject, archived: !item.emailIds.includes(emailId) }))) };
  }

  function loadRules(session: Session) {
    if (cleanupRun || !ports.cleanup) return;
    const cleanup = ports.cleanup;
    const controller = new AbortController();
    const done = (async () => {
      let loaded = null;
      let issue: string | undefined;
      try {
        loaded = await cleanup.load(cleanupTarget(session, []), controller.signal);
        if (!loaded) issue = 'Standing cleanup needs a vault, rules folder, and decision log folder in Inbox Zero Configuration.';
      } catch {
        if (controller.signal.aborted) return;
        ports.diagnose('review_cleanup_rules', 'unavailable_or_invalid');
        issue = 'Standing rules could not be verified. Check the rules folder in Inbox Zero Configuration.';
      }
      if (controller.signal.aborted) return;
      rules = { sessionId: session.id, loaded };
      update(state => {
        if (state.session?.id !== session.id) return;
        if (issue) state.session.cleanup.issue = issue;
        else delete state.session.cleanup.issue;
      });
    })().finally(() => { cleanupRun = undefined; });
    cleanupRun = { controller, done };
  }

  function screenAhead(session: Session) {
    if (cleanupRun) return;
    const wave = windowOf(session).filter(item => item.status === 'found' || item.status === 'screening');
    if (!wave.length) return;
    const loaded = rules?.sessionId === session.id ? rules.loaded : null;
    const standing = loaded?.rules.some(rule => isStandingAction(rule.action)) || wave.some(item => item.screened !== undefined);
    startScreening(session, standing ? wave.slice(0, 1) : wave, loaded);
  }

  function startScreening(session: Session, wave: Conversation[], loaded: NonNullable<typeof rules>['loaded']) {
    const controller = new AbortController();
    // A conversation can still be found while its first membership read is in flight.
    for (const item of wave) screening.add(item.conversationId);
    const done = Promise.all(wave.map(item =>
      screenConversation(session, item, loaded, controller.signal).catch(() => {
        if (!controller.signal.aborted) ports.diagnose('review_cleanup_checkpoint', 'unavailable');
      }))).then(() => {}).finally(() => { screening.clear(); cleanupRun = undefined; });
    cleanupRun = { controller, done };
  }

  async function screenConversation(session: Session, item: Conversation, loaded: NonNullable<typeof rules>['loaded'], signal: AbortSignal) {
    const save = (change: (current: Session, live: Conversation) => void) => {
      if (signal.aborted || disposed) throw new DeckError('Screening stopped.');
      return edit(session.id, item.conversationId, (live, current) => { change(current, live); return live; });
    };
    let inspected = item;
    if (!item.startingIds) {
      try {
        const evidence = await conversationMembers(session, item, signal);
        inspected = save((current, live) => {
          freezeMembership(current, live, evidence);
          live.status = 'screening';
        });
      } catch (error) {
        if (signal.aborted || error instanceof DeckError) return;
        diagnose(session, item, 'conversation_membership', error instanceof ReviewCheckError ? error.reason : 'unavailable', 'blocked');
        save((_current, live) => {
          live.status = 'blocked';
          live.detail = 'Could not verify which Fastmail messages belong to this conversation.';
        });
        return;
      }
    }
    if (ports.cleanup && (loaded?.rules.some(rule => isStandingAction(rule.action)) || inspected.screened !== undefined)) {
      const offset = inspected.screened ?? 0;
      const target = cleanupTarget(session, [inspected]);
      save((_current, live) => { live.screened = offset; });
      try {
        if (target.rows.length > offset) await ports.cleanup.screen(target, loaded, signal, offset, (change, result) => save((current, live) => {
          const { cleanup } = current;
          cleanup.ambiguous += change.ambiguous ?? 0;
          cleanup.blocked += change.blocked ?? 0;
          cleanup.uncertain += change.uncertain ?? 0;
          if (result && live.emailIds.includes(result.emailId)) {
            applyMembership(live, live.emailIds.filter(id => id !== result.emailId), false);
            const trashed = result.action === 'trash';
            if (trashed) (cleanup.trashes ??= []).push(result);
            else {
              cleanup.archives.push(result);
              cleanup.archived++;
            }
            if (!live.emailIds.length) {
              live.status = 'done';
              live.result = { status: 'done', automatic: result.ruleTitle ?? 'Standing rule', standingAction: result.action ?? 'archive',
                sentence: standingResultSentence(result) };
            }
          }
          if (change.screened !== undefined) live.screened = change.screened;
        }), true);
      } catch (error) {
        if (signal.aborted || error instanceof DeckError) return;
        if (!(error instanceof ReviewCheckError && error.stage === 'rule_screen')) ports.diagnose('review_cleanup', 'unavailable');
        save((current, live) => {
          current.cleanup.issue = 'Some standing rules could not be checked. Those messages are available for review.';
          current.cleanup.blocked += target.rows.length - (live.screened ?? 0);
          live.screened = target.rows.length;
        });
      }
    }
    if (signal.aborted) return;
    save((_current, live) => {
      if (live.status !== 'screening' && live.status !== 'found') return;
      live.status = 'preparing';
      live.prep = 'pending';
    });
  }

  // Preparation -----------------------------------------------------------
  async function ensureParent(session: Session) {
    // Concurrent launches share one parent lookup or creation.
    if (parenting?.sessionId !== session.id) parenting = { sessionId: session.id, done: (async () => {
      try {
        const known = read().session?.parentThreadId;
        if (known) {
          // Archiving the parent does not end the review. Review reopens it when an email thread needs grouping.
          await ports.reopen(known);
          return known;
        }
        const parentThreadId = await ports.parent(session.projectId, session.id);
        if (parentThreadId) update(state => { if (state.session?.id === session.id) state.session.parentThreadId = parentThreadId; });
        return parentThreadId;
      } catch {
        ports.diagnose('review_session_thread', 'unconfirmed');
      }
    })().finally(() => { parenting = undefined; }) };
    return parenting.done;
  }

  function failPreparation(session: Session, item: Conversation, stage: string, reason: string,
    detail: string, nextStep?: string, emailId?: string) {
    const updated = edit(session.id, item.conversationId, (live, current) => {
      if (live.status !== 'preparing' ||
          pendingRecheck(live)?.key !== pendingRecheck(item)?.key) return false;
      live.status = 'blocked';
      live.detail = detail;
      live.preparationNextStep = nextStep;
      if (reason === 'mailbox_membership_missing' && stage === 'membership') delete live.originalLink;
      if (reason === 'thread_mismatch') {
        delete live.threadId;
        live.spawnUnconfirmed = true;
      }
      const request = pendingRecheck(live);
      if (request) live.recheck = { key: request.key, status: 'failed' };
      return true;
    });
    if (updated) diagnose(session, item, stage, reason, 'blocked', emailId);
  }

  async function launch(session: Session, initial: Conversation) {
    let item = initial;
    const request = pendingRecheck(initial);
    let stage = 'membership';
    const save = <T>(change: (live: Conversation, current: Session) => T) =>
      edit(session.id, item.conversationId, (live, current) => {
        if (disposed || live.coveredBy || live.status !== 'preparing' ||
            pendingRecheck(live)?.key !== request?.key) throw new DeckError('Preparation changed.');
        return change(live, current);
      });
    const fail = (reason: string, detail: string, nextStep?: string) =>
      failPreparation(session, initial, stage, reason, detail, nextStep);
    try {
      if (request && !item.startingIds) {
        stage = 'conversation_membership';
        const evidence = await conversationMembers(session, item, AbortSignal.timeout(refreshTimeout));
        item = save((live, current) => { freezeMembership(current, live, evidence); return live; });
      }
      stage = 'membership';
      const emailIds = await members(session, item);
      if (request && !emailIds.length && !item.related?.length)
        return fail('mailbox_membership_missing', 'Inbox Zero could not find any of the original messages in this mailbox.',
          'Check the original conversation in Fastmail and confirm which mailbox contains it.');
      if (emailIds.length !== item.emailIds.length) {
        item = save(live => { applyMembership(live, emailIds); return live; });
        if (item.status === 'moved') return;
      }
      stage = 'source';
      let source: MailSnapshot | undefined;
      try {
        source = emailIds.length ? await ports.review.readMail(target(session, item), originalLink => save(live => {
          if (live.emailIds.at(-1) === originalLink.emailId) live.originalLink = originalLink;
        })) : undefined;
      }
      catch (error) {
        // A message can leave after the membership read.
        if (request) throw error;
        const remaining = await members(session, item).catch(() => item.emailIds);
        if (remaining.length === item.emailIds.length) throw error;
        save(live => applyMembership(live, remaining));
        return;
      }
      stage = 'card_context';
      const related = await refreshMembers(session, item);
      if (!source && !related?.some(member => member.source)) {
        save(live => { live.related = related; applyMembership(live, emailIds); });
        return;
      }
      const context: Preparation = { source, related };
      const subject = item.claim?.title ?? source?.mail.message.subject ?? related?.find(member => member.source)?.source?.mail.message.subject ?? item.subject;
      stage = 'thread_lookup';
      const existing = item.threadId ?? await ports.find(session.projectId, session.id, item.conversationId);
      let parent: string | undefined;
      if (existing) {
        stage = 'thread_binding';
        if (!await matches(existing, session.id, item.conversationId)) throw new ReviewCheckError(stage, 'thread_mismatch');
        if (request) {
          save(live => { live.threadId = existing; delete live.spawnUnconfirmed; });
          stage = 'thread_state';
          const host = await ports.state(existing);
          if (host.busy || host.pending.length)
            return fail('thread_busy', 'The BB Thread still has active or queued work.',
              'Wait for that Thread to finish, then recheck preparation.');
        }
        stage = 'thread_reopen';
        if (!await ports.reopen(existing)) throw new ReviewCheckError(stage, 'unconfirmed');
      } else {
        if (item.spawnUnconfirmed)
          return fail('thread_unverified', 'BB could not confirm whether it created the earlier BB Thread.', findThreadStep);
        stage = 'thread_parent';
        parent = await ensureParent(session);
        if (!parent) return fail('parent_unavailable', 'BB could not open the Mailbox’s parent BB Thread.');
      }
      const assigned = save((live, current) => {
        Object.assign(live, context, { subject, preparationId: randomUUID() });
        // Checkpoint dispatch so a restart can check the original thread before attempting recovery.
        live.prep = 'sent';
        live.prompts = (live.prompts ?? 0) + 1;
        if (existing) {
          live.threadId = existing;
          delete live.spawnUnconfirmed;
        } else live.spawnUnconfirmed = true;
        if (request) live.recheck = { key: request.key, status: 'working', dispatchedAt: Date.now() };
        const graph = current.topics;
        return { covered: coverageOf(live), discovery: {
          assigned: live.claim && withHeading(live.claim), completedWork: live.completedWork, inventoryComplete: Boolean(inventory?.complete && inventory.linksComplete),
          topics: graph?.topics.filter(topic => topic.id === live.topicId ||
            graph.memberships[providerId(live)]?.topicIds.includes(topic.id)),
          earlier: [...(current.retiredPlans ?? []), ...current.conversations.flatMap(row => earlier(row) ?? [])]
            .filter(row => row.topicId === live.topicId || graph?.memberships[providerId(live)]?.topicIds.includes(row.topicId)).slice(-10),
        } };
      });
      const prompt = preparePrompt(session.mailbox.accountId, session.folder, item.conversationId,
        assigned.covered, { discovery: assigned.discovery, ...(item.completedWork && { followUp: true }), ...(request ? { recheckKey: request.key } : {}), ...(item.newMail ? { newMail: true, ownerReply: item.newMail.ownerReply } : {}) });
      if (existing) {
        stage = 'thread_send';
        await ports.send(existing, prompt);
        return;
      }
      stage = 'thread_spawn';
      const threadId = await ports.spawn(session.projectId, session.id, item.conversationId, prompt, subject, parent);
      save(live => { live.threadId = threadId; delete live.spawnUnconfirmed; });
    } catch (error) {
      if (disposed || error instanceof DeckError) return;
      const check = error instanceof ReviewCheckError ? error : undefined;
      if (stage === 'thread_spawn' || stage === 'thread_send') {
        // Dispatch might have succeeded. Settle by reading the bound BB conversation.
        diagnose(session, item, stage, check?.reason ?? 'unconfirmed', 'uncertain');
      } else if (stage === 'membership' || stage === 'source') {
        const unstable = check?.reason === 'read_unstable';
        const detail = unstable ? 'The conversation kept changing while Inbox Zero was preparing the Plan.'
          : check?.stage === 'archive_preview' ? 'Inbox Zero could not check how to archive the selected Fastmail messages.'
          : check?.stage === 'conversation_evidence' ? 'Inbox Zero could not verify which Fastmail messages belong to this conversation.'
          : 'Could not verify the original Fastmail messages.';
        failPreparation(session, item, check?.stage ?? stage, check?.reason ?? 'unavailable',
          detail,
          unstable ? 'Recheck preparation to read the conversation again.' :
            request ? 'Check the original messages and mailbox in Fastmail, then recheck preparation.' : undefined, check?.emailId);
      } else {
        const mail = stage === 'conversation_membership' || stage === 'card_context';
        failPreparation(session, item, stage, check?.reason ?? 'unavailable',
          mail ? 'Inbox Zero could not verify the conversation context in Fastmail.' : 'Inbox Zero could not verify the BB Thread preparing this Plan.',
          mail ? 'Check the conversation in Fastmail, then recheck preparation.' :
            'Check the bound BB conversation and its status, then recheck preparation.');
      }
    }
  }

  async function settle(session: Session, item: Conversation) {
    const request = pendingRecheck(item);
    const block = (detail: string, reason: string, nextStep?: string) =>
      failPreparation(session, item, 'finish', reason, detail, nextStep);
    try {
      const threadId = item.threadId ?? await reviewCheck('thread_lookup', () => ports.find(session.projectId, session.id, item.conversationId));
      if (!threadId) return block('Thread creation could not be verified.', 'thread_unverified',
        request ? findThreadStep : undefined);
      if (request && !await matches(threadId, session.id, item.conversationId))
        return block('The Plan’s link to its BB Thread could not be verified.', 'thread_mismatch', findThreadStep);
      if (!item.threadId) edit(session.id, item.conversationId, live => {
        if (live.status === 'preparing' && pendingRecheck(live)?.key === request?.key) {
          live.threadId = threadId;
          delete live.spawnUnconfirmed;
        }
      });
      const host = await reviewCheck('thread_state', () => ports.state(threadId));
      if (request) {
        if (host.archived) return block('The BB Thread was archived before it saved a plan.', 'thread_archived',
          'Open the original BB Thread, then recheck preparation.');
        if (!host.busy && !host.pending.length)
          return block('Preparation ended without marking the plan ready.', host.failed ? 'thread_failed' : 'card_missing',
            'Open the BB conversation to inspect the preparation, then recheck after addressing the issue.');
        if (request.status === 'working' && Date.now() - request.dispatchedAt >= refreshTimeout)
          return block('The BB Thread has not saved a plan within five minutes.', 'timeout',
            'Check the BB conversation for active or queued work before rechecking.');
        return;
      }
      if (host.archived) {
        // The thread (or its parent) was archived mid-preparation. Reopen and ask again a bounded number of times.
        if ((item.prompts ?? 0) < 3) edit(session.id, item.conversationId, live => { if (live.status === 'preparing') live.prep = 'pending'; });
        else block('Preparation was interrupted. Open the thread to see what happened.', 'thread_archived');
        return;
      }
      if (host.busy || host.pending.length) return;
      const remaining = await members(session, item).catch(() => item.emailIds);
      if (!remaining.length && !item.related?.some(member => member.emailIds.length)) {
        edit(session.id, item.conversationId, live => {
          if (live.status === 'preparing') applyMembership(live, remaining);
        });
        return;
      }
      block('Preparation ended without marking the plan ready. Open the thread to see what happened.', host.failed ? 'thread_failed' : 'card_missing');
    } catch (error) {
      if (!request) throw error;
      if (!disposed && !(error instanceof DeckError))
        block('Inbox Zero could not read the BB preparation status.', error instanceof ReviewCheckError ? error.reason : 'unavailable',
          'Check that the BB conversation is accessible, then recheck preparation.');
    }
  }

  function refreshFailed(session: Session, item: Conversation, request: RefreshRequest, reason: string, message: string) {
    const current = read().session;
    const active = current?.id === session.id ? lookup(current, item.conversationId)?.refresh : undefined;
    if (!active || active.status === 'failed' || active.id !== request.id || disposed) return;
    diagnose(session, item, 'context_refresh', reason, 'blocked');
    edit(session.id, item.conversationId, live => { live.refresh = { status: 'failed', message }; });
  }

  async function refreshMembers(session: Session, item: Conversation) {
    if (!item.related?.length) return;
    const related: Member[] = [];
    for (const member of item.related) {
      const emailIds = await members(session, member);
      const source = emailIds.length ? await ports.review.readMail(target(session, member, emailIds)) : undefined;
      related.push({ ...member, emailIds, source });
    }
    return related;
  }

  async function refreshContext(session: Session, item: Conversation) {
    const request = item.refresh;
    if (!request || request.status === 'failed') return;
    if (Date.now() - request.requestedAt >= refreshTimeout) {
      refreshFailed(session, item, request, 'timeout', 'Refreshing context took too long. Try Refresh context again.');
      return;
    }
    const threadId = item.threadId!;
    try {
      const host = await ports.state(threadId);
      if (request.status === 'sent') {
        if (host.archived || !host.busy && !host.pending.length)
          refreshFailed(session, item, request, host.failed ? 'thread_failed' : 'card_missing',
            'The updated plan could not be prepared. Open the conversation or try Refresh context again.');
        return;
      }
      if (!host.archived && (host.busy || host.pending.length)) return;
      const emailIds = await members(session, item);
      const mail = target(session, item, emailIds);
      const related = await refreshMembers(session, item);
      const context: Preparation = { related, source: emailIds.length ? await ports.review.readMail(mail) : undefined };
      if (!await matches(threadId, session.id, item.conversationId) || !await ports.reopen(threadId))
        throw new ReviewCheckError('context_refresh', 'thread_unverified');
      const prompt = edit(session.id, item.conversationId, (live, current) => {
        if (live.refresh?.status !== 'queued' || live.refresh.id !== request.id ||
            !live.revision) return;
        if (!context.source && !related?.some(member => member.source)) {
          live.related = related;
          return applyMembership(live, emailIds);
        }
        live.refresh = { ...request, status: 'sent', preparation: context, emailIds };
        return preparePrompt(session.mailbox.accountId, session.folder, item.conversationId,
          coverageOf({ ...live, ...context, emailIds }), { refreshId: request.id,
            ...(live.completedWork && { followUp: true, discovery: { completedWork: live.completedWork } }) });
      });
      if (prompt) await ports.send(threadId, prompt);
    } catch (error) {
      refreshFailed(session, item, request, error instanceof ReviewCheckError ? error.reason : 'unavailable',
        'Could not refresh this email’s context. Check the conversation and try Refresh context again.');
    }
  }

  type ChecklistObservation = { todos?: Todo[]; issue?: Conversation['checklistIssue'] };
  function observeChecklist(sessionId: string, item: Conversation, observation: ChecklistObservation) {
    observeChecklists(sessionId, [{ item, observation }]);
  }

  function observeChecklists(sessionId: string, results: {
    item: Conversation; observation: ChecklistObservation; keyed?: Progress;
  }[]) {
    // Read after the batch settles. Share the checked revision only until a save,
    // which can also change other rows through transactional Topic ownership.
    let state: DeckState | undefined;
    for (let { item, observation, keyed } of results) {
      if (disposed) return;
      state ??= read();
      const current = state.session;
      const row = current?.id === sessionId ? lookup(current, item.conversationId) : undefined;
      if (!row || row.ownerPlan || row.status !== item.status || row.revision !== item.revision || row.threadId !== item.threadId ||
          row.approved?.requestId !== item.approved?.requestId) continue;
      // The old Checklist may still be visible while the agent initializes the revised one.
      if (row.approved?.revised && observation.todos && !isDeepStrictEqual(row.approved.steps, planSteps(observation.todos))) {
        if (row.todos) ports.diagnose('plan_drift', 'changed');
        observation = { todos: undefined };
      }
      if (row.checklistIssue === observation.issue && isDeepStrictEqual(row.todos, observation.todos)) continue;
      if (observation.issue && row.checklistIssue !== observation.issue) ports.diagnose('plan_read', observation.issue);
      if (row.approved && observation.todos && !isDeepStrictEqual(row.approved.steps, planSteps(observation.todos)) &&
          !isDeepStrictEqual(row.todos && planSteps(row.todos), planSteps(observation.todos))) ports.diagnose('plan_drift', 'changed');
      update(() => {
        if (row.status === 'ready' && !isDeepStrictEqual(row.todos && planSteps(row.todos),
          observation.todos && planSteps(observation.todos))) row.revision = randomUUID();
        savePlan(row, observation.todos, observation.issue, keyed);
        if (row.approved?.revised && !row.progress) row.progress = { done: 0, total: row.approved.steps.length };
      }, state);
      state = undefined;
    }
  }

  function checklistFailure(error: unknown) {
    return error instanceof ReviewCheckError && error.reason === 'invalid_response' ? 'invalid_response' : 'unavailable';
  }

  async function readPlan(threadId: string) {
    try {
      const keyed = await ports.progress([threadId]);
      if (!Object.hasOwn(keyed, threadId)) return { issue: 'invalid_response' as const };
    } catch (error) {
      return { issue: checklistFailure(error) } as const;
    }
    return readChecklist(threadId);
  }

  async function observePlans(session: Session) {
    const rows = session.conversations.filter(item => !item.coveredBy && !item.ownerPlan && item.threadId &&
      (item.status === 'ready' || item.status === 'applying'));
    // Read keyed progress in batches. Read full steps too: progress can stay identical when a step is reworded or reordered.
    for (let offset = 0; offset < rows.length; offset += 25) {
      const batch = rows.slice(offset, offset + 25);
      const keys = batch.map(item => item.threadId!);
      let keyed: Record<string, Progress>;
      try { keyed = await ports.progress(keys); }
      catch (error) {
        const issue = checklistFailure(error);
        observeChecklists(session.id, batch.map(item => ({ item, observation: { issue } })));
        continue;
      }
      const results = await Promise.all(batch.map(async item => {
        const id = item.threadId!;
        if (!Object.hasOwn(keyed, id)) return { item, observation: { issue: 'invalid_response' as const } };
        // A write between the reads can make the summary stale. The full list is authoritative.
        return { item, observation: await readChecklist(id), keyed: keyed[id] };
      }));
      observeChecklists(session.id, results);
    }
  }

  const idle = (host: ThreadState) => !host.busy && !host.pending.length && !host.interaction;
  const complete = (approved: Approved, todos: Todo[] | undefined) =>
    Boolean(todos && (todos.length || !approved.steps.length) && todos.every(todo => todo.status === 'completed') &&
      (!(approved.revised || approved.archiveTodo) || isDeepStrictEqual(approved.steps, planSteps(todos))));
  const finished = (item: Conversation, archiveState: Result['archiveState'], sentence: string) => {
    item.status = 'done';
    item.result = { status: 'done', archiveState, sentence };
    delete item.attention;
    delete item.ownerAction;
  };
  function archiveStopped(session: Session, item: Conversation, reason: string, count: number) {
    ports.diagnose('plan_archive', reason);
    const dispatched = item.archiveStarted && !['changed', 'skipped', 'permanent', 'retryable'].includes(reason);
    const state = count ? 'partial' : dispatched ? 'unconfirmed' : 'not_run';
    const detail = count ? `Archived ${count} of ${emailCount(item)} emails.` :
      dispatched ? 'The archive could not be confirmed.' : 'The reviewed email could not be verified for archive.';
    edit(session.id, item.conversationId, (row, current) => {
      const receipt = row.approved && current.receipts?.[row.approved.requestId];
      if (receipt?.approval.learn) receipt.learningSettled = true;
      row.status = 'needs_you';
      row.result = { status: 'needs_you', archiveState: state, sentence: detail };
      row.attention = { reason: detail, nextStep: 'Check the original in Fastmail and decide whether to archive it.' };
    });
  }

  async function describeConversationUpdate(mail: Pick<MailTarget, 'accountId' | 'anchorId'>, ids: string[]): Promise<ConversationUpdate> {
    try { return await ports.review.conversationUpdate(mail, ids); }
    catch (error) {
      ports.diagnose('conversation_update', error instanceof ReviewCheckError ? error.reason : 'unavailable');
      return {};
    }
  }

  /**
   * Prepare the updated conversation again in the same review thread.
   * New mail always does. A changed email does at most requeueLimit times automatically; the next change stops for the owner.
   */
  function requeueRow(row: Conversation, current: Session, additions: Map<string, string[]>, update: ConversationUpdate,
    changed = false) {
    const receipt = row.approved && current.receipts?.[row.approved.requestId];
    if (receipt?.approval.learn) receipt.learningSettled = true;
    for (const key of ['approved', 'ownerAction', 'attention', 'awaitingInteraction', 'originalLink'] as const) delete row[key];
    delete row.archiveOnly;
    // New mail in the folder joins the review, so the next plan's archive covers it.
    for (const member of membersOf(row)) {
      member.emailIds = [...new Set([...member.emailIds, ...(additions.get(memberKey(current, member)) ?? additions.get(providerId(member)) ?? [])])];
      const claimed = lookup(current, member.conversationId);
      if (claimed?.coveredBy === row.conversationId) {
        claimed.emailIds = member.emailIds;
        claimed.startingIds = [...new Set([...(claimed.startingIds ?? []), ...member.emailIds])];
      }
    }
    if (row.startingIds) row.startingIds = [...new Set([...row.startingIds, ...row.emailIds])];
    if (changed && (row.changes ?? 0) >= requeueLimit) {
      stopRequeue(row);
      return 'keeps_changing' as const;
    }
    // Keep the owner's unapproved edits. The updated card asks the owner to check them.
    const ownerPlan = row.ownerPlan;
    reprepare(row, changed ? changedNotice : newMailNotice(update, true));
    if (ownerPlan) row.ownerPlan = ownerPlan;
    row.newMail = update;
    row.requeues = (row.requeues ?? 0) + 1;
    if (changed) row.changes = (row.changes ?? 0) + 1;
    row.prompts = 0;
    return 'requeued' as const;
  }
  function requeueBeforeDispatch(row: Conversation & { approved: Approved }, current: Session, found: Freshness) {
    if (row.pendingTopicMembers?.length) {
      mergeTopicMembers(current, row, row.pendingTopicMembers);
      delete row.pendingTopicMembers;
    }
    // These steps were approved but never dispatched. Restore them as a proposal.
    const approved = row.approved;
    if (approved.revised) {
      const incoming = row.ownerPlan;
      row.ownerPlan = { revision: randomUUID(), todos: approved.steps.map(content => ({ content, status: 'pending' })) };
      mergeOwnerEdits(row, incoming);
    }
    const outcome = requeueRow(row, current, found.additions, found.update, Boolean(found.changed || found.departed));
    return outcome === 'keeps_changing' ? 'limit' : found.additions.size ? 'new_mail' : 'changed';
  }

  /** Compare a Topic's emails with Fastmail: what can still be archived, new mail, changes in place and departures. */
  async function freshness(session: Session, item: Conversation, signal: AbortSignal): Promise<Freshness> {
    const found: Freshness = { sources: [], additions: new Map(), update: {}, departed: false };
    const rememberUpdate = ({ incomingSender, ownerReply }: ConversationUpdate) => {
      if (incomingSender) found.update.incomingSender ??= incomingSender;
      if (ownerReply) found.update.ownerReply ??= ownerReply;
    };
    for (const original of membersOf(item)) {
      const ids = original.emailIds.filter(id => !item.archivedIds?.includes(id));
      if (!ids.length) continue;
      const member = ids.length === original.emailIds.length ? original : {
        ...original, emailIds: ids, source: original.source && { ...original.source,
          sources: original.source.sources.filter(source => ids.includes(source.emailId)) },
      };
      const mail = target(session, member);
      const mailbox = { ...session.mailbox, mailboxId: mail.mailboxId };
      const present = await members(session, member);
      const inFolder = async () => {
        const { rows } = await reviewCheck('conversation_membership', () =>
          ports.conversation(mailbox, new Date().toISOString(), providerId(member), signal), member.emailIds[0]);
        if (rows.some(row => row.conversationId !== providerId(member)))
          throw new ReviewCheckError('archive', 'conversation_mismatch');
        return rows.map(row => row.emailId);
      };
      if (!present.length) {
        if (member.emailIds.length) found.departed = true;
        const ids = await inFolder();
        if (ids.length) {
          found.additions.set(memberKey(session, member), ids);
          rememberUpdate(await describeConversationUpdate(mail, ids));
        }
        else if (item.related?.length && member.source) {
          // Another member can still be waiting even though these messages moved elsewhere.
          const check = await ports.review.movedSource(mail, member.source);
          if (check.status === 'new_mail') {
            found.additions.set(memberKey(session, member), []);
            rememberUpdate(check);
          }
        }
      } else if (present.length !== member.emailIds.length || !member.source) {
        found.changed = 'membership_changed';
      } else {
        const snapshot = await ports.review.readMail(mail);
        const check = await ports.review.archiveSource(mail, member.source, snapshot);
        if (check.status === 'changed') found.changed ??= 'source_changed';
        else if (check.status === 'new_mail') {
          found.additions.set(memberKey(session, member), await inFolder());
          rememberUpdate(check);
        } else found.sources.push(...snapshot.sources);
      }
    }
    return found;
  }

  function confirmArchive(row: Conversation, emailId: string) {
    (row.archivedIds ??= []).push(emailId);
    row.archivedCount = row.archivedIds.length;
    delete row.archivePending;
  }

  async function applyScopedPlan(session: Session, item: Conversation, signal: AbortSignal) {
    const approved = item.approved!;
    const relevant = (row: Conversation) => !row.coveredBy && !row.topicDispute && row.status === 'applying' && row.approved?.requestId === approved.requestId;
    const checkpoint = (change: (row: Conversation, current: Session) => void) =>
      edit(session.id, item.conversationId, (row, current) => {
        if (!relevant(row)) throw new DeckChanged('The approved Plan changed.');
        change(row, current);
        return row;
      });
    if (item.archivePending) {
      const { source, requestId } = item.archivePending;
      const outcome = requestId === approved.requestId && await ports.review.reconcileArchive?.(source, item.archivePending.removeMailboxIds ?? item.archivePending.mailboxId ?? session.mailbox.mailboxId, signal);
      if (signal.aborted) return;
      if (outcome !== 'confirmed') return archiveStopped(session, item, 'dispatch_unconfirmed', item.archivedIds?.length ?? 0);
      item = checkpoint(row => confirmArchive(row, source.emailId));
    }
    const found = await freshness(session, item, signal);
    if (found.additions.size || found.changed || lookup(live(session.id), item.conversationId)?.pendingTopicMembers?.length) {
      const outcome = checkpoint((row, current) => {
        row.completedWork = [...new Set([...(row.completedWork ?? []), ...approved.steps])];
        mergeTopicMembers(current, row, row.pendingTopicMembers ?? []);
        delete row.pendingTopicMembers;
        requeueRow(row, current, found.additions, found.update, Boolean(found.changed));
      });
      ports.diagnose('plan_requeue', outcome.status === 'blocked' ? 'limit' : found.additions.size ? 'new_mail' : 'changed');
      return;
    }
    let exactSteps = Boolean(item.archiveOnly && !approved.steps.length);
    if (!item.archiveOnly) {
      const latest = await readPlan(item.threadId!);
      const host = await ports.state(item.threadId!);
      observeChecklist(session.id, item, latest);
      if (!idle(host) || host.failed || !complete(approved, latest.todos)) return;
      if (approved.learning) exactSteps = isDeepStrictEqual(approved.steps, planSteps(latest.todos!));
    }
    const byEmail = new Map(found.sources.map(source => [source.emailId, source]));
    for (const removal of approved.removals ?? removals(session, item, approved.archiveIds)) {
      const source = byEmail.get(removal.emailId);
      if (!source) continue;
      signal.throwIfAborted();
      const removeMailboxIds = removal.mailboxIds;
      if (!removeMailboxIds.every(id => source.mailboxIds.includes(id)))
        return archiveStopped(session, item, 'membership_changed', item.archivedIds?.length ?? 0);
      const scope = removeMailboxIds.length === 1 ? removeMailboxIds[0] : removeMailboxIds;
      let claimed = false;
      item = checkpoint((row, current) => {
        if (row.archivePending || row.pendingTopicMembers?.length || row.ownerAction || !planClaims(current).archiveScope(row).includes(source.emailId)) return;
        row.archiveStarted = true;
        row.archivePending = { source, requestId: approved.requestId, removeMailboxIds };
        claimed = true;
      });
      if (!claimed) continue;
      const outcome = await ports.review.archive(source, scope, signal).catch(() => 'uncertain');
      if (signal.aborted) return;
      if (outcome !== 'confirmed') {
        if (['changed', 'skipped', 'retryable', 'permanent'].includes(outcome))
          item = checkpoint(row => { delete row.archivePending; });
        return archiveStopped(session, item, outcome, item.archivedIds?.length ?? 0);
      }
      item = checkpoint(row => confirmArchive(row, source.emailId));
    }
    checkpoint((row, current) => {
      if (row.pendingTopicMembers?.length) {
        mergeTopicMembers(current, row, row.pendingTopicMembers);
        delete row.pendingTopicMembers;
        row.completedWork = [...new Set([...(row.completedWork ?? []), ...approved.steps])];
        requeueRow(row, current, new Map(), {});
        return;
      }
      const receipt = current.receipts?.[approved.requestId];
      const learningWasSettled = receipt?.learningSettled;
      if (receipt?.approval.learn) receipt.learningSettled = true;
      const present = new Set(found.sources.map(source => source.emailId));
      const needsApproval = planClaims(current).archiveScope(row).some(id => present.has(id));
      if (needsApproval) {
        // Other Plans may have finished since this Approval. Offer the newly
        // available scope, without running completed work again.
        row.completedWork = [...new Set([...(row.completedWork ?? []), ...approved.steps])];
        row.status = 'ready';
        row.archiveOnly = true;
        row.revision = randomUUID();
        row.notice = 'The other work is complete. Review the remaining archive.';
        if (row.lesson) row.lesson = { ...row.lesson, revision: randomUUID(), pending: false };
        delete row.approved;
        delete row.archiveStarted;
        row.ownerPlan = { revision: randomUUID(), todos: [] };
        return;
      }
      const count = row.archivedIds?.length ?? 0;
      const held = [...present].some(id => !row.archivedIds?.includes(id));
      finished(row, count ? 'confirmed' : held ? 'not_run' : 'already_moved', count ?
        (count === 1 ? 'Archived the email.' : `Archived ${count} emails.`) + (held ? ' Shared email was held for the other Plan.' : '') :
        held ? 'Plan completed. Shared email was held for the other Plan.' : `Already moved out of ${folderName(current)} before Inbox Zero archived it.`);
      if (approved.archiveTodo && approved.archiveIds.every(id => row.archivedIds?.includes(id)))
        row.finishChecklist = true;
      if (!approved.learning || learningWasSettled || !exactSteps || found.departed) return;
      const confirmedHeld = [...present].filter(id => !row.archivedIds?.includes(id));
      if (receipt && !receipt.example && row.threadId && row.brief && row.claim &&
          approved.archiveIds.every(id => row.archivedIds?.includes(id)) &&
          isDeepStrictEqual(confirmedHeld.sort(), [...approved.learning.held].sort()) &&
          approved.learning.scope === ports.learningScope?.(current.id, current.parentThreadId) &&
          approved.learning.epoch === ports.learningEpoch?.(current.id)) {
        // Store evidence with the approval in the same save as its verified finish, before Done archives the thread.
        const { heading } = withHeading(row.claim);
        receipt.example = {
          ...(approved.learning.lesson && { preference: approved.learning.lesson.text }),
          id: approved.requestId, planId: approved.planId, thread: row.threadId, at: Date.now(),
          brief: row.brief.brief.slice(0, 1600), heading, screening: row.claim.screening,
          steps: approved.steps.slice(0, 8), stepCount: approved.steps.length,
          archiveOnly: !row.completedWork?.length && !approved.steps.length && approved.archive,
          ...(row.completedWork?.length && { completedEarlier: row.completedWork.slice(0, 8) }),
          coveredConversations: approved.covered.length,
          coveredEmails: new Set(approved.covered.flatMap(member => member.emailIds)).size,
          archivedEmails: approved.archiveIds.length, heldEmails: confirmedHeld.length,
          match: exampleMatch(membersOf(row).flatMap(member => {
            const mail = member.source?.mail;
            return (member.source?.messages ?? (mail ? [mail.message] : [])).map(message => ({
              subject: message.subject,
              sender: row.originalsRead?.find(original => original.id === message.id)?.sender ?? message.sender ??
                (mail?.message.id === message.id ? mail.sender : undefined),
            }));
          }), heading + ' ' + row.brief.brief),
        };
      }
    });
  }

  async function reconcileArchive({ sessionId, conversationId }: z.output<typeof skip>) {
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    const pending = item?.archivePending;
    if (!item || !pending || item.status !== 'needs_you' || item.approved?.requestId !== pending.requestId)
      throw new DeckChanged('There is no uncertain archive to verify for this Plan.');
    const outcome = await ports.review.reconcileArchive?.(pending.source, pending.removeMailboxIds ?? pending.mailboxId ?? session.mailbox.mailboxId, AbortSignal.timeout(15_000));
    if (outcome !== 'confirmed') throw new DeckError('Fastmail could not confirm the earlier archive. Its receipt is still available.');
    edit(sessionId, conversationId, row => {
      if (row.status !== 'needs_you' || row.archivePending?.requestId !== pending.requestId ||
          row.archivePending.source.emailId !== pending.source.emailId) throw new DeckChanged('The archive receipt changed.');
      confirmArchive(row, pending.source.emailId);
      delete row.attention;
      delete row.result;
      if (!row.topicDispute) row.status = 'applying';
    });
    wake();
    return view();
  }

  async function dispatch(session: Session, item: Conversation) {
    const approved = item.approved!;
    const dispatching = (row: Conversation | undefined, state: Approved['dispatch']): row is Conversation & { approved: Approved } =>
      Boolean(row && !row.coveredBy && !row.topicDispute && row.status === 'applying' &&
        row.approved?.requestId === approved.requestId && row.approved.dispatch === state);
    const needsRequeue = (row: Conversation, found: Freshness) =>
      row.pendingTopicMembers?.length || found.additions.size || found.changed || found.departed;

    // A failure here can be retried without reopening the thread or recording a send attempt.
    const found = await freshness(session, item, AbortSignal.timeout(refreshTimeout));
    const requeued = edit(session.id, item.conversationId, (row, current) => {
      if (!dispatching(row, 'queued'))
        throw new DeckChanged('The Approval dispatch changed.');
      if (needsRequeue(row, found)) return requeueBeforeDispatch(row, current, found);
      row.approved.dispatch = 'sending';
    });
    if (requeued) {
      ports.diagnose('plan_requeue', requeued);
      return;
    }

    let outcome: Approved['dispatch'] = 'uncertain';
    try {
      if (await matches(item.threadId!, session.id, item.conversationId) && await ports.reopen(item.threadId!)) {
        // Reopening takes time. Check the mail again after the sending checkpoint.
        const evidence = await freshness(session, item, AbortSignal.timeout(refreshTimeout));
        const row = lookup(live(session.id), item.conversationId);
        if (!dispatching(row, 'sending')) return;
        if (needsRequeue(row, evidence)) {
          const requeued = edit(session.id, item.conversationId, (current, board) => {
            if (dispatching(current, 'sending')) return requeueBeforeDispatch(current, board, evidence);
          });
          if (requeued) ports.diagnose('plan_requeue', requeued);
          return;
        }
        await ports.send(item.threadId!, approvedPrompt(approved));
        outcome = 'sent';
      }
    } catch {
      // A lost send reply can already have delivered approval. Never replay the turn.
    }
    if (outcome === 'uncertain') ports.diagnose('plan_approval_delivery', 'unconfirmed');
    edit(session.id, item.conversationId, row => {
      if (row.approved?.requestId === approved.requestId && row.approved.dispatch === 'sending') row.approved.dispatch = outcome;
    });
  }

  function startScopedExecution(session: Session, item: Conversation) {
    const controller = new AbortController();
    const done = applyScopedPlan(session, item, controller.signal)
      .catch(error => {
        if (!(error instanceof DeckChanged) && !controller.signal.aborted)
          archiveStopped(session, item, error instanceof ReviewCheckError ? error.reason : 'unconfirmed', item.archivedIds?.length ?? 0);
      }).finally(() => { execution = undefined; });
    execution = { controller, done };
  }

  async function applyNext(session: Session) {
    const applying = session.conversations.filter(row => !row.coveredBy && !row.topicDispute && row.status === 'applying' && row.approved && row.threadId);
    for (const item of applying) {
      if (disposed) return;
      try {
        if (item.approved!.dispatch === 'queued') {
          await dispatch(session, item);
          continue;
        }
        if (item.archivePending || item.archiveStarted || item.archiveOnly) {
          if (!execution) startScopedExecution(session, item);
          continue;
        }
        const host = await ports.state(item.threadId!);
        const current = lookup(live(session.id), item.conversationId);
        if (current?.status !== 'applying' || current.approved?.requestId !== item.approved!.requestId) continue;
        let attention: OwnerAction | undefined;
        if (host.interaction) attention = { reason: 'The BB conversation is waiting for your response.', nextStep: 'Open the conversation and respond to its request.' };
        else if (idle(host)) {
          attention = current.ownerAction;
          if (!attention && (current.checklistIssue || !complete(current.approved, current.todos) || host.failed || current.approved.dispatch !== 'sent'))
            attention = {
              reason: current.checklistIssue ? 'Inbox Zero cannot read the approved plan’s progress.' :
                current.approved.dispatch !== 'sent' ? 'Inbox Zero could not confirm delivery of the approval.' :
                host.failed ? 'The BB conversation stopped with an error.' : 'The conversation is idle with unfinished steps.',
              nextStep: 'Open the conversation and check what remains before continuing.',
            };
        }
        if (!isDeepStrictEqual(current.attention, attention) || Boolean(current.awaitingInteraction) !== Boolean(host.interaction))
          edit(session.id, item.conversationId, row => {
            row.attention = attention;
            row.awaitingInteraction = host.interaction ? true : undefined;
          });
        if (!idle(host) || attention || execution) continue;
        startScopedExecution(session, current);
      } catch {
        ports.diagnose('plan_thread_state', 'unavailable');
      }
    }
  }

  const keepThreadOpen = (session: Session, item: Conversation) => session.conversations.some(row =>
    row !== item && row.threadId === item.threadId && outstanding(row)) || session.done?.some(entry =>
    entry.threadId === item.threadId && ['reopening', 'reopened', 'reopen_unconfirmed'].includes(entry.thread ?? ''));
  const requestedThreadArchive = (row: Conversation) => row.archiveThread || row.status === 'moved' && row.threadId && !row.chatArchive;

  async function archiveThread(session: Session, item: Conversation) {
    const { threadId, conversationId } = item;
    if (resultTasks.has(conversationId) || threadId && keepThreadOpen(session, item)) return;
    if (!threadId) {
      if (item.archiveThread) edit(session.id, conversationId, live => { delete live.archiveThread; });
      return;
    }
    await runResultTask(conversationId, () => threadTask(threadId, async () => {
      const current = live(session.id);
      const row = lookup(current, conversationId);
      if (disposed || !row || row.threadId !== threadId || keepThreadOpen(current, row)) return;
      if (row.status !== 'moved' && !row.coveredBy || row.resultArchived) {
        if (row.archiveThread) edit(session.id, conversationId, live => { delete live.archiveThread; });
        return;
      }
      if (!requestedThreadArchive(row) && row.chatArchive !== 'busy') return;
      // Checkpoint before dispatch. A lost reply or restart is reconciled by reading BB.
      edit(session.id, conversationId, live => {
        live.chatArchive = 'checking';
        delete live.archiveThread;
      });
      const result = await ports.archive(threadId, session.id, row.threadBinding ?? conversationId).catch(() => 'unconfirmed' as const);
      // Nothing was dispatched when a read failed first. Look again like a busy Thread.
      const outcome = result === 'unavailable' ? 'busy' as const : result;
      edit(session.id, conversationId, live => { live.chatArchive = outcome; });
      if (outcome === 'dependent' || outcome === 'unconfirmed') ports.diagnose('review_thread_archive', outcome);
    }));
  }

  let nextArchiveCheck = 0;
  async function reconcileMovedArchives(session: Session) {
    const now = Date.now();
    const checkReadBack = now >= nextArchiveCheck;
    if (checkReadBack) nextArchiveCheck = now + 30_000;
    await Promise.all(session.conversations.map(async item => {
      if (requestedThreadArchive(item)) return archiveThread(session, item);
      if (item.status !== 'moved' && !item.coveredBy || !item.threadId || item.resultArchived || item.chatArchive === 'archived') return;
      if (item.chatArchive === 'busy') {
        if (keepThreadOpen(session, item)) return;
        const host = await ports.state(item.threadId);
        if (!host.archived && (!host.idle || host.pending.length || host.interaction)) return;
        return archiveThread(session, item);
      }
      if (!checkReadBack) return;
      if (!await matches(item.threadId, session.id, item.conversationId)) return;
      const host = await ports.state(item.threadId);
      if (host.archived) edit(session.id, item.conversationId, live => { live.chatArchive = 'archived'; });
      else if (item.chatArchive === 'checking') edit(session.id, item.conversationId, live => { live.chatArchive = 'unconfirmed'; });
    }).map(task => task.catch(() => ports.diagnose('review_thread_archive', 'unavailable'))));
  }

  async function tick() {
    let session = read().session;
    if (!session || disposed) return;
    await observePlans(session);
    session = read().session;
    if (!session || disposed) return;
    if (session.discovery.total !== null && Date.now() >= (session.nextDiscoveryAt ?? 0)) {
      update(state => {
        const current = state.session!;
        current.discovery = { before: new Date().toISOString(), total: null, slots: [] };
      });
      rules = undefined;
      session = read().session!;
    }
    await Promise.all(session.conversations.filter(item => !item.coveredBy && item.status === 'preparing' && item.prep === 'sent' &&
      !launches.has(item.conversationId)).map(item => settle(session!, item).catch(error => {
      diagnose(session!, item, 'reconcile_' + (error instanceof ReviewCheckError ? error.stage : 'thread'),
        error instanceof ReviewCheckError ? error.reason : 'unavailable', 'uncertain');
    })));
    session = read().session;
    if (!session || disposed) return;
    // Recheck only the flagged preparation the owner selected.
    const pending = session.conversations.find(item => !item.coveredBy && item.prep === 'pending' && pendingRecheck(item) &&
      !launches.has(item.conversationId));
    if (pending) startPreparation(session, pending);
    scanFolder(session);
    void checkInventory(session.id);
    const refreshes = session.conversations;
    for (const current of refreshes) {
      if (!current?.refresh || current.refresh.status === 'failed' || launches.has(current.conversationId)) continue;
      const refreshSession = session;
      const run = refreshContext(refreshSession, current).finally(() => { launches.delete(current.conversationId); });
      launches.set(current.conversationId, run);
    }
    if (ports.cleanup && rules?.sessionId !== session.id) loadRules(session);
    else screenAhead(session);
    const window = windowOf(session);
    const undecided = window.find(item => !item.selected);
    for (const item of window) {
      if (item.status !== 'preparing' || item.prep !== 'pending' || pendingRecheck(item) || launches.has(item.conversationId)) continue;
      if (!item.selected && item !== undecided) continue;
      startPreparation(session, item);
    }
    await applyNext(session);
    await reconcileMovedArchives(session);
    settleDone(session.id);
  }

  function startPreparation(session: Session, item: Conversation) {
    const run = launch(session, item).finally(() => { launches.delete(item.conversationId); wake(); });
    launches.set(item.conversationId, run);
  }

  function wake() {
    if (disposed) return;
    if (!working) working = tick().catch(() => ports.diagnose('deck_tick', 'unavailable')).finally(() => { working = undefined; });
    return working;
  }

  async function syncChecklist(input: z.output<typeof deckRpc.deckSyncChecklist.input>, callingThread?: string) {
    const { sessionId, conversationId, fingerprint } = input;
    const item = lookup(live(sessionId), conversationId);
    if (!item?.threadId || !await matches(item.threadId, sessionId, conversationId) ||
        callingThread !== item.threadId && !idle(await ports.state(item.threadId))) throw new DeckChanged('Wait until the review thread is idle.');
    const row = view().session!.conversations.find(row => row.conversationId === conversationId);
    if (!row || row.threadId !== item.threadId || row.later || row.refresh || row.card?.plan.state !== 'available' ||
        row.card.plan.fingerprints.archive !== fingerprint) throw new DeckChanged('The Plan changed. Look again.');
    const todos = proposedChecklist(row)!;
    if (todos.length > 50) throw new DeckError('Shorten the Plan to make room for the archive.');
    if (callingThread === item.threadId) return { requested: true as const, checklist: todos };
    try { await ports.send(item.threadId, checklistPrompt(todos)); }
    catch {
      ports.diagnose('checklist_sync', 'unconfirmed');
      throw new DeckError('Could not confirm the Checklist request. Check the thread.');
    }
    return { requested: true as const };
  }

  function threadReview(conversationId: string, threadId: string) {
    const { session } = read();
    if (!session) return null;
    const bound = (row: Conversation) => row.threadId === threadId && (row.threadBinding ?? row.conversationId) === conversationId;
    const item = session.conversations.find(row => bound(row) && outstanding(row)) ??
      session.conversations.find(row => bound(row) && row.result?.archiveState === 'already_moved');
    if (!item) return null;
    return { sessionId: session.id, conversationId: item.conversationId, folder: session.folder };
  }
  {
    // Outcomes recorded before Done existed move into Done once, in one save.
    const saved = store.read();
    // Saved sessions are typed as the current version; version 8 is read from storage before Done existed.
    if (saved.session && (saved.session.version as number) === 8) {
      upgradeOutcomes(saved.session);
      saved.revision++;
      store.save(saved);
      ports.diagnose('done_upgrade', 'recorded');
    }
  }
  return { view, summary, checkDepartures, threadReview, syncChecklist, start, email, open, approve, revise, changeLesson, resolveEdits, skip: skipCard, refresh: refreshCard, recheck: recheckPreparation, openThread, markDone,
    done: doneList, reopen: reopenDone,
    reviewNext, later, resume, associations, associationOptions, changeAssociation, correctTopics, recheckAssociation, topicContext, matchCandidates, reconcileArchive,
    ready, waitForOwner, owns, wake, searchMail, selectGroup, regroupReview, reviewOriginal,
    async dispose() {
      disposed = true;
      halt();
      execution?.controller.abort();
      await Promise.all([working, scan?.done, execution?.done, cleanupRun?.done, inventoryTask, ...launches.values()]);
      await Promise.allSettled([...resultTasks.values()].map(task => task.done));
      await Promise.allSettled([doneRun, ...threadTasks.values()]);
      await Promise.allSettled(opening.values());
      await Promise.allSettled(checks.values());
    } };
}

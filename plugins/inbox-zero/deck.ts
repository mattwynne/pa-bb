import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import type { approval, automaticResult, deckRpc, laneCounts, mailbox, OwnerAction, PlanReady, progress, recheck, refresh, regroup, reviewSearch, reviewSearchPage, revisePlan, skip, skim, Todo, View } from './deck-contract.ts';
import { standingResultSentence } from './deck-contract.ts';
import { approvedPrompt, preparePrompt } from './deck-prompts.ts';
import { pageSize, type conversation, type Discovery, type Membership, type page, type reviewMetadata } from './folder-review.ts';
import { isStandingAction, type CleanupTarget, type startupCleanup } from './startup-cleanup.ts';
import type { ConversationUpdate, MailSnapshot, MailTarget, reviewMail } from './review-mail.ts';
import { type Diagnose, ReviewCheckError, reviewCheck } from './review-diagnostics.ts';

type Mailbox = z.infer<typeof mailbox>;
type Status = NonNullable<View['session']>['conversations'][number]['status'];
type Row = NonNullable<View['session']>['conversations'][number];
type Result = NonNullable<NonNullable<View['session']>['conversations'][number]['result']>;
type ArchiveOutcome = z.output<typeof deckRpc.deckArchiveResult.output>['outcome'];
type AttentionThread = NonNullable<Row['attention']>['thread'];
type Opened = Omit<z.output<typeof deckRpc.deckOpenThread.output>, 'view'>;
type Member = { conversationId: string; emailIds: string[]; source?: MailSnapshot };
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
  covered: ReturnType<typeof coverageOf>;
  dispatch: 'queued' | 'sending' | 'sent' | 'uncertain';
};
type Conversation = {
  conversationId: string; subject: string; emailIds: string[]; status: Status; round: number;
  startingIds?: string[]; screened?: number; moved?: number;
  threadId?: string; prep?: 'pending' | 'sent'; prompts?: number; spawnUnconfirmed?: true;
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
  brief?: Pick<PlanReady, 'brief' | 'excerpt' | 'project' | 'area'>; revision?: string;
  ownerPlan?: { revision: string; todos: Todo[]; removed?: { index: number; todo: Todo } };
  todos?: Todo[]; checklistIssue?: 'unavailable' | 'invalid_response'; progress?: Progress;
  approved?: Approved;
  ownerAction?: OwnerAction; attention?: OwnerAction; awaitingInteraction?: true;
  archiveStarted?: true; archiveExpected?: number; archivedCount?: number; markDoneReceipt?: string;
  result?: Result; archiveThread?: true; notice?: string; detail?: string;
  chatArchive?: ArchiveOutcome | 'checking'; resultArchived?: true;
  /** The last open check of this revision could not read Fastmail. */
  checked?: { revision: string; status: 'unverified' };
};
type CleanupResult = z.infer<typeof automaticResult> & { resultArchived?: true };
type Cleanup = { archived: number; archives: CleanupResult[]; trashes?: CleanupResult[];
  ambiguous: number; blocked: number; uncertain: number; issue?: string };
export const cleanupResults = ({ archives, trashes }: Cleanup) => [...archives, ...(trashes ?? [])];
type Next = { mailbox: Mailbox; folder: string; projectId: string; inbox: boolean };
export const deckVersion = 7;
type Session = {
  version: typeof deckVersion; id: string; mailbox: Mailbox; folder: string; projectId: string; inbox: boolean;
  phase: 'active' | 'switching' | 'clear'; round: number; next?: Next;
  current?: string;
  parentThreadId?: string; discovery: Discovery & { slots: string[] }; cleanup: Cleanup;
  conversations: Conversation[];
  permanent?: true;
  nextDiscoveryAt?: number;
  retired?: string[];
  receipts?: Record<string, { conversationId: string; approval: Approved }>;
};
export type DeckState = { revision: number; session: Session | null };
type ThreadState = { busy: boolean; pending: string[]; failed?: boolean; archived?: true; interaction?: boolean };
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
  matches(threadId: string, sessionId: string, conversationId: string): Promise<boolean>;
  send(threadId: string, prompt: string): Promise<void>;
  checklist(threadId: string): Promise<Todo[]>;
  progress(keys: string[]): Promise<Record<string, Progress>>;
  diagnose: Diagnose;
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
export const changedNotice = 'This email changed. Review is updating the Plan.';
export const keepsChanging = 'This email keeps changing in Fastmail.';
const refreshTimeout = 5 * 60_000;
const findThreadStep = 'Open this email’s conversation and check its status, then recheck preparation.';
const openStatuses: Status[] = ['found', 'screening', 'preparing', 'ready'];
const isOpen = (item: Conversation) => !item.coveredBy && openStatuses.includes(item.status);
const membersOf = (item: Member & { related?: Member[] }) => [item, ...(item.related ?? [])];
export const coverageOf = (item: Member & { related?: Member[] }) =>
  membersOf(item).map(({ conversationId, emailIds }) => ({ conversationId, emailIds }));
const emailCount = (item: Conversation) => new Set(membersOf(item).flatMap(member => member.emailIds)).size;
const pendingRecheck = (item: Conversation) =>
  item.recheck?.status === 'queued' || item.recheck?.status === 'working' ? item.recheck : undefined;
type Task = { controller: AbortController; done: Promise<void> };

function markDoneKey(item: Conversation) {
  const result = item.result;
  if (item.markDoneReceipt) return item.markDoneReceipt;
  if (result?.automatic || (item.status !== 'needs_you' && item.status !== 'blocked' &&
      !(item.status === 'applying' && item.attention && !item.archiveStarted && !item.awaitingInteraction))) return;
  return createHash('sha256').update(JSON.stringify([
    item.threadId, item.round, item.emailIds, item.revision, item.approved?.requestId,
    item.attention, item.detail, result?.archiveState,
  ])).digest('hex');
}

function archiveResultKey(item: Conversation) {
  if (item.result?.automatic || !['done', 'needs_you', 'blocked', 'moved'].includes(item.status)) return;
  return createHash('sha256').update(JSON.stringify([
    item.threadId, item.round, item.emailIds, item.startingIds, item.subject, item.status,
    item.revision, item.approved?.requestId, item.result, item.detail,
  ])).digest('hex');
}

function preparationRecheckKey(item: Conversation) {
  if (item.status !== 'blocked' || item.resultArchived || item.result || item.approved) return;
  return createHash('sha256').update(JSON.stringify([
    item.conversationId, item.round, item.emailIds, item.startingIds, item.threadId, item.prep, item.prompts,
    item.detail, item.recheck?.key,
  ])).digest('hex');
}

function cleanupResultKey(round: number, emailId: string) {
  return createHash('sha256').update(JSON.stringify([round, emailId])).digest('hex');
}

function resultControls(item: Conversation) {
  if (item.resultArchived) return { resultArchived: true as const };
  const archive = item.status === 'done' ? archiveResultKey(item) : undefined;
  const markDone = item.status !== 'done' ? markDoneKey(item) : undefined;
  return { ...(archive ? { archiveResultKey: archive } : {}), ...(markDone ? { markDoneKey: markDone } : {}) };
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
    reason: item.detail ?? 'Review could not prepare a plan.',
    nextStep: item.preparationNextStep ?? (recheckKey ? 'Recheck preparation to try again.' : 'Open the email’s conversation.'),
  };
}

export function planSteps(todos: Todo[]) {
  return todos.map(todo => todo.content);
}

function fingerprint(sessionId: string, item: Conversation, todos: Todo[], archive: boolean) {
  return createHash('sha256').update(JSON.stringify([
    sessionId, item.conversationId, item.revision, coverageOf(item),
    membersOf(item).map(member => member.source?.sources), planSteps(todos), archive,
    ...(item.ownerPlan ? [item.ownerPlan.revision] : []),
  ])).digest('hex');
}

export function planProgress(todos: Todo[]): Progress {
  const current = todos.find(todo => todo.status === 'in_progress');
  return { total: todos.length, done: todos.filter(todo => todo.status === 'completed').length,
    ...(current ? { active: current.activeForm ?? current.content } : {}) };
}

function laneFor(item: Conversation, current: string | undefined, permanent = false): Row['lane'] {
  if (item.resultArchived || item.result?.automatic || item.status === 'moved') return null;
  if (permanent ? item.status === 'ready' && (!item.refresh || item.refresh.status === 'failed') : item.conversationId === current) return 'now';
  if (item.status === 'found') return 'up_next';
  if (item.status === 'done') return 'done';
  // A blocked preparation may retain an earlier approval after a card was invalidated.
  // The saved needs_you status is written by application and follow-up handling.
  if (item.status === 'applying' || item.status === 'needs_you') return 'applying';
  return 'preparing';
}

export function pipelineSummary(session: Session) {
  const counts: z.output<typeof laneCounts> = { up_next: 0, preparing: 0, now: 0, applying: 0, done: 0 };
  const counted = new Set<string>();
  const count = (lane: keyof typeof counts, ids: string[]) => {
    for (const id of ids) {
      if (counted.has(id)) continue;
      counted.add(id);
      counts[lane]++;
    }
  };
  for (const item of session.conversations) {
    if (item.coveredBy) continue;
    const lane = laneFor(item, session.current, session.permanent);
    if (lane) count(lane, membersOf(item).flatMap(member => member.emailIds));
  }
  count('done', cleanupResults(session.cleanup).filter(row => !row.resultArchived).map(row => row.emailId));
  return { id: session.id, mailbox: session.mailbox, folder: session.folder, enabled: Boolean(session.permanent),
    counts, total: counted.size, discovery: discoveryStatus(session) };
}

const discoveryStatus = (session: Session) => session.discovery.loadingError ? 'retrying' as const :
  session.discovery.total !== null || session.nextDiscoveryAt ? 'verified' as const : 'loading' as const;

export function decisionDeck(store: { read(): DeckState; save(state: DeckState): void }, ports: DeckPorts,
  options: { managed?: boolean; discoveryInterval?: number } = {}) {
  let disposed = false;
  let working: Promise<void> | undefined;
  let scan: Task | undefined;
  let cleanupRun: Task | undefined;
  let execution: Task | undefined;
  let retryScanAt = 0;
  let rules: { sessionId: string; loaded: Awaited<ReturnType<NonNullable<DeckPorts['cleanup']>['load']>> } | undefined;
  const launches = new Map<string, Promise<void>>();
  let parenting: { sessionId: string; done: Promise<string | undefined> } | undefined;
  const warnings = new Map<string, string>();
  const resultTasks = new Map<string, { action: 'archiveResult' | 'archiveThread'; done: Promise<ArchiveOutcome> }>();
  const opening = new Map<string, Promise<Opened>>();
  type SearchRow = Extract<z.output<typeof reviewSearchPage>, { status: 'page' }>['rows'][number];
  const searches = new Map<string, { id: string; results: Map<string, SearchRow>; read: Set<string>; searched: boolean }>();
  function searchRun(threadId: string, id: string) {
    let run = searches.get(threadId);
    if (!run || run.id !== id) {
      run = { id, results: new Map(), read: new Set(), searched: false };
      searches.set(threadId, run);
    }
    return run;
  }

  function runResultTask(conversationId: string, action: 'archiveResult' | 'archiveThread', work: () => Promise<ArchiveOutcome>) {
    const done = Promise.resolve().then(work).finally(() => { resultTasks.delete(conversationId); });
    resultTasks.set(conversationId, { action, done });
    return done;
  }

  function read(): DeckState {
    const state = store.read();
    if (state.session?.version !== deckVersion) state.session = null;
    return state;
  }
  const lookup = (session: Session, id: string) => session.conversations.find(item => item.conversationId === id);
  const queue = (session: Session) => session.conversations.filter(isOpen);
  function windowOf(session: Session) {
    const open = queue(session);
    const limit = 1 + lookAhead;
    if (!session.permanent) return open.slice(0, limit);
    // Existing cards occupy slots wherever they appear in the queue.
    let available = limit - open.filter(item => item.status !== 'found').length;
    return open.filter(item => {
      if (item.status !== 'found') return true;
      if (available <= 0) return false;
      available--;
      return true;
    });
  }
  function eligible(session: Session, item: Conversation) {
    if (item.coveredBy || item.status !== 'ready' || !item.selected) return false;
    if (session.permanent) return true;
    for (const row of session.conversations) {
      if (row === item) return true;
      if (isOpen(row) && !row.selected) return false;
    }
    return false;
  }
  const currentOf = (session: Session) => {
    if (session.phase !== 'active') return;
    const current = session.current ? lookup(session, session.current) : undefined;
    if (current && eligible(session, current)) return current.conversationId;
    return session.conversations.find(item => eligible(session, item))?.conversationId;
  };
  function update<T>(change: (state: DeckState) => T) {
    const state = read();
    // Keep the visible card when updating a session saved before Now was persisted.
    if (state.session) state.session.current ??= currentOf(state.session);
    const result = change(state);
    if (state.session) state.session.current = currentOf(state.session);
    state.revision++;
    store.save(state);
    return result;
  }
  function live(sessionId: string) {
    const session = read().session;
    if (!session || session.id !== sessionId) throw new DeckError('The review changed. Refresh Review.');
    return session;
  }
  function edit<T>(sessionId: string, conversationId: string, change: (item: Conversation, session: Session) => T) {
    return update(state => {
      const session = state.session;
      const item = session?.id === sessionId ? lookup(session, conversationId) : undefined;
      if (!session || !item) throw new DeckError('The review changed. Refresh Review.');
      return change(item, session);
    });
  }

  function flag(session: Session, item: Conversation, current: string | undefined) {
    const lane = laneFor(item, current, session.permanent);
    const recheckKey = session.phase !== 'switching' ? preparationRecheckKey(item) : undefined;
    const found = lane ? attentionFor(item, recheckKey) : undefined;
    const thread: AttentionThread = item.threadId ? { state: 'open', threadId: item.threadId } : { state: 'start' };
    return { lane, recheckKey, attention: found ? { ...found, thread } : undefined };
  }

  function view(): View {
    const { revision, session } = read();
    if (!session) return { revision, session: null };
    const visible = session.conversations.filter(item => !item.coveredBy);
    const reviewable = visible.filter(item => !item.result?.automatic && item.round === session.round);
    const activity: NonNullable<View['session']>['activity'] = [];
    if (session.phase === 'switching') activity.push('switching');
    if (session.phase === 'active') {
      if (ports.cleanup && rules?.sessionId !== session.id) activity.push('rules');
      if (session.discovery.total === null) activity.push('discovering');
      if (session.conversations.some(item => item.status === 'screening')) activity.push('screening');
      if (visible.some(item => item.status === 'preparing')) activity.push('preparing');
    }
    if (session.conversations.some(item => item.status === 'applying' && !item.attention)) activity.push('applying');
    const current = currentOf(session);
    const conversations: Row[] = visible.map(item => {
      const { lane, recheckKey, attention } = flag(session, item, current);
      const work = item.status === 'applying' && !attention ? item.archiveStarted ? 'archive' :
        item.approved?.dispatch === 'queued' ? 'queued' : 'running' : undefined;
      const steps = item.todos && planSteps(item.todos);
      const drift = item.approved && steps && !isDeepStrictEqual(item.approved.steps, steps);
      const proposal = item.ownerPlan?.todos ?? (item.checklistIssue ? undefined : item.todos);
      const mail = membersOf(item).find(member => member.source)?.source?.mail;
      const otherMessages = item.status === 'ready' ? membersOf(item)
        .flatMap(member => member.source?.messages ?? []).filter(message => message.id !== mail?.message.id)
        .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt)) : [];
      return {
        conversationId: item.conversationId, subject: item.subject, status: lane === 'applying' && !attention ? 'applying' : item.status,
        emailCount: emailCount(item), ...(item.related?.length ? { covered: coverageOf(item) } : {}),
        lane, ...(item.skim ? { skim: item.skim } : {}), ...(work ? { work } : {}), ...(attention ? { attention } : {}),
        ...(item.chatArchive ? { chatArchive: item.chatArchive } : {}),
        ...(item.threadId ? { threadId: item.threadId } : {}),
        ...(mail ? { mail } :
          item.originalLink && item.originalLink.emailId === item.emailIds.at(-1) ? { sourceUrl: item.originalLink.url } : {}),
        ...(item.revision ? { revision: item.revision } : {}),
        ...(item.brief && item.status === 'ready' ? { card: {
          brief: item.brief.brief, ...(item.brief.excerpt ? { excerpt: item.brief.excerpt } : {}), archive: true,
          ...(otherMessages.length ? { otherMessages } : {}),
          plan: !proposal ? { state: 'unavailable' as const } : {
            state: 'available' as const, todos: proposal,
            fingerprints: { archive: fingerprint(session.id, item, proposal, true) },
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
    const cleanupRows = (rows: CleanupResult[]) => rows.map(row => row.resultArchived ? row :
      { ...row, archiveResultKey: cleanupResultKey(session.round, row.emailId) });
    return { revision, session: {
      id: session.id, mailbox: session.mailbox, folder: session.folder, phase: session.phase,
      ...(options.managed ? { emailCounts: pipelineSummary(session).counts } : {}),
      ...(session.parentThreadId ? { parentThreadId: session.parentThreadId } : {}),
      current: current ?? null,
      attentionCount: conversations.filter(row => row.attention).length,
      counts: {
        total: reviewable.length, finished: reviewable.filter(item => !isOpen(item) && item.status !== 'applying').length,
        automatic: session.conversations.filter(item => item.result?.automatic && item.round === session.round).length,
        moved: reviewable.filter(item => item.status === 'moved').length, complete: total !== null,
      },
      discovery: discoveryStatus(session),
      activity, cleanup: { ...session.cleanup, archives: cleanupRows(session.cleanup.archives),
        ...(session.cleanup.trashes ? { trashes: cleanupRows(session.cleanup.trashes) } : {}) },
      conversations,
    } };
  }

  const target = (session: Session, item: Member, emailIds = item.emailIds): MailTarget => ({
    accountId: session.mailbox.accountId, mailboxId: session.mailbox.mailboxId, conversationId: item.conversationId,
    emailIds, anchorId: emailIds.at(-1)!,
  });
  function reprepare(item: Conversation, notice: string) {
    item.status = 'preparing';
    item.prep = 'pending';
    item.notice = notice;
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
    item.startingIds ??= item.emailIds;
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
      phase: 'active', round: 1, conversations: [], ...(options.managed ? { permanent: true as const } : {}),
      discovery: { before: new Date().toISOString(), total: null, slots: [] },
      cleanup: { archived: 0, archives: [], ambiguous: 0, blocked: 0, uncertain: 0 } };
  }

  function enable() {
    update(state => {
      const session = state.session!;
      session.permanent = true;
      session.phase = 'active';
      session.discovery = { before: new Date().toISOString(), total: null, slots: [] };
      for (const item of session.conversations) {
        if (item.approved) (session.receipts ??= {})[item.approved.requestId] =
          { conversationId: item.conversationId, approval: { ...item.approved } };
      }
      delete session.next;
    });
    wake();
  }
  function halt() {
    scan?.controller.abort();
    cleanupRun?.controller.abort();
    retryScanAt = 0;
  }

  /** Choose the mailbox. A different mailbox ends this review once any running write settles. The same mailbox checks for new mail when clear. */
  async function start(input: Mailbox) {
    while (read().session?.phase === 'clear' && resultTasks.size)
      await Promise.allSettled([...resultTasks.values()].map(task => task.done));
    const prior = read().session;
    if (prior && isDeepStrictEqual(prior.mailbox, input) && prior.phase !== 'switching') {
      if (prior.phase === 'clear') {
        searches.clear();
        update(state => {
          const session = state.session!;
          session.phase = 'active';
          session.round++;
          session.discovery = { before: new Date().toISOString(), total: null, slots: [] };
          // Keep board results and their original outcomes when Review checks for new mail.
          session.cleanup = { archived: 0, archives: [], ambiguous: 0, blocked: 0, uncertain: 0 };
        });
        wake();
      }
      return view();
    }
    const { folder, projectId, inbox } = await ports.folder(input);
    if (disposed) throw new DeckError('Inbox Zero is reloading. Open Review again.');
    const next = { mailbox: input, folder, projectId, inbox: inbox === true };
    halt();
    update(state => {
      if (state.session && (execution || cleanupRun || resultTasks.size || state.session.conversations.some(item => item.status === 'applying'))) {
        state.session.phase = 'switching';
        state.session.next = next;
      } else state.session = newSession(next);
    });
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
    try { return { todos: await ports.checklist(threadId) }; }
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
    const editable = (session: Session, item: Conversation) => !disposed && session.phase === 'active' &&
      eligible(session, item) && !item.refresh && (session.permanent || currentOf(session) === conversationId);
    if (!item?.threadId || !item.brief || !editable(session, item)) throw changed();
    if (!await ports.matches(item.threadId, sessionId, conversationId))
      throw new DeckError('The email’s BB conversation could not be verified.');
    const observed = item.ownerPlan ?? await readPlan(item.threadId);
    if (!observed.todos) {
      observeChecklist(sessionId, item, observed);
      throw new DeckError('The plan is unavailable. Check Checklist in BB and try again.');
    }
    if (fingerprint(sessionId, item, observed.todos, true) !== input.fingerprint) {
      if (!item.ownerPlan) observeChecklist(sessionId, item, observed);
      throw changed();
    }
    const proposedTodos = observed.todos;
    edit(sessionId, conversationId, (current, session) => {
      if (!editable(session, current) || current.revision !== item.revision ||
          fingerprint(sessionId, current, proposedTodos, true) !== input.fingerprint) throw changed();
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

  async function approve(input: z.output<typeof approval>, callingThread?: string) {
    const { sessionId, conversationId, requestId, archive } = input;
    // Settle an open check first. A Topic it moves or prepares again is no longer eligible.
    await checks.get(sessionId + '/' + conversationId)?.catch(() => {});
    const changed = () => {
      ports.diagnose('plan_approval', 'fingerprint_mismatch');
      return new DeckError('The plan changed, look again.');
    };
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    const receipt = session.receipts?.[requestId];
    if (receipt) {
      if (receipt.conversationId !== conversationId || receipt.approval.fingerprint !== input.fingerprint ||
          receipt.approval.archive !== archive) throw changed();
      return { view: view(), approved: receipt.approval, inThread: false };
    }
    const sameRequest = (current: Conversation) => current.approved?.requestId === requestId &&
      current.approved.fingerprint === input.fingerprint && current.approved.archive === archive;
    if (item && sameRequest(item)) return { view: view(), approved: item.approved!, inThread: false };
    if (!archive || disposed || session.phase !== 'active' || !item || !eligible(session, item) || !item.threadId || !item.brief ||
        item.refresh) throw changed();
    const inThread = callingThread === item.threadId;
    const threadId = item.threadId;
    if (!session.permanent && !inThread && currentOf(session) !== conversationId) throw changed();
    if (!await ports.matches(threadId, sessionId, conversationId)) throw new DeckError('The email’s BB conversation could not be verified.');
    const observed = item.ownerPlan ?? await readPlan(threadId);
    const current = lookup(live(sessionId), conversationId);
    if (current && sameRequest(current)) return { view: view(), approved: current.approved!, inThread: false };
    if (current?.status !== 'ready' || current.coveredBy || current.revision !== item.revision ||
        current.ownerPlan?.revision !== item.ownerPlan?.revision ||
        current.refresh) throw changed();
    if (!observed.todos) {
      observeChecklist(sessionId, current, observed);
      throw new DeckError('The plan is unavailable. Check Checklist in BB and look again.');
    }
    if (fingerprint(sessionId, current, observed.todos, archive) !== input.fingerprint) {
      if (!item.ownerPlan) observeChecklist(sessionId, current, observed);
      throw changed();
    }
    const approved: Approved = { requestId, fingerprint: input.fingerprint, archive, steps: planSteps(observed.todos), covered: coverageOf(current),
      ...(item.ownerPlan && { revised: true as const }),
      dispatch: inThread ? 'sent' : 'queued' };
    edit(sessionId, conversationId, (live, review) => {
      if (review.phase !== 'active' || !eligible(review, live) || live.revision !== item.revision ||
          review.receipts?.[requestId] || !review.permanent && !inThread && currentOf(review) !== conversationId) throw changed();
      savePlan(live, approved.revised ? approved.steps.map(content => ({ content, status: 'pending' })) : observed.todos);
      if (options.managed) (review.receipts ??= {})[requestId] = { conversationId, approval: { ...approved } };
      live.approved = approved;
      delete live.ownerPlan;
      live.status = 'applying';
      delete live.refresh;
      delete live.notice;
    });
    wake();
    return { view: view(), approved, inThread };
  }

  /** Why a card's revision can no longer be read or approved, or undefined while it is still current. */
  function changeReason(sessionId: string, conversationId: string, revision: string) {
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    if (!item || item.coveredBy) return 'This email is no longer on the board.';
    if (item.status === 'ready' && item.revision === revision) return;
    if (item.status === 'done' && item.result) return item.result.sentence;
    if (item.status === 'blocked' && item.detail === keepsChanging) return keepsChanging;
    if (item.status === 'preparing' && item.newMail) return changedNotice;
    return 'The email changed. Open the current card.';
  }

  async function email({ sessionId, conversationId, revision, emailId }: z.output<typeof deckRpc.deckEmail.input>) {
    const session = live(sessionId);
    const exact = () => {
      const reason = changeReason(sessionId, conversationId, revision);
      if (reason) throw new DeckChanged(reason);
      const item = lookup(live(sessionId), conversationId)!;
      if (item.refresh) throw new DeckError('The email changed. Open the current card.');
      const member = membersOf(item).find(member => member.emailIds.includes(emailId));
      const source = member?.source?.sources.find(row => row.emailId === emailId);
      if (!member || !source) throw new DeckError('This email is outside the current review.');
      return { member, source };
    };
    const { member, source } = exact();
    const read = (conversationVersion: boolean) => ports.review.readDetail(session.mailbox.accountId,
      { emailId, conversationId: member.conversationId }, source, { conversationVersion });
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
    Boolean(!disposed && session.phase !== 'switching' && item && !item.coveredBy && item.status === 'ready' && item.revision &&
      membersOf(item).some(member => member.source) && (!item.refresh || item.refresh.status === 'failed') &&
      !launches.has(item.conversationId) && !resultTasks.has(item.conversationId));

  function checkTopic(sessionId: string, conversationId: string) {
    const key = sessionId + '/' + conversationId;
    let task = checks.get(key);
    if (!task) {
      task = runCheck(sessionId, conversationId).finally(() => { checks.delete(key); });
      checks.set(key, task);
    }
    return task;
  }

  async function runCheck(sessionId: string, conversationId: string): Promise<CheckOutcome> {
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    if (!checkable(session, item)) return 'skipped';
    const { revision } = item;
    const still = (row: Conversation, current: Session) => checkable(current, row) && row.revision === revision;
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
      if (additions.size) return requeueRow(row, current, additions, update);
      // Every email has left the Mailbox. The Plan's steps are not run and nothing is archived.
      if (!sources.length && !changed) {
        finished(row, 'already_moved', `Already moved out of ${folderName(current)}.`);
        delete row.notice;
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
    if (!lookup(session, conversationId)) throw new DeckError('This email is no longer on the board.');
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
      if (!session || session.phase !== 'active' || !item || !isOpen(item)) throw new DeckError('This email is no longer waiting for review.');
      if (item.refresh && item.refresh.status !== 'failed') throw new DeckError('Wait for the context refresh to finish before skipping.');
      session.conversations = [...session.conversations.filter(row => row !== item), item];
      if (session.current === item.conversationId) delete session.current;
    });
    wake();
    return view();
  }

  function refreshCard(input: z.infer<typeof refresh>) {
    edit(input.sessionId, input.conversationId, (item, session) => {
      if ((!session.permanent && currentOf(session) !== item.conversationId) || item.status !== 'ready' ||
          item.revision !== input.revision || !item.threadId || !item.brief) throw new DeckError('This card changed. Read the current plan before refreshing it.');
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
    if (disposed || session.phase === 'switching') throw new DeckError('Review is changing. Read the board again.');
    if (item?.recheck?.key === recheckKey) return { status: item.recheck.status, view: view() };
    if (!item || preparationRecheckKey(item) !== recheckKey)
      throw new DeckError('This preparation flag changed or is unavailable for recheck. Read the Review board again.');
    if (launches.has(conversationId) || resultTasks.has(conversationId))
      throw new DeckError('Review is still updating this conversation. Wait for it to settle, then read the board again.');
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
    if (!await ports.matches(threadId, sessionId, conversationId))
      throw new DeckError('This tool belongs to the email’s Inbox Zero conversation.');
  }

  async function preparation(threadId: string, sessionId: string, conversationId: string) {
    await bound(threadId, sessionId, conversationId);
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    const id = item?.refresh?.status === 'sent' ? item.refresh.id : item?.preparationId;
    if (disposed || session.phase === 'switching' || !item || item.coveredBy || !id ||
        (item.status !== 'preparing' && item.status !== 'ready'))
      throw new DeckError('This review is no longer preparing a plan.');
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
    if ((!row || row.round !== current.round) && current.discovery.total === null) {
      // A search can reach a later page before the folder scan does.
      const rows = await ports.conversation(session.mailbox, session.discovery.before, conversationId, timeout);
      if (!rows.rows.length) return;
      while (!disposed && current.phase === 'active' && current.discovery.total === null &&
          (!row || row.round !== current.round)) {
        await delay(100, undefined, { signal: timeout });
        current = live(session.id);
        row = lookup(current, conversationId);
      }
    }
    if (!row || row.round !== current.round || disposed || current.phase !== 'active') return;
    while (row.status === 'found' || row.status === 'screening') {
      if (!cleanupRun) startScreening(current, [row], rules?.sessionId === current.id ? rules.loaded : null);
      await cleanupRun?.done;
      current = live(session.id);
      row = lookup(current, conversationId);
      if (!row || disposed || current.phase !== 'active') return;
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

  async function selectGroup(threadId: string, sessionId: string, conversationId: string, ids: string[]) {
    const { session, item, run } = await preparation(threadId, sessionId, conversationId);
    if (item.groupChecked === run.id) throw new DeckError('This preparation already chose its conversations. Use the chat regrouping tool for an owner correction.');
    if (!run.searched) throw new DeckError('Search the Fastmail account before choosing the conversations for this review.');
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
    const result = edit(sessionId, conversationId, (lead, current) => {
      const refreshId = lead.refresh?.status === 'sent' ? lead.refresh.id : undefined;
      if (disposed || current.phase === 'switching' || lead.coveredBy ||
          lead.groupChecked === run.id || (refreshId ?? lead.preparationId) !== run.id || (lead.status !== 'preparing' && !refreshId))
        throw new DeckError('This preparation changed. Read the current review.');
      const added: string[] = [];
      for (const { row, member, idleReady } of candidates) {
        const other = lookup(current, row.conversationId);
        if (!other || other.round !== current.round || other.coveredBy || other.separate || other.spawnUnconfirmed ||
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
      return { covered: coverageOf(lead), unavailable: wanted.filter(id => !added.includes(id)) };
    });
    wake();
    return result;
  }

  async function regroupReview(threadId: string, sessionId: string, leadId: string, input: z.output<typeof regroup>) {
    await bound(threadId, sessionId, leadId);
    const session = live(sessionId);
    const { action, conversationId, revision } = input;
    const before = lookup(session, leadId);
    if (session.phase !== 'active' || before?.status !== 'ready' || before.coveredBy || before.refresh || before.revision !== revision)
      throw new DeckError('The plan changed. Read the current card before changing its conversations.');
    const candidate = action === 'add' && conversationId !== leadId ? await screenedCandidate(session, conversationId) : undefined;
    if (candidate?.row.threadId && !idle(await ports.state(candidate.row.threadId)))
      throw new DeckError('The other review thread is still active. Try again once it finishes.');
    const result = edit(sessionId, leadId, (lead, current) => {
      if (disposed || current.phase !== 'active' || lead.coveredBy || lead.status !== 'ready' || lead.refresh || lead.revision !== revision)
        throw new DeckError('The plan changed. Read the current card before changing its conversations.');
      if (action === 'add') {
        const other = lookup(current, conversationId);
        if (!other || !candidate || other.coveredBy || other.related?.length || other.round !== current.round ||
            !['preparing', 'ready'].includes(other.status) || launches.has(conversationId) ||
            other.prep === 'sent' && !other.threadId || other.approved ||
            other.threadId !== candidate.row.threadId || other.revision !== candidate.row.revision ||
            !isDeepStrictEqual(other.emailIds, candidate.row.emailIds))
          throw new DeckError('That conversation is no longer available to add. Read the current review.');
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
          reprepare(other, 'Separated from the earlier review.');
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
          if (!member) throw new DeckError('That conversation is outside this review.');
          split(member);
          lead.related = remaining.filter(row => row !== member);
        }
      }
      reprepare(lead, 'Review is updating the plan for the changed group.');
      return { covered: coverageOf(lead) };
    });
    wake();
    return result;
  }

  async function ready(threadId: string, sessionId: string, conversationId: string, input: PlanReady) {
    await bound(threadId, sessionId, conversationId);
    const before = lookup(live(sessionId), conversationId);
    const observed = await readPlan(threadId);
    const { refreshId, recheckKey, archive: _archive, ...brief } = input;
    edit(sessionId, conversationId, (item, session) => {
      if (disposed || session.phase === 'switching' || item.coveredBy || item.threadId && item.threadId !== threadId ||
          (item.status !== 'preparing' && item.status !== 'ready') || !membersOf(item).some(member => member.source) ||
          item.status === 'preparing' && item.prep !== 'sent' || item.revision !== before?.revision)
        throw new DeckError('This review is no longer preparing a plan.');
      const refresh = item.refresh;
      const recheck = pendingRecheck(item);
      if (refreshId !== (refresh?.status === 'sent' ? refresh.id : undefined) ||
          refresh?.status === 'queued' || recheckKey !== recheck?.key)
        throw new DeckError('The preparation request changed. Read its current message.');
      if (item.groupChecked !== (refreshId ?? item.preparationId))
        throw new DeckError('Search for related mail and choose the conversations before marking the plan ready.');
      const run = searches.get(threadId);
      const assigned = refresh?.status === 'sent' ? { ...item, ...refresh.preparation, emailIds: refresh.emailIds } : item;
      if ((item.status === 'preparing' || refreshId) && run && run.id === item.groupChecked && membersOf(assigned).some(member => member.emailIds.some(id => !run.read.has(id))))
        throw new DeckError('Read every covered message before marking the plan ready.');
      if (refresh?.status === 'sent') {
        Object.assign(item, refresh.preparation);
        item.emailIds = refresh.emailIds;
        delete item.refresh;
      } else if (refresh?.status === 'failed') delete item.refresh;
      if (recheck) item.recheck = { key: recheck.key, status: 'recovered' };
      if (refresh || !isDeepStrictEqual(item.brief, brief) || item.status !== 'ready' ||
          !item.ownerPlan && !isDeepStrictEqual(item.todos && planSteps(item.todos), observed.todos && planSteps(observed.todos)))
        item.revision = randomUUID();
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
      if (session.phase === 'clear') session.phase = 'active';
    });
    searches.delete(threadId);
    return { ready: true, available: !observed.issue };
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
    if (!item || item.coveredBy || !await ports.matches(threadId, sessionId, conversationId))
      throw new DeckError('This message is outside the current conversation’s review.');
    const inputs = item.refresh?.status === 'sent' ? { ...item, ...item.refresh.preparation, emailIds: item.refresh.emailIds } : item;
    const member = membersOf(inputs).find(row => row.emailIds.includes(emailId));
    const id = item.refresh?.status === 'sent' ? item.refresh.id : item.preparationId;
    const run = id && (item.status === 'preparing' || item.status === 'ready') ? searchRun(threadId, id) : undefined;
    const candidate = run?.results.get(emailId);
    if (!member && (!candidate || item.status !== 'preparing' && item.status !== 'ready'))
      throw new DeckError('Read an assigned message or a result from this review’s Fastmail search.');
    const result = await ports.review.readRelated(session.mailbox.accountId,
      { emailId, conversationId: member?.conversationId ?? candidate!.conversationId }, member?.source?.sources.find(row => row.emailId === emailId));
    let ownerReply = item.newMail?.ownerReply?.id === emailId ? item.newMail.ownerReply : undefined;
    if (!ownerReply && candidate?.roles.includes('sent')) {
      ({ ownerReply } = await describeConversationUpdate({ accountId: session.mailbox.accountId, anchorId: emailId }, [emailId]));
    }
    run?.read.add(emailId);
    return { ...result, ...(ownerReply ? { ownerReply } : {}) };
  }

  async function resolveThread(sessionId: string, conversationId: string): Promise<Opened> {
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    if (!item || item.coveredBy || item.resultArchived) throw new DeckError('This email is no longer on the board.');
    const existing = item.threadId ?? await ports.find(session.projectId, session.id, conversationId);
    if (existing) {
      if (!await ports.matches(existing, sessionId, conversationId) || !await ports.reopen(existing))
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
        'This conversation belongs to the selected Inbox Zero email. Preparation stopped. Read the board for its reason and help the owner recover.',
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
    if (disposed) throw new DeckError('Review is reloading. Read the board again.');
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
      throw new DeckError('This result changed. Refresh Review.');
    if (!item.result?.markedDoneAt) {
      if (disposed || session.phase === 'switching' || resultTasks.has(conversationId))
        throw new DeckError('Review is updating this conversation. Try again once it finishes.');
      if (item.status === 'applying' && item.threadId && !idle(await ports.state(item.threadId)))
        throw new DeckError('The email’s BB conversation is still active or waiting for a response.');
      edit(sessionId, conversationId, current => {
        if (markDoneKey(current) !== resultKey) throw new DeckError('This result changed. Refresh Review.');
        current.status = 'done';
        current.markDoneReceipt = resultKey;
        delete current.attention;
        current.result = { ...(current.result ?? { sentence: 'Handled manually.', archiveState: 'not_run' }),
          status: 'done', markedDoneAt: Date.now() };
      });
    }
    return { view: view(), outcome: 'done' as const };
  }

  async function archiveResult(input: z.output<typeof deckRpc.deckArchiveResult.input>) {
    const { sessionId, resultKey } = input;
    const session = live(sessionId);
    const archived = () => ({ outcome: 'archived' as const, view: view() });
    if (disposed || session.phase === 'switching') throw new DeckError('Review is changing. Open Done again.');
    if ('emailId' in input) {
      const archive = cleanupResults(session.cleanup).find(row => row.emailId === input.emailId);
      if (!archive || cleanupResultKey(session.round, archive.emailId) !== resultKey)
        throw new DeckError('This result changed. Open Done again.');
      if (!archive.resultArchived) update(state => {
        cleanupResults(state.session!.cleanup).find(row => row.emailId === input.emailId)!.resultArchived = true;
      });
      return archived();
    }

    const { conversationId } = input;
    const item = lookup(session, conversationId);
    if (!item || (item.status !== 'done' && !item.resultArchived) || archiveResultKey(item) !== resultKey) throw new DeckError('This result changed. Open Done again.');
    if (item.resultArchived) return archived();
    const pending = resultTasks.get(conversationId);
    if (pending) return { outcome: pending.action === 'archiveResult' ? await pending.done : 'busy' as const, view: view() };
    const outcome = await runResultTask(conversationId, 'archiveResult', async () => {
      if (item.threadId) {
        const outcome = await ports.archive(item.threadId, sessionId, conversationId).catch(() => 'unconfirmed' as const);
        if (outcome !== 'archived') {
          if (outcome !== 'busy') ports.diagnose('review_thread_archive', outcome);
          return outcome;
        }
      }
      edit(sessionId, conversationId, current => {
        if (archiveResultKey(current) !== resultKey) throw new DeckError('This result changed. Open Done again.');
        current.resultArchived = true;
        if (current.threadId) current.chatArchive = 'archived';
        delete current.archiveThread;
      });
      return 'archived';
    });
    return { outcome, view: view() };
  }

  function owns(accountId: string, conversationId: string, emailId: string, mailboxIds: string[] = []) {
    const session = read().session;
    if (session?.mailbox.accountId !== accountId) return false;
    if (session.phase === 'active' && session.discovery.total === null && mailboxIds.includes(session.mailbox.mailboxId)) return true;
    const found = session.conversations.find(row => row.conversationId === conversationId || row.emailIds.includes(emailId));
    const owner = found?.coveredBy ? lookup(session, found.coveredBy) : found;
    const item = owner?.round === found?.round ? owner : undefined;
    return Boolean(item && ((item.status === 'applying' || item.status === 'needs_you' && item.approved?.archive) ||
      pendingRecheck(item) || session.phase === 'active' && isOpen(item)));
  }

  // Discovery -------------------------------------------------------------
  function addPage(session: Session, rows: Membership[]) {
    const { slots } = session.discovery;
    const seen = new Set(slots);
    const retired = new Set(session.retired);
    for (const row of rows) {
      if (seen.has(row.emailId) || retired.has(row.emailId)) continue;
      let item = lookup(session, row.conversationId);
      if (session.permanent && item) {
        const lead = item.coveredBy ? lookup(session, item.coveredBy) : item;
        if (!lead || (item.startingIds ?? item.emailIds).includes(row.emailId) ||
            membersOf(lead).some(member => member.emailIds.includes(row.emailId))) continue;
        if (lead.status === 'done' || lead.status === 'moved') {
          // Keep old decisions/receipts and do not assign completed mail to the next plan.
          const finished = session.conversations.filter(other => other === lead || other.coveredBy === lead.conversationId);
          for (const other of finished) {
            for (const id of [...(other.startingIds ?? []), ...membersOf(other).flatMap(member => member.emailIds)]) retired.add(id);
          }
          session.retired = [...retired];
          session.conversations = session.conversations.filter(other => !finished.includes(other));
          item = undefined;
        } else if (lead.status === 'ready' && !lead.refresh ||
            lead.status === 'preparing' && lead.prep === 'pending' && lead.newMail && !launches.has(lead.conversationId)) {
          const member = membersOf(lead).find(member => member.conversationId === row.conversationId)!;
          member.emailIds = [...member.emailIds, row.emailId];
          item.emailIds = member.emailIds;
          item.startingIds = [...new Set([...(item.startingIds ?? []), ...item.emailIds])];
          if (lead.status === 'ready') {
            const ownerPlan = lead.ownerPlan;
            reprepare(lead, 'New email arrived. Review is updating the plan.');
            lead.ownerPlan = ownerPlan;
            lead.requeues = (lead.requeues ?? 0) + 1;
            lead.newMail = {};
            lead.prompts = 0;
          }
        } else if (lead.status !== 'found') continue;
      }
      if (item && item.round !== session.round) {
        // Keep the original decision for the same message. A newer message gets a fresh plan.
        if ((item.startingIds ?? item.emailIds).includes(row.emailId)) continue;
        session.conversations = session.conversations.filter(other => other !== item);
        item = undefined;
      }
      // Membership is frozen when screening starts.
      if (item?.startingIds) continue;
      if (item) item.emailIds.push(row.emailId);
      else session.conversations.push({ conversationId: row.conversationId, subject: row.subject, emailIds: [row.emailId],
        status: 'found', round: session.round });
      slots.push(row.emailId);
      seen.add(row.emailId);
    }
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
      if (session.permanent && ports.skim) {
        const known = new Set([...(session.retired ?? []), ...session.conversations.flatMap(item => item.startingIds ?? item.emailIds)]);
        const fresh = next.rows.filter(row => !known.has(row.emailId)).map(row => row.emailId);
        if (fresh.length) {
          try { skims = await ports.skim(session.mailbox, fresh); }
          catch { if (!signal.aborted) ports.diagnose('review_mailbox_metadata', 'unavailable'); }
        }
      }
      // A new message can replace an older result. Let an in-flight thread archive settle first.
      while (resultTasks.size && !signal.aborted) await Promise.allSettled([...resultTasks.values()].map(task => task.done));
      return save(current => {
        delete current.discovery.loadingError;
        addPage(current, next.rows);
        for (const { emailId, conversationId, inFolder, skim } of skims) {
          const item = lookup(current, conversationId);
          if (skim && inFolder && item?.emailIds.at(-1) === emailId) item.skim = skim;
        }
        if (rows.length === next.total) {
          current.discovery.total = current.discovery.slots.length;
          delete current.discovery.inventory;
          if (current.permanent) current.nextDiscoveryAt = Date.now() + (options.discoveryInterval ?? 60_000);
        } else current.discovery.inventory = { state: next.state, total: next.total, rows };
      });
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
      const rows = await reviewCheck('membership', () => ports.membership(session.mailbox, batch), batch[0]);
      for (const row of rows) {
        if (!row.inFolder) continue;
        if (row.conversationId !== item.conversationId) throw new ReviewCheckError('membership', 'conversation_mismatch', row.emailId);
        eligible.add(row.emailId);
      }
    }
    return item.emailIds.filter(id => eligible.has(id));
  }

  async function conversationMembers(session: Session, item: Conversation, signal: AbortSignal) {
    const { rows } = await reviewCheck('conversation_membership', () =>
      ports.conversation(session.mailbox, session.discovery.before, item.conversationId, signal), item.emailIds[0]);
    const observed = new Set(rows.map(row => row.emailId));
    if (rows.some(row => row.conversationId !== item.conversationId) || observed.size !== rows.length)
      throw new ReviewCheckError('conversation_membership', 'source_mismatch');
    return { rows, observed };
  }

  function freezeMembership(session: Session, item: Conversation, evidence: Awaited<ReturnType<typeof conversationMembers>>) {
    const { rows, observed } = evidence;
    if (session.conversations.some(other => other !== item && other.round === session.round &&
      (other.startingIds ?? other.emailIds).some(id => observed.has(id))))
      throw new ReviewCheckError('conversation_membership', 'source_mismatch');
    const { slots } = session.discovery;
    const known = new Set(slots);
    slots.push(...rows.filter(row => !known.has(row.emailId)).map(row => row.emailId));
    // Keep discovered messages that have since moved for receipt recovery and membership checks.
    const retired = new Set(session.retired);
    item.emailIds = [...new Set([...rows.map(row => row.emailId), ...item.emailIds])].filter(id => !retired.has(id));
    item.startingIds = item.emailIds;
    if (session.discovery.total !== null) session.discovery.total = slots.length;
  }

  // Standing cleanup ------------------------------------------------------
  function cleanupTarget(session: Session, items: Conversation[]): CleanupTarget {
    return { ...session.mailbox, sessionId: session.id, folder: session.folder, inbox: session.inbox, projectId: session.projectId,
      rows: items.flatMap(item => (item.startingIds ?? item.emailIds)
        .map(emailId => ({ emailId, conversationId: item.conversationId, subject: item.subject, archived: !item.emailIds.includes(emailId) }))) };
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
    const done = Promise.all(wave.map(item =>
      screenConversation(session, item, loaded, controller.signal).catch(() => {
        if (!controller.signal.aborted) ports.diagnose('review_cleanup_checkpoint', 'unavailable');
      }))).then(() => {}).finally(() => { cleanupRun = undefined; });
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
        await ports.cleanup.screen(target, loaded, signal, offset, (change, result) => save((current, live) => {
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
      if (current.phase === 'switching' || live.status !== 'preparing' ||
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
        if (disposed || current.phase === 'switching' || live.coveredBy || live.status !== 'preparing' ||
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
        return fail('mailbox_membership_missing', 'Review could not find any of the original messages in this mailbox.',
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
      const subject = source?.mail.message.subject ?? related?.find(member => member.source)?.source?.mail.message.subject ?? item.subject;
      stage = 'thread_lookup';
      const existing = item.threadId ?? await ports.find(session.projectId, session.id, item.conversationId);
      let parent: string | undefined;
      if (existing) {
        stage = 'thread_binding';
        if (!await ports.matches(existing, session.id, item.conversationId)) throw new ReviewCheckError(stage, 'thread_mismatch');
        if (request) {
          save(live => { live.threadId = existing; delete live.spawnUnconfirmed; });
          stage = 'thread_state';
          const host = await ports.state(existing);
          if (host.busy || host.pending.length)
            return fail('thread_busy', 'The BB review conversation still has active or queued work.',
              'Wait for that conversation to finish, then recheck preparation.');
        }
        stage = 'thread_reopen';
        if (!await ports.reopen(existing)) throw new ReviewCheckError(stage, 'unconfirmed');
      } else {
        if (item.spawnUnconfirmed)
          return fail('thread_unverified', 'BB could not confirm whether it created the earlier review conversation.', findThreadStep);
        stage = 'thread_parent';
        parent = await ensureParent(session);
        if (!parent) return fail('parent_unavailable', 'BB could not open the Inbox Zero review’s parent conversation.');
      }
      const assigned = save(live => {
        Object.assign(live, context, { subject, preparationId: randomUUID() });
        // Checkpoint dispatch so a restart can check the original thread before attempting recovery.
        live.prep = 'sent';
        live.prompts = (live.prompts ?? 0) + 1;
        if (existing) {
          live.threadId = existing;
          delete live.spawnUnconfirmed;
        } else live.spawnUnconfirmed = true;
        if (request) live.recheck = { key: request.key, status: 'working', dispatchedAt: Date.now() };
        return coverageOf(live);
      });
      const prompt = preparePrompt(session.mailbox.accountId, session.folder, item.conversationId,
        assigned, { ...(request ? { recheckKey: request.key } : {}), ...(item.newMail ? { newMail: true, ownerReply: item.newMail.ownerReply } : {}) });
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
        const detail = unstable ? 'The conversation kept changing while Review was preparing the card.'
          : check?.stage === 'archive_preview' ? 'Review could not check how to archive the selected Fastmail messages.'
          : check?.stage === 'conversation_evidence' ? 'Review could not verify which Fastmail messages belong to this conversation.'
          : 'Could not verify the original Fastmail messages.';
        failPreparation(session, item, check?.stage ?? stage, check?.reason ?? 'unavailable',
          detail,
          unstable ? 'Recheck preparation to read the conversation again.' :
            request ? 'Check the original messages and mailbox in Fastmail, then recheck preparation.' : undefined, check?.emailId);
      } else {
        const mail = stage === 'conversation_membership' || stage === 'card_context';
        failPreparation(session, item, stage, check?.reason ?? 'unavailable',
          mail ? 'Review could not verify the conversation context in Fastmail.' : 'Review could not verify the BB preparation conversation.',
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
      if (request && !await ports.matches(threadId, session.id, item.conversationId))
        return block('The BB review conversation binding could not be verified.', 'thread_mismatch', findThreadStep);
      if (!item.threadId) edit(session.id, item.conversationId, live => {
        if (live.status === 'preparing' && pendingRecheck(live)?.key === request?.key) {
          live.threadId = threadId;
          delete live.spawnUnconfirmed;
        }
      });
      const host = await reviewCheck('thread_state', () => ports.state(threadId));
      if (request) {
        if (host.archived) return block('The BB review conversation was archived before it saved a plan.', 'thread_archived',
          'Open the original review conversation, then recheck preparation.');
        if (!host.busy && !host.pending.length)
          return block('Preparation ended without marking the plan ready.', host.failed ? 'thread_failed' : 'card_missing',
            'Open the BB conversation to inspect the preparation, then recheck after addressing the issue.');
        if (request.status === 'working' && Date.now() - request.dispatchedAt >= refreshTimeout)
          return block('The BB review conversation has not saved a plan within five minutes.', 'timeout',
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
        block('Review could not read the BB preparation status.', error instanceof ReviewCheckError ? error.reason : 'unavailable',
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
      related.push({ conversationId: member.conversationId, emailIds, ...(source ? { source } : {}) });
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
      if (!await ports.matches(threadId, session.id, item.conversationId) || !await ports.reopen(threadId))
        throw new ReviewCheckError('context_refresh', 'thread_unverified');
      const prompt = edit(session.id, item.conversationId, (live, current) => {
        if ((!current.permanent && currentOf(current) !== item.conversationId) || live.refresh?.status !== 'queued' || live.refresh.id !== request.id ||
            !live.revision) return;
        if (!context.source && !related?.some(member => member.source)) {
          live.related = related;
          return applyMembership(live, emailIds);
        }
        live.refresh = { ...request, status: 'sent', preparation: context, emailIds };
        return preparePrompt(session.mailbox.accountId, session.folder, item.conversationId,
          coverageOf({ ...live, ...context, emailIds }), { refreshId: request.id });
      });
      if (prompt) await ports.send(threadId, prompt);
    } catch (error) {
      refreshFailed(session, item, request, error instanceof ReviewCheckError ? error.reason : 'unavailable',
        'Could not refresh this email’s context. Check the conversation and try Refresh context again.');
    }
  }

  function observeChecklist(sessionId: string, item: Conversation,
    observation: { todos?: Todo[]; issue?: Conversation['checklistIssue'] }, keyed?: Progress) {
    const current = read().session;
    const row = current?.id === sessionId ? lookup(current, item.conversationId) : undefined;
    if (!row || row.ownerPlan || row.status !== item.status || row.revision !== item.revision || row.threadId !== item.threadId ||
        row.approved?.requestId !== item.approved?.requestId) return;
    // The old Checklist may still be visible while the agent initializes the revised one.
    if (row.approved?.revised && observation.todos && !isDeepStrictEqual(row.approved.steps, planSteps(observation.todos))) {
      if (row.todos) ports.diagnose('plan_drift', 'changed');
      observation = { todos: undefined };
    }
    if (row.checklistIssue === observation.issue && isDeepStrictEqual(row.todos, observation.todos)) return;
    if (observation.issue && row.checklistIssue !== observation.issue) ports.diagnose('plan_read', observation.issue);
    if (row.approved && observation.todos && !isDeepStrictEqual(row.approved.steps, planSteps(observation.todos)) &&
        !isDeepStrictEqual(row.todos && planSteps(row.todos), planSteps(observation.todos))) ports.diagnose('plan_drift', 'changed');
    edit(sessionId, row.conversationId, live => {
      if (live.status === 'ready' && !isDeepStrictEqual(live.todos && planSteps(live.todos),
        observation.todos && planSteps(observation.todos))) live.revision = randomUUID();
      savePlan(live, observation.todos, observation.issue, keyed);
      if (live.approved?.revised && !live.progress) live.progress = { done: 0, total: live.approved.steps.length };
    });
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
        for (const item of batch) observeChecklist(session.id, item, { issue });
        continue;
      }
      await Promise.all(batch.map(async item => {
        if (!Object.hasOwn(keyed, item.threadId!)) return observeChecklist(session.id, item, { issue: 'invalid_response' });
        const observation = await readChecklist(item.threadId!);
        if (observation.issue) return observeChecklist(session.id, item, observation);
        // A write between the reads can make the summary stale. The full list is authoritative.
        observeChecklist(session.id, item, observation, keyed[item.threadId!]);
      }));
    }
  }

  const idle = (host: ThreadState) => !host.busy && !host.pending.length && !host.interaction;
  const complete = (approved: Approved, todos: Todo[] | undefined) =>
    Boolean(todos && (todos.length || !approved.steps.length) && todos.every(todo => todo.status === 'completed') &&
      (!approved.revised || isDeepStrictEqual(approved.steps, planSteps(todos))));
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
    edit(session.id, item.conversationId, row => {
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
    for (const key of ['approved', 'ownerAction', 'attention', 'awaitingInteraction', 'originalLink'] as const) delete row[key];
    // New mail in the folder joins the review, so the next plan's archive covers it.
    for (const member of membersOf(row)) {
      member.emailIds = [...new Set([...member.emailIds, ...(additions.get(member.conversationId) ?? [])])];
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
  function requeue(session: Session, item: Conversation, additions: Map<string, string[]>, update: ConversationUpdate) {
    edit(session.id, item.conversationId, (row, current) => requeueRow(row, current, additions, update));
    ports.diagnose('plan_requeue', 'new_mail');
  }

  /** Compare a Topic's emails with Fastmail: what can still be archived, new mail, changes in place and departures. */
  async function freshness(session: Session, item: Conversation, signal: AbortSignal): Promise<Freshness> {
    const found: Freshness = { sources: [], additions: new Map(), update: {}, departed: false };
    const rememberUpdate = ({ incomingSender, ownerReply }: ConversationUpdate) => {
      if (incomingSender) found.update.incomingSender ??= incomingSender;
      if (ownerReply) found.update.ownerReply ??= ownerReply;
    };
    for (const member of membersOf(item)) {
      const mail = target(session, member);
      const present = await members(session, member);
      const inFolder = async () => {
        const { rows } = await reviewCheck('conversation_membership', () =>
          ports.conversation(session.mailbox, new Date().toISOString(), member.conversationId, signal), member.emailIds[0]);
        if (rows.some(row => row.conversationId !== member.conversationId))
          throw new ReviewCheckError('archive', 'conversation_mismatch');
        return rows.map(row => row.emailId);
      };
      if (!present.length) {
        if (member.emailIds.length) found.departed = true;
        const ids = await inFolder();
        if (ids.length) {
          found.additions.set(member.conversationId, ids);
          rememberUpdate(await describeConversationUpdate(mail, ids));
        }
        else if (item.related?.length && member.source) {
          // Another member can still be waiting even though these messages moved elsewhere.
          const check = await ports.review.movedSource(mail, member.source);
          if (check.status === 'new_mail') {
            found.additions.set(member.conversationId, []);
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
          found.additions.set(member.conversationId, await inFolder());
          rememberUpdate(check);
        } else found.sources.push(...snapshot.sources);
      }
    }
    return found;
  }

  async function archivePlan(session: Session, item: Conversation, signal: AbortSignal) {
    if (item.archiveStarted) return archiveStopped(session, item, 'dispatch_unconfirmed', item.archivedCount ?? 0);
    let found: Freshness;
    try {
      found = await freshness(session, item, signal);
      if (!found.additions.size && found.changed) throw new ReviewCheckError('archive', found.changed);
      // Recheck Checklist and the host after the provider reads. New work or a newly opened interaction must settle.
      const latest = await readPlan(item.threadId!);
      const host = await ports.state(item.threadId!);
      observeChecklist(session.id, item, latest);
      const current = lookup(live(session.id), item.conversationId);
      if (!idle(host) || host.failed || !complete(item.approved!, latest.todos) || current?.ownerAction || current?.status !== 'applying') return;
    } catch (error) {
      if (!signal.aborted) archiveStopped(session, item, error instanceof ReviewCheckError ? error.reason : 'freshness_unavailable', 0);
      return;
    }
    signal.throwIfAborted();
    const { additions, update, sources } = found;
    if (additions.size) return requeue(session, item, additions, update);
    if (!sources.length) {
      return edit(session.id, item.conversationId, row => finished(row, 'already_moved',
        `Already moved out of ${folderName(session)} before Inbox Zero archived it.`));
    }
    item = edit(session.id, item.conversationId, row => {
      row.archiveStarted = true;
      row.archiveExpected = sources.length;
      return row;
    });
    let count = 0;
    for (const row of sources) {
      if (signal.aborted) return;
      const outcome = await ports.review.archive(row, session.mailbox.mailboxId, signal).catch(() => 'uncertain' as const);
      if (signal.aborted) return;
      if (outcome !== 'confirmed') return archiveStopped(session, item, outcome, count);
      count++;
      edit(session.id, item.conversationId, live => { live.archivedCount = count; });
    }
    edit(session.id, item.conversationId, row => finished(row, 'confirmed', count === 1 ? 'Archived the email.' : `Archived ${count} emails.`));
  }

  async function dispatch(session: Session, item: Conversation) {
    edit(session.id, item.conversationId, row => { row.approved!.dispatch = 'sending'; });
    let outcome: Approved['dispatch'] = 'uncertain';
    try {
      if (await ports.matches(item.threadId!, session.id, item.conversationId) && await ports.reopen(item.threadId!)) {
        await ports.send(item.threadId!, approvedPrompt(item.approved!));
        outcome = 'sent';
      }
    } catch {
      // A lost send reply can already have delivered approval. Never replay the turn.
    }
    if (outcome === 'uncertain') ports.diagnose('plan_approval_delivery', 'unconfirmed');
    edit(session.id, item.conversationId, row => { row.approved!.dispatch = outcome; });
  }

  async function applyNext(session: Session) {
    const applying = session.conversations.filter(row => row.status === 'applying' && row.approved && row.threadId);
    for (const item of applying) {
      if (disposed) return;
      try {
        if (item.approved!.dispatch === 'queued') { await dispatch(session, item); continue; }
        // An archive checkpoint from an earlier runtime is terminal and never replayed.
        if (item.archiveStarted && !execution) {
          if (item.archivedCount === (item.archiveExpected ?? emailCount(item)))
            edit(session.id, item.conversationId, row => finished(row, 'confirmed', `Archived ${item.archivedCount} emails.`));
          else archiveStopped(session, item, 'dispatch_unconfirmed', item.archivedCount ?? 0);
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
              reason: current.checklistIssue ? 'Review cannot read the approved plan’s progress.' :
                current.approved.dispatch !== 'sent' ? 'Review could not confirm delivery of the approval.' :
                host.failed ? 'The BB conversation stopped with an error.' : 'The conversation is idle with unfinished steps.',
              nextStep: 'Open the conversation and check what remains before continuing.',
            };
        }
        if (!isDeepStrictEqual(current.attention, attention) || Boolean(current.awaitingInteraction) !== Boolean(host.interaction))
          edit(session.id, item.conversationId, row => {
            row.attention = attention;
            row.awaitingInteraction = host.interaction ? true : undefined;
          });
        if (idle(host) && attention && session.phase === 'switching') {
          edit(session.id, item.conversationId, row => { row.status = 'needs_you'; });
          continue;
        }
        if (!idle(host) || attention || execution) continue;
        if (!item.approved!.archive) {
          const latest = await readPlan(item.threadId!);
          const settled = await ports.state(item.threadId!);
          observeChecklist(session.id, item, latest);
          if (idle(settled) && !settled.failed && complete(item.approved!, latest.todos))
            edit(session.id, item.conversationId, row => {
              if (row.status === 'applying' && !row.ownerAction) finished(row, 'not_run', 'Plan complete. The email stays in the mailbox.');
            });
          continue;
        }
        const controller = new AbortController();
        const done = archivePlan(session, current, controller.signal)
          .catch(() => { if (!controller.signal.aborted) archiveStopped(session, current, 'unconfirmed', 0); })
          .finally(() => { execution = undefined; });
        execution = { controller, done };
      } catch {
        ports.diagnose('plan_thread_state', 'unavailable');
      }
    }
  }

  async function archiveThread(session: Session, item: Conversation) {
    if (resultTasks.has(item.conversationId)) return;
    if (item.status !== 'moved' && !item.coveredBy || !item.threadId || item.resultArchived) {
      if (item.archiveThread) edit(session.id, item.conversationId, live => { delete live.archiveThread; });
      return;
    }
    await runResultTask(item.conversationId, 'archiveThread', async () => {
      // Checkpoint before dispatch. A lost reply or restart is reconciled by reading BB.
      edit(session.id, item.conversationId, live => {
        live.chatArchive = 'checking';
        delete live.archiveThread;
      });
      const outcome = await ports.archive(item.threadId!, session.id, item.conversationId).catch(() => 'unconfirmed' as const);
      edit(session.id, item.conversationId, live => { live.chatArchive = outcome; });
      if (outcome === 'dependent' || outcome === 'unconfirmed') ports.diagnose('review_thread_archive', outcome);
      return outcome;
    });
  }

  let nextArchiveCheck = 0;
  async function reconcileMovedArchives(session: Session) {
    const now = Date.now();
    const checkReadBack = now >= nextArchiveCheck;
    if (checkReadBack) nextArchiveCheck = now + 30_000;
    await Promise.all(session.conversations.map(async item => {
      if (item.archiveThread || item.status === 'moved' && item.threadId && !item.chatArchive)
        return archiveThread(session, item);
      if (item.status !== 'moved' && !item.coveredBy || !item.threadId || item.resultArchived || item.chatArchive === 'archived') return;
      if (item.chatArchive === 'busy') {
        const host = await ports.state(item.threadId);
        if (!host.archived && (host.busy || host.pending.length)) return;
        return archiveThread(session, item);
      }
      if (!checkReadBack) return;
      if (!await ports.matches(item.threadId, session.id, item.conversationId)) return;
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
    if (session.permanent && session.discovery.total !== null && Date.now() >= (session.nextDiscoveryAt ?? 0)) {
      update(state => {
        const current = state.session!;
        current.discovery = { before: new Date().toISOString(), total: null, slots: [] };
      });
      rules = undefined;
      session = read().session!;
    }
    if (session.phase === 'switching') {
      await applyNext(session);
      if (!execution && !cleanupRun && !resultTasks.size && session.next && !session.conversations.some(item => item.status === 'applying')) {
        const next = session.next;
        update(state => { state.session = newSession(next); });
      }
      return;
    }
    await Promise.all(session.conversations.filter(item => !item.coveredBy && item.status === 'preparing' && item.prep === 'sent' &&
      !launches.has(item.conversationId)).map(item => settle(session!, item).catch(error => {
      diagnose(session!, item, 'reconcile_' + (error instanceof ReviewCheckError ? error.stage : 'thread'),
        error instanceof ReviewCheckError ? error.reason : 'unavailable', 'uncertain');
    })));
    session = read().session;
    if (!session || disposed) return;
    // A clear review can still have a flagged preparation. Recheck only that row.
    const pending = session.conversations.find(item => !item.coveredBy && item.prep === 'pending' && pendingRecheck(item) &&
      !launches.has(item.conversationId));
    if (pending) startPreparation(session, pending);
    if (options.managed && !session.permanent) {
      for (const item of session.conversations) {
        if (!item.refresh || item.refresh.status === 'failed' || launches.has(item.conversationId)) continue;
        const run = refreshContext(session, item).finally(() => { launches.delete(item.conversationId); });
        launches.set(item.conversationId, run);
      }
      await applyNext(session);
      await reconcileMovedArchives(session);
      return;
    }
    if (session.phase === 'active') {
      scanFolder(session);
      const refreshes = session.permanent ? session.conversations : [lookup(session, currentOf(session) ?? '')];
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
    }
    await applyNext(session);
    await reconcileMovedArchives(session);
    session = read().session;
    if (!session?.permanent && session?.phase === 'active' && session.discovery.total !== null && !cleanupRun && !launches.size && !execution &&
        !session.conversations.some(item => isOpen(item) || item.status === 'applying' || item.archiveThread)) {
      update(state => {
        state.session!.phase = 'clear';
      });
      halt();
    }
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

  function references() {
    return read().session?.conversations.flatMap(item =>
      item.threadId && !item.coveredBy && laneFor(item, undefined, true) ?
        [{ threadId: item.threadId, project: item.brief?.project, area: item.brief?.area }] : []) ?? [];
  }
  function threadReview(conversationId: string, threadId: string) {
    const { session } = read();
    const item = session && lookup(session, conversationId);
    if (!session || !item || item.threadId !== threadId || item.coveredBy ||
        !laneFor(item, currentOf(session), session.permanent)) return null;
    return { sessionId: session.id, conversationId, folder: session.folder };
  }
  return { view, references, threadReview, start, enable, email, open, approve, revise, skip: skipCard, refresh: refreshCard, recheck: recheckPreparation, openThread, markDone, archiveResult,
    ready, waitForOwner, owns, wake, searchMail, selectGroup, regroupReview, reviewOriginal,
    async dispose() {
      disposed = true;
      halt();
      execution?.controller.abort();
      await Promise.all([working, scan?.done, execution?.done, cleanupRun?.done, ...launches.values()]);
      await Promise.allSettled([...resultTasks.values()].map(task => task.done));
      await Promise.allSettled(opening.values());
      await Promise.allSettled(checks.values());
    } };
}

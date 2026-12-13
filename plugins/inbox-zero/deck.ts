import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import type { approval, automaticResult, deckRpc, mailbox, OwnerAction, PlanReady, progress, recheck, refresh, skip, Todo, View } from './deck-contract.ts';
import { standingResultSentence } from './deck-contract.ts';
import { approvedPrompt, preparePrompt } from './deck-prompts.ts';
import { pageSize, relatedCandidates, type conversation, type Discovery, type Membership, type page, type reviewMetadata } from './folder-review.ts';
import { isStandingAction, type CleanupTarget, type startupCleanup } from './startup-cleanup.ts';
import type { MailSnapshot, MailTarget, reviewMail } from './review-mail.ts';
import { type Diagnose, ReviewCheckError, reviewCheck } from './review-diagnostics.ts';

type Mailbox = z.infer<typeof mailbox>;
type Status = NonNullable<View['session']>['conversations'][number]['status'];
type Row = NonNullable<View['session']>['conversations'][number];
type Result = NonNullable<NonNullable<View['session']>['conversations'][number]['result']>;
type ArchiveOutcome = z.output<typeof deckRpc.deckArchiveResult.output>['outcome'];
type AttentionThread = NonNullable<Row['attention']>['thread'];
type Opened = Omit<z.output<typeof deckRpc.deckOpenThread.output>, 'view'>;
type Preparation = { source: MailSnapshot };
type RefreshRequest = { id: string; requestedAt: number };
type ContextRefresh = (RefreshRequest & ({ status: 'queued' } |
  { status: 'sent'; preparation: Preparation; emailIds: string[] })) | { status: 'failed'; message: string };
type PreparationRecheck = { key: string } & (
  { status: 'queued' | 'recovered' | 'failed' } | { status: 'working'; dispatchedAt: number });
type Progress = z.output<typeof progress>;
type Approved = {
  requestId: string; fingerprint: string; archive: boolean; steps: string[];
  dispatch: 'queued' | 'sending' | 'sent' | 'uncertain';
};
type Conversation = {
  conversationId: string; subject: string; emailIds: string[]; status: Status; round: number;
  startingIds?: string[]; screened?: number; moved?: number;
  threadId?: string; prep?: 'pending' | 'sent'; prompts?: number; spawnUnconfirmed?: true;
  recheck?: PreparationRecheck; preparationNextStep?: string;
  originalLink?: { emailId: string; url: string };
  source?: MailSnapshot; candidateIds?: string[];
  /** Prepared again because someone else wrote in the conversation after approval. */
  newMail?: { sender?: string }; requeues?: number;
  refresh?: ContextRefresh;
  brief?: Pick<PlanReady, 'brief' | 'excerpt' | 'archive'>; revision?: string;
  todos?: Todo[]; checklistIssue?: 'unavailable' | 'invalid_response'; progress?: Progress;
  approved?: Approved;
  ownerAction?: OwnerAction; attention?: OwnerAction; awaitingInteraction?: true;
  archiveStarted?: true; archivedCount?: number; markDoneReceipt?: string;
  result?: Result; archiveThread?: true; notice?: string; detail?: string;
  chatArchive?: ArchiveOutcome | 'checking'; resultArchived?: true;
};
type CleanupResult = z.infer<typeof automaticResult> & { resultArchived?: true };
type Cleanup = { archived: number; archives: CleanupResult[]; trashes?: CleanupResult[];
  ambiguous: number; blocked: number; uncertain: number; issue?: string };
export const cleanupResults = ({ archives, trashes }: Cleanup) => [...archives, ...(trashes ?? [])];
type Next = { mailbox: Mailbox; folder: string; projectId: string; inbox: boolean };
type Session = {
  version: 6; id: string; mailbox: Mailbox; folder: string; projectId: string; inbox: boolean;
  phase: 'active' | 'switching' | 'clear'; round: number; next?: Next;
  current?: string;
  parentThreadId?: string; discovery: Discovery & { slots: string[] }; cleanup: Cleanup;
  conversations: Conversation[];
};
export type DeckState = { revision: number; session: Session | null };
type ThreadState = { busy: boolean; pending: string[]; failed?: boolean; archived?: true; interaction?: boolean };
export type DeckPorts = {
  folder(mailbox: Mailbox): Promise<{ folder: string; projectId: string; inbox?: boolean }>;
  cleanup?: ReturnType<typeof startupCleanup>;
  page(mailbox: Mailbox, before: string, cursor: { state: string; offset: number } | undefined, signal: AbortSignal): Promise<z.output<typeof page>>;
  conversation(mailbox: Mailbox, before: string, conversationId: string, signal: AbortSignal): Promise<z.output<typeof conversation>>;
  skim(mailbox: Mailbox, emailIds: string[], signal: AbortSignal): Promise<z.output<typeof reviewMetadata>>;
  membership(mailbox: Mailbox, emailIds: string[]): Promise<z.output<typeof reviewMetadata>['rows']>;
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

const lookAhead = 5;
const refreshTimeout = 5 * 60_000;
const findThreadStep = 'Open this email’s conversation and check its status, then recheck preparation.';
const openStatuses: Status[] = ['found', 'screening', 'preparing', 'ready'];
const isOpen = (item: Conversation) => openStatuses.includes(item.status);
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

function newMailNotice(sender: string | undefined, preparing: boolean) {
  const who = sender ? `New email from ${sender}` : 'New email in this conversation';
  return preparing ? `${who}, preparing again.` : `${who}. Review the updated plan.`;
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
    sessionId, item.conversationId, item.revision, planSteps(todos), archive,
  ])).digest('hex');
}

export function planProgress(todos: Todo[]): Progress {
  const current = todos.find(todo => todo.status === 'in_progress');
  return { total: todos.length, done: todos.filter(todo => todo.status === 'completed').length,
    ...(current ? { active: current.activeForm ?? current.content } : {}) };
}

function laneFor(item: Conversation, current: string | undefined): Row['lane'] {
  if (item.resultArchived || item.result?.automatic || item.status === 'moved') return null;
  if (item.conversationId === current) return 'now';
  if (item.status === 'found') return 'up_next';
  if (item.status === 'done') return 'done';
  // A blocked preparation may retain an earlier approval after a card was invalidated.
  // The saved needs_you status is written by application and follow-up handling.
  if (item.status === 'applying' || item.status === 'needs_you') return 'applying';
  return 'preparing';
}

export function decisionDeck(store: { read(): DeckState; save(state: DeckState): void }, ports: DeckPorts) {
  let disposed = false;
  let working: Promise<void> | undefined;
  let scan: Task | undefined;
  let skimScan: Task | undefined;
  let cleanupRun: Task | undefined;
  let execution: Task | undefined;
  let retryScanAt = 0;
  let retrySkimAt = 0;
  let rules: { sessionId: string; loaded: Awaited<ReturnType<NonNullable<DeckPorts['cleanup']>['load']>> } | undefined;
  const launches = new Map<string, Promise<void>>();
  let parenting: { sessionId: string; done: Promise<string | undefined> } | undefined;
  const warnings = new Map<string, string>();
  const resultTasks = new Map<string, { action: 'archiveResult' | 'archiveThread'; done: Promise<ArchiveOutcome> }>();
  const opening = new Map<string, Promise<Opened>>();

  function runResultTask(conversationId: string, action: 'archiveResult' | 'archiveThread', work: () => Promise<ArchiveOutcome>) {
    const done = Promise.resolve().then(work).finally(() => { resultTasks.delete(conversationId); });
    resultTasks.set(conversationId, { action, done });
    return done;
  }

  function read(): DeckState {
    const state = store.read();
    if (state.session?.version !== 6) state.session = null;
    return state;
  }
  const lookup = (session: Session, id: string) => session.conversations.find(item => item.conversationId === id);
  const queue = (session: Session) => session.conversations.filter(isOpen);
  const windowOf = (session: Session) => queue(session).slice(0, 1 + lookAhead);
  const currentOf = (session: Session) => {
    if (session.phase !== 'active') return;
    const current = session.current ? lookup(session, session.current) : undefined;
    if (current?.status === 'ready') return current.conversationId;
    return session.conversations.find(item => item.status === 'ready')?.conversationId;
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
    const lane = laneFor(item, current);
    const recheckKey = session.phase !== 'switching' ? preparationRecheckKey(item) : undefined;
    const found = lane ? attentionFor(item, recheckKey) : undefined;
    const thread: AttentionThread = item.threadId ? { state: 'open', threadId: item.threadId } : { state: 'start' };
    return { lane, recheckKey, attention: found ? { ...found, thread } : undefined };
  }

  function view(): View {
    const { revision, session } = read();
    if (!session) return { revision, session: null };
    const reviewable = session.conversations.filter(item => !item.result?.automatic && item.round === session.round);
    const activity: NonNullable<View['session']>['activity'] = [];
    if (session.phase === 'switching') activity.push('switching');
    if (session.phase === 'active') {
      if (ports.cleanup && rules?.sessionId !== session.id) activity.push('rules');
      if (session.discovery.total === null) activity.push('discovering');
      if (session.conversations.some(item => item.status === 'screening')) activity.push('screening');
      if (session.conversations.some(item => item.status === 'preparing')) activity.push('preparing');
    }
    if (session.conversations.some(item => item.status === 'applying' && !item.attention)) activity.push('applying');
    const current = currentOf(session);
    const skimById = new Map(session.discovery.skim?.map(row => [row.emailId, row]));
    const conversations: Row[] = session.conversations.map(item => {
      const { lane, recheckKey, attention } = flag(session, item, current);
      const work = item.status === 'applying' && !attention ? item.archiveStarted ? 'archive' :
        item.approved?.dispatch === 'queued' ? 'queued' : 'running' : undefined;
      const steps = item.todos && planSteps(item.todos);
      const drift = item.approved && steps && !isDeepStrictEqual(item.approved.steps, steps);
      // The displayed original already has its own verified date. Use the existing mailbox skim for the rest.
      const otherMessages = item.status === 'ready' ? item.emailIds.flatMap(id => {
        const metadata = skimById.get(id);
        if (id === item.source?.mail.message.id || metadata?.conversationId !== item.conversationId) return [];
        return [{ id, subject: metadata.subject, receivedAt: metadata.receivedAt }];
      }).sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt)) : [];
      return {
        conversationId: item.conversationId, subject: item.subject, status: lane === 'applying' && !attention ? 'applying' : item.status, emailCount: item.emailIds.length,
        lane, ...(work ? { work } : {}), ...(attention ? { attention } : {}),
        ...(item.chatArchive ? { chatArchive: item.chatArchive } : {}),
        ...(item.threadId ? { threadId: item.threadId } : {}),
        ...(item.source ? { mail: item.source.mail } :
          item.originalLink && item.originalLink.emailId === item.emailIds.at(-1) ? { sourceUrl: item.originalLink.url } : {}),
        ...(item.revision ? { revision: item.revision } : {}),
        ...(item.brief && item.status === 'ready' ? { card: {
          ...item.brief, ...(otherMessages.length ? { otherMessages } : {}),
          plan: !item.todos || item.checklistIssue ? { state: 'unavailable' as const } : {
            state: 'available' as const, todos: item.todos,
            fingerprints: { archive: fingerprint(session.id, item, item.todos, true), keep: fingerprint(session.id, item, item.todos, false) },
          },
        } } : {}),
        ...(item.progress ? { progress: item.progress } : {}),
        ...(item.checklistIssue ? { planUnavailable: true as const } : {}),
        ...(drift && item.status === 'applying' ? { planChange: { approved: item.approved!.steps, current: steps } } : {}),
        ...(item.refresh ? { refresh: item.refresh.status === 'failed' ? item.refresh : { status: 'working' as const } } : {}),
        ...resultControls(item),
        ...(recheckKey ? { recheckKey } : {}),
        ...(item.recheck ? { recheck: { status: item.recheck.status } } : {}),
        ...(item.notice ? { notice: item.notice } : {}),
        ...(item.detail ? { detail: item.detail } : {}),
        ...(item.result ? { result: item.result } : {}),
      };
    });
    const { total, loadingError } = session.discovery;
    const cleanupRows = (rows: CleanupResult[]) => rows.map(row => row.resultArchived ? row :
      { ...row, archiveResultKey: cleanupResultKey(session.round, row.emailId) });
    return { revision, session: {
      id: session.id, mailbox: session.mailbox, folder: session.folder, phase: session.phase,
      ...(session.parentThreadId ? { parentThreadId: session.parentThreadId } : {}),
      current: current ?? null,
      attentionCount: conversations.filter(row => row.attention).length,
      counts: {
        total: reviewable.length, finished: reviewable.filter(item => !isOpen(item) && item.status !== 'applying').length,
        automatic: session.conversations.filter(item => item.result?.automatic && item.round === session.round).length,
        moved: reviewable.filter(item => item.status === 'moved').length, complete: total !== null,
      },
      discovery: total !== null ? 'verified' : loadingError ? 'retrying' : 'loading',
      activity, cleanup: { ...session.cleanup, archives: cleanupRows(session.cleanup.archives),
        ...(session.cleanup.trashes ? { trashes: cleanupRows(session.cleanup.trashes) } : {}) },
      conversations,
    } };
  }

  const target = (session: Session, item: Conversation, emailIds = item.emailIds): MailTarget => ({
    accountId: session.mailbox.accountId, mailboxId: session.mailbox.mailboxId, conversationId: item.conversationId,
    emailIds, anchorId: emailIds.at(-1)!,
  });
  const candidates = (session: Session, item: Conversation) => item.source
    // Subject and sender only: Review does not read the body for cards.
    ? relatedCandidates(session.discovery.skim, item.conversationId, item.source.mail.message.subject, '', item.source.mail.sender) : [];
  function reprepare(item: Conversation, notice: string) {
    item.status = 'preparing';
    item.prep = 'pending';
    item.notice = notice;
    for (const key of ['source', 'candidateIds', 'brief', 'revision', 'todos', 'progress', 'checklistIssue', 'refresh'] as const) delete item[key];
  }
  function applyMembership(item: Conversation, emailIds: string[], countMoved = true) {
    item.startingIds ??= item.emailIds;
    if (countMoved) item.moved = (item.moved ?? 0) + item.emailIds.length - emailIds.length;
    if (!isDeepStrictEqual(item.emailIds, emailIds)) delete item.originalLink;
    item.emailIds = emailIds;
    if (!emailIds.length) {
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
    return { version: 6, id: randomUUID(), mailbox: next.mailbox, folder: next.folder, projectId: next.projectId, inbox: next.inbox,
      phase: 'active', round: 1, conversations: [],
      discovery: { before: new Date().toISOString(), total: null, skimOffset: 0, skim: [], slots: [] },
      cleanup: { archived: 0, archives: [], ambiguous: 0, blocked: 0, uncertain: 0 } };
  }
  function halt() {
    scan?.controller.abort();
    skimScan?.controller.abort();
    cleanupRun?.controller.abort();
    retryScanAt = retrySkimAt = 0;
  }

  /** Choose the mailbox. A different mailbox ends this review once any running write settles. The same mailbox checks for new mail when clear. */
  async function start(input: Mailbox) {
    while (read().session?.phase === 'clear' && resultTasks.size)
      await Promise.allSettled([...resultTasks.values()].map(task => task.done));
    const prior = read().session;
    if (prior && isDeepStrictEqual(prior.mailbox, input) && prior.phase !== 'switching') {
      if (prior.phase === 'clear') {
        update(state => {
          const session = state.session!;
          session.phase = 'active';
          session.round++;
          session.discovery = { before: new Date().toISOString(), total: null, skimOffset: 0, skim: [], slots: [] };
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

  async function approve(input: z.output<typeof approval>, callingThread?: string) {
    const { sessionId, conversationId, requestId, archive } = input;
    const changed = () => {
      ports.diagnose('plan_approval', 'fingerprint_mismatch');
      return new DeckError('The plan changed, look again.');
    };
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    const sameRequest = (current: Conversation) => current.approved?.requestId === requestId &&
      current.approved.fingerprint === input.fingerprint && current.approved.archive === archive;
    if (item && sameRequest(item)) return { view: view(), approved: item.approved!, inThread: false };
    if (session.phase !== 'active' || item?.status !== 'ready' || !item.threadId || !item.brief ||
        item.refresh) throw changed();
    const inThread = callingThread === item.threadId;
    const threadId = item.threadId;
    if (!inThread && currentOf(session) !== conversationId) throw changed();
    if (!await ports.matches(threadId, sessionId, conversationId)) throw new DeckError('The email’s BB conversation could not be verified.');
    const observed = await readPlan(threadId);
    const current = lookup(live(sessionId), conversationId);
    if (current && sameRequest(current)) return { view: view(), approved: current.approved!, inThread: false };
    if (current?.status !== 'ready' || current.revision !== item.revision ||
        current.refresh) throw changed();
    if (observed.issue) {
      observeChecklist(sessionId, current, observed);
      throw new DeckError('The plan is unavailable. Check Checklist in BB and look again.');
    }
    if (fingerprint(sessionId, item, observed.todos, archive) !== input.fingerprint) {
      observeChecklist(sessionId, current, observed);
      throw changed();
    }
    const approved: Approved = { requestId, fingerprint: input.fingerprint, archive, steps: planSteps(observed.todos),
      dispatch: inThread ? 'sent' : 'queued' };
    edit(sessionId, conversationId, (live, review) => {
      if (review.phase !== 'active' || !inThread && currentOf(review) !== conversationId) throw changed();
      savePlan(live, observed.todos);
      live.approved = approved;
      live.status = 'applying';
      delete live.refresh;
      delete live.notice;
    });
    wake();
    return { view: view(), approved, inThread };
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
      if (currentOf(session) !== item.conversationId || item.revision !== input.revision || !item.threadId || !item.brief) throw new DeckError('This card changed. Read the current plan before refreshing it.');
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
      current.recheck = { key: recheckKey, status: 'queued' };
    });
    wake();
    return { status: 'queued' as const, view: view() };
  }

  async function bound(threadId: string, sessionId: string, conversationId: string) {
    if (!await ports.matches(threadId, sessionId, conversationId))
      throw new DeckError('This tool belongs to the email’s Inbox Zero conversation.');
  }

  async function ready(threadId: string, sessionId: string, conversationId: string, input: PlanReady) {
    await bound(threadId, sessionId, conversationId);
    const before = lookup(live(sessionId), conversationId);
    const observed = await readPlan(threadId);
    const { refreshId, recheckKey, ...brief } = input;
    edit(sessionId, conversationId, (item, session) => {
      if (disposed || session.phase === 'switching' || item.threadId && item.threadId !== threadId ||
          (item.status !== 'preparing' && item.status !== 'ready') || !item.source ||
          item.status === 'preparing' && item.prep !== 'sent' || item.revision !== before?.revision)
        throw new DeckError('This review is no longer preparing a plan.');
      const refresh = item.refresh;
      const recheck = pendingRecheck(item);
      if (refreshId !== (refresh?.status === 'sent' ? refresh.id : undefined) ||
          refresh?.status === 'queued' || recheckKey !== recheck?.key)
        throw new DeckError('The preparation request changed. Read its current message.');
      if (refresh?.status === 'sent') {
        Object.assign(item, refresh.preparation);
        item.emailIds = refresh.emailIds;
        delete item.refresh;
      } else if (refresh?.status === 'failed') delete item.refresh;
      if (recheck) item.recheck = { key: recheck.key, status: 'recovered' };
      if (refresh || !isDeepStrictEqual(item.brief, brief) || item.status !== 'ready') item.revision = randomUUID();
      item.brief = brief;
      item.threadId = threadId;
      item.status = 'ready';
      if (item.newMail) item.notice = newMailNotice(item.newMail.sender, false);
      delete item.newMail;
      delete item.detail;
      delete item.spawnUnconfirmed;
      if (observed.issue && item.checklistIssue !== observed.issue) ports.diagnose('plan_read', observed.issue);
      savePlan(item, observed.todos, observed.issue);
      if (session.phase === 'clear') session.phase = 'active';
    });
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

  async function relatedOriginal(threadId: string, sessionId: string, conversationId: string, emailId: string) {
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    const candidate = session.discovery.skim.find(row => row.emailId === emailId);
    if (!candidate || !item?.candidateIds?.includes(emailId) || !await ports.matches(threadId, sessionId, conversationId))
      throw new DeckError('This original is outside the current card’s related evidence.');
    return ports.review.readRelated(session.mailbox.accountId, candidate);
  }

  async function reviewOriginal(threadId: string, sessionId: string, conversationId: string, emailId: string) {
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    if (!item?.emailIds.includes(emailId) || !await ports.matches(threadId, sessionId, conversationId))
      throw new DeckError('This message is outside the current conversation’s review.');
    const expected = (item.refresh?.status === 'sent' ? item.refresh.preparation.source : item.source)?.sources
      .find(row => row.emailId === emailId);
    return ports.review.readRelated(session.mailbox.accountId, { emailId, conversationId }, expected);
  }

  async function resolveThread(sessionId: string, conversationId: string): Promise<Opened> {
    const session = live(sessionId);
    const item = lookup(session, conversationId);
    if (!item || item.resultArchived) throw new DeckError('This email is no longer on the board.');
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
    const item = session.conversations.find(row => row.conversationId === conversationId || row.emailIds.includes(emailId));
    return Boolean(item && ((item.status === 'applying' || item.status === 'needs_you' && item.approved?.archive) ||
      pendingRecheck(item) || session.phase === 'active' && isOpen(item)));
  }

  // Discovery -------------------------------------------------------------
  function addPage(session: Session, rows: Membership[]) {
    const { slots } = session.discovery;
    const seen = new Set(slots);
    for (const row of rows) {
      if (seen.has(row.emailId)) continue;
      let item = lookup(session, row.conversationId);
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

  async function scanPage(session: Session, signal: AbortSignal, skimming: boolean) {
    const discovery = session.discovery;
    const save = (change: (current: Session) => void) => {
      if (signal.aborted || disposed) return;
      update(state => { if (state.session?.id === session.id) change(state.session); });
    };
    try {
      if (!skimming) {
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
        // A new message can replace an older result. Let an in-flight thread archive settle first.
        while (resultTasks.size && !signal.aborted) await Promise.allSettled([...resultTasks.values()].map(task => task.done));
        return save(current => {
          delete current.discovery.loadingError;
          addPage(current, next.rows);
          if (rows.length === next.total) {
            current.discovery.total = current.discovery.slots.length;
            delete current.discovery.inventory;
          } else current.discovery.inventory = { state: next.state, total: next.total, rows };
        });
      }
      const emailIds = discovery.slots.slice(discovery.skimOffset, discovery.skimOffset + pageSize);
      const { rows } = emailIds.length ? await ports.skim(session.mailbox, emailIds, signal) : { rows: [] };
      const byId = new Map(rows.map(row => [row.emailId, row]));
      save(current => {
        for (const emailId of emailIds) {
          const row = byId.get(emailId);
          if (row?.skim) current.discovery.skim.push({ emailId, conversationId: row.conversationId, ...row.skim });
          else current.discovery.skimIncomplete = true;
        }
        current.discovery.skimOffset = discovery.skimOffset + emailIds.length;
      });
    } catch {
      if (signal.aborted) return;
      if (skimming) retrySkimAt = Date.now() + 3000;
      else {
        retryScanAt = Date.now() + 3000;
        save(current => { current.discovery.loadingError = true; });
      }
    }
  }

  function scanFolder(session: Session) {
    const { discovery } = session;
    if (discovery.total === null && !scan && Date.now() >= retryScanAt) {
      const controller = new AbortController();
      scan = { controller, done: scanPage(session, controller.signal, false).finally(() => { scan = undefined; }) };
    }
    if (discovery.skimOffset < discovery.slots.length && !skimScan && Date.now() >= retrySkimAt) {
      const controller = new AbortController();
      skimScan = { controller, done: scanPage(session, controller.signal, true).finally(() => { skimScan = undefined; }) };
    }
  }

  async function members(session: Session, item: Conversation) {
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
    item.emailIds = [...new Set([...rows.map(row => row.emailId), ...item.emailIds])];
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
    const standing = loaded?.rules.some(rule => rule.action === 'archive') || wave.some(item => item.screened !== undefined);
    const controller = new AbortController();
    const done = Promise.all((standing ? wave.slice(0, 1) : wave).map(item =>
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
        if (disposed || current.phase === 'switching' || live.status !== 'preparing' ||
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
      if (request && !emailIds.length)
        return fail('mailbox_membership_missing', 'Review could not find any of the original messages in this mailbox.',
          'Check the original conversation in Fastmail and confirm which mailbox contains it.');
      if (emailIds.length !== item.emailIds.length) {
        item = save(live => { applyMembership(live, emailIds); return live; });
        if (!emailIds.length) return;
      }
      stage = 'source';
      let source: MailSnapshot;
      try {
        source = await ports.review.readMail(target(session, item), originalLink => save(live => {
          if (live.emailIds.at(-1) === originalLink.emailId) live.originalLink = originalLink;
        }));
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
      const context: Preparation = { source };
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
      const related = save((live, current) => {
        Object.assign(live, context, { subject: source.mail.message.subject });
        const found = candidates(current, live);
        live.candidateIds = found.map(row => row.emailId);
        // Checkpoint dispatch so a restart can check the original thread before attempting recovery.
        live.prep = 'sent';
        live.prompts = (live.prompts ?? 0) + 1;
        if (existing) {
          live.threadId = existing;
          delete live.spawnUnconfirmed;
        } else live.spawnUnconfirmed = true;
        if (request) live.recheck = { key: request.key, status: 'working', dispatchedAt: Date.now() };
        return live.candidateIds;
      });
      const prompt = preparePrompt(session.mailbox.accountId, session.folder, item.conversationId,
        item.emailIds, related, { ...(request ? { recheckKey: request.key } : {}), ...(item.newMail ? { newMail: true } : {}) });
      if (existing) {
        stage = 'thread_send';
        await ports.send(existing, prompt);
        return;
      }
      stage = 'thread_spawn';
      const threadId = await ports.spawn(session.projectId, session.id, item.conversationId, prompt, source.mail.message.subject, parent);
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
      if (!remaining.length) {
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
      const context: Preparation | undefined = emailIds.length ? { source: await ports.review.readMail(mail) } : undefined;
      if (!await ports.matches(threadId, session.id, item.conversationId) || !await ports.reopen(threadId))
        throw new ReviewCheckError('context_refresh', 'thread_unverified');
      const prompt = edit(session.id, item.conversationId, (live, current) => {
        if (currentOf(current) !== item.conversationId || live.refresh?.status !== 'queued' || live.refresh.id !== request.id ||
            !live.revision) return;
        if (!context) return applyMembership(live, emailIds);
        const related = candidates(current, { ...live, source: context.source });
        live.candidateIds = related.map(row => row.emailId);
        live.refresh = { ...request, status: 'sent', preparation: context, emailIds };
        return preparePrompt(session.mailbox.accountId, session.folder, item.conversationId, emailIds,
          related.map(row => row.emailId), { refreshId: request.id });
      });
      if (prompt) await ports.send(threadId, prompt);
    } catch (error) {
      refreshFailed(session, item, request, error instanceof ReviewCheckError ? error.reason : 'unavailable',
        'Could not refresh this email’s context. Check the conversation and try Refresh context again.');
    }
  }

  function observeChecklist(sessionId: string, item: Conversation, observation: Awaited<ReturnType<typeof readChecklist>>, keyed?: Progress) {
    const current = read().session;
    const row = current?.id === sessionId ? lookup(current, item.conversationId) : undefined;
    if (!row || row.status !== item.status || row.revision !== item.revision || row.threadId !== item.threadId ||
        row.approved?.requestId !== item.approved?.requestId) return;
    if (row.checklistIssue === observation.issue && isDeepStrictEqual(row.todos, observation.todos)) return;
    if (observation.issue && row.checklistIssue !== observation.issue) ports.diagnose('plan_read', observation.issue);
    if (row.approved && observation.todos && !isDeepStrictEqual(row.approved.steps, planSteps(observation.todos)) &&
        !isDeepStrictEqual(row.todos && planSteps(row.todos), planSteps(observation.todos))) ports.diagnose('plan_drift', 'changed');
    edit(sessionId, row.conversationId, live => savePlan(live, observation.todos, observation.issue, keyed));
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
    const rows = session.conversations.filter(item => item.threadId && (item.status === 'ready' || item.status === 'applying'));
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
    Boolean(todos && (todos.length || !approved.steps.length) && todos.every(todo => todo.status === 'completed'));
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
    const detail = count ? `Archived ${count} of ${item.emailIds.length} emails.` :
      dispatched ? 'The archive could not be confirmed.' : 'The reviewed email could not be verified for archive.';
    edit(session.id, item.conversationId, row => {
      row.status = 'needs_you';
      row.result = { status: 'needs_you', archiveState: state, sentence: detail };
      row.attention = { reason: detail, nextStep: 'Check the original in Fastmail and decide whether to archive it.' };
    });
  }

  /** Someone else wrote in the conversation after approval. Prepare it again in the same thread; nothing is archived. */
  function requeue(session: Session, item: Conversation, folderIds: string[], sender?: string) {
    ports.diagnose('plan_requeue', 'new_mail');
    edit(session.id, item.conversationId, row => {
      reprepare(row, newMailNotice(sender, true));
      for (const key of ['approved', 'ownerAction', 'attention', 'awaitingInteraction', 'originalLink'] as const) delete row[key];
      // New mail in the folder joins the review, so the next plan's archive covers it.
      row.emailIds = [...new Set([...row.emailIds, ...folderIds])];
      if (row.startingIds) row.startingIds = [...new Set([...row.startingIds, ...folderIds])];
      row.newMail = sender ? { sender } : {};
      row.requeues = (row.requeues ?? 0) + 1;
      row.prompts = 0;
    });
  }

  async function archivePlan(session: Session, item: Conversation, signal: AbortSignal) {
    if (item.archiveStarted) return archiveStopped(session, item, 'dispatch_unconfirmed', item.archivedCount ?? 0);
    const mail = target(session, item);
    let snapshot: MailSnapshot | undefined;
    let newMail: { folderIds: string[]; sender?: string } | undefined;
    try {
      const before = item.source!;
      const present = await members(session, item);
      // Mail of this conversation now in the folder, including anything new.
      const inFolder = async () => (await reviewCheck('conversation_membership', () =>
        ports.conversation(session.mailbox, new Date().toISOString(), item.conversationId, signal), item.emailIds[0])).rows;
      if (!present.length) {
        // Every reviewed email left the folder another way: Done, unless newer mail in this conversation is there now.
        const rows = await inFolder();
        if (rows.length) newMail = { folderIds: rows.map(row => row.emailId) };
      } else if (present.length !== item.emailIds.length) throw new ReviewCheckError('archive', 'membership_changed');
      else {
        snapshot = await ports.review.readMail(mail);
        // The only archive rule: nothing new from anyone else in this conversation since review.
        const check = await ports.review.archiveSource(mail, before, snapshot);
        if (check.status === 'changed') throw new ReviewCheckError('archive', 'source_changed');
        if (check.status === 'new_mail')
          newMail = { folderIds: (await inFolder()).map(row => row.emailId), sender: check.sender };
      }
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
    if (newMail) return requeue(session, item, newMail.folderIds, newMail.sender);
    if (!snapshot) {
      const folder = session.folder.split('/').at(-1) || session.folder;
      return edit(session.id, item.conversationId, row => finished(row, 'already_moved',
        `Already moved out of ${folder} before Inbox Zero archived it.`));
    }
    item = edit(session.id, item.conversationId, row => { row.archiveStarted = true; return row; });
    let count = 0;
    for (const row of snapshot.sources) {
      if (signal.aborted) return;
      const outcome = await ports.review.archive(row, mail.mailboxId, signal).catch(() => 'uncertain' as const);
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
        await ports.send(item.threadId!, approvedPrompt(item.approved!.steps, item.approved!.archive));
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
          if (item.archivedCount === item.emailIds.length)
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
    if (item.status !== 'moved' || !item.threadId || item.resultArchived) {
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
      if (item.status !== 'moved' || !item.threadId || item.resultArchived || item.chatArchive === 'archived') return;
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
    if (session.phase === 'switching') {
      await applyNext(session);
      if (!execution && !cleanupRun && !resultTasks.size && session.next && !session.conversations.some(item => item.status === 'applying')) {
        const next = session.next;
        update(state => { state.session = newSession(next); });
      }
      return;
    }
    await Promise.all(session.conversations.filter(item => item.status === 'preparing' && item.prep === 'sent' &&
      !launches.has(item.conversationId)).map(item => settle(session!, item).catch(error => {
      diagnose(session!, item, 'reconcile_' + (error instanceof ReviewCheckError ? error.stage : 'thread'),
        error instanceof ReviewCheckError ? error.reason : 'unavailable', 'uncertain');
    })));
    session = read().session;
    if (!session || disposed) return;
    // A clear review can still have a flagged preparation. Recheck only that row.
    const pending = session.conversations.find(item => item.prep === 'pending' && pendingRecheck(item) &&
      !launches.has(item.conversationId));
    if (pending) startPreparation(session, pending);
    if (session.phase === 'active') {
      scanFolder(session);
      const current = lookup(session, currentOf(session) ?? '');
      if (current?.refresh && current.refresh.status !== 'failed' && !launches.has(current.conversationId)) {
        const refreshSession = session;
        const run = refreshContext(refreshSession, current).finally(() => { launches.delete(current.conversationId); });
        launches.set(current.conversationId, run);
      }
      if (ports.cleanup && rules?.sessionId !== session.id) loadRules(session);
      else screenAhead(session);
      for (const item of windowOf(session)) {
        if (item.status !== 'preparing' || item.prep !== 'pending' || pendingRecheck(item) || launches.has(item.conversationId)) continue;
        startPreparation(session, item);
      }
    }
    await applyNext(session);
    await reconcileMovedArchives(session);
    session = read().session;
    if (session?.phase === 'active' && session.discovery.total !== null && !cleanupRun && !launches.size && !execution &&
        !session.conversations.some(item => isOpen(item) || item.status === 'applying' || item.archiveThread)) {
      update(state => {
        state.session!.phase = 'clear';
        state.session!.discovery.skim = [];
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

  return { view, start, approve, skip: skipCard, refresh: refreshCard, recheck: recheckPreparation, openThread, markDone, archiveResult,
    ready, waitForOwner, owns, wake, relatedOriginal, reviewOriginal,
    async dispose() {
      disposed = true;
      halt();
      execution?.controller.abort();
      await Promise.all([working, scan?.done, skimScan?.done, execution?.done, cleanupRun?.done, ...launches.values()]);
      await Promise.allSettled([...resultTasks.values()].map(task => task.done));
      await Promise.allSettled(opening.values());
    } };
}

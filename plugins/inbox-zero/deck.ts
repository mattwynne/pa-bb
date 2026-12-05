import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import { availableChoices, bodyUnavailable, unavailableBodyDetail, type card, type deckRpc, type report, type revision, type scope, type submission } from './deck-contract.ts';
import { preparePrompt, taskPrompt } from './deck-prompts.ts';
import { pageSize, relatedCandidates, type conversation, type Discovery, type Membership, type page, type reviewMetadata } from './folder-review.ts';
import type { CleanupProgress, CleanupTarget, startupCleanup } from './startup-cleanup.ts';
import type { Approval, MailSnapshot, reviewExecution } from './review-execution.ts';
import { type Diagnose, ReviewCheckError, reviewCheck } from './review-diagnostics.ts';

type Scope = z.infer<typeof scope>;
type Card = z.infer<typeof card>;
type Report = z.infer<typeof report>;
type Submit = z.infer<typeof submission>;
type View = z.output<typeof deckRpc.deckRead.output>;
type Result = Report & { requestId: string; conversationId: string };
type Task = { id: string; conversationId: string; kind: 'question' | 'decision'; text: string; approval?: Approval; source?: MailSnapshot };
type Lane = Task & { began?: true; report?: Report; cancelQueued?: true; cancelled?: true; stopTurn?: true; interrupted?: true; stale?: true };
type Phase = 'waiting' | 'preparing' | 'ready' | 'blocked' | 'moved';
type Item = {
  conversationId: string; subject: string; emailIds: string[];
  phase: Phase; threadId?: string; card?: Card; detail?: string; preparationStopped?: true;
  source?: MailSnapshot; approvalRevision?: string;
  contactProof?: string;
  moved?: number;
  startingIds?: string[];
  screened?: number;
  screeningSettled?: true;
  candidateIds?: string[];
  visible?: true;
  archivePending?: true;
  // Retain older answers and unsent text without replaying the retired callback.
  chat?: { input: { requestId: string; text: string }; dispatched?: true; text?: string; pending: boolean };
  previousChat?: NonNullable<NonNullable<View['session']>['rows'][number]['previousChat']>;
};
type Session = {
  id: string; scope: Scope; folder: string; skill: string; projectId: string;
  phase: 'active' | 'stopped' | 'complete'; items: Item[]; current?: string;
  queue: Task[]; lane?: Lane; results: Result[]; accepted: string[];
  bindings?: Record<string, string>;
  parentThreadId?: string | null;
  parentArchive?: { at: number; stopped?: true };
  discovery?: Discovery;
  startup?: CleanupProgress;
  inbox?: boolean;
};
export type DeckState = { revision: number; session: Session | null };
type ThreadState = { busy: boolean; pending: string[]; owned: string[]; failed?: boolean; archived?: true };
export type DeckPorts = {
  folder(scope: Scope): Promise<{ folder: string; projectId: string; inbox?: boolean }>;
  cleanup?: ReturnType<typeof startupCleanup>;
  page(scope: Scope, before: string, cursor: { state: string; offset: number } | undefined, signal: AbortSignal): Promise<z.output<typeof page>>;
  conversation(scope: Scope, before: string, conversationId: string, signal: AbortSignal): Promise<z.output<typeof conversation>>;
  skim(scope: Scope, emailIds: string[], signal: AbortSignal): Promise<z.output<typeof reviewMetadata>>;
  membership(scope: Scope, emailIds: string[], rolling?: true): Promise<z.output<typeof reviewMetadata>['rows']>;
  find(projectId: string, sessionId: string, conversationId: string): Promise<string | undefined>;
  parent(projectId: string, sessionId: string, launch: boolean): Promise<string | undefined>;
  parentArchiveTime(threadId: string): Promise<number | null>;
  spawn(projectId: string, sessionId: string, conversationId: string, prompt: string, subject: string, parentThreadId?: string): Promise<string>;
  promote(threadId: string, sessionId: string, conversationId: string, parentThreadId?: string, chatRequestId?: string): Promise<boolean>;
  archive(threadId: string, sessionId: string, conversationId: string): Promise<'archived' | 'busy' | 'dependent' | 'unconfirmed'>;
  unarchive(threadId: string): Promise<boolean>;
  state(threadId: string): Promise<ThreadState>;
  matches(threadId: string, sessionId: string, conversationId: string): Promise<boolean>;
  send(threadId: string, prompt: string): Promise<void>;
  cancel(threadId: string, queuedMessageId: string): Promise<void>;
  stop(threadId: string): Promise<void>;
  diagnose: Diagnose;
  review: ReturnType<typeof reviewExecution>;
};
export class DeckError extends Error {}

function group(rows: Membership[]) {
  const grouped = new Map<string, Item>();
  for (const { conversationId, subject, emailId } of rows) {
    const item = grouped.get(conversationId);
    if (!item) grouped.set(conversationId, { conversationId, subject, emailIds: [emailId], phase: 'waiting' });
    else item.emailIds.push(emailId);
  }
  return [...grouped.values()];
}

export function decisionDeck(store: { read(): DeckState; save(state: DeckState): void }, ports: DeckPorts) {
  let disposed = false;
  let working: Promise<void> | undefined;
  let starting = false;
  let resuming: AbortController | undefined;
  let parentReadFailed = false;
  let unavailableParent: string | undefined;
  let scan: { controller: AbortController; done: Promise<void> } | undefined;
  let skimScan: typeof scan;
  let retryScanAt = 0;
  let retrySkimAt = 0;
  let cleanupRun: { controller: AbortController; done: Promise<void> } | undefined;
  let rules: { sessionId: string; loaded: Awaited<ReturnType<NonNullable<DeckPorts['cleanup']>['load']>> } | undefined;
  const inFlightSpawns = new Set<string>();
  const preparationWarnings = new Map<string, string>();
  let execution: { controller: AbortController; done: Promise<void> } | undefined;
  const lookup = (session: Session, conversationId: string) => session.items.find(item => item.conversationId === conversationId);
  const latest = (session: Session, id: string) => session.results.filter(result => result.conversationId === id).at(-1);
  const hasDecision = (session: Session, id: string) =>
    [session.lane, ...session.queue].some(task => task?.conversationId === id && task.kind === 'decision');
  const actionable = (session: Session, item: Item) => item.phase !== 'moved' &&
    !hasDecision(session, item.conversationId) && !latest(session, item.conversationId);
  function currentOf(session: Session) {
    if (session.phase !== 'active') return;
    if (session.discovery) {
      const first = session.items.find(item => item.phase !== 'blocked' && actionable(session, item));
      return first?.phase === 'ready' ? first.conversationId : undefined;
    }
    const eligible = session.items.filter(item => item.phase === 'ready' &&
      !hasDecision(session, item.conversationId) && !latest(session, item.conversationId));
    return (eligible.find(item => item.conversationId === session.current) ?? eligible[0])?.conversationId;
  }
  function update<T>(change: (state: DeckState) => T) {
    const state = store.read();
    const result = change(state);
    if (state.session) state.session.current = currentOf(state.session);
    state.revision++;
    store.save(state);
    return result;
  }

  function view(): View {
    const { revision, session } = store.read();
    if (!session) return { revision, session: null };
    const statusOf = (item: Item): NonNullable<View['session']>['rows'][number]['status'] => {
      const executing = (task: Task) => task.conversationId === item.conversationId && task.kind === 'decision';
      if (session.lane && executing(session.lane)) return 'working';
      if (session.queue.some(executing)) return 'queued';
      return latest(session, item.conversationId)?.status ?? item.phase;
    };
    const current = currentOf(session) ?? null;
    const decided = new Set([...session.results.map(result => result.conversationId),
      ...[session.lane, ...session.queue].flatMap(task => task?.kind === 'decision' ? [task.conversationId] : [])]);
    const reviewed = session.items.filter(item => decided.has(item.conversationId));
    const discovery = session.discovery;
    return { revision, session: {
      id: session.id, scope: session.scope, folder: session.folder, current, phase: session.phase,
      ...(session.parentThreadId ? { parentThreadId: session.parentThreadId } : {}),
      ...(session.parentArchive?.stopped ? { stoppedByArchive: true as const } : {}),
      ...(session.items.some(item => item.archivePending) ? { archivePending: true as const } : {}),
      reviewed: discovery ? reviewed.reduce((sum, item) => sum + item.emailIds.length, 0) : reviewed.length,
      ...(session.startup ? { startup: { ...session.startup, settling: Boolean(cleanupRun && session.phase === 'stopped') } } : {}),
      ...(discovery ? {
        progress: { total: discovery.total, moved: session.items.reduce((sum, item) => sum + (item.moved ?? 0), 0),
          ...(discovery.slots ? { discovered: discovery.slots.length,
            ...(session.phase === 'active' && cleanupRun && session.startup?.stage === 'screening' ? { screening: true as const } : {}) } : {}),
          ...((scan || skimScan) && session.phase === 'stopped' ? { settling: true as const } : {}),
          discovery: discovery.total !== null ? 'verified' : discovery.loadingError ? 'retrying' : 'loading',
          skim: session.phase === 'complete' && discovery.skimOffset !== discovery.total ? 'partial'
            : discovery.total === null || discovery.skimOffset < discovery.total ? 'scanning'
              : discovery.skimIncomplete ? 'partial' : 'complete' },
      } : {}),
      lane: session.lane ? { conversationId: session.lane.conversationId, kind: session.lane.kind } : null,
      rows: session.items.filter(item => !discovery || !['waiting', 'moved'].includes(item.phase) || item.detail).map(item => ({
        conversationId: item.conversationId, subject: item.subject,
        ...(item.threadId ? { threadId: item.threadId } : {}),
        ...(item.card ? { card: item.card } : {}),
        ...(item.detail ? { detail: item.detail } : {}),
        ...(item.source ? { mail: item.source.mail, reviewedEmailCount: item.emailIds.length || undefined } : {}),
        ...(item.contactProof && item.approvalRevision ? { contactAvailable: true as const } : {}),
        ...(item.approvalRevision ? { approvalRevision: item.approvalRevision } : {}),
        ...(item.previousChat ? { previousChat: item.previousChat } : {}),
        status: item.conversationId === current ? 'current' : statusOf(item),
        questionPending: [session.lane, ...session.queue].some(task => task?.conversationId === item.conversationId && task.kind === 'question'),
      })),
      results: session.results,
    } };
  }

  const mailTarget = (session: Session, item: Item) => ({
    accountId: session.scope.accountId, mailboxId: session.scope.mailboxId, conversationId: item.conversationId, emailIds: item.emailIds,
    anchorId: (session.scope.order === 'oldest' ? item.emailIds.at(-1) : item.emailIds[0])!,
  });
  function refreshCard(item: Item) {
    item.phase = 'waiting';
    item.detail = 'The email or a review target changed. Review the updated choices.';
    delete item.card;
    delete item.approvalRevision;
    delete item.contactProof;
  }

  function candidates(session: Session, item: Item) {
    const source = item.source?.mail;
    return session.discovery && source ? relatedCandidates(session.discovery.skim, item.conversationId, source.message.subject,
      source.message.excerpt, source.sender) : [];
  }

  function newCandidates(session: Session, item: Item) {
    return candidates(session, item).some(candidate => !item.candidateIds?.includes(candidate.emailId));
  }

  function approvalFor(session: Session, item: Item, input: Extract<Submit, { kind: 'checklist' }>): Approval {
    const { card, source } = item;
    if (currentOf(session) !== item.conversationId || input.approvalRevision !== item.approvalRevision ||
        !card || !('defaults' in card) || !source || hasDecision(session, item.conversationId)) {
      throw new DeckError('This card changed. Review the current choices before sending them again.');
    }
    if (input.selected.some(choice => choice === 'contact' ? !item.contactProof : !availableChoices(card).includes(choice)) ||
        (input.selected.includes('draft') && !input.selected.includes('action')))
      throw new DeckError('These choices cannot be applied together.');
    return { proposal: card, selected: input.selected, source, contactProof: item.contactProof };
  }

  function checked(state: DeckState, sessionId: string) {
    if (!state.session || state.session.id !== sessionId) throw new DeckError('The review session changed. Refresh the deck.');
    return state.session;
  }

  async function start(input: Scope) {
    const prior = store.read().session;
    if (starting || resuming || scan || skimScan || cleanupRun || prior?.phase === 'active' || prior?.lane || prior?.queue.length || prior?.items.some(item => item.phase === 'preparing' || item.archivePending))
      throw new DeckError('Finish or stop the current session before starting another.');
    starting = true;
    const before = new Date().toISOString();
    try {
      const { folder, projectId, inbox } = await ports.folder(input);
      if (disposed) throw new DeckError('Inbox Zero is reloading. Open Review again.');
      retryScanAt = 0;
      retrySkimAt = 0;
      update(state => { state.session = {
        id: randomUUID(), scope: input, folder, projectId,
        skill: folder.split('/').at(-1) === 'Screener' ? 'screener-triage' : 'inbox-capture-triage',
        phase: 'active', items: [], queue: [], results: [], accepted: [],
        discovery: { before, total: null, skimOffset: 0, skim: [], slots: [] },
        ...(ports.cleanup ? { inbox, startup: { stage: 'rules', screened: 0, total: null, archived: 0, blocked: 0, uncertain: 0 } } : {}),
      }; });
      wake();
      return view();
    } finally { starting = false; }
  }

  function submit(input: Submit) {
    update(state => {
      const session = checked(state, input.sessionId);
      const binding = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      if (session.accepted.includes(input.requestId)) {
        if (session.bindings?.[input.requestId] && session.bindings[input.requestId] !== binding)
          throw new DeckError('This request belongs to a different submission.');
        return;
      }
      if (session.parentArchive?.stopped) throw new DeckError('Resume the session before submitting another decision or question.');
      const item = lookup(session, input.conversationId);
      if (!item?.threadId || item.phase !== 'ready') throw new DeckError('This conversation is not ready.');
      const previous = latest(session, item.conversationId);
      if (!session.discovery && session.accepted.length >= 500) throw new DeckError('This session has reached its decision limit.');
      if (input.kind === 'checklist') {
        const approval = approvalFor(session, item, input);
        session.queue.push({ id: input.requestId, conversationId: item.conversationId, kind: 'decision', text: '', approval });
        session.accepted.push(input.requestId);
        (session.bindings ??= {})[input.requestId] = binding;
        return;
      }
      if (item.approvalRevision && !previous) {
        if (input.kind !== 'option') throw new DeckError('Use the current checklist or a displayed separate decision.');
        if (currentOf(session) !== item.conversationId || input.approvalRevision !== item.approvalRevision)
          throw new DeckError('This card changed. Review the current choices before sending them again.');
      }
      if (session.phase !== 'active' && (!previous || input.kind === 'option'))
        throw new DeckError('Resume the session to review pending conversations.');
      const tasks = [session.lane, ...session.queue];
      const kind = input.kind === 'question' ? 'question' : 'decision';
      if (tasks.some(task => task?.conversationId === item.conversationId && task.kind === kind))
        throw new DeckError('This conversation already has a pending ' + kind + '.');
      if (input.kind === 'option' && previous) throw new DeckError('Enter a new instruction to correct a previous result.');
      const text = input.kind === 'option' ? item.card?.options[input.option]?.instruction : input.text;
      if (!text) throw new DeckError('Choose an option on the current card.');
      const source = input.kind === 'option' && item.approvalRevision ? item.source : undefined;
      session.queue.push({ id: input.requestId, conversationId: item.conversationId, kind, text, ...(source ? { source } : {}) });
      session.accepted.push(input.requestId);
      (session.bindings ??= {})[input.requestId] = binding;
    });
    wake();
    return view();
  }

  async function reconcileCurrent(session: Session, item: Item) {
    let emailIds: string[];
    try { emailIds = await members(session, item); }
    catch { throw new DeckError('Could not verify which messages are still in this folder. Try again.'); }
    const live = checked(store.read(), session.id);
    const current = lookup(live, item.conversationId);
    if (disposed || currentOf(live) !== item.conversationId || current?.approvalRevision !== item.approvalRevision)
      throw new DeckError('This card changed. Review the current choices before sending them again.');
    if (emailIds.length === item.emailIds.length && !newCandidates(live, item)) return true;
    update(state => {
      const changed = lookup(checked(state, session.id), item.conversationId)!;
      refreshCard(changed);
      if (emailIds.length !== item.emailIds.length) applyMembership(changed, emailIds);
    });
    wake();
    return false;
  }

  async function submitCurrent(input: Submit) {
    const session = checked(store.read(), input.sessionId);
    const item = lookup(session, input.conversationId);
    if (session.discovery && item && !session.accepted.includes(input.requestId) &&
        (input.kind === 'checklist' || input.kind === 'option') && currentOf(session) === input.conversationId &&
        input.approvalRevision === item.approvalRevision && !await reconcileCurrent(session, item))
      return view();
    return submit(input);
  }

  function markStopped(session: Session, interrupt?: true) {
    session.phase = 'stopped';
    session.queue = [];
    if (!session.lane) return;
    session.lane.cancelQueued = true;
    if (interrupt) {
      session.lane.stopTurn = true;
      session.lane.interrupted = true;
    }
  }

  function drain(interrupt?: true) {
    resuming?.abort();
    scan?.controller.abort();
    skimScan?.controller.abort();
    cleanupRun?.controller.abort();
    if (interrupt) execution?.controller.abort();
    wake();
  }

  function stop(input: { sessionId: string; stopExecution?: true }) {
    update(state => markStopped(checked(state, input.sessionId), input.stopExecution));
    drain(input.stopExecution);
    return view();
  }

  function parentArchived(threadId: string, at: number) {
    const session = store.read().session;
    if (disposed || session?.parentThreadId !== threadId || session.phase === 'complete' ||
        (session.parentArchive && session.parentArchive.at >= at)) return;
    update(state => {
      const current = checked(state, session.id);
      current.parentArchive = { at, stopped: true };
      markStopped(current);
    });
    drain();
  }

  async function reconcileParent(session: Session, attempt?: AbortController) {
    if (!session.parentThreadId || session.phase === 'complete') return;
    const at = await ports.parentArchiveTime(session.parentThreadId);
    if (at !== null && resuming === attempt) parentArchived(session.parentThreadId, at);
    return at;
  }

  async function resume({ sessionId }: { sessionId: string }) {
    let session = checked(store.read(), sessionId);
    if (starting || resuming || session.phase !== 'stopped' || scan || skimScan || cleanupRun || session.lane ||
        session.items.some(item => item.phase === 'preparing'))
      throw new DeckError('Wait for stopped or running work to settle before resuming.');
    const attempt = new AbortController();
    resuming = attempt;
    const checkResume = () => {
      if (disposed || attempt.signal.aborted) throw new DeckError('The review stopped while reopening. Refresh it before trying again.');
    };
    try {
      if (session.parentThreadId === null) session = await ensureParent(session);
      if (session.parentThreadId) {
        const parent = session.parentThreadId;
        const at = await ports.parentArchiveTime(parent);
        checkResume();
        if (at !== null) {
          // This archive may have happened before the event listener was loaded.
          if (!session.parentArchive || session.parentArchive.at < at) {
            update(state => { checked(state, sessionId).parentArchive = { at, stopped: true }; });
            session = checked(store.read(), sessionId);
          }
          if (!await ports.unarchive(parent)) throw new DeckError('Could not reopen the Inbox Zero Review thread. Try Resume again.');
        }
        if (session.parentArchive?.stopped) {
          // BB cascades archive to descendants. Reopen only verified threads with work left.
          for (const item of session.items) {
            checkResume();
            if (!item.threadId || !actionable(session, item) || item.phase === 'blocked' && !item.preparationStopped) continue;
            if (await ports.matches(item.threadId, sessionId, item.conversationId) &&
                (await ports.state(item.threadId)).archived) {
              checkResume();
              if (!await ports.unarchive(item.threadId)) throw new DeckError('Could not reopen a pending email thread. Try Resume again.');
            }
          }
          if (await reconcileParent(session, attempt) != null) throw new DeckError('The Inbox Zero Review thread was archived again. Try Resume again.');
        }
      }
      checkResume();
      update(state => {
        const current = checked(state, sessionId);
        current.phase = 'active';
        if (current.parentArchive) delete current.parentArchive.stopped;
        if (current.startup && ['rules', 'folder', 'screening'].includes(current.startup.stage)) {
          rules = undefined;
          current.startup.stage = 'rules';
        }
        for (const item of current.items) {
          if (!item.preparationStopped) continue;
          item.phase = 'waiting';
          delete item.preparationStopped;
          delete item.detail;
        }
      });
    } finally { resuming = undefined; }
    wake();
    return view();
  }

  function owns(accountId: string, conversationId: string, emailId: string, mailboxIds: string[] = []) {
    const session = store.read().session;
    if (session?.scope.accountId !== accountId) return false;
    if ((session.phase === 'active' || cleanupRun) && session.startup &&
        (session.discovery?.slots ? session.discovery.total === null : session.startup.stage !== 'done') &&
        mailboxIds.includes(session.scope.mailboxId)) return true;
    const item = session.items.find(item => item.conversationId === conversationId || item.emailIds.includes(emailId));
    return Boolean(item && (session.lane?.conversationId === item.conversationId || item.phase === 'preparing' ||
      session.queue.some(task => task.conversationId === item.conversationId) ||
      (session.phase === 'active' && (!session.discovery || actionable(session, item) &&
        (item.phase === 'ready' || session.discovery.slots && session.startup && item.phase !== 'blocked'))) ||
      (cleanupRun && session.discovery?.slots && !item.screeningSettled)));
  }

  async function publish(threadId: string, value: Card, identity?: { inboxReviewSession: string; inboxReviewConversation: string }) {
    if (identity && !await ports.matches(threadId, identity.inboxReviewSession, identity.inboxReviewConversation))
      throw new DeckError('This card does not match the preparation thread.');
    if ('defaults' in value) {
      try { await ports.review.checkTargets(value, undefined, true); }
      catch (error) {
        const session = store.read().session;
        const item = session?.items.find(row => row.phase === 'preparing' && (row.threadId === threadId ||
          !row.threadId && identity?.inboxReviewSession === session.id && identity.inboxReviewConversation === row.conversationId));
        if (session?.phase === 'active' && item && !disposed)
          diagnosePreparation(session, item, error instanceof ReviewCheckError ? error.stage : 'proposal_targets',
            error instanceof ReviewCheckError ? error.reason : 'unavailable', 'blocked');
        if (error instanceof ReviewCheckError && (error.reason === 'unavailable' || error.reason === 'invalid_response'))
          throw new DeckError('GTD evidence is unavailable. Check the configured GTD source.');
        throw new DeckError('The review operation could not be confirmed. Refresh the deck before trying again.');
      }
    }
    return update(state => {
      const session = state.session;
      const candidate = identity && session?.id === identity.inboxReviewSession ? lookup(session, identity.inboxReviewConversation) : undefined;
      const item = session?.items.find(row => row.threadId === threadId) ?? candidate;
      if (!item || (item.threadId && item.threadId !== threadId) || item.phase !== 'preparing' || session?.phase !== 'active')
        throw new DeckError('This thread does not have an active preparation.');
      item.threadId = threadId;
      if (!item.card) {
        if ('defaults' in value) {
          if (!item.source) throw new DeckError('The original email could not be verified.');
          item.approvalRevision = randomUUID();
          if (value.sender?.address.toLowerCase() !== item.source.mail.sender?.toLowerCase()) delete value.sender;
        }
        item.card = value;
      }
      return { saved: true };
    });
  }

  async function revise(threadId: string, input: z.infer<typeof revision>) {
    const session = store.read().session;
    const conversationId = session && currentOf(session);
    const item = session && conversationId ? lookup(session, conversationId) : undefined;
    if (!session || !item || item.threadId !== threadId || item.approvalRevision !== input.approvalRevision ||
        !await ports.matches(threadId, session.id, item.conversationId))
      throw new DeckError('This revision does not match the current conversation and card.');
    await ports.review.checkTargets(input.proposal);
    return update(state => {
      const live = checked(state, session.id);
      const current = lookup(live, item.conversationId);
      if (disposed || currentOf(live) !== item.conversationId || current?.approvalRevision !== input.approvalRevision)
        throw new DeckError('This card changed. Read the current choices again.');
      const { sender, ...proposal } = input.proposal;
      current.card = sender && sender.address.toLowerCase() === current.source?.mail.sender?.toLowerCase()
        ? { ...proposal, sender } : proposal;
      current.approvalRevision = randomUUID();
      return { saved: true };
    });
  }

  function grant(threadId: string, requestId: string) {
    const granted = update(state => {
      const session = state.session;
      const lane = session?.lane;
      const item = session && lane ? lookup(session, lane.conversationId) : undefined;
      if (!session || !lane || lane.kind !== 'decision' || lane.id !== requestId ||
          !item || item.threadId !== threadId || lane.approval || lane.began || lane.cancelQueued)
        throw new DeckError('This thread has no unused authorization for that decision.');
      if (lane.stale || !latest(session, lane.conversationId) && newCandidates(session, item)) {
        lane.stale = true;
        return false;
      }
      lane.began = true;
      return true;
    });
    if (!granted) throw new DeckError('Related Fastmail evidence changed. Review the updated choices.');
    return { authorized: true };
  }

  async function relatedOriginal(threadId: string, sessionId: string, conversationId: string, emailId: string) {
    const session = checked(store.read(), sessionId);
    const item = lookup(session, conversationId);
    const candidate = session.discovery?.skim.find(row => row.emailId === emailId);
    if (!candidate || session.phase !== 'active' || !item?.candidateIds?.includes(emailId) ||
        !await ports.matches(threadId, sessionId, conversationId))
      throw new DeckError('This original is outside the current card’s related evidence.');
    return ports.review.readRelated(session.scope.accountId, candidate);
  }

  async function reviewOriginal(threadId: string, sessionId: string, conversationId: string, emailId: string) {
    const session = checked(store.read(), sessionId);
    const item = lookup(session, conversationId);
    if (session.phase !== 'active' || !item?.emailIds.includes(emailId) ||
        !await ports.matches(threadId, sessionId, conversationId))
      throw new DeckError('This message is outside the current conversation’s review.');
    return ports.review.readRelated(session.scope.accountId, { emailId, conversationId });
  }

  function finish(threadId: string, requestId: string, value: Report) {
    return update(state => {
      const session = state.session;
      const lane = session?.lane;
      if (!session || !lane || lane.id !== requestId || lane.approval || !lane.began || lookup(session, lane.conversationId)?.threadId !== threadId)
        throw new DeckError('This report does not match the executing decision.');
      lane.report ??= value;
      return { saved: true };
    });
  }

  function addPage(current: Session, slots: string[], rows: Membership[]) {
    const seen = new Set(slots);
    const items = new Map(current.items.map(item => [item.conversationId, item]));
    for (const row of rows) {
      if (seen.has(row.emailId)) continue;
      const item = items.get(row.conversationId);
      // The conversation's membership is frozen when its screening starts.
      if (item?.startingIds) continue;
      if (item) item.emailIds.push(row.emailId);
      else {
        const added: Item = { conversationId: row.conversationId, subject: row.subject, emailIds: [row.emailId], phase: 'waiting' };
        current.items.push(added);
        items.set(row.conversationId, added);
      }
      slots.push(row.emailId);
      seen.add(row.emailId);
    }
  }

  async function scanPage(session: Session, signal: AbortSignal, skimming: boolean) {
    const discovery = session.discovery!;
    const save = (change: (current: Session, scanned: Discovery) => void) => {
      if (signal.aborted || disposed || store.read().session?.phase !== 'active') return;
      update(state => {
        const current = checked(state, session.id);
        change(current, current.discovery!);
      });
    };
    try {
      if (!skimming) {
        const previous = discovery.inventory;
        const next = await ports.page(session.scope, discovery.before, previous && { state: previous.state, offset: previous.rows.length }, signal);
        if (next.status === 'changed') {
          save((_current, scanned) => { delete scanned.inventory; });
          return;
        }
        const rows = [...(previous?.rows ?? []), ...next.rows];
        if (previous && (previous.state !== next.state || previous.total !== next.total) ||
            new Set(rows.map(row => row.emailId)).size !== rows.length || rows.length > next.total ||
            (!next.rows.length && rows.length !== next.total)) {
          save((_current, scanned) => { delete scanned.inventory; });
          ports.diagnose('review_inventory', 'inconsistent');
          throw new DeckError('The folder inventory changed.');
        }
        save((current, scanned) => {
          delete scanned.loadingError;
          if (scanned.slots) addPage(current, scanned.slots, next.rows);
          if (rows.length === next.total) {
            if (!scanned.slots) current.items = group(rows);
            scanned.total = scanned.slots?.length ?? rows.length;
            if (current.startup && scanned.slots) current.startup.total = scanned.total;
            delete scanned.inventory;
          } else scanned.inventory = { state: next.state, total: next.total, rows };
        });
        return;
      }
      // Traverse the original slots even if a card has since reconciled removed members.
      const slots = discovery.slots ?? session.items.flatMap(item => item.startingIds ?? item.emailIds);
      const emailIds = slots.slice(discovery.skimOffset, discovery.skimOffset + pageSize);
      const { rows } = emailIds.length ? await ports.skim(session.scope, emailIds, signal) : { rows: [] };
      const byId = new Map(rows.map(row => [row.emailId, row]));
      save((_current, scanned) => {
        for (const emailId of emailIds) {
          const row = byId.get(emailId);
          if (row?.skim) scanned.skim.push({ emailId, conversationId: row.conversationId, ...row.skim });
          else scanned.skimIncomplete = true;
        }
        scanned.skimOffset = discovery.skimOffset + emailIds.length;
      });
    } catch {
      if (signal.aborted) return;
      if (skimming) retrySkimAt = Date.now() + 3000;
      else {
        retryScanAt = Date.now() + 3000;
        save((_current, scanned) => { scanned.loadingError = true; });
      }
    }
  }

  function cleanupTarget(session: Session, items: Item[]): CleanupTarget {
    return { ...session.scope, sessionId: session.id, folder: session.folder, inbox: session.inbox === true, projectId: session.projectId,
      rows: items.flatMap(item => (item.startingIds ?? item.emailIds)
        .map(emailId => ({ emailId, conversationId: item.conversationId, subject: item.subject, archived: !item.emailIds.includes(emailId) }))) };
  }

  function recordCleanup(session: Session, change: { ambiguous?: number; blocked?: number; uncertain?: number },
    archived?: NonNullable<CleanupProgress['automaticArchives']>[number]) {
    const progress = session.startup!;
    if (archived) {
      const item = session.items.find(row => row.emailIds.includes(archived.emailId));
      if (item) {
        applyMembership(item, item.emailIds.filter(id => id !== archived.emailId), false);
        (progress.automaticArchives ??= []).push(archived);
        progress.archived++;
      }
    }
    progress.ambiguous = (progress.ambiguous ?? 0) + (change.ambiguous ?? 0);
    progress.blocked += change.blocked ?? 0;
    progress.uncertain += change.uncertain ?? 0;
  }

  function cleanBeforeCards(session: Session) {
    const startup = session.startup;
    const cleanup = ports.cleanup;
    const rolling = Boolean(session.discovery?.slots);
    if (!startup || !cleanup || !rolling && (startup.stage === 'first_card' || startup.stage === 'done')) return false;
    if (cleanupRun || session.phase !== 'active') return true;
    const target = cleanupTarget(session, session.discovery?.slots ? [] : session.items);
    if (startup.stage === 'folder' && session.discovery?.total === null && rules?.sessionId === session.id) {
      scanFolder(session);
      return true;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const save = (change: (live: Session, progress: CleanupProgress) => void) => update(state => {
      const live = checked(state, session.id);
      change(live, live.startup!);
    });
    const done = (async () => {
      if (rules?.sessionId !== session.id || startup.stage === 'rules') {
        save((_live, progress) => { progress.stage = 'rules'; });
        let loaded = null;
        let issue: string | undefined;
        try {
          loaded = await cleanup.load(target, signal);
          if (!loaded) issue = 'Standing cleanup needs a vault, rules folder, and decision log folder in Inbox Zero Configuration.';
        } catch {
          if (signal.aborted) return;
          ports.diagnose('review_cleanup_rules', 'unavailable_or_invalid');
          issue = 'Standing rules could not be verified. Check the rules folder in Inbox Zero Configuration.';
        }
        if (signal.aborted) return;
        rules = { sessionId: session.id, loaded };
        save((_live, progress) => { progress.stage = 'folder'; progress.issue = issue; });
        return;
      }
      const loaded = rules.loaded;
      const total = session.discovery?.total ?? 0;
      if (loaded?.rules.some(rule => rule.action === 'archive') && startup.screened < total) {
        save((_live, progress) => { progress.stage = 'screening'; progress.total = total; });
        await cleanup.screen(target, loaded, signal, startup.screened, (change, archived) => save((live, progress) => {
          recordCleanup(live, change, archived);
          if (change.screened !== undefined) progress.screened = change.screened;
        }));
      }
      if (!signal.aborted) save((_live, progress) => { progress.stage = 'first_card'; });
    })().catch(error => {
      if (signal.aborted) return;
      if (!(error instanceof ReviewCheckError && error.stage === 'rule_screen'))
        ports.diagnose('review_cleanup', 'unavailable');
      save((_live, progress) => {
        progress.issue = 'Standing cleanup did not finish. Check the connection and decision log.';
        progress.stage = 'first_card';
      });
    }).finally(() => { cleanupRun = undefined; });
    cleanupRun = { controller, done };
    return true;
  }

  function screenAhead(session: Session) {
    if (session.phase !== 'active' || cleanupRun) return;
    const waiting = session.items.filter(item => item.phase !== 'blocked' && actionable(session, item));
    const wave = waiting.slice(0, 1 + session.scope.lookAhead).filter(item => !item.screeningSettled);
    if (!wave.length) {
      if (session.startup && session.startup.stage !== 'done' && session.discovery!.total !== null &&
          waiting.every(item => item.screeningSettled)) {
        const stage = currentOf(session) ? 'done' : 'first_card';
        if (session.startup.stage !== stage)
          update(state => { checked(state, session.id).startup!.stage = stage; });
      }
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const loaded = rules?.loaded ?? null;
    const standing = loaded?.rules.some(rule => rule.action === 'archive') || wave.some(item => item.screened !== undefined);
    const done = Promise.all((standing ? wave.slice(0, 1) : wave).map(item =>
      screenConversation(session, item, loaded, signal).catch(() => {
        if (!signal.aborted) ports.diagnose('review_cleanup_checkpoint', 'unavailable');
      }))).then(() => {}).finally(() => { cleanupRun = undefined; });
    cleanupRun = { controller, done };
  }

  async function screenConversation(session: Session, item: Item, loaded: NonNullable<typeof rules>['loaded'], signal: AbortSignal) {
    const save = (change: (current: Session, live: Item) => void) => update(state => {
      const current = checked(state, session.id);
      const live = lookup(current, item.conversationId)!;
      change(current, live);
      return live;
    });
    let inspected = item;
    if (!item.startingIds) {
      try {
        const { rows } = await reviewCheck('conversation_membership', () =>
          ports.conversation(session.scope, session.discovery!.before, item.conversationId, signal), item.emailIds[0]);
        const observed = new Set(rows.map(row => row.emailId));
        if (rows.some(row => row.conversationId !== item.conversationId) || observed.size !== rows.length)
          throw new ReviewCheckError('conversation_membership', 'source_mismatch');
        if (signal.aborted) return;
        inspected = save((current, live) => {
          const slots = current.discovery!.slots!;
          const known = new Set(slots);
          if (current.items.some(other => other !== live &&
            (other.startingIds ?? other.emailIds).some(id => observed.has(id))))
            throw new ReviewCheckError('conversation_membership', 'source_mismatch');
          slots.push(...rows.filter(row => !known.has(row.emailId)).map(row => row.emailId));
          // Keep discovered messages that have since moved for receipt recovery and membership reconciliation.
          live.emailIds = [...new Set([...rows.map(row => row.emailId), ...live.emailIds])];
          live.startingIds = live.emailIds;
          if (current.discovery!.total !== null) {
            current.discovery!.total = slots.length;
            if (current.startup) current.startup.total = slots.length;
          }
        });
      } catch (error) {
        if (signal.aborted) return;
        diagnosePreparation(session, item, 'conversation_membership',
          error instanceof ReviewCheckError ? error.reason : 'unavailable', 'blocked');
        save((_current, live) => {
          live.phase = 'blocked';
          live.detail = 'Could not verify which Fastmail messages belong to this conversation.';
        });
        return;
      }
    }
    if (ports.cleanup && (loaded?.rules.some(rule => rule.action === 'archive') || inspected.screened !== undefined)) {
      const offset = inspected.screened ?? 0;
      const target = cleanupTarget(session, [inspected]);
      save((current, live) => { current.startup!.stage = 'screening'; live.screened = offset; });
      try {
        await ports.cleanup.screen(target, loaded, signal, offset, (change, archived) => save((current, live) => {
          recordCleanup(current, change, archived);
          if (change.screened !== undefined) {
            current.startup!.screened += change.screened - (live.screened ?? 0);
            live.screened = change.screened;
          }
        }), true);
      } catch (error) {
        if (signal.aborted) return;
        if (!(error instanceof ReviewCheckError && error.stage === 'rule_screen'))
          ports.diagnose('review_cleanup', 'unavailable');
        save((current, live) => {
          current.startup!.issue = 'Some standing rules could not be checked. Those messages are available for review.';
          const remaining = target.rows.length - (live.screened ?? 0);
          current.startup!.blocked += remaining;
          current.startup!.screened += remaining;
          live.screened = target.rows.length;
        });
      }
    }
    if (!signal.aborted) save((_current, live) => { live.screeningSettled = true; });
  }

  function scanFolder(session: Session) {
    const discovery = session.discovery;
    if (!discovery || session.phase !== 'active') return;
    if (discovery.total === null && !scan && Date.now() >= retryScanAt) {
      const controller = new AbortController();
      const done = scanPage(session, controller.signal, false).finally(() => { scan = undefined; });
      scan = { controller, done };
    }
    if (discovery.skimOffset < (discovery.slots?.length ?? discovery.total ?? 0) && !skimScan && Date.now() >= retrySkimAt) {
      const controller = new AbortController();
      const done = scanPage(session, controller.signal, true).finally(() => { skimScan = undefined; });
      skimScan = { controller, done };
    }
  }

  async function members(session: Session, item: Item) {
    if (!session.discovery || !item.emailIds.length) return item.emailIds;
    const eligible = new Set<string>();
    for (let offset = 0; offset < item.emailIds.length; offset += pageSize) {
      const batch = item.emailIds.slice(offset, offset + pageSize);
      const rows = await reviewCheck('membership', () => ports.membership(session.scope, batch,
        session.discovery!.slots ? true : undefined), batch[0]);
      for (const row of rows) {
        if (!row.inFolder) continue;
        if (row.conversationId !== item.conversationId)
          throw new ReviewCheckError('membership', 'conversation_mismatch', row.emailId);
        eligible.add(row.emailId);
      }
    }
    return item.emailIds.filter(id => eligible.has(id));
  }

  function applyMembership(item: Item, emailIds: string[], countMoved = true) {
    item.startingIds ??= item.emailIds;
    if (countMoved) item.moved = (item.moved ?? 0) + item.emailIds.length - emailIds.length;
    item.emailIds = emailIds;
    if (!emailIds.length) {
      item.phase = 'moved';
      delete item.detail;
      delete item.source;
    }
  }

  const preparationKey = (session: Session, item: Item) => session.id + ':' + item.conversationId;
  function diagnosePreparation(session: Session, item: Item, stage: string, reason: string,
    outcome: 'blocked' | 'uncertain', emailId = item.emailIds[0]) {
    const key = preparationKey(session, item);
    const failure = stage + '/' + reason;
    if (!emailId || preparationWarnings.get(key) === failure) return;
    preparationWarnings.set(key, failure);
    ports.diagnose('prepare_' + stage, reason, { sessionId: session.id, emailId, outcome });
  }

  async function spawn(session: Session, initial: Item) {
    let item = initial;
    let stage = 'thread_lookup';
    const key = preparationKey(session, item);
    preparationWarnings.delete(key);
    inFlightSpawns.add(item.conversationId);
    update(state => { lookup(checked(state, session.id), item.conversationId)!.phase = 'preparing'; });
    try {
      const found = item.threadId ?? await ports.find(session.projectId, session.id, item.conversationId);
      const currentSession = store.read().session;
      if (disposed || currentSession?.phase !== 'active') {
        // This attempt has sent nothing. Keep a recovered existing thread attached.
        update(state => {
          const current = lookup(checked(state, session.id), item.conversationId)!;
          current.phase = found && !item.threadId ? 'preparing' : 'waiting';
          current.threadId = found;
        });
        return;
      }
      let source: MailSnapshot;
      try {
        const emailIds = await members(session, item);
        if (emailIds.length !== item.emailIds.length) {
          item = update(state => {
            const current = lookup(checked(state, session.id), item.conversationId)!;
            applyMembership(current, emailIds);
            return current;
          });
        }
        if (!emailIds.length) return;
        try {
          source = await ports.review.readMail(mailTarget(session, item));
        } catch (error) {
          if (disposed || store.read().session?.phase !== 'active' || !session.discovery) throw error;
          // A message can leave after the membership read but before the original is read.
          let remaining: string[];
          try { remaining = await members(session, item); }
          catch (recheck) {
            if (!(recheck instanceof ReviewCheckError)) throw recheck;
            throw new ReviewCheckError('membership_recheck', recheck.reason, recheck.emailId);
          }
          if (remaining.length === item.emailIds.length) throw error;
          update(state => {
            const current = lookup(checked(state, session.id), item.conversationId)!;
            current.phase = 'waiting';
            applyMembership(current, remaining);
          });
          return;
        }
      }
      catch (error) {
        const check = error instanceof ReviewCheckError ? error : undefined;
        const unavailable = bodyUnavailable.safeParse(check?.reason).data;
        const blocked = update(state => {
          const current = lookup(checked(state, session.id), item.conversationId)!;
          current.phase = disposed || state.session?.phase === 'stopped' ? 'waiting' : 'blocked';
          if (current.phase === 'blocked') current.detail = unavailable ? unavailableBodyDetail[unavailable]
            : 'Could not verify the original Fastmail messages.';
          return current.phase === 'blocked';
        });
        if (blocked) {
          diagnosePreparation(session, item, check?.stage ?? 'source', check?.reason ?? 'unavailable', 'blocked', check?.emailId);
          preparationWarnings.delete(key);
        }
        return;
      }
      const contactProof = session.skill === 'screener-triage' && source.mail.sender
        ? await ports.review.readContactProof(session.scope.accountId, source).catch(() => {
          if (!disposed) ports.diagnose('prepare_contact', 'unavailable');
          return undefined;
        })
        : undefined;
      if (disposed || store.read().session?.phase !== 'active') {
        update(state => { lookup(checked(state, session.id), item.conversationId)!.phase = 'waiting'; });
        return;
      }
      stage = 'card_context';
      const related = update(state => {
        const current = checked(state, session.id);
        const preparing = lookup(current, item.conversationId)!;
        preparing.source = source;
        preparing.contactProof = contactProof;
        preparing.subject = source.mail.message.subject;
        const related = candidates(current, preparing);
        preparing.candidateIds = related.map(row => row.emailId);
        return related;
      });
      const prompt = preparePrompt(session.skill, session.scope.accountId, session.folder, item.conversationId, item.emailIds, related);
      stage = 'thread_spawn';
      const threadId = found ?? await ports.spawn(session.projectId, session.id, item.conversationId, prompt,
        source.mail.message.subject, session.parentThreadId ?? undefined);
      update(state => {
        const current = lookup(checked(state, session.id), item.conversationId)!;
        current.threadId = threadId;
        if (!found) current.visible = true;
      });
      if (found) {
        stage = 'thread_binding';
        if (!await ports.matches(threadId, session.id, item.conversationId))
          throw new ReviewCheckError(stage, 'thread_mismatch');
        stage = 'thread_send';
        if (store.read().session?.phase === 'active' && !disposed) await ports.send(threadId, prompt);
      }
    } catch (error) {
      if (!disposed) diagnosePreparation(session, item, stage,
        error instanceof ReviewCheckError ? error.reason : 'unconfirmed', 'uncertain');
      // The durable preparing state makes reconciliation look up metadata, never replay the spawn.
    } finally { inFlightSpawns.delete(item.conversationId); }
  }

  async function settlePreparation(session: Session, item: Item) {
    if (inFlightSpawns.has(item.conversationId)) return;
    const threadId = item.threadId ?? await reviewCheck('thread_lookup', () => ports.find(session.projectId, session.id, item.conversationId));
    if (threadId && !item.threadId) update(state => { lookup(checked(state, session.id), item.conversationId)!.threadId = threadId; });
    const host = threadId ? await reviewCheck('thread_state', () => ports.state(threadId)) : undefined;
    if (threadId && host?.owned.length && store.read().session?.phase === 'stopped') {
      for (const queued of host.owned) await ports.cancel(threadId, queued);
      return;
    }
    if (host?.busy || host?.owned.length) return;
    update(state => {
      const current = lookup(checked(state, session.id), item.conversationId)!;
      if (current.card && (!host?.failed || host.archived && state.session?.parentArchive?.stopped)) current.phase = 'ready';
      else {
        current.phase = 'blocked';
        if (threadId && state.session?.phase === 'stopped') current.preparationStopped = true;
        current.detail = !threadId ? 'Thread creation could not be verified.'
          : state.session?.phase === 'stopped' ? 'Preparation stopped before the card was ready.'
          : 'Preparation ended without a card. Open the thread to see what happened.';
        if (!preparationWarnings.has(preparationKey(session, item)) && state.session?.phase !== 'stopped')
          diagnosePreparation(session, item, 'finish', !threadId ? 'thread_unverified' : host?.failed ? 'thread_failed' : 'card_missing',
            threadId ? 'blocked' : 'uncertain');
      }
    });
    preparationWarnings.delete(preparationKey(session, item));
  }

  async function settleLane(session: Session, lane: Lane) {
    if (lane.approval && execution) return;
    const threadId = lookup(session, lane.conversationId)!.threadId!;
    const host = await ports.state(threadId);
    const currentLane = store.read().session?.lane;
    if (currentLane?.id !== lane.id) return;
    if (currentLane.cancelQueued && host.owned.length) {
      for (const queued of host.owned) await ports.cancel(threadId, queued);
      update(state => { checked(state, session.id).lane!.cancelled = true; });
      return;
    }
    if (host.busy && currentLane.stopTurn) {
      await ports.stop(threadId);
      update(state => { delete checked(state, session.id).lane!.stopTurn; });
    }
    if (host.busy || host.pending.length) return;
    update(state => {
      const current = checked(state, session.id);
      const task = current.lane!;
      delete current.lane;
      if (task.kind === 'question') {
        if (host.failed) lookup(current, task.conversationId)!.detail = 'The question turn ended with an error. Open the transcript for details.';
        return;
      }
      if (task.stale) {
        refreshCard(lookup(current, task.conversationId)!);
        return;
      }
      if (!task.began && (task.cancelled || current.parentArchive?.stopped)) return;
      const result = task.report ?? {
        status: 'needs_you',
        sentence: 'The thread ended without a report. Check its effects before sending another decision.',
      } as const;
      if (!task.report) ports.diagnose('execution_finish', 'report_missing');
      recordDecision(current, { ...result, requestId: lane.id, conversationId: lane.conversationId },
        !task.interrupted && !task.stopTurn);
    });
  }

  async function dispatch(session: Session, task: Task) {
    const item = lookup(session, task.conversationId)!;
    const threadId = item.threadId!;
    const matches = await ports.matches(threadId, session.id, task.conversationId);
    let host = matches ? await ports.state(threadId) : undefined;
    if (host?.archived && latest(session, task.conversationId)?.status === 'done' &&
        store.read().session?.queue[0]?.id === task.id && await ports.unarchive(threadId))
      host = await ports.state(threadId);
    if (host?.busy || !task.approval && host?.pending.length) return;
    let sourceStatus: 'changed' | 'unavailable' | undefined;
    let emailIds = item.emailIds;
    if (matches && !host?.failed && task.kind === 'decision' && !latest(session, task.conversationId)) {
      try {
        emailIds = await members(session, item);
        if (emailIds.length !== item.emailIds.length) sourceStatus = 'changed';
      } catch { sourceStatus = 'unavailable'; }
    }
    if (!sourceStatus && matches && !host?.failed && task.source) {
      try {
        const source = await ports.review.readMail(mailTarget(session, item));
        if (!isDeepStrictEqual(task.source.sources, source.sources)) sourceStatus = 'changed';
      } catch { sourceStatus = 'unavailable'; }
    }
    const current = store.read().session;
    if (disposed || current?.id !== session.id || current.queue[0]?.id !== task.id) return;
    if (!sourceStatus && task.kind === 'decision' && !latest(current, task.conversationId) && newCandidates(current, item))
      sourceStatus = 'changed';
    update(state => {
      const next = checked(state, session.id);
      next.queue.shift();
      if (sourceStatus === 'changed') {
        const changed = lookup(next, task.conversationId)!;
        refreshCard(changed);
        if (emailIds.length !== item.emailIds.length) applyMembership(changed, emailIds);
      }
      else if (sourceStatus === 'unavailable') next.results.push({
        status: 'needs_you', sentence: 'Could not verify the original Fastmail messages.',
        requestId: task.id, conversationId: task.conversationId,
      });
      else if (matches && !host?.failed) next.lane = task.approval ? { ...task, began: true } : task;
      else if (task.kind === 'decision') next.results.push({
        status: 'blocked', sentence: 'The review thread is unavailable.', requestId: task.id, conversationId: task.conversationId,
      });
      else lookup(next, task.conversationId)!.detail = 'The review thread is unavailable.';
    });
    if (!matches || host?.failed || sourceStatus) return;
    if (task.approval) {
      const controller = new AbortController();
      const done = ports.review.execute(mailTarget(session, item), task.approval, controller.signal, () => {
        const live = store.read().session;
        return live?.id === session.id && !newCandidates(live, item);
      }).then(outcome => {
        update(state => {
          const next = checked(state, session.id);
          if (next.lane?.id !== task.id) return;
          const completed = !next.lane.interrupted && !next.lane.stopTurn && !controller.signal.aborted;
          delete next.lane;
          if (outcome.changed) refreshCard(lookup(next, item.conversationId)!);
          else recordDecision(next, { ...outcome.report, requestId: task.id, conversationId: item.conversationId }, completed);
        });
      }).catch(() => ports.diagnose('checklist_finish', 'unconfirmed')).finally(() => { execution = undefined; wake(); });
      execution = { controller, done };
      return;
    }
    try { await ports.send(threadId, taskPrompt(task.id, task.kind, task.text, Boolean(latest(session, task.conversationId)))); }
    catch { ports.diagnose('execution_dispatch', 'unconfirmed'); }
  }

  function recordDecision(session: Session, result: Result, archive: boolean) {
    session.results.push(result);
    const item = lookup(session, result.conversationId)!;
    if (archive && result.status === 'done') item.archivePending = true;
  }

  async function archiveDecision(session: Session, item: Item) {
    const outcome = await ports.archive(item.threadId!, session.id, item.conversationId);
    if (outcome === 'busy') return;
    update(state => {
      const current = lookup(checked(state, session.id), item.conversationId)!;
      delete current.archivePending;
      if (outcome !== 'archived') current.detail = outcome === 'dependent'
        ? 'The decision completed. This BB thread has queued messages or related threads and was left open.'
        : 'The decision completed. Could not confirm that its BB thread was archived.';
    });
    if (outcome === 'unconfirmed') ports.diagnose('review_thread_archive', outcome);
  }

  async function ensureParent(session: Session) {
    if (session.parentThreadId || unavailableParent === session.id) return session;
    const launch = session.parentThreadId === undefined;
    if (launch) update(state => { checked(state, session.id).parentThreadId = null; });
    try {
      const parentThreadId = await ports.parent(session.projectId, session.id, launch);
      if (parentThreadId) update(state => { checked(state, session.id).parentThreadId = parentThreadId; });
      else unavailableParent = session.id;
    } catch {
      ports.diagnose('review_session_thread', 'unconfirmed');
    }
    return checked(store.read(), session.id);
  }

  async function promoteThread(session: Session, item: Item) {
    const chat = item.chat;
    const visible = await ports.promote(item.threadId!, session.id, item.conversationId, session.parentThreadId ?? undefined,
      chat?.pending && chat.dispatched ? chat.input.requestId : undefined);
    update(state => {
      const current = lookup(checked(state, session.id), item.conversationId)!;
      // A missing/unverified old thread stays attached for recovery and is never replaced here.
      current.visible = true;
      if (!visible) current.detail = 'Could not verify the existing BB thread.';
      if (chat) {
        current.previousChat = { text: chat.input.text, reply: chat.text, interrupted: chat.pending };
        delete current.chat;
      }
    });
  }

  async function tick() {
    let snapshot = store.read().session;
    if (!snapshot || disposed) return;
    if (!resuming && snapshot.parentThreadId === null) snapshot = await ensureParent(snapshot);
    let parentVerified = true;
    if (!resuming) {
      try {
        await reconcileParent(snapshot);
        parentReadFailed = false;
      } catch {
        if (!parentReadFailed && !disposed) ports.diagnose('review_parent_archive_state', 'unavailable');
        parentReadFailed = true;
        parentVerified = false;
      }
    }
    snapshot = store.read().session;
    if (!snapshot || disposed) return;
    const tasks = snapshot.items.filter(item => item.phase === 'preparing')
      .map(item => settlePreparation(snapshot, item).catch(error => {
        if (!disposed) diagnosePreparation(snapshot, item, 'reconcile_' + (error instanceof ReviewCheckError ? error.stage : 'thread'),
          error instanceof ReviewCheckError ? error.reason : 'unavailable', 'uncertain');
      }));
    if (snapshot.lane) tasks.push(settleLane(snapshot, snapshot.lane).catch(() => ports.diagnose('execution_reconcile', 'unavailable')));
    await Promise.all(tasks);
    const readySession = store.read().session;
    if (!readySession || disposed || !parentVerified) return;
    const rolling = Boolean(readySession.discovery?.slots);
    if (rolling) {
      scanFolder(readySession);
      if (readySession.startup && rules?.sessionId !== readySession.id && readySession.phase === 'active') {
        cleanBeforeCards(readySession);
      } else screenAhead(readySession);
    } else {
      if (cleanBeforeCards(readySession)) return;
      scanFolder(readySession);
    }
    if (!rolling && readySession.startup?.stage === 'first_card' && currentOf(readySession))
      update(state => { checked(state, readySession.id).startup!.stage = 'done'; });
    if (!rolling && readySession.discovery?.total === null) return;
    const hasThreads = readySession.items.some(item => item.threadId || readySession.phase === 'active' && actionable(readySession, item));
    const grouped = hasThreads && readySession.phase !== 'complete' ? await ensureParent(readySession) : readySession;
    if (!readySession.parentThreadId && !resuming) await reconcileParent(grouped);
    if (disposed || store.read().session?.id !== grouped.id) return;
    await Promise.all(grouped.items.filter(item => item.threadId && !item.visible && item.phase !== 'preparing')
      .map(item => promoteThread(grouped, item).catch(() => ports.diagnose('review_thread_promote', 'unavailable'))));
    await Promise.all(grouped.items.filter(item => item.archivePending)
      .map(item => archiveDecision(grouped, item).catch(() => ports.diagnose('review_thread_archive', 'unavailable'))));
    const session = store.read().session;
    if (disposed || session?.id !== grouped.id) return;
    if (session.phase === 'active' && session.discovery) {
      const changed = session.items.filter(item => item.phase === 'ready' &&
        actionable(session, item) && newCandidates(session, item));
      if (changed.length) {
        update(state => {
          const live = checked(state, session.id);
          for (const item of changed) refreshCard(lookup(live, item.conversationId)!);
        });
        return;
      }
    }
    const open = session.items.filter(item => item.phase !== 'blocked' && actionable(session, item));
    const ready = open.filter(item => item.phase === 'ready' || item.phase === 'preparing').length;
    if (session.phase === 'active' && session.discovery?.total !== null && !cleanupRun && !session.queue.length && !session.lane && !open.length &&
        !session.items.some(item => item.archivePending)) {
      update(state => {
        const current = checked(state, session.id);
        current.phase = 'complete';
        if (current.startup) current.startup.stage = 'done';
        if (current.discovery) current.discovery.skim = [];
      });
      scan?.controller.abort();
      skimScan?.controller.abort();
      return;
    }
    const launches = session.phase === 'active' ? open.filter(item => item.phase === 'waiting' && (!rolling || item.screeningSettled))
      .slice(0, Math.max(0, 1 + session.scope.lookAhead - ready)) : [];
    const work: Promise<void>[] = launches.map(item => spawn(session, item));
    if (!session.lane && session.queue[0]) work.push(dispatch(session, session.queue[0]));
    await Promise.all(work);
  }

  function wake() {
    if (disposed) return;
    if (!working) working = tick().catch(() => ports.diagnose('deck_tick', 'unavailable')).finally(() => { working = undefined; });
    return working;
  }

  return { view, start, stop, parentArchived, resume, submit, submitCurrent, publish, revise, grant, finish, owns, wake, relatedOriginal, reviewOriginal,
    async dispose() {
      disposed = true;
      scan?.controller.abort();
      skimScan?.controller.abort();
      execution?.controller.abort();
      cleanupRun?.controller.abort();
      await Promise.all([working, scan?.done, skimScan?.done, execution?.done, cleanupRun?.done]);
    } };
}

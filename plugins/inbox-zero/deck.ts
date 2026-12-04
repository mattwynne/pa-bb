import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { z } from 'zod';
import { availableChoices, type card, type chatReply, type deckRpc, type report, type scope, type submission } from './deck-contract.ts';
import { chatPrompt, preparePrompt, taskPrompt } from './deck-prompts.ts';
import type { Approval, MailSnapshot, reviewExecution } from './review-execution.ts';

type Scope = z.infer<typeof scope>;
type Card = z.infer<typeof card>;
type Report = z.infer<typeof report>;
type Submit = z.infer<typeof submission>;
type View = z.output<typeof deckRpc.deckRead.output>;
type Result = Report & { requestId: string; conversationId: string };
type Task = { id: string; conversationId: string; kind: 'question' | 'decision'; text: string; approval?: Approval; source?: MailSnapshot };
type Lane = Task & { began?: true; report?: Report; cancelQueued?: true; cancelled?: true; stopTurn?: true };
type Phase = 'waiting' | 'preparing' | 'ready' | 'blocked';
type Item = {
  conversationId: string; subject: string; emailIds: string[];
  phase: Phase; threadId?: string; card?: Card; detail?: string; preparationStopped?: true;
  source?: MailSnapshot; approvalRevision?: string;
  chat?: { input: Extract<Submit, { kind: 'chat' }>; dispatched?: true; text?: string; pending: boolean };
};
type Session = {
  id: string; scope: Scope; folder: string; skill: string; projectId: string;
  phase: 'active' | 'stopped' | 'complete'; items: Item[]; current?: string;
  queue: Task[]; lane?: Lane; results: Result[]; accepted: string[];
  bindings?: Record<string, string>;
};
export type DeckState = { revision: number; session: Session | null };
type ThreadState = { busy: boolean; pending: string[]; owned: string[]; failed?: boolean };
export type DeckPorts = {
  batch(scope: Scope): Promise<{ folder: string; projectId: string; rows: Array<{ conversationId: string; subject: string; emailId: string }> }>;
  find(projectId: string, sessionId: string, conversationId: string): Promise<string | undefined>;
  spawn(projectId: string, sessionId: string, conversationId: string, prompt: string): Promise<string>;
  state(threadId: string): Promise<ThreadState>;
  matches(threadId: string, sessionId: string, conversationId: string): Promise<boolean>;
  send(threadId: string, prompt: string): Promise<void>;
  cancel(threadId: string, queuedMessageId: string): Promise<void>;
  stop(threadId: string): Promise<void>;
  diagnose(stage: string, reason: string): void;
  review: ReturnType<typeof reviewExecution>;
};
export class DeckError extends Error {}

export function decisionDeck(store: { read(): DeckState; save(state: DeckState): void }, ports: DeckPorts) {
  let disposed = false;
  let working: Promise<void> | undefined;
  let starting = false;
  const inFlightSpawns = new Set<string>();
  let execution: { controller: AbortController; done: Promise<void> } | undefined;
  const lookup = (session: Session, conversationId: string) => session.items.find(item => item.conversationId === conversationId);
  const latest = (session: Session, id: string) => session.results.filter(result => result.conversationId === id).at(-1);
  const hasDecision = (session: Session, id: string) =>
    [session.lane, ...session.queue].some(task => task?.conversationId === id && task.kind === 'decision');
  function currentOf(session: Session) {
    if (session.phase !== 'active') return;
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
    return { revision, session: {
      id: session.id, scope: session.scope, folder: session.folder, current, phase: session.phase,
      reviewed: session.items.filter(item => hasDecision(session, item.conversationId) || latest(session, item.conversationId)).length,
      lane: session.lane ? { conversationId: session.lane.conversationId, kind: session.lane.kind } : null,
      rows: session.items.map(item => ({
        conversationId: item.conversationId, subject: item.subject,
        ...(item.threadId ? { threadId: item.threadId } : {}),
        ...(item.card ? { card: item.card } : {}),
        ...(item.detail ? { detail: item.detail } : {}),
        ...(item.source ? { mail: item.source.mail } : {}),
        ...(item.approvalRevision ? { approvalRevision: item.approvalRevision } : {}),
        ...(item.chat ? { chat: { pending: item.chat.pending, ...(item.chat.text ? { text: item.chat.text } : {}) } } : {}),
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
    item.detail = 'The email or GTD action changed. Review the updated choices.';
    delete item.card;
    delete item.approvalRevision;
    delete item.chat;
  }

  function approvalFor(session: Session, item: Item, input: Extract<Submit, { kind: 'checklist' | 'chat' }>): Approval {
    const { card, source } = item;
    if (currentOf(session) !== item.conversationId || input.approvalRevision !== item.approvalRevision ||
        !card || !('defaults' in card) || !source || hasDecision(session, item.conversationId)) {
      throw new DeckError('This card changed. Review the current choices before sending them again.');
    }
    if (input.selected.some(choice => !availableChoices(card).includes(choice)) ||
        (input.selected.includes('draft') && !input.selected.includes('action')))
      throw new DeckError('These choices cannot be applied together.');
    return { proposal: card, selected: input.selected, source };
  }

  function checked(state: DeckState, sessionId: string) {
    if (!state.session || state.session.id !== sessionId) throw new DeckError('The review session changed. Refresh the deck.');
    return state.session;
  }

  async function start(input: Scope) {
    const prior = store.read().session;
    if (starting || prior?.phase === 'active' || prior?.lane || prior?.queue.length || prior?.items.some(item => item.phase === 'preparing'))
      throw new DeckError('Finish or stop the current session before starting another.');
    starting = true;
    try {
      const { folder, projectId, rows } = await ports.batch(input);
      if (disposed) throw new DeckError('Inbox Zero is reloading. Open Review again.');
      const grouped = new Map<string, Item>();
      for (const { conversationId, subject, emailId } of rows) {
        const item = grouped.get(conversationId);
        if (!item) grouped.set(conversationId, { conversationId, subject, emailIds: [emailId], phase: 'waiting' });
        else if (!item.emailIds.includes(emailId)) item.emailIds.push(emailId);
      }
      update(state => { state.session = {
        id: randomUUID(), scope: input, folder, projectId,
        skill: folder.split('/').at(-1) === 'Screener' ? 'screener-triage' : 'inbox-capture-triage',
        phase: grouped.size ? 'active' : 'complete', items: [...grouped.values()], queue: [], results: [], accepted: [],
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
      const item = lookup(session, input.conversationId);
      if (!item?.threadId || item.phase !== 'ready') throw new DeckError('This conversation is not ready.');
      const previous = latest(session, item.conversationId);
      if (session.accepted.length >= 500) throw new DeckError('This session has reached its decision limit.');
      if (input.kind === 'checklist' || input.kind === 'chat') {
        const approval = approvalFor(session, item, input);
        if (item.chat?.pending) throw new DeckError('Wait for the current chat reply.');
        if (input.kind === 'chat') item.chat = { input, pending: true };
        else session.queue.push({ id: input.requestId, conversationId: item.conversationId, kind: 'decision', text: '', approval });
        session.accepted.push(input.requestId);
        (session.bindings ??= {})[input.requestId] = binding;
        return;
      }
      if (item.approvalRevision && !previous) {
        if (input.kind !== 'option') throw new DeckError('Use the current checklist or Chat about this.');
        if (item.chat?.pending || currentOf(session) !== item.conversationId || input.approvalRevision !== item.approvalRevision)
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

  function stop(input: { sessionId: string; stopExecution?: true }) {
    update(state => {
      const session = checked(state, input.sessionId);
      session.phase = 'stopped';
      session.queue = [];
      for (const item of session.items) {
        if (item.chat?.pending && !item.chat.dispatched) delete item.chat;
      }
      if (session.lane) {
        session.lane.cancelQueued = true;
        if (input.stopExecution) session.lane.stopTurn = true;
      }
    });
    if (input.stopExecution) execution?.controller.abort();
    wake();
    return view();
  }

  function resume({ sessionId }: { sessionId: string }) {
    update(state => {
      const session = checked(state, sessionId);
      if (session.phase !== 'stopped' || session.lane || session.items.some(item => item.phase === 'preparing'))
        throw new DeckError('Wait for stopped or running work to settle before resuming.');
      session.phase = 'active';
      for (const item of session.items) {
        if (!item.preparationStopped) continue;
        item.phase = 'waiting';
        delete item.preparationStopped;
        delete item.detail;
      }
    });
    wake();
    return view();
  }

  function owns(accountId: string, conversationId: string, emailId: string) {
    const session = store.read().session;
    if (session?.scope.accountId !== accountId) return false;
    const item = session.items.find(item => item.conversationId === conversationId || item.emailIds.includes(emailId));
    return Boolean(item && (session.phase === 'active' || session.lane?.conversationId === item.conversationId ||
      item.phase === 'preparing' || session.queue.some(task => task.conversationId === item.conversationId)));
  }

  async function publish(threadId: string, value: Card, identity?: { inboxReviewSession: string; inboxReviewConversation: string }) {
    if (identity && !await ports.matches(threadId, identity.inboxReviewSession, identity.inboxReviewConversation))
      throw new DeckError('This card does not match the preparation thread.');
    if ('defaults' in value) await ports.review.checkTargets(value);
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

  async function respond(threadId: string, reply: z.infer<typeof chatReply>) {
    if (reply.kind === 'revise') await ports.review.checkTargets(reply.proposal);
    const result = update(state => {
      const session = state.session;
      const item = session?.items.find(row => row.threadId === threadId);
      const chat = item?.chat;
      if (!session || !item || !chat?.pending || !chat.dispatched || chat.input.requestId !== reply.requestId ||
          session.phase !== 'active') throw new DeckError('This reply does not match the active email chat.');
      const approval = approvalFor(session, item, chat.input);
      chat.pending = false;
      chat.text = reply.text;
      if (reply.kind === 'revise') {
        if (reply.proposal.sender?.address.toLowerCase() !== item.source?.mail.sender?.toLowerCase()) delete reply.proposal.sender;
        item.card = reply.proposal;
        item.approvalRevision = randomUUID();
      }
      if (reply.kind === 'approve') {
        session.queue.push({ id: reply.requestId, conversationId: item.conversationId, kind: 'decision', text: '', approval });
      }
      return { saved: true };
    });
    wake();
    return result;
  }

  function grant(threadId: string, requestId: string) {
    return update(state => {
      const session = state.session;
      const lane = session?.lane;
      if (!session || !lane || lane.kind !== 'decision' || lane.id !== requestId ||
          lookup(session, lane.conversationId)?.threadId !== threadId || lane.approval || lane.began || lane.cancelQueued)
        throw new DeckError('This thread has no unused authorization for that decision.');
      lane.began = true;
      return { authorized: true };
    });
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

  async function spawn(session: Session, item: Item) {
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
      try { source = await ports.review.readMail(mailTarget(session, item)); }
      catch {
        update(state => {
          const current = lookup(checked(state, session.id), item.conversationId)!;
          current.phase = 'blocked';
          current.detail = 'Could not verify the original Fastmail messages.';
        });
        ports.diagnose('prepare_source', 'unavailable');
        return;
      }
      if (disposed || store.read().session?.phase !== 'active') {
        update(state => { lookup(checked(state, session.id), item.conversationId)!.phase = 'waiting'; });
        return;
      }
      update(state => {
        const preparing = lookup(checked(state, session.id), item.conversationId)!;
        preparing.source = source;
        preparing.subject = source.mail.message.subject;
      });
      const prompt = preparePrompt(session.skill, session.scope.accountId, session.folder, item.conversationId, item.emailIds);
      const threadId = found ?? await ports.spawn(session.projectId, session.id, item.conversationId, prompt);
      update(state => { lookup(checked(state, session.id), item.conversationId)!.threadId = threadId; });
      if (item.threadId) {
        if (!await ports.matches(threadId, session.id, item.conversationId)) throw new Error('Preparation thread changed');
        if (store.read().session?.phase === 'active' && !disposed) await ports.send(threadId, prompt);
      }
    } catch {
      ports.diagnose('prepare_spawn', 'unconfirmed');
      // The durable preparing state makes reconciliation look up metadata, never replay the spawn.
    } finally { inFlightSpawns.delete(item.conversationId); }
  }

  async function settlePreparation(session: Session, item: Item) {
    if (inFlightSpawns.has(item.conversationId)) return;
    const threadId = item.threadId ?? await ports.find(session.projectId, session.id, item.conversationId);
    if (threadId && !item.threadId) update(state => { lookup(checked(state, session.id), item.conversationId)!.threadId = threadId; });
    const host = threadId ? await ports.state(threadId) : undefined;
    if (threadId && host && store.read().session?.phase === 'stopped' && (host.busy || host.owned.length)) {
      for (const queued of host.owned) await ports.cancel(threadId, queued);
      if (host.busy) await ports.stop(threadId);
      return;
    }
    if (host?.busy || host?.pending.length) return;
    update(state => {
      const current = lookup(checked(state, session.id), item.conversationId)!;
      if (current.card && !host?.failed) current.phase = 'ready';
      else {
        current.phase = 'blocked';
        if (threadId && state.session?.phase === 'stopped') current.preparationStopped = true;
        current.detail = !threadId ? 'Thread creation could not be verified.'
          : state.session?.phase === 'stopped' ? 'Preparation stopped before the card was ready.'
          : 'Preparation ended without a card. Open the thread to see what happened.';
        ports.diagnose('prepare_finish', !threadId ? 'thread_unverified' : 'card_missing');
      }
    });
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
      if (task.cancelled && !task.began) return;
      const result = task.report ?? {
        status: 'needs_you',
        sentence: 'The thread ended without a report. Check its effects before sending another decision.',
      } as const;
      if (!task.report) ports.diagnose('execution_finish', 'report_missing');
      current.results.push({ ...result, requestId: lane.id, conversationId: lane.conversationId });
    });
  }

  async function dispatch(session: Session, task: Task) {
    const item = lookup(session, task.conversationId)!;
    const threadId = item.threadId!;
    const matches = await ports.matches(threadId, session.id, task.conversationId);
    const host = matches ? await ports.state(threadId) : undefined;
    if (host?.busy || host?.pending.length) return;
    let sourceStatus: 'changed' | 'unavailable' | undefined;
    if (matches && !host?.failed && task.source) {
      try {
        const source = await ports.review.readMail(mailTarget(session, item));
        if (!isDeepStrictEqual(task.source.sources, source.sources)) sourceStatus = 'changed';
      } catch { sourceStatus = 'unavailable'; }
    }
    const current = store.read().session;
    if (disposed || current?.id !== session.id || current.queue[0]?.id !== task.id) return;
    update(state => {
      const next = checked(state, session.id);
      next.queue.shift();
      if (sourceStatus === 'changed') refreshCard(lookup(next, task.conversationId)!);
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
      const done = ports.review.execute(mailTarget(session, item), task.approval, controller.signal).then(outcome => {
        update(state => {
          const next = checked(state, session.id);
          if (next.lane?.id !== task.id) return;
          delete next.lane;
          if (outcome.changed) refreshCard(lookup(next, item.conversationId)!);
          else next.results.push({ ...outcome.report, requestId: task.id, conversationId: item.conversationId });
        });
      }).catch(() => ports.diagnose('checklist_finish', 'unconfirmed')).finally(() => { execution = undefined; wake(); });
      execution = { controller, done };
      return;
    }
    try { await ports.send(threadId, taskPrompt(task.id, task.kind, task.text, Boolean(latest(session, task.conversationId)))); }
    catch { ports.diagnose('execution_dispatch', 'unconfirmed'); }
  }

  async function advanceChat(session: Session, item: Item) {
    const chat = item.chat!;
    const threadId = item.threadId!;
    const matches = await ports.matches(threadId, session.id, item.conversationId);
    const host = matches ? await ports.state(threadId) : undefined;
    if (host?.busy || host?.pending.length) return;
    const live = store.read().session;
    if (live?.id !== session.id) return;
    const current = lookup(live, item.conversationId)?.chat;
    if (disposed || !current?.pending || current.input.requestId !== chat.input.requestId) return;
    if (chat.dispatched || !matches || host?.failed || live.phase !== 'active') {
      update(state => {
        const reply = lookup(checked(state, session.id), item.conversationId)!.chat!;
        reply.pending = false;
        reply.text = 'No chat reply was recorded. Open the transcript for details.';
      });
      return;
    }
    update(state => { lookup(checked(state, session.id), item.conversationId)!.chat!.dispatched = true; });
    try { await ports.send(threadId, chatPrompt(chat.input, approvalFor(live, item, chat.input))); }
    catch { ports.diagnose('chat_dispatch', 'unconfirmed'); }
  }

  async function tick() {
    const snapshot = store.read().session;
    if (!snapshot || disposed) return;
    const tasks = snapshot.items.filter(item => item.phase === 'preparing')
      .map(item => settlePreparation(snapshot, item).catch(() => ports.diagnose('prepare_reconcile', 'unavailable')));
    if (snapshot.lane) tasks.push(settleLane(snapshot, snapshot.lane).catch(() => ports.diagnose('execution_reconcile', 'unavailable')));
    await Promise.all(tasks);
    const session = store.read().session;
    if (!session || disposed) return;
    const open = session.items.filter(item => !latest(session, item.conversationId) && !hasDecision(session, item.conversationId));
    const ready = open.filter(item => item.phase === 'ready' || item.phase === 'preparing').length;
    if (session.phase === 'active' && !session.queue.length && !session.lane && open.every(item => item.phase === 'blocked')) {
      update(state => { checked(state, session.id).phase = 'complete'; });
      return;
    }
    const launches = session.phase === 'active' ? open.filter(item => item.phase === 'waiting')
      .slice(0, Math.max(0, 1 + session.scope.lookAhead - ready)) : [];
    const work: Promise<void>[] = launches.map(item => spawn(session, item));
    work.push(...session.items.filter(item => item.chat?.pending)
      .map(item => advanceChat(session, item).catch(() => ports.diagnose('chat_reconcile', 'unavailable'))));
    if (!session.lane && session.queue[0]) work.push(dispatch(session, session.queue[0]));
    await Promise.all(work);
  }

  function wake() {
    if (disposed) return;
    if (!working) working = tick().catch(() => ports.diagnose('deck_tick', 'unavailable')).finally(() => { working = undefined; });
    return working;
  }

  return { view, start, stop, resume, submit, publish, respond, grant, finish, owns, wake,
    async dispose() { disposed = true; execution?.controller.abort(); await Promise.all([working, execution?.done]); } };
}

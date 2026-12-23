import React, { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { definePluginApp, experimental_Icon as Icon, UrlLink, useBbNavigate, useRpc,
  type PluginNavPanelProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { deckRpc, DoneEntry } from './deck-contract.ts';
import { DoneView } from './done-view.tsx';
import { planPreview, PlanSteps, RowMetadata, subjectOf,
  type Row } from './review-card.tsx';
import { MailboxList, stages } from './mailbox-list.tsx';
import { ThreadReviewRow, ReviewBanner } from './thread-review.tsx';
import { associationStatus, MailboxTrend, TopicContext, TopicEmails } from './topic-view.tsx';
import { HistoryPanel } from './history-panel.tsx';
import { ReviewModelSettings } from './review-model-settings.tsx';
import { Alert } from './components/ui/alert.tsx';
import { Badge } from './components/ui/badge.tsx';
import { Button } from './components/ui/button.tsx';
import { EmptyState } from './components/ui/empty-state.tsx';
import './history.css';
import './deck.css';

type State = z.output<typeof deckRpc.deckRead.output>;
type Session = NonNullable<State['session']>;
type Catalog = z.output<typeof deckRpc.deckFolders.output>;
type Tab = typeof stages[number][0];
type BoardView = 'topics' | 'activity' | 'done';
const boardViews = [['topics', 'Topics'], ['activity', 'Activity'], ['done', 'Done']] as const;
type Mailboxes = z.output<typeof deckRpc.deckMailboxes.output>;
const preparationLabels: Partial<Record<Row['status'], string>> = {
  screening: 'Screening', preparing: 'Preparing plan', ready: 'Ready and waiting', blocked: 'Preparation stopped',
};
const recheckLabels = { queued: 'Recheck queued.', working: 'Rechecking preparation…', recovered: 'Recheck complete.', failed: 'Recheck stopped.' };
const workLabels = { queued: 'Approved and queued', running: 'Carrying out plan', archive: 'Checking and archiving' };

function ConversationLinks({ row }: { row: Row }) {
  const sourceUrl = row.sourceUrl ?? row.mail?.message.url;
  return <div className="deck-row-links">
    {/* A flagged row offers its thread through the control beside the reason. */}
    {row.threadId && !row.attention && <UrlLink href={'/threads/' + encodeURIComponent(row.threadId)}>Open conversation in BB</UrlLink>}
    {sourceUrl && <UrlLink href={sourceUrl} target="_blank" rel="noreferrer">Open original in Fastmail</UrlLink>}
  </div>;
}

function ApplyingPlan({ row }: { row: Row }) {
  return <>
    {row.planUnavailable && <p className="deck-muted" role="status">Plan progress unavailable.</p>}
    {row.progress && <p role="status">{row.progress.done} of {row.progress.total} steps complete
      {row.progress.active && <> · {row.progress.active}</>}</p>}
    {row.planChange && <Alert role="group" aria-label="Plan comparison">
      <strong role="status">Plan changed since approval</strong>
      <div className="deck-plan-comparison">
        <div><strong>Approved steps</strong><PlanSteps steps={row.planChange.approved} /></div>
        <div><strong>Current steps</strong><PlanSteps steps={row.planChange.current} /></div>
      </div>
    </Alert>}
  </>;
}

function AttentionBadge() {
  return <Badge variant="destructive">Needs you</Badge>;
}

function AttentionDetails({ attention }: { attention: NonNullable<Row['attention']> }) {
  return <>
    <p>{attention.reason}</p>
    {attention.nextStep !== attention.reason && <p>{attention.nextStep}</p>}
  </>;
}

/** The way into the BB thread that can resolve a flagged conversation. Review starts one when none exists. */
function AttentionThread({ row, busy, open }: { row: Row; busy: boolean; open: (row: Row) => void }) {
  if (!row.attention) return null;
  const start = row.attention.thread.state === 'start';
  return <div className="deck-row-actions">
    <button className="deck-secondary" type="button" aria-disabled={busy}
      title={start ? 'Start a BB thread briefed on this conversation' : 'Open the BB thread for this conversation'}
      onClick={() => { if (!busy) open(row); }}>{start ? 'Start thread' : 'Open thread'}</button>
  </div>;
}

function BoardRows({ session, tab, busy, showReview, openThread, recheck, markDone, attentionOnly, verifyArchive, holding }: {
  session: Session; tab: Tab; busy: boolean;
  attentionOnly?: boolean; verifyArchive?: (row: Row) => void; holding?: (row: Row) => string;
  showReview: (row: Row) => void;
  openThread: (row: Row) => void;
  recheck: (row: Row, button: HTMLButtonElement) => void;
  markDone: (row: Row, button: HTMLButtonElement) => void;
}) {
  const rows = session.conversations.filter(row => attentionOnly ? Boolean(row.attention) :
    row.lane === tab && !row.later && !row.attention);
  if (!rows.length) return null;
  if (tab === 'now') return <ul className="deck-results topic-ready-list" onKeyDown={event => {
    if (!['j','k'].includes(event.key) || event.ctrlKey || event.metaKey || event.altKey) return;
    const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button[data-conversation]'));
    const index = buttons.findIndex(button => button === document.activeElement);
    buttons[Math.min(buttons.length - 1, Math.max(0, index + (event.key === 'j' ? 1 : -1)))]?.focus();
  }}>
    {rows.map(row => {
      const topic = row.topics?.[0];
      const association = topic?.association;
      return <li key={row.conversationId}>
        <button type="button" className="topic-plan-link" data-conversation={row.conversationId}
          onClick={() => showReview(row)} disabled={busy}>
          <Icon name="MessageSquare" aria-hidden="true" />
          <span className="topic-label">
            <strong>{topic?.title ?? subjectOf(row)}</strong>
            <small className="deck-muted">{association ?
              (association.kind === 'project' ? 'Project' : 'Area') + ' · ' + association.title : associationStatus(topic)}</small>
          </span>
          <small className="deck-muted">{row.emailCount} {row.emailCount === 1 ? 'email' : 'emails'}</small>
          <Icon name="ChevronRight" aria-hidden="true" />
        </button>
      </li>;
    })}
  </ul>;
  return <ul className="deck-results" aria-label={tab === 'applying' ? 'Approved work' : undefined}>
    {rows.map(row => {
      const rechecking = row.recheck?.status === 'queued' || row.recheck?.status === 'working';
      return <li key={row.conversationId} data-review-row={row.conversationId} tabIndex={-1}>
        <div className="deck-row-title">
          <strong><bdi>{row.topics?.[0]?.title ?? subjectOf(row)}</bdi></strong>
          {row.attention && <AttentionBadge />}
        </div>
        <RowMetadata row={row} />
        {holding?.(row) && <p className="deck-muted">{holding(row)}</p>}
        {row.topics?.[0]?.association && <p className="deck-muted deck-small">
          {row.topics[0].association.kind === 'project' ? 'Project' : 'Area'} · {row.topics[0].association.title}
        </p>}
        {row.emailCount > 1 && <p className="deck-muted deck-small">{row.emailCount} emails</p>}
        {tab === 'preparing' && !rechecking && preparationLabels[row.status] && <p className="deck-muted">{preparationLabels[row.status]}</p>}
        {tab === 'preparing' && row.notice && <p className="deck-notice" role="status">{row.notice}</p>}
        {row.attention && <AttentionDetails attention={row.attention} />}
        <AttentionThread row={row} busy={busy} open={openThread} />
        {row.work && <p className="deck-muted">{workLabels[row.work]}</p>}
        {tab === 'applying' && <ApplyingPlan row={row} />}
        <ConversationLinks row={row} />
        {(row.recheckKey || rechecking || row.markDoneKey) && <div className="deck-row-actions">
          {(row.recheckKey || rechecking) && <button className="deck-primary" type="button" aria-disabled={busy || rechecking}
            onClick={event => { if (!busy && !rechecking && row.recheckKey) recheck(row, event.currentTarget); }}>Recheck</button>}
          {row.archiveUncertain && <button type="button" className="deck-secondary" disabled={busy}
            onClick={() => verifyArchive?.(row)}>Verify archive</button>}
          {row.markDoneKey && <button className="deck-secondary" type="button" aria-disabled={busy}
            onClick={event => { if (!busy) markDone(row, event.currentTarget); }}>Mark done</button>}
        </div>}
        {row.recheck && <p className="deck-muted" role="status">{recheckLabels[row.recheck.status]}</p>}
      </li>;
    })}
  </ul>;
}

const boardRoute = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function ReviewPanel({ subPath }: PluginNavPanelProps) {
  const rpc = useRpc<typeof deckRpc>();
  const navigate = useBbNavigate();
  const [boardId, target, section, messageId, extra] = subPath.split('/');
  const pathBoard = boardRoute.test(boardId) && !extra && (!section || section === 'emails') ? boardId : undefined;
  const emailRoute = section === 'emails';
  const pathReview = pathBoard && target && /^[A-Za-z0-9_-]{1,256}$/.test(target) ? target : undefined;
  const [screen, setScreen] = useState<'list' | 'add' | 'board'>(pathBoard ? 'board' : 'list');
  const [state, setState] = useState<State>();
  const latest = useRef<State | undefined>(undefined);
  const [list, setList] = useState<Mailboxes>();
  const [catalog, setCatalog] = useState<Catalog>();
  const [mailbox, setMailbox] = useState('');
  const routeRead = useRef<string | undefined>(undefined);
  const [boardView, setBoard] = useState<BoardView>('topics');
  const activity = boardView === 'activity';
  const [request, setRequest] = useState(false);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState(false);
  const [review, setReview] = useState<Row>();
  const [focusRow, setFocusRow] = useState<string>();
  const [checkFailed, setCheckFailed] = useState<string>();
  const running = useRef(false);
  const selection = useRef<string | undefined>(pathBoard);
  const heading = useRef<HTMLHeadingElement>(null);
  const board = useRef<HTMLDivElement>(null);
  const session = state?.session;
  const visibleReview = review && (session?.conversations.find(row => row.conversationId === review.conversationId) ??
    { ...review, card: undefined });
  const available = catalog?.folders.filter(folder => !list?.mailboxes.some(row =>
    row.mailbox.accountId === catalog.accountId && row.mailbox.mailboxId === folder.id)) ?? [];

  const topicContext = (part: 'project' | 'why') => session && visibleReview && <TopicContext key={part} part={part} error={error} busy={request} row={visibleReview} topics={session.topicCatalog ?? []}
    load={topic => perform(() => rpc.call('deckAssociationOptions', {
      sessionId: session.id, topicId: topic.id, revision: topic.revision,
    }), 'Could not verify GTD choices. Close and reopen the picker.')}
    associate={async (topic, target) => Boolean(await perform(async () => {
      const reference = target && { kind: target.kind, source: target.source, id: target.id };
      accept(await rpc.call('deckChangeAssociation', { sessionId: session.id, topicId: topic.id, revision: topic.revision, target: reference }));
      return true;
    }, 'Could not save the Association. Review the current Topic.'))}
    recheck={async topic => Boolean(await perform(async () => {
      accept(await rpc.call('deckRecheckAssociation', { sessionId: session.id, topicId: topic.id, revision: topic.revision }));
      return true;
    }, 'Could not recheck the Topic. Open the current association.'))}
    correct={async (membership, topicIds, newTitle) => Boolean(await perform(async () => {
      accept(await rpc.call('deckCorrectTopics', { sessionId: session.id, conversationId: membership.conversationId,
        revision: membership.revision, topicIds, newTitle }));
      return true;
    }, 'Could not save the Topic correction. Review the current Conversation.'))} />;

  function accept(next: State) {
    if (next.session?.id !== selection.current) return;
    if (latest.current?.session?.id === next.session?.id && next.revision < latest.current!.revision) return;
    latest.current = next;
    setState(next);
  }
  async function perform<T>(work: () => Promise<T>, failure: string | ((error: unknown) => string)): Promise<T | undefined> {
    if (running.current) return;
    running.current = true;
    setRequest(true);
    setError('');
    try { return await work(); }
    catch (error) { setError(typeof failure === 'string' ? failure : failure(error)); }
    finally { running.current = false; setRequest(false); }
  }
  useLayoutEffect(() => {
    selection.current = pathBoard;
    routeRead.current = undefined;
    setScreen(pathBoard ? 'board' : 'list');
    setReview(undefined);
  }, [pathBoard, pathReview, emailRoute]);
  useLayoutEffect(() => {
    heading.current?.focus();
  }, [screen, session?.id]);
  useLayoutEffect(() => {
    if (!focusRow) return;
    const row = board.current?.querySelector<HTMLElement>(`[data-review-row="${CSS.escape(focusRow)}"]`);
    row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    (row ?? heading.current)?.focus({ preventScroll: true });
    setFocusRow(undefined);
  }, [focusRow]);
  useEffect(() => {
    let mounted = true;
    let reading = false;
    async function refresh() {
      if (!mounted || reading || document.hidden) return;
      reading = true;
      const id = selection.current;
      try {
        if (screen === 'board' && id) {
          const value = await rpc.call('deckRead', { sessionId: id });
          if (mounted && selection.current === id) {
            const firstRead = latest.current?.session?.id !== id;
            accept(value);
            // Each Mailbox opens on Topics; Done or Activity from the previous Mailbox does not carry over.
            if (firstRead) setBoard('topics');
            if (pathReview && routeRead.current !== pathReview) {
              routeRead.current = pathReview;
              const conversationId = pathReview;
              const row = value.session?.conversations.find(row => row.conversationId === conversationId && (row.lane || row.later)) ??
                value.session?.conversations.find(row => row.topics?.[0]?.id === conversationId && (row.lane || row.later)) ??
                value.session?.conversations.find(row => (row.conversationId === conversationId || row.planId === conversationId || row.topics?.[0]?.id === conversationId) && row.status === 'done');
              if (row?.threadId && row.status !== 'done' && (row.card || row.lane || row.later)) {
                if (emailRoute) setReview(row);
                else navigate.toThread(row.threadId);
              } else {
                if (row?.status === 'done') setBoard('done');
                else if (row) {
                  setBoard('activity');
                  setFocusRow(row.conversationId);
                } else if (pathReview) setError('This plan is no longer available. Choose another Plan.');
                navigate.toPluginPanel('inbox-zero', { subPath: id, replace: true });
              }
            }
          }
        } else {
          const value = await rpc.call('deckMailboxes', null);
          if (mounted) setList(value);
        }
        if (mounted) setReadError(false);
      } catch { if (mounted) setReadError(true); }
      finally { reading = false; }
    }
    void refresh();
    const timer = window.setInterval(refresh, 1500);
    document.addEventListener('visibilitychange', refresh);
    return () => { mounted = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [rpc, navigate, screen, pathBoard, pathReview, emailRoute]);

  // Deep links into the reader also verify the current evidence.
  const checkId = review?.status === 'ready' ? review.conversationId : undefined;
  const checkSession = session?.id;
  useEffect(() => {
    if (!checkId || !checkSession) return;
    let mounted = true;
    setCheckFailed(undefined);
    rpc.call('deckOpenTopic', { sessionId: checkSession, conversationId: checkId })
      .then(result => { if (mounted) accept(result.view); }, () => { if (mounted) setCheckFailed(checkId); });
    return () => { mounted = false; };
  }, [rpc, checkId, checkSession]);

  function goto(next: typeof screen) {
    setError('');
    setReadError(false);
    setScreen(next);
    if (next === 'list' && pathBoard) navigate.toPluginPanel('inbox-zero');
  }
  async function addScreen() {
    goto('add');
    setCatalog(undefined);
    setMailbox('');
    const value = await perform(() => rpc.call('deckFolders', null), 'Could not load Fastmail mailboxes. Check the connection and try again.');
    if (value) setCatalog(value);
  }
  async function openBoard(work: () => Promise<State>) {
    const value = await perform(work, 'Could not open this Mailbox. Check the Fastmail connection and try again.');
    if (!value?.session) return;
    selection.current = value.session.id;
    accept(value);
    setBoard('topics');
    goto('board');
    navigate.toPluginPanel('inbox-zero', { subPath: value.session.id });
  }
  function openThread(row: Row) {
    if (!session) return;
    void perform(async () => {
      const result = await rpc.call('deckOpenThread', { sessionId: session.id, conversationId: row.conversationId });
      accept(result.view);
      if (!result.threadId) throw new Error('Thread unavailable');
      navigate.toThread(result.threadId);
    }, 'Could not open the BB thread. Try again.');
  }

  function reopenDone(entry: DoneEntry) {
    if (!session) return;
    void perform(async () => {
      const result = await rpc.call('deckReopen', { sessionId: session.id, doneId: entry.id });
      if (!result.threadId) throw new Error('Reopen unconfirmed');
      navigate.toThread(result.threadId);
    }, 'BB could not confirm that the Thread reopened. Check Done and try again.');
  }

  function showReview(row: Row) {
    if (!session) return;
    if (!row.threadId) return openThread(row);
    navigate.toThread(row.threadId);
    if (!session.reviewProgress) void rpc.call('deckReviewNext', { sessionId: session.id })
      .then(accept, () => setError('Progress could not be loaded.'));
  }
  async function resumePlan(row: Row) {
    if (!session || !row.revision) return;
    await perform(async () => {
      const result = await rpc.call('deckResume', { sessionId: session.id, conversationId: row.conversationId, revision: row.revision! });
      accept(result.view);
      const current = result.view.session?.conversations.find(item => item.conversationId === row.conversationId);
      if (current && !current.later && current.status === 'ready') { setBoard('topics'); showReview(current); }
      else if (result.outcome === 'unverified') setError('Fastmail could not verify this Plan. Try again when the connection is available.');
    }, 'Could not resume the Plan. Check its current state.');
  }

  const progress = session?.reviewProgress;
  const progressText = progress && <p className="topic-progress" role="status">
    <span>{progress.completed ?? progress.approved} of {progress.total} {progress.total === 1 ? 'Plan' : 'Plans'} completed</span>
    <span className="topic-ticks" aria-hidden="true">{Array.from({ length: Math.min(14, progress.total) }, (_, index) =>
      <i key={index} data-approved={index < Math.floor((progress.completed ?? progress.approved) * Math.min(progress.total, 14) / progress.total)} />)}</span>
    {progress.newReady > 0 && <small>{progress.newReady} new {progress.newReady === 1 ? 'Plan' : 'Plans'} ready</small>}
  </p>;
  const readyRows = session?.conversations.filter(row => row.lane === 'now' && !row.later && !row.attention) ?? [];
  const holdingPlans = (ids: string[]) => [...new Set(ids)].map(id => {
    const other = session?.conversations.find(candidate => candidate.conversationId === id);
    return other ? `${other.topics?.[0]?.title ?? other.heading ?? other.question ?? subjectOf(other)} (${other.later ? 'Later' : other.attention ? 'Needs you' : other.status === 'applying' ? 'Applying' : 'Open'})` : 'A Plan in another Mailbox';
  }).join(' · ');
  const holding = (row: Row) => row.held?.length ? 'Shared email held for ' + holdingPlans(row.held.flatMap(entry => entry.plans)) : '';
  const laterRows = session?.conversations.filter(row => row.later) ?? [];
  return <main className={screen === 'board' ? 'deck topic-deck' : 'deck'} data-screen={screen}>
    {screen !== 'board' && <div className="deck-top deck-controls">
      {screen !== 'list' && <Button type="button" variant="outline" size="sm" disabled={request}
        onClick={() => goto('list')}>‹ Mailboxes</Button>}
      {screen !== 'add' && <Button type="button" variant={screen === 'list' ? 'default' : 'outline'} size="sm"
        disabled={request} onClick={() => void addScreen()}><Icon name="Plus" aria-hidden="true" /> Add mailbox</Button>}
    </div>}
    {readError && <Alert variant="destructive">Could not read Inbox Zero. BB will try again.</Alert>}
    {error && !visibleReview && <Alert variant="destructive">{error}</Alert>}
    {screen === 'list' && <section className="deck-list">
      <h2 ref={heading} tabIndex={-1}>Mailboxes</h2>
      {list ? <MailboxList list={list} busy={request} open={sessionId => void openBoard(() => rpc.call('deckSelect', { sessionId }))} /> :
        !readError && <p className="deck-muted" role="status">Loading mailboxes…</p>}
    </section>}
    {screen === 'add' && <section className="deck-list">
      <h2 ref={heading} tabIndex={-1}>Add mailbox</h2>
      {catalog && !available.length && <EmptyState message="There are no additional Fastmail mailboxes available." />}
      {catalog && available.length > 0 && <form className="deck-form" onSubmit={event => {
        event.preventDefault();
        if (mailbox && list) void openBoard(() => rpc.call('deckStart', { accountId: catalog.accountId, mailboxId: mailbox }));
      }}>
        <div className="deck-field"><label htmlFor="deck-mailbox-picker">Mailbox</label>
          <select id="deck-mailbox-picker" required value={mailbox} onChange={event => setMailbox(event.target.value)} disabled={request || !list}>
            <option value="">Choose a Fastmail mailbox</option>
            {available.map(row => <option key={row.id} value={row.id}>{row.path}</option>)}
          </select>
        </div>
        <div className="deck-controls"><Button type="submit" size="sm" disabled={request || !mailbox || !list}>Add mailbox</Button>
          <Button type="button" variant="outline" size="sm" disabled={request} onClick={() => goto('list')}>Cancel</Button></div>
      </form>}
      {!catalog && (request ? <p role="status">Loading Fastmail mailboxes…</p> :
        <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => void addScreen()}>Retry</Button>)}
    </section>}
    {screen === 'board' && session && <>
      {!visibleReview && <header className="topic-bar topic-focus-nav">
        <button disabled={request} type="button" onClick={() => goto('list')}>‹ Mailboxes</button>
        <bdi title={session.folder}>{session.folder}</bdi>
        {session.parentThreadId && <UrlLink href={'/threads/' + encodeURIComponent(session.parentThreadId)} aria-label="Mailbox thread">
          <Icon name="MessageSquare" aria-hidden="true" /> Thread</UrlLink>}
        <div className="topic-views" role="group" aria-label="Mailbox views">
          {boardViews.map(([key, label]) => <button key={key} type="button" aria-pressed={boardView === key}
            onClick={() => { setError(''); setBoard(key); }}>{label}
            {key === 'activity' && boardView !== 'activity' && session.attentionCount > 0 &&
              <span className="topic-attention">· Needs you {session.attentionCount}</span>}
          </button>)}
        </div>
      </header>}
      {!visibleReview && <MailboxTrend observations={session.observations} open={() => navigate.toPluginPanel('history')} />}
      {session.discovery === 'retrying' && <Alert variant="destructive" role="status">Could not check for email. Inbox Zero is retrying.</Alert>}
      {session.discovery === 'loading' && <p className="deck-muted" role="status">Checking for email…</p>}
      {!visibleReview && session.cleanup.issue && <p className="deck-muted">{session.cleanup.issue}</p>}
      {!visibleReview && <div ref={board} className="topic-board" role="region" aria-label="Mailbox" tabIndex={0}>
          <div className="topic-bar topic-board-header">
            <h2 ref={heading} tabIndex={-1}>{boardViews.find(([key]) => key === boardView)![1]}</h2>
            <div className="deck-controls">
              {boardView === 'topics' && session.current && <Button type="button" size="sm" disabled={request} onClick={() => void perform(async () => {
                const result = await rpc.call('deckReviewNext', { sessionId: session.id });
                accept(result);
                const row = result.session?.conversations.find(candidate => candidate.conversationId === result.session?.current && candidate.lane === 'now');
                if (row?.threadId) navigate.toThread(row.threadId);
                else if (row) openThread(row);
              }, 'Could not open the next Plan. Try again.')}>{progress?.approved ? 'Continue reviewing' : 'Review next'}</Button>}
            </div>
          </div>
          {boardView !== 'done' && progressText}
          {boardView === 'topics' && Boolean(session.topicLinks?.length) && <ul className="deck-results">
            {session.topicLinks!.map(link => <li key={link.sessionId + '/' + link.conversationId}>
              <UrlLink href={'/plugins/inbox-zero/inbox-zero/' + link.sessionId + '/' + link.conversationId}>{link.title}</UrlLink>
              <small> · Review in {link.folder}</small>
            </li>)}
          </ul>}
          {boardView === 'done' && <DoneView sessionId={session.id} doneCount={session.doneCount} busy={request || readError}
            reopen={reopenDone} />}
          {boardView === 'topics' && !readyRows.length && <div>{!laterRows.length && <h3>No Plans ready</h3>}
            {session.activity.some(stage => stage === 'preparing' || stage === 'screening' || stage === 'discovering') &&
              <p className="deck-muted" role="status">Inbox Zero is checking email and preparing Plans.</p>}
            {session.emailCounts && session.emailCounts.up_next > 0 && <p className="deck-muted">
              {session.emailCounts.up_next} queued {session.emailCounts.up_next === 1 ? 'email' : 'emails'}
            </p>}
          </div>}
          {boardView === 'topics' && laterRows.length > 0 && <details className="topic-later" open={!readyRows.length}>
            <summary>{readyRows.length ? 'Later · ' + laterRows.length : laterRows.length + ' left for later'}</summary>
            <ul className="deck-results">{laterRows.map(row => <li key={row.conversationId}>
              <button className="topic-plan-link" type="button" disabled={request} onClick={() => row.editConflict ? showReview(row) : void resumePlan(row)}>
                <strong>{row.heading ?? row.question ?? subjectOf(row)}</strong><small>Resume Plan</small><Icon name="ChevronRight" aria-hidden="true" />
              </button>
              {row.notice && <small className="deck-muted">{row.notice}</small>}
            </li>)}</ul>
          </details>}
        {boardView !== 'done' && (activity ? ([
          ['attention', 'Needs you'], ['applying', 'Applying'], ['preparing', 'Preparing'], ['up_next', 'Up next'],
        ] as const) : ([['now', readyRows.length ? 'Ready to review' : 'No Plans ready']] as const)).filter(([tab]) => (tab === 'attention' ? session.attentionCount :
          session.conversations.some(row => row.lane === tab && !row.attention && !row.later)))
          .map(([tab, label]) => <section key={tab} className="deck-lane" data-stage={tab} aria-labelledby={'deck-lane-' + tab}>
          <h3 id={'deck-lane-' + tab}><span className="deck-stage-dot" data-stage={tab} />{label}
            <span className="deck-lane-count">{tab === 'now' ? readyRows.length : tab === 'attention' ? session.attentionCount :
              session.conversations.filter(row => row.lane === tab && !row.attention && !row.later).length}</span></h3>
          <BoardRows session={session} tab={tab === 'attention' ? 'applying' : tab} attentionOnly={tab === 'attention'} busy={request || readError}
            holding={holding} verifyArchive={row => void perform(async () => accept(await rpc.call('deckReconcileArchive', {
              sessionId: session.id, conversationId: row.conversationId,
            })), 'Fastmail could not confirm the earlier archive. Its receipt is still available.')}
            showReview={showReview}
            openThread={openThread}
            recheck={(row, button) => {
              void perform(async () => {
                const result = await rpc.call('deckRecheck', { sessionId: session.id, conversationId: row.conversationId, recheckKey: row.recheckKey! });
                accept(result.view);
                if (!button.isConnected || document.activeElement === document.body) heading.current?.focus();
              }, 'Could not confirm the recheck. Check Activity for its current status.');
            }}
            markDone={row => {
              void perform(async () => {
                const result = await rpc.call('deckMarkDone', { sessionId: session.id, conversationId: row.conversationId, resultKey: row.markDoneKey! });
                accept(result.view);
                heading.current?.focus();
              }, 'Could not confirm the change. Check Done before trying again.');
            }} />
        </section>)}
        {activity && Boolean(session.recentOutcomes?.length) && <section aria-label="Recent results">
          <h3>Recent results</h3>
          <ul className="deck-results">
            {session.recentOutcomes!.map(entry => <li key={entry.id}>
              <UrlLink href={'/plugins/inbox-zero/inbox-zero/' + session.id + '/' + entry.planId}>{entry.title}</UrlLink>
              <p>{entry.outcome}</p>
              {entry.preference && <p><strong>Preference saved</strong> · {entry.preference}</p>}
            </li>)}
          </ul>
        </section>}
      </div>}
      {visibleReview && emailRoute && <TopicEmails picker={topicContext('project')} row={visibleReview} emailId={messageId}
        checkFailed={checkFailed === visibleReview.conversationId}
        folder={session.folder} holding={holdingPlans} back={direct => {
          if ((direct || !messageId) && visibleReview.threadId) return navigate.toThread(visibleReview.threadId);
          navigate.toPluginPanel('inbox-zero', { subPath: `${session.id}/${visibleReview.conversationId}${messageId && !direct ? '/emails' : ''}` });
        }}
        open={emailId => navigate.toPluginPanel('inbox-zero', { subPath: `${session.id}/${visibleReview.conversationId}/emails/${emailId}` })}
        read={emailId => rpc.call('deckEmail', {
          sessionId: session.id, conversationId: visibleReview.conversationId, revision: visibleReview.revision!, emailId,
        })} />}
      {visibleReview && !messageId && <>
        {error && <Alert variant="destructive">{error}</Alert>}
        {topicContext('why')}
        {visibleReview.earlier?.map((entry, i) => <details key={i}><summary>Earlier decision {i+1}</summary>
          <p>{entry.brief}</p><p>{entry.outcome}</p></details>)}
        {visibleReview.relatedTopics?.map(topic => <UrlLink key={topic.id}
          href={'/plugins/inbox-zero/inbox-zero/' + session.id + '/' + topic.id}>{topic.title} · {topic.reason}</UrlLink>)}
      </>}
    </>}
  </main>;
}

function NavigationIcon({ className, children }: { className?: string; children: ReactNode }) {
  return <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>;
}

export default definePluginApp(app => {
  app.slots.settingsSection({ id: 'review-model', title: 'Review model',
    description: 'Used when Inbox Zero creates a new BB Thread.', component: ReviewModelSettings });
  const reviewIcon = 'inbox-zero/review';
  const historyIcon = 'inbox-zero/history';
  app.experimental_icons.register({ name: reviewIcon, component: ({ className }) => <NavigationIcon className={className}>
    <path d="M3 13 6.5 5h11l3.5 8v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" />
    <path d="M3 13h5l2 3h4l2-3h5" />
  </NavigationIcon> });
  app.experimental_icons.register({ name: historyIcon, component: ({ className }) => <NavigationIcon className={className}>
    <path d="M4 4v16h16M8 15l4-5 4 2 4-6" />
  </NavigationIcon> });
  app.slots.navPanel({ id: 'review', path: 'inbox-zero', title: 'Review', icon: reviewIcon, component: ReviewPanel });
  app.composer.customize({ id: 'review', scopes: ['thread'], banners: [{ id: 'decision', component: ReviewBanner }] });
  app.slots.experimental_threadHeaderRow({ id: 'review-return', component: ThreadReviewRow });
  app.slots.navPanel({ id: 'history', path: 'history', title: 'Mail flow', icon: historyIcon, component: HistoryPanel });
});

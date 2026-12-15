import React, { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { definePluginApp, experimental_Icon as Icon, UrlLink, useBbNavigate, useRpc,
  type ExperimentalThreadHeaderRowProps, type PluginNavPanelProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { standingResultSentence, type deckRpc } from './deck-contract.ts';
import { approvalFor, planPreview, PlanSteps, ReviewDialog, RowArea, RowMetadata, subjectOf,
  type ReviewPosition, type Row } from './review-card.tsx';
import { MailboxList, stages } from './mailbox-list.tsx';
import { reviewNotices } from './review-state.ts';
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
type Mailboxes = z.output<typeof deckRpc.deckMailboxes.output>;
const preparationLabels: Partial<Record<Row['status'], string>> = {
  screening: 'Screening', preparing: 'Preparing plan', ready: 'Ready and waiting', blocked: 'Preparation stopped',
};
const recheckLabels = { queued: 'Recheck queued.', working: 'Rechecking preparation…', recovered: 'Recheck complete.', failed: 'Recheck stopped.' };
const workLabels = { queued: 'Approved and queued', running: 'Carrying out plan', archive: 'Checking and archiving' };
const automaticEntries = (session: Session) =>
  [...session.cleanup.archives, ...(session.cleanup.trashes ?? [])].filter(row => !row.resultArchived);
type ResultReference = { resultKey: string } & ({ conversationId: string } | { emailId: string });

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

function BoardRows({ session, tab, busy, showReview, openThread, recheck, markDone, archiveResult }: {
  session: Session; tab: Tab; busy: boolean;
  showReview: (row: Row, button: HTMLButtonElement) => void;
  openThread: (row: Row) => void;
  recheck: (row: Row, button: HTMLButtonElement) => void;
  markDone: (row: Row, button: HTMLButtonElement) => void;
  archiveResult: (reference: ResultReference, button: HTMLButtonElement) => void;
}) {
  const rows = session.conversations.filter(row => row.lane === tab);
  const automatic = tab === 'done' ? automaticEntries(session) : [];
  const empty = { up_next: 'No queued conversations.', preparing: 'No conversations are being prepared.',
    now: 'No plans ready.', applying: 'No approved work.', done: 'No finished conversations.' };
  if (!rows.length && !automatic.length) return <p className="deck-muted">{empty[tab]}</p>;
  if (tab === 'done') {
    return <ul className="deck-results">
      {rows.map(row => <li key={row.conversationId} data-review-row={row.conversationId} tabIndex={-1}>
        <RowArea row={row} />
        <div className="deck-result-head">
          <div className="deck-row-title"><strong><bdi>{subjectOf(row)}</bdi></strong>{row.attention && <AttentionBadge />}</div>
          <button className="deck-secondary" type="button" aria-disabled={busy}
            aria-label={'Archive result for ' + subjectOf(row)}
            title={row.threadId ? 'Archive the BB conversation and remove this row from Done' : 'Remove this row from Done'}
            onClick={event => {
              if (!busy && row.archiveResultKey)
                archiveResult({ conversationId: row.conversationId, resultKey: row.archiveResultKey }, event.currentTarget);
            }}>Archive</button>
        </div>
        <RowMetadata row={row} />
        <p>{row.result?.markedDoneAt ? 'Marked done by you.' : row.result?.sentence}</p>
        {row.attention && <AttentionDetails attention={row.attention} />}
        <AttentionThread row={row} busy={busy} open={openThread} />
        {(row.result?.markedDoneAt || row.threadId || row.mail || row.sourceUrl) && <details>
          <summary>Outcome details</summary>
          {row.result?.markedDoneAt && <p>{row.result.sentence}</p>}
          <ConversationLinks row={row} />
        </details>}
      </li>)}
      {automatic.map(row => <li key={row.emailId}>
        <div className="deck-result-head">
          <div className="deck-row-title"><strong><bdi>{row.subject || '(No subject)'}</bdi></strong></div>
          {row.archiveResultKey && <button className="deck-secondary" type="button" aria-disabled={busy}
            aria-label={'Remove result for ' + (row.subject || '(No subject)') + ' from Done'}
            onClick={event => {
              if (!busy && row.archiveResultKey)
                archiveResult({ emailId: row.emailId, resultKey: row.archiveResultKey }, event.currentTarget);
            }}>Remove from Done</button>}
        </div>
        <p>{standingResultSentence(row)}</p>
      </li>)}
    </ul>;
  }
  return <ul className="deck-results" aria-label={tab === 'applying' ? 'Approved work' : undefined}>
    {rows.map(row => {
      const rechecking = row.recheck?.status === 'queued' || row.recheck?.status === 'working';
      return <li key={row.conversationId} data-review-row={row.conversationId} tabIndex={-1}
        className={tab === 'now' && row.card ? 'deck-ready-card' : undefined}>
        <RowArea row={row} />
        <div className="deck-row-title">
          {row.card ? <button className="deck-card-trigger" type="button" aria-disabled={busy} aria-haspopup="dialog"
            data-conversation={row.conversationId} onClick={event => { if (!busy) showReview(row, event.currentTarget); }}>
            <bdi>{subjectOf(row)}</bdi></button> :
            <strong><bdi>{subjectOf(row)}</bdi></strong>}
          {row.attention && <AttentionBadge />}
        </div>
        <RowMetadata row={row} />
        {tab === 'now' && row.card && <p className="deck-plan-preview deck-muted">{planPreview(row)}</p>}
        {row.emailCount > 1 && <p className="deck-muted deck-small">{row.emailCount} emails</p>}
        {tab === 'preparing' && !rechecking && preparationLabels[row.status] && <p className="deck-muted">{preparationLabels[row.status]}</p>}
        {tab === 'preparing' && row.notice && <p className="deck-notice" role="status">{row.notice}</p>}
        {row.attention && <AttentionDetails attention={row.attention} />}
        <AttentionThread row={row} busy={busy} open={openThread} />
        {row.work && <p className="deck-muted">{workLabels[row.work]}</p>}
        {tab === 'applying' && <ApplyingPlan row={row} />}
        {tab !== 'now' && <ConversationLinks row={row} />}
        {(row.recheckKey || rechecking || row.markDoneKey) && <div className="deck-row-actions">
          {(row.recheckKey || rechecking) && <button className="deck-primary" type="button" aria-disabled={busy || rechecking}
            onClick={event => { if (!busy && !rechecking && row.recheckKey) recheck(row, event.currentTarget); }}>Recheck</button>}
          {row.markDoneKey && <button className="deck-secondary" type="button" aria-disabled={busy}
            onClick={event => { if (!busy) markDone(row, event.currentTarget); }}>Mark done</button>}
        </div>}
        {row.recheck && <p className="deck-muted" role="status">{recheckLabels[row.recheck.status]}</p>}
      </li>;
    })}
  </ul>;
}

const boardRoute = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const modalKey = (sessionId: string) => 'inbox-zero:review:' + sessionId;
const approvalTransitionMs = 240;

function saveReviewPosition(sessionId: string, position?: ReviewPosition) {
  try {
    if (position) sessionStorage.setItem(modalKey(sessionId), JSON.stringify(position));
    else sessionStorage.removeItem(modalKey(sessionId));
  } catch { /* Session storage can be unavailable in the browser. */ }
}

function readReviewPosition(sessionId: string): ReviewPosition | undefined {
  try {
    const saved = sessionStorage.getItem(modalKey(sessionId));
    if (!saved) return;
    const position: ReviewPosition = JSON.parse(saved);
    if (typeof position?.conversationId === 'string' && Number.isFinite(position.scrollTop) &&
        typeof position.emailOpen === 'boolean') return position;
  } catch { /* Session storage can be unavailable in the browser. */ }
}

function nextReview(rows: Row[], approvedId: string, previous: Row[]) {
  const anchor = rows.findIndex(row => row.conversationId === approvedId);
  if (anchor >= 0) return [...rows.slice(anchor + 1), ...rows.slice(0, anchor)].find(approvalFor);
  // A refresh can remove the approved row while its animation is playing.
  const index = previous.findIndex(row => row.conversationId === approvedId);
  const earlier = new Set(previous.slice(0, index).map(row => row.conversationId));
  return rows.find(row => !earlier.has(row.conversationId) && approvalFor(row)) ?? rows.find(approvalFor);
}

function ThreadReviewRow({ threadId }: ExperimentalThreadHeaderRowProps) {
  return <ThreadReviewLink key={threadId} threadId={threadId} />;
}

function ThreadReviewLink({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof deckRpc>();
  const navigate = useBbNavigate();
  const [review, setReview] = useState<z.output<typeof deckRpc.deckThreadReview.output>>(null);
  useEffect(() => {
    let mounted = true;
    void rpc.call('deckThreadReview', { threadId }).then(value => {
      if (mounted) setReview(value);
    }, () => {
      if (mounted) setReview(null);
    });
    return () => { mounted = false; };
  }, [rpc, threadId]);
  if (!review) return null;
  return <div className="deck-thread-return">
    <Button type="button" variant="ghost" size="sm" onClick={() =>
      navigate.toPluginPanel('inbox-zero', { subPath: `${review.sessionId}/${review.conversationId}` })}>
      <Icon name="ChevronLeft" aria-hidden="true" /> Back to review
    </Button>
    <bdi title={review.folder}>{review.folder}</bdi>
  </div>;
}

function ReviewPanel({ subPath }: PluginNavPanelProps) {
  const rpc = useRpc<typeof deckRpc>();
  const navigate = useBbNavigate();
  const [boardId, target, extra] = subPath.split('/');
  const pathBoard = boardRoute.test(boardId) && extra === undefined ? boardId : undefined;
  const pathReview = pathBoard && target && /^[A-Za-z0-9_-]{1,256}$/.test(target) ? target : undefined;
  const [screen, setScreen] = useState<'list' | 'add' | 'board'>(pathBoard ? 'board' : 'list');
  const [state, setState] = useState<State>();
  const latest = useRef<State | undefined>(undefined);
  const [list, setList] = useState<Mailboxes>();
  const [catalog, setCatalog] = useState<Catalog>();
  const [mailbox, setMailbox] = useState('');
  const [request, setRequest] = useState(false);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState(false);
  const [review, setReview] = useState<Row>();
  const [outgoing, setOutgoing] = useState<Row>();
  const [entering, setEntering] = useState(false);
  const [resume, setResume] = useState<ReviewPosition>();
  const [focusRow, setFocusRow] = useState<string>();
  const [approvedLast, setApprovedLast] = useState(false);
  const [checking, setChecking] = useState<string>();
  const exitAnimation = useRef<Animation | undefined>(undefined);
  const running = useRef(false);
  const selection = useRef<string | undefined>(pathBoard);
  const requests = useRef(new Map<string, string>());
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const board = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const returningTo = useRef<string | undefined>(undefined);
  const closing = useRef(false);
  const session = state?.session;
  const visibleReview = outgoing ?? (review && (session?.conversations.find(row => row.conversationId === review.conversationId) ??
    { ...review, card: undefined }));
  const available = catalog?.folders.filter(folder => !list?.mailboxes.some(row => row.enabled &&
    row.mailbox.accountId === catalog.accountId && row.mailbox.mailboxId === folder.id)) ?? [];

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
    setScreen(pathBoard ? 'board' : 'list');
    setReview(undefined);
    setOutgoing(undefined);
    setResume(undefined);
    setFocusRow(undefined);
    setEntering(false);
    setApprovedLast(false);
  }, [pathBoard]);
  useLayoutEffect(() => {
    if (!dialog.current?.open) heading.current?.focus();
  }, [screen, session?.id]);
  useLayoutEffect(() => {
    if (!focusRow) return;
    const row = board.current?.querySelector<HTMLElement>(`[data-review-row="${CSS.escape(focusRow)}"]`);
    row?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    (row ?? heading.current)?.focus({ preventScroll: true });
    setFocusRow(undefined);
  }, [focusRow]);
  useLayoutEffect(() => {
    if (!outgoing) {
      exitAnimation.current?.cancel();
      exitAnimation.current = undefined;
    }
  }, [outgoing]);
  useLayoutEffect(() => {
    if (!visibleReview && closing.current) {
      closing.current = false;
      const trigger = returnFocus.current?.isConnected ? returnFocus.current : returningTo.current ?
        board.current?.querySelector<HTMLButtonElement>(`button[data-conversation="${CSS.escape(returningTo.current)}"]`) : null;
      (trigger ?? heading.current)?.focus();
    }
  }, [Boolean(visibleReview)]);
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
            if (firstRead || pathReview) {
              const pending = readReviewPosition(id);
              const conversationId = pathReview ?? pending?.conversationId;
              const row = value.session?.conversations.find(row => row.conversationId === conversationId && row.lane);
              // Reopen a card, or the Topic the owner had open if it changed meanwhile and has a reason to show.
              if (row?.card || row && !pathReview && reviewNotices(row).length) {
                const position = pending?.conversationId === row.conversationId ? pending :
                  { conversationId: row.conversationId, scrollTop: 0, emailOpen: false };
                setResume(position);
                setReview(row);
                if (pathReview || position.focusThread) saveReviewPosition(id, { ...position, focusThread: false });
              } else {
                if (pending) saveReviewPosition(id);
                if (row) setFocusRow(row.conversationId);
                else if (pathReview) setError('This review is no longer on this board.');
              }
              // Consume the thread's target once, so closing the card leaves the regular board.
              if (pathReview) navigate.toPluginPanel('inbox-zero', { subPath: id, replace: true });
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
  }, [rpc, navigate, screen, pathBoard, pathReview]);

  // Opening a Ready card checks its email against Fastmail, whether opened from the board, a thread or after an approval.
  const checkId = review?.status === 'ready' ? review.conversationId : undefined;
  const checkSession = session?.id;
  useEffect(() => {
    if (!checkId || !checkSession) return;
    let mounted = true;
    setChecking(checkId);
    rpc.call('deckOpenTopic', { sessionId: checkSession, conversationId: checkId })
      .then(result => { if (mounted) accept(result.view); }, () => { /* The board's next read shows the card's current state. */ })
      .finally(() => { if (mounted) setChecking(undefined); });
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
    goto('board');
    navigate.toPluginPanel('inbox-zero', { subPath: value.session.id });
  }
  function close(approved = false) {
    closing.current = true;
    returningTo.current = review?.conversationId;
    setError('');
    setReview(undefined);
    setOutgoing(undefined);
    setResume(undefined);
    setEntering(false);
    setApprovedLast(approved);
    if (session) saveReviewPosition(session.id);
  }
  async function approve(row: Row, fingerprint: string, archive: boolean) {
    if (!session || !dialog.current || running.current) return;
    const box = dialog.current;
    const scope = { sessionId: session.id, conversationId: row.conversationId };
    const key = JSON.stringify([scope, fingerprint]);
    const requestId = requests.current.get(key) ?? crypto.randomUUID();
    requests.current.set(key, requestId);
    await perform(async () => {
      const value = await rpc.call('deckApprove', { ...scope, requestId, fingerprint, archive });
      requests.current.delete(key);
      if (dialog.current !== box || selection.current !== scope.sessionId) return;
      setOutgoing(row);
      accept(value);
      if (typeof box.animate === 'function' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        const distance = window.innerWidth - box.getBoundingClientRect().left + 20;
        exitAnimation.current = box.animate([{ transform: 'translateX(0)', opacity: 1 },
          { transform: `translateX(${distance}px)`, opacity: 0 }],
        { duration: approvalTransitionMs, easing: 'ease-in', fill: 'forwards' });
        await exitAnimation.current.finished.catch(() => {});
      } else await new Promise(resolve => window.setTimeout(resolve, approvalTransitionMs));
      if (dialog.current !== box || selection.current !== scope.sessionId) return;
      const latestSession = latest.current?.session;
      const next = latestSession?.id === scope.sessionId && latestSession.phase === 'active' ?
        nextReview(latestSession.conversations, row.conversationId, session.conversations) : undefined;
      if (next) {
        returnFocus.current = null;
        setResume(undefined);
        setEntering(true);
        saveReviewPosition(session.id, { conversationId: next.conversationId, scrollTop: 0, emailOpen: false });
        setReview(next);
        setOutgoing(undefined);
      } else close(true);
    }, error => error instanceof Error && error.message.includes('The plan changed') ?
      'The plan changed. Review the current steps before approving.' :
      'Approval could not be confirmed. Check Applying before trying again.');
  }
  function openThread(row: Row, position?: ReviewPosition) {
    if (!session) return;
    void perform(async () => {
      const result = await rpc.call('deckOpenThread', { sessionId: session.id, conversationId: row.conversationId });
      accept(result.view);
      if (!result.threadId) throw new Error('Thread unavailable');
      if (position) saveReviewPosition(session.id, { ...position, focusThread: true });
      navigate.toThread(result.threadId);
    }, 'Could not open the BB thread. Try again.');
  }

  return <main className="deck" data-screen={screen}>
    <div className="deck-top deck-controls">
      {screen !== 'list' && <Button type="button" variant="outline" size="sm" disabled={request}
        onClick={() => goto('list')}>‹ Mailboxes</Button>}
      {screen !== 'add' && <Button type="button" variant={screen === 'list' ? 'default' : 'outline'} size="sm"
        disabled={request} onClick={() => void addScreen()}><Icon name="Plus" aria-hidden="true" /> Add mailbox</Button>}
    </div>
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
        <p className="deck-muted">Review prepares existing and incoming mail and applies clear matches to your apply-mode standing rules.</p>
        <div className="deck-controls"><Button type="submit" size="sm" disabled={request || !mailbox || !list}>Add mailbox</Button>
          <Button type="button" variant="outline" size="sm" disabled={request} onClick={() => goto('list')}>Cancel</Button></div>
      </form>}
      {!catalog && (request ? <p role="status">Loading Fastmail mailboxes…</p> :
        <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={() => void addScreen()}>Retry</Button>)}
    </section>}
    {screen === 'board' && session && <>
      <header className="deck-board-header"><h2 ref={heading} tabIndex={-1}><bdi>{session.folder}</bdi></h2>
        {session.parentThreadId && <UrlLink href={'/threads/' + encodeURIComponent(session.parentThreadId)}>Review threads</UrlLink>}
      </header>
      {session.discovery === 'retrying' && <Alert variant="destructive" role="status">Could not check for email. Inbox Zero is retrying.</Alert>}
      {session.discovery === 'loading' && <p className="deck-muted" role="status">Checking for email…</p>}
      {session.cleanup.issue && <p className="deck-muted">{session.cleanup.issue}</p>}
      <span className="deck-sr-only" role="status">{approvedLast ? 'Plan approved.' : ''}</span>
      <div ref={board} className="deck-board" role="region" aria-label="Review board" tabIndex={0}>
        {stages.map(([tab, label]) => <section key={tab} className="deck-lane" data-stage={tab} aria-labelledby={'deck-lane-' + tab}>
          <h3 id={'deck-lane-' + tab}><span className="deck-stage-dot" data-stage={tab} />{label}
            <span className="deck-lane-count">{session.emailCounts?.[tab] ?? 0}</span></h3>
          <BoardRows session={session} tab={tab} busy={request || readError}
            showReview={(row, button) => {
              returnFocus.current = button;
              setError('');
              setApprovedLast(false);
              saveReviewPosition(session.id, { conversationId: row.conversationId, scrollTop: 0, emailOpen: false });
              setReview(row);
            }}
            openThread={openThread}
            recheck={(row, button) => {
              void perform(async () => {
                const result = await rpc.call('deckRecheck', { sessionId: session.id, conversationId: row.conversationId, recheckKey: row.recheckKey! });
                accept(result.view);
                if (!button.isConnected || document.activeElement === document.body) heading.current?.focus();
              }, 'Could not confirm the recheck. Check the card for its current status.');
            }}
            archiveResult={reference => {
              void perform(async () => {
                const result = await rpc.call('deckArchiveResult', { sessionId: session.id, ...reference });
                accept(result.view);
                if (result.outcome === 'busy') setError('The BB thread is busy. Try again when it finishes.');
                if (result.outcome === 'dependent') setError('Resolve dependent threads or queued messages before archiving the result.');
                if (result.outcome === 'unconfirmed') setError('BB could not confirm the archive. Check Done before trying again.');
                if (result.outcome === 'archived') heading.current?.focus();
              }, 'Could not confirm the result archive. Check Done before trying again.');
            }}
            markDone={row => {
              void perform(async () => {
                const result = await rpc.call('deckMarkDone', { sessionId: session.id, conversationId: row.conversationId, resultKey: row.markDoneKey! });
                accept(result.view);
                heading.current?.focus();
              }, 'Could not confirm the change. Check Done before trying again.');
            }} />
        </section>)}
      </div>
      {visibleReview && <ReviewDialog key={visibleReview.conversationId} row={visibleReview} resume={resume}
        stage={stages.find(([id]) => id === visibleReview.lane)?.[1] ?? 'Review'}
        dialog={dialog} busy={request} checking={checking === visibleReview.conversationId} approved={Boolean(outgoing)} entering={entering} error={error}
        close={() => close()} open={position => openThread(visibleReview, position)}
        approve={(fingerprint, archive) => void approve(visibleReview, fingerprint, archive)}
        revise={async (fingerprint, change) => Boolean(await perform(async () => {
          const value = await rpc.call('deckRevisePlan', {
            sessionId: session.id, conversationId: visibleReview.conversationId, fingerprint, change,
          });
          accept(value);
          return true;
        }, error => error instanceof Error && error.message.includes('The plan changed') ?
          'The plan changed. Review the current steps before editing.' :
          'Inbox Zero could not confirm the change. Check the current plan before trying again.'))}
        refresh={() => {
          if (!visibleReview.revision) return;
          void perform(async () => accept(await rpc.call('deckRefresh', {
            sessionId: session.id, conversationId: visibleReview.conversationId, revision: visibleReview.revision!,
          })), 'Could not confirm the refresh request. Check the card and try again.');
        }}
        read={emailId => rpc.call('deckEmail', {
          sessionId: session.id, conversationId: visibleReview.conversationId, revision: visibleReview.revision!, emailId,
        })} />}
    </>}
  </main>;
}

function NavigationIcon({ className, children }: { className?: string; children: ReactNode }) {
  return <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>;
}

export default definePluginApp(app => {
  app.slots.settingsSection({ id: 'review-model', title: 'Review model',
    description: 'Used when Inbox Zero creates a new Review thread.', component: ReviewModelSettings });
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
  app.slots.experimental_threadHeaderRow({ id: 'review-return', component: ThreadReviewRow });
  app.slots.navPanel({ id: 'history', path: 'history', title: 'Mail flow', icon: historyIcon, component: HistoryPanel });
});

import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import { definePluginApp, Markdown, ThreadChat, UrlLink, useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { deckRpc, type ChoiceId } from './deck-contract.ts';
import { ReviewCard, type Choice } from './review-card.tsx';
import { HistoryPanel } from './history-panel.tsx';
import './history.css';
import './deck.css';

type State = z.output<typeof deckRpc.deckRead.output>;
type Session = NonNullable<State['session']>;
type Row = Session['rows'][number];
type Catalog = z.output<typeof deckRpc.deckFolders.output>;
const labels: Record<Row['status'], string> = {
  waiting: 'Waiting', preparing: 'Preparing', ready: 'Ready', current: 'Current',
  queued: 'Queued', working: 'Working', done: 'Done', needs_you: 'Needs you', blocked: 'Blocked', moved: 'Moved during review',
};

function AutomaticArchives({ startup, showResults }: { startup: NonNullable<Session['startup']>; showResults: boolean }) {
  const outcomes = startup.automaticArchives ?? [];
  const visible = showResults ? outcomes : outcomes.slice(-2);
  const earlier = outcomes.length - visible.length;
  const missing = startup.archived - outcomes.length;
  return <section className="deck-auto-archives" aria-label="Automatic archives">
    <p className="deck-muted" role="status">{startup.archived} archived by standing rules.
      {earlier > 0 && <> {earlier} more in Results.</>}
    </p>
    {visible.length > 0 && <ul aria-live="polite" aria-relevant="additions">
      {visible.map(({ emailId, subject, ruleTitle }) => <li key={emailId}>
        <bdi>{subject.trim() || '(No subject)'}</bdi>
        <small className="deck-muted">Automatically archived{ruleTitle && <> · <bdi>{ruleTitle}</bdi></>}</small>
      </li>)}
    </ul>}
    {missing > 0 && (showResults || outcomes.length === 0) &&
      <p className="deck-muted">Subject details are unavailable for {missing} {missing === 1 ? 'archive' : 'archives'}.</p>}
  </section>;
}

function reviewActivity(session: Session, hasCurrent: boolean) {
  const { phase, startup, progress, rows, lane } = session;
  const preparing = rows.some(row => row.status === 'preparing');
  const deciding = lane?.kind === 'decision' || rows.some(row => row.status === 'queued' || row.status === 'working');
  const answering = lane?.kind === 'question' || rows.some(row => row.questionPending);
  const discovering = phase === 'active' && progress?.total === null;
  const screening = phase === 'active' && startup?.stage === 'screening' &&
    (progress?.discovered === undefined || progress.screening);
  if (phase === 'stopped' && (startup?.settling || progress?.settling || preparing || deciding || answering))
    return 'Waiting for running work to settle.';
  if (!hasCurrent && phase === 'active' && startup?.stage === 'rules') return 'Loading standing rules. Please wait.';
  if (!hasCurrent && !screening && !preparing && (discovering || phase === 'active' && startup?.stage === 'folder' && !progress?.discovered))
    return progress?.discovery === 'retrying' ? 'Could not read the folder. Retrying…' : 'Checking which messages are in the folder. Please wait.';
  if (screening && !hasCurrent && !preparing && !deciding && !answering) {
    const count = startup.total === null ? '' : ` · ${startup.screened} of ${startup.total}`;
    return `Screening messages${count}. Please wait.`;
  }
  const work = [
    deciding && 'Applying decisions',
    answering && 'Running a queued question',
    session.archivePending && 'Finishing completed conversations',
    (preparing || phase === 'active' && !hasCurrent && rows.some(row => row.status === 'waiting')) &&
      (hasCurrent ? 'Preparing upcoming cards' : startup?.stage === 'first_card' ? 'Preparing the first card' : 'Preparing the next card'),
    screening && 'Screening upcoming messages',
    discovering && progress?.discovery === 'retrying' && 'Could not read the rest of the folder. Retrying',
    phase === 'active' && progress?.skim === 'scanning' && progress.discovery !== 'retrying' && 'Checking folder messages',
  ].filter(Boolean);
  return work.length ? work.join(' · ') + (phase === 'active' && !hasCurrent ? '. Please wait.' : '.') : undefined;
}

function DecisionForm({ submit, enabled, busy, correction }: {
  submit: (choice: Choice) => Promise<boolean>; enabled: boolean; busy: boolean; correction: boolean;
}) {
  const [text, setText] = useState('');
  return <form className="deck-form" onSubmit={async event => {
    event.preventDefault();
    if (await submit({ kind: 'decision', text })) setText('');
  }}>
    <label> {correction ? 'Your correction' : 'Your decision'}
      <textarea value={text} maxLength={6000} rows={2} onChange={event => setText(event.target.value)} />
    </label>
    <div className="deck-controls">
      <button type="submit" disabled={!text.trim() || !enabled || busy}>{correction ? 'Queue correction' : 'Queue decision'}</button>
    </div>
  </form>;
}

function ConversationChat({ threadId }: { threadId: string }) {
  return <section className="deck-thread" aria-label="BB conversation">
    <UrlLink href={'/threads/' + encodeURIComponent(threadId)}>Open in BB</UrlLink>
    <ThreadChat threadId={threadId} variant="compact" layout="document" />
  </section>;
}

function ReviewPanel() {
  const rpc = useRpc<typeof deckRpc>();
  const [state, setState] = useState<State>();
  const [catalog, setCatalog] = useState<Catalog>();
  const [folder, setFolder] = useState('');
  const [order, setOrder] = useState<'oldest' | 'newest'>('oldest');
  const [requestActivity, setRequestActivity] = useState<string>();
  const busy = Boolean(requestActivity);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState(false);
  const [folderError, setFolderError] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [showResults, setShowResults] = useState(false);
  const [selection, setSelection] = useState<{ revision: string; choices: ChoiceId[] }>();
  const requests = useRef(new Map<string, string>());
  const running = useRef(false);
  const title = useRef<HTMLHeadingElement>(null);
  const focusAfterDecision = useRef(false);
  const session = state?.session;
  const progress = session?.progress;
  const startup = session?.startup;
  const screening = session?.phase === 'active' && startup?.stage === 'screening' && !session.current &&
    (progress?.discovered === undefined || progress.screening);
  const starting = session?.phase === 'active' && !session.current && startup?.stage !== 'done' && Boolean(startup);
  const current = session?.rows.find(row => row.conversationId === session.current);
  const inspected = showResults ? session?.rows.find(row => row.conversationId === selected) : undefined;
  const row = showResults ? inspected : current;
  const canStart = !session || (session.phase !== 'active' && !startup?.settling && !progress?.settling && !session.lane && !session.archivePending &&
    !session.rows.some(row => row.status === 'queued' || row.status === 'preparing' || row.questionPending));
  const background = session && reviewActivity(session, Boolean(current));
  const startupWorking = starting && Boolean(background);
  const activity = requestActivity ?? background ?? (!state && !readError ? 'Loading review…'
    : state && canStart && !catalog && !folderError ? 'Loading Fastmail folders…' : undefined);
  const needsFollowUp = session?.rows.some(item => item.status === 'blocked' || item.status === 'needs_you') ||
    session?.results.some(result => result.status === 'blocked' || result.status === 'needs_you');
  const canDecide = current && !readError && !busy;

  function accept(next: State) {
    setState(current => !current || next.revision >= current.revision ? next : current);
  }
  async function loadFolders() {
    setFolderError(false);
    try {
      const next = await rpc.call('deckFolders', null);
      setCatalog(next);
      setFolder(previous => next.folders.some(row => row.id === previous) ? previous
        : (next.folders.find(row => row.path.split('/').at(-1) === 'Screener') ?? next.folders.find(row => row.inbox) ?? next.folders[0])?.id ?? '');
    } catch { setFolderError(true); }
  }

  useEffect(() => {
    let mounted = true;
    let reading = false;
    async function refresh() {
      if (reading || !mounted || document.hidden) return;
      reading = true;
      try {
        const value = await rpc.call('deckRead', null);
        if (mounted) { setReadError(false); accept(value); }
      } catch { if (mounted) setReadError(true); }
      finally { reading = false; }
    }
    void refresh();
    const timer = window.setInterval(refresh, 1200);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      mounted = false;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [rpc]);

  useEffect(() => { if (state && canStart && !catalog) void loadFolders(); }, [Boolean(state), canStart, rpc]);
  useEffect(() => {
    if (focusAfterDecision.current && title.current && (row || showResults || session?.phase !== 'active')) {
      focusAfterDecision.current = false;
      title.current.focus();
    }
  }, [row?.conversationId, showResults, session?.phase]);

  async function perform(activity: string, work: () => Promise<State>, failure: string, accepted?: () => void) {
    if (running.current) return false;
    running.current = true;
    setRequestActivity(activity);
    setError('');
    try {
      const next = await work();
      accepted?.();
      accept(next);
      return true;
    } catch { setError(failure); return false; }
    finally { running.current = false; setRequestActivity(undefined); }
  }

  function send(choice: Choice) {
    if (!row || !session || running.current) return Promise.resolve(false);
    const key = JSON.stringify([session.id, row.conversationId, choice]);
    const requestId = requests.current.get(key) ?? crypto.randomUUID();
    requests.current.set(key, requestId);
    focusAfterDecision.current = true;
    return perform('Submitting your request…', () => rpc.call('deckSubmit', {
      ...choice, sessionId: session.id, conversationId: row.conversationId, requestId,
    }), 'Submission could not be confirmed. Check this conversation’s status before trying again.', () => {
      requests.current.delete(key);
      setSelected(undefined);
    }).then(accepted => {
      if (!accepted) focusAfterDecision.current = false;
      return accepted;
    });
  }

  const correction = Boolean(inspected && session?.results.some(result => result.conversationId === inspected.conversationId));
  const actionEnabled = !readError && !session?.stoppedByArchive &&
    (row?.status === 'current' || correction && row?.status !== 'working' && row?.status !== 'queued');
  const structured = !showResults && row?.mail && row.approvalRevision && row.card && 'defaults' in row.card
    ? { row: { ...row, mail: row.mail, approvalRevision: row.approvalRevision }, proposal: row.card } : undefined;
  return <main className="deck">
    <div className="deck-activity" role="status">
      {activity && <><span className="deck-spinner" aria-hidden="true" />{activity}</>}
      {!showResults && canDecide && <span>Ready for your decision.</span>}
    </div>
    {readError && <p className="deck-error" role="alert">Could not read the deck. The panel will try again.</p>}
    {error && <p className="deck-error" role="alert">{error}</p>}
    {canStart && Boolean(state) && <div>
      {folderError && <div className="deck-controls"><p role="alert">Could not load Fastmail folders. Check the Fastmail connection.</p>
        <button onClick={() => void loadFolders()}>Retry</button></div>}
      {catalog && !catalog.folders.length && <p>No Fastmail folders are available for review.</p>}
      {catalog && catalog.folders.length > 0 && <form className="deck-controls" onSubmit={event => {
        event.preventDefault();
        void perform('Starting review…', () => rpc.call('deckStart', { accountId: catalog.accountId, mailboxId: folder, order, lookAhead: 2 }),
          'Could not start review. Check the Fastmail connection and the current session.', () => {
            setSelected(undefined);
            setShowResults(false);
          });
      }}>
        <label>Folder<select value={folder} onChange={event => setFolder(event.target.value)}>
          {catalog.folders.map(item => <option value={item.id} key={item.id}>{item.path}</option>)}
        </select></label>
        <label>Order<select value={order} onChange={event => setOrder(event.target.value === 'newest' ? 'newest' : 'oldest')}>
          <option value="oldest">Oldest first</option><option value="newest">Newest first</option>
        </select></label>
        <button className="deck-primary" type="submit" disabled={!folder || busy}>{busy ? 'Working…' : 'Start review'}</button>
      </form>}
    </div>}
    {session && <>
      <header className="deck-controls deck-session">
        <div>
          <h2>{session.folder}</h2>
          {session.parentThreadId && <UrlLink href={'/threads/' + encodeURIComponent(session.parentThreadId)}>Open review session</UrlLink>}
          {progress ? <>
            {progress.total === null && progress.discovered !== undefined && progress.discovered > 0 && <p className="deck-muted" role="status">
              {session.reviewed} messages reviewed · {progress.discovered} found so far
              {progress.moved > 0 && <> · {progress.moved} moved during review</>}
            </p>}
            {progress.total !== null && <p className="deck-muted" role="status">
              {session.reviewed} of {progress.total - (startup?.archived ?? 0)} messages reviewed
              {progress.moved > 0 && <> · {progress.moved} moved during review</>}
            </p>}
            {progress.total !== null && progress.total > 0 && <progress className="deck-progress"
              aria-label="Starting messages accounted for" value={session.reviewed + progress.moved + (startup?.archived ?? 0)} max={progress.total} />}
          </> : <p className="deck-muted" role="status">{session.reviewed} of {session.rows.length} reviewed</p>}
          {screening && startup.total !== null && startup.total > 0 && <progress className="deck-progress"
            aria-label="Messages screened for standing rules" value={startup.screened} max={startup.total} />}
        </div>
        <div className="deck-controls deck-session-actions">
          <button aria-pressed={showResults} onClick={() => {
            focusAfterDecision.current = true;
            setShowResults(!showResults);
            setSelected(undefined);
          }}>{showResults ? 'Back to review' : 'Results'}</button>
          {session.phase === 'active' && <button disabled={busy} onClick={() => void perform(
            'Stopping review…',
            () => rpc.call('deckStop', { sessionId: session.id }), 'Could not confirm that the session stopped.')}>Stop</button>}
          {session.phase === 'stopped' && session.lane && <button disabled={busy} onClick={() => void perform(
            'Interrupting the running turn…',
            () => rpc.call('deckStop', { sessionId: session.id, stopExecution: true }),
            'Could not confirm the interruption. Check the conversation before sending another decision.')}>Interrupt running turn</button>}
          {session.phase === 'stopped' && <button disabled={!canStart || busy} onClick={() => void perform(
            'Resuming review…',
            () => rpc.call('deckResume', { sessionId: session.id }), 'The session could not resume. Check the remaining work.', () => setSelected(undefined))}>Resume</button>}
        </div>
      </header>
      {startup && (startup.issue || startup.blocked > 0 || startup.uncertain > 0) &&
        <p className={startupWorking ? 'deck-muted' : 'deck-error'}>
          {startup.issue && (startupWorking ? 'Some standing cleanup checks could not finish. ' : startup.issue + ' ')}
          {startup.blocked > 0 && <>Standing cleanup could not verify {startup.blocked} {startup.blocked === 1 ? 'message' : 'messages'}. </>}
          {startup.uncertain > 0 && <>{startup.uncertain} {startup.uncertain === 1 ? 'archive or decision log outcome is' : 'archive or decision log outcomes are'} unconfirmed. {!startupWorking && 'Check the Obsidian decision log.'}</>}
          {startupWorking && 'Review is still getting ready.'}
        </p>}
      {!showResults && startup && startup.archived > 0 && <AutomaticArchives startup={startup} showResults={false} />}
      {Boolean(startup?.ambiguous) && <p className="deck-muted">
        {startup?.ambiguous} left for review because the rule match was unclear.
      </p>}
      {showResults && <section aria-label="Results" className="deck-conversation">
        <h3 ref={inspected ? undefined : title} tabIndex={-1}>Results</h3>
        {progress && progress.moved > 0 && <p>{session.reviewed} reviewed · {progress.moved} moved during review</p>}
        {startup && startup.archived > 0 && <AutomaticArchives startup={startup} showResults />}
        {!startup?.archived && !session.results.length && !session.rows.some(item => item.status === 'blocked') && <p>No decision results.</p>}
        <ul className="deck-results" aria-live="polite" aria-relevant="additions">
          {session.results.map(result => {
            const item = session.rows.find(item => item.conversationId === result.conversationId);
            return <li key={result.requestId}>
              <button disabled={!item?.threadId} onClick={() => {
                focusAfterDecision.current = true;
                setSelected(result.conversationId);
              }}>{item?.subject || '(No subject)'}</button>
              <strong>{labels[result.status]}</strong><p>{result.sentence}</p>
            </li>;
          })}
          {session.rows.filter(item => item.status === 'blocked' &&
            !session.results.some(result => result.conversationId === item.conversationId)).map(item => <li key={item.conversationId}>
            <button disabled={!item.threadId} onClick={() => {
              focusAfterDecision.current = true;
              setSelected(item.conversationId);
            }}>{item.subject || '(No subject)'}</button>
            <strong>Blocked</strong><p>{item.detail}</p>
          </li>)}
        </ul>
      </section>}
      {(!showResults || inspected) && (!starting || row || needsFollowUp && !background) && <section aria-label="Conversation" className="deck-conversation deck-card">
        <h3 ref={title} tabIndex={-1}>{row ? row.subject || '(No subject)' : session.phase === 'stopped'
          ? 'Review stopped' : session.phase === 'complete' ? progress ? 'Folder review complete' : 'Batch complete'
          : 'No card ready'}</h3>
        {!row && session.phase === 'stopped' && !background && <p>Resume when you’re ready to continue.</p>}
        {!row && session.phase !== 'stopped' && needsFollowUp && <p>Open Results to follow up on messages that need attention.</p>}
        {!row && session.phase === 'complete' && !needsFollowUp &&
          <p>{(progress?.total ?? session.rows.length) === (startup?.archived ?? 0)
            ? startup?.archived ? 'Standing rules archived every email in this review.' : 'No emails to review in this folder.'
            : 'Open Results for completed decisions.'}</p>}
        {row?.detail && <p role="status">{row.detail}</p>}
        {structured && <ReviewCard key={structured.row.approvalRevision} {...structured}
          selected={selection && selection.revision === structured.row.approvalRevision ? selection.choices : structured.proposal.defaults}
          select={choices => setSelection({ revision: structured.row.approvalRevision, choices })}
          busy={busy || !actionEnabled} send={send} />}
        {row?.card && 'summary' in row.card && <>
          <p>{row.card.summary}</p>
          <p>{row.card.recommendation}</p>
          {row.card.links.length > 0 && <ul>{row.card.links.map(link => <li key={link.url + link.label}>
            <a href={link.url} target={link.url.startsWith('/') ? undefined : '_blank'} rel="noreferrer">{link.label}</a>
          </li>)}</ul>}
          {!correction && actionEnabled && <div className="deck-options" aria-label="Decision options">
            {row.card.options.map((option, index) => <button key={option.label} className={option.primary ? 'deck-primary' : undefined}
              disabled={busy} onClick={() => void send({ kind: 'option', option: index })}>{option.label}</button>)}
          </div>}
        </>}
        {row?.threadId && <>
          {!structured && (actionEnabled || row.questionPending) &&
            <DecisionForm key={row.conversationId} submit={send} enabled={actionEnabled} busy={busy} correction={correction} />}
          {row.previousChat && <details>
            <summary>Earlier Review message</summary>
            <p>{row.previousChat.text}</p>
            {row.previousChat.reply && <Markdown content={row.previousChat.reply} />}
            {row.previousChat.interrupted && <p>This message was interrupted. You can continue in the conversation below.</p>}
          </details>}
        </>}
      </section>}
      {row?.threadId && <ConversationChat key={row.threadId} threadId={row.threadId} />}
    </>}
  </main>;
}

function NavigationIcon({ className, children }: { className?: string; children: ReactNode }) {
  return <svg viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="2"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{children}</svg>;
}

export default definePluginApp(app => {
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
  app.slots.navPanel({ id: 'history', path: 'history', title: 'Mail flow', icon: historyIcon, component: HistoryPanel });
});

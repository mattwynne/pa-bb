import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import { definePluginApp, UrlLink, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { standingResultSentence, type deckRpc } from './deck-contract.ts';
import { ConversationChat, PlanSteps, ReviewCard, type Row } from './review-card.tsx';
import { HistoryPanel } from './history-panel.tsx';
import { ReviewModelSettings } from './review-model-settings.tsx';
import './history.css';
import './deck.css';

type State = z.output<typeof deckRpc.deckRead.output>;
type Session = NonNullable<State['session']>;
type Catalog = z.output<typeof deckRpc.deckFolders.output>;
const tabs = [
  ['up_next', 'Up next'], ['preparing', 'Preparing'], ['now', 'Now'], ['applying', 'Applying'], ['done', 'Done'],
] as const;
type Tab = typeof tabs[number][0];
const tabKey = 'inbox-zero-review-tab';
const preparationLabels: Partial<Record<Row['status'], string>> = {
  screening: 'Screening', preparing: 'Preparing plan', ready: 'Ready and waiting', blocked: 'Preparation stopped',
};
const recheckLabels = { queued: 'Recheck queued.', working: 'Rechecking preparation…', recovered: 'Recheck complete.', failed: 'Recheck stopped.' };
const workLabels = { queued: 'Approved and queued', running: 'Carrying out plan', archive: 'Checking and archiving' };
const subjectOf = (row: Row) => row.subject || '(No subject)';
const automaticEntries = (session: Session) =>
  [...session.cleanup.archives, ...(session.cleanup.trashes ?? [])].filter(row => !row.resultArchived);
type ResultReference = { resultKey: string } & ({ conversationId: string } | { emailId: string });

/** One plain-language line for what Review is doing now. */
function statusLine(session: Session, current: Row | undefined): { text: string; working: boolean } {
  const { activity, phase, folder, discovery } = session;
  const has = (value: Session['activity'][number]) => activity.includes(value);
  if (phase === 'switching') return { text: 'Finishing the current write before switching mailboxes…', working: true };
  if (phase === 'clear') return { text: folder + ' is clear. Review checks for new mail when you open it again.', working: false };
  if (current?.refresh?.status === 'working') return { text: 'Refreshing context…', working: true };
  if (current?.refresh?.status === 'failed') return { text: 'Context refresh needs attention.', working: false };
  if (current) return { text: has('applying') ? 'Ready for your decision. Applying an earlier decision…' : 'Ready for your decision.', working: has('applying') };
  if (has('rules')) return { text: 'Loading standing rules…', working: true };
  if (has('applying')) return { text: 'Applying your decision…', working: true };
  if (has('screening')) return { text: 'Screening emails with your standing rules…', working: true };
  if (has('preparing')) return { text: 'Preparing the next card…', working: true };
  if (has('discovering')) return { text: discovery === 'retrying' ? 'Could not read ' + folder + '. Retrying…' : 'Checking ' + folder + ' for email…', working: true };
  return { text: 'Waiting for the next card…', working: true };
}

function Progress({ session }: { session: Session }) {
  const { counts, cleanup } = session;
  const parts = [counts.total ? counts.finished + ' of ' + counts.total + (counts.complete ? '' : ' found so far')
    : counts.complete ? 'Nothing left to review' : 'Looking for email'];
  if (cleanup.archived) parts.push(cleanup.archived + ' auto-archived');
  if (cleanup.trashes?.length) parts.push(cleanup.trashes.length + ' auto-trashed');
  if (counts.moved) parts.push(counts.moved + ' moved');
  return <div className="deck-progress-line">
    <span className="deck-muted">{parts.join(' · ')}</span>
    {counts.total > 0 && <progress className="deck-progress" aria-label="Conversations reviewed" value={counts.finished} max={counts.total} />}
  </div>;
}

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
    {row.planChange && <div className="deck-notice">
      <strong role="status">Plan changed since approval</strong>
      <div className="deck-plan-comparison">
        <div><strong>Approved steps</strong><PlanSteps steps={row.planChange.approved} /></div>
        <div><strong>Current steps</strong><PlanSteps steps={row.planChange.current} /></div>
      </div>
    </div>}
  </>;
}

function AttentionBadge() {
  return <span className="deck-badge deck-badge-needs_you">Needs you</span>;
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

function BoardRows({ session, tab, busy, openThread, recheck, markDone, archiveResult }: {
  session: Session; tab: Exclude<Tab, 'now'>; busy: boolean;
  openThread: (row: Row) => void;
  recheck: (row: Row, button: HTMLButtonElement) => void;
  markDone: (row: Row, button: HTMLButtonElement) => void;
  archiveResult: (reference: ResultReference, button: HTMLButtonElement) => void;
}) {
  const rows = session.conversations.filter(row => row.lane === tab);
  const automatic = tab === 'done' ? automaticEntries(session) : [];
  const empty = { up_next: 'No queued conversations.', preparing: 'No conversations are being prepared.',
    applying: 'No approved work in progress or waiting for you.', done: 'No finished conversations.' };
  if (!rows.length && !automatic.length) return <p className="deck-muted">{empty[tab]}</p>;
  if (tab === 'done') {
    return <ul className="deck-results">
      {rows.map(row => <li key={row.conversationId}>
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
      return <li key={row.conversationId}>
        <div className="deck-row-title"><strong><bdi>{subjectOf(row)}</bdi></strong>{row.attention && <AttentionBadge />}</div>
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
          {row.markDoneKey && <button className="deck-secondary" type="button" aria-disabled={busy}
            onClick={event => { if (!busy) markDone(row, event.currentTarget); }}>Mark done</button>}
        </div>}
        {row.recheck && <p className="deck-muted" role="status">{recheckLabels[row.recheck.status]}</p>}
      </li>;
    })}
  </ul>;
}

function ReviewPanel() {
  const rpc = useRpc<typeof deckRpc>();
  const navigate = useBbNavigate();
  const [state, setState] = useState<State>();
  const [catalog, setCatalog] = useState<Catalog>();
  const [mailbox, setMailbox] = useState('');
  const [request, setRequest] = useState<string>();
  const [error, setError] = useState('');
  const [readError, setReadError] = useState(false);
  const [folderError, setFolderError] = useState(false);
  // BB can remount the panel when its layout changes; keep the chosen tab for this browser session.
  const [tab, setTabState] = useState<Tab>(() => {
    const saved = sessionStorage.getItem(tabKey);
    return tabs.find(([id]) => id === saved)?.[0] ?? (saved === 'results' ? 'applying' : 'now');
  });
  const setTab = (value: Tab) => { sessionStorage.setItem(tabKey, value); setTabState(value); };
  const requests = useRef(new Map<string, string>());
  const running = useRef(false);
  const checkedClear = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const tablist = useRef<HTMLDivElement>(null);
  const removedButton = useRef<HTMLButtonElement | null>(null);
  const session = state?.session;
  const current = session?.conversations.find(row => row.conversationId === session.current);
  const busy = Boolean(request);
  const preparing = session?.activity.includes('screening') || session?.activity.includes('preparing');
  const laneCounts = { up_next: 0, preparing: 0, now: 0, applying: 0, done: 0 };
  const attentionCounts = { ...laneCounts };
  for (const { lane, attention } of session?.conversations ?? []) {
    if (!lane) continue;
    laneCounts[lane]++;
    if (attention) attentionCounts[lane]++;
  }
  if (session) laneCounts.done += automaticEntries(session).length;

  function accept(next: State) {
    setState(previous => !previous || next.revision >= previous.revision ? next : previous);
  }
  async function perform(activity: string, work: () => Promise<State>, failure: string | ((error: unknown) => string)) {
    if (running.current) return false;
    running.current = true;
    setRequest(activity);
    setError('');
    try { accept(await work()); return true; }
    catch (error) { setError(typeof failure === 'string' ? failure : failure(error)); return false; }
    finally { running.current = false; setRequest(undefined); }
  }
  async function loadFolders() {
    setFolderError(false);
    try {
      const next = await rpc.call('deckFolders', null);
      setCatalog(next);
      setMailbox(previous => next.folders.some(row => row.id === previous) ? previous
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
        if (!mounted) return;
        setReadError(false);
        accept(value);
        // Opening Review after its mailbox was clear checks for new mail.
        if (!checkedClear.current) {
          checkedClear.current = true;
          if (value.session?.phase === 'clear') void perform('Checking for new mail…', () => rpc.call('deckStart', value.session!.mailbox),
            'Could not check for new mail. Check the Fastmail connection.');
        }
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
  useEffect(() => { if (state && !catalog) void loadFolders(); }, [Boolean(state), rpc]);
  useEffect(() => { if (session && catalog) setMailbox(session.mailbox.mailboxId); }, [session?.mailbox.mailboxId, Boolean(catalog)]);
  useEffect(() => { if (current && tab === 'now' && document.activeElement === document.body) heading.current?.focus(); }, [current?.conversationId]);
  useEffect(() => {
    if (removedButton.current && !removedButton.current.isConnected) {
      removedButton.current = null;
      if (document.activeElement === document.body) tablist.current?.querySelector<HTMLButtonElement>('[aria-selected=true]')?.focus();
    }
  }, [state, tab]);

  function choose() {
    if (!catalog || !mailbox) return;
    void perform(session ? 'Changing mailbox…' : 'Starting review…', () => rpc.call('deckStart', { accountId: catalog.accountId, mailboxId: mailbox }),
      'Could not change the mailbox. Check the Fastmail connection and try again.').then(ok => { if (ok) setTab('now'); });
  }
  function approve(row: Row, fingerprint: string, archive: boolean) {
    if (!session) return;
    const key = JSON.stringify([session.id, row.conversationId, fingerprint]);
    const requestId = requests.current.get(key) ?? crypto.randomUUID();
    requests.current.set(key, requestId);
    void perform('Sending your approval…', () => rpc.call('deckApprove', {
      sessionId: session.id, conversationId: row.conversationId, requestId, fingerprint, archive,
    }), error => error instanceof Error && error.message.includes('The plan changed, look again.') ?
      'The plan changed, look again.' : error instanceof Error && error.message.includes('The plan is unavailable.') ?
        'Plan unavailable. Check Checklist in the BB conversation.' :
        'Your approval could not be confirmed. Check Applying before trying again.').then(ok => {
      if (ok) requests.current.delete(key);
    });
  }

  function openThread(row: Row) {
    if (!session) return;
    void perform(row.attention?.thread.state === 'start' ? 'Starting a thread…' : 'Opening the thread…', async () => {
      const result = await rpc.call('deckOpenThread', { sessionId: session.id, conversationId: row.conversationId });
      if (result.threadId) navigate.toThread(result.threadId);
      else setError('BB has not confirmed the new thread yet. Try again in a moment. Review opens that thread once it appears.');
      return result.view;
    }, 'Could not open a thread for this conversation. Try again.');
  }

  const line = session ? statusLine(session, current) : undefined;
  const text = request ?? line?.text ?? (!state && !readError ? 'Loading review…' : undefined);
  const working = Boolean(request) || Boolean(line?.working) || (!state && !readError);
  const changed = session && mailbox && mailbox !== session.mailbox.mailboxId;
  const folderName = (id: string) => catalog?.folders.find(row => row.id === id)?.path ?? 'the selected mailbox';

  return <main className="deck">
    {readError && <p className="deck-error" role="alert">Could not read Review. The panel will try again.</p>}
    {error && <p className="deck-error" role="alert">{error}</p>}
    {state && <form className="deck-controls deck-mailbox" onSubmit={event => { event.preventDefault(); choose(); }}>
      <label>Mailbox
        <select value={mailbox} disabled={!catalog?.folders.length || busy} onChange={event => setMailbox(event.target.value)}>
          {!catalog && <option value="">{folderError ? 'Unavailable' : 'Loading…'}</option>}
          {catalog?.folders.map(item => <option value={item.id} key={item.id}>{item.path}</option>)}
        </select>
      </label>
      {(!session || changed) && <button className="deck-primary" type="submit" disabled={!mailbox || busy}>
        {session ? 'Switch to ' + folderName(mailbox) : 'Start review'}</button>}
      {folderError && <button type="button" onClick={() => void loadFolders()}>Retry</button>}
      {changed && <p className="deck-muted deck-small deck-wide">Switching ends the {session.folder} review after any change in progress finishes.</p>}
      {!session && catalog && <p className="deck-muted deck-small deck-wide">Review queues conversations oldest first and shows the first ready plan. Standing rules archive clear matches.</p>}
    </form>}
    {folderError && <p className="deck-error" role="alert">Could not load Fastmail mailboxes. Check the Fastmail connection.</p>}
    {catalog && !catalog.folders.length && <p>No Fastmail mailboxes are available for review.</p>}
    {session && <>
      <div className="deck-tabs" role="tablist" aria-label="Review board" ref={tablist} onKeyDown={event => {
        const index = tabs.findIndex(([id]) => id === tab);
        const destination = {
          ArrowRight: (index + 1) % tabs.length, ArrowLeft: (index + tabs.length - 1) % tabs.length,
          Home: 0, End: tabs.length - 1,
        }[event.key];
        if (destination === undefined) return;
        event.preventDefault();
        const id = tabs[destination][0];
        setTab(id);
        tablist.current?.querySelector<HTMLButtonElement>('#deck-tab-' + id)?.focus();
      }}>
        {tabs.map(([id, label]) => {
          const count = laneCounts[id];
          const needsYou = attentionCounts[id];
          const showSpinner = id === 'preparing' && preparing;
          const name = `${label} ${count}${needsYou ? `, Needs you ${needsYou}` : ''}${showSpinner ? ', preparation in progress' : ''}`;
          return <button key={id} type="button" role="tab" id={'deck-tab-' + id} aria-selected={tab === id}
            aria-label={name} aria-controls="deck-panel" tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)}>
            {label}
            <span className="deck-count" aria-hidden="true">{count}</span>
            {needsYou > 0 && <span className="deck-count deck-count-attention" aria-hidden="true">{needsYou}</span>}
            {showSpinner && <span className="deck-spinner" aria-hidden="true" />}
          </button>;
        })}
      </div>
      <div className="deck-review-progress">
        <Progress session={session} />
        {session.parentThreadId && <UrlLink className="deck-parent" href={'/threads/' + encodeURIComponent(session.parentThreadId)}>Review threads</UrlLink>}
      </div>
    </>}
    {text && <p className="deck-activity" role="status">{working && <span className="deck-spinner" aria-hidden="true" />}<span>{text}</span></p>}
    {session && <div id="deck-panel" role="tabpanel" aria-labelledby={'deck-tab-' + tab} tabIndex={0}>
      {tab !== 'now' ? <BoardRows session={session} tab={tab} busy={busy || readError || session.phase === 'switching'}
        openThread={openThread}
        recheck={(row, button) => {
          if (document.activeElement === button) removedButton.current = button;
          void perform('Requesting a recheck…', async () => {
            const result = await rpc.call('deckRecheck', { sessionId: session.id, conversationId: row.conversationId, recheckKey: row.recheckKey! });
            return result.view;
          }, 'Could not confirm the recheck request. Check the card for its current status.');
        }}
        archiveResult={(reference, button) => {
          if (document.activeElement === button) removedButton.current = button;
          void perform('emailId' in reference ? 'Removing the result…' : 'Archiving the result…', async () => {
            const result = await rpc.call('deckArchiveResult', { sessionId: session.id, ...reference });
            if (result.outcome === 'busy') setError('The BB conversation is busy. Try Archive again when it finishes.');
            if (result.outcome === 'dependent') setError('The BB conversation has dependent threads or queued messages. Resolve those before trying Archive again.');
            if (result.outcome === 'unconfirmed') setError('BB could not confirm the conversation archive. The entry is still in Done.');
            if (result.outcome !== 'archived') removedButton.current = null;
            return result.view;
          }, 'Could not confirm the result archive. Check Done before trying again.');
        }}
        markDone={(row, button) => {
          if (document.activeElement === button) removedButton.current = button;
          void perform('Marking the conversation done…', async () => {
            const result = await rpc.call('deckMarkDone', { sessionId: session.id, conversationId: row.conversationId, resultKey: row.markDoneKey! });
            return result.view;
          }, 'Could not confirm that you marked this conversation done. Check Done before trying again.');
        }} /> : current?.card && current.mail && current.revision ? <>
        <section aria-label="Current email" className="deck-conversation deck-card">
          <div className="deck-row-title">
            <h2 ref={heading} tabIndex={-1}><bdi>{subjectOf(current)}</bdi></h2>
            {current.attention && <AttentionBadge />}
          </div>
          {current.attention && current.refresh?.status !== 'failed' && <AttentionDetails attention={current.attention} />}
          <AttentionThread row={current} busy={busy || readError || session.phase === 'switching'} open={openThread} />
          {current.notice && <p className="deck-notice" role="status">{current.notice}</p>}
          <ReviewCard key={session.id + '/' + current.conversationId} row={{ ...current, card: current.card, mail: current.mail, revision: current.revision }}
            busy={busy || readError} open={() => openThread(current)}
            approve={(fingerprint, archive) => approve(current, fingerprint, archive)}
            skip={() => void perform('Skipping…', () => rpc.call('deckSkip', { sessionId: session.id, conversationId: current.conversationId }),
              'Could not skip this email. Try again.')}
            refresh={() => void perform('Refreshing context…', () => rpc.call('deckRefresh', {
              sessionId: session.id, conversationId: current.conversationId, revision: current.revision!,
            }), 'The refresh request could not be confirmed. Check the card and try Refresh context again.')} />
        </section>
        {current.threadId && <ConversationChat key={current.threadId} threadId={current.threadId} />}
      </> : <p className="deck-muted">No decision is ready.</p>}
    </div>}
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
  app.slots.navPanel({ id: 'history', path: 'history', title: 'Mail flow', icon: historyIcon, component: HistoryPanel });
});

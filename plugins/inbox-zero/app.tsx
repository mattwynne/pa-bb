import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import { definePluginApp, UrlLink, useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { deckRpc } from './deck-contract.ts';
import { ConversationChat, Email, ReviewCard, type Row } from './review-card.tsx';
import { HistoryPanel } from './history-panel.tsx';
import './history.css';
import './deck.css';

type State = z.output<typeof deckRpc.deckRead.output>;
type Session = NonNullable<State['session']>;
type Catalog = z.output<typeof deckRpc.deckFolders.output>;
type ArchiveTarget = Omit<Extract<z.input<typeof deckRpc.deckArchiveResult.input>, { conversationId: string }>, 'sessionId'> |
  Omit<Extract<z.input<typeof deckRpc.deckArchiveResult.input>, { emailId: string }>, 'sessionId'>;
const resultLabels: Record<string, string> = { done: 'Done', needs_you: 'Needs you', blocked: 'Blocked', moved: 'Moved', not_run: 'Not run', pending: 'Pending' };
const tabKey = 'inbox-zero-review-tab';
const visibleResult = (row: Row) =>
  ['done', 'needs_you', 'blocked', 'moved'].includes(row.status) && !row.result?.automatic && !row.resultArchived;

/** One plain-language line for what Review is doing now. */
function statusLine(session: Session, current: Row | undefined): { text: string; working: boolean } {
  const { activity, phase, folder, discovery } = session;
  const has = (value: Session['activity'][number]) => activity.includes(value);
  if (phase === 'switching') return { text: 'Finishing the current write before switching mailboxes…', working: true };
  if (phase === 'clear') return { text: folder + ' is clear. Review checks for new mail when you open it again.', working: false };
  if (current?.refresh?.status === 'working') return { text: 'Refreshing context…', working: true };
  if (current?.refresh?.status === 'failed') return { text: 'Context refresh needs attention.', working: false };
  if (current) return { text: has('applying') ? 'Ready for your decision. Applying an earlier decision…' : 'Ready for your decision.', working: has('applying') };
  // The panel shows the email whose card is being prepared.
  if (waitingRow(session)) return { text: 'Preparing this card…', working: true };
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
  if (counts.moved) parts.push(counts.moved + ' moved');
  return <div className="deck-progress-line">
    <span className="deck-muted">{parts.join(' · ')}</span>
    {counts.total > 0 && <progress className="deck-progress" aria-label="Conversations reviewed" value={counts.finished} max={counts.total} />}
  </div>;
}

function Results({ session, busy, markDone, archiveResult }: {
  session: Session; busy: boolean; markDone: (conversationId: string, resultKey: string) => void;
  archiveResult: (target: ArchiveTarget, button: HTMLButtonElement) => void;
}) {
  const rows = session.conversations.filter(visibleResult);
  const { cleanup } = session;
  const automatic = cleanup.archives.filter(row => !row.resultArchived);
  const missing = cleanup.archived - cleanup.archives.length;
  const archiveButton = (subject: string, target: ArchiveTarget, thread = false) => <button
    className="deck-archive-result" type="button" aria-disabled={busy}
    aria-label={'Archive result for ' + subject + (thread ? ' and its BB conversation' : '')}
    title={thread ? 'Archive result and BB conversation' : 'Archive result'}
    onClick={event => { if (!busy) archiveResult(target, event.currentTarget); }}>
    <span aria-hidden="true">×</span>
  </button>;
  return <section className="deck-conversation" aria-label="Results">
    {(cleanup.issue || cleanup.blocked > 0 || cleanup.uncertain > 0) && <p className="deck-error">
      {cleanup.issue && cleanup.issue + ' '}
      {cleanup.blocked > 0 && <>Standing cleanup could not verify {cleanup.blocked} {cleanup.blocked === 1 ? 'message' : 'messages'}; {cleanup.blocked === 1 ? 'it is' : 'they are'} left for review. </>}
      {cleanup.uncertain > 0 && <>{cleanup.uncertain} automatic {cleanup.uncertain === 1 ? 'archive or log entry is' : 'archives or log entries are'} unconfirmed. Check the Obsidian decision log.</>}
    </p>}
    {!rows.length && !cleanup.archived && <p>No results to show.</p>}
    {rows.length > 0 && <ul className="deck-results">
      {rows.map(row => <li key={row.conversationId}>
        <div className="deck-result-head">
          <div className="deck-result-title">
            <strong><bdi>{row.subject || '(No subject)'}</bdi></strong>
            <span className={'deck-badge deck-badge-' + row.status}>{resultLabels[row.status]}</span>
          </div>
          {row.archiveResultKey && archiveButton(row.subject || '(No subject)',
            { conversationId: row.conversationId, resultKey: row.archiveResultKey }, Boolean(row.threadId))}
        </div>
        <p>{row.result?.sentence ?? row.detail ?? (row.status === 'moved' ? 'Moved out of ' + session.folder + ' during review.' : '')}</p>
        {row.result?.markedDoneAt && <p role="status">Marked done by you.</p>}
        {row.result && row.result.items.length > 0 && <ul className="deck-item-results">
          {row.result.items.map(item => <li key={item.id}><span>{item.label}</span>
            <span className={'deck-badge deck-badge-' + item.status}>{resultLabels[item.status]}</span>
            {(item.status !== 'done' || item.type === 'contact_address') && <small className="deck-muted">{item.sentence}</small>}</li>)}
        </ul>}
        {row.threadId && <UrlLink href={'/threads/' + encodeURIComponent(row.threadId)}>Open conversation in BB</UrlLink>}
        {row.markDoneKey && <div className="deck-controls">
          <button type="button" disabled={busy} onClick={() => markDone(row.conversationId, row.markDoneKey!)}>Mark done</button>
        </div>}
      </li>)}
    </ul>}
    {cleanup.archived > 0 && <details open={!rows.length}>
      <summary>{cleanup.archived} archived automatically by standing rules</summary>
      {automatic.length > 0 && <ul className="deck-auto-archives">
        {automatic.map(({ emailId, subject, ruleTitle, archiveResultKey }) => <li key={emailId} className="deck-result-head">
          <div>
            <bdi>{subject.trim() || '(No subject)'}</bdi>
            {ruleTitle && <small className="deck-muted"><bdi>{ruleTitle}</bdi></small>}
          </div>
          {archiveResultKey && archiveButton(subject.trim() || '(No subject)', { emailId, resultKey: archiveResultKey })}
        </li>)}
      </ul>}
      {!automatic.length && !missing && <p className="deck-muted">No standing-rule results to show.</p>}
      {missing > 0 && <p className="deck-muted">Subject details are unavailable for {missing} {missing === 1 ? 'archive' : 'archives'}.</p>}
    </details>}
  </section>;
}

function ReviewPanel() {
  const rpc = useRpc<typeof deckRpc>();
  const [state, setState] = useState<State>();
  const [catalog, setCatalog] = useState<Catalog>();
  const [mailbox, setMailbox] = useState('');
  const [request, setRequest] = useState<string>();
  const [error, setError] = useState('');
  const [readError, setReadError] = useState(false);
  const [folderError, setFolderError] = useState(false);
  // BB can remount the panel when its layout changes; keep the chosen tab for this browser session.
  const [tab, setTabState] = useState<'review' | 'results'>(() => sessionStorage.getItem(tabKey) === 'results' ? 'results' : 'review');
  const setTab = (value: 'review' | 'results') => { sessionStorage.setItem(tabKey, value); setTabState(value); };
  const [selection, setSelection] = useState<{ revision: string; ids: string[] }>();
  const requests = useRef(new Map<string, string>());
  const running = useRef(false);
  const checkedClear = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const resultsTab = useRef<HTMLButtonElement>(null);
  const archivedButton = useRef<HTMLButtonElement | null>(null);
  const session = state?.session;
  const current = session?.conversations.find(row => row.conversationId === session.current);
  const busy = Boolean(request);
  const needsYou = session?.conversations.filter(row => row.status === 'needs_you' || row.status === 'blocked').length ?? 0;

  function accept(next: State) {
    setState(previous => !previous || next.revision >= previous.revision ? next : previous);
  }
  async function perform(activity: string, work: () => Promise<State>, failure: string) {
    if (running.current) return false;
    running.current = true;
    setRequest(activity);
    setError('');
    try { accept(await work()); return true; }
    catch { setError(failure); return false; }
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
  useEffect(() => { if (current && tab === 'review' && document.activeElement === document.body) heading.current?.focus(); }, [current?.conversationId]);
  useEffect(() => {
    if (archivedButton.current && !archivedButton.current.isConnected) {
      archivedButton.current = null;
      if (tab === 'results' && document.activeElement === document.body) resultsTab.current?.focus();
    }
  }, [state, tab]);

  function choose() {
    if (!catalog || !mailbox) return;
    void perform(session ? 'Changing mailbox…' : 'Starting review…', () => rpc.call('deckStart', { accountId: catalog.accountId, mailboxId: mailbox }),
      'Could not change the mailbox. Check the Fastmail connection and try again.').then(ok => { if (ok) setTab('review'); });
  }
  function apply(row: Row & { revision: string }, ids: string[]) {
    if (!session) return;
    const key = JSON.stringify([session.id, row.conversationId, row.revision, ids]);
    const requestId = requests.current.get(key) ?? crypto.randomUUID();
    requests.current.set(key, requestId);
    void perform('Sending your decision…', () => rpc.call('deckSubmit', {
      sessionId: session.id, conversationId: row.conversationId, requestId, revision: row.revision, selected: ids,
    }), 'Your decision could not be confirmed. Check Results before trying again.').then(ok => { if (ok) requests.current.delete(key); });
  }

  const line = session ? statusLine(session, current) : undefined;
  const text = request ?? line?.text ?? (!state && !readError ? 'Loading review…' : undefined);
  const working = Boolean(request) || Boolean(line?.working) || (!state && !readError);
  const changed = session && mailbox && mailbox !== session.mailbox.mailboxId;
  const selected = current?.card && current.revision
    ? selection?.revision === current.revision ? selection.ids : current.card.items.filter(item => item.recommended && item.available).map(item => item.id)
    : [];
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
      {!session && catalog && <p className="deck-muted deck-small deck-wide">Review goes through the mailbox oldest first. Standing rules archive clear matches, and each remaining conversation gets a checklist.</p>}
    </form>}
    {folderError && <p className="deck-error" role="alert">Could not load Fastmail mailboxes. Check the Fastmail connection.</p>}
    {catalog && !catalog.folders.length && <p>No Fastmail mailboxes are available for review.</p>}
    {session && <>
      <div className="deck-tabs" role="tablist" aria-label="Review">
        <button role="tab" id="deck-tab-review" aria-selected={tab === 'review'} aria-controls="deck-panel"
          onClick={() => setTab('review')}>Review</button>
        <button ref={resultsTab} role="tab" id="deck-tab-results" aria-selected={tab === 'results'} aria-controls="deck-panel"
          onClick={() => setTab('results')}>Results{needsYou > 0 && <span className="deck-count" aria-label={needsYou + ' need you'}>{needsYou}</span>}</button>
        {session.parentThreadId && <UrlLink className="deck-parent" href={'/threads/' + encodeURIComponent(session.parentThreadId)}>Review threads</UrlLink>}
      </div>
      <Progress session={session} />
    </>}
    {text && <p className="deck-activity" role="status">{working && <span className="deck-spinner" aria-hidden="true" />}<span>{text}</span></p>}
    {session && <div id="deck-panel" role="tabpanel" aria-labelledby={tab === 'review' ? 'deck-tab-review' : 'deck-tab-results'}>
      {tab === 'results' ? <Results session={session} busy={busy || readError || session.phase === 'switching'}
        archiveResult={(target, button) => {
          if (document.activeElement === button) archivedButton.current = button;
          void perform('Archiving the result…', async () => {
            const result = await rpc.call('deckArchiveResult', { sessionId: session.id, ...target });
            if (result.outcome === 'busy') setError('The BB conversation is busy. Try the Archive result button again when it finishes.');
            if (result.outcome === 'dependent') setError('The BB conversation has dependent threads or queued messages. Resolve those before trying the Archive result button again.');
            if (result.outcome === 'unconfirmed') setError('BB could not confirm the conversation archive. Try the Archive result button again.');
            if (result.outcome !== 'archived') archivedButton.current = null;
            return result.view;
          }, 'Could not confirm the result archive. Check Results and try again if the entry is still visible.');
        }}
        markDone={(conversationId, resultKey) => void perform('Archiving the conversation in BB…', async () => {
          const result = await rpc.call('deckMarkDone', { sessionId: session.id, conversationId, resultKey });
          if (result.outcome === 'busy') setError('The conversation is still running in BB. Try Mark done again when it finishes.');
          if (result.outcome === 'dependent') setError('The BB conversation has dependent threads or queued messages. Resolve those or archive the conversation in BB, then try Mark done again.');
          if (result.outcome === 'unconfirmed') setError('BB could not confirm the conversation archive. Try Mark done again.');
          return result.view;
        }, 'Could not mark this result done. Check the current result and try again.')} /> : current?.card && current.mail && current.revision ? <>
        <section aria-label="Current email" className="deck-conversation deck-card">
          <h2 ref={heading} tabIndex={-1}><bdi>{current.subject || '(No subject)'}</bdi></h2>
          {current.notice && <p className="deck-notice" role="status">{current.notice}</p>}
          <ReviewCard key={current.conversationId} row={{ ...current, card: current.card, mail: current.mail, revision: current.revision }}
            selected={selected} select={ids => setSelection({ revision: current.revision!, ids })} busy={busy || readError}
            apply={() => apply({ ...current, revision: current.revision! }, selected)}
            skip={() => void perform('Skipping…', () => rpc.call('deckSkip', { sessionId: session.id, conversationId: current.conversationId }),
              'Could not skip this email. Try again.')}
            refresh={() => void perform('Refreshing context…', () => rpc.call('deckRefresh', {
              sessionId: session.id, conversationId: current.conversationId, revision: current.revision!,
            }), 'The refresh request could not be confirmed. Check the card and try Refresh context again.')} />
        </section>
        {current.threadId && <ConversationChat key={current.threadId} threadId={current.threadId} />}
      </> : session.phase !== 'active' || needsYou > 0 && !working
        ? needsYou > 0 && <p>{needsYou} {needsYou === 1 ? 'conversation needs' : 'conversations need'} you. <button className="deck-link" onClick={() => setTab('results')}>Open Results</button></p>
        : <WaitingEmail session={session} />}
    </div>}
  </main>;
}

const waitingRow = (session: Session) => session.phase === 'active'
  ? session.conversations.find(row => ['screening', 'preparing'].includes(row.status) && row.mail) : undefined;

function WaitingEmail({ session }: { session: Session }) {
  // Show the email whose card is being prepared, so waiting has context.
  const next = waitingRow(session);
  if (!next?.mail) return null;
  return <section aria-label="Next email" className="deck-conversation deck-card deck-pending">
    <h2><bdi>{next.subject || '(No subject)'}</bdi></h2>
    {next.notice && <p className="deck-notice">{next.notice}</p>}
    <Email mail={next.mail} />
  </section>;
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

import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import { definePluginApp, ThreadChat, useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { deckRpc } from './deck-contract.ts';
import { HistoryPanel } from './history-panel.tsx';
import './history.css';
import './deck.css';

type State = z.output<typeof deckRpc.deckRead.output>;
type Session = NonNullable<State['session']>;
type Row = Session['rows'][number];
type Catalog = z.output<typeof deckRpc.deckFolders.output>;
type Submission = z.input<typeof deckRpc.deckSubmit.input>;
type Choice = Submission extends infer T ? T extends Submission ? Omit<T, 'sessionId' | 'conversationId' | 'requestId'> : never : never;
const labels: Record<Row['status'], string> = {
  waiting: 'Waiting', preparing: 'Preparing', ready: 'Ready', current: 'Current',
  queued: 'Queued', working: 'Working', done: 'Done', needs_you: 'Needs you', blocked: 'Blocked',
};

function DecisionForm({ row, submit, enabled, busy, correction }: {
  row: Row; submit: (choice: Choice) => Promise<boolean>; enabled: boolean; busy: boolean; correction: boolean;
}) {
  const [text, setText] = useState('');
  return <form className="deck-form" onSubmit={async event => {
    event.preventDefault();
    if (await submit({ kind: 'decision', text })) setText('');
  }}>
    <label> {correction ? 'Follow-up instruction or question' : 'Your instruction or question'}
      <textarea value={text} maxLength={6000} rows={2} onChange={event => setText(event.target.value)} />
    </label>
    <div className="deck-controls">
      <button type="submit" disabled={!text.trim() || !enabled || busy}>{correction ? 'Queue correction' : 'Queue decision'}</button>
      <button type="button" disabled={!text.trim() || row.questionPending || !enabled || busy} onClick={async () => {
        if (await submit({ kind: 'question', text })) setText('');
      }}>{row.questionPending ? 'Question pending' : 'Ask a question'}</button>
    </div>
  </form>;
}

function ReviewPanel() {
  const rpc = useRpc<typeof deckRpc>();
  const [state, setState] = useState<State>();
  const [catalog, setCatalog] = useState<Catalog>();
  const [folder, setFolder] = useState('');
  const [order, setOrder] = useState<'oldest' | 'newest'>('oldest');
  const [lookAhead, setLookAhead] = useState(2);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [readError, setReadError] = useState(false);
  const [folderError, setFolderError] = useState(false);
  const [selected, setSelected] = useState<string>();
  const title = useRef<HTMLHeadingElement>(null);
  const transcript = useRef<HTMLDetailsElement>(null);
  const focusAfterDecision = useRef(false);
  const session = state?.session;
  const current = session?.rows.find(row => row.conversationId === session.current);
  const inspected = session?.rows.find(row => row.conversationId === selected);
  const row = inspected ?? current;
  const canStart = !session || (session.phase !== 'active' && !session.lane && !session.rows.some(row => ['queued', 'preparing'].includes(row.status) || row.questionPending));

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
    if (focusAfterDecision.current && (row || !current)) {
      focusAfterDecision.current = false;
      title.current?.focus();
    }
  }, [row?.conversationId]);

  useEffect(() => {
    if ((inspected || row?.questionPending) && transcript.current) transcript.current.open = true;
  }, [inspected?.conversationId, row?.questionPending]);

  async function perform(work: () => Promise<State>, failure: string, accepted?: () => void) {
    if (busy) return false;
    setBusy(true);
    setError('');
    try {
      const next = await work();
      accepted?.();
      accept(next);
      return true;
    } catch { setError(failure); return false; }
    finally { setBusy(false); }
  }

  function send(choice: Choice) {
    if (!row || !session) return Promise.resolve(false);
    return perform(() => rpc.call('deckSubmit', {
      ...choice, sessionId: session.id, conversationId: row.conversationId, requestId: crypto.randomUUID(),
    }), 'Submission could not be confirmed. Check this conversation’s status before trying again.', () => {
      if (choice.kind !== 'question') {
        focusAfterDecision.current = true;
        setSelected(undefined);
      }
    });
  }

  const correction = Boolean(row && session?.results.some(result => result.conversationId === row.conversationId));
  const actionEnabled = row?.status === 'current' || row?.status === 'ready' && session?.phase === 'active'
    || correction && row?.status !== 'working' && row?.status !== 'queued';
  return <main className="deck">
    <nav aria-label="Inbox Zero"><a href="/plugins/inbox-zero/history">Folder history</a></nav>
    {!state && !readError && <p role="status">Loading review…</p>}
    {readError && <p className="deck-error" role="alert">Could not read the deck. The panel will try again.</p>}
    {error && <p className="deck-error" role="alert">{error}</p>}
    {canStart && Boolean(state) && <div>
      {folderError && <div className="deck-controls"><p role="alert">Could not load Fastmail folders. Check the Fastmail connection.</p>
        <button onClick={() => void loadFolders()}>Retry</button></div>}
      {!catalog && !folderError && <p role="status">Loading Fastmail folders…</p>}
      {catalog && !catalog.folders.length && <p>No Fastmail folders are available for review.</p>}
      {catalog && catalog.folders.length > 0 && <form className="deck-controls" onSubmit={event => {
        event.preventDefault();
        void perform(() => rpc.call('deckStart', { accountId: catalog.accountId, mailboxId: folder, order, lookAhead }),
          'Could not start review. Check the Fastmail connection and the current session.', () => setSelected(undefined));
      }}>
        <label>Folder<select value={folder} onChange={event => setFolder(event.target.value)}>
          {catalog.folders.map(item => <option value={item.id} key={item.id}>{item.path}</option>)}
        </select></label>
        <label>Order<select value={order} onChange={event => setOrder(event.target.value === 'newest' ? 'newest' : 'oldest')}>
          <option value="oldest">Oldest first</option><option value="newest">Newest first</option>
        </select></label>
        <label>Prepare ahead<select value={lookAhead} onChange={event => setLookAhead(Number(event.target.value))}>
          <option value={1}>1 email</option><option value={2}>2 emails</option><option value={3}>3 emails</option>
        </select></label>
        <button className="deck-primary" type="submit" disabled={!folder || busy}>{busy ? 'Working…' : session ? 'Start another batch' : 'Start review'}</button>
      </form>}
    </div>}
    {session && <>
      <div className="deck-controls deck-session">
        <h2>{session.folder}</h2>
        {session.phase === 'active' && <button disabled={busy} onClick={() => void perform(
          () => rpc.call('deckStop', { sessionId: session.id }), 'Could not confirm that the session stopped.')}>Stop</button>}
        {session.phase === 'stopped' && session.lane && <button disabled={busy} onClick={() => void perform(
          () => rpc.call('deckStop', { sessionId: session.id, stopExecution: true }),
          'Could not confirm the interruption. Check the conversation before sending another decision.')}>Interrupt running turn</button>}
        {session.phase === 'stopped' && <button disabled={!canStart || busy} onClick={() => void perform(
          () => rpc.call('deckResume', { sessionId: session.id }), 'The session could not resume. Check the remaining work.', () => setSelected(undefined))}>Resume</button>}
      </div>
      <div className="deck-columns">
        <aside aria-label="Review queue" className="deck-sidebar">
          <h3>Queue</h3>
          {!session.rows.length && <p>No emails to review in this batch.</p>}
          <ul className="deck-list">
            {session.rows.map(item => <li key={item.conversationId}>
              {item.threadId ? <button aria-pressed={row?.conversationId === item.conversationId}
                onClick={() => setSelected(item.conversationId === current?.conversationId ? undefined : item.conversationId)}>
                <span>{item.subject || '(No subject)'}</span><small>{labels[item.status]}</small>
              </button> : <div><span>{item.subject || '(No subject)'}</span><small>{labels[item.status]}</small>
                {item.detail && <small>{item.detail}</small>}</div>}
            </li>)}
          </ul>
        </aside>
        <section aria-label="Conversation" className="deck-conversation">
          {inspected && current && inspected.conversationId !== current.conversationId &&
            <button className="deck-back" onClick={() => setSelected(undefined)}>Back to current email</button>}
          <h3 ref={title} tabIndex={-1}>{row ? row.subject || '(No subject)' : session.phase === 'stopped'
            ? 'Review stopped' : session.phase === 'complete' ? 'Batch complete' : 'Preparing the next card'}</h3>
          {!row && <p role="status">{session.lane ? session.phase === 'stopped' ? 'The running turn is settling.' : 'A conversation is in progress.'
            : session.phase === 'active' ? 'Cards will appear as they are ready.' : 'Choose a conversation to open its transcript.'}</p>}
          {row && <>
            {row.detail && <p role="status">{row.detail}</p>}
            {row.card && <div className="deck-card">
              <p>{row.card.summary}</p>
              <p><strong>Recommendation</strong> {row.card.recommendation}</p>
              {row.card.links.length > 0 && <ul>{row.card.links.map(link => <li key={link.url + link.label}>
                <a href={link.url} target={link.url.startsWith('/') ? undefined : '_blank'} rel="noreferrer">{link.label}</a>
              </li>)}</ul>}
              {!correction && actionEnabled && <div className="deck-options" aria-label="Decision options">
                {row.card.options.map((option, index) => <div key={option.label}>
                  <button className={option.primary ? 'deck-primary' : undefined} disabled={busy}
                    onClick={() => void send({ kind: 'option', option: index })}>{option.label}</button>
                  <details><summary>Full instruction</summary><p>{option.instruction}</p></details>
                </div>)}
              </div>}
            </div>}
            {row.threadId && <>
              {(actionEnabled || row.questionPending) &&
                <DecisionForm key={row.conversationId} row={row} submit={send} enabled={actionEnabled} busy={busy} correction={correction} />}
              <details className="deck-transcript" key={row.threadId} ref={transcript}>
                <summary>Conversation transcript</summary>
                <ThreadChat threadId={row.threadId} variant="timeline" layout="document" />
              </details>
            </>}
          </>}
        </section>
      </div>
      <section aria-label="Results">
        <h3>Results</h3>
        {!session.results.length && <p>Decision results will appear here.</p>}
        <ul className="deck-results" aria-live="polite" aria-relevant="additions">
          {session.results.map(result => {
            const item = session.rows.find(item => item.conversationId === result.conversationId);
            return <li key={result.requestId}>
              <button disabled={!item?.threadId} onClick={() => setSelected(result.conversationId)}>{item?.subject || '(No subject)'}</button>
              <strong>{labels[result.status]}</strong><p>{result.sentence}</p>
            </li>;
          })}
        </ul>
      </section>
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
  app.slots.navPanel({ id: 'history', path: 'history', title: 'Folder history', icon: historyIcon, component: HistoryPanel });
});

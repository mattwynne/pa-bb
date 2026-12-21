import React, { useEffect, useId, useRef, useState } from 'react';
import { experimental_Icon as Icon, UrlLink, useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { deckRpc, DoneEntry } from './deck-contract.ts';
import { Alert } from './components/ui/alert.tsx';
import { Button } from './components/ui/button.tsx';
import { EmptyState } from './components/ui/empty-state.tsx';
import { shortVancouverDate, shortVancouverTime } from './vancouver.ts';

type Page = z.output<typeof deckRpc.deckDone.output>;
const shownEmails = 3;

export const threadStates: Record<NonNullable<DoneEntry['thread']>, string> = {
  waiting: 'BB Thread archives when idle',
  checking: 'Archiving BB Thread…',
  archived: 'BB Thread archived',
  unconfirmed: 'BB couldn’t confirm the Thread archive. It stays open.',
  reopening: 'Reopening BB Thread…',
  reopened: 'Reopened',
  reopen_unconfirmed: 'BB couldn’t confirm the reopen. Try again.',
};

function Finished({ at }: { at: number | null }) {
  if (at === null) return <span>Finished before Done was added</span>;
  return <time dateTime={new Date(at).toISOString()}>Finished {shortVancouverDate(at, true)} · {shortVancouverTime(at)}</time>;
}

function DoneRow({ entry, busy, reopen }: { entry: DoneEntry; busy: boolean; reopen: (entry: DoneEntry) => void }) {
  const [all, setAll] = useState(false);
  const title = entry.topic ?? (entry.subject || '(No subject)');
  const emails = all ? entry.emails : entry.emails.slice(0, shownEmails);
  return <li data-done={entry.id}>
    <div className="deck-row-title"><strong><bdi>{title}</bdi></strong></div>
    <p>{entry.markedDone ? 'Marked done by you.' : entry.outcome}</p>
    {entry.preference && <p><strong>Preference saved</strong> · {entry.preference}</p>}
    {entry.plan && <details><summary>Completed Plan</summary>
      {entry.plan.brief && <p>{entry.plan.brief}</p>}
      {entry.plan.steps.length > 0 && <ol>{entry.plan.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>}
      {entry.plan.archiveIds.length > 0 && <ul aria-label="Approved archive">
        {entry.emails.filter(email => entry.plan!.archiveIds.includes(email.id)).map(email => <li key={email.id}>{email.subject}</li>)}
      </ul>}
    </details>}
    {entry.heading && entry.heading !== title && <p className="deck-muted deck-small"><bdi>{entry.heading}</bdi></p>}
    {entry.topic && entry.subject && <p className="deck-muted deck-small"><bdi>{entry.subject}</bdi></p>}
    <div className="deck-meta">
      {entry.senders.length > 0 && <bdi>{entry.senders.join(', ')}</bdi>}
      <Finished at={entry.finishedAt} />
    </div>
    <div className="deck-row-links">
      {emails.map(email => email.url ?
        <UrlLink key={email.id} href={email.url} target="_blank" rel="noreferrer">
          Open in Fastmail{entry.emails.length > 1 ? <>: <bdi>{email.subject || '(No subject)'}</bdi></> : null}
        </UrlLink> : null)}
      {entry.emails.length > shownEmails && <button type="button" className="deck-link-button" aria-expanded={all}
        onClick={() => setAll(!all)}>{all ? 'Show fewer emails' : `Show all ${entry.emails.length} emails`}</button>}
      {entry.threadId && <UrlLink href={'/threads/' + encodeURIComponent(entry.threadId)}>BB Thread</UrlLink>}
    </div>
    {entry.thread && <p className="deck-muted deck-small" role={entry.thread.endsWith('unconfirmed') ? 'status' : undefined}>
      {threadStates[entry.thread]}</p>}
    {entry.threadId && <div className="deck-row-actions">
      <button className="deck-secondary" type="button" aria-disabled={busy || entry.thread === 'reopening'}
        aria-label={'Reopen ' + title}
        title="Unarchive this Plan’s BB Thread to discuss it or start a new Plan. Nothing is repeated."
        onClick={() => { if (!busy && entry.thread !== 'reopening') reopen(entry); }}>
        <Icon name="MessageSquare" aria-hidden="true" /> Reopen</button>
    </div>}
  </li>;
}

/** Done Plans and standing-rule results for one Mailbox, newest first. */
export function DoneView({ sessionId, doneCount, busy, reopen }: {
  sessionId: string; doneCount: number; busy: boolean; reopen: (entry: DoneEntry) => void;
}) {
  const rpc = useRpc<typeof deckRpc>();
  const searchId = useId();
  const [text, setText] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<Page>();
  const [more, setMore] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(text.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [text]);
  // Read the newest page when the search or Done changes, and every few seconds for Thread progress.
  // Older pages already shown are kept after the refreshed newest page.
  const queryRef = useRef(query);
  useEffect(() => {
    let mounted = true;
    const changed = queryRef.current !== query;
    queryRef.current = query;
    if (changed) setPage(undefined);
    async function read() {
      if (document.hidden) return;
      const request = ++latest.current;
      try {
        const value = await rpc.call('deckDone', { sessionId, ...(query && { query }) });
        if (!mounted || request !== latest.current) return;
        setFailed(false);
        setPage(previous => {
          const last = value.entries.at(-1)?.id;
          const index = previous && last ? previous.entries.findIndex(entry => entry.id === last) : -1;
          return previous && index >= 0 && previous.entries.length > index + 1 ?
            { ...value, entries: [...value.entries, ...previous.entries.slice(index + 1)], nextBefore: previous.nextBefore } : value;
        });
      } catch { if (mounted && request === latest.current) setFailed(true); }
    }
    void read();
    const timer = window.setInterval(read, 5000);
    return () => { mounted = false; window.clearInterval(timer); };
  }, [rpc, sessionId, query, doneCount, attempt]);

  async function loadMore() {
    if (!page?.nextBefore || more) return;
    setMore(true);
    const request = latest.current;
    try {
      const value = await rpc.call('deckDone', { sessionId, before: page.nextBefore, ...(query && { query }) });
      if (request === latest.current) setPage({ ...value, entries: [...page.entries, ...value.entries] });
    } catch { setFailed(true); }
    finally { setMore(false); }
  }

  return <section className="deck-done" aria-labelledby={searchId + '-label'}>
    <form className="deck-field deck-done-search" role="search" onSubmit={event => { event.preventDefault(); setQuery(text.trim()); }}>
      <label id={searchId + '-label'} htmlFor={searchId}>Search Done</label>
      <input id={searchId} type="search" value={text} maxLength={256} autoComplete="off"
        placeholder="Topic, Plan, sender or subject" onChange={event => setText(event.target.value)} />
    </form>
    {failed && <Alert variant="destructive" role="alert">Could not read Done.
      <Button type="button" variant="outline" size="sm" onClick={() => setAttempt(value => value + 1)}>Try again</Button></Alert>}
    {!page && !failed && <p className="deck-muted" role="status">Loading Done…</p>}
    {page && <p className="deck-muted deck-small" role="status">{query ?
      `${page.total} ${page.total === 1 ? 'match' : 'matches'}` : `${page.total} done`}</p>}
    {page && !page.entries.length && <EmptyState message={query ? 'Nothing in Done matches this search.' :
      'Finished Plans and standing-rule results appear here.'} />}
    {page && page.entries.length > 0 && <ul className="deck-results" aria-label="Done">
      {page.entries.map(entry => <DoneRow key={entry.id} entry={entry} busy={busy} reopen={reopen} />)}
    </ul>}
    {page?.nextBefore != null && <Button type="button" variant="outline" size="sm" className="justify-self-start"
      disabled={more} onClick={() => void loadMore()}>{more ? 'Loading…' : 'Show more'}</Button>}
  </section>;
}

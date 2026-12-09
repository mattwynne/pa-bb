import React, { useEffect, useId, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { rpcContract, type correspondenceChange } from './contract.ts';
import { correspondenceDate, mailProvider, uniqueConversations, type correspondenceLinks, type projectCorrespondence, type MailStatus } from './core/correspondence.ts';
import { ArchiveMailFinder } from './archive-mail-finder.tsx';
import { importWaitingMessage } from './app.tsx';
import { FoldableSection } from './foldable-section.tsx';
import { FilterControls, FilterOption } from './filter-controls.tsx';

const refreshInterval = 5 * 60_000;
const statuses = {
  unsupported: 'Unread status unavailable for this link',
  account_missing: 'Mailbox unavailable',
  account_mismatch: 'Link is for a different Fastmail account',
  not_found: 'Conversation not found',
  incomplete: 'Mailbox returned incomplete conversation data',
  unavailable: 'Unread status unavailable',
};

type Change = z.infer<typeof correspondenceChange>;
type Row = z.infer<typeof correspondenceLinks>['links'][number] & { returnDate?: string };
const conversationFilters = { active: 'Active', archived: 'Archived' } as const;
type ConversationFilter = keyof typeof conversationFilters;
const dateLabel = (date: string) => new Date(date + 'T00:00:00Z').toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' });
const blocked = {
  not_listed: 'The conversation moved. Refresh email and try again.',
  archived: 'Archived conversations cannot be snoozed.',
  unread: 'Read the unread messages before snoozing this conversation.',
  mail_unavailable: 'The mailbox could not confirm zero unread messages. Refresh email and try again.',
  full: 'Nothing changed: each list keeps at most 40 conversations.',
  date_due: 'Choose a return date after today.',
  conflict: 'The change could not be saved. Refresh email and try again.',
  import_waiting: 'GTD has not finished importing the saved conversations. Try again shortly.',
};
const holdWords: Record<string, string> = {
  conversations_edited: 'The project note in Obsidian has different conversations. GTD shows these and leaves the note alone until one of them is changed to match the other.',
  conversations_invalid: 'The project note in Obsidian has conversation sections GTD cannot keep. GTD shows these and leaves the note alone until the note\'s sections are changed.',
  section_refused: 'Obsidian could not save these conversations in the project note. GTD tries again when the note changes.',
  section_unreadable: 'GTD cannot read the conversation sections of the project note, for example because one has two headings. GTD tries again when the note changes.',
  note_missing: 'The project note is missing in Obsidian. GTD keeps these conversations and adds them to the note if the note returns.',
};

function ConversationRows({ links, mail, busy, onChange }: {
  links: Row[]; mail?: ReadonlyMap<string, MailStatus>; busy?: boolean;
  onChange?: (url: string, change: Change) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState<string>();
  return <ul className="gtd-rows">
    {(mail ? uniqueConversations(links, mail) : links).map(({ title, url, returnDate }) => {
      const provider = mailProvider(url);
      const status = mail?.get(url);
      return <li key={url} className="gtd-correspondence-row">
        {provider ? <a href={url} target="_blank" rel="noopener noreferrer">{title}</a> : <span>{title}</span>}
        {(!provider || mail) && <span className="gtd-correspondence-detail">
          {!provider ? 'Unsupported email link'
            : status?.status === 'ok' ? <>
              {status.unread > 0 && <strong>{status.unread} unread</strong>}
              {status.sender && <span>{status.sender}</span>}
              {status.latestAt && <time dateTime={status.latestAt}>{new Date(status.latestAt).toLocaleDateString()}</time>}
            </> : status ? statuses[status.status] : busy ? 'Checking mail…' : 'Unread status unavailable'}
        </span>}
        {returnDate && <span className="gtd-correspondence-detail">Returns <time dateTime={returnDate}>{dateLabel(returnDate)}</time></span>}
        {onChange && (returnDate || (provider && status?.status === 'ok' && status.unread === 0)) && <div className="gtd-correspondence-controls">
          {provider && (editing === url ? <form aria-label={`Return date for ${title}`} onSubmit={async event => {
            event.preventDefault();
            if (busy) return;
            const date = new FormData(event.currentTarget).get('returnDate');
            if (typeof date === 'string' && await onChange(url, { kind: 'snooze', returnDate: date }))
              setEditing(undefined);
          }}>
            <label>Return date <input type="date" name="returnDate" autoFocus required defaultValue={returnDate}
              min={correspondenceDate(Date.now() + 24 * 60 * 60_000)} /></label>
            <button type="submit" disabled={busy}>{returnDate ? 'Save date' : 'Snooze'}</button>
            <button type="button" onClick={() => setEditing(undefined)}>Cancel</button>
          </form> : <button type="button" aria-label={`${returnDate ? 'Change return date for' : 'Snooze'} ${title}`}
            disabled={busy} onClick={() => setEditing(url)}>{returnDate ? 'Change date' : 'Snooze'}</button>)}
          {returnDate && <button type="button" aria-label={`Unsnooze ${title}`} disabled={busy}
            onClick={() => { void onChange(url, { kind: 'unsnooze' }); }}>Unsnooze</button>}
        </div>}
      </li>;
    })}
  </ul>;
}

export function ProjectCorrespondence({ source, id, revision }: { source: string; id: string; revision: number }) {
  const client = useRpc<typeof rpcContract>();
  const rpc = useRef(client);
  rpc.current = client;
  const filterGroup = useId();
  const [filter, setFilter] = useState<ConversationFilter>('active');
  const [conversations, setConversations] = useState<z.infer<typeof projectCorrespondence>>();
  const [mail, setMail] = useState<Map<string, MailStatus>>(new Map());
  const [readError, setReadError] = useState(false);
  const [waiting, setWaiting] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [snoozedMailIncomplete, setSnoozedMailIncomplete] = useState(false);
  const editing = useRef(false);
  const refresh = useRef<() => void>(() => {});
  useEffect(() => {
    let active = true;
    let pending = false;
    const load = async (explicit = false) => {
      if (pending || editing.current || document.visibilityState === 'hidden') return;
      pending = true;
      setBusy(true);
      try {
        const saved = await rpc.current.call('readCorrespondence', { source, id });
        if (!active) return;
        setReadError(false);
        if ('waiting' in saved) { setWaiting(importWaitingMessage(saved.waiting)); return; }
        setWaiting(undefined);
        setConversations(saved);
        const result = saved.active.links.length || saved.snoozed.links.length ? await rpc.current.call('refreshCorrespondence', { source, id }) : null;
        if (active) {
          setMail(new Map(result?.mail.map(row => [row.url, row.mail])));
          setSnoozedMailIncomplete(result?.snoozedMailIncomplete ?? false);
          if (result) {
            setConversations(result.correspondence);
            if (result.returned.length)
              setFeedback(`${result.returned.length} ${result.returned.length === 1 ? 'conversation returned' : 'conversations returned'} to Active.`);
          }
        }
      } catch {
        if (active) { setReadError(true); setMail(new Map()); }
      } finally {
        pending = false;
        if (active) setBusy(false);
      }
    };
    const onFocus = () => { void load(); };
    refresh.current = () => { void load(true); };
    void load();
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onFocus);
    const interval = window.setInterval(onFocus, refreshInterval);
    return () => {
      active = false;
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onFocus);
      window.clearInterval(interval);
    };
  }, [source, id, revision]);

  const change = async (url: string, edit: Change) => {
    if (editing.current || busy) return false;
    editing.current = true;
    setSaving(true);
    setFeedback('');
    const operationId = crypto.randomUUID();
    let saved = false;
    try {
      const result = await rpc.current.call('changeCorrespondenceSnooze', { source, id, url, change: edit, operationId });
      if (result.state === 'blocked') setFeedback(blocked[result.reason]);
      else {
        saved = true;
        setFeedback(edit.kind === 'snooze' ? `Snoozed until ${dateLabel(edit.returnDate)}.` : 'Conversation returned to Active.');
      }
    } catch { setFeedback('The change could not be saved. Refresh email and try again.'); }
    finally {
      editing.current = false;
      setSaving(false);
      if (saved) refresh.current();
    }
    return saved;
  };

  const attach = async ({ url, title }: { url: string; title: string }) => {
    if (editing.current || busy) return false;
    editing.current = true;
    setSaving(true);
    setFeedback('');
    const operationId = crypto.randomUUID();
    let saved = false;
    try {
      const result = await rpc.current.call('addCorrespondence', { source, id, url, title, operationId });
      if ('code' in result || result.state === 'not_saved') setFeedback(result.nextAction);
      else {
        saved = true;
        if (result.state === 'added') {
          setFilter('active');
          setFeedback('Conversation attached to Active.');
        } else setFeedback(`Conversation is already linked in ${result.status}.`);
      }
    } catch { setFeedback('The conversation could not be attached. Refresh email and try again.'); }
    finally {
      editing.current = false;
      setSaving(false);
      if (saved) refresh.current();
    }
    return saved;
  };

  const selected = conversations?.[filter];
  const refreshButton = (!!conversations?.active.links.length || !!conversations?.snoozed.links.length || readError) &&
    <button type="button" aria-disabled={busy || saving} onClick={() => refresh.current()}>Refresh email</button>;
  return <FoldableSection title="Correspondence" tools={conversations ?
    <FilterControls label="Conversation status" action={refreshButton} active={filter !== 'active'}>
      {(Object.keys(conversationFilters) as ConversationFilter[]).map(value =>
        <FilterOption key={value} type="radio" name={filterGroup} label={conversationFilters[value]}
          checked={filter === value} onChange={() => setFilter(value)} />)}
    </FilterControls> : refreshButton}>
    {readError && <p role="status">Email could not refresh.</p>}
    {waiting && <p role="status">{waiting}</p>}
    {conversations?.notUpdated && <p role="status">{holdWords[conversations.notUpdated.reason] ??
      'The project note in Obsidian does not show these conversations yet. GTD tries again shortly.'}</p>}
    {feedback && <p role="status">{feedback}</p>}
    {!conversations && !readError && !waiting && <p role="status">Loading correspondence…</p>}
    {conversations && selected && <>
      {selected.links.length
        ? <ConversationRows key={filter} links={selected.links} mail={filter === 'active' ? mail : undefined}
          busy={busy || saving} onChange={filter === 'active' ? change : undefined} />
        : <p className="gtd-empty" role="status">No {filter} conversations.</p>}
      {!!conversations.snoozed.links.length && <details className="gtd-correspondence-snoozed">
        <summary>Snoozed conversations ({conversations.snoozed.links.length})</summary>
        {snoozedMailIncomplete && <p role="status">Unread status is unavailable for some snoozed conversations. Their return dates still apply.</p>}
        <ConversationRows links={conversations.snoozed.links} busy={busy || saving} onChange={change} />
      </details>}
      <ArchiveMailFinder attach={attach} busy={busy || saving} />
    </>}
  </FoldableSection>;
}

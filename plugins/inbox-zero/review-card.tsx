import React, { useId, useLayoutEffect, useRef, useState } from 'react';
import { experimental_Icon as Icon, UrlLink } from '@get-bb/plugin-sdk/app';
import Markdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import type { z } from 'zod';
import type { deckRpc, Todo } from './deck-contract.ts';
import { RecordReference } from './record-reference.tsx';
import { shortVancouverDate, shortVancouverTime } from './vancouver.ts';

export type Row = NonNullable<z.output<typeof deckRpc.deckRead.output>['session']>['conversations'][number];
export type Email = z.output<typeof deckRpc.deckEmail.output>;
export const subjectOf = (row: Row) => row.subject || '(No subject)';

function ReceivedDate({ value, full = false }: { value: string; full?: boolean }) {
  const at = Date.parse(value);
  return <time dateTime={value}>{shortVancouverDate(at, full)}
    {full && <> · {shortVancouverTime(at)} Vancouver time</>}</time>;
}
export function RowMetadata({ row }: { row: Row }) {
  const { sender, receivedAt } = { sender: row.mail?.sender ?? row.skim?.sender,
    receivedAt: row.mail?.message.receivedAt ?? row.skim?.receivedAt };
  return <div className="deck-meta">
    {sender && <bdi>{sender}</bdi>}
    {receivedAt && <ReceivedDate value={receivedAt} />}
    <RecordReference main={row.gtd?.project} />
  </div>;
}
export function RowArea({ row }: { row: Row }) {
  return <RecordReference areas={row.gtd?.areas} />;
}

const adviceLinks = (url: string) => /[\x00-\x20\\]/.test(url) ? undefined
  : /^(?:https?:\/\/|\/(?!\/))/i.test(url) ? url : undefined;

export function PlanSteps({ steps }: { steps: string[] }) {
  return steps.length ? <ol className="deck-plan-steps">{steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
    : <p className="deck-muted">No steps proposed.</p>;
}

export function Checklist({ todos }: { todos: Todo[] }) {
  const states = { pending: 'Pending', in_progress: 'In progress', completed: 'Done' };
  return <section className="deck-checklist" aria-label="Proposed plan">
    <h3>Proposed plan</h3>
    <p className="deck-muted">{todos.filter(todo => todo.status === 'completed').length} of {todos.length} done</p>
    {todos.length > 0 ? <ol className="deck-todos">{todos.map(({ content, status }, index) => <li key={index} data-status={status}>
      <Icon name={status === 'completed' ? 'CircleCheck' : 'Circle'} aria-hidden="true" />
      <span className="deck-sr-only">{states[status]} </span><span>{content}</span>
    </li>)}</ol> : <p>No steps proposed.</p>}
  </section>;
}

function ReadEmail({ row, read }: { row: Row; read: (emailId: string) => Promise<Email> }) {
  const pickerId = useId();
  const defaultEmail = row.mail?.message;
  const messages = defaultEmail ? [defaultEmail, ...(row.card?.otherMessages ?? [])] : [];
  const [id, setId] = useState(defaultEmail?.id);
  const [detail, setDetail] = useState<Email>();
  const [failed, setFailed] = useState(false);
  const attempt = useRef(0);
  const selected = messages.find(row => row.id === id);
  const load = (emailId: string) => {
    const token = ++attempt.current;
    setDetail(undefined);
    setFailed(false);
    void read(emailId).then(value => { if (token === attempt.current) setDetail(value); },
      () => { if (token === attempt.current) setFailed(true); });
  };
  if (!selected) return null;
  return <details className="deck-email" onToggle={event => {
    if (event.currentTarget.open && !attempt.current) load(selected.id);
  }}>
    <summary><Icon name="Mail" aria-hidden="true" /> Read email</summary>
    <div className="deck-email-content">
      {messages.length > 1 && <div className="deck-field"><label htmlFor={pickerId}>Reviewed email</label>
        <select id={pickerId} value={selected.id} onChange={event => { setId(event.target.value); load(event.target.value); }}>
          {messages.map(message => <option key={message.id} value={message.id}>
            {message.subject || '(No subject)'} · {shortVancouverDate(Date.parse(message.receivedAt))}
          </option>)}
        </select>
      </div>}
      <div className="deck-email-header">
        {(detail?.sender ?? (selected.id === defaultEmail?.id ? row.mail?.sender : undefined)) &&
          <bdi>{detail?.sender ?? row.mail?.sender}</bdi>}
        <ReceivedDate value={selected.receivedAt} full />
      </div>
      {failed ? <><p role="status">The verified email text is unavailable.</p>
        {selected.id === defaultEmail?.id && row.card?.excerpt && <blockquote>{row.card.excerpt}</blockquote>}
        <button type="button" className="deck-secondary" onClick={() => load(selected.id)}>Retry</button></> :
        detail ? <>
          {detail.text ? <div className="deck-email-body">{detail.text}</div> : <p>Fastmail did not provide a readable body.</p>}
          {detail.partial && <p className="deck-muted">Fastmail provided an excerpt.</p>}
          {Boolean(detail.attachments?.length) && <ul className="deck-attachments" aria-label="Attachments">
            {detail.attachments!.map(({ name }, index) => <li key={index}><Icon name="Paperclip" aria-hidden="true" />{name || 'Unnamed attachment'}</li>)}
          </ul>}
        </> : <p className="deck-muted" role="status">Reading email…</p>}
      <UrlLink href={selected.url} target="_blank" rel="noreferrer">Open original in Fastmail</UrlLink>
    </div>
  </details>;
}

export function ReviewDialog({ row, stage, busy, error, close, approve, refresh, open, read, dialog }: {
  row: Row; stage: string; busy: boolean; error: string;
  close: () => void; approve: (fingerprint: string, archive: boolean) => void; refresh: () => void; open: () => void;
  read: (emailId: string) => Promise<Email>; dialog: React.RefObject<HTMLDialogElement | null>;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    title.current?.focus();
    return () => { if (node?.open) node.close(); };
  }, [dialog]);
  useLayoutEffect(() => { title.current?.focus(); }, [row.conversationId]);
  const { card } = row;
  const archive = Boolean(card?.archive);
  const token = card?.plan.state === 'available' ? card.plan.fingerprints[archive ? 'archive' : 'keep'] : undefined;
  const refreshing = row.refresh?.status === 'working';
  return <dialog ref={dialog} className="deck-modal" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <header className="deck-modal-head">
      <div>
        <RowArea row={row} />
        <h2 id={titleId} ref={title} tabIndex={-1}><bdi>{subjectOf(row)}</bdi></h2>
        <RowMetadata row={row} />
      </div>
      <div className="deck-modal-tools"><span className="deck-badge">{stage}</span>
        <button type="button" className="deck-secondary" aria-label="Close email details" aria-disabled={busy}
          onClick={() => { if (!busy) close(); }}><Icon name="X" aria-hidden="true" /></button>
      </div>
    </header>
    <div className="deck-modal-content">
      {row.notice && <p className="deck-notice" role="status">{row.notice}</p>}
      {row.refresh?.status === 'failed' && <p className="deck-error" role="alert">{row.refresh.message}</p>}
      {error && <p className="deck-error" role="alert">{error}</p>}
      {card && <>
        <div className="deck-markdown deck-advice">
          <Markdown skipHtml disallowedElements={['img', 'input', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']} unwrapDisallowed
            remarkPlugins={[remarkGfm, remarkBreaks]} urlTransform={adviceLinks} components={{ a: ({ href, children }) =>
              href ? <UrlLink href={href}>{children}</UrlLink> : <>{children}</> }}>{card.brief}</Markdown>
        </div>
        <ReadEmail key={row.revision} row={row} read={read} />
        {card.plan.state === 'available' ? <Checklist todos={[...card.plan.todos,
          ...(archive ? [{ content: row.emailCount === 1 ? 'Archive the email from this mailbox' :
            `Archive all ${row.emailCount} reviewed emails from this mailbox`, status: 'pending' as const }] : [])]} /> :
          <p className="deck-error" role="status">Plan unavailable. Check Checklist in the BB conversation.</p>}
      </>}
      {!card && <p role="status">This plan is being updated. Review it again when it is ready.</p>}
    </div>
    <footer className="deck-modal-actions deck-controls">
      {row.threadId && <button type="button" disabled={busy} onClick={open}>Open thread</button>}
      {card && <button type="button" disabled={busy || refreshing}
        onClick={refresh}>{refreshing ? 'Refreshing context…' : 'Refresh context'}</button>}
      <div className="deck-controls deck-decision-actions">
        <button type="button" aria-disabled={busy} onClick={() => { if (!busy) close(); }}>Review later</button>
        <button type="button" className="deck-primary" aria-disabled={busy || refreshing || Boolean(row.refresh) || !token}
          onClick={() => { if (!busy && !row.refresh && token) approve(token, archive); }}>Approve plan</button>
      </div>
    </footer>
  </dialog>;
}

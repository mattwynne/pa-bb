import React, { useState } from 'react';
import { ThreadChat, UrlLink } from '@get-bb/plugin-sdk/app';
import Markdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import type { z } from 'zod';
import type { deckRpc } from './deck-contract.ts';
import { shortVancouverDate, shortVancouverTime } from './vancouver.ts';

export type Row = NonNullable<z.output<typeof deckRpc.deckRead.output>['session']>['conversations'][number];
type Card = NonNullable<Row['card']>;

function ReceivedDate({ receivedAt }: { receivedAt: string }) {
  const at = Date.parse(receivedAt);
  return <div className="deck-received">
    <span className="deck-muted">Received</span>{' '}
    <time dateTime={receivedAt}>
      <strong>{shortVancouverDate(at, true)}</strong>{' '}
      <span className="deck-muted">· {shortVancouverTime(at)} Vancouver time</span>
    </time>
  </div>;
}

const adviceLinks = (url: string) => /[\x00-\x20\\]/.test(url) ? undefined
  : /^(?:https?:\/\/|\/(?!\/))/i.test(url) ? url : undefined;


export function PlanSteps({ steps }: { steps: string[] }) {
  return steps.length ? <ol className="deck-plan-steps">{steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
    : <p className="deck-muted">No steps proposed.</p>;
}

export function ReviewCard({ row, busy, approve, skip, refresh, open }: {
  row: Row & { card: Card; mail: NonNullable<Row['mail']> };
  busy: boolean;
  approve: (fingerprint: string, archive: boolean) => void;
  skip: () => void;
  refresh: () => void;
  open: () => void;
}) {
  const { card, mail } = row;
  const [choice, setChoice] = useState<boolean>();
  const archive = choice ?? card.archive;
  const refreshing = row.refresh?.status === 'working';
  const disabled = busy || refreshing;
  const token = card.plan.state === 'available' ? card.plan.fingerprints[archive ? 'archive' : 'keep'] : undefined;
  return <>
    <div className="deck-markdown deck-advice">
      <Markdown skipHtml disallowedElements={['img', 'input']} remarkPlugins={[remarkGfm, remarkBreaks]}
        urlTransform={adviceLinks} components={{ a: ({ href, children }) => href
          ? <UrlLink href={href}>{children}</UrlLink> : <>{children}</> }}>
        {card.brief}
      </Markdown>
    </div>
    <div className="deck-email">
      <div className="deck-email-header">
        {mail.sender && <bdi>{mail.sender}</bdi>}
        <ReceivedDate receivedAt={mail.message.receivedAt} />
      </div>
      {card.excerpt && <blockquote className="deck-excerpt">{card.excerpt}</blockquote>}
      <UrlLink href={mail.message.url} target="_blank" rel="noreferrer">Open original in Fastmail</UrlLink>
      {Boolean(card.otherMessages?.length) && <details className="deck-other-emails" open={row.covered ? true : undefined}>
        <summary>Other reviewed emails ({card.otherMessages!.length})</summary>
        <ul>{card.otherMessages!.map(message => <li key={message.id}>
          <UrlLink href={message.url} target="_blank" rel="noreferrer"><bdi>{message.subject || '(No subject)'}</bdi></UrlLink>
          <ReceivedDate receivedAt={message.receivedAt} />
        </li>)}</ul>
      </details>}
    </div>
    <div className="deck-checklist">
      {card.plan.state === 'available' ? <PlanSteps steps={card.plan.todos.map(step => step.content)} /> :
        <p className="deck-error" role="status">Plan unavailable. Check Checklist in the BB conversation.</p>}
      {row.refresh?.status === 'failed' && <p className="deck-error" role="alert">{row.refresh.message}</p>}
      <label className="deck-archive-choice"><input type="checkbox" checked={archive} disabled={disabled}
        onChange={event => setChoice(event.target.checked)} /> {row.covered ? 'Archive all reviewed emails after the plan is complete' : 'Archive after the plan is complete'}</label>
      <div className="deck-controls">
        <button className="deck-primary" disabled={disabled || row.refresh?.status === 'failed' || !token} onClick={() => { if (token) approve(token, archive); }}>Approve</button>
        <button disabled={disabled} onClick={skip}>Skip</button>
        <button aria-disabled={disabled} onClick={() => { if (!disabled) refresh(); }}>
          {refreshing ? 'Refreshing context…' : 'Refresh context'}
        </button>
        {row.threadId && <button disabled={busy} onClick={open}>Open thread</button>}
      </div>
    </div>
  </>;
}

export function ConversationChat({ threadId }: { threadId: string }) {
  return <details className="deck-thread">
    <summary>Ask or change something</summary>
    <p className="deck-muted deck-small">Ask questions or ask to add or split a related conversation here. Approve the exact plan in chat or on the board.</p>
    <UrlLink href={'/threads/' + encodeURIComponent(threadId)}>Open in BB</UrlLink>
    <ThreadChat threadId={threadId} variant="compact" layout="document" />
  </details>;
}

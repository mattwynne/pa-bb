import React, { useId, useState } from 'react';
import {
  experimental_describePromptMention, experimental_PromptMentionIcon as PromptMentionIcon,
  ThreadChat, UrlLink,
} from '@get-bb/plugin-sdk/app';
import Markdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import type { z } from 'zod';
import { ActionText } from 'bb-plugin-gtd/action-text';
import type { ActionDisplay, deckRpc, gtdTarget } from './deck-contract.ts';
import { shortVancouverDate, shortVancouverTime } from './vancouver.ts';

export type Row = NonNullable<z.output<typeof deckRpc.deckRead.output>['session']>['conversations'][number];
type Card = NonNullable<Row['card']>;
type Item = Card['items'][number];

function GtdMention({ target }: { target: z.infer<typeof gtdTarget> }) {
  const mention = { kind: 'plugin' as const, pluginId: 'gtd', provider: target.kind,
    id: target.href.split('/').at(-1)!, label: target.title, icon: target.kind === 'area' ? 'Layers' : 'ListTodo' };
  const display = experimental_describePromptMention(mention);
  return <UrlLink href={target.href} className={display.className + ' deck-mention'}
    title={target.kind === 'area' ? 'GTD Area' : 'GTD project'}>
    <PromptMentionIcon mention={mention} className="deck-mention-icon" />
    <span>{target.title}</span>
  </UrlLink>;
}

function Sender({ mail, sender }: { mail: NonNullable<Row['mail']>; sender: Card['sender'] }) {
  const [brokenAvatar, setBrokenAvatar] = useState(false);
  const address = mail.sender;
  const name = sender?.name;
  if (!address) return null;
  const initials = (name ?? address.split('@')[0]).trim().split(/[\s._-]+/u).slice(0, 2)
    .map(part => Array.from(part)[0] ?? '').join('').toLocaleUpperCase();
  return <div className="deck-sender">
    <span className="deck-avatar" aria-hidden="true">
      {sender?.avatar && !brokenAvatar ? <img src={sender.avatar} alt="" onError={() => setBrokenAvatar(true)} /> : initials}
    </span>
    <span>{name && <strong>{name}</strong>}<span className={name ? 'deck-muted' : undefined}>{address}</span></span>
  </div>;
}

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

/** Sender, the agent's quote of the relevant lines, and the original. Review does not read the body itself. */
function Email({ mail, sender, excerpt, otherMessages }: { mail: NonNullable<Row['mail']>; sender?: Card['sender'];
  excerpt?: string; otherMessages?: Card['otherMessages'] }) {
  return <div className="deck-email">
    <div className="deck-email-header">
      <Sender mail={mail} sender={sender} />
      <ReceivedDate receivedAt={mail.message.receivedAt} />
    </div>
    {excerpt && <div className="deck-email-quote">
      <h3>Email excerpt</h3>
      <blockquote className="deck-excerpt">{excerpt}</blockquote>
    </div>}
    <UrlLink href={mail.message.url} target="_blank" rel="noreferrer">Open original in Fastmail</UrlLink>
    {otherMessages && otherMessages.length > 0 && <details className="deck-other-emails">
      <summary>Other reviewed emails ({otherMessages.length})</summary>
      <ul>{otherMessages.map(message => <li key={message.id}>
        <bdi>{message.subject || '(No subject)'}</bdi>
        <ReceivedDate receivedAt={message.receivedAt} />
      </li>)}</ul>
    </details>}
  </div>;
}

const adviceLinks = (url: string) => /[\x00-\x20\\]/.test(url) ? undefined
  : /^(?:https?:\/\/|\/(?!\/))/i.test(url) ? url : undefined;

function AgentAdvice({ card }: { card: Card }) {
  const heading = useId();
  return <section className="deck-advice" aria-labelledby={heading}>
    <h3 id={heading}>Agent advice</h3>
    <div className="deck-markdown">
      <Markdown skipHtml disallowedElements={['img', 'input']} remarkPlugins={[remarkGfm, remarkBreaks]}
        urlTransform={adviceLinks} components={{ a: ({ href, children }) => href
          ? <UrlLink href={href}>{children}</UrlLink> : <>{children}</> }}>
        {card.context}
      </Markdown>
    </div>
    {(card.area || card.project) && <div className="deck-mentions" aria-label="GTD" role="group">
      {card.area && <GtdMention target={card.area} />}
      {card.project && <GtdMention target={card.project} />}
    </div>}
  </section>;
}

function ChecklistRow({ item, checked, disabled, onChange }: { item: Item; checked: boolean; disabled: boolean; onChange: () => void }) {
  const id = useId();
  const checkbox = <input id={id} type="checkbox" checked={checked} disabled={disabled} onChange={onChange}
    aria-labelledby={id + '-label'} aria-describedby={id + '-details'} />;
  if (item.action) return <div className="deck-check">
    {checkbox}
    <div className="deck-check-content">
      <label id={id + '-label'} htmlFor={id}><strong>{item.label}</strong></label>
      <div id={id + '-details'} className="deck-check-details">
        <ActionDetails action={item.action} />
        {item.archiveAfterGtd === 'accepted' && <small>Archive after GTD accepts</small>}
        {item.problem && <small className="deck-problem">{item.problem}</small>}
      </div>
    </div>
  </div>;
  return <label className="deck-check">
    {checkbox}
    <span><strong id={id + '-label'}>{item.label}</strong>
      <span id={id + '-details'} className="deck-check-details">
        <span>{item.detail}</span>
        {item.draftEnvelope && <span className="deck-draft-envelope">
          <span><strong>Mode</strong> <span>Reply with explicit Cc</span></span>
          <span><strong>From</strong> <bdi>{item.draftEnvelope.from}</bdi></span>
          <span><strong>To</strong> <bdi>{item.draftEnvelope.to.join(', ')}</bdi></span>
          <span><strong>Cc</strong> <bdi>{item.draftEnvelope.cc.join(', ')}</bdi></span>
        </span>}
        {item.problem && <small className="deck-problem">{item.problem}</small>}
      </span>
    </span>
  </label>;
}

/** The GTD action as GTD shows it, then where it goes and when it is due. */
function ActionDetails({ action }: { action: ActionDisplay }) {
  return <>
    <ActionText className="deck-action-text" text={action.text} contextColors={action.contextColors} people={action.people} />
    <span className="deck-action-where">
      <span>In</span> <GtdMention target={action.target} />
      {action.newProject && <span>(or {action.newProject} if created)</span>}
      {action.due && <span className="deck-action-due">Due {action.due}</span>}
    </span>
  </>;
}

export function applyLabel(count: number, emails: number) {
  const archive = emails === 1 ? 'archive' : 'archive ' + emails + ' emails';
  if (!count) return archive[0].toUpperCase() + archive.slice(1);
  return 'Apply ' + count + ' ' + (count === 1 ? 'item' : 'items') + ' and ' + archive;
}

export function ReviewCard({ row, selected, select, busy, apply, skip, refresh }: {
  row: Row & { mail: NonNullable<Row['mail']>; card: Card; revision: string };
  selected: string[]; select: (ids: string[]) => void; busy: boolean;
  apply: (includeEventSourceLink: boolean) => void; skip: () => void; refresh: () => void;
}) {
  const { card } = row;
  const [linkRevision, setLinkRevision] = useState<string>();
  const linkDetails = useId();
  const byType = new Map(card.items.map(item => [item.type, item]));
  const isOn = (item: Item) => selected.includes(item.id);
  const toggle = (item: Item) => {
    if (item.type === 'event') setLinkRevision(undefined);
    // Clearing a row also clears the rows that depend on it.
    select(isOn(item) ? selected.filter(id => id !== item.id && card.items.find(other => other.id === id)?.requires !== item.type)
      : [...selected, item.id]);
  };
  const event = byType.get('event');
  const includeLink = Boolean(event?.available && isOn(event) && event.eventSource?.status === 'available' && linkRevision === row.revision);
  const hold = card.items.some(item => item.blocksArchive && isOn(item));
  const draft = card.items.find(item => item.preview && isOn(item));
  const refreshing = row.refresh?.status === 'working';
  const refreshDisabled = busy || refreshing;
  const approvalDisabled = busy || Boolean(row.refresh);
  const missingRequired = card.items.some(item => item.required && (!item.available || !isOn(item)));
  const replies = [
    ...(card.replies?.sent ?? []).map(message => ({ message, label: 'Sent reply' })),
    ...(card.replies?.drafts ?? []).map(message => ({ message, label: 'Existing draft' })),
  ];
  return <>
    <Email mail={row.mail} sender={card.sender} excerpt={card.excerpt} otherMessages={card.otherMessages} />
    <AgentAdvice card={card} />
    {replies.length > 0 && <ul aria-label="Related Fastmail replies and drafts">
      {replies.map(({ message, label }) => <li key={message.id}>
        <UrlLink href={message.url} target="_blank" rel="noreferrer">{label}: <bdi>{message.subject || '(No subject)'}</bdi></UrlLink>
      </li>)}
    </ul>}
    <div className="deck-checklist">
      {card.items.length > 0 && <fieldset disabled={approvalDisabled}>
        <legend className="deck-legend">Checklist</legend>
        {card.items.map(item => {
          const needs = item.requires ? byType.get(item.requires as Item['type']) : undefined;
          const source = item.eventSource;
          return <React.Fragment key={item.id}>
            <ChecklistRow item={item} checked={isOn(item)} onChange={() => toggle(item)}
              disabled={!item.available || Boolean(needs && !isOn(needs))} />
            {source?.status === 'available' && <label className="deck-check deck-event-source">
              <input type="checkbox" checked={includeLink} disabled={!item.available || !isOn(item)} aria-describedby={linkDetails}
                onChange={change => setLinkRevision(change.target.checked ? row.revision : undefined)} />
              <span><strong>Include a link to the ticket email</strong>
                <span className="deck-check-details" id={linkDetails}>
                  <span><bdi>{source.subject}</bdi> · {shortVancouverDate(Date.parse(source.receivedAt), true)} · {shortVancouverTime(Date.parse(source.receivedAt))}</span>
                  <span>Anyone who can see the event details, including guests, can see this link.</span>
                </span>
              </span>
            </label>}
            {source?.status === 'unavailable' && <p className="deck-muted deck-small deck-event-source">{source.reason}</p>}
          </React.Fragment>;
        })}
      </fieldset>}
      {draft?.preview && <details>
        <summary>Preview reply draft</summary>
        <blockquote className="deck-draft">{draft.preview}</blockquote>
      </details>}
      {row.refresh?.status === 'failed' && <p className="deck-error" role="alert">{row.refresh.message}</p>}
      <div className="deck-controls">
        <button className="deck-primary" disabled={approvalDisabled || missingRequired} onClick={() => apply(includeLink)}>{hold ? 'Apply selected items' : applyLabel(selected.length, row.emailCount)}</button>
        <button disabled={busy || refreshing} onClick={skip}>Skip</button>
        {row.threadId && <button aria-disabled={refreshDisabled} onClick={() => { if (!refreshDisabled) refresh(); }}>
          {refreshing ? 'Refreshing context…' : 'Refresh context'}
        </button>}
      </div>
      <p className="deck-muted deck-small">{missingRequired ? 'Select the previously approved project link to continue.'
        : hold ? 'Review holds the archive until follow-up is complete.' : 'Review runs the checked items, then archives the reviewed mail.'} Skip moves this email to the end.</p>
    </div>
  </>;
}

export function ConversationChat({ threadId }: { threadId: string }) {
  return <details className="deck-thread">
    <summary>Ask or change something</summary>
    <p className="deck-muted deck-small">Questions and changes go to this email’s conversation. Approve changes in the checklist.</p>
    <UrlLink href={'/threads/' + encodeURIComponent(threadId)}>Open in BB</UrlLink>
    <ThreadChat threadId={threadId} variant="compact" layout="document" />
  </details>;
}

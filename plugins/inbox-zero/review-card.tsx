import React, { useId, useState } from 'react';
import {
  experimental_describePromptMention, experimental_PromptMentionIcon as PromptMentionIcon,
  Markdown, UrlLink,
} from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { ChoiceId, deckRpc, gtdTarget, proposal } from './deck-contract.ts';
import { unavailableBodyDetail } from './deck-contract.ts';

type Row = NonNullable<z.output<typeof deckRpc.deckRead.output>['session']>['rows'][number];
type Proposal = z.infer<typeof proposal>;
type Submit = z.input<typeof deckRpc.deckSubmit.input>;
export type Choice = Submit extends infer T ? T extends Submit ? Omit<T, 'sessionId' | 'conversationId' | 'requestId'> : never : never;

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

function Sender({ mail, sender }: { mail: NonNullable<Row['mail']>; sender: Proposal['sender'] }) {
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

function Email({ mail, sender }: { mail: NonNullable<Row['mail']>; sender: Proposal['sender'] }) {
  return <>
    <Sender mail={mail} sender={sender} />
    {mail.message.partial && <p className="deck-muted">Partial email excerpt. Open the original for the full message.</p>}
    {mail.bodyUnavailable && <p className="deck-muted">{unavailableBodyDetail[mail.bodyUnavailable]}</p>}
    {mail.message.excerpt && <blockquote>{mail.message.excerpt}</blockquote>}
    <div className="deck-mail-links">
      <UrlLink href={mail.message.url} target="_blank" rel="noreferrer">Open original in Fastmail</UrlLink>
      {mail.total > 1 && <details>
        <summary>{mail.total} messages in this conversation</summary>
        {mail.incomplete && <p className="deck-muted">Some messages are available in Fastmail.</p>}
        <ul className="deck-thread-context">
          {mail.context.map(message => <li key={message.id}>
            <UrlLink href={message.url} target="_blank" rel="noreferrer">{message.subject || '(No subject)'}</UrlLink>
            {message.partial && <p className="deck-muted">Partial email excerpt</p>}
            {message.excerpt && <p>{message.excerpt}</p>}
          </li>)}
        </ul>
      </details>}
    </div>
  </>;
}

function ChecklistItem({ checked, disabled, fixed, onChange, label, children }: {
  checked: boolean; disabled?: boolean; fixed?: boolean; onChange?: () => void; label: string; children: React.ReactNode;
}) {
  const id = useId();
  return <label className="deck-check">
    <input type="checkbox" checked={checked} disabled={disabled} onChange={onChange}
      aria-disabled={fixed || undefined} readOnly={fixed} onClick={fixed ? event => event.preventDefault() : undefined}
      aria-labelledby={id + '-label'} aria-describedby={id + '-details'} />
    <span><strong id={id + '-label'}>{label}</strong><span id={id + '-details'} className="deck-check-details">{children}</span></span>
  </label>;
}

export function ReviewCard({ row, proposal, selected, select, busy, send }: {
  row: Row & { mail: NonNullable<Row['mail']>; approvalRevision: string };
  proposal: Proposal; selected: ChoiceId[]; select: (choices: ChoiceId[]) => void;
  busy: boolean; send: (choice: Choice) => Promise<boolean>;
}) {
  const { area, project, action, create, draft, sender } = proposal;
  const checked = (id: ChoiceId) => selected.includes(id);
  const toggle = (id: ChoiceId) => select(checked(id)
    ? selected.filter(choice => choice !== id && (id !== 'action' || choice !== 'draft'))
    : [...selected, id]);
  const { approvalRevision, reviewedEmailCount = 1 } = row;
  const contactAddress = row.contactAvailable ? row.mail.sender : undefined;
  const actionOn = checked('action');
  const projectOn = checked('project');
  const draftOn = checked('draft');
  const contactOn = checked('contact');
  const destination = action && (projectOn ? create?.title : proposal[action.destination]?.title);
  const verbs = ['create project', 'add action', 'save draft', 'add contact', 'archive'];
  const included = [projectOn, actionOn, draftOn, contactOn, true];
  const label = new Intl.ListFormat('en', { type: 'conjunction' }).format(verbs.filter((_, index) => included[index]));
  const primary = label[0].toUpperCase() + label.slice(1);
  return <>
    <Email mail={row.mail} sender={sender} />
    {(area || project) && <div className="deck-mentions" aria-label="GTD" role="group">
      {area && <GtdMention target={area} />}
      {project && <GtdMention target={project} />}
    </div>}
    <Markdown className="deck-markdown" content={proposal.context} />
    <div className="deck-checklist">
      <fieldset disabled={busy} aria-label="Review checklist">
        {contactAddress && <ChecklistItem label={sender?.name ? 'Add ' + sender.name + ' to Fastmail Contacts' : 'Add sender to Fastmail Contacts'}
          checked={contactOn} onChange={() => toggle('contact')}>
          <span>{contactAddress}</span>
          <small>Saves this address as a regular contact. Future mail from it can bypass Screener under your Fastmail rules.</small>
        </ChecklistItem>}
        {create && <ChecklistItem label="Create a GTD project" checked={projectOn} onChange={() => toggle('project')}>
          <span>{create.title}</span><small>Area {area?.title}</small>
        </ChecklistItem>}
        {action && <ChecklistItem label="Add a GTD action" checked={actionOn} onChange={() => toggle('action')}>
          <span>{action.title}</span>
          <small>In {destination}{action.context && ' · Context ' + action.context}{action.due && ' · Due ' + action.due}</small>
        </ChecklistItem>}
        {draft && <ChecklistItem label="Save a reply draft" checked={draftOn} onChange={() => toggle('draft')} disabled={!actionOn}>
          <span>{draft.title}</span><small>{actionOn ? 'Fastmail Drafts · Sets the GTD action to In progress' : 'Select the GTD action to add a draft'}</small>
        </ChecklistItem>}
        <ChecklistItem label={reviewedEmailCount === 1 ? 'Archive reviewed email' : 'Archive reviewed emails'} checked fixed>
          <small>Required final step when you apply this checklist.</small>
        </ChecklistItem>
      </fieldset>
      {draft && draftOn && <details>
        <summary>Preview reply draft</summary>
        <blockquote className="deck-draft">{draft.body}</blockquote>
      </details>}
      <button className="deck-primary deck-archive" disabled={busy}
        onClick={() => void send({ kind: 'checklist', approvalRevision, selected })}>{primary}</button>
      {proposal.options.length > 0 &&
        <div className="deck-options" role="group" aria-label="Separate decisions">{proposal.options.map((option, index) => <button key={index} disabled={busy}
          onClick={() => void send({ kind: 'option', option: index, approvalRevision })}>{option.label}</button>)}</div>
      }
    </div>
  </>;
}

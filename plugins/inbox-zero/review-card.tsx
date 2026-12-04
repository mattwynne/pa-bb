import React, { useId, useState } from 'react';
import {
  experimental_describePromptMention, experimental_Icon as Icon, experimental_PromptMentionIcon as PromptMentionIcon,
  experimental_VoiceInputTextarea as VoiceInputTextarea, Markdown, UrlLink,
} from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { ChoiceId, deckRpc, gtdTarget, proposal } from './deck-contract.ts';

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
    {mail.message.excerpt && <blockquote>{mail.message.excerpt}</blockquote>}
    <div className="deck-mail-links">
      <UrlLink href={mail.message.url} target="_blank" rel="noreferrer">Open original in Fastmail</UrlLink>
      {mail.total > 1 && <details>
        <summary>{mail.total} messages in this conversation</summary>
        {mail.incomplete && <p className="deck-muted">Some messages are available in Fastmail.</p>}
        <ul className="deck-thread-context">
          {mail.context.map(message => <li key={message.id}>
            <UrlLink href={message.url} target="_blank" rel="noreferrer">{message.subject || '(No subject)'}</UrlLink>
            {message.excerpt && <p>{message.excerpt}</p>}
          </li>)}
        </ul>
      </details>}
    </div>
  </>;
}

function ChecklistItem({ checked, disabled, onChange, label, children }: {
  checked: boolean; disabled?: boolean; onChange: () => void; label: string; children: React.ReactNode;
}) {
  return <label className="deck-check">
    <input type="checkbox" checked={checked} disabled={disabled} onChange={onChange} />
    <span><strong>{label}</strong><span className="deck-check-details">{children}</span></span>
  </label>;
}

function ChatAboutThis({ pending, reply, disabled, send }: {
  pending: boolean; reply?: string; disabled: boolean; send: (value: string) => Promise<boolean>;
}) {
  const field = useId();
  const [text, setText] = useState('');
  const [dictating, setDictating] = useState(false);
  const canSend = !disabled && !pending && !dictating && text.trim().length > 0 && text.length <= 6000;
  async function submit() {
    if (canSend && await send(text.trim())) setText('');
  }
  return <form className="deck-chat" onSubmit={event => { event.preventDefault(); void submit(); }}>
    <label htmlFor={field}>Chat about this</label>
    <div className="deck-chat-input">
      <VoiceInputTextarea id={field} rows={1} value={text} maxLength={6000}
        onValueChange={setText} onVoiceInputActiveChange={setDictating}
        disabled={pending} placeholder="Ask, change, or approve the actions"
        onKeyDown={event => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          void submit();
        }} />
      <button className="deck-primary deck-chat-send" type="submit" disabled={!canSend} aria-label="Send" title="Send">
        <Icon name="CornerDownLeft" aria-hidden="true" />
      </button>
    </div>
    <div role="status" className="deck-chat-reply">
      {pending ? 'Waiting for a reply…' : reply && <Markdown className="deck-markdown" content={reply} />}
    </div>
  </form>;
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
  const { approvalRevision } = row;
  const actionOn = checked('action');
  const projectOn = checked('project');
  const draftOn = checked('draft');
  const disabled = busy || Boolean(row.chat?.pending);
  const destination = action && (projectOn ? create?.title : proposal[action.destination]?.title);
  const verbs = ['create project', 'add action', 'save draft', 'archive'];
  const included = [projectOn, actionOn, draftOn, true];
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
      {(create || action || draft) && <fieldset disabled={disabled} aria-label="Actions">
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
      </fieldset>}
      {draft && draftOn && <details>
        <summary>Preview reply draft</summary>
        <blockquote className="deck-draft">{draft.body}</blockquote>
      </details>}
      <button className="deck-primary deck-archive" disabled={disabled}
        onClick={() => void send({ kind: 'checklist', approvalRevision, selected })}>{primary}</button>
      {proposal.options.length > 0 && <details>
        <summary>Other choices</summary>
        <div className="deck-options">{proposal.options.map((option, index) => <button key={index} disabled={disabled}
          onClick={() => void send({ kind: 'option', option: index, approvalRevision })}>{option.label}</button>)}</div>
      </details>}
    </div>
    <ChatAboutThis pending={Boolean(row.chat?.pending)} reply={row.chat?.text} disabled={busy}
      send={text => send({ kind: 'chat', approvalRevision, selected, text })} />
  </>;
}

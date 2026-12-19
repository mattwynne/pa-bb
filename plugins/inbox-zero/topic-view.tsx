import React, { useId, useState } from 'react';
import { experimental_Icon as Icon, UrlLink } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { deckRpc } from './deck-contract.ts';
import { type Row } from './review-state.ts';
import { shortVancouverTime, vancouverDate } from './vancouver.ts';

type Session = NonNullable<z.output<typeof deckRpc.deckRead.output>['session']>;
type Topic = NonNullable<Row['topics']>[number];
type Association = z.output<typeof deckRpc.deckAssociations.output>[number];

function associationUrl(association: Association) {
  const bytes = new TextEncoder().encode(JSON.stringify([association.source, association.id]));
  const record = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  return `/plugins/gtd/${association.kind === 'project' ? 'projects' : 'areas'}/${record}`;
}
const associationStatus = (topic?: Topic) => topic?.associationState === 'removed' ? 'Association removed' :
  topic?.associationState === 'uncaptured' ? 'Uncaptured Topic' : 'GTD match unresolved';
const mailDate = (time: string) => new Intl.DateTimeFormat('en-CA', { month: 'short', day: 'numeric',
  timeZone: 'UTC' }).format(new Date(vancouverDate(Date.parse(time)) + 'T12:00:00Z'));

export function MailboxTrend({ observations, open }: { observations: Session['observations']; open: () => void }) {
  const id = useId();
  const last = observations?.at(-1);
  const today = last && observations?.filter(sample => vancouverDate(sample.at) === vancouverDate(last.at));
  const first = today?.[0];
  const change = first && last && first !== last ? last.total - first.total : undefined;
  const [expanded, setExpanded] = useState(() => {
    try { return sessionStorage.getItem('inbox-zero:trend') === 'open'; } catch { return false; }
  });
  const highest = Math.max(1, ...today?.map(sample => sample.total) ?? []);
  const width = Math.max(1, (last?.at ?? 0) - (first?.at ?? 0));
  const line = today?.map((sample, index) => {
    const continuous = index > 0 && sample.at - today[index - 1].at < 15 * 60_000;
    return (continuous ? 'L' : 'M') + (100 * (sample.at - first!.at) / width) + ',' + (27 - 24 * sample.total / highest);
  }).join(' ');
  const points = today?.map(sample => ({ x: 100 * (sample.at - first!.at) / width, y: 27 - 24 * sample.total / highest }));
  return <div className="topic-trend">
    <div className="topic-bar">
      <button type="button" className="topic-flow-toggle" aria-controls={id} aria-expanded={expanded} onClick={() => {
        setExpanded(!expanded);
        try { sessionStorage.setItem('inbox-zero:trend', expanded ? 'closed' : 'open'); } catch { /* Storage can be disabled. */ }
      }}>
        <Icon name={expanded ? 'ChevronUp' : 'ChevronDown'} aria-hidden="true" />
        <Icon name="Activity" aria-hidden="true" />
        {last ? <><strong>{last.total}</strong> {last.total === 1 ? 'email' : 'emails'}
          {change !== undefined && <span className="deck-muted"> · {change > 0 ? '+' : ''}{change} since {shortVancouverTime(first!.at)}</span>}</>
          : <span className="deck-muted">Mailbox count pending</span>}
      </button>
      {last && <small className="deck-muted topic-observed">Observed {mailDate(new Date(last.at).toISOString())} · {shortVancouverTime(last.at)} Vancouver time</small>}
      {!expanded && today && today.length > 1 && <svg className="topic-trend-mini" viewBox="0 0 100 30" aria-hidden="true">
        <path d={line} fill="none" stroke="currentColor" strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
      </svg>}
      <button type="button" className="deck-secondary" onPointerDown={event => event.preventDefault()} onClick={open}>Mail flow</button>
    </div>
    {expanded && <div id={id} className="topic-trend-chart">
      {today?.length ? <svg viewBox="0 0 100 30" preserveAspectRatio="none" role="img" aria-label="Observed Mailbox email counts, with gaps where observations are missing">
        <path d={line} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
        {points?.map((point, index) => <circle key={index} cx={point.x} cy={point.y} r=".45" fill="currentColor" />)}
      </svg> : null}
      <p className="deck-muted">{today && today.length > 1 ? `Observed ${shortVancouverTime(first!.at)} to ${shortVancouverTime(last!.at)} Vancouver time` :
        'More Mailbox observations are needed for a trend.'}</p>
    </div>}
  </div>;
}

export function TopicContext({ row, topics, load, associate, correct, whyOpen, remember }: {
  row: Row; topics: Topic[]; whyOpen?: boolean; remember?: (open: boolean) => void;
  load: () => Promise<Association[]>;
  associate: (topic: Topic, target: Association | null) => Promise<boolean>;
  correct: (membership: NonNullable<Row['topicMemberships']>[number], topicIds: string[], newTitle?: string) => Promise<boolean>;
}) {
  const topic = row.topics?.[0];
  const [choices, setChoices] = useState<Association[]>();
  const [loading, setLoading] = useState(false);
  const [choice, setChoice] = useState('');
  const [removing, setRemoving] = useState(false);
  const [editing, setEditing] = useState<string>();
  const [title, setTitle] = useState('');
  const [checked, setChecked] = useState<string[]>([]);
  const association = topic?.association;
  const reference = association && associationUrl(association);
  return <div className="topic-context">
    {topic && <div className="topic-bar topic-association">
      <span><Icon name="ListChecks" aria-hidden="true" />
        {association ? <><span className="deck-muted">{association.kind === 'project' ? 'Project' : 'Area'} </span>
          {reference ? <UrlLink href={reference}>{association.title}</UrlLink> : <strong>{association.title}</strong>}</> :
          associationStatus(topic)}
      </span>
      <button type="button" disabled={loading} aria-expanded={Boolean(choices)} onClick={async () => {
        if (choices) { setChoices(undefined); return; }
        setLoading(true);
        try { setChoices(await load()); } finally { setLoading(false); }
      }}>{loading ? 'Checking GTD…' : 'Change'}</button>
      {association && <button type="button" onClick={() => setRemoving(!removing)}>Remove</button>}
    </div>}
    {topic?.areaContext && !association && <p className="deck-muted">Area context · {topic.areaContext}</p>}
    {topic && removing && <div className="topic-bar">
      <span>Remove the Association for {topic.title}?</span>
      <button className="deck-secondary" type="button" onClick={async () => { if (await associate(topic, null)) setRemoving(false); }}>Remove Association</button>
      <button type="button" onClick={() => setRemoving(false)}>Cancel</button>
    </div>}
    {topic && choices && <form className="deck-controls" onSubmit={async event => {
      event.preventDefault();
      if (choices[Number(choice)] && await associate(topic, choices[Number(choice)])) setChoices(undefined);
    }}>
      <label>Project or Area<select required value={choice} onChange={event => setChoice(event.target.value)}>
        <option value="">Choose a Project or Area</option>
        {choices.map((item, index) => <option key={item.kind + item.id} value={index}>
          {item.kind === 'project' ? 'Project' : 'Area'} · {item.title}
        </option>)}
      </select></label>
      <button type="submit" className="deck-secondary" disabled={!choice}>Save Association</button>
      <button type="button" onClick={() => setChoices(undefined)}>Cancel</button>
    </form>}
    <details open={whyOpen} onToggle={event => remember?.(event.currentTarget.open)}>
      <summary>Why?</summary>
      {row.reason && <p>{row.reason}</p>}
      {row.screening && <dl className="topic-findings">
        <dt>Handling now</dt><dd>{row.screening.handling}</dd>
        <dt>Future routing</dt><dd>{row.screening.routing}</dd>
        <dt>Responsible</dt><dd>{row.screening.responsible}</dd>
        <dt>Remaining work</dt><dd>{row.screening.remaining}</dd>
      </dl>}
      {row.evidence && row.evidence.length > 0 && <ul className="topic-originals" aria-label="Supporting evidence">
        {row.evidence.map(message => <li key={message.id}><UrlLink href={message.url} target="_blank" rel="noreferrer">{message.subject || '(No subject)'}</UrlLink></li>)}
      </ul>}
      {row.topicMemberships?.map(membership => <div key={membership.conversationId} className="topic-membership">
        <div className="topic-bar">
          <span>{row.originals?.find(original => original.conversationId === membership.conversationId)?.messages[0]?.subject || 'Conversation'}</span>
          <button type="button" className="deck-secondary" onClick={() => {
            setEditing(membership.conversationId); setChecked(membership.topics.map(item => item.id)); setTitle('');
          }}>Correct Topics</button>
        </div>
        {editing === membership.conversationId && <form onSubmit={async event => {
          event.preventDefault();
          if (await correct(membership, checked, title.trim() || undefined)) setEditing(undefined);
        }}>
          <fieldset><legend>Topics this Conversation concerns</legend>
            {topics.map(item => <label key={item.id}><input type="checkbox" checked={checked.includes(item.id)}
              onChange={event => setChecked(event.target.checked ? [...checked, item.id] : checked.filter(id => id !== item.id))} /> {item.title}</label>)}
          </fieldset>
          <label>New Topic <input value={title} maxLength={400} onChange={event => setTitle(event.target.value)} /></label>
          <div className="deck-controls"><button type="submit" className="deck-secondary">Save Topics</button>
            <button type="button" onClick={() => setEditing(undefined)}>Cancel</button></div>
        </form>}
      </div>)}
    </details>
  </div>;
}

export function TopicEmails({ row, emailId, back, open, read }: {
  row: Row;
  emailId?: string;
  back: () => void;
  open: (id: string) => void;
  read: (id: string) => Promise<z.output<typeof deckRpc.deckEmail.output>>;
}) {
  const mail = row.mail?.message;
  const groups = row.originals?.length ? row.originals : mail ? [{ conversationId: row.conversationId,
    messages: [mail, ...(row.card?.otherMessages ?? [])] }] : [];
  const messages = groups.flatMap(group => group.messages);
  const selected = messages.find(message => message.id === emailId);
  const [result, setResult] = React.useState<z.output<typeof deckRpc.deckEmail.output>>();
  const [failed, setFailed] = React.useState(false);
  const heading = React.useRef<HTMLHeadingElement>(null);
  const list = React.useRef<HTMLDivElement>(null);
  const saved = React.useRef<string | undefined>(undefined);
  React.useLayoutEffect(() => {
    if (!emailId && saved.current) {
      const button = list.current?.querySelector<HTMLButtonElement>('[data-email="' + CSS.escape(saved.current) + '"]');
      (button ?? heading.current)?.focus();
      return;
    }
    heading.current?.focus();
  }, [emailId]);
  React.useEffect(() => {
    if (!emailId || !selected) return;
    setFailed(false);
    let active = true;
    saved.current = emailId;
    read(emailId).then(data => { if (active) { setResult(data); setFailed(false); } },
      () => { if (active) { setResult(undefined); setFailed(true); } });
    return () => { active = false; };
  }, [emailId, row.revision]);
  const detail = result?.id === emailId ? result : undefined;
  const association = row.topics?.[0]?.association;
  const disposition = (id: string) => row.held?.some(mail => mail.emailId === id) ? 'Held for another Plan' :
    row.archiveScope?.some(mail => mail.id === id) ? 'In archive scope' : '';
  const previous = selected && messages[messages.indexOf(selected) - 1];
  const next = selected && messages[messages.indexOf(selected) + 1];
  return <section className="topic-email-page" onKeyDown={event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !['j', 'k'].includes(event.key)) return;
    const direction = event.key === 'j' ? 1 : -1;
    const buttons = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('button[data-email]') ?? []);
    const from = buttons.findIndex(button => button === document.activeElement);
    if (selected) {
      const next = messages[messages.indexOf(selected) + direction];
      if (next) open(next.id);
    } else buttons[Math.min(buttons.length - 1, Math.max(0, from + direction))]?.focus();
  }}>
    <div className="topic-bar topic-focus-nav">
      <button type="button" onClick={back}><Icon name="ChevronLeft" aria-hidden="true" />{emailId ? 'Emails' : 'Back to Plan'}</button>
      <span className="deck-muted">{row.topics?.[0]?.title ?? row.subject}</span>
    </div>
    <div className="topic-bar topic-board-header">
      <h2 ref={heading} tabIndex={-1}>{selected ? selected.subject || '(No subject)' : `${messages.length} ${messages.length === 1 ? 'email' : 'emails'}`}</h2>
      <span className="deck-muted">{association ?
        <UrlLink href={associationUrl(association)}>{association.kind === 'project' ? 'Project' : 'Area'} · {association.title}</UrlLink> :
        associationStatus(row.topics?.[0])}</span>
    </div>
    {emailId ? selected ? <article className="topic-original-message">
      {detail?.sender && <p><bdi>{detail.sender}</bdi></p>}
      <time dateTime={selected.receivedAt}>{mailDate(selected.receivedAt)} · {shortVancouverTime(Date.parse(selected.receivedAt))} Vancouver time</time>
      {disposition(selected.id) && <p className="deck-muted">{disposition(selected.id)}</p>}
      {detail ? <>
        <p className="deck-email-body">{detail.text || 'Fastmail did not provide a readable body.'}</p>
        {detail.partial && <p className="deck-muted">Fastmail provided an excerpt.</p>}
        {detail.attachments?.map(({ name }, index) => <p key={index}>{name || 'Unnamed attachment'}</p>)}
      </> : <p role="status">{failed ? 'The verified message text is unavailable. Return to the Plan for its current status.' : 'Reading email…'}</p>}
      <UrlLink href={selected.url} target="_blank" rel="noreferrer">Open original in Fastmail</UrlLink>
      {messages.length > 1 && <div className="topic-bar">
        <button type="button" className="deck-secondary" disabled={!previous} onClick={() => previous && open(previous.id)}>Previous email</button>
        <button type="button" className="deck-secondary" disabled={!next} onClick={() => next && open(next.id)}>Next email</button>
      </div>}
    </article> : <p role="status">This email is no longer covered by the Plan.</p> :
      <div ref={list}>{groups.map(group => <section key={group.conversationId} className="topic-conversation">
        {groups.length > 1 && group.messages.length > 1 && <h3>{group.messages[0]?.subject || 'Conversation'}</h3>}
        <ul className="deck-results">{group.messages.map(message => <li key={message.id}>
          <button type="button" className="topic-message-link" data-email={message.id} onClick={() => open(message.id)}>
            <Icon name="Mail" aria-hidden="true" /><strong>{message.subject || '(No subject)'}</strong>
            <time dateTime={message.receivedAt}>{mailDate(message.receivedAt)} · {shortVancouverTime(Date.parse(message.receivedAt))}</time>
            <Icon name="ChevronRight" aria-hidden="true" />
          </button>
          {(message.sender ?? (message.id === row.mail?.message.id ? row.mail.sender : undefined)) &&
            <small className="deck-muted">{message.sender ?? row.mail?.sender}</small>}
          {disposition(message.id) && <small className="deck-muted">{disposition(message.id)}</small>}
        </li>)}</ul>
      </section>)}</div>}
    {messages.length > 1 && <p className="deck-muted deck-small">Use J and K to move between emails.</p>}
  </section>;
}

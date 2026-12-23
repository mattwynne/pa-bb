import React, { useId, useState } from 'react';
import { experimental_Icon as Icon, UrlLink } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { deckRpc } from './deck-contract.ts';
import { FolderReading } from './mailbox-list.tsx';
import { readFailure, reviewNotices, type Row } from './review-state.ts';
import { shortVancouverDate, shortVancouverTime, vancouverDate, vancouverTime } from './vancouver.ts';

type Session = NonNullable<z.output<typeof deckRpc.deckRead.output>['session']>;
type Topic = NonNullable<Row['topics']>[number];
type Options = z.output<typeof deckRpc.deckAssociationOptions.output>;
type Association = z.output<typeof deckRpc.deckAssociations.output>[number];

function associationUrl(association: Association) {
  const bytes = new TextEncoder().encode(JSON.stringify([association.source, association.id]));
  const record = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
  return `/plugins/gtd/${association.kind === 'project' ? 'projects' : 'areas'}/${record}`;
}
export function associationStatus(topic?: Topic) {
  switch (topic?.associationState) {
    case 'removed': return 'Association removed';
    case 'uncaptured': return 'Uncaptured Topic';
    case 'ambiguous': return 'Possible GTD matches';
    case 'unavailable': return 'GTD unavailable';
    default: return 'No clear GTD match';
  }
}
export function MailboxTrend({ session, open }: { session: Session; open: () => void }) {
  const { folderCount } = session;
  const samples = session.observations ?? [];
  const observations = folderCount && samples.at(-1)?.at !== folderCount.at ? [...samples, folderCount] : samples;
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
  const segments: { x: number; y: number }[][] = [];
  today?.forEach((sample, index) => {
    if (!index || sample.at - today[index - 1].at >= 15 * 60_000) segments.push([]);
    segments.at(-1)!.push({ x: 100 * (sample.at - first!.at) / width, y: 27 - 24 * sample.total / highest });
  });
  const series = segments.map((points, index) => {
    const line = points.map(({ x, y }, i) => (i ? 'L' : 'M') + x + ',' + y).join(' ');
    const end = points.at(-1)!;
    return <g key={index}>
      {expanded && <path d={line + ' V30 H' + points[0].x + ' Z'} fill="currentColor" opacity=".08" />}
      <path d={line} fill="none" stroke="currentColor" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
      {(points.length === 1 || index === segments.length - 1) &&
        <circle cx={end.x} cy={end.y} r={expanded ? .85 : 2} fill="currentColor" />}
    </g>;
  });
  return <div className="topic-trend">
    <button type="button" className="topic-flow-toggle" aria-controls={id} aria-expanded={expanded} onClick={() => {
      setExpanded(!expanded);
      try { sessionStorage.setItem('inbox-zero:trend', expanded ? 'closed' : 'open'); } catch { /* Optional preference. */ }
    }}>
      <FolderReading reading={folderCount} />
      {change !== undefined && <span className="topic-delta" data-falling={change < 0}>
        {change < 0 ? '↓ ' : change > 0 ? '↑ ' : ''}{Math.abs(change)} since {vancouverTime(first!.at).slice(-5)}
      </span>}
      {!expanded && today && today.length > 1 && <svg className="topic-trend-mini" viewBox="0 0 100 30" aria-hidden="true">
        {series}
      </svg>}
      <Icon name={expanded ? 'ChevronUp' : 'ChevronDown'} aria-hidden="true" />
    </button>
    <div id={id} hidden={!expanded} className="topic-trend-chart">
      {today && today.length > 1 ? <svg viewBox="0 0 100 30" preserveAspectRatio="none" role="img" aria-label="Observed Mailbox email counts, with gaps where observations are missing">
        {series}
      </svg> : <p>More observations are needed for a trend.</p>}
      <div className="topic-bar">
        {last && <small className="deck-muted">Observed {shortVancouverDate(last.at)} · {first && first !== last && shortVancouverTime(first.at) + ' to '}{shortVancouverTime(last.at)} Vancouver time</small>}
        <button type="button" className="deck-secondary" onPointerDown={event => event.preventDefault()} onClick={open}>Mail flow</button>
      </div>
    </div>
  </div>;
}

export function TopicContext({ part, busy, error, row, topics, load, associate, recheck, correct, whyOpen, remember }: {
  busy: boolean; error: string; part: 'project' | 'why'; row: Row; topics: Topic[]; whyOpen?: boolean; remember?: (open: boolean) => void;
  load: (topic: Topic) => Promise<Options | undefined>;
  associate: (topic: Topic, target: Association | null) => Promise<boolean>;
  recheck: (topic: Topic) => Promise<boolean>;
  correct: (membership: NonNullable<Row['topicMemberships']>[number], topicIds: string[], newTitle?: string) => Promise<boolean>;
}) {
  const topic = row.topics?.[0];
  const [showWhy, setShowWhy] = useState(Boolean(whyOpen));
  const [options, setOptions] = useState<Options>();
  const choices = options?.choices;
  const suggestions = options?.shortlist ?? [];
  const labels = new Map<string, number>();
  for (const item of choices ?? []) {
    const key = item.kind + item.title;
    labels.set(key, (labels.get(key) ?? 0) + 1);
  }
  const label = (item: Association) => {
    const duplicate = (labels.get(item.kind + item.title) ?? 0) > 1;
    return (item.kind === 'project' ? 'Project' : 'Area') + ' · ' + item.title + (duplicate ? ' · ' + item.id : '');
  };
  const [loading, setLoading] = useState(false);
  const [choice, setChoice] = useState('');
  const [removing, setRemoving] = useState(false);
  const [opened, setOpened] = useState<Topic>();
  const stale = opened && (opened.id !== topic?.id || opened.revision !== topic.revision);
  const [editing, setEditing] = useState<NonNullable<Row['topicMemberships']>[number]>();
  const [title, setTitle] = useState('');
  const [checked, setChecked] = useState<string[]>([]);
  const association = topic?.association;
  const reference = association && associationUrl(association);
  const dialog = React.useRef<HTMLDialogElement>(null);
  const trigger = React.useRef<HTMLButtonElement>(null);
  const close = () => dialog.current?.close();
  React.useLayoutEffect(() => {
    if (dialog.current?.open && options && !loading)
      dialog.current.querySelector<HTMLElement>('.topic-suggestions button, select')?.focus();
  }, [options, loading]);
  if (part === 'project') return <div className="topic-context">
    <button className="topic-association" ref={trigger} type="button" disabled={!topic} aria-haspopup="dialog"
      aria-label={'Change Project or Area · ' + (association?.title ?? associationStatus(topic))}
      onClick={async () => {
        if (!topic || loading) return;
        setOpened(topic);
        dialog.current?.showModal();
        setLoading(true);
        setOptions(undefined);
        setRemoving(false);
        try {
          const result = await load(topic);
          if (!result) return;
          const items = result.choices;
          const current = items.findIndex(item => item.kind === association?.kind && item.source === association.source && item.id === association.id);
          setChoice(current === -1 ? '' : String(current));
          setOptions(result);
        } finally { setLoading(false); }
      }}>
      <Icon name="ListTodo" aria-hidden="true" />
      <span>{association ? <><span className="deck-muted">{association.kind === 'project' ? 'Project' : 'Area'} </span>
        <strong>{association.title}</strong></> : associationStatus(topic)}</span>
      {topic && <Icon name="ChevronRight" aria-hidden="true" />}
    </button>
    {topic?.areaContext && !association && <p className="deck-muted">Area context · {topic.areaContext}</p>}
    {topic && <dialog ref={dialog} className="topic-picker" aria-label="Change Project or Area"
      onKeyDown={event => event.stopPropagation()}
      onClose={() => trigger.current?.focus({ preventScroll: true })}>
      <h3>{topic.title}</h3>
      {error && <p role="alert" className="deck-error">{error}</p>}
      {association && reference && <UrlLink href={reference}>Open {association.title} in GTD</UrlLink>}
      {stale ? <p role="alert">The topic changed. Close and reopen the picker to review the current association.</p> : removing ? <>
        <p>Remove the association with {association?.title}?</p>
        <button className="deck-secondary" type="button" disabled={busy} onClick={async () => { if (opened && await associate(opened, null)) close(); }}>Remove Association</button>
      </> : loading ? <p role="status">Checking GTD…</p> : <>
        {options?.unavailable && <p role="status">Couldn’t verify all GTD matches. Try again later.</p>}
        {suggestions.length > 0 && <section className="topic-suggestions" aria-label="Possible matches">
          <p>Choose a match to save it for this Topic.</p>
          {suggestions.map(({ target, reason }) => <button type="button" key={JSON.stringify(target)} disabled={busy}
            onClick={async () => { if (opened && await associate(opened, target)) close(); }}>
            <strong>{label(target)}</strong>
            <span className="deck-muted">{reason}</span>
          </button>)}
        </section>}
        {choices?.length ? <form onSubmit={async event => {
          event.preventDefault();
          if (choice && opened && await associate(opened, choices[Number(choice)])) close();
        }}>
          <label>{suggestions.length ? 'All Projects and Areas' : 'Project or Area'}<select required value={choice} onChange={event => setChoice(event.target.value)}>
            <option value="">Choose a Project or Area</option>
            {choices.map((item, index) => <option key={index} value={index}>
              {label(item)}
            </option>)}
          </select></label>
          <button type="submit" className="deck-secondary" disabled={!choice || busy}>Save Association</button>
        </form> : !error && !options?.unavailable && <p role="status">No verified projects or areas available.</p>}
        {association && <button type="button" onClick={() => setRemoving(true)}>Remove</button>}
        {!association && opened && opened.associationState !== 'removed' &&
          <button type="button" disabled={busy} onClick={async () => { if (await recheck(opened)) close(); }}>Recheck match</button>}
      </>}
      <button type="button" onClick={close}>Cancel</button>
    </dialog>}
  </div>;
  return <div className="topic-context">
    <details open={showWhy}>
      <summary onClick={event => {
        // Persist before an immediate keyboard navigation can unmount this disclosure.
        event.preventDefault();
        setShowWhy(!showWhy);
        remember?.(!showWhy);
      }}>Why?</summary>
      {row.reason && <p>{row.reason}</p>}
      {row.screening && <details><summary>Screening details</summary><dl className="topic-findings">
        <dt>Handling now</dt><dd>{row.screening.handling}</dd>
        <dt>Future routing</dt><dd>{row.screening.routing}</dd>
        <dt>Responsible</dt><dd>{row.screening.responsible}</dd>
        <dt>Remaining work</dt><dd>{row.screening.remaining}</dd>
      </dl></details>}
      {row.evidence && row.evidence.length > 0 && <ul className="topic-originals" aria-label="Supporting evidence">
        {row.evidence.map(message => <li key={message.id}><UrlLink href={message.url} target="_blank" rel="noreferrer">{message.subject || '(No subject)'}</UrlLink></li>)}
      </ul>}
      {row.topicMemberships?.map(membership => <div key={membership.conversationId} className="topic-membership">
        <div className="topic-bar">
          <span>{row.originals?.find(original => original.conversationId === membership.conversationId)?.messages[0]?.subject || 'Conversation'}</span>
          <button type="button" className="deck-secondary" onClick={() => {
            setEditing(membership); setChecked(membership.topics.map(item => item.id)); setTitle('');
          }}>Correct Topics</button>
        </div>
        {editing?.conversationId === membership.conversationId && editing.revision !== membership.revision &&
          <p role="alert">The grouping changed. Choose Correct Topics again to review it.</p>}
        {editing?.conversationId === membership.conversationId && editing.revision === membership.revision && <form onSubmit={async event => {
          event.preventDefault();
          if (await correct(editing, checked, title.trim() || undefined)) setEditing(undefined);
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

type Detail = z.output<typeof deckRpc.deckEmail.output>;
export function TopicEmails({ picker, row, emailId, back, open, read, folder, holding, checkFailed }: {
  picker: React.ReactNode; row: Row; checkFailed: boolean; folder: string; holding: (ids: string[]) => string;
  emailId?: string;
  back: (direct?: boolean) => void;
  open: (id: string) => void;
  read: (id: string) => Promise<Detail>;
}) {
  const messages = row.originals?.flatMap(group => group.messages) ?? [];
  const index = messages.findIndex(message => message.id === emailId);
  const selected = messages[index];
  const [result, setResult] = React.useState<Detail>();
  const [failure, setFailure] = React.useState<ReturnType<typeof readFailure>>();
  const [attempt, setAttempt] = useState(0);
  const [previews, setPreviews] = useState<Record<string, Pick<Detail, 'text' | 'sender'>>>({});
  const heading = React.useRef<HTMLHeadingElement>(null);
  const list = React.useRef<HTMLDivElement>(null);
  const saved = React.useRef<string | undefined>(undefined);
  const unverified = checkFailed || Boolean(row.freshness);
  const available = Boolean(row.card && row.revision && !row.refresh && !unverified);
  React.useLayoutEffect(() => {
    if (!emailId && saved.current) {
      const button = list.current?.querySelector<HTMLButtonElement>('[data-email="' + CSS.escape(saved.current) + '"]');
      (button ?? heading.current)?.focus();
      return;
    }
    heading.current?.focus({ preventScroll: true });
    heading.current?.closest('.deck')?.scrollTo(0, 0);
  }, [emailId]);
  const previewRevision = React.useRef(row.revision);
  React.useLayoutEffect(() => {
    let active = true;
    const reuse = available && previewRevision.current === row.revision;
    if (!reuse) setPreviews({});
    previewRevision.current = row.revision;
    setResult(undefined);
    setFailure(undefined);
    if (!available) return;
    if (emailId && selected) {
      saved.current = emailId;
      read(emailId).then(data => { if (active) setResult(data); },
        error => { if (active) setFailure(readFailure(error)); });
    } else if (!emailId) {
      // Only on Read emails. Bound provider reads, keep excerpts in memory for this revision, and reverify on open.
      void (async () => {
        for (const { id } of messages.slice(0, 5)) {
          if (!active) break;
          if (reuse && previews[id]) continue;
          try {
            const detail = await read(id);
            if (active && detail.id === id) setPreviews(previous => ({ ...previous,
              [id]: { text: detail.text.slice(0, 180), sender: detail.sender } }));
          } catch { break; }
        }
      })();
    }
    return () => { active = false; };
  }, [emailId, row.revision, available, row.freshness, attempt]);
  const association = row.topics?.[0]?.association;
  const disposition = (id: string) => {
    if (!available) return '';
    const held = row.held?.find(mail => mail.emailId === id);
    return held ? 'Stays in ' + folder + ' for ' + holding(held.plans) :
      row.archiveScope?.some(mail => mail.id === id) ? 'Archive from ' + (row.archiveRemovals?.find(removal => removal.emailId === id)?.folders.join(', ') || folder) + ' after the steps succeed' : '';
  };
  const topic = row.topics?.[0]?.title ?? row.subject;
  const date = (value: string) => <time className="deck-muted" dateTime={value}>
    {shortVancouverDate(Date.parse(value))} · {shortVancouverTime(Date.parse(value))}{emailId && ' Vancouver time'}
  </time>;
  return <section className="topic-email-page" onKeyDown={event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !['j', 'k'].includes(event.key)) return;
    const direction = event.key === 'j' ? 1 : -1;
    const buttons = Array.from(list.current?.querySelectorAll<HTMLButtonElement>('button[data-email]') ?? []);
    const from = buttons.findIndex(button => button === document.activeElement);
    if (selected) {
      const next = messages[index + direction];
      if (available && next) open(next.id);
    } else buttons[Math.min(buttons.length - 1, Math.max(0, from + direction))]?.focus();
  }}>
    <div className="topic-bar topic-focus-nav">
      <button type="button" onClick={() => back(true)} aria-label={'Back to thread · ' + topic}>
        <Icon name="ChevronLeft" aria-hidden="true" /> Back to thread
      </button>
      {emailId && <button type="button" onClick={() => back()}>Emails</button>}
    </div>
    {selected && available && <div className="topic-bar topic-reader-nav">
      <span>{index + 1} of {messages.length}</span>
      <button type="button" aria-label="Previous email" disabled={!index} onClick={() => open(messages[index - 1].id)}><Icon name="ChevronUp" aria-hidden="true" /></button>
      <button type="button" aria-label="Next email" disabled={!messages[index + 1]} onClick={() => open(messages[index + 1].id)}><Icon name="ChevronDown" aria-hidden="true" /></button>
    </div>}
    <div className="topic-bar topic-board-header">
      <h2 ref={heading} tabIndex={-1}>{selected ? selected.subject || '(No subject)' : `${messages.length} ${messages.length === 1 ? 'email' : 'emails'}`}</h2>
      {!emailId ? picker : <span className="deck-muted">{association ?
        <UrlLink href={associationUrl(association)}>{association.kind === 'project' ? 'Project' : 'Area'} · {association.title}</UrlLink> :
        associationStatus(row.topics?.[0])}</span>}
    </div>
    {unverified ? <div role="status">Couldn’t verify the messages in Fastmail.
      <button className="deck-secondary" type="button" onClick={() => back(true)}>Return to thread to check again</button>
    </div> : !available ? <p role="status">{reviewNotices(row)[0] ?? 'This email is no longer available here. Return to the thread.'}</p> :
      emailId ? selected ? <article className="topic-original-message">
        <div className="topic-label">
          <strong>{result?.sender ?? selected.sender}</strong>
          {date(selected.receivedAt)}
          <small>{disposition(selected.id)}</small>
        </div>
        {result ? <>
          <p className="deck-email-body">{result.text || 'Fastmail did not provide a readable body.'}</p>
          {result.partial && <p className="deck-muted">Fastmail provided an excerpt.</p>}
          {result.attachments?.map(({ name }, index) => <p key={index}>{name || 'Unnamed attachment'}</p>)}
        </> : <div role="status">{failure?.message ?? 'Reading email…'}
          {failure?.retry && <button type="button" className="deck-secondary" onClick={() => { heading.current?.focus(); setAttempt(value => value + 1); }}>Retry</button>}
        </div>}
        <UrlLink href={selected.url} target="_blank" rel="noreferrer">Open original in Fastmail</UrlLink>
      </article> : <p role="status">This email is no longer covered by the Plan.</p> :
      <div ref={list}><ul className="deck-results topic-messages">{messages.map(message => {
        const preview = previews[message.id];
        const sender = preview?.sender ?? message.sender ?? (message.id === row.mail?.message.id ? row.mail.sender : undefined);
        const group = row.originals?.find(group => group.messages[0]?.id === message.id);
        return <li key={message.id}>
          {row.originals && row.originals.length > 1 && group && row.originals.some(item => item.messages.length > 1) &&
            <h3 className="topic-divider">Conversation · {group.messages.length} {group.messages.length === 1 ? 'email' : 'emails'}</h3>}
          <button type="button" className="topic-message-link" data-email={message.id} onClick={() => open(message.id)}>
            <span className="topic-avatar" aria-hidden="true">{sender?.[0]?.toUpperCase() ?? <Icon name="Mail" />}</span>
            <span className="topic-label">
              <span className="topic-bar"><strong>{sender ?? 'Sender unavailable'}</strong>{date(message.receivedAt)}</span>
              <span>{message.subject || '(No subject)'}</span>
              {preview?.text && <span className="topic-snippet deck-muted">{preview.text}</span>}
              <small>{disposition(message.id)}</small>
            </span>
          </button>
        </li>;
      })}</ul></div>}
    {available && messages.length > 1 && <p className="deck-muted topic-keys">Use J and K to move between emails.</p>}
  </section>;
}

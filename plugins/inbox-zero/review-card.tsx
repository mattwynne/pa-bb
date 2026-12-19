import React, { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { experimental_Icon as Icon, UrlLink } from '@get-bb/plugin-sdk/app';
import Markdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import type { z } from 'zod';
import type { deckRpc, Todo } from './deck-contract.ts';
import { RecordReference } from './record-reference.tsx';
import { approvalFor, readFailure, reviewNotices, type Row } from './review-state.ts';
import { shortVancouverDate, shortVancouverTime } from './vancouver.ts';

export { approvalFor, type Row };
export type Email = z.output<typeof deckRpc.deckEmail.output>;
type PlanChange = z.input<typeof deckRpc.deckRevisePlan.input>['change'];
export type ReviewPosition = { conversationId: string; scrollTop: number; emailOpen: boolean; emailId?: string;
  focusThread?: boolean; focusEmail?: boolean; draft?: Draft; whyOpen?: boolean; earlierOpen?: boolean };
export const subjectOf = (row: Row) => row.subject || '(No subject)';

function archiveStep(row: Row) {
  if (row.archiveScope && row.archiveScope.length !== row.emailCount) return `Archive ${row.archiveScope.length} reviewed emails`;
  return row.emailCount === 1 ? 'Archive the email from this mailbox' :
    `Archive all ${row.emailCount} reviewed emails from this mailbox`;
}

export function planPreview(row: Row) {
  const { card } = row;
  if (!card || card.plan.state === 'unavailable') return 'Plan unavailable';
  return (card.plan.todos.find(todo => todo.status !== 'completed') ?? card.plan.todos[0])?.content ??
    (card.archive ? archiveStep(row) : 'Shared email stays in the Mailbox');
}

function fitVisualViewport(dialog: HTMLDialogElement) {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const update = () => {
    // Like BB's shell, let the browser handle pinch zoom.
    if (viewport.scale === 1) {
      dialog.style.setProperty('--deck-viewport-top', `${viewport.offsetTop}px`);
      dialog.style.setProperty('--deck-viewport-height', `${viewport.height}px`);
    } else {
      dialog.style.removeProperty('--deck-viewport-top');
      dialog.style.removeProperty('--deck-viewport-height');
    }
  };
  update();
  viewport.addEventListener('resize', update);
  viewport.addEventListener('scroll', update);
  return () => {
    viewport.removeEventListener('resize', update);
    viewport.removeEventListener('scroll', update);
  };
}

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

function StepMarker({ status }: { status: Todo['status'] }) {
  const states = { pending: 'Pending', in_progress: 'In progress', completed: 'Done' };
  return <><Icon className="deck-step-marker" name={status === 'completed' ? 'CircleCheck' : 'Circle'} aria-hidden="true" />
    <span className="deck-sr-only">{states[status]} </span></>;
}

type Draft = { index: number; fingerprint: string; value: string; original: string; origin: 'step' | 'pencil' };

function StepEditor({ draft, busy, stale = false, invalid, change, finish }: {
  draft: Draft; busy: boolean; stale?: boolean; invalid?: boolean;
  change: (value: string) => void; finish: (save: boolean, keyboard: boolean) => void;
}) {
  const input = useRef<HTMLTextAreaElement>(null);
  const errorId = useId();
  useLayoutEffect(() => {
    if (!stale) {
      input.current?.focus({ preventScroll: true });
      input.current?.select();
    }
  }, [stale]);
  return <div className="deck-step-editor">
    <div className="deck-step-field" data-value={draft.value}>
      <textarea ref={input} rows={1} maxLength={300} value={draft.value} readOnly={busy || stale}
        aria-label={stale ? 'Unsaved step text' : `Edit step ${draft.index + 1}`}
        aria-invalid={invalid || undefined} aria-describedby={invalid ? errorId : undefined}
        onChange={e => change(e.currentTarget.value)}
        onBlur={() => { if (!stale) finish(true, false); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || !['Enter', 'Escape'].includes(e.key)) return;
          e.preventDefault();
          e.stopPropagation();
          if (e.key === 'Escape' || !stale) finish(e.key === 'Enter', true);
        }} />
    </div>
    {invalid && <p className="deck-error" id={errorId} role="alert">Step cannot be empty.</p>}
  </div>;
}

function ReadEmail({ row, read, position, restoreScroll }: {
  row: Row; read: (emailId: string) => Promise<Email>;
  position: React.RefObject<ReviewPosition>; restoreScroll: () => void;
}) {
  const pickerId = useId();
  const defaultEmail = row.mail?.message;
  const messages = defaultEmail ? [defaultEmail, ...(row.card?.otherMessages ?? [])] : [];
  const [id, setId] = useState(() => messages.find(message => message.id === position.current.emailId)?.id ?? defaultEmail?.id);
  const [initiallyOpen] = useState(() => position.current.emailOpen);
  const [detail, setDetail] = useState<Email>();
  const [failed, setFailed] = useState<ReturnType<typeof readFailure>>();
  const attempt = useRef(0);
  const selected = messages.find(row => row.id === id);
  const load = (emailId: string) => {
    const token = ++attempt.current;
    setDetail(undefined);
    setFailed(undefined);
    void read(emailId).then(value => { if (token === attempt.current) setDetail(value); },
      error => { if (token === attempt.current) setFailed(readFailure(error)); });
  };
  useLayoutEffect(() => {
    if (detail || failed) restoreScroll();
  }, [detail, failed, restoreScroll]);
  if (!selected) return null;
  return <details className="deck-email" open={initiallyOpen} onToggle={event => {
    const open = event.currentTarget.open;
    position.current.emailOpen = open;
    if (open && !attempt.current) load(selected.id);
  }}>
    <summary><Icon name="Mail" aria-hidden="true" /><span>{row.originals?.length && messages.length > 1 ? `Read ${messages.length} emails` : 'Read email'}</span>
      <Icon name="ChevronRight" className="deck-email-chevron" aria-hidden="true" /></summary>
    <div className="deck-email-content">
      {messages.length > 1 && <div className="deck-field"><label htmlFor={pickerId}>Reviewed email</label>
        <select id={pickerId} value={selected.id} onChange={event => {
          position.current.emailId = event.target.value;
          setId(event.target.value);
          load(event.target.value);
        }}>
          {row.originals?.length ? row.originals.map(group =>
            <optgroup key={group.conversationId} label={group.messages[0]?.subject || 'Conversation'}>
              {group.messages.map(message => <option key={message.id} value={message.id}>
                {message.subject || '(No subject)'} · {shortVancouverDate(Date.parse(message.receivedAt))}
              </option>)}
            </optgroup>) : messages.map(message => <option key={message.id} value={message.id}>
              {message.subject || '(No subject)'} · {shortVancouverDate(Date.parse(message.receivedAt))}
            </option>)}
        </select>
      </div>}
      <div className="deck-email-header">
        {(detail?.sender ?? (selected.id === defaultEmail?.id ? row.mail?.sender : undefined)) &&
          <bdi>{detail?.sender ?? row.mail?.sender}</bdi>}
        <ReceivedDate value={selected.receivedAt} full />
      </div>
      {failed ? <><p role="status">{failed.message}</p>
        {selected.id === defaultEmail?.id && row.card?.excerpt && <blockquote>{row.card.excerpt}</blockquote>}
        {failed.retry && <button type="button" className="deck-secondary" onClick={() => load(selected.id)}>Retry</button>}</> :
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

export function ReviewDialog({ row, stage, busy, checking = false, approved, entering, resume, error, close, approve, revise, refresh, open, read, dialog, focused, context, progress, later, mailFlow, emails, remember, related, folder, trend, topicUrl }: {
  focused?: boolean; context?: (position: ReviewPosition, update: (whyOpen: boolean) => void) => React.ReactNode; progress?: React.ReactNode; folder?: string;
  topicUrl?: string;
  trend?: (open: () => void) => React.ReactNode;
  later?: () => void; related?: React.ReactNode; remember?: (position: ReviewPosition) => void;
  emails?: (position: ReviewPosition) => void; mailFlow?: (position: ReviewPosition) => void;
  row: Row; stage: string; busy: boolean; checking?: boolean; approved: boolean; entering: boolean; resume?: ReviewPosition; error: string;
  close: () => void; approve: (fingerprint: string, archive: boolean) => void; refresh: () => void;
  revise: (fingerprint: string, change: PlanChange) => Promise<boolean>;
  open: (position: ReviewPosition) => void;
  read: (emailId: string) => Promise<Email>; dialog: React.RefObject<HTMLDialogElement | null>;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const emailButton = useRef<HTMLButtonElement>(null);
  const threadButton = useRef<HTMLButtonElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const checklist = useRef<HTMLElement>(null);
  const [draft, updateDraft] = useState<Draft | undefined>(resume?.draft);
  const setDraft = (value: Draft | undefined) => {
    updateDraft(value);
    position.current.draft = value;
    remember?.({ ...position.current, scrollTop: scroller.current?.scrollTop ?? 0 });
  };
  const [invalid, setInvalid] = useState(false);
  const [stepStatus, setStepStatus] = useState('');
  const [focusStep, setFocusStep] = useState<string>();
  const saving = useRef(false);
  const position = useRef<ReviewPosition>({ conversationId: row.conversationId, scrollTop: 0, emailOpen: false, ...resume });
  const pendingScroll = useRef(resume?.scrollTop);
  const titleId = useId();
  // When the disclosure is open, wait for its verified text to restore the full scroll range.
  const restoreScroll = useCallback(() => {
    if (scroller.current && pendingScroll.current !== undefined) {
      scroller.current.scrollTop = pendingScroll.current;
      pendingScroll.current = undefined;
    }
  }, []);
  const { card } = row;
  const approval = approvalFor(row);
  const notices = reviewNotices(row);
  const plan = card?.plan.state === 'available' ? card.plan : undefined;
  const stale = Boolean(draft && plan?.fingerprints.archive !== draft.fingerprint);
  const refreshing = row.refresh?.status === 'working';
  const canEdit = Boolean(approval && !approved);
  useLayoutEffect(() => {
    if (busy || draft || !focusStep) return;
    const target = checklist.current?.querySelector<HTMLElement>(focusStep);
    setFocusStep(undefined);
    (target ?? title.current)?.focus({ preventScroll: true });
  }, [busy, draft, focusStep]);

  function startEdit(index: number, content: string, origin: Draft['origin']) {
    if (busy || draft || !approval) return;
    setDraft({ index, value: content, original: content, fingerprint: approval.fingerprint, origin });
    setInvalid(false);
    setStepStatus('');
  }

  async function finishEdit(save: boolean, keyboard: boolean) {
    if (!draft || busy || saving.current) return;
    const text = draft.value.trim();
    if (save && stale) return;
    if (save && !text) {
      setInvalid(true);
      return;
    }
    if (save && draft.value !== draft.original && text !== draft.original) {
      saving.current = true;
      const saved = await revise(draft.fingerprint, { action: 'edit', index: draft.index, text });
      saving.current = false;
      if (!saved) return;
      setStepStatus('Step updated.');
    }
    if (keyboard) setFocusStep(`[data-step="${draft.index}"] [data-focus="${draft.origin}"]`);
    setDraft(undefined);
    setInvalid(false);
  }

  async function changeSteps(change: PlanChange, focus: string, status: string) {
    if (!approval || busy || draft) return;
    if (await revise(approval.fingerprint, change)) {
      setFocusStep(focus);
      setStepStatus(status);
    }
  }
  useLayoutEffect(() => {
    const node = dialog.current;
    if (!node && !focused) return;
    const stopFitting = node && fitVisualViewport(node);
    node?.showModal();
    (resume?.focusThread ? threadButton.current ?? title.current : resume?.focusEmail ? emailButton.current ?? title.current : title.current)?.focus({ preventScroll: true });
    if (scroller.current && resume) scroller.current.scrollTop = resume.scrollTop;
    if (!resume?.emailOpen || !row.mail) restoreScroll();
    return () => { stopFitting?.(); if (node?.open) node.close(); };
  }, [dialog, focused, resume, restoreScroll]);
  useLayoutEffect(() => {
    if (!entering || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const animation = dialog.current?.animate?.([{ transform: 'translateX(-32px)', opacity: 0 },
      { transform: 'translateX(0)', opacity: 1 }], { duration: 180, easing: 'ease-out' });
    return () => animation?.cancel();
  }, [dialog, entering]);
  const content = <>
    {focused && <>
      <div className="topic-bar topic-focus-nav">
        <button type="button" onClick={close} disabled={busy || Boolean(draft)}><Icon name="ChevronLeft" aria-hidden="true" /> Topics</button>
        <span className="deck-muted"><bdi>{folder}</bdi></span>
      </div>
    </>}
    <div ref={scroller} className="deck-modal-scroll" onScroll={() => {
      if (focused && pendingScroll.current === undefined) remember?.({ ...position.current, scrollTop: scroller.current?.scrollTop ?? 0 });
    }} onPointerDown={() => { pendingScroll.current = undefined; }}
      onKeyDown={() => { pendingScroll.current = undefined; }}>
      {focused && trend?.(() => mailFlow?.({ ...position.current, draft, scrollTop: scroller.current?.scrollTop ?? 0 }))}
      <header className="deck-modal-head">
        <div className="deck-modal-title">
          {!focused && <RowArea row={row} />}
          {focused && <p className="deck-muted topic-kicker">{topicUrl && row.topics?.[0] ?
            <UrlLink href={topicUrl}>{row.topics[0].title}</UrlLink> : row.topics?.[0]?.title ?? subjectOf(row)}</p>}
          <h2 id={titleId} ref={title} tabIndex={-1}><bdi>{focused ? row.question ?? subjectOf(row) : subjectOf(row)}</bdi></h2>
          <RowMetadata row={row} />
        </div>
        {!focused && <div className="deck-modal-tools"><span className="deck-badge">{stage}</span>
          <button type="button" className="deck-secondary" aria-label="Close email details" aria-disabled={busy || Boolean(draft)}
            onClick={() => { if (!busy && !draft) close(); }}><Icon name="X" aria-hidden="true" /></button>
        </div>}
      </header>
      <div className="deck-modal-content">
        {notices.map((notice, index) => <p key={index} className="deck-notice" role="status">{notice}</p>)}
        {checking && <p className="deck-muted" role="status">Checking for changes in Fastmail…</p>}
        {row.refresh?.status === 'failed' && <p className="deck-error" role="alert">{row.refresh.message}</p>}
        {error && <p className="deck-error" role="alert">{error}</p>}
        {card && <>
          {focused && <div className="topic-bar topic-source-nav">
            {context?.(position.current, whyOpen => {
              position.current.whyOpen = whyOpen;
              remember?.({ ...position.current, scrollTop: scroller.current?.scrollTop ?? 0 });
            })}
            <button ref={emailButton} className="deck-secondary" type="button" disabled={busy}
              onPointerDown={event => { if (draft) event.preventDefault(); }}
              onClick={() => emails?.({ ...position.current, focusEmail: true, scrollTop: scroller.current?.scrollTop ?? 0 })}>
              <Icon name="Mail" aria-hidden="true" /> Read {row.emailCount} {row.emailCount === 1 ? 'email' : 'emails'}
            </button>
          </div>}
          {focused && row.earlier && row.earlier.length > 0 && <details className="topic-earlier" open={resume?.earlierOpen} onToggle={event => {
            position.current.earlierOpen = event.currentTarget.open;
            remember?.({ ...position.current, scrollTop: scroller.current?.scrollTop ?? 0 });
          }}>
            <summary>Earlier decisions</summary>
            {row.earlier.map((entry, index) => <div key={index}><p>{entry.brief}</p><PlanSteps steps={entry.steps} />
              {entry.outcome && <p className="deck-muted">{entry.outcome}</p>}</div>)}
          </details>}
          <div className="deck-markdown deck-advice">
            <Markdown skipHtml disallowedElements={['img', 'input', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']} unwrapDisallowed
              remarkPlugins={[remarkGfm, remarkBreaks]} urlTransform={adviceLinks} components={{ a: ({ href, children }) =>
                href ? <UrlLink href={href}>{children}</UrlLink> : <>{children}</> }}>{card.brief}</Markdown>
          </div>
          {focused && row.previousApproval && <details>
            <summary>Earlier Approval for this Plan</summary>
            <PlanSteps steps={row.previousApproval.steps} />
            <p>Earlier scope · {row.previousApproval.covered.reduce((total, item) => total + item.emailIds.length, 0)} emails</p>
          </details>}
          {focused && Boolean(row.completedWork?.length) && <details><summary>Completed work</summary><PlanSteps steps={row.completedWork!} /></details>}
          {focused && related}
          {!focused && <ReadEmail key={row.revision} row={row} read={read} position={position} restoreScroll={restoreScroll} />}
          {plan ? <section className="deck-checklist" ref={checklist} aria-label="Proposed plan">
            <div className="deck-checklist-head">
              <h3>Proposed plan</h3>
              {canEdit && plan.undoIndex !== undefined && <button type="button" className="deck-plan-undo" data-focus="undo"
                aria-disabled={busy || Boolean(draft)} onClick={() => void changeSteps({ action: 'undo' },
                  `[data-step="${plan.undoIndex}"] [data-focus="step"]`, 'Step restored.')}>Undo remove</button>}
            </div>
            {!focused && <p className="deck-muted">{plan.todos.filter(todo => todo.status === 'completed').length} of {plan.todos.length + Number(card.archive)} done</p>}
            <ol className="deck-todos">
              {plan.todos.map(({ content, status }, index) => <li key={index} data-status={status} data-step={index}>
                {draft?.index === index && !stale ? <><StepMarker status={status} />
                  <StepEditor draft={draft} busy={busy} invalid={invalid}
                    change={value => { setDraft({ ...draft, value }); setInvalid(false); }}
                    finish={(save, keyboard) => void finishEdit(save, keyboard)} /></> : canEdit ? <>
                  <button type="button" className="deck-step-trigger" data-focus="step" aria-disabled={busy || Boolean(draft)}
                    onClick={() => startEdit(index, content, 'step')}><StepMarker status={status} /><span>{content}</span></button>
                  <div className="deck-step-tools">
                    <button type="button" data-focus="pencil" aria-label={`Edit step ${index + 1}`} aria-disabled={busy || Boolean(draft)}
                      onClick={() => startEdit(index, content, 'pencil')}><Icon name="Edit" aria-hidden="true" /></button>
                    <button type="button" aria-label={`Remove step ${index + 1}`} aria-disabled={busy || Boolean(draft)}
                      onClick={() => void changeSteps({ action: 'remove', index }, '[data-focus="undo"]', 'Step removed.')}>
                      <Icon name="Trash2" aria-hidden="true" /></button>
                  </div>
                </> : <><StepMarker status={status} /><span>{content}</span></>}
              </li>)}
              {!focused && card.archive && <li data-status="pending"><StepMarker status="pending" /><span>{archiveStep(row)}</span></li>}
            </ol>
          </section> :
            <p className="deck-error" role="status">Plan unavailable. Check Checklist in the BB conversation.</p>}
        </>}
        {!card && !notices.length && <p role="status">This plan is being updated. Review it again when it is ready.</p>}
        {draft && stale && <div className="deck-checklist">
          <p role="alert">The plan changed. Copy your unsaved text before discarding this edit.</p>
          <StepEditor draft={draft} busy={busy} stale change={() => {}} finish={(_, keyboard) => void finishEdit(false, keyboard)} />
          <button type="button" className="deck-secondary" onClick={() => void finishEdit(false, true)}>Discard edit</button>
        </div>}
        <span className="deck-sr-only" role="status">{stepStatus}</span>
      </div>
    </div>
    <footer className="deck-modal-actions deck-controls">
      {focused && <div className="topic-archive">
        {plan && plan.todos.length === 1 && <p className="topic-step-preview">{plan.todos[0].content}</p>}
        {plan && plan.todos.length > 1 && <button type="button" className="topic-plan-jump" onClick={() => {
          checklist.current?.scrollIntoView({ block: 'start' });
          checklist.current?.querySelector<HTMLElement>('[data-focus=step]')?.focus({ preventScroll: true });
        }}>{plan.todos.length} proposed steps · View Checklist</button>}
        {Boolean(row.archiveScope?.length) && <div>
          <strong>Archive from {folder ?? 'this Mailbox'}</strong>
          <ul aria-label="Emails to archive">{row.archiveScope?.map(mail =>
            <li key={mail.id}><UrlLink href={mail.url} target="_blank" rel="noreferrer">{mail.subject || '(No subject)'}</UrlLink>
              <span className="deck-muted"> · <ReceivedDate value={mail.receivedAt} full /></span></li>)}</ul>
        </div>}

      </div>}
      {focused && progress}
      {row.threadId && <button ref={threadButton} type="button" aria-disabled={busy || !focused && Boolean(draft)}
        onPointerDown={event => { if (focused && draft) event.preventDefault(); }} onClick={() => {
        if (!busy && (focused || !draft)) open({ ...position.current, draft, scrollTop: scroller.current?.scrollTop ?? 0 });
      }}>Open thread</button>}
      {card && <button type="button" aria-disabled={busy || refreshing || Boolean(draft)}
        onClick={() => { if (!busy && !refreshing && !draft) refresh(); }}>{refreshing ? 'Refreshing context…' : 'Refresh context'}</button>}
      <div className="deck-controls deck-decision-actions">
        <button type="button" aria-disabled={busy || Boolean(draft)} onClick={() => { if (!busy && !draft) (focused && later && card ? later : close)(); }}>{card ? focused && later ? 'Later' : 'Review later' : 'Close'}</button>
        {/* A Topic that changed, moved or is being prepared again offers no Approval until its new plan is ready. */}
        {(card || approved) && <button type="button" className="deck-primary" aria-disabled={busy || Boolean(draft) || !approval}
          onClick={() => { if (!busy && !draft && approval) approve(approval.fingerprint, approval.archive); }}>{approved ? 'Approved' : 'Approve plan'}</button>}
      </div>
      <span className="deck-sr-only" role="status">{approved || entering ? 'Plan approved.' : ''}</span>
    </footer>
  </>;
  return focused ? <section className="topic-focus" aria-labelledby={titleId}>{content}</section> :
    <dialog ref={dialog} className="deck-modal" aria-labelledby={titleId}
      onCancel={event => { event.preventDefault(); if (draft) void finishEdit(false, true); else if (!busy) close(); }}>
      {content}
    </dialog>;
}

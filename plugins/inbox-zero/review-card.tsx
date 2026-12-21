import React, { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { experimental_Icon as Icon, experimental_useThread, ThreadChat, UrlLink } from '@get-bb/plugin-sdk/app';
import Markdown from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import type { z } from 'zod';
import type { deckRpc, Todo } from './deck-contract.ts';
import { approvalFor, reviewNotices, type Row } from './review-state.ts';
import { shortVancouverDate, shortVancouverTime } from './vancouver.ts';

export { approvalFor, type Row };
export type Email = z.output<typeof deckRpc.deckEmail.output>;
export type LessonConsent = z.input<typeof deckRpc.deckApprove.input>['lesson'];
type LessonChange = z.input<typeof deckRpc.deckReviseLesson.input>['change'];
type PlanChange = z.input<typeof deckRpc.deckRevisePlan.input>['change'];
export type ReviewPosition = { conversationId: string; scrollTop: number;
  focusThread?: boolean; focusEmail?: boolean; chatOpen?: boolean; learnFor?: string; draft?: Draft; whyOpen?: boolean; earlierOpen?: boolean };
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

function ReceivedDate({ value, full = false }: { value: string; full?: boolean }) {
  const at = Date.parse(value);
  return <time dateTime={value}>{shortVancouverDate(at, full)}
    {full && <> · {shortVancouverTime(at)}</>}</time>;
}
export function RowMetadata({ row }: { row: Row }) {
  const { sender, receivedAt } = { sender: row.mail?.sender ?? row.skim?.sender,
    receivedAt: row.mail?.message.receivedAt ?? row.skim?.receivedAt };
  return <div className="deck-meta">
    {sender && <bdi>{sender}</bdi>}
    {receivedAt && <ReceivedDate value={receivedAt} />}
  </div>;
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

export function FocusedPlan({ row, busy, checking = false, checkFailed, resume, error, close, approve, revise, refresh, open, context, progress, later, emails, remember, related, folder, holding, retry, next, topicUrl, learningAvailable, changeLesson, resolveEdits }: {
  context?: (part: 'project' | 'why', position: ReviewPosition, update: (whyOpen: boolean) => void) => React.ReactNode; progress?: React.ReactNode; folder?: string;
  topicUrl?: string; holding: (ids: string[]) => string;
  retry: () => void; next?: () => void;
  later?: () => void; related?: React.ReactNode; remember?: (position: ReviewPosition) => void;
  emails?: (position: ReviewPosition) => void;
  row: Row; busy: boolean; checking?: boolean; checkFailed?: boolean; resume?: ReviewPosition; error: string;
  close: () => void; approve: (fingerprint: string, archive: boolean, lesson?: LessonConsent) => void; refresh: () => void;
  learningAvailable?: boolean;
  resolveEdits: (choice: 'keep' | 'use') => void;
  changeLesson: (fingerprint: string, revision: string, change: LessonChange) => Promise<boolean>;
  revise: (fingerprint: string, change: PlanChange) => Promise<boolean>;
  open: (position: ReviewPosition) => void;
}) {
  const title = useRef<HTMLHeadingElement>(null);
  const emailButton = useRef<HTMLButtonElement>(null);
  const threadButton = useRef<HTMLButtonElement>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const checklist = useRef<HTMLElement>(null);
  const [chatPreference, setChatOpen] = useState(resume?.chatOpen);
  const decisionFocus = useRef(false);
  const chatToggle = useRef<HTMLButtonElement>(null);
  const [chatFocus, setChatFocus] = useState(0);
  const [learnFor, setLearnFor] = useState(resume?.learnFor);
  const thread = experimental_useThread(row.threadId ?? '');
  const talking = thread.status === 'ready' && ['starting', 'active', 'stopping'].includes(thread.thread.status);
  const missingChat = Boolean(row.threadId && (thread.status === 'notFound' || thread.status === 'error'));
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
  const position = useRef<ReviewPosition>({ conversationId: row.conversationId, scrollTop: 0, ...resume });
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
  const approval = checkFailed ? undefined : approvalFor(row);
  const notices = reviewNotices(row);
  const plan = card?.plan.state === 'available' ? card.plan : undefined;
  const archiveOnly = Boolean(plan && plan.todos.length === 0 && card?.archive);
  const chatOpen = chatPreference ?? Boolean(archiveOnly && row.threadId && !missingChat);
  const stale = Boolean(draft && plan?.fingerprints.archive !== draft.fingerprint);
  const refreshing = row.refresh?.status === 'working';
  const canEdit = Boolean(approval);
  const wantsLesson = Boolean(learningAvailable && approval && learnFor === approval.fingerprint &&
    (row.lesson?.pending || row.lesson?.text));
  useLayoutEffect(() => {
    if (row.lesson && !row.lesson.text && !row.lesson.pending) learn();
  }, [row.lesson?.revision]);
  const lesson = wantsLesson && row.lesson?.text ? { id: row.lesson.revision, text: row.lesson.text } : undefined;
  const approvingBlocked = busy || checking || talking || missingChat || Boolean(draft || row.lesson?.pending || wantsLesson && !lesson);
  function learn(fingerprint?: string) {
    setLearnFor(fingerprint);
    position.current.learnFor = fingerprint;
    remember?.({ ...position.current, scrollTop: scroller.current?.scrollTop ?? 0 });
  }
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
    (resume?.focusThread ? threadButton.current ?? title.current : resume?.focusEmail ? emailButton.current ?? title.current : title.current)?.focus({ preventScroll: true });
    restoreScroll();
  }, [resume, restoreScroll]);
  const options = useRef<HTMLDetailsElement>(null);
  useLayoutEffect(() => {
    const dismiss = (event: Event) => {
      const menu = options.current;
      if (!menu?.open) return;
      if (event instanceof KeyboardEvent) {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
      } else if (menu.contains(event.target as Node)) return;
      menu.open = false;
      menu.querySelector('summary')?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('keydown', dismiss, true);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('keydown', dismiss, true);
    };
  }, []);
  const [overflow, setOverflow] = useState(false);
  const [atSteps, setAtSteps] = useState(false);
  useLayoutEffect(() => {
    const pane = scroller.current;
    const panel = checklist.current;
    if (!pane || !panel) return;
    const measure = () => {
      const top = panel.getBoundingClientRect().top - pane.getBoundingClientRect().top;
      setOverflow(top + pane.scrollTop + panel.offsetHeight - (pane.querySelector<HTMLElement>('.topic-plan-jump')?.offsetHeight ?? 0) > pane.clientHeight + 1);
      const actions = panel.querySelector('footer')?.getBoundingClientRect();
      setAtSteps(top <= 48 || Boolean(pane.scrollTop > 0 && actions && actions.bottom <= pane.getBoundingClientRect().bottom + 1));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    observer.observe(panel);
    observer.observe(pane.firstElementChild!);
    pane.addEventListener('scroll', measure);
    measure();
    return () => { observer.disconnect(); pane.removeEventListener('scroll', measure); };
  }, [Boolean(plan)]);
  const contextPart = (part: 'project' | 'why') => context?.(part, position.current, whyOpen => {
    position.current.whyOpen = whyOpen;
    remember?.({ ...position.current, scrollTop: scroller.current?.scrollTop ?? 0 });
  });
  useLayoutEffect(() => {
    if (chatOpen && chatFocus) chatToggle.current?.scrollIntoView({ block: 'start' });
  }, [chatOpen, chatFocus]);
  useLayoutEffect(() => {
    if (chatOpen || !decisionFocus.current) return;
    decisionFocus.current = false;
    const decision = checklist.current?.querySelector<HTMLElement>('.topic-learning, .topic-plan-actions') ?? checklist.current;
    decision?.scrollIntoView({ block: 'nearest' });
    decision?.focus({ preventScroll: true });
  }, [chatOpen]);
  const topic = row.topics?.[0]?.title;
  const scope = row.archiveScope ?? [];
  const archiveFolders = [...new Set(row.archiveRemovals?.flatMap(removal => removal.folders) ?? [])];
  const unverified = checkFailed || row.freshness === 'unverified';
  const showScope = Boolean(approval && thread.status === 'ready' && !checking && !unverified && !refreshing && !talking);
  return <section className="topic-focus" data-archive-only={archiveOnly} aria-labelledby={titleId}>
    <div ref={scroller} className="topic-plan-scroll" onScroll={() => {
      if (pendingScroll.current === undefined) remember?.({ ...position.current, scrollTop: scroller.current?.scrollTop ?? 0 });
    }} onPointerDown={() => { pendingScroll.current = undefined; }}
      onKeyDown={() => { pendingScroll.current = undefined; }}>
      <div className="topic-plan-content">
        <div className="topic-bar topic-focus-nav">
          <button type="button" onClick={close} disabled={busy || Boolean(draft)}><Icon name="ChevronLeft" aria-hidden="true" /> Topics</button>
          <bdi>{topicUrl ? <UrlLink href={topicUrl}>{topic}</UrlLink> : topic ?? folder}</bdi>
          {row.threadId && <button ref={threadButton} type="button" aria-label="Open thread" aria-disabled={busy}
            onPointerDown={event => { if (draft) event.preventDefault(); }} onClick={() => {
            if (!busy) open({ ...position.current, draft, scrollTop: scroller.current?.scrollTop ?? 0 });
          }}><Icon name="MessageSquare" aria-hidden="true" /> Thread</button>}
        </div>

        {card && <div className="topic-bar topic-source-nav">
          {contextPart('project')}
          <button ref={emailButton} className="deck-secondary" type="button" disabled={busy}
            onPointerDown={event => { if (draft) event.preventDefault(); }}
            onClick={() => emails?.({ ...position.current, focusEmail: true, scrollTop: scroller.current?.scrollTop ?? 0 })}>
            <Icon name="Mail" aria-hidden="true" /> Read {row.emailCount} {row.emailCount === 1 ? 'email' : 'emails'}
          </button>
        </div>}
        <header className="topic-plan-title">
          <h2 id={titleId} ref={title} tabIndex={-1}><bdi>{row.heading ?? row.question ?? subjectOf(row)}</bdi></h2>

        </header>
        {notices.map((notice, index) => <p key={index} className="deck-notice" role="status">{notice}</p>)}
        {checking && <p className="deck-muted" role="status">Checking for changes in Fastmail…</p>}
        {unverified && !checking && <div className="topic-bar">
          <span role="status">{checkFailed && 'Could not verify this plan. '}Check the messages and mailbox again before approving.</span>
          <button type="button" className="deck-secondary" disabled={busy} onClick={() => { title.current?.focus(); retry(); }}>Check again</button>
        </div>}
        {row.refresh?.status === 'failed' && <p className="deck-error" role="alert">{row.refresh.message}</p>}
        {error && <p className="deck-error" role="alert">{error}</p>}
        {row.editConflict && <section className="deck-checklist" aria-label="Conflicting Plan edits">
          <h3>Choose which edits to keep</h3>
          <h4>Current Plan</h4><PlanSteps steps={row.editConflict.kept} />
          <button type="button" className="deck-secondary" disabled={busy} onClick={() => resolveEdits('keep')}>Keep current edits</button>
          <h4>Incoming Plan</h4><PlanSteps steps={row.editConflict.incoming} />
          <button type="button" className="deck-secondary" disabled={busy} onClick={() => resolveEdits('use')}>Use incoming edits</button>
        </section>}
        {card && <>
          {row.earlier && row.earlier.length > 0 && <details className="topic-earlier" open={resume?.earlierOpen} onToggle={event => {
            position.current.earlierOpen = event.currentTarget.open;
            remember?.({ ...position.current, scrollTop: scroller.current?.scrollTop ?? 0 });
          }}>
            <summary>Earlier decisions</summary>
            {row.earlier.map((entry, index) => <div key={index}><p>{entry.brief}</p><PlanSteps steps={entry.steps} />
              {entry.outcome && <p className="deck-muted">{entry.outcome}</p>}</div>)}
          </details>}
          {row.threadId && !missingChat && <div className="topic-bar topic-chat-tools">
            <button ref={chatToggle} type="button" className="deck-secondary topic-chat-toggle" aria-expanded={chatOpen && !missingChat}
              onClick={() => {
                if (chatOpen) decisionFocus.current = true;
                else setChatFocus(previous => previous + 1);
                setChatOpen(!chatOpen);
                position.current.chatOpen = !chatOpen;
                remember?.({ ...position.current, scrollTop: scroller.current?.scrollTop ?? 0 });
              }}>
              {chatOpen ? [
                'View Plan', ...(showScope && scope.length ? ['Archive ' + scope.length] : []),
                ...(showScope && row.held?.length ? ['Keep ' + row.held.length] : []),
              ].join(' · ') : 'Discuss Plan'}
            </button>
          </div>}
          {chatOpen && row.threadId && !missingChat && <section className="topic-chat" aria-label="Topic conversation">
            <ThreadChat key={row.threadId} threadId={row.threadId} variant="compact" layout="contained"
              permissionPolicy="inherit" focusRequest={chatFocus || undefined} />
          </section>}
          {missingChat && <p role="status">The Topic conversation is unavailable. Use Open thread to check its status.</p>}
          {(!chatOpen || missingChat) && <div className="deck-markdown deck-advice">
            <Markdown skipHtml disallowedElements={['img', 'input', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']} unwrapDisallowed
              remarkPlugins={[remarkGfm, remarkBreaks]} urlTransform={adviceLinks} components={{ a: ({ href, children }) =>
                href ? <UrlLink href={href}>{children}</UrlLink> : <>{children}</> }}>{card.brief}</Markdown>
          </div>}
          {row.previousApproval && <details>
            <summary>Earlier Approval for this Plan</summary>
            <PlanSteps steps={row.previousApproval.steps} />
            <p>Earlier scope · {row.previousApproval.covered.reduce((total, item) => total + item.emailIds.length, 0)} emails</p>
          </details>}
          {Boolean(row.completedWork?.length) && <details><summary>Completed work</summary><PlanSteps steps={row.completedWork!} /></details>}
          {contextPart('why')}
          {related}
          {plan && overflow && !chatOpen && <button type="button" className="topic-plan-jump" onClick={() => {
            const target = atSteps ? title.current : checklist.current;
            target?.scrollIntoView({ block: 'start' });
            (atSteps ? title.current : checklist.current?.querySelector<HTMLElement>('[data-focus=step]') ?? target)?.focus({ preventScroll: true });
          }}>{atSteps ? 'Back to heading' : 'View Checklist'}</button>}
          {plan ? <section className="deck-checklist" tabIndex={-1} ref={checklist} aria-label="Proposed plan">
            <div className="deck-checklist-head">
              <h3 className={archiveOnly ? 'deck-sr-only' : undefined}>Proposed plan</h3>
              <details ref={options} className="topic-tools">
                <summary aria-label="Plan options"><Icon name="MoreHorizontal" aria-hidden="true" /></summary>
                <button type="button" disabled={busy || refreshing || Boolean(draft)}
                  onClick={event => { event.currentTarget.closest('details')!.open = false;
                    options.current?.querySelector('summary')?.focus();
                    refresh(); }}>
                  <Icon name="RefreshCw" aria-hidden="true" /> Refresh context
                </button>
              </details>
              {canEdit && plan.undoIndex !== undefined && <button type="button" className="deck-plan-undo" data-focus="undo"
                aria-disabled={busy || Boolean(draft)} onClick={() => void changeSteps({ action: 'undo' },
                  `[data-step="${plan.undoIndex}"] [data-focus="step"]`, 'Step restored.')}>Undo remove</button>}
            </div>
            {plan.todos.length > 0 && <ol className="deck-todos">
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
            </ol>}
            {!unverified && !checking && !row.refresh && <>
              {Boolean(scope.length) && <div className="topic-archive">
                <strong><Icon name="Archive" aria-hidden="true" /> {archiveFolders.length > 1 ? 'Archive from these Mailboxes' : 'Archive from ' + (archiveFolders[0] ?? folder ?? 'this mailbox')}</strong>
                <ul aria-label="Emails to archive">{scope.map(mail => {
                  const folders = row.archiveRemovals?.find(removal => removal.emailId === mail.id)?.folders;
                  return <li key={mail.id}><UrlLink href={mail.url} target="_blank" rel="noreferrer">{mail.subject || '(No subject)'}</UrlLink>
                    {folders && archiveFolders.length > 1 && <small className="deck-muted"> · {folders.join(', ')}</small>}</li>;
                })}</ul>
              </div>}
              {row.held?.map(mail => {
                const original = row.originals?.flatMap(group => group.messages).find(message => message.id === mail.emailId);
                return <div className="topic-archive" key={mail.emailId}>
                  <strong><Icon name="Mail" aria-hidden="true" /> Stays in {folder} for {holding(mail.plans)}</strong>
                  {original && <p><UrlLink href={original.url} target="_blank" rel="noreferrer">{original.subject || '(No subject)'}</UrlLink>
                    <span className="deck-muted"> · <ReceivedDate value={original.receivedAt} full /></span></p>}
                </div>;
              })}
            </>}
            {refreshing && <p role="status">Refreshing context…</p>}
            {approval && learningAvailable && row.lesson && <div className="topic-learning" tabIndex={-1}>
              <label className="topic-learn">
                <input type="checkbox" checked={wantsLesson} disabled={busy || checking || Boolean(draft)}
                  onChange={event => {
                    if (!event.currentTarget.checked) {
                      learn();
                      void changeLesson(approval.fingerprint, row.lesson!.revision, { action: 'cancel' });
                    } else {
                      learn(approval.fingerprint);
                      if (!row.lesson?.text)
                        void changeLesson(approval.fingerprint, row.lesson!.revision, { action: 'request' });
                    }
                  }} />
                <span>Learn to treat similar emails like this in future</span>
              </label>
              {row.lesson.pending && <p role="status">Preparing wording for {folder}…</p>}
              {row.lesson.text && <blockquote><strong>{wantsLesson ? 'I’ll remember for ' : 'Suggested wording for '}{folder}</strong><p>{row.lesson.text}</p></blockquote>}
              {(wantsLesson || row.lesson.pending || row.lesson.text) && <button type="button" className="deck-secondary"
                disabled={busy} onClick={() => {
                  learn();
                  void changeLesson(approval.fingerprint, row.lesson!.revision, { action: 'cancel' });
                }}>Just this once</button>}
            </div>}
            <footer className="topic-plan-actions deck-controls" tabIndex={-1}>
              {progress}
              <div className="deck-controls deck-decision-actions">
                <button type="button" aria-disabled={busy || Boolean(draft)} onClick={() => {
                  if (!busy && !draft) (later ?? close)();
                }}>{later ? 'Later' : 'Close'}</button>
                {approval && <button type="button" className="deck-primary" aria-disabled={approvingBlocked}
                  onClick={() => { if (!approvingBlocked) approve(approval.fingerprint, approval.archive, lesson); }}>
                  {lesson ? (approval.archive ? 'Archive ' + scope.length : 'Approve') + ' & remember' :
                    approval.archive ? 'Approve & archive ' + scope.length : 'Approve plan'}
                </button>}
              </div>
            </footer>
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

        {!plan && <div className="topic-bar">
          {card && <button type="button" className="deck-secondary" disabled={busy || refreshing} onClick={refresh}>Refresh context</button>}
          {card && later && <button type="button" disabled={busy || Boolean(draft)} onClick={later}>Later</button>}
          {!card && next && <button type="button" className="deck-secondary" disabled={busy} onClick={next}>Next Plan</button>}
        </div>}
      </div>
    </div>
  </section>;
}

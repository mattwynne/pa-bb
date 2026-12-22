import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { experimental_Icon as Icon, experimental_useThread, useBbContext, useBbNavigate,
  useComposer, useRpc, type ExperimentalThreadHeaderRowProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { deckRpc, View } from './deck-contract.ts';
import { approvalFor, reviewNotices } from './review-state.ts';
import { Button } from './components/ui/button.tsx';
import { PlanSteps } from './review-card.tsx';

type Review = NonNullable<z.output<typeof deckRpc.deckThreadReview.output>>;
type Snapshot = { review?: Review; failed?: boolean };

// Header and composer share a single poll. Ordinary threads stop after the binding lookup.
const watches = new Map<string, { listeners: Set<(snapshot: Snapshot) => void>; snapshot: Snapshot; stop(): void }>();
function useReview(threadId: string) {
  const rpc = useRpc<typeof deckRpc>();
  const [snapshot, setSnapshot] = useState<Snapshot>({});
  useEffect(() => {
    let watch = watches.get(threadId);
    if (!watch) {
      let timer: number;
      const current = { listeners: new Set<(snapshot: Snapshot) => void>(), snapshot: {} as Snapshot,
        stop: () => window.clearTimeout(timer) };
      watches.set(threadId, current);
      watch = current;
      async function read() {
        if (!document.hidden) {
          try {
            const review = await rpc.call('deckThreadReview', { threadId });
            current.snapshot = { review: review ?? undefined };
          } catch { current.snapshot = { ...current.snapshot, failed: true }; }
          for (const listener of current.listeners) listener(current.snapshot);
          if (!current.snapshot.failed && (!current.snapshot.review || current.snapshot.review.row.status === 'done')) return;
        }
        if (current.listeners.size) timer = window.setTimeout(read, 1500);
      }
      timer = window.setTimeout(read, 0);
    }
    watch.listeners.add(setSnapshot);
    setSnapshot(watch.snapshot);
    return () => {
      watch.listeners.delete(setSnapshot);
      if (!watch.listeners.size) {
        watch.stop();
        watches.delete(threadId);
      }
    };
  }, [rpc, threadId]);
  return snapshot;
}

export function ThreadReviewRow({ threadId }: ExperimentalThreadHeaderRowProps) {
  return <ReviewHeader key={threadId} threadId={threadId} />;
}

function ReviewHeader({ threadId }: { threadId: string }) {
  const navigate = useBbNavigate();
  const { review } = useReview(threadId);
  if (!review) return null;
  const { row, folder, sessionId, conversationId, progress } = review;
  return <div className="deck-thread-return">
    <Button type="button" variant="ghost" size="sm" aria-label={'Back to Topics in ' + folder}
      onClick={() => navigate.toPluginPanel('inbox-zero', { subPath: sessionId })}>
      <Icon name="ChevronLeft" aria-hidden="true" /> Topics
    </Button>
    <bdi title={folder}>{folder}</bdi>
    {progress && <small>{progress.approved}/{progress.total} approved</small>}
    {row.status === 'done' && row.result && <small role="status">{row.result.sentence}</small>}
    {row.card && <Button type="button" variant="ghost" size="sm" onClick={() =>
      navigate.toPluginPanel('inbox-zero', { subPath: sessionId + '/' + conversationId + '/emails' })}>
      <Icon name="Mail" aria-hidden="true" /> {row.emailCount === 1 ? 'Read email' : 'Read ' + row.emailCount + ' emails'}
    </Button>}
  </div>;
}

function version(row?: Review['row']) {
  return row?.card?.plan.state === 'available' ? row.card.plan.fingerprints.archive : row?.revision;
}

export function ReviewBanner() {
  const { scope } = useComposer();
  return scope.kind === 'thread' ? <Decision key={scope.threadId} threadId={scope.threadId} /> : null;
}

function Decision({ threadId }: { threadId: string }) {
  const { review, failed } = useReview(threadId);
  const rpc = useRpc<typeof deckRpc>();
  const navigate = useBbNavigate();
  const context = useBbContext();
  const thread = experimental_useThread(threadId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [checked, setChecked] = useState<string>();
  const [retry, setRetry] = useState(0);
  const [learnFor, setLearnFor] = useState<string>();
  const active = useRef(false);
  const running = useRef(false);
  const requests = useRef(new Map<string, string>());
  useLayoutEffect(() => {
    active.current = context.threadId === threadId;
    return () => { active.current = false; };
  }, [context.threadId, threadId]);

  const sessionId = review?.sessionId;
  const conversationId = review?.conversationId;
  const revision = review?.row.status === 'ready' ? review.row.revision : undefined;
  const proposal = version(review?.row);
  const idle = thread.status === 'ready' && thread.thread.status === 'idle';
  useEffect(() => { setError(''); }, [revision]);
  // A turn can replace the pinned list before the next review poll. Only
  // enable approval after checking this exact revision once the turn ends.
  useLayoutEffect(() => {
    setChecked(undefined);
    if (!sessionId || !conversationId || !revision || !idle) return;
    let mounted = true;
    void rpc.call('deckOpenTopic', { sessionId, conversationId }).then(result => {
      if (!mounted) return;
      const row = result.view.session?.conversations.find(item => item.conversationId === conversationId);
      if (result.outcome !== 'current') setChecked('failed');
      else if (version(row) === proposal) setChecked(proposal);
    }, () => { if (mounted) setChecked('failed'); });
    return () => { mounted = false; };
  }, [rpc, sessionId, conversationId, revision, proposal, retry, idle]);

  if (!review || !sessionId || !conversationId) return null;
  const { row, synced, learningAvailable, folder } = review;
  const scope = { sessionId, conversationId };
  const approval = approvalFor(row);
  const lesson = learningAvailable ? row.lesson : undefined;
  const lessonKey = lesson && lesson.text && JSON.stringify([approval?.fingerprint, lesson.revision, lesson.text]);
  const remember = Boolean(lessonKey && learnFor === lessonKey);
  const ready = !failed && checked === proposal && idle;
  const blocked = busy || !ready || !synced || Boolean(row.lesson?.pending);
  const notices = reviewNotices(row);

  async function perform(work: () => Promise<unknown>, failure: string) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError('');
    try { await work(); }
    catch { setError(failure); }
    finally { running.current = false; setBusy(false); }
  }
  function decide(later: boolean) {
    if (!revision || !later && (!approval || blocked)) return;
    const here = window.location.href;
    void perform(async () => {
      let result: View;
      if (later) result = await rpc.call('deckLater', { ...scope, revision });
      else {
        const consent = remember && lesson && lesson.text ? { id: lesson.revision, text: lesson.text } : undefined;
        const key = JSON.stringify([approval, consent]);
        const requestId = requests.current.get(key) ?? crypto.randomUUID();
        requests.current.set(key, requestId);
        result = await rpc.call('deckApprove', { ...scope, ...approval!, requestId, ...(consent && { lesson: consent }) });
      }
      if (!active.current || document.hidden || window.location.href !== here || result.session?.id !== scope.sessionId) return;
      const rows = result.session.conversations;
      const index = rows.findIndex(row => row.conversationId === scope.conversationId);
      const next = [...rows.slice(index + 1), ...rows.slice(0, Math.max(0, index))].find(approvalFor);
      if (next?.threadId) navigate.toThread(next.threadId);
      else navigate.toPluginPanel('inbox-zero', { subPath: scope.sessionId });
    }, later ? 'Could not confirm Later. Check Topics.' : 'Approval unconfirmed. Check the current Plan and Activity before retrying.');
  }

  if (row.status === 'done') return null;
  if (!revision && !row.editConflict && !notices.length && !error && !row.attention) return null;
  return <div className="deck-decision">
    {notices.map(note => <p key={note} role="status">{note}</p>)}
    {row.attention && row.status !== 'blocked' && <p role="status">{row.attention.reason} {row.attention.nextStep}</p>}
    {error && <p role="alert" className="deck-error">{error}</p>}
    {row.editConflict && row.revision && <div>
      {(['keep', 'use'] as const).map(choice => <div key={choice}>
        <PlanSteps steps={choice === 'keep' ? row.editConflict!.kept : row.editConflict!.incoming} />
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform(() =>
          rpc.call('deckResolveEdits', { ...scope, revision: row.revision!, choice }), 'Check which edits were saved.')}>
          {choice === 'keep' ? 'Keep current edits' : 'Use incoming edits'}</Button>
      </div>)}
    </div>}
    {revision && !row.editConflict && (row.later ?
      <Button size="sm" disabled={busy} onClick={() => void perform(async () => {
        const result = await rpc.call('deckResume', { ...scope, revision });
        if (result.outcome !== 'current') setError('Check the updated Plan in Topics.');
      }, 'Could not resume. Check Topics.')}>Resume Plan</Button> : <>
      {failed ? <p role="alert">Review unavailable. Retrying…</p> :
        checked === 'failed' || row.freshness === 'unverified' ? <Button variant="outline" size="sm" onClick={() => setRetry(n => n + 1)}>Check email again</Button> :
        idle && checked !== proposal && <p role="status">Checking email…</p>}
      {row.refresh?.status === 'working' && <p role="status">Updating the Plan…</p>}
      {(row.refresh?.status === 'failed' || row.card?.plan.state === 'unavailable') && <div>
        {row.refresh?.status === 'failed' ? row.refresh.message : 'Plan unavailable.'}
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform(() =>
          rpc.call('deckRefresh', { ...scope, revision }), 'Refresh unconfirmed. Check Topics.')}>Refresh Plan</Button>
      </div>}
      {approval && !approval.archive && row.card?.plan.state === 'available' && !row.card.plan.todos.length &&
        <p>No actions remain. Approval will leave the email in place.</p>}
      {row.held?.map(hold => <p key={hold.emailId}>Held for another Plan · {
        row.originals?.flatMap(group => group.messages).find(mail => mail.id === hold.emailId)?.subject || hold.emailId}</p>)}
      {approval && approval.archive && <details>
        <summary>Archive from {[...new Set(row.archiveRemovals?.flatMap(removal => removal.folders))].join(', ') || folder}</summary>
        {row.archiveScope?.map(mail => <p key={mail.id}>{mail.subject || '(No subject)'} · {mail.id} · {
          row.archiveRemovals?.find(removal => removal.emailId === mail.id)?.folders.join(', ')}</p>)}
      </details>}
      {approval && !synced && ready && (row.card?.plan.state === 'available' && row.card.archive && row.card.plan.todos.length >= 50 ?
        <p role="alert">Shorten the Plan to make room for the archive.</p> :
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void perform(() =>
          rpc.call('deckSyncChecklist', { ...scope, fingerprint: approval.fingerprint }), 'Check the thread before requesting another update.')}>
          Restore saved Checklist</Button>)}
      {approval && lesson && lesson.text && <label><input type="checkbox" disabled={busy} checked={remember}
        onChange={event => setLearnFor(event.target.checked ? lessonKey : undefined)} /> Remember for {folder} · {lesson.text}</label>}
      <div className="deck-decision-buttons">
        {approval && lesson && <Button size="sm" variant="ghost" disabled={busy} onClick={() => {
          setLearnFor(undefined);
          void perform(() => rpc.call('deckReviseLesson', { ...scope, fingerprint: approval.fingerprint, revision: lesson.revision,
            change: { action: lesson.text || lesson.pending ? 'cancel' : 'request' } }), 'Check the current wording before continuing.');
        }}>{lesson.text || lesson.pending ? 'Just this once' : 'Suggest lesson'}</Button>}
        <Button size="sm" variant="ghost" disabled={busy || !!row.refresh} onClick={() => decide(true)}>Later</Button>
        {approval && <Button size="sm" disabled={blocked} onClick={() => decide(false)}>
          {approval.archive ? 'Approve & archive ' + row.archiveScope?.length : 'Approve plan'}{remember && ' & remember'}
        </Button>}
      </div>
    </>)}
  </div>;
}

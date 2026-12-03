import React, { useEffect, useState } from 'react';
import { useRpc, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { replyRpc, replyConfirmation, type ReplyDisposition, type ReplyEntry, type ReplyPreview } from './reply-contract.ts';
import { vancouverTime } from './vancouver.ts';
import type { proposal, reviewRpc } from './review-contract.ts';

type Targets = z.infer<typeof reviewRpc.reviewSetup.output>['targets'];
type Folders = NonNullable<z.infer<typeof reviewRpc.reviewSetup.output>['catalog']>['folders'];
type Apply = z.infer<typeof replyConfirmation>;

function CaptureDetails({ preview }: { preview: ReplyPreview }) {
  return <>
    <p>Save “{preview.label}” in {preview.target.id} and link the incoming email.</p>
    <p>Reply recipient {preview.recipient}</p>
    <p><a href={preview.original.url} target="_blank" rel="noreferrer">Open incoming email</a></p>
    {preview.waitFor && <p>Once Fastmail verifies the sent reply, create this Waiting For action. {preview.waitFor}</p>}
    {preview.directReplySettles && <p>One verified direct response from this correspondent can close the Waiting For action.</p>}
    <p>The original becomes eligible for archive after this linked action and its other decisions are settled. BB checks Fastmail for this reply after capture.</p>
  </>;
}

function ApprovalDetails({ approval }: { approval: Apply }) {
  if (approval.kind === 'capture') return <CaptureDetails preview={approval.preview} />;
  if (approval.kind === 'start') return <>
    <p>Mark the linked GTD reply action In Progress.</p>
    {approval.draft ? <>
      <p>Save this draft reply in Fastmail for {approval.entry.preview.recipient}. Review and send it from your mail client.</p>
      <blockquote className="iz-reference-text">{approval.draft}</blockquote>
    </> : <p>Open and send the reply in your own mail client.</p>}
  </>;
  if (approval.kind === 'sent') return <>
    <p>Use this verified sent message to complete the corresponding GTD reply.</p>
    <p><a href={approval.email.url} target="_blank" rel="noreferrer">{approval.email.subject}</a></p>
    {approval.entry.preview.waitFor && <p>The reply’s Waiting For action will be created.</p>}
  </>;
  return <>
    <p><a href={approval.email.url} target="_blank" rel="noreferrer">{approval.email.subject}</a></p>
    <p>{approval.disposition.summary}</p>
    {approval.disposition.kind === 'promise' ? <p>Record the promise due {approval.disposition.due} and keep the Waiting For action open.</p>
      : <p>Complete the Waiting For action.{approval.disposition.kind === 'confirmed_time' &&
          ' Suggest a calendar review for ' + approval.disposition.time.replace('T', ' ') + ' Vancouver time.'}</p>}
  </>;
}

const confirmText = (kind: Apply['kind']) => ({
  capture: 'Save linked reply action', start: 'Confirm reply start', sent: 'Use this sent reply', respond: 'Confirm response outcome',
})[kind];

export function ReplyConfirmation({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const approval = replyConfirmation.safeParse(interaction.payload).data;
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  if (!approval) return <p role="alert">This reply confirmation is unavailable.</p>;
  return <form className="iz-card" onSubmit={event => {
    event.preventDefault(); setBusy(true);
    void submit(true).catch(() => { setBusy(false); setError(true); });
  }}>
    <ApprovalDetails approval={approval} />
    {error && <p role="alert">Could not confirm. Check the current reply.</p>}
    <div className="iz-buttons">
      <button className="iz-primary" disabled={busy}>{confirmText(approval.kind)}</button>
      <button type="button" disabled={busy} onClick={() => void cancel()}>Cancel</button>
    </div>
  </form>;
}

export function ReplyCaptureForm({ decision, targets, onSaved, onCancel }: {
  decision: z.infer<typeof proposal>; targets: Targets; onSaved: () => void; onCancel: () => void;
}) {
  const rpc = useRpc<typeof replyRpc>();
  const [emailId, setEmail] = useState(decision.originals[0]?.id ?? '');
  const [choice, setChoice] = useState('');
  const [label, setLabel] = useState(decision.action ?? '');
  const [wait, setWait] = useState('');
  const [direct, setDirect] = useState(false);
  const [preview, setPreview] = useState<{ input: z.infer<typeof replyRpc.replyPreview.input>; payload: ReplyPreview }>();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const keyOf = (target: Targets[number]) => JSON.stringify([target.kind, target.source, target.id]);
  async function run(task: () => Promise<void>) {
    setBusy(true); setError('');
    try { await task(); }
    catch { setError('Could not verify the reply or destination. Check the exact original, note and Waiting For context.'); }
    finally { setBusy(false); }
  }
  return <section className="iz-card" aria-label="Capture reply action">
    {error && <p role="alert" className="iz-error">{error}</p>}
    {preview ? <form onSubmit={event => {
      event.preventDefault();
      void run(async () => { await rpc.call('replyCapture', { ...preview.input, proof: preview.payload.proof }); onSaved(); });
    }}>
      <CaptureDetails preview={preview.payload} />
      <div className="iz-buttons">
        <button className="iz-primary" disabled={busy}>{confirmText('capture')}</button>
        <button type="button" disabled={busy} onClick={() => setPreview(undefined)}>Back to form</button>
        <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form> : <form className="iz-reference-form" onSubmit={event => {
      event.preventDefault();
      const selected = targets.find(target => keyOf(target) === choice);
      if (!selected) return;
      const { kind, id: path, source } = selected;
      const input = { id: decision.id, revision: decision.revision, emailId, label, target: { kind, id: path, source },
        ...(wait.trim() ? { waitFor: wait, ...(direct ? { directReplySettles: true as const } : {}) } : {}) };
      void run(async () => setPreview({ input, payload: await rpc.call('replyPreview', input) }));
    }}>
      <label>Incoming email<select value={emailId} onChange={event => setEmail(event.target.value)}>
        {decision.originals.map(email => <option key={email.id} value={email.id}>{email.subject}</option>)}
      </select></label>
      <label>GTD destination<select value={choice} onChange={event => setChoice(event.target.value)} required>
        <option value="">Choose an Area or project</option>
        {targets.map(target => <option key={keyOf(target)} value={keyOf(target)}>{target.title} · {target.kind === 'area' ? 'Area' : 'Project'}</option>)}
      </select></label>
      <label>Reply action<input required value={label} maxLength={400} onChange={event => setLabel(event.target.value)} /></label>
      <label>Waiting For action, if a response is needed<input value={wait} maxLength={500} onChange={event => setWait(event.target.value)} /></label>
      <p>Waiting For requires its context to be configured in GTD.</p>
      {wait.trim() && <label className="iz-check"><input type="checkbox" checked={direct} onChange={event => setDirect(event.target.checked)} />Any verified direct response satisfies this wait</label>}
      <div className="iz-buttons">
        <button className="iz-primary" disabled={busy || !choice}>Review linked reply</button>
        <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>}
  </section>;
}

const actionLabel = { todo: 'Reply action saved', in_progress: 'Reply in progress', done: 'Reply action complete' };
const draftLabel = { queued: 'Draft queued', pending: 'Draft awaiting verification', ready: 'Draft ready in Fastmail',
  uncertain: 'Draft outcome unverified. Check Fastmail Drafts before creating another.', manual: 'No draft was dispatched. Open the incoming email to prepare a reply.' };

function ResponseReview({ entry, onReview }: { entry: ReplyEntry; onReview: (approval: Apply) => void }) {
  const [emailId, setEmail] = useState('');
  const [kind, setKind] = useState<ReplyDisposition['kind']>('promise');
  const [date, setDate] = useState(''), [time, setTime] = useState(''), [summary, setSummary] = useState('');
  return <form className="iz-reference-form" aria-label="Review response" onSubmit={event => {
    event.preventDefault();
    const email = entry.messages?.responses.find(option => option.id === emailId);
    if (!email) return;
    const disposition = kind === 'promise' ? { kind, due: date, summary } :
      kind === 'confirmed_time' ? { kind, time, summary } : { kind, summary };
    onReview({ kind: 'respond', entry, email, disposition });
  }}>
    <label>Verified response<select value={emailId} required onChange={event => setEmail(event.target.value)}>
      <option value="">Choose a reply</option>
      {entry.messages?.responses.map(email => <option key={email.id} value={email.id}>{email.subject} · {vancouverTime(Date.parse(email.receivedAt))}</option>)}
    </select></label>
    <label>What did the response establish?<select value={kind} onChange={event => setKind(event.target.value as ReplyDisposition['kind'])}>
      <option value="promise">A promise to respond later</option><option value="confirmed_time">A confirmed time</option>
      <option value="fulfilled">Requested answer received</option>
    </select></label>
    {kind === 'promise' && <label>Promised date in Vancouver<input type="date" value={date} required onChange={event => setDate(event.target.value)} /></label>}
    {kind === 'confirmed_time' && <label>Confirmed time in Vancouver<input type="datetime-local" value={time} required onChange={event => setTime(event.target.value)} /></label>}
    <label>Response summary<input value={summary} maxLength={500} required onChange={event => setSummary(event.target.value)} /></label>
    <div><button>Review response outcome</button></div>
  </form>;
}

export function PendingReplies({ folders, onChanged, onReviewSource }: {
  folders: Folders; onChanged: () => void;
  onReviewSource: (decisionId: string, revision: number, emailId: string, mailboxId: string) => void;
}) {
  const rpc = useRpc<typeof replyRpc>();
  const [entries, setEntries] = useState<ReplyEntry[]>([]), [offset, setOffset] = useState<number | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [pending, setPending] = useState<Apply>(), [draftId, setDraftId] = useState(''), [body, setBody] = useState('');
  useEffect(() => { void rpc.call('replyList', null).then(page => { setEntries(page.entries); setOffset(page.nextOffset); })
    .catch(() => setError('Could not load the reply list.')); }, [rpc]);
  if (!entries.length && !error) return null;
  async function update(task: () => Promise<ReplyEntry>) {
    setBusy(true); setError('');
    try {
      const changed = await task();
      setEntries(list => list.map(item => item.operationId === changed.operationId ? changed : item));
      setPending(undefined); setDraftId(''); setBody(''); onChanged();
    } catch { setError('Could not verify the reply outcome. Check Fastmail or the linked GTD action.'); }
    finally { setBusy(false); }
  }
  return <section className="iz-card" aria-label="Replies and Waiting For">
    <h2>Replies and Waiting For</h2>
    {error && <p role="alert" className="iz-error">{error}</p>}
    {entries.map(entry => {
      const operationId = entry.operationId, waiting = entry.waitingStatus;
      const suggested = entry.confirmedTime;
      const knownFolders = folders.filter(folder => suggested?.mailboxIds?.includes(folder.id));
      return <details key={operationId} className="iz-card" open={entry.actionStatus === 'done' ? undefined : true}>
        <summary>{entry.preview.label}</summary>
      <section aria-label={entry.preview.label}>
        <p><a href={entry.preview.original.url} target="_blank" rel="noreferrer">Open incoming email</a></p>
        <p role="status">{entry.actionStatus ? actionLabel[entry.actionStatus] : 'Reply action awaiting verification'}
          {entry.draftStatus && ' · ' + draftLabel[entry.draftStatus]}</p>
        {entry.draft && <p><a href={entry.draft.url} target="_blank" rel="noreferrer">Open draft in Fastmail</a></p>}
        {entry.sent && <p><a href={entry.sent.url} target="_blank" rel="noreferrer">Open verified sent reply</a></p>}
        {entry.effectStatus === 'refused' && <p role="alert">The GTD save was refused. Check the exact linked action in Obsidian.</p>}
        {entry.effectStatus === 'retryable' && <div>
          <p>The GTD change was confirmed unapplied.</p>
          <button type="button" disabled={busy} onClick={() => void update(() => rpc.call('replyRetry', { operationId }))}>Retry confirmed unapplied change</button>
        </div>}
        {entry.effectStatus === 'uncertain' && <p role="alert">The GTD save needs read-back. Check the recorded effect before retrying.</p>}
        {entry.messages?.incomplete && <p>Fastmail returned partial evidence. Review the specific sent message before making a decision.</p>}
        {!entry.sent && !!entry.messages?.sent.length && <ul className="iz-mail">
          {entry.messages.sent.map(email => <li key={email.id}><a href={email.url} target="_blank" rel="noreferrer">{email.subject}</a>
            <button type="button" disabled={busy} onClick={() => setPending({ kind: 'sent', entry, email })}>Review this sent reply</button></li>)}
        </ul>}
        {entry.promise && <p role="status">Waiting For open in GTD · promised by {entry.promise.date} Vancouver time.{' '}
          <a href={entry.promise.email.url} target="_blank" rel="noreferrer">Open promise email</a></p>}
        {waiting === 'fulfilled' && <p role="status">Waiting For completed.</p>}
        {waiting === 'open' && <p role="status">Waiting For open in GTD.</p>}
        {(waiting === 'uncertain' || waiting === 'pending') && <p role="status">Waiting For save awaiting verification.</p>}
        {suggested && <div>
          <p>Calendar suggestion · {suggested.time.replace('T', ' ')} Vancouver time. {suggested.summary}</p>
          <p><a href={suggested.email.url} target="_blank" rel="noreferrer">Open confirmed time email</a></p>
          {suggested.decisionId && suggested.revision && knownFolders.map(folder => <button key={folder.id} type="button" disabled={busy}
            onClick={() => onReviewSource(suggested.decisionId!, suggested.revision!, suggested.email.id, folder.id)}>Review suggested change in {folder.path}</button>)}
        </div>}
        <div className="iz-buttons">
          {!entry.started && entry.actionStatus === 'todo' && <button type="button" disabled={busy} onClick={() => setPending({ kind: 'start', entry })}>Start personal reply</button>}
          {!entry.sent && !entry.draftStatus && entry.actionStatus && entry.actionStatus !== 'done' &&
            <button type="button" disabled={busy} onClick={() => { setDraftId(operationId); setBody(''); }}>Prepare a Fastmail draft</button>}
          <button type="button" disabled={busy} onClick={() => void update(() => rpc.call('replyCheck', { operationId }))}>Check Fastmail and GTD</button>
        </div>
        {draftId === operationId && <form className="iz-reference-form" onSubmit={event => {
          event.preventDefault(); setPending({ kind: 'start', entry, draft: body }); setDraftId('');
        }}>
          <label>Draft reply text<textarea value={body} required maxLength={10000} rows={4} onChange={event => setBody(event.target.value)} /></label>
          <div><button disabled={busy}>Review draft</button></div>
        </form>}
        {(waiting === 'open' || waiting === 'promise') && !!entry.messages?.responses.length &&
          <ResponseReview entry={entry} onReview={setPending} />}
        {pending && 'entry' in pending && pending.entry.operationId === operationId && <form className="iz-card" onSubmit={event => {
          event.preventDefault();
          if (pending.kind === 'start') void update(() => rpc.call('replyStart', { operationId, ...(pending.draft ? { draft: pending.draft } : {}) }));
          else if (pending.kind === 'sent') void update(() => rpc.call('replySelectSent', { operationId, emailId: pending.email.id, copyKey: pending.email.copyKey }));
          else if (pending.kind === 'respond') void update(() => rpc.call('replyClassify', {
            operationId, emailId: pending.email.id, disposition: pending.disposition, copyKey: pending.email.copyKey,
          }));
        }}>
          <ApprovalDetails approval={pending} />
          <div className="iz-buttons"><button className="iz-primary" disabled={busy}>{confirmText(pending.kind)}</button>
            <button type="button" disabled={busy} onClick={() => setPending(undefined)}>Cancel</button></div>
        </form>}
      </section></details>;
    })}
    {offset !== null && <div><button disabled={busy} onClick={() => {
      setBusy(true);
      void rpc.call('replyList', { offset }).then(page => {
        setEntries(items => [...items, ...page.entries.filter(entry => !items.some(item => item.operationId === entry.operationId))]);
        setOffset(page.nextOffset);
      }).catch(() => setError('Could not load earlier replies.')).finally(() => setBusy(false));
    }}>Show earlier replies</button></div>}
  </section>;
}

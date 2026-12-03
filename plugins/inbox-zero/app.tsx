import React, { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { definePluginApp, useBbNavigate, useRpc, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { action, confirmation, type recoveryPreview, reviewRpc, scoutConsentText } from './review-contract.ts';
import './review.css';
import { CalendarReferenceConfirmation, CalendarReferenceForm, PendingCalendarReferences } from './reference-calendar-panel.tsx';
import { PendingReplies, ReplyCaptureForm, ReplyConfirmation } from './reply-panel.tsx';
import { RelatedMailConfirmation, RelatedMailForm } from './related-panel.tsx';
import { HistoryPanel } from './history-panel.tsx';
import { SubscriptionConfirmInteraction, SubscriptionPanel } from './subscription-panel.tsx';

type State = z.infer<typeof reviewRpc.reviewState.output>;
type Recovery = z.infer<typeof recoveryPreview>;
type Setup = z.infer<typeof reviewRpc.reviewSetup.output>;
type Decision = State['decisions'][number];
type SplitItems = z.infer<typeof reviewRpc.reviewSplit.input>['items'];
type Mode = 'capture' | 'dismiss' | 'split' | 'manual' | 'calendar' | 'related' | 'reply';

const scoutingStatus = {
  pending: 'Waiting to scout', running: 'Scouting…', complete: 'Scouted',
  unavailable: 'Scouting unavailable', failed: 'Scouting interrupted or incomplete',
};
const archiveStatus = {
  queued: 'Archive queued', retained: 'Current Fastmail placement kept',
  pending: 'Archive pending', confirmed: 'Archive verified', skipped: 'Moved in Fastmail', changed: 'Mail changed. Scout again.',
  retryable: 'Archive can be retried', permanent: 'Fastmail refused archive', uncertain: 'Archive awaiting verification',
};
function Links({ messages }: { messages: Decision['originals'] }) {
  if (!messages.length) return <p>Original links unavailable.</p>;
  return <ul className="iz-links">{messages.map(mail => <li key={mail.id}>
    <a href={mail.url} target="_blank" rel="noreferrer">{mail.subject || '(no subject)'}</a>
  </li>)}</ul>;
}

function ApprovalBox({ children, label, onConfirm, onCancel, busy }: {
  children: ReactNode; label: string; onConfirm: () => void; onCancel: () => void; busy: boolean;
}) {
  return <form className="iz-card" onSubmit={event => { event.preventDefault(); onConfirm(); }}>
    {children}
    <div className="iz-buttons">
      <button className="iz-primary" type="submit" disabled={busy}>{label}</button>
      <button type="button" onClick={onCancel} disabled={busy}>Cancel</button>
    </div>
  </form>;
}

function RecoveryDetails({ preview, folders = [] }: { preview: Recovery; folders?: { id: string; path: string }[] }) {
  const describeFolders = (ids: string[] = []) => ids.map(id => folders.find(folder => folder.id === id)?.path ?? ('Folder ID ' + id)).join(', ');
  return <>
    {preview.kind === 'capture' && <p>{preview.label}</p>}
    <Links messages={preview.originals} />
    {preview.kind === 'archive' ? <>
      <p>The archive would remove {describeFolders(preview.removedMailboxIds)}.</p>
      <p>Fastmail currently lists this email in {describeFolders(preview.currentMailboxIds)}.</p>
      <p>Keep the current placement and stop automatic archiving for this email.</p>
    </> : <>
      <p>Destination in GTD is {preview.target?.id}.</p>
      <p>{preview.observed === 'confirmed' ? 'The saved action and its receipt are verified.'
        : preview.observed === 'not_saved' ? 'GTD has a receipt showing the attempt did not save, and the exact action is absent.'
        : preview.observed === 'action_present' ? 'The exact action is present. Its save receipt is unverified.'
        : 'The exact action is absent. The earlier outcome is unverified.'}</p>
      {preview.observed !== 'confirmed' && <p>Close this attempt and keep the original email out of automatic archive. Any new capture requires a fresh approval.</p>}
    </>}
  </>;
}

function ConfirmInteraction({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const payload = confirmation.safeParse(interaction.payload).data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  if (!payload) return <p role="alert">This Inbox Zero review could not be opened.</p>;
  const enabling = payload.kind === 'enable';
  return <ApprovalBox busy={busy} label={enabling ? 'Enable Claude Code scouting' : payload.kind === 'capture' ? 'Save linked action'
    : payload.kind === 'recovery' ? 'Keep current result' : 'Dismiss decision'}
    onConfirm={() => {
      setBusy(true);
      void submit(true).catch(() => { setBusy(false); setError(true); });
    }} onCancel={() => void cancel()}>
    {enabling ? <p>{scoutConsentText}</p> : payload.kind === 'recovery' ? <RecoveryDetails preview={payload.preview} /> : <>
      <p>{payload.decision.summary}</p>
      {payload.kind === 'capture' && <p>Save “{payload.action}” in {payload.targetTitle} with these original links.</p>}
      <Links messages={payload.decision.originals} />
      <p>Eligible originals can be archived once scouting and all their decisions are complete.</p>
    </>}
    {error && <p role="alert">Could not confirm. Check the current review state.</p>}
  </ApprovalBox>;
}

function AssignSources({ item, onSplit, onCancel }: { item: Decision; onSplit: (parts: SplitItems) => void; onCancel: () => void }) {
  const [first, setFirst] = useState('');
  const [second, setSecond] = useState('');
  const [sources, setSources] = useState(() => [item.sourceIds, item.sourceIds]);
  const titles = [first, second];
  const valid = first.trim() && second.trim() && sources.every(list => list.length) &&
    item.sourceIds.every(id => sources.some(list => list.includes(id)));
  return <form className="iz-card" onSubmit={event => {
    event.preventDefault();
    if (valid) onSplit(sources.map((sourceIds, index) => ({ summary: titles[index], sourceIds })));
  }}>
    {[setFirst, setSecond].map((setTitle, index) => <fieldset key={index}>
      <legend>{index === 0 ? 'First decision' : 'Second decision'}</legend>
      <label>Summary<input required maxLength={1200} value={titles[index]} onChange={event => setTitle(event.target.value)} /></label>
      {item.originals.map(mail => <label className="iz-check" key={mail.id}>
        <input type="checkbox" checked={sources[index].includes(mail.id)} onChange={event => {
          const checked = event.target.checked;
          setSources(previous => previous.map((list, at) => at !== index ? list :
            checked ? [...list, mail.id] : list.filter(id => id !== mail.id)));
        }} />{mail.subject}
      </label>)}
    </fieldset>)}
    <div className="iz-buttons"><button className="iz-primary" disabled={!valid}>Save split</button>
      <button type="button" onClick={onCancel}>Cancel</button></div>
  </form>;
}

function ReviewPanel() {
  const rpc = useRpc<typeof reviewRpc>();
  const navigate = useBbNavigate();
  const [repliesRefresh, setRepliesRefresh] = useState(0);
  const [calendarRefresh, setCalendarRefresh] = useState(0);
  const [setup, setSetup] = useState<Setup>();
  const [state, setState] = useState<State>();
  const [folder, setFolder] = useState('');
  const [order, setOrder] = useState<'oldest' | 'newest'>('oldest');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState('');
  const [mode, setMode] = useState<Mode>();
  const [target, setTarget] = useState('');
  const [text, setText] = useState('');
  const [manualEmail, setManualEmail] = useState('');
  const [recovery, setRecovery] = useState<Recovery>();

  async function load() {
    setError('');
    setBusy(true);
    try {
      const [configuration, current] = await Promise.all([rpc.call('reviewSetup', null), rpc.call('reviewState', null)]);
      setSetup(configuration);
      setState(current);
      setFolder(current.selected?.mailboxId ?? configuration.catalog?.folders.find(folder => folder.inbox)?.id ?? configuration.catalog?.folders[0]?.id ?? '');
      setOrder(current.selected?.order ?? 'oldest');
    } catch { setError('Could not load the review. Check Fastmail and GTD in BB Settings.'); }
    finally { setBusy(false); }
  }
  useEffect(() => { void load(); }, [rpc]);
  const scouting = state?.batch === 'loading' || state?.mail.some(value => value.scout === 'pending' || value.scout === 'running');
  useEffect(() => {
    if (!scouting || busy) return;
    const timer = setInterval(() => { void rpc.call('reviewState', null).then(setState).catch(() => {
      setError('Could not refresh Inbox Zero. Use Check again.');
    }); }, 1500);
    return () => clearInterval(timer);
  }, [rpc, scouting, busy]);

  const active = state?.decisions.find(item => item.id === selected) ?? state?.decisions[0];
  const matchingTarget = setup?.targets.find(destination => JSON.stringify([destination.kind, destination.source, destination.id]) === target);
  const start = (event: FormEvent) => {
    event.preventDefault();
    if (!setup?.catalog || !folder) return;
    void change(() => rpc.call('reviewStart', { accountId: setup.catalog!.accountId, mailboxId: folder, order }));
  };
  async function change(run: () => Promise<State>) {
    setMode(undefined); setRecovery(undefined); setBusy(true); setError('');
    try { setState(await run()); }
    catch { setError('The change could not be confirmed. Check again before retrying.'); }
    finally { setBusy(false); }
  }
  async function inspect(operationId: string) {
    setBusy(true); setError(''); setMode(undefined); setRecovery(undefined);
    try { setRecovery(await rpc.call('reviewInspectRecovery', { operationId })); }
    catch { setError('Could not verify the current provider state. Check the source and inspect again.'); }
    finally { setBusy(false); }
  }
  function review(mode: Mode) {
    setMode(mode); setText(active?.action ?? '');
  }
  async function open(emailId: string) {
    setBusy(true); setError('');
    try {
      const { threadId } = await rpc.call('reviewOpenThread', { emailId });
      if (threadId) navigate.toThread(threadId);
      else setError('The discussion thread could not be confirmed. Check again before opening it.');
    } catch { setError('The discussion thread could not be opened.'); }
    finally { setBusy(false); }
  }
  const orderedOriginals = active && [...active.originals].sort((a, b) =>
    (Date.parse(a.receivedAt) - Date.parse(b.receivedAt)) * (state?.selected?.order === 'newest' ? -1 : 1) || a.id.localeCompare(b.id));
  return <main className="iz-review" aria-busy={busy}>
    <nav aria-label="Inbox Zero"><a href="/plugins/inbox-zero/subscriptions">Subscriptions</a> · <a href="/plugins/inbox-zero/history">Folder history</a></nav>
    {error && <p role="alert" className="iz-error">{error}</p>}
    {!setup && busy && <p role="status">Loading folder and GTD access…</p>}
    {!setup?.available && !busy && <>
      <p>Connect a Fastmail JMAP mail token in BB Settings to review a folder.</p>
      <button type="button" onClick={() => void load()}>Check again</button>
    </>}
    {setup?.available && <>
      {!setup.scouting && <p>Automatic scouting is off. To enable it, open Inbox Zero Configuration in BB Settings.</p>}
      <form className="iz-scope" onSubmit={start}>
        <label>Folder<select value={folder} onChange={event => setFolder(event.target.value)}>
          {setup.catalog?.folders.map(item => <option key={item.id} value={item.id}>{item.path}</option>)}
        </select></label>
        <label>Order<select value={order} onChange={event => setOrder(event.target.value === 'newest' ? 'newest' : 'oldest')}>
          <option value="oldest">Oldest first</option><option value="newest">Newest first</option>
        </select></label>
        <button className="iz-primary" disabled={!folder || busy}>Start review</button>
      </form>
    </>}
    <div role="status" aria-live="polite">
      {state?.batch === 'empty' && <p>No messages in this batch.</p>}
      {state?.batch === 'unavailable' && <p>The batch could not be loaded. Choose a folder and start again.</p>}
      {state?.batch === 'loading' && <p>Loading the selected folder…</p>}
    </div>
    <PendingReplies key={'replies-' + repliesRefresh} folders={setup?.catalog?.folders ?? []}
      onChanged={() => void rpc.call('reviewState', null).then(setState).catch(() => {})}
      onReviewSource={(id, revision, emailId, mailboxId) => {
        setFolder(mailboxId);
        void change(() => rpc.call('reviewSourceStart', { id, revision, emailId, mailboxId }));
      }} />
    <PendingCalendarReferences key={'calendar-' + calendarRefresh} onChanged={() => void rpc.call('reviewState', null).then(setState).catch(() => {})} />
    {!!state?.recovery.length && <section className="iz-card" aria-label="Operations awaiting verification">
      <h2>Awaiting verification</h2>
      {state.recovery.map(item => <div key={item.operationId} className="iz-buttons">
        <button type="button" disabled={busy} onClick={() => void inspect(item.operationId)}>
          {item.kind === 'archive' ? 'Inspect archive' : 'Inspect capture'} · {item.label}
        </button>
      </div>)}
      <button type="button" disabled={busy} onClick={() => void change(() => rpc.call('reviewRecheck', null))}>Check pending results</button>
      {recovery && <ApprovalBox busy={busy} label="Keep current result" onCancel={() => setRecovery(undefined)}
        onConfirm={() => void change(() => rpc.call('reviewCloseRecovery', { operationId: recovery.operationId, evidence: recovery.evidence }))}>
        <RecoveryDetails preview={recovery} folders={setup?.catalog?.folders} />
      </ApprovalBox>}
    </section>}
    {state?.mail.length ? <section aria-label="Email in this batch">
      <ul className="iz-mail">
        {state.mail.map(entry => <li key={entry.emailId}>
          <div>{entry.original ? <a href={entry.original.url} target="_blank" rel="noreferrer">{entry.original.subject || '(no subject)'}</a> : 'Original link pending'}
            <small>{scoutingStatus[entry.scout]}{entry.archive && ' · ' + archiveStatus[entry.archive]}</small>
            {entry.subscriptionBlocked && <small>Archive is waiting on a <a href="/plugins/inbox-zero/subscriptions">subscription decision</a>.</small>}</div>
          <div className="iz-buttons">
            <button type="button" onClick={() => void open(entry.emailId)} disabled={busy}>Open discussion</button>
            {entry.original && <button type="button" disabled={busy}
              onClick={() => { setManualEmail(entry.emailId); setText(''); setMode('manual'); }}>Add finding</button>}
          </div>
        </li>)}
      </ul>
      {mode === 'manual' && <ApprovalBox busy={busy} label="Add finding" onCancel={() => setMode(undefined)}
        onConfirm={() => {
          if (text.trim()) void change(() => rpc.call('reviewRecord', { emailId: manualEmail, findings: [{ summary: text, sourceIds: [manualEmail] }] }));
        }}>
        <label>Finding<textarea maxLength={1200} rows={3} value={text} onChange={event => setText(event.target.value)} /></label>
        <p>Incomplete scouting keeps this email in the selected folder.</p>
      </ApprovalBox>}
      <div className="iz-buttons">
        {!state.recovery.length && (state.mail.some(mail => ['pending', 'uncertain', 'retryable'].includes(mail.archive ?? '')) ||
          state.decisions.some(item => item.state === 'approved')) &&
          <button type="button" disabled={busy} onClick={() => void change(() => rpc.call('reviewRecheck', null))}>Check pending results</button>}
        {state.mail.length === 5 && <button type="button" disabled={busy || scouting} onClick={() => void change(() => rpc.call('reviewNext', null))}>Next email batch</button>}
      </div>
    </section> : null}
    {active && <section className="iz-card" aria-label="Review decision">
      {state && state.decisions.length > 1 && <label>Decision<select value={active.id} onChange={event => { setSelected(event.target.value); setMode(undefined); }}>
        {state?.decisions.map(decision => <option value={decision.id} key={decision.id}>{decision.summary}</option>)}
      </select></label>}
      <p>{active.summary}</p>
      {active.uncertainty && <p role="status">{active.uncertainty}</p>}
      <Links messages={active.originals} />
      {!!active.reviewNeeded?.length && <section aria-label="Originals awaiting their own review">
        <p>These emails need review in their Fastmail folders before archive.</p>
        <ul className="iz-mail">{active.reviewNeeded.map(({ original, mailboxIds }) => {
          const choices = setup?.catalog?.folders.filter(folder => mailboxIds.includes(folder.id)) ?? [];
          return <li key={original.id}>
            <a href={original.url} target="_blank" rel="noreferrer">{original.subject || '(no subject)'}</a>
            {choices.length ? <div className="iz-buttons">{choices.map(choice =>
              <button type="button" key={choice.id} disabled={busy} onClick={() => {
                setFolder(choice.id);
                void change(() => rpc.call('reviewSourceStart', { id: active.id, revision: active.revision,
                  emailId: original.id, mailboxId: choice.id }));
              }}>Review in {choice.path}</button>)}</div>
              : <small>Open the original in Fastmail to find its folder, then start a review there in BB.</small>}
          </li>;
        })}</ul>
      </section>}
      {active.action && mode !== 'capture' && active.state === 'open' && <p>Suggested action: {active.action}</p>}
      {active.state === 'settled' && <p role="status">{active.replyVerified ? 'Linked reply action verified in GTD.'
        : active.calendarReferenceVerified ? 'Calendar and reference changes verified.'
        : active.keptAfterCalendar ? 'Calendar and reference decision resolved. The originals are kept.'
        : active.outcome === 'confirmed' ? 'Linked action verified in GTD.'
        : active.outcome === 'retained' ? 'Current GTD action kept.' : 'Decision dismissed.'}</p>}
      {active.recoveryBlocked && active.state === 'open' && <p role="status">A linked effect is awaiting verification.</p>}
      {active.state === 'approved' && <p role="status">Capture {active.outcome === 'retryable' ? 'can be retried' : 'awaiting verification'}. Use Check pending results.</p>}
      {active.outcome === 'permanent' && <p role="alert">Could not save the action. Check the GTD destination.</p>}
      {active.state === 'open' && !mode && <div className="iz-buttons">
        <button className="iz-primary" disabled={busy || active.recoveryBlocked || !setup?.targets.length} onClick={() => review('capture')}>Review GTD action</button>
        <button disabled={busy || active.recoveryBlocked} onClick={() => review('dismiss')}>Dismiss</button>
        <button disabled={busy} onClick={() => review('split')}>Split</button>
        {orderedOriginals?.[0] &&
          <button disabled={busy} onClick={() => void open(orderedOriginals[0].id)}>Open discussion</button>}
      </div>}
      {mode === 'capture' && <ApprovalBox busy={busy} label="Save linked action" onCancel={() => setMode(undefined)}
        onConfirm={() => {
          const proposed = action.safeParse(text).data;
          if (!matchingTarget || !proposed || active.originals.length !== active.sourceIds.length) {
            setError('Choose an available GTD destination and enter an action with verified originals.'); return;
          }
          const { kind, source, id } = matchingTarget;
          void change(() => rpc.call('reviewApprove', { id: active.id, revision: active.revision, target: { kind, source, id }, action: proposed }));
        }}>
        <label>Action<input maxLength={400} required autoFocus value={text} onChange={event => setText(event.target.value)} /></label>
        <label>GTD destination<select value={target} required onChange={event => setTarget(event.target.value)}>
          <option value="">Choose an Area or project</option>
          {setup?.targets.map(item => {
            const key = JSON.stringify([item.kind, item.source, item.id]);
            return <option key={key} value={key}>{item.title} · {item.kind === 'area' ? 'Area' : 'Project'}</option>;
          })}
        </select></label>
        {!setup?.targetsComplete && <p>GTD returned a partial destination list.</p>}
        <p>Save the action with the original links above. Eligible originals can then be archived after their remaining decisions settle.</p>
      </ApprovalBox>}
      {mode === 'dismiss' && <ApprovalBox busy={busy} label="Confirm dismissal" onCancel={() => setMode(undefined)}
        onConfirm={() => void change(() => rpc.call('reviewDismiss', { id: active.id, revision: active.revision }))}>
        <p>Settle this decision without saving an action. Eligible originals can be archived after their remaining decisions settle.</p>
      </ApprovalBox>}
      {active.state === 'open' && active.originals.length > 0 && !active.recoveryBlocked && mode !== 'calendar' &&
        <div><button type="button" disabled={busy} onClick={() => setMode('calendar')}>Review calendar and reference</button></div>}
      {mode === 'calendar' && <CalendarReferenceForm key={active.id + ':' + active.revision} decision={active}
        onCancel={() => setMode(undefined)} onSaved={() => {
          setCalendarRefresh(value => value + 1);
          void change(() => rpc.call('reviewState', null));
        }} />}
      {active.state === 'open' && active.originals.length > 0 && active.sourceIds.length < 5 && !active.recoveryBlocked && mode !== 'related' &&
        <div><button type="button" disabled={busy} onClick={() => setMode('related')}>Find related emails</button></div>}
      {mode === 'related' && <RelatedMailForm key={active.id + ':' + active.revision} decision={active} scouting={Boolean(setup?.scouting)}
        onCancel={() => setMode(undefined)} onChanged={() => void change(() => rpc.call('reviewState', null))} />}
      {active.state === 'open' && active.originals.length > 0 && !active.recoveryBlocked && mode !== 'reply' &&
        <div><button type="button" disabled={busy || !setup?.targets.length} onClick={() => setMode('reply')}>Capture reply action</button></div>}
      {mode === 'reply' && <ReplyCaptureForm key={active.id + ':' + active.revision} decision={active}
        targets={setup?.targets ?? []} onCancel={() => setMode(undefined)} onSaved={() => {
          setRepliesRefresh(value => value + 1);
          void change(() => rpc.call('reviewState', null));
        }} />}
      {mode === 'split' && <AssignSources item={active} onCancel={() => setMode(undefined)}
        onSplit={items => void change(() => rpc.call('reviewSplit', { id: active.id, revision: active.revision, items }))} />}
    </section>}
    {!busy && setup?.available && !setup.targets.length && <p>Check your GTD source in BB Settings to capture actions.</p>}
  </main>;
}

export default definePluginApp(app => {
  app.slots.navPanel({ id: 'review', path: 'inbox-zero', title: 'Inbox Zero', icon: 'Inbox', component: ReviewPanel });
  app.slots.navPanel({ id: 'history', path: 'history', title: 'Folder history', icon: 'ChartLine', component: HistoryPanel });
  app.slots.navPanel({ id: 'subscriptions', path: 'subscriptions', title: 'Subscriptions', icon: 'MailMinus', component: SubscriptionPanel });
  app.slots.pendingInteraction({ id: 'confirm-subscription', component: SubscriptionConfirmInteraction });
  app.slots.pendingInteraction({ id: 'confirm-inbox-zero-reply', component: ReplyConfirmation });
  app.slots.pendingInteraction({ id: 'confirm-related-mail', component: RelatedMailConfirmation });
  app.slots.pendingInteraction({ id: 'confirm-calendar-reference', component: CalendarReferenceConfirmation });
  app.slots.pendingInteraction({ id: 'confirm-inbox-zero', component: ConfirmInteraction });
});

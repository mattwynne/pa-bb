import React, { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { definePluginApp, experimental_Icon as Icon, useBbNavigate, useRpc, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { action, confirmation, isPaperworkFolder, projectOutcome, type recoveryPreview, reviewRpc, scoutConsentText } from './review-contract.ts';
import { calendarZone } from './vancouver.ts';
import './review.css';
import { CalendarReferenceConfirmation, CalendarReferenceForm, PendingCalendarReferences } from './reference-calendar-panel.tsx';
import { PendingReplies, ReplyCaptureForm, ReplyConfirmation } from './reply-panel.tsx';
import { RelatedMailConfirmation, RelatedMailForm } from './related-panel.tsx';
import { HistoryPanel } from './history-panel.tsx';
import { ReviewSubscriptions, SubscriptionConfirmInteraction } from './subscription-panel.tsx';
import { CommandConfirmInteraction, CommandPanel, CommandRecovery } from './command-panel.tsx';

type State = z.infer<typeof reviewRpc.reviewState.output>;
type Recovery = z.infer<typeof recoveryPreview>;
type Setup = z.infer<typeof reviewRpc.reviewSetup.output>;
type Decision = State['decisions'][number];
type SplitItems = z.infer<typeof reviewRpc.reviewSplit.input>['items'];
type Mode = 'capture' | 'dismiss' | 'split' | 'manual' | 'calendar' | 'related' | 'reply' | 'project_offer' | 'project';
type Paperwork = z.infer<typeof reviewRpc.reviewPaperworkPreview.output>;
type Corrections = z.infer<typeof reviewRpc.reviewCorrectionOptions.output>;
type PriorAction = NonNullable<z.infer<typeof reviewRpc.reviewPriorAction.output>>;
const targetKey = ({ kind, source, id }: { kind: string; source: string; id: string }) => JSON.stringify([kind, source, id]);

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
    {preview.kind !== 'capture' ? <>
      <p>{preview.kind === 'filing' ? 'Filing in Paperwork would remove ' : 'The archive would remove '}{describeFolders(preview.removedMailboxIds)}.</p>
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
function PaperworkDetails({ preview }: { preview: Paperwork }) {
  return <><Links messages={[preview.original]} /><p>Move this email from {preview.from} to {preview.to}. Its other memberships and open decisions stay in place.</p></>;
}

function ConfirmInteraction({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const payload = confirmation.safeParse(interaction.payload).data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  if (!payload) return <p role="alert">This Inbox Zero review could not be opened.</p>;
  const enabling = payload.kind === 'enable';
  return <ApprovalBox busy={busy} label={enabling ? 'Enable Claude Code scouting' : payload.kind === 'capture' ? payload.project ? 'Create linked project' : payload.correction ? 'Save action correction' : payload.additionalAction ? 'Create another linked action' : 'Save linked action'
    : payload.kind === 'recovery' ? 'Keep current result' : payload.kind === 'paperwork' ? 'File in Paperwork' : payload.decision.hints?.kind === 'news' ? 'Acknowledge news' : 'Dismiss decision'}
    onConfirm={() => {
      setBusy(true);
      void submit(true).catch(() => { setBusy(false); setError(true); });
    }} onCancel={() => void cancel()}>
    {enabling ? <p>{scoutConsentText}</p> : payload.kind === 'recovery' ? <RecoveryDetails preview={payload.preview} /> :
      payload.kind === 'paperwork' ? <PaperworkDetails preview={payload.preview} /> : <>
      <p>{payload.decision.summary}</p>
      {payload.kind === 'capture' && <>
        {payload.project && <p>Create {payload.project} in the {payload.targetTitle} Area.</p>}
        {payload.correction && <p>Current action · {payload.correction.previous}</p>}
        {payload.additionalAction && <p>This creates a separate action and leaves the earlier action in place.</p>}
        <p>Save “{payload.action}” {payload.project ? 'as the initial project action' : 'in ' + payload.targetTitle} with these original links.</p>
      </>}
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

function LegacySubscriptions() {
  const navigate = useBbNavigate();
  useEffect(() => navigate.toPluginPanel('inbox-zero', { replace: true }), [navigate]);
  return <a href="/plugins/inbox-zero/inbox-zero">Open Review</a>;
}

function ReviewPanel() {
  const rpc = useRpc<typeof reviewRpc>();
  const navigate = useBbNavigate();
  const [repliesRefresh, setRepliesRefresh] = useState(0);
  const [calendarRefresh, setCalendarRefresh] = useState(0);
  const [commandRefresh, setCommandRefresh] = useState(0);
  const [setup, setSetup] = useState<Setup>();
  const [state, setState] = useState<State>();
  const [folder, setFolder] = useState('');
  const [order, setOrder] = useState<'oldest' | 'newest'>('oldest');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const focus = useRef<HTMLElement>(null);
  const moveFocus = useRef(false);
  const [mode, setMode] = useState<Mode>();
  const [target, setTarget] = useState('');
  const [text, setText] = useState('');
  const [manualEmail, setManualEmail] = useState('');
  const [recovery, setRecovery] = useState<Recovery>();
  const [paperwork, setPaperwork] = useState<Paperwork>();
  const [project, setProject] = useState('');
  const [corrections, setCorrections] = useState<Corrections>();
  const [line, setLine] = useState('');
  const [purpose, setPurpose] = useState<'normal' | 'someday' | 'agenda' | 'defer' | 'prior' | 'additional'>('normal');
  const [prior, setPrior] = useState<{ id: string; revision: number; result: PriorAction | null }>();
  const [priorRefresh, setPriorRefresh] = useState(0);

  async function load() {
    setError('');
    setBusy(true);
    try {
      const [configuration, current] = await Promise.all([rpc.call('reviewSetup', null), rpc.call('reviewState', null)]);
      setSetup(configuration);
      setState(current);
      setFolder((current.selected ?? current.legacyScope)?.mailboxId ?? configuration.catalog?.folders.find(folder => folder.inbox)?.id ?? configuration.catalog?.folders[0]?.id ?? '');
      setOrder((current.selected ?? current.legacyScope)?.order ?? 'oldest');
    } catch { setError('Could not load the review. Check Fastmail and GTD in BB Settings.'); }
    finally { setBusy(false); }
  }
  useEffect(() => { void load(); }, [rpc]);
  const scouting = state?.navigation?.scouting ?? state?.batch === 'loading';
  useEffect(() => {
    if (!scouting || busy) return;
    let ignore = false;
    let reading = false;
    const timer = setInterval(() => {
      if (reading) return;
      reading = true;
      void rpc.call('reviewState', null).then(value => { if (!ignore) setState(value); }).catch(() => {
        if (!ignore) setError('Could not refresh the review. Use Check again.');
      }).finally(() => { reading = false; });
    }, 1500);
    return () => { ignore = true; clearInterval(timer); };
  }, [rpc, scouting, busy]);

  const cursor = state?.navigation?.current;
  const cursorKey = cursor?.kind === 'finding' ? cursor.id : cursor?.kind === 'subscription' ? 'subscription:' + cursor.emailId
    : cursor?.kind === 'original' ? 'original:' + cursor.mail.emailId : '';
  const active = cursor?.kind === 'finding' ? state?.decisions.find(item => item.id === cursor.id) : undefined;
  const fallback = cursor?.kind === 'original' ? cursor.mail : undefined;
  const activeSubscription = cursor?.kind === 'subscription' ? cursor.emailId : undefined;
  useEffect(() => {
    if (moveFocus.current && !scouting && !busy) {
      focus.current?.focus();
      moveFocus.current = false;
    }
  }, [cursorKey, busy, scouting]);
  const priorId = active?.previousCapture && !active.related ? active.id : undefined;
  const priorRevision = priorId ? active?.revision : undefined;
  const checkedPrior = prior?.id === priorId && prior?.revision === priorRevision ? prior?.result : undefined;
  useEffect(() => {
    if (!priorId || !priorRevision) return;
    let ignore = false;
    void rpc.call('reviewPriorAction', { id: priorId, revision: priorRevision }).then(result => {
      if (!ignore) setPrior({ id: priorId, revision: priorRevision, result });
    }).catch(() => { if (!ignore) setPrior({ id: priorId, revision: priorRevision, result: null }); });
    return () => { ignore = true; };
  }, [rpc, priorId, priorRevision, priorRefresh]);
  const inboxPath = setup?.catalog?.folders.find(item => item.inbox)?.path;
  const matchingTarget = setup?.targets.find(destination => targetKey(destination) === target);
  const start = (event: FormEvent) => {
    event.preventDefault();
    if (!setup?.catalog || !folder) return;
    void change(() => rpc.call('reviewStart', { accountId: setup.catalog!.accountId, mailboxId: folder, order }));
  };
  async function change(run: () => Promise<State>) {
    moveFocus.current = true;
    setMode(undefined); setRecovery(undefined); setPaperwork(undefined); setBusy(true); setError('');
    try { setState(await run()); }
    catch {
      setError('The change could not be confirmed. Check again before retrying.');
      if (purpose === 'prior') { setPrior(undefined); setPriorRefresh(value => value + 1); }
    }
    finally { setBusy(false); }
  }
  async function inspect(operationId: string) {
    setBusy(true); setError(''); setMode(undefined); setRecovery(undefined);
    try { setRecovery(await rpc.call('reviewInspectRecovery', { operationId })); }
    catch { setError('Could not verify the current provider state. Check the source and inspect again.'); }
    finally { setBusy(false); }
  }
  function review(mode: Mode, choice: typeof purpose = 'normal', destination = active?.suggestedTarget) {
    setMode(mode); setPurpose(choice); setCorrections(undefined); setLine('');
    const wording = active?.action ?? '';
    setText(choice === 'defer' && wording ? 'Decide whether to ' + wording.charAt(0).toLowerCase() + wording.slice(1) : wording);
    setTarget(destination ? targetKey(destination) : '');
  }
  function previousCorrection() {
    if (!active?.previousCapture) return;
    const destination = active.previousCapture;
    review('capture', 'prior');
    setTarget(targetKey(destination));
    if (checkedPrior?.state === 'verified') {
      const { version, line, previous } = checkedPrior.correction;
      setCorrections({ version, actions: [{ line, text: previous }] });
      setLine(String(line));
    } else void chooseCorrection(destination);
  }
  async function chooseCorrection(destination: z.infer<typeof reviewRpc.reviewCorrectionOptions.input> | undefined = matchingTarget) {
    if (!destination) return;
    setBusy(true); setError('');
    try {
      const { kind, source, id } = destination;
      const options = await rpc.call('reviewCorrectionOptions', { kind, source, id });
      setCorrections(options);
      const previous = active?.hints?.existingAction;
      const matches = previous ? options.actions.filter(row => row.text === previous || row.text.startsWith(previous + ' [')) : [];
      setLine(matches.length === 1 ? String(matches[0].line) : '');
    } catch { setError('Could not read the current actions in this GTD destination.'); }
    finally { setBusy(false); }
  }
  async function previewPaperwork(emailId: string) {
    setBusy(true); setError(''); setMode(undefined);
    try { setPaperwork(await rpc.call('reviewPaperworkPreview', { emailId })); }
    catch { setError('Could not verify this email and its Paperwork destination. Check its current folder in Fastmail.'); }
    finally { setBusy(false); }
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
  const reloadReview = async () => {
    try { setState(await rpc.call('reviewState', null)); }
    catch { setError('Could not refresh the review. Use Check again.'); }
  };
  const reloadCommands = async () => {
    await reloadReview();
    setCommandRefresh(value => value + 1);
  };
  const menuButton = (label: string, icon: React.ComponentProps<typeof Icon>['name'], onClick: () => void, disabled = busy) =>
    <button type="button" disabled={disabled} onClick={onClick}><Icon name={icon} aria-hidden="true" />{label}</button>;
  const decisionKind = active?.hints?.kind;
  const canCapture = Boolean(setup?.targets.length);
  const capturePurpose = decisionKind === 'agenda' ? 'agenda' : decisionKind === 'someday' ? 'someday' : 'normal';
  const calendar = active?.hints?.calendar;
  const reference = active?.hints?.reference;
  const calendarChoices = active?.suggestedCalendar?.events ?? [];
  const concreteEvent = calendarChoices.length === 1 && !active?.suggestedCalendar?.incomplete ? calendarChoices[0] : undefined;
  const activeCalendar = active && (calendar || reference || active.state === 'approved');
  const softBlocked = active?.state !== 'open' || Boolean(active.recoveryBlocked);
  const dismissal = decisionKind === 'news' ? 'Acknowledge news' : decisionKind === 'quick_done' ? 'Mark handled' : 'Dismiss decision';
  const primaryIsDismissal = ['news', 'quick_done'].includes(decisionKind ?? '') || (!canCapture && !calendar && !reference);
  const sourceItems = active?.originals ?? (fallback?.original ? [fallback.original] : []);
  const commandAnchor = active && (active.originals.find(mail => state?.mail.some(row => row.emailId === mail.id && row.commandReview))
    ?? (active.commands ? active.originals[0] : undefined));
  const commandFallback = fallback?.commandReview ? fallback : undefined;
  const commandSubscription = state?.mail.find(mail => mail.commandReview && mail.emailId === activeSubscription)?.original;
  const fileable = (emailId: string) => state?.mail.some(entry => entry.emailId === emailId && entry.paperwork !== 'confirmed') &&
    setup?.catalog?.folders.some(box => isPaperworkFolder(box.path, inboxPath) && box.id !== state?.selected?.mailboxId);
  const sourceLinks = sourceItems.length ? <ul className="iz-links iz-source-list">{sourceItems.map(mail => <li className="iz-source" key={mail.id}>
    <a href={mail.url} target="_blank" rel="noreferrer">{mail.subject || '(no subject)'}</a>
    <button type="button" disabled={busy} onClick={() => void open(mail.id)} aria-label={'Discuss ' + (mail.subject || 'original email')}>Discussion</button>
  </li>)}</ul> : <p>Original link unavailable.</p>;
  return <main className="iz-review" aria-busy={busy}>
    <nav aria-label="Inbox Zero"><a href="/plugins/inbox-zero/history">Folder history</a></nav>
    {error && <p role="alert" className="iz-error">{error} <button type="button" onClick={() => void load()}>Check again</button></p>}
    {!setup && busy && <p role="status">Loading folder and GTD access…</p>}
    {setup && !setup.available && !busy && <>
      <p>Connect a Fastmail JMAP mail token in BB Settings to review a folder.</p>
      <button type="button" onClick={() => void load()}>Check again</button>
    </>}
    {setup?.available && <>
      <form className="iz-scope" onSubmit={start}>
        <label>Folder<select value={folder} onChange={event => setFolder(event.target.value)}>
          {setup.catalog?.folders.map(item => <option key={item.id} value={item.id}>{item.path}</option>)}
        </select></label>
        <label>Order<select value={order} onChange={event => setOrder(event.target.value === 'newest' ? 'newest' : 'oldest')}>
          <option value="oldest">Oldest first</option><option value="newest">Newest first</option>
        </select></label>
        <button className={state?.selected ? undefined : 'iz-primary'} disabled={!folder || busy}>Start review</button>
      </form>
    </>}
    <section ref={focus} className="iz-current" tabIndex={-1} aria-label="Current decision">
    {scouting && <p role="status">Scouting the selected folder…</p>}
    {state?.batch === 'unavailable' && !scouting && <p role="alert">Could not load the next emails. Check Fastmail and retry.</p>}
    {state?.navigation?.end === 'clear' && <p role="status">The round is clear.</p>}
    {state?.navigation?.end === 'outstanding' && <p role="status">You’ve reached the end of the folder. Decisions remain open.</p>}
    {active && commandAnchor && <section className="iz-card" aria-label="Review conversation">
      <p className="iz-summary">{active.summary}</p>
      <Links messages={active.originals} />
      {active.changes && <details className="iz-other" open>
        <summary>What changed</summary>
        <p>Previously reviewed: {active.changes.previous}</p>
        {!!active.changes.newOriginals.length && <Links messages={active.changes.newOriginals} />}
      </details>}
      {active.uncertainty && <p role="status">{active.uncertainty}</p>}
      {active.coverage?.incomplete && <p role="status">Conversation coverage is incomplete. Fastmail reported {active.coverage.total} messages.</p>}
      <button className="iz-chat" type="button" disabled={busy} onClick={() => void open(commandAnchor.id)}>Chat about this</button>
      <CommandPanel key={active.id + ':' + active.revision} commandRef={{ emailId: commandAnchor.id, id: active.id, revision: active.revision }}
        refresh={commandRefresh} onChanged={reloadCommands} />
      {active.related && <details className="iz-other"><summary>Possible related emails</summary>
        <RelatedMailForm key={active.id + ':' + active.revision} decision={active} scouting={Boolean(setup?.scouting)}
          onCancel={() => setMode(undefined)} onChanged={() => void reloadReview()} />
      </details>}
    </section>}
    {active && !commandAnchor && <section className="iz-card" aria-label="Review decision">
      <p className="iz-summary">{active.summary}</p>
      {sourceLinks}
      {active.uncertainty && <p role="status">{active.uncertainty}</p>}
      {active.related && mode !== 'related' && <p>{active.related.matches.length
        ? 'Which of the possible related emails belong to this decision?' : 'The related mail search was incomplete. Review the current originals or search again.'}</p>}
      {!mode && !active.related && active.suggestedTarget && <p>
        <strong>{active.suggestedTarget.title}</strong>{active.suggestedTarget.areas?.length ? ' · ' + active.suggestedTarget.areas.join(', ') : ''}
        {' '}· {active.suggestedTarget.basis === 'correspondence' ? 'linked in GTD correspondence'
          : active.suggestedTarget.basis === 'named_area' ? 'the email names this Area' : 'the email names this destination'}.
      </p>}
      {!mode && !active.related && active.destinationScout?.incomplete && <p role="status">Destination scouting was incomplete. You can choose from the available GTD destinations.</p>}
      {!mode && !active.related && calendar && <section aria-label="Proposed calendar change">
        {concreteEvent ? <dl className="iz-change-fields">
          <dt>Current time</dt><dd>{concreteEvent.start.replace('T', ' ')} {calendarZone(concreteEvent.timeZone)} · {concreteEvent.calendarName}</dd>
          <dt>Proposed time</dt><dd>{calendar.proposedStart.replace('T', ' ')} Vancouver time</dd>
        </dl> : <p>{calendarChoices.length > 1 ? 'Which event should move?' : 'Which existing event does this email correct?'} Proposed time {calendar.proposedStart.replace('T', ' ')} Vancouver time.</p>}
        {reference && <p>Update {active.suggestedCalendar?.note?.path ?? reference.title} under {reference.heading}.</p>}
      </section>}
      {!mode && !active.related && !calendar && reference && <p>Update {active.suggestedCalendar?.note?.path ?? reference.title} under {reference.heading}.</p>}
      {!!active.reviewNeeded?.length && <details className="iz-other">
        <summary>Originals to verify before archive</summary>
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
      </details>}
      {active.state === 'approved' && <p role="status">This decision has a pending result. Check the operation before approving another change.</p>}
      {active.recoveryBlocked && active.state === 'open' && <p role="status">A linked operation is awaiting verification.</p>}
      {active.outcome === 'permanent' && <p role="alert">Could not save the action. Check the GTD destination.</p>}
      {!mode && active.state === 'approved' && active.outcome && <div>
        <button className="iz-primary" type="button" disabled={busy} onClick={() => void change(() => rpc.call('reviewRecheck', null))}>Check pending results</button>
      </div>}
      {!mode && active.related && !softBlocked && <div><button type="button" className="iz-primary" disabled={busy}
        onClick={() => setMode('related')}>Review possible originals</button></div>}
      {!mode && !paperwork && !active.related && !softBlocked && <>
        {active.previousCapture ? <>
          <p role="status">{checkedPrior === undefined ? 'Checking the earlier GTD capture…' : checkedPrior?.state === 'verified'
            ? 'An earlier action for this decision was verified in GTD.' : 'Choose the earlier action from the current GTD actions.'}</p>
          <div><button type="button" className="iz-primary" disabled={busy || checkedPrior === undefined}
            onClick={previousCorrection}>{checkedPrior?.state === 'verified' ? 'Review previous action correction' : 'Choose an existing action'}</button></div>
        </> : calendar || reference ? <div><button type="button" className="iz-primary" disabled={busy}
          onClick={() => setMode('calendar')}>{calendar ? concreteEvent ? 'Review time correction' : 'Choose the event' : 'Review reference update'}</button></div>
        : primaryIsDismissal ? <div><button type="button" className="iz-primary" disabled={busy}
          onClick={() => review('dismiss')}>{dismissal}</button></div>
        : decisionKind === 'new_project' ? <div><button type="button" className="iz-primary" disabled={busy}
          onClick={() => review('project_offer')}>Review project proposal</button></div>
        : (active.destinationScout?.matches.length ?? 0) > 1 ? <fieldset className="iz-destination-options">
          <legend>Which GTD destination fits {active.action ? 'this action' : 'this decision'}?</legend>
          {active.destinationScout?.matches.map(candidate => <button type="button" key={targetKey(candidate)} disabled={busy}
            onClick={() => review('capture', capturePurpose, candidate)}>{candidate.title}
            {candidate.areas?.length ? ' · ' + candidate.areas.join(', ') : ''} · {candidate.basis === 'correspondence' ? 'Linked original' : candidate.id}</button>)}
        </fieldset> : <div><button type="button" className="iz-primary" disabled={busy}
          onClick={() => review('capture', capturePurpose)}>{active.action ?? 'Review GTD action'}</button></div>}
        <details className="iz-other">
          <summary>Other actions</summary>
          <div className="iz-menu-actions">
            {!primaryIsDismissal && menuButton(dismissal, 'Check', () => review('dismiss'))}
            {canCapture && !active.previousCapture && menuButton('Choose GTD action', 'ListTodo', () => review('capture', capturePurpose))}
            {canCapture && active.previousCapture && menuButton('Review an additional action', 'Plus', () => review('capture', 'additional'), busy || checkedPrior === undefined)}
            {canCapture && !active.previousCapture && menuButton('Capture a decision for later', 'Clock', () => review('capture', 'defer'))}
            {!active.previousCapture && decisionKind !== 'someday' && setup?.targets.some(row => row.status === 'someday') &&
              menuButton('Capture for Someday/Maybe', 'Clock', () => review('capture', 'someday'))}
            {active.originals.length > 0 && !calendar && !reference && menuButton('Review calendar and reference', 'Calendar', () => setMode('calendar'))}
            {active.originals.length > 0 && active.sourceIds.length < 5 && menuButton('Find related emails', 'Search', () => setMode('related'))}
            {active.originals.length > 0 && canCapture && menuButton('Capture reply action', 'Reply', () => setMode('reply'))}
            {menuButton('Split decision', 'Scissors', () => review('split'))}
            {active.originals.filter(mail => fileable(mail.id)).map(mail => <React.Fragment key={mail.id}>
              {menuButton('File in Paperwork' + (active.originals.length > 1 ? ' · ' + mail.subject : ''), 'Folder', () => void previewPaperwork(mail.id))}
            </React.Fragment>)}
          </div>
        </details>
      </>}
      {mode === 'project_offer' && <section className="iz-card">
        <p>Do you want a project for this outcome?</p>
        <div className="iz-buttons"><button type="button" onClick={() => {
          setProject(active.hints?.projectOutcome ?? '');
          const matches = setup?.targets.filter(row => row.kind === 'area' && row.title.toLowerCase() === active.hints?.areaTitle?.toLowerCase()) ?? [];
          setTarget(matches.length === 1 ? targetKey(matches[0]) : '');
          setMode('project');
        }}>Show project proposal</button><button type="button" onClick={() => review('capture')}>Capture one-off action</button>
          <button type="button" onClick={() => setMode(undefined)}>Back</button></div>
      </section>}
      {(mode === 'capture' || mode === 'project') && <ApprovalBox busy={busy} label={mode === 'project' ? 'Create linked project' : purpose === 'additional' ? 'Create another linked action' : corrections || purpose === 'prior' ? 'Save action correction' : 'Save linked action'} onCancel={() => setMode(undefined)}
        onConfirm={() => {
          const proposed = action.safeParse(text).data;
          if (!matchingTarget || !proposed || active.originals.length !== active.sourceIds.length) {
            setError('Choose an available GTD destination and enter an action with verified originals.'); return;
          }
          const { kind, source, id } = matchingTarget;
          const prior = corrections?.actions.find(row => String(row.line) === line);
          const proposedProject = mode === 'project' ? projectOutcome.safeParse(project).data : undefined;
          if ((mode === 'project' && !proposedProject) || ((corrections || purpose === 'prior') && !prior) || (purpose === 'someday' && matchingTarget.status !== 'someday')) {
            setError('Choose the exact action or a valid project outcome and destination.'); return;
          }
          void change(() => rpc.call('reviewApprove', { id: active.id, revision: active.revision, target: { kind, source, id }, action: proposed,
            ...(proposedProject ? { project: proposedProject } : {}),
            ...(purpose === 'additional' ? { additionalAction: true as const } : {}),
            ...(prior && corrections ? { correction: { line: prior.line, previous: prior.text, version: corrections.version } } : {}) }));
        }}>
        {mode === 'project' && <label>Project outcome<input required maxLength={240} value={project} onChange={event => setProject(event.target.value)} /></label>}
        <label>{mode === 'project' ? 'Initial action' : purpose === 'agenda' ? 'Agenda action' : purpose === 'defer' ? 'Decision to revisit' : 'Action'}<input maxLength={400} required autoFocus value={text} onChange={event => setText(event.target.value)} /></label>
        <label>GTD destination<select value={target} required disabled={purpose === 'prior'} onChange={event => { setTarget(event.target.value); setCorrections(undefined); setLine(''); }}>
          <option value="">Choose an Area or project</option>
          {setup?.targets.filter(item => purpose === 'prior' ? targetKey(item) === target : mode === 'project' ? item.kind === 'area' : purpose === 'someday' ? item.status === 'someday' : item.status !== 'someday').map(item => {
            const key = targetKey(item);
            return <option key={key} value={key}>{item.title} · {item.kind === 'area' ? 'Area' : item.status === 'someday' ? 'Someday/Maybe' : 'Project'}</option>;
          })}
        </select></label>
        {mode === 'capture' && !corrections && matchingTarget && purpose === 'normal' && <button type="button" disabled={busy} onClick={() => void chooseCorrection()}>Correct an existing action</button>}
        {corrections && purpose === 'prior' && checkedPrior?.state === 'verified' ? <>
          <p>Current GTD action</p><blockquote className="iz-reference-text">{checkedPrior.correction.previous}</blockquote>
        </> : corrections && <><label>Existing action<select required value={line} onChange={event => setLine(event.target.value)}>
          <option value="">Choose an exact action</option>{corrections.actions.map(row => <option key={row.line} value={row.line}>{row.text}</option>)}
        </select></label>{purpose !== 'prior' && <button type="button" onClick={() => { setCorrections(undefined); setLine(''); }}>Save as a new action instead</button>}</>}
        {purpose === 'additional' && <p>This creates a separate action and leaves the earlier action in place.</p>}
        {!setup?.targetsComplete && <p>GTD returned a partial destination list.</p>}
        <p>Save the action with the original links above. Eligible originals can then be archived after their remaining decisions settle.</p>
      </ApprovalBox>}
      {mode === 'dismiss' && <ApprovalBox busy={busy} label={active.hints?.kind === 'news' ? 'Confirm news acknowledgement' : active.hints?.kind === 'quick_done' ? 'Confirm handled' : 'Confirm dismissal'} onCancel={() => setMode(undefined)}
        onConfirm={() => void change(() => rpc.call('reviewDismiss', { id: active.id, revision: active.revision }))}>
        <p>{active.hints?.kind === 'news' ? 'Acknowledge this news across the linked originals.' : 'Settle this decision without saving an action.'} Eligible originals can be archived after their remaining decisions settle.</p>
      </ApprovalBox>}
      {activeCalendar && !mode && <PendingCalendarReferences key={active.id + ':' + calendarRefresh}
        decisionId={active.id} onChanged={() => void reloadReview()} />}
      {mode === 'calendar' && <CalendarReferenceForm key={active.id + ':' + active.revision} decision={active}
        onCancel={() => setMode(undefined)} onSaved={() => {
          setCalendarRefresh(value => value + 1);
          void change(() => rpc.call('reviewState', null));
        }} />}
      {mode === 'related' && <RelatedMailForm key={active.id + ':' + active.revision} decision={active} scouting={Boolean(setup?.scouting)}
        onCancel={() => setMode(undefined)} onChanged={() => void change(() => rpc.call('reviewState', null))} />}
      {mode === 'reply' && <ReplyCaptureForm key={active.id + ':' + active.revision} decision={active}
        targets={setup?.targets.filter(target => target.status !== 'someday') ?? []} onCancel={() => setMode(undefined)} onSaved={() => {
          setRepliesRefresh(value => value + 1);
          void change(() => rpc.call('reviewState', null));
        }} />}
      {mode === 'split' && <AssignSources item={active} onCancel={() => setMode(undefined)}
        onSplit={items => void change(() => rpc.call('reviewSplit', { id: active.id, revision: active.revision, items }))} />}
    </section>}
    {commandFallback && <section className="iz-card" aria-label="Review original">
      <p className="iz-summary">{fallback!.coverage?.incomplete ? 'Conversation coverage is incomplete.' :
        fallback!.scout === 'complete' ? 'No content changes proposed.' : 'Open the original to review its contents.'}</p>
      <Links messages={commandFallback.original ? [commandFallback.original] : []} />
      <button className="iz-chat" type="button" disabled={busy} onClick={() => void open(commandFallback.emailId)}>Chat about this</button>
      {commandFallback.original && <CommandPanel key={commandFallback.emailId}
        commandRef={{ emailId: commandFallback.emailId }} refresh={commandRefresh} onChanged={reloadCommands} />}
    </section>}
    {fallback && !commandFallback && <section className="iz-card" aria-label="Review original">
      <p className="iz-summary">{!setup?.scouting ? 'Automatic scouting is off. Open the original and add a decision to review it here.'
        : fallback.scout === 'complete' ? 'Scouting found no decision. Review the original to check whether it needs one.'
        : 'Scouting could not finish. Review the original to decide what it needs.'}</p>
      {sourceLinks}
      {!mode && !paperwork && fallback.original && <div className="iz-buttons">
        <button className="iz-primary" type="button" disabled={busy} onClick={() => {
          setManualEmail(fallback.emailId); setText(''); setMode('manual');
        }}>Add a decision</button>
        {fileable(fallback.emailId) && <details className="iz-other"><summary>Other actions</summary>
          {menuButton('File in Paperwork', 'Folder', () => void previewPaperwork(fallback.emailId))}
        </details>}
      </div>}
    </section>}
    <ReviewSubscriptions emailId={activeSubscription} refresh={cursorKey + ':' + (state?.offset ?? 0)}
      onChanged={reloadReview} onDiscussion={id => void open(id)} showEarlier
      routing={commandSubscription && <CommandPanel key={'newsletter:' + commandSubscription.id}
        commandRef={{ emailId: commandSubscription.id }} refresh={commandRefresh} onChanged={reloadCommands} />} />
      {paperwork && <ApprovalBox busy={busy} label="File in Paperwork" onCancel={() => setPaperwork(undefined)}
        onConfirm={() => void change(() => rpc.call('reviewPaperwork', { emailId: paperwork.original.id, proof: paperwork.proof }))}>
        <PaperworkDetails preview={paperwork} />
      </ApprovalBox>}
      {mode === 'manual' && <ApprovalBox busy={busy} label="Add finding" onCancel={() => setMode(undefined)}
        onConfirm={() => {
          if (text.trim()) void change(() => rpc.call('reviewRecord', { emailId: manualEmail, findings: [{ summary: text, sourceIds: [manualEmail] }] }));
        }}>
        <label>Finding<textarea maxLength={1200} rows={3} value={text} onChange={event => setText(event.target.value)} /></label>
        <p>Incomplete scouting keeps this email in the selected folder.</p>
      </ApprovalBox>}
    {state?.selected && <nav className="iz-buttons" aria-label="Decision navigation">
      <button type="button" disabled={busy || !state.navigation?.back} onClick={() => void change(() => rpc.call('reviewBack', null))}>Back</button>
      {state.navigation?.end === 'outstanding'
        ? <button type="button" disabled={busy} onClick={() => void change(() => rpc.call('reviewReturnOutstanding', null))}>Return to outstanding decisions</button>
        : <button type="button" disabled={busy || !state.navigation?.next}
          onClick={() => void change(() => rpc.call('reviewNext', null))}>{state.batch === 'unavailable' ? 'Retry loading' : 'Next'}</button>}
    </nav>}
    </section>
    <CommandRecovery refresh={commandRefresh + ':' + JSON.stringify(state?.navigation ?? null)} onChanged={reloadCommands} />
    {!!state?.recovery.length && <details className="iz-card iz-other">
      <summary>Awaiting verification</summary>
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
    </details>}
    <PendingCalendarReferences key={'calendar-' + calendarRefresh} excludeDecisionId={activeCalendar ? active.id : undefined}
      onChanged={() => void reloadReview()} />
    <PendingReplies key={'replies-' + repliesRefresh} folders={setup?.catalog?.folders ?? []}
      onChanged={() => void reloadReview()}
      onReviewSource={(id, revision, emailId, mailboxId) => {
        setFolder(mailboxId);
        void change(() => rpc.call('reviewSourceStart', { id, revision, emailId, mailboxId }));
      }} />
    {!busy && setup?.available && !setup.targets.length && <p>Check your GTD source in BB Settings to capture actions.</p>}
  </main>;
}

function NavigationIcon({ className, children }: { className?: string; children: ReactNode }) {
  return <svg className={className} width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
    {children}
  </svg>;
}

export default definePluginApp(app => {
  const reviewIcon = 'inbox-zero/review';
  const historyIcon = 'inbox-zero/history';
  app.experimental_icons.register({ name: reviewIcon, component: ({ className }) => <NavigationIcon className={className}>
    <path d="M3 13 6.5 5h11l3.5 8v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z" />
    <path d="M3 13h5l2 3h4l2-3h5" />
  </NavigationIcon> });
  app.experimental_icons.register({ name: historyIcon, component: ({ className }) => <NavigationIcon className={className}>
    <path d="M4 4v16h16M8 15l4-5 4 2 4-6" />
  </NavigationIcon> });
  app.slots.navPanel({ id: 'review', path: 'inbox-zero', title: 'Review', icon: reviewIcon, component: ReviewPanel });
  app.slots.navPanel({ id: 'history', path: 'history', title: 'Folder history', icon: historyIcon, component: HistoryPanel });
  app.slots.navPanel({ id: 'subscriptions', path: 'subscriptions', title: 'Review', icon: reviewIcon,
    experimental_hideFromNavigation: true, component: LegacySubscriptions });
  app.slots.pendingInteraction({ id: 'confirm-subscription', component: SubscriptionConfirmInteraction });
  app.slots.pendingInteraction({ id: 'confirm-inbox-zero-reply', component: ReplyConfirmation });
  app.slots.pendingInteraction({ id: 'confirm-related-mail', component: RelatedMailConfirmation });
  app.slots.pendingInteraction({ id: 'confirm-calendar-reference', component: CalendarReferenceConfirmation });
  app.slots.pendingInteraction({ id: 'confirm-inbox-zero', component: ConfirmInteraction });
  app.slots.pendingInteraction({ id: 'confirm-inbox-zero-commands', component: CommandConfirmInteraction });
});

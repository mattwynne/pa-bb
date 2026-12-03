import React, { useEffect, useState } from 'react';
import { useRpc, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { calendarReferenceRpc, calendarReferenceConfirmation,
  type CalendarEvent, type CalendarPreview, type CalendarPreviewInput, type CalendarReferenceEntry } from './reference-calendar-contract.ts';
import type { proposal } from './review-contract.ts';
import { addDays, calendarZone, vancouverDate, vancouverMidnight, vancouverProposalInZone } from './vancouver.ts';

const dateTime = (value: string) => value.replace('T', ' ');
const referenceLabels = { queued: 'Reference save queued', pending: 'Reference save awaiting verification',
  verified: 'Reference save verified', changed: 'Reference was not saved', permanent: 'Reference section refused the change', uncertain: 'Reference save outcome unverified', not_requested: '' };
const calendarLabels = { waiting: 'Calendar edit needs your action', unchanged: 'The event still has its original time',
  different: 'The event differs from the proposed change', verified: 'Calendar time verified',
  unavailable: 'The exact event could not be verified', not_requested: '' };

function EventChange({ preview, afterApproval }: { preview: CalendarPreview; afterApproval?: boolean }) {
  const { event, proposedStart } = preview;
  if (!event || !proposedStart) return null;
  return <>
    <p><strong>{event.title}</strong> · {event.calendarName}</p>
    <dl className="iz-change-fields">
      <dt>{afterApproval ? 'Time at approval' : 'Current time'}</dt><dd>{dateTime(event.start)} {calendarZone(event.timeZone)}</dd>
      <dt>Proposed time</dt><dd>{dateTime(proposedStart)} {calendarZone(event.timeZone)}</dd>
    </dl>
    <p><a href={preview.invitation.url} target="_blank" rel="noreferrer">Open invitation email</a></p>
    {event.attendeeCount === 0
      ? <p>Fastmail reports no listed participants.</p>
      : <p>{event.attendeeCount === null ? '' : 'Fastmail lists ' + event.attendeeCount + ' participants. '}
        Fastmail can notify attendees when the organizer applies an edit for everyone.</p>}
  </>;
}

function Preview({ preview }: { preview: CalendarPreview }) {
  const { note } = preview;
  return <>
    <EventChange preview={preview} />
    {note && <>
      <p>Obsidian note <strong>{note.path}</strong> under <strong>{note.heading}</strong></p>
      {note.oldText && <blockquote className="iz-reference-text">{note.oldText}</blockquote>}
      <p>{note.oldText ? 'Replace the selected text with this linked update.' : 'Append this linked update to the section.'}</p>
      <blockquote className="iz-reference-text">{note.text}</blockquote>
      <ul className="iz-links">{note.sourceLinks.map(mail => <li key={mail.id}>
        <a href={mail.url} target="_blank" rel="noreferrer">{mail.subject || '(no subject)'}</a>
      </li>)}</ul>
    </>}
    <p>{preview.event
      ? note ? 'Save the reference in BB, then finish the time correction in Fastmail.' : 'Finish the time correction in Fastmail after approving it here.'
      : 'Save this linked update to the exact Obsidian section.'}</p>
  </>;
}

const approveLabel = (preview: CalendarPreview) => preview.event
  ? preview.note ? 'Approve both changes' : 'Approve time correction' : 'Save reference update';

function Entry({ entry }: { entry: CalendarReferenceEntry }) {
  return <>
    <p role="status">{[referenceLabels[entry.referenceStatus], calendarLabels[entry.calendarStatus]].filter(Boolean).join(' · ')}</p>
    <EventChange preview={entry.preview} afterApproval />
    {!entry.preview.event && entry.preview.note && <p>{entry.preview.note.path} · {entry.preview.note.heading}</p>}
    {entry.sourceChanged && <p role="alert">Original evidence changed. Review the current decision before archiving.</p>}
    {entry.referenceDrift && <p role="alert">The reference save was verified, but its linked text changed afterward. Check the note before archiving.</p>}
    {entry.calendarStatus === 'different' && entry.observed && <p role="alert">Fastmail shows {dateTime(entry.observed.start)} {calendarZone(entry.observed.timeZone)}.
      {entry.observed.duration !== entry.preview.event?.duration && ' The event duration also changed.'} Review the difference before archiving.</p>}
    {entry.preview.event && entry.calendarStatus !== 'verified' && <p>Use Update Calendar or View in Calendar in the invitation, then check the saved event here. If neither button appears, locate the event by its title in Fastmail Calendar.</p>}
  </>;
}

export function CalendarReferenceConfirmation({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const payload = calendarReferenceConfirmation.safeParse(interaction.payload).data;
  const [working, setWorking] = useState(false);
  const [error, setError] = useState(false);
  if (!payload) return <p role="alert">This calendar and reference confirmation is unavailable.</p>;
  return <form className="iz-card" onSubmit={event => {
    event.preventDefault(); setWorking(true);
    void submit(true).catch(() => { setWorking(false); setError(true); });
  }}>
    {payload.kind === 'approve' ? <Preview preview={payload.preview} /> : <>
      <Entry entry={payload.entry} /><p>{payload.kind === 'resolve_kept'
        ? 'Resolve the remaining decision and keep the originals. The saved reference stays in place.'
        : 'Keep the current results and leave the original mail out of automatic archive.'}</p>
    </>}
    {error && <p role="alert">Could not confirm. Check the current review.</p>}
    <div className="iz-buttons">
      <button type="submit" className="iz-primary" disabled={working}>{payload.kind === 'approve' ? approveLabel(payload.preview) :
        payload.kind === 'resolve_kept' ? 'Resolve and keep originals' : 'Keep current results'}</button>
      <button type="button" disabled={working} onClick={() => void cancel()}>Cancel</button>
    </div>
  </form>;
}

export function CalendarReferenceForm({ decision, onSaved, onCancel }: {
  decision: z.infer<typeof proposal>; onSaved: () => void; onCancel: () => void;
}) {
  const rpc = useRpc<typeof calendarReferenceRpc>();
  const suggestion = decision.suggestedCalendar;
  const hasCalendar = Boolean(decision.hints?.calendar || !decision.hints?.reference);
  const [includeReference, setIncludeReference] = useState(Boolean(decision.hints?.reference || !decision.hints?.calendar));
  const candidate = !suggestion?.incomplete && suggestion?.events.length === 1 ? suggestion.events[0] : undefined;
  const [emailId, setEmailId] = useState(suggestion?.emailId ?? decision.originals[0]?.id ?? '');
  const date = vancouverDate(Date.now());
  const [from, setFrom] = useState(suggestion?.from ?? date), [to, setTo] = useState(suggestion?.to ?? addDays(date, 13));
  const [query, setQuery] = useState(decision.hints?.calendar?.title ?? '');
  const [available, setAvailable] = useState<{ events: CalendarEvent[]; incomplete: boolean } | undefined>(suggestion);
  const [selected, setSelected] = useState(candidate ? JSON.stringify([candidate.calendarId, candidate.eventId]) : '');
  const [proposed, setProposed] = useState(vancouverProposalInZone(decision.hints?.calendar?.proposedStart, candidate?.timeZone));
  const [vaults, setVaults] = useState<z.infer<typeof calendarReferenceRpc.calendarReferenceVaults.output>>([]);
  const [vaultId, setVaultId] = useState(suggestion?.note?.vaultId ?? '');
  const [path, setPath] = useState(suggestion?.note?.path ?? ''), [heading, setHeading] = useState(suggestion?.note?.heading ?? decision.hints?.reference?.heading ?? '');
  const [previous, setPrevious] = useState(suggestion?.note?.oldText ?? ''), [text, setText] = useState(suggestion?.note?.text ?? decision.hints?.reference?.text ?? '');
  const [approval, setApproval] = useState<{ input: CalendarPreviewInput; preview: CalendarPreview }>();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');

  useEffect(() => {
    if (!includeReference) return;
    void rpc.call('calendarReferenceVaults', null).then(result => {
      setVaults(result);
      if (result.length === 1) setVaultId(current => current || result[0].vaultId);
    }).catch(() => setError('Could not load the connected Obsidian vaults. Check Obsidian settings.'));
  }, [rpc, includeReference]);

  const search = () => ({ id: decision.id, revision: decision.revision, emailId, query,
    window: { after: new Date(vancouverMidnight(from)).toISOString(), before: new Date(vancouverMidnight(addDays(to, 1))).toISOString() } });
  const option = (event: CalendarEvent) => JSON.stringify([event.calendarId, event.eventId]);
  const target = available?.events.find(event => option(event) === selected);
  const label = hasCalendar ? includeReference ? 'Preview both changes' : 'Preview time correction' : 'Preview reference update';
  const reset = () => { setAvailable(undefined); setSelected(''); setApproval(undefined); };
  async function run(fn: () => Promise<void>, failure: string) {
    setBusy(true); setError('');
    try { await fn(); } catch { setError(failure); } finally { setBusy(false); }
  }

  return <section aria-label="Calendar and reference change" className="iz-card" aria-busy={busy}>
    {error && <p role="alert" className="iz-error">{error}</p>}
    {approval ? <form onSubmit={event => {
      event.preventDefault();
      void run(async () => { await rpc.call('calendarReferenceApprove', { ...approval.input, token: approval.preview.token }); onSaved(); },
        'The event, sources or note changed. Return to the form and review the current evidence.');
    }}>
      <Preview preview={approval.preview} />
      <div className="iz-buttons">
        <button className="iz-primary" disabled={busy}>{approveLabel(approval.preview)}</button>
        <button type="button" disabled={busy} onClick={() => setApproval(undefined)}>Back to form</button>
        <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form> : <>
      {hasCalendar && <details className="iz-other" open={!available?.events.length || undefined}>
        <summary>{available?.events.length ? 'Search for another event' : 'Find the existing event'}</summary>
        <form className="iz-scope" onSubmit={event => {
          event.preventDefault(); reset();
          void run(async () => setAvailable(await rpc.call('calendarReferenceFind', search())),
            'Could not search the linked Fastmail calendar. Check the invitation, account connection and date range.');
        }}>
          {decision.originals.length > 1 && <label>Invitation email<select value={emailId} onChange={event => { setEmailId(event.target.value); reset(); }}>
            {decision.originals.map(mail => <option key={mail.id} value={mail.id}>{mail.subject || '(no subject)'}</option>)}
          </select></label>}
          <label>Event title<input required maxLength={240} value={query} onChange={event => { setQuery(event.target.value); reset(); }} /></label>
          <label>From<input required type="date" value={from} onChange={event => { setFrom(event.target.value); reset(); }} /></label>
          <label>Through<input required type="date" value={to} onChange={event => { setTo(event.target.value); reset(); }} /></label>
          <button disabled={busy || !emailId} className="iz-primary">Find existing event</button>
        </form>
      </details>}
      {hasCalendar && available?.incomplete && <p role="status">Fastmail returned a partial result. Narrow the date range or title if needed.</p>}
      {hasCalendar && available && !available.events.length && <p role="status">No verified timed events matched. Check the title and date range.</p>}
      {(!hasCalendar || Boolean(available?.events.length)) && <form className="iz-reference-form" onSubmit={event => {
        event.preventDefault();
        const note = includeReference ? { vaultId, path, heading, text, ...(previous.trim() ? { oldText: previous } : {}) } : undefined;
        const input = hasCalendar && target ? { ...search(), eventId: target.eventId, calendarId: target.calendarId, proposedStart: proposed,
          ...(note ? { note } : {}) } : !hasCalendar && note ? { id: decision.id, revision: decision.revision, emailId, note } : undefined;
        if (input) void run(async () => setApproval({ input, preview: await rpc.call('calendarReferencePreview', input) }),
          'Could not verify the exact change. Check the event, note and original before trying again.');
      }}>
        {hasCalendar && <>
          {candidate && candidate === target && <p><strong>{target.title}</strong> · {target.calendarName} · {dateTime(target.start)} {calendarZone(target.timeZone)}</p>}
          {(!candidate || candidate !== target) && <label>Existing event<select required value={selected} onChange={event => {
            const chosen = available?.events.find(item => option(item) === event.target.value);
            setSelected(event.target.value);
            setProposed(vancouverProposalInZone(decision.hints?.calendar?.proposedStart, chosen?.timeZone));
          }}>
            <option value="">Choose an event</option>
            {available?.events.map(event => <option key={option(event)} value={option(event)}>
              {event.title} · {event.calendarName} · {dateTime(event.start)} {calendarZone(event.timeZone)}
            </option>)}
          </select></label>}
          {target && <label>Proposed start · {calendarZone(target.timeZone)}<input type="datetime-local" value={proposed} required onChange={event => setProposed(event.target.value)} /></label>}
          <label className="iz-check"><input type="checkbox" checked={includeReference} onChange={event => setIncludeReference(event.target.checked)} />Update an Obsidian reference</label>
        </>}
        {includeReference && <details className="iz-other" open={!suggestion?.note || undefined}>
          <summary>{path && heading ? 'Reference · ' + path + ' · ' + heading : 'Choose the reference section'}</summary>
          <div className="iz-reference-form">
            <label>Obsidian vault<select required value={vaultId} onChange={event => setVaultId(event.target.value)}>
              <option value="">Choose a vault</option>
              {suggestion?.note && !vaults.some(v => v.vaultId === suggestion.note?.vaultId) &&
                <option value={suggestion.note.vaultId}>Vault for the suggested note</option>}
              {vaults.map(vault => <option key={vault.vaultId} value={vault.vaultId}>{vault.name || vault.vaultId}</option>)}
            </select></label>
            <label>Note path inside vault<input value={path} required placeholder="Reference/School.md" onChange={event => setPath(event.target.value)} /></label>
            <label>Existing heading<input value={heading} required onChange={event => setHeading(event.target.value)} /></label>
            <label>Exact text to replace, if any<textarea rows={2} value={previous} maxLength={2000} onChange={event => setPrevious(event.target.value)} /></label>
            <label>Reference text<textarea rows={3} value={text} required maxLength={2000} onChange={event => setText(event.target.value)} /></label>
          </div>
        </details>}
        <div><button className="iz-primary" disabled={busy || (hasCalendar && !target) || (includeReference && (!vaultId || !path || !heading || !text.trim()))}>{label}</button></div>
      </form>}
      <div><button type="button" disabled={busy} onClick={onCancel}>Cancel</button></div>
    </>}
  </section>;
}

export function PendingCalendarReferences({ onChanged, decisionId, excludeDecisionId }: {
  onChanged: () => void; decisionId?: string; excludeDecisionId?: string;
}) {
  const rpc = useRpc<typeof calendarReferenceRpc>();
  const [entries, setEntries] = useState<CalendarReferenceEntry[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [close, setClose] = useState('');
  const [resolve, setResolve] = useState('');
  const [offset, setOffset] = useState<number | null>(null);
  useEffect(() => { void rpc.call('calendarReferenceList', decisionId ? { offset: 0, decisionId } : null).then(result => { setEntries(result.entries); setOffset(result.nextOffset); })
    .catch(() => setError('Could not load pending calendar and reference changes.')); }, [rpc, decisionId]);
  const shown = entries.filter(entry => entry.preview.ref.id !== excludeDecisionId);
  if (!shown.length && !error && (decisionId || offset === null)) return null;
  async function update(entry: CalendarReferenceEntry, mode?: 'close' | 'resolve_kept') {
    setBusy(true); setError('');
    try {
      const operationId = entry.operationId;
      const result = mode === 'resolve_kept' ? await rpc.call('calendarReferenceResolveKept', { operationId })
        : mode === 'close' && entry.recoveryProof ? await rpc.call('calendarReferenceClose', { operationId, recoveryProof: entry.recoveryProof })
          : await rpc.call('calendarReferenceCheck', { operationId });
      setEntries(previous => previous.map(item => item.operationId === entry.operationId ? result : item));
      setClose(''); setResolve(''); onChanged();
    } catch { setError('Could not verify the exact event and reference. Check the original and try again.'); }
    finally { setBusy(false); }
  }
  return <details className="iz-card iz-other" open={decisionId ? true : undefined}>
    <summary>Calendar and reference results</summary>
    {error && <p role="alert" className="iz-error">{error}</p>}
    {shown.map(entry => <section className="iz-card" key={entry.operationId}>
      <Entry entry={entry} />
      {entry.closed ? <>
        <p>{entry.resolvedRevision ? 'Decision resolved. The original emails are kept.'
          : 'This attempt is closed. The original emails stay out of automatic archive.'}</p>
        {!entry.resolvedRevision && <div>
          {resolve === entry.operationId ? <div className="iz-card">
            <p>Resolve the remaining decision and keep the originals. The saved reference stays in place.</p>
            <div className="iz-buttons">
              <button className="iz-primary" disabled={busy} onClick={() => void update(entry, 'resolve_kept')}>Resolve and keep originals</button>
              <button type="button" disabled={busy} onClick={() => setResolve('')}>Cancel</button>
            </div>
          </div> : <button disabled={busy} onClick={() => setResolve(entry.operationId)}>Review remaining decision</button>}
        </div>}
      </> : <>
        <div className="iz-buttons">
          <button className={decisionId ? 'iz-primary' : undefined} disabled={busy} onClick={() => void update(entry)}>
            {entry.preview.event ? entry.preview.note ? 'Check reference and event' : 'Check event' : 'Check reference'}
          </button>
          {entry.recoveryProof && ((entry.preview.event && entry.calendarStatus !== 'verified') || (entry.preview.note && entry.referenceStatus !== 'verified') ||
              entry.sourceChanged || entry.referenceDrift) &&
            <button disabled={busy} onClick={() => setClose(entry.operationId)}>Review closing this attempt</button>}
        </div>
        {close === entry.operationId && <div className="iz-card">
          <p>Keep the current results and leave the original mail out of automatic archive.</p>
          <div className="iz-buttons">
            <button className="iz-primary" disabled={busy} onClick={() => void update(entry, 'close')}>Keep current results</button>
            <button type="button" disabled={busy} onClick={() => setClose('')}>Cancel</button>
          </div>
        </div>}
      </>}
    </section>)}
    {offset !== null && <div><button disabled={busy} onClick={() => {
      setBusy(true); setError('');
      void rpc.call('calendarReferenceList', { offset, ...(decisionId ? { decisionId } : {}) }).then(result => {
        setEntries(previous => [...previous, ...result.entries.filter(entry => !previous.some(item => item.operationId === entry.operationId))]);
        setOffset(result.nextOffset);
      }).catch(() => setError('Could not load earlier calendar and reference changes.')).finally(() => setBusy(false));
    }}>Show more changes</button></div>}
  </details>;
}

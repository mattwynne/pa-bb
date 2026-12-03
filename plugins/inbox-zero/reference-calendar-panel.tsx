import React, { useEffect, useState } from 'react';
import { useRpc, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { calendarReferenceRpc, calendarReferenceConfirmation,
  type CalendarEvent, type CalendarPreview, type CalendarPreviewInput, type CalendarReferenceEntry } from './reference-calendar-contract.ts';
import type { proposal } from './review-contract.ts';
import { addDays, vancouverDate, vancouverMidnight } from './vancouver.ts';

const dateTime = (value: string) => value.replace('T', ' ');
const referenceLabels = { queued: 'Reference save queued', pending: 'Reference save awaiting verification',
  verified: 'Reference save verified', changed: 'Reference was not saved', permanent: 'Reference section refused the change', uncertain: 'Reference save outcome unverified' };
const calendarLabels = { waiting: 'Calendar edit needs your action', unchanged: 'The event still has its original time',
  different: 'The event differs from the proposed change', verified: 'Calendar time verified',
  unavailable: 'The exact event could not be verified' };

function EventChange({ preview, afterApproval }: { preview: CalendarPreview; afterApproval?: boolean }) {
  const { event } = preview;
  return <>
    <p><strong>{event.title}</strong> · {event.calendarName}</p>
    <dl className="iz-change-fields">
      <dt>{afterApproval ? 'Time at approval' : 'Current time'}</dt><dd>{dateTime(event.start)} {event.timeZone}</dd>
      <dt>Proposed time</dt><dd>{dateTime(preview.proposedStart)} {event.timeZone}</dd>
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
    <p>Obsidian note <strong>{note.path}</strong> under <strong>{note.heading}</strong> · Vault {note.vaultId}</p>
    {note.oldText && <blockquote className="iz-reference-text">{note.oldText}</blockquote>}
    <p>{note.oldText ? 'Replace the selected text with this linked update.' : 'Append this linked update to the section.'}</p>
    <blockquote className="iz-reference-text">{note.text}</blockquote>
    <ul className="iz-links">{note.sourceLinks.map(mail => <li key={mail.id}>
      <a href={mail.url} target="_blank" rel="noreferrer">{mail.subject || '(no subject)'}</a>
    </li>)}</ul>
    <p>Save the reference in BB, then finish the time correction on the existing event in Fastmail. BB verifies both before evaluating archive eligibility.</p>
  </>;
}

function Entry({ entry }: { entry: CalendarReferenceEntry }) {
  return <>
    <p role="status">{referenceLabels[entry.referenceStatus]} · {calendarLabels[entry.calendarStatus]}</p>
    <EventChange preview={entry.preview} afterApproval />
    {entry.sourceChanged && <p role="alert">Original evidence changed. Review the current decision before archiving.</p>}
    {entry.referenceDrift && <p role="alert">The reference save was verified, but its linked text changed afterward. Check the note before archiving.</p>}
    {entry.calendarStatus === 'different' && entry.observed && <p role="alert">Fastmail shows {dateTime(entry.observed.start)} {entry.observed.timeZone}.
      {entry.observed.duration !== entry.preview.event.duration && ' The event duration also changed.'} Review the difference before archiving.</p>}
    {entry.calendarStatus !== 'verified' && <p>Use Update Calendar or View in Calendar in the invitation, then check the saved event here. If neither button appears, locate the event by its title in Fastmail Calendar.</p>}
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
      <button type="submit" className="iz-primary" disabled={working}>{payload.kind === 'approve' ? 'Approve both changes' :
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
  const candidate = !suggestion?.incomplete && suggestion?.events.length === 1 ? suggestion.events[0] : undefined;
  const [emailId, setEmailId] = useState(suggestion?.emailId ?? decision.originals[0]?.id ?? '');
  const date = vancouverDate(Date.now());
  const [from, setFrom] = useState(suggestion?.from ?? date), [to, setTo] = useState(suggestion?.to ?? addDays(date, 13));
  const [query, setQuery] = useState(decision.hints?.calendar?.title ?? '');
  const [available, setAvailable] = useState<{ events: CalendarEvent[]; incomplete: boolean } | undefined>(suggestion);
  const [selected, setSelected] = useState(candidate ? JSON.stringify([candidate.calendarId, candidate.eventId]) : '');
  const [proposed, setProposed] = useState(candidate?.timeZone === 'America/Vancouver' ? decision.hints?.calendar?.proposedStart ?? '' : '');
  const [vaults, setVaults] = useState<z.infer<typeof calendarReferenceRpc.calendarReferenceVaults.output>>([]);
  const [vaultId, setVaultId] = useState(suggestion?.note?.vaultId ?? '');
  const [path, setPath] = useState(suggestion?.note?.path ?? ''), [heading, setHeading] = useState(suggestion?.note?.heading ?? decision.hints?.reference?.heading ?? '');
  const [previous, setPrevious] = useState(suggestion?.note?.oldText ?? ''), [text, setText] = useState(suggestion?.note?.text ?? decision.hints?.reference?.text ?? '');
  const [approval, setApproval] = useState<{ input: CalendarPreviewInput; preview: CalendarPreview }>();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');

  useEffect(() => {
    void rpc.call('calendarReferenceVaults', null).then(result => {
      setVaults(result);
      if (result.length === 1) setVaultId(current => current || result[0].vaultId);
    }).catch(() => setError('Could not load the connected Obsidian vaults. Check Obsidian settings.'));
  }, [rpc]);

  const search = () => ({ id: decision.id, revision: decision.revision, emailId, query,
    window: { after: new Date(vancouverMidnight(from)).toISOString(), before: new Date(vancouverMidnight(addDays(to, 1))).toISOString() } });
  const option = (event: CalendarEvent) => JSON.stringify([event.calendarId, event.eventId]);
  const target = available?.events.find(event => option(event) === selected);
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
        <button className="iz-primary" disabled={busy}>Approve both changes</button>
        <button type="button" disabled={busy} onClick={() => setApproval(undefined)}>Back to form</button>
        <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form> : <>
      <form className="iz-scope" onSubmit={event => {
        event.preventDefault(); reset();
        void run(async () => setAvailable(await rpc.call('calendarReferenceFind', search())),
          'Could not search the linked Fastmail calendar. Check the invitation, account connection and date range.');
      }}>
        <label>Invitation email<select value={emailId} onChange={event => { setEmailId(event.target.value); reset(); }}>
          {decision.originals.map(mail => <option key={mail.id} value={mail.id}>{mail.subject || '(no subject)'}</option>)}
        </select></label>
        <label>Event title<input required maxLength={240} value={query} onChange={event => { setQuery(event.target.value); reset(); }} /></label>
        <label>From<input required type="date" value={from} onChange={event => { setFrom(event.target.value); reset(); }} /></label>
        <label>Through<input required type="date" value={to} onChange={event => { setTo(event.target.value); reset(); }} /></label>
        <button disabled={busy || !emailId} className="iz-primary">Find existing event</button>
      </form>
      {available?.incomplete && <p>Fastmail returned a partial result. Narrow the date range or title if needed.</p>}
      {available && !available.events.length && <p>No verified timed events matched. Check the title and date range.</p>}
      {!!available?.events.length && <form className="iz-reference-form" onSubmit={event => {
        event.preventDefault();
        if (!target) return;
        void run(async () => {
          const input = { ...search(), eventId: target.eventId, calendarId: target.calendarId, proposedStart: proposed,
            note: { vaultId, path, heading, text, ...(previous.trim() ? { oldText: previous } : {}) } };
          setApproval({ input, preview: await rpc.call('calendarReferencePreview', input) });
        }, 'Could not verify the event, note heading or exact text. Check the note and source links.');
      }}>
        <label>Existing event<select required value={selected} onChange={event => {
          const selectedEvent = available.events.find(item => option(item) === event.target.value);
          setSelected(event.target.value);
          setProposed(selectedEvent?.timeZone === 'America/Vancouver' ? decision.hints?.calendar?.proposedStart ?? '' : '');
        }}>
          <option value="">Choose an event</option>
          {available.events.map(event => <option key={option(event)} value={option(event)}>
            {event.title} · {event.calendarName} · {dateTime(event.start)}
          </option>)}
        </select></label>
        {target && <label>Proposed start in {target.timeZone}<input type="datetime-local" value={proposed} required onChange={event => setProposed(event.target.value)} /></label>}
        <label>Obsidian vault<select required value={vaultId} onChange={event => setVaultId(event.target.value)}>
          <option value="">Choose a vault</option>
          {suggestion?.note && !vaults.some(v => v.vaultId === suggestion.note?.vaultId) &&
            <option value={suggestion.note.vaultId}>Saved vault ({suggestion.note.vaultId})</option>}
          {vaults.map(vault => <option key={vault.vaultId} value={vault.vaultId}>{vault.name || vault.vaultId}</option>)}
        </select></label>
        <label>Note path inside vault<input value={path} required placeholder="Reference/School.md" onChange={event => setPath(event.target.value)} /></label>
        <label>Existing heading<input value={heading} required onChange={event => setHeading(event.target.value)} /></label>
        <label>Exact text to replace, if any<textarea rows={2} value={previous} maxLength={2000} onChange={event => setPrevious(event.target.value)} /></label>
        <label>Reference text<textarea rows={3} value={text} required maxLength={2000} onChange={event => setText(event.target.value)} /></label>
        <div><button className="iz-primary" disabled={busy || !target || !vaultId}>Preview both changes</button></div>
      </form>}
      <div><button type="button" disabled={busy} onClick={onCancel}>Cancel</button></div>
    </>}
  </section>;
}

export function PendingCalendarReferences({ onChanged }: { onChanged: () => void }) {
  const rpc = useRpc<typeof calendarReferenceRpc>();
  const [entries, setEntries] = useState<CalendarReferenceEntry[]>([]);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [close, setClose] = useState('');
  const [resolve, setResolve] = useState('');
  const [offset, setOffset] = useState<number | null>(null);
  useEffect(() => { void rpc.call('calendarReferenceList', null).then(result => { setEntries(result.entries); setOffset(result.nextOffset); })
    .catch(() => setError('Could not load pending calendar and reference changes.')); }, [rpc]);
  if (!entries.length && !error) return null;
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
  return <section className="iz-card" aria-label="Calendar and reference results">
    <h2>Calendar and reference</h2>
    {error && <p role="alert" className="iz-error">{error}</p>}
    {entries.map(entry => <section className="iz-card" key={entry.operationId}>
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
          <button disabled={busy} onClick={() => void update(entry)}>Check reference and event</button>
          {entry.recoveryProof && (entry.calendarStatus !== 'verified' || entry.referenceStatus !== 'verified' ||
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
      void rpc.call('calendarReferenceList', { offset }).then(result => {
        setEntries(previous => [...previous, ...result.entries.filter(entry => !previous.some(item => item.operationId === entry.operationId))]);
        setOffset(result.nextOffset);
      }).catch(() => setError('Could not load earlier calendar and reference changes.')).finally(() => setBusy(false));
    }}>Show more changes</button></div>}
  </section>;
}

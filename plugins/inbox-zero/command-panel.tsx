import React, { useEffect, useRef, useState } from 'react';
import { useRpc, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { commandConfirmation, commandRpc, type commandRef } from './command-contract.ts';
import type { Card, Choice, Details, Receipt } from './commands.ts';

type Ref = z.infer<typeof commandRef>;
type Preview = z.infer<typeof commandRpc.reviewCommandPreview.output>;
type CommandList = z.infer<typeof commandRpc.reviewCommands.output>;

const stateText = {
  confirmed: 'Verified', changed: 'Changed before the write. Review it again.',
  failed: 'Could not complete the write.', pending: 'Awaiting verification', uncertain: 'Write outcome uncertain',
  abandoned: 'Closed after checking the current result',
};

function EvidenceLinks({ originals }: { originals: Details['originals'] }) {
  return <ul className="iz-links">{originals.map(mail => <li key={mail.id}>
    <a href={mail.url} target="_blank" rel="noreferrer">{mail.subject || '(no subject)'}</a>
  </li>)}</ul>;
}

function Fields({ details }: { details: Details }) {
  return <dl className="iz-command-fields">
    {details.fields.map(({ label, before, after }, index) => <React.Fragment key={label + index}>
      <dt>{label}</dt>
      <dd>{before !== undefined && <span><span className="iz-field-label">Before</span> {before}</span>}
        {after !== undefined && <span>{before !== undefined && <span className="iz-field-label">After</span>} {after}</span>}</dd>
    </React.Fragment>)}
  </dl>;
}

function Approval({ preview }: { preview: Preview }) {
  return <ol className="iz-command-approval">
    {preview.commands.map(({ key, details }) => <li key={key}>
      <strong>{details.title}</strong>
      <Fields details={details} />
      <EvidenceLinks originals={details.originals} />
    </li>)}
  </ol>;
}

export function CommandConfirmInteraction({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const payload = commandConfirmation.safeParse(interaction.payload).data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  if (!payload) return <p role="alert">This approval is unavailable. Refresh the review item.</p>;
  return <form className="iz-card" aria-label="Confirm selected writes" aria-busy={busy} onSubmit={event => {
    event.preventDefault();
    setBusy(true);
    void submit(true).catch(() => { setBusy(false); setError(true); });
  }}>
    {payload.kind === 'approve' ? <Approval preview={payload.preview} /> : <>
      <strong>{payload.receipt.details.title}</strong>
      <Fields details={payload.receipt.details} />
      <EvidenceLinks originals={payload.receipt.details.originals} />
      <p>Close the recorded attempt and keep the current provider result.</p>
    </>}
    {error && <p role="alert">BB could not submit this approval. Check the review item or operation receipt.</p>}
    <div className="iz-buttons">
      <button className="iz-primary" type="submit" disabled={busy}>{payload.kind === 'close' ? 'Close attempt' : 'Approve selected changes'}</button>
      <button type="button" disabled={busy} onClick={() => void cancel()}>Cancel</button>
    </div>
  </form>;
}

function Inputs({ card, choice, disabled, onChange }: { card: Card; choice: Choice; disabled: boolean; onChange: (choice: Choice) => void }) {
  const options = card.options;
  return <fieldset className="iz-command-inputs" disabled={disabled}><legend>Required details</legend>
    {card.inputs?.map(input => {
      switch (input) {
        case 'target': {
          const targets = options?.targets ?? [];
          const matching = targets.findIndex(row => row.id === choice.target?.id && row.source === choice.target?.source && row.kind === choice.target?.kind);
          return <label key={input}>GTD destination<select required value={matching < 0 ? '' : String(matching)} onChange={event => {
            const picked = event.target.value === '' ? undefined : targets[Number(event.target.value)];
            onChange({ ...choice, target: picked && { kind: picked.kind, source: picked.source, id: picked.id } });
          }}>
            <option value="">Choose a destination</option>{targets.map((row, index) => <option key={row.id} value={index}>{row.title} · {row.id}</option>)}
          </select></label>;
        }
        case 'eventId': {
          const events = options?.events ?? [];
          const matching = events.findIndex(row => row.id === choice.eventId && row.calendarId === choice.calendarId);
          return <label key={input}>Event<select required value={matching < 0 ? '' : String(matching)} onChange={event => {
            const picked = event.target.value === '' ? undefined : events[Number(event.target.value)];
            onChange({ ...choice, eventId: picked?.id, calendarId: picked?.calendarId });
          }}>
            <option value="">Choose an event</option>{events.map((row, index) => <option key={row.id + row.calendarId} value={index}>{row.name}</option>)}
          </select></label>;
        }
        case 'calendarId': return <label key={input}>Calendar<select required value={choice.calendarId ?? ''} onChange={event =>
          onChange({ ...choice, calendarId: event.target.value || undefined })}>
          <option value="">Choose a calendar</option>{options?.calendars?.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select></label>;
        case 'line': return <label key={input}>Action<select required value={choice.line ?? ''} onChange={event =>
          onChange({ ...choice, line: event.target.value ? Number(event.target.value) : undefined })}>
          <option value="">Choose an existing action</option>{options?.actions?.map(row => <option key={row.line} value={row.line}>{row.text}</option>)}
        </select></label>;
        case 'context': return <label key={input}>GTD context<select required value={choice.context ?? ''} onChange={event =>
          onChange({ ...choice, context: event.target.value || undefined })}>
          <option value="">Choose a context</option>{options?.contexts?.map(name => <option key={name}>{name}</option>)}
        </select></label>;
        case 'notePath': return <label key={input}>Reference note<select required value={choice.notePath ?? ''} onChange={event =>
          onChange({ ...choice, notePath: event.target.value || undefined })}>
          <option value="">Choose a note</option>{options?.notes?.map(path => <option key={path}>{path}</option>)}
        </select></label>;
        case 'start': return <label key={input}>Event start<input required type="datetime-local" value={choice.start ?? ''}
          onChange={event => onChange({ ...choice, start: event.target.value })} /></label>;
        case 'duration': return <label key={input}>Duration in minutes<input required type="number" min={1} max={1440}
          value={choice.duration?.match(/^PT(\d+)M$/)?.[1] ?? ''} onChange={event =>
            onChange({ ...choice, duration: event.target.value ? 'PT' + event.target.value + 'M' : undefined })} /></label>;
        case 'timeZone': return <label key={input}>Time zone<input required maxLength={100} placeholder="America/Vancouver" value={choice.timeZone ?? ''}
          onChange={event => onChange({ ...choice, timeZone: event.target.value })} /></label>;
        case 'name': return <label key={input}>Contact name<input required maxLength={240} value={choice.name ?? ''}
          onChange={event => onChange({ ...choice, name: event.target.value })} /></label>;
      }
    })}
  </fieldset>;
}

export function CommandPanel({ commandRef, refresh, onChanged }: { commandRef: Ref; refresh: number; onChanged: () => Promise<void> }) {
  const rpc = useRpc<typeof commandRpc>();
  const [list, setList] = useState<CommandList>();
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [updatedCards, setUpdatedCards] = useState<Record<string, Card>>({});
  const [preview, setPreview] = useState<Preview>();
  const [results, setResults] = useState<Receipt[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const approvalHeading = useRef<HTMLHeadingElement>(null);
  const { emailId, id, revision } = commandRef;
  async function reload() { setList(await rpc.call('reviewCommands', commandRef)); }
  useEffect(() => {
    let active = true;
    void rpc.call('reviewCommands', { emailId, ...(id !== undefined && revision !== undefined ? { id, revision } : {}) }).then(value => {
      if (active) { setList(value); setError(''); }
    }).catch(() => { if (active) setError('Could not load proposals. Refresh the review item.'); });
    return () => { active = false; };
  }, [rpc, emailId, id, revision, refresh]);
  useEffect(() => { if (preview) approvalHeading.current?.focus(); }, [preview]);

  async function change(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await work(); }
    catch { setPreview(undefined); setError('The review or provider evidence changed or is unavailable. Check the current item and any operation receipt.'); }
    finally { setBusy(false); }
  }
  const cards = list?.commands.map(row => updatedCards[row.key] ?? row) ?? [];
  const selected = Object.values(choices).map(choice => Object.fromEntries(Object.entries(choice).filter(([, value]) => value !== undefined)) as Choice);
  const archiveSelected = selected.some(row => cards.find(card => card.key === row.key)?.kind === 'archive');
  const routeSelected = selected.some(row => ['route_sender', 'create_contact'].includes(cards.find(card => card.key === row.key)?.kind ?? ''));
  const shownResults = [...new Map([...results, ...list?.receipts ?? []].map(receipt => [receipt.operationId, receipt])).values()];
  const visibleCards = cards.filter(card => !['already_applied', 'awaiting_verification'].includes(card.state) ||
    !shownResults.some(receipt => receipt.details.title === card.details.title &&
      receipt.details.originals.map(mail => mail.id).join() === card.details.originals.map(mail => mail.id).join()));
  if (!list && !error) return <p role="status">Checking proposed changes…</p>;
  return <section aria-label="Proposed changes" aria-busy={busy} className="iz-command-list">
    {error && <p role="alert" className="iz-error">{error} <button type="button" disabled={busy} onClick={() => void change(reload)}>Refresh proposals</button></p>}
    {shownResults.length > 0 && <ul className="iz-command-results" aria-live="polite">{shownResults.map(row =>
      <li key={row.operationId}>{row.details.title} · {stateText[row.state]}</li>)}</ul>}
    {preview ? <section className="iz-confirm" aria-label="Approve selected changes">
      <h3 tabIndex={-1} ref={approvalHeading}>Review selected changes</h3>
      <Approval preview={preview} />
      <div className="iz-buttons">
        <button className="iz-primary" type="button" disabled={busy} onClick={() => void change(async () => {
          const returned = await rpc.call('reviewCommandApply', { selection: preview.selection, proof: preview.proof });
          setResults(returned);
          setPreview(undefined); setChoices({}); setUpdatedCards({});
          await onChanged();
          try { await reload(); } catch { /* A verified archive can advance the cursor. */ }
        })}>{busy ? 'Applying…' : archiveSelected ? 'Approve Archive' : 'Approve selected changes'}</button>
        <button type="button" disabled={busy} onClick={() => setPreview(undefined)}>Cancel</button>
      </div>
    </section> : visibleCards.length > 0 && <form onSubmit={event => {
      event.preventDefault();
      void change(async () => {
        const result = await rpc.call('reviewCommandPreview', { ref: commandRef, choices: selected });
        setUpdatedCards(Object.fromEntries(result.commands.map(row => [row.key, row])));
        if (result.commands.every(row => row.state === 'ready')) setPreview(result);
      });
    }}>
      <ul className="iz-command-options">{visibleCards.map(card => {
        const choice = choices[card.key];
        const archive = card.kind === 'archive';
        const routing = card.kind === 'route_sender' || card.kind === 'create_contact';
        const enabled = card.state === 'ready' || card.state === 'needs_input';
        const exclusive = selected.length > 0 && archive !== archiveSelected || routing && routeSelected && !choice;
        return <li key={card.key}>
          <label className="iz-command-option">
            {enabled && <input type="checkbox" disabled={busy || exclusive} checked={!!choice} onChange={event => {
              const next = { ...choices };
              if (event.target.checked) next[card.key] = { key: card.key };
              else delete next[card.key];
              setChoices(next);
            }} />}
            <span>{card.details.title}</span>
          </label>
          {card.reason && <p className="iz-command-reason">{card.reason}</p>}
          {card.state === 'awaiting_verification' && <p>Check the operation receipt below.</p>}
          {choice && card.inputs?.length ? <Inputs card={card} choice={choice} disabled={busy}
            onChange={value => setChoices({ ...choices, [card.key]: value })} /> : null}
        </li>;
      })}</ul>
      {visibleCards.some(row => row.state === 'ready' || row.state === 'needs_input') && <div className="iz-buttons"><button className="iz-primary" type="submit" disabled={!selected.length || busy}>
        {busy ? 'Checking…' : archiveSelected ? 'Review Archive' : 'Review selected changes'}
      </button></div>}
    </form>}
  </section>;
}

export function CommandRecovery({ refresh, onChanged }: { refresh: string; onChanged: () => Promise<void> }) {
  const rpc = useRpc<typeof commandRpc>();
  const [rows, setRows] = useState<Receipt[]>([]);
  const [checked, setChecked] = useState<z.infer<typeof commandRpc.reviewCommandRecovery.output>>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void rpc.call('reviewCommandOutstanding', null).then(value => { if (active) setRows(value); }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [rpc, refresh]);
  async function recover(operationId: string, proof?: string) {
    setBusy(true); setError(false);
    try {
      const result = await rpc.call('reviewCommandRecovery', proof
        ? { operationId, action: 'close', proof }
        : { operationId, action: 'check' });
      setChecked(result);
      setRows(await rpc.call('reviewCommandOutstanding', null));
      await onChanged();
    } catch { setError(true); }
    finally { setBusy(false); }
  }
  if (!rows.length && !checked && !error) return null;
  return <details className="iz-card iz-other" aria-busy={busy}>
    <summary>Command receipts</summary>
    {error && <p role="alert">Could not verify the recorded result. Check the exact operation again.</p>}
    {rows.map(row => <div key={row.operationId} className="iz-buttons">
      <button type="button" disabled={busy} onClick={() => void recover(row.operationId)}>Check · {row.details.title}</button>
    </div>)}
    {checked && <section className="iz-confirm">
      <p role="status">{stateText[checked.receipt.state]}</p>
      <EvidenceLinks originals={checked.receipt.details.originals} />
      {checked.proof && <button type="button" disabled={busy} onClick={() => void recover(checked.receipt.operationId, checked.proof)}>
        Close attempt and keep current result
      </button>}
    </section>}
  </details>;
}

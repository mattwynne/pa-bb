import React, { useState } from 'react';
import { useRpc, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { relatedConfirmation, relatedRpc } from './related-contract.ts';
import type { finding, proposal } from './review-contract.ts';

type Payload = z.infer<typeof relatedConfirmation>;

function Details({ payload }: { payload: Payload }) {
  return <>
    {payload.kind === 'scout'
      ? <p>Send these emails’ subjects, plain text, receipt times and temporary citations to Anthropic using Claude Code. Only these originals are included. The findings will wait for your review.</p>
      : payload.kind === 'keep' ? <p>Continue with the current originals. Other possible matches remain separate.</p>
        : <p>Use only these originals for the current decision. Review any separate work on each email before approving an effect.</p>}
    <ul className="iz-links">{payload.originals.map(mail => <li key={mail.id}>
      <a href={mail.url} target="_blank" rel="noreferrer">{mail.subject || '(no subject)'}</a>
    </li>)}</ul>
    {payload.wording && <p>{payload.wording.summary}{payload.wording.action && ' · ' + payload.wording.action}</p>}
    {payload.combine?.length ? <ul aria-label="Decisions to combine">{payload.combine.map(item => <li key={item.id}>{item.summary}</li>)}</ul> : null}
  </>;
}
const confirmationLabel = (kind: Payload['kind']) => kind === 'scout' ? 'Send these originals to Claude' :
  kind === 'keep' ? 'Keep current originals' : 'Link these originals';

export function RelatedMailConfirmation({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const payload = relatedConfirmation.safeParse(interaction.payload).data;
  const [busy, setBusy] = useState(false), [error, setError] = useState(false);
  if (!payload) return <p role="alert">This related-mail confirmation is unavailable.</p>;
  return <form className="iz-card" onSubmit={event => {
    event.preventDefault(); setBusy(true);
    void submit(true).catch(() => { setBusy(false); setError(true); });
  }}>
    <Details payload={payload} />
    {error && <p role="alert">Could not confirm. Check the current review.</p>}
    <div className="iz-buttons">
      <button className="iz-primary" disabled={busy}>{confirmationLabel(payload.kind)}</button>
      <button type="button" onClick={() => void cancel()} disabled={busy}>Cancel</button>
    </div>
  </form>;
}

export function RelatedMailForm({ decision, scouting, onChanged, onCancel }: {
  decision: z.infer<typeof proposal>; scouting: boolean; onChanged: () => void; onCancel: () => void;
}) {
  const rpc = useRpc<typeof relatedRpc>();
  const [query, setQuery] = useState(decision.related?.query ?? '');
  const [result, setResult] = useState<z.infer<typeof relatedRpc.relatedFind.output> | undefined>(decision.related);
  const [selected, setSelected] = useState<string[]>([]);
  const [findings, setFindings] = useState<z.infer<typeof finding>[]>();
  const [message, setMessage] = useState('');
  const [suggestion, setSuggestion] = useState<NonNullable<Payload['wording']>>();
  const [confirmation, setConfirmation] = useState<{
    payload: Payload; input: z.infer<typeof relatedRpc.relatedPreview.input>; proof: string;
    mergeable?: z.infer<typeof relatedRpc.relatedPreview.output>['mergeable'];
  } | { payload: Payload }>();
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const request = () => ({ id: decision.id, revision: decision.revision, query });
  const maximum = 5 - decision.sourceIds.length;
  async function action(run: () => Promise<void>, failure: string) {
    setBusy(true); setError('');
    try { await run(); } catch { setError(failure); } finally { setBusy(false); }
  }
  const clearSelection = () => { setFindings(undefined); setSuggestion(undefined); setMessage(''); setConfirmation(undefined); };
  function plan(kind: Payload['kind']) {
    const input = { ...request(), emailIds: selected };
    void action(async () => {
      const { originals, proof, mergeable } = await rpc.call('relatedPreview', input);
      setConfirmation({ payload: { kind, originals, ...(kind === 'link' && suggestion ? { wording: suggestion } : {}) }, input, proof, ...(kind === 'link' && mergeable ? { mergeable } : {}) });
    }, 'Could not verify the selected originals. Search again.');
  }

  return <section className="iz-card" aria-label="Related mail review" aria-busy={busy}>
    {error && <p role="alert" className="iz-error">{error}</p>}
    {message && <p role="status">{message}</p>}
    {!confirmation && <>
      <form className="iz-scope" onSubmit={event => {
        event.preventDefault();
        setSelected([]); clearSelection();
        void action(async () => setResult(await rpc.call('relatedFind', request())), 'Could not search for related messages in Fastmail.');
      }}>
        <label>Related subject terms<input value={query} maxLength={160} required onChange={event => {
          setQuery(event.target.value); setResult(undefined); setSelected([]); clearSelection();
        }} /></label><button disabled={busy} className="iz-primary">Find related emails</button>
      </form>
      {result?.incomplete && <p>Fastmail returned a bounded set of matches. Narrow the subject terms if you need another source.</p>}
      {result && !result.matches.length && <p>No related originals matched.</p>}
      {!!result?.matches.length && <fieldset>
        <legend>Which originals belong to this decision?</legend>
        {result.matches.map(({ original }) => <label className="iz-check" key={original.id}>
          <input type="checkbox" checked={selected.includes(original.id)} disabled={busy || (selected.length === maximum && !selected.includes(original.id))}
            onChange={event => {
              const checked = event.target.checked;
              setSelected(previous => checked ? [...previous, original.id] : previous.filter(id => id !== original.id));
              clearSelection();
            }} /><a href={original.url} target="_blank" rel="noreferrer">{original.subject || '(no subject)'}</a>
        </label>)}
      </fieldset>}
      {findings && <ul className="iz-mail">
        {findings.map((finding, index) => {
          const all = [...decision.sourceIds, ...selected];
          const coversSelection = all.every(id => finding.sourceIds.includes(id));
          return <li key={index}>
            <div>{finding.summary}{finding.uncertainty && <p>{finding.uncertainty}</p>}{finding.action && <p>{finding.action}</p>}
              {!coversSelection && <p>This finding covers a subset of the originals. Review the grouping before linking.</p>}
            </div>
            {coversSelection && <button type="button" disabled={busy} onClick={() => {
              const { summary, action, uncertainty, hints } = finding;
              setSuggestion({ summary, ...(action ? { action } : {}), ...(uncertainty ? { uncertainty } : {}), ...(hints ? { hints } : {}) });
            }}>Use suggested wording</button>}
          </li>;
        })}
      </ul>}
      {suggestion && <p role="status">Selected wording · {suggestion.summary}</p>}
      <div className="iz-buttons">
        {scouting && <button type="button" disabled={busy || !selected.length} onClick={() => plan('scout')}>Review Claude analysis</button>}
        <button type="button" disabled={busy || !selected.length} onClick={() => plan('link')} className="iz-primary">Review linked originals</button>
        {decision.related && <button type="button" disabled={busy} onClick={() => setConfirmation({ payload: { kind: 'keep', originals: decision.originals } })}>Continue with current originals</button>}
        <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </>}
    {confirmation && <form onSubmit={event => {
      event.preventDefault();
      void action(async () => {
        if (!('input' in confirmation)) {
          await rpc.call('relatedKeep', { id: decision.id, revision: decision.revision });
          onChanged();
          return;
        }
        const exact = { ...confirmation.input, proof: confirmation.proof };
        if (confirmation.payload.kind === 'link') {
          await rpc.call('relatedAttach', { ...exact, merge: confirmation.payload.combine?.map(({ id, revision }) => ({ id, revision })) ?? [],
            ...(confirmation.payload.wording ? { wording: confirmation.payload.wording } : {}) });
          onChanged();
        } else {
          const read = await rpc.call('relatedScout', exact);
          setFindings(read.findings ?? undefined);
          if (!read.findings?.length) setMessage('No analysis findings were available. Check scouting access or group these originals yourself.');
        }
        setConfirmation(undefined);
      }, 'The originals or current decision changed. Search again before continuing.');
    }}>
      <Details payload={confirmation.payload} />
      {'mergeable' in confirmation && !!confirmation.mergeable?.length && <fieldset>
        <legend>Which existing decisions should be combined with this one?</legend>
        {confirmation.mergeable.map(item => <label key={item.id} className="iz-check">
          <input type="checkbox" checked={Boolean(confirmation.payload.combine?.some(row => row.id === item.id))} onChange={event => {
            const previous = confirmation.payload.combine ?? [];
            const combine = event.target.checked ? [...previous, item] : previous.filter(row => row.id !== item.id);
            setConfirmation({ ...confirmation, payload: { ...confirmation.payload, combine } });
          }} />{item.summary}
        </label>)}
      </fieldset>}
      <div className="iz-buttons">
        <button className="iz-primary" disabled={busy}>{confirmationLabel(confirmation.payload.kind)}</button>
        <button type="button" disabled={busy} onClick={() => setConfirmation(undefined)}>Cancel</button>
      </div>
    </form>}
  </section>;
}

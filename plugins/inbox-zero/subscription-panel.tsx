import React, { useEffect, useState, type ReactNode } from 'react';
import { experimental_Icon as Icon, useRpc, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { subscriptionConfirmation, subscriptionRpc, type Subscription, type SubscriptionReceipt } from './subscription-contract.ts';

type Round = z.infer<typeof subscriptionRpc.subscriptionsRead.output>;
type Confirmation = z.infer<typeof subscriptionConfirmation>;
const methodLabel = { one_click: 'One-click request', web: 'Sender’s unsubscribe page', mailto: 'Unsubscribe email' };
const statusLabel = {
  discovered: 'Ready to review', open: 'Subscription decision open', pending: 'Request awaiting verification', confirmed: 'Unsubscribe confirmed',
  request_sent: 'Request sent. The sender has not confirmed removal.', unverified: 'Request outcome unverified',
  manual: 'Manual follow-up needed', kept: 'Decision closed',
};
const suggestionText = {
  open_original: 'An exact list and request could not be verified.',
  review_other_work: 'Decide whether you want future issues. The original still has work to review.',
  keep_account_updates: 'The subject suggests an account update. Check whether you need future messages before unsubscribing.',
  consider_unsubscribe: 'Consider unsubscribing if you no longer use issues from this verified list.',
};
const needsCheck = (item: Subscription) => ['pending', 'request_sent', 'unverified', 'manual'].includes(item.status);

function OriginalLink({ mail }: { mail: NonNullable<Subscription['original']> }) {
  return <a href={mail.url} target="_blank" rel="noreferrer">{mail.subject || '(no subject)'}</a>;
}

function Receipt({ receipt }: { receipt?: SubscriptionReceipt }) {
  if (!receipt) return null;
  return <>
    {receipt.diagnostics && <p>{receipt.diagnostics.httpStatus ? 'HTTP ' + receipt.diagnostics.httpStatus + '. ' : ''}
      Response type is {receipt.diagnostics.responseClass.replaceAll('_', ' ')}. Check the subscription manually.</p>}
    {receipt.draftMayRemain && <p>Fastmail may still have an unsubscribe draft. Check Drafts before sending another request.</p>}
    {receipt.guidance && <p>{receipt.guidance}</p>}
    {receipt.reason === 'manual_browser_required' && <p>Open the original or use the sender’s trusted subscription settings to check this list.</p>}
  </>;
}

function Confirm({ payload, busy, confirm, cancel }: {
  payload: Confirmation; busy: boolean; confirm: () => void; cancel: () => void;
}) {
  return <form className="iz-card" aria-label="Confirm subscription decision" onSubmit={event => { event.preventDefault(); confirm(); }}>
    <p><OriginalLink mail={payload.original} /></p>
    {payload.kind === 'unsubscribe' ? <>
      <p>{payload.listName ? payload.listName + ' · ' : ''}{payload.listId}</p>
      <p>{methodLabel[payload.method]}. This can end delivery of future issues. The original can be archived once its other review decisions are complete.</p>
    </> : <>
      <p>{statusLabel[payload.status]}</p>
      <Receipt receipt={payload.receipt} />
      <p>Close this attempt without sending another request. Any separately authorized archive can proceed once the email is eligible.</p>
    </>}
    <div className="iz-buttons">
      <button className="iz-primary" type="submit" disabled={busy}>{payload.kind === 'unsubscribe' ? 'Confirm unsubscribe' : 'Close request'}</button>
      <button type="button" onClick={cancel} disabled={busy}>Cancel</button>
    </div>
  </form>;
}

export function SubscriptionConfirmInteraction({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const payload = subscriptionConfirmation.safeParse(interaction.payload).data;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  if (!payload) return <p role="alert">This subscription confirmation is unavailable.</p>;
  return <>
    <Confirm payload={payload} busy={busy} cancel={() => void cancel()} confirm={() => {
      setBusy(true);
      void submit(true).catch(() => { setBusy(false); setError(true); });
    }} />
    {error && <p role="alert">Could not confirm. Check the current subscription decision.</p>}
  </>;
}

type Issue = Round['email'][number];

function SubscriptionDecision({ item, accountId, onChanged, onDiscussion, routing }: {
  item: Issue; accountId: string; onChanged: () => Promise<void>; onDiscussion: (emailId: string) => void;
  routing?: ReactNode;
}) {
  const rpc = useRpc<typeof subscriptionRpc>();
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [result, setResult] = useState<Subscription>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const active = result ?? item;
  const ref = { accountId, emailId: item.emailId };
  const open = active.status === 'open' || active.status === 'discovered';
  const preferKeep = item.suggestion !== 'consider_unsubscribe' && !routing;

  async function change(work: () => Promise<void>) {
    setBusy(true); setError('');
    try { await work(); }
    catch { setError('Could not confirm this step. Check the exact request before trying again.'); }
    finally { setBusy(false); }
  }
  function unsubscribe() {
    if (!active.candidate || !active.original) return;
    const { listId, listName, method } = active.candidate;
    setConfirmation({ kind: 'unsubscribe', original: active.original, listId, listName, method });
  }
  const keep = () => void change(async () => { await rpc.call('subscriptionsKeep', ref); await onChanged(); });
  return <section className="iz-card" aria-label="Subscription decision" aria-busy={busy}>
    {open ? <p>{active.candidate && <strong>{active.candidate.listName ?? active.candidate.listId}. </strong>}
      {routing ? 'Choose how to handle future issues.' : suggestionText[item.suggestion]}</p>
      : <p role="status">{statusLabel[active.status]}</p>}
    {active.original && <div className="iz-source"><OriginalLink mail={active.original} />
      <button type="button" onClick={() => onDiscussion(item.emailId)}>Chat about this</button>
    </div>}
    {error && <p role="alert" className="iz-error">{error}</p>}
    <Receipt receipt={active.receipt} />
    {open && !confirmation && <div className="iz-buttons">
      {preferKeep
        ? <button className="iz-primary" disabled={busy} onClick={keep}>Keep subscription</button>
        : <button className="iz-primary" disabled={busy} onClick={unsubscribe}>Review unsubscribe</button>}
      {(preferKeep ? active.candidate && active.original : true) && <details className="iz-other">
        <summary>Other actions</summary>
        <div className="iz-menu-actions">{preferKeep ? <button type="button" disabled={busy} onClick={unsubscribe}><Icon name="MailMinus" aria-hidden="true" />Review unsubscribe</button>
          : <button type="button" disabled={busy} onClick={keep}><Icon name="Check" aria-hidden="true" />Keep subscription</button>}</div>
      </details>}
    </div>}
    {open && !confirmation && routing}
    {needsCheck(active) && !confirmation && <div className="iz-buttons">
      <button className="iz-primary" disabled={busy} onClick={() => void change(async () => {
        const checked = await rpc.call('subscriptionsInspect', ref);
        setResult(checked);
        if (checked.status === 'confirmed') await onChanged();
      })}>Check request</button>
      {active.original && active.recoveryProof && <button type="button" disabled={busy} onClick={() => {
        if (active.original) setConfirmation({ kind: 'close', original: active.original, status: active.status, receipt: active.receipt });
      }}>Review closure</button>}
    </div>}
    {confirmation && <Confirm payload={confirmation} busy={busy} cancel={() => setConfirmation(undefined)} confirm={() => void change(async () => {
      if (confirmation.kind === 'unsubscribe' && active.candidate) {
        await rpc.call('subscriptionsBegin', ref);
        await rpc.call('subscriptionsApply', { ...ref, fingerprint: active.candidate.fingerprint });
      } else if (confirmation.kind === 'close' && active.recoveryProof) {
        await rpc.call('subscriptionsClose', { ...ref, proof: active.recoveryProof });
      }
      setConfirmation(undefined);
      await onChanged();
    })} />}
  </section>;
}

export function ReviewSubscriptions({ emailId, refresh, onChanged, onDiscussion, showEarlier, routing }: {
  emailId?: string; refresh: string; onChanged: () => Promise<void>; onDiscussion: (emailId: string) => void; showEarlier?: boolean;
  routing?: ReactNode;
}) {
  const rpc = useRpc<typeof subscriptionRpc>();
  const [round, setRound] = useState<Round>();
  const [earlier, setEarlier] = useState('');
  const [error, setError] = useState(false);
  async function read() {
    try { setRound(await rpc.call('reviewSubscriptionsRead', null)); setError(false); }
    catch { setError(true); }
  }
  useEffect(() => {
    let current = true;
    void rpc.call('reviewSubscriptionsRead', null).then(value => {
      if (current) { setRound(value); setError(false); }
    }).catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [rpc, emailId, refresh, showEarlier]);
  if (error) return <p role="alert">Could not load subscription review. <button type="button" onClick={() => void read()}>Check again</button></p>;
  const accountId = round?.scope?.accountId;
  const item = emailId ? round?.email.find(entry => entry.emailId === emailId) : undefined;
  const earlierItem = round?.unresolved.find(entry => entry.emailId === earlier);
  const changed = async () => { await read(); await onChanged(); };
  if (!accountId || !round) return emailId ? <p role="status">Loading subscription decision…</p> : null;
  return <>
    {emailId && (item ? <SubscriptionDecision key={item.emailId + ':' + item.status} item={item} accountId={accountId}
      onChanged={changed} onDiscussion={onDiscussion} routing={routing} /> : <p role="status">Refreshing subscription decision…</p>)}
    {showEarlier && round.unresolved.length > 0 && <details className="iz-card iz-other">
      <summary>Earlier subscription decisions</summary>
      <label>Original<select value={earlierItem?.emailId ?? ''} onChange={event => setEarlier(event.target.value)}>
        <option value="">Choose an earlier request</option>
        {round.unresolved.map(entry => <option key={entry.emailId} value={entry.emailId}>
          {entry.original?.subject || 'Fastmail email'} · {statusLabel[entry.status]}
        </option>)}
      </select></label>
      {round.unresolvedCount > round.unresolved.length && <p>Resolve earlier requests to see more.</p>}
      {earlierItem && <SubscriptionDecision key={earlierItem.emailId + ':' + earlierItem.status} item={earlierItem} accountId={accountId}
        onChanged={changed} onDiscussion={onDiscussion} />}
    </details>}
  </>;
}

import React, { useEffect, useState } from 'react';
import { useRpc, type PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { reviewRpc } from './review-contract.ts';
import { subscriptionConfirmation, subscriptionRpc, type Subscription, type SubscriptionReceipt } from './subscription-contract.ts';
import { vancouverTime } from './vancouver.ts';

type Round = z.infer<typeof subscriptionRpc.subscriptionsRead.output>;
type Setup = z.infer<typeof reviewRpc.reviewSetup.output>;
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
const manualFollowup = {
  identity_unverified: 'Use the sender’s trusted subscription settings and confirm the specific list.',
  method_unavailable: 'Open the original in Fastmail or use the sender’s trusted subscription settings.',
  message_unavailable: 'Check that Email Unsubscribe can read the Fastmail source, or open the original and manage the subscription with the sender.',
  verified: '',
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
      <p>{methodLabel[payload.method]}. This can end delivery of future issues. This email stays in its folder.</p>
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

export function SubscriptionPanel() {
  const rpc = useRpc<typeof subscriptionRpc>();
  const review = useRpc<typeof reviewRpc>();
  const [setup, setSetup] = useState<Setup>();
  const [round, setRound] = useState<Round>();
  const [folder, setFolder] = useState('');
  const [order, setOrder] = useState<'oldest' | 'newest'>('oldest');
  const [selected, setSelected] = useState('');
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [recovery, setRecovery] = useState<Subscription>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');

  async function load() {
    setBusy(true); setError('');
    try {
      const [configuration, current] = await Promise.all([review.call('reviewSetup', null), rpc.call('subscriptionsRead', null)]);
      setSetup(configuration); setRound(current);
      setFolder(current.scope?.mailboxId ?? configuration.catalog?.folders.find(item => item.inbox)?.id ?? '');
      setOrder(current.scope?.order ?? 'oldest');
    } catch { setError('Could not open subscription review.'); }
    finally { setBusy(false); }
  }
  useEffect(() => { void load(); }, [review, rpc]);
  const accountId = setup?.catalog?.accountId;
  const items = round ? [...round.email, ...round.unresolved] : [];
  const item = items.find(entry => entry.emailId === selected) ?? items[0];
  const active = recovery?.emailId === item?.emailId ? recovery ?? item : item;
  const position = active ? items.findIndex(entry => entry.emailId === active.emailId) : -1;
  const first = round?.email.includes(item);
  async function change(work: () => Promise<void>) {
    setBusy(true); setError('');
    try { await work(); }
    catch { setError('Could not complete this step. Refresh the review or check the original email.'); }
    finally { setBusy(false); }
  }
  function update(next: Round) {
    setRound(next); setRecovery(undefined); setConfirmation(undefined);
  }
  function browse(emailId = '') {
    setSelected(emailId); setRecovery(undefined); setConfirmation(undefined);
  }
  const ref = round?.scope && active ? { accountId: round.scope.accountId, emailId: active.emailId } : undefined;

  return <main className="iz-review" aria-busy={busy}>
    <nav aria-label="Inbox Zero"><a href="/plugins/inbox-zero/inbox-zero">Review</a> · <a href="/plugins/inbox-zero/history">Folder history</a></nav>
    {error && <p role="alert" className="iz-error">{error}</p>}
    {!setup && busy && <p role="status">Loading Fastmail folders…</p>}
    {!setup?.catalog && !busy && <>
      <p>Connect a Fastmail JMAP mail token in BB Settings to browse subscriptions.</p>
      <div><button type="button" onClick={() => void load()}>Check again</button></div>
    </>}
    {setup?.catalog && <form className="iz-scope" onSubmit={event => {
      event.preventDefault();
      if (accountId && folder) void change(async () => {
        update(await rpc.call('subscriptionsStart', { accountId, mailboxId: folder, order })); browse();
      });
    }}>
      <label>Fastmail folder<select value={folder} onChange={event => setFolder(event.target.value)}>
        <option value="">Choose a folder</option>
        {setup.catalog.folders.map(box => <option value={box.id} key={box.id}>{box.path}</option>)}
      </select></label>
      <label>Order<select value={order} onChange={event => setOrder(event.target.value === 'newest' ? 'newest' : 'oldest')}>
        <option value="oldest">Oldest first</option><option value="newest">Newest first</option>
      </select></label>
      <button className="iz-primary" disabled={busy || !folder}>Browse subscriptions</button>
    </form>}
    {round?.scope && <>
      {round.unresolvedCount > round.unresolved.length && <p>Close earlier requests to see the remaining {round.unresolvedCount - round.unresolved.length}.</p>}
      {round.unresolved.length > 0 && <section className="iz-card" aria-label="Earlier subscription decisions">
        <h2>Earlier subscription decisions</h2>
        <ul className="iz-mail">
          {round.unresolved.map(entry => <li key={entry.emailId}>
            <button type="button" disabled={busy} onClick={() => browse(entry.emailId)}>
              {entry.original?.subject || 'Fastmail email'}
            </button>
            <small>{statusLabel[entry.status]}</small>
          </li>)}
        </ul>
      </section>}
      {round.unavailable > 0 && <p role="status">{round.unavailable} emails could not be verified in this folder.</p>}
      {!items.length && <p>No verified originals on this page.</p>}
      {active && ref && <section className="iz-card" aria-label="Current email">
        <p>{first ? 'Email ' + (position + 1) + ' of ' + round.email.length : 'Earlier request needing review'}</p>
        {active.original && <>
          <h2><OriginalLink mail={active.original} /></h2>
          <time dateTime={active.original.receivedAt}>{vancouverTime(Date.parse(active.original.receivedAt))} Vancouver time</time>
        </>}
        <p role="status">{statusLabel[active.status]}</p>
        {active.candidate && <p>{active.candidate.listName ? active.candidate.listName + ' · ' : ''}{active.candidate.listId}</p>}
        {['discovered', 'open'].includes(active.status) && item && <p>{suggestionText[item.suggestion]}{' '}
          {!item.candidate && manualFollowup[item.reason]}</p>}
        {needsCheck(active) && <p>Check the request before closing it. If the outcome is unclear, verify the list in your mail app or the sender’s subscription settings before sending another request.</p>}
        {item && item.openDecisions.length > 0 && <ul className="iz-links">
          {item.openDecisions.map((summary, index) => <li key={index}>{summary}</li>)}
        </ul>}
        <Receipt receipt={active.receipt} />
        <div className="iz-buttons">
          {['discovered', 'open'].includes(active.status) && <>
            {active.original && active.candidate && <button className="iz-primary" disabled={busy} onClick={() => void change(async () => {
              const opened = await rpc.call('subscriptionsBegin', ref);
              update(opened);
              const pending = [...opened.email, ...opened.unresolved].find(entry => entry.emailId === active.emailId);
              if (pending?.status === 'open' && pending.original && pending.candidate) {
                const { listId, listName, method } = pending.candidate;
                setConfirmation({ kind: 'unsubscribe', original: pending.original, listId, listName, method });
              }
            })}>Review unsubscribe</button>}
            <button disabled={busy} onClick={() => void change(async () => update(await rpc.call('subscriptionsKeep', ref)))}>Keep subscription</button>
          </>}
          {needsCheck(active) && <button disabled={busy} onClick={() => void change(async () => setRecovery(await rpc.call('subscriptionsInspect', ref)))}>Check request</button>}
          {needsCheck(active) && active.original && active.recoveryProof && <button disabled={busy} onClick={() => {
            if (active.original) setConfirmation({ kind: 'close', original: active.original, status: active.status, receipt: active.receipt });
          }}>Review closure</button>}
        </div>
        {confirmation && <Confirm payload={confirmation} busy={busy} cancel={() => setConfirmation(undefined)} confirm={() => void change(async () => {
          if (confirmation.kind === 'unsubscribe' && active.candidate)
            update(await rpc.call('subscriptionsApply', { ...ref, fingerprint: active.candidate.fingerprint }));
          else if (confirmation.kind === 'close' && active.recoveryProof)
            update(await rpc.call('subscriptionsClose', { ...ref, proof: active.recoveryProof }));
        })} />}
      </section>}
      <div className="iz-buttons">
        <button disabled={busy || position <= 0} onClick={() => browse(items[position - 1].emailId)}>Previous email</button>
        <button disabled={busy || position < 0 || position >= items.length - 1} onClick={() => browse(items[position + 1].emailId)}>Next email</button>
        <button disabled={busy || !round.next} onClick={() => void change(async () => {
          update(await rpc.call('subscriptionsNext', null)); browse();
        })}>Next page</button>
      </div>
    </>}
  </main>;
}

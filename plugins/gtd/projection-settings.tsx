import { useEffect, useId, useRef, useState } from 'react';
import { useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { rpcContract } from './contract.ts';
import { projectionPollSeconds } from './domain/projection.ts';
import { projectionInterval, type fastmailAccount, type projectionChange, type projectionRpc } from './projection-contract.ts';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from './components/ui/dialog.tsx';

type Status = z.infer<typeof projectionRpc.correspondenceProjectionStatus.output>;
type Account = z.infer<typeof fastmailAccount>;
type Change = z.infer<typeof projectionChange>;
const guide = 'https://github.com/mattwynne/pa-bb/blob/main/plugins/gtd/docs/project-email-correspondence.md#fastmail-projection';
const managedLabels = 'GTD manages the top-level Active label and the labels directly under Projects. It removes obsolete project labels and keeps their messages.';
const button = 'min-h-9 rounded-md border px-3 py-1.5 text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50';
const primary = button + ' border-primary bg-primary text-primary-foreground';
const secondary = button + ' bg-background text-foreground hover:bg-muted';

const errors = {
  account_unavailable: 'GTD could not verify the Fastmail account. Check the JMAP mail token and refresh status.',
  account_changed: 'The Fastmail account changed. Review the current account and try again.',
  labels_unavailable: 'GTD could not verify the managed labels. Check the top-level Projects label in Fastmail.',
  settings_changed: 'The projection settings changed while GTD was checking the account. Review the current settings.',
};
const passLabels = {
  applied: 'Last pass completed.',
  incomplete: 'Last pass was incomplete. GTD will check again.',
  unavailable: 'Last pass could not complete. Check Fastmail and refresh status.',
};

export function ProjectionSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const rpcRef = useRef(rpc);
  rpcRef.current = rpc;
  const [status, setStatus] = useState<Status>();
  const [interval, setInterval] = useState('');
  const [pending, setPending] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState(false);
  const accountHeading = useRef<HTMLHeadingElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const intervalId = useId();

  async function read() {
    const next = await rpcRef.current.call('correspondenceProjectionStatus', null);
    setStatus(next);
    setInterval(String(next.pollSeconds));
  }

  useEffect(() => {
    void read().catch(() => setError('GTD settings could not load. Refresh status to try again.'))
      .finally(() => setPending(false));
  }, []);

  async function refresh() {
    setPending(true);
    setError('');
    setNotice('');
    try { await read(); }
    catch { setError('GTD settings could not load. Refresh status to try again.'); }
    finally { setPending(false); }
  }

  async function save(change: Change) {
    setPending(true);
    setError('');
    setNotice('');
    try {
      const { outcome } = await rpcRef.current.call('changeCorrespondenceProjection', change);
      if (outcome === 'saved') {
        setNotice(change.action === 'enable' ? 'Fastmail projection enabled.'
          : change.action === 'disable' ? 'Fastmail projection disabled.' : 'Polling interval saved.');
      } else setError(errors[outcome]);
    } catch {
      setError('GTD could not confirm the change. Check the current settings before trying again.');
    }
    setConfirm(false);
    try { await read(); }
    catch { setStatus(undefined); setError('GTD could not read the current settings. Refresh status before trying again.'); }
    finally { setPending(false); }
  }

  const enabled = status?.enabledAccounts.find(account => account.provider === 'fastmail');
  const verified = status?.fastmail.status === 'verified' ? status.fastmail : undefined;
  const matching = enabled && verified && enabled.accountId === verified.accountId;
  const account: Account | undefined = verified && { provider: 'fastmail', accountId: verified.accountId };
  const ready = verified?.labels === 'ready';
  const seconds = projectionInterval.safeParse(interval.trim() ? Number(interval) : NaN);
  const invalid = status && !seconds.success;

  return <div className="grid min-w-0 gap-3 text-sm">
    <div className="grid min-w-0 gap-3 rounded-lg border p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 wrap-anywhere">
          <h3 ref={accountHeading} tabIndex={-1} className="font-medium">Fastmail</h3>
          <p className="text-muted-foreground" role="status">
            {status ? enabled ? status.legacyAccount ? 'Enabled by server configuration' : 'Enabled' : 'Off' : pending ? 'Checking status…' : 'Status unavailable'}
            {matching || (!enabled && verified) ? <span className="block">{verified?.username ?? verified?.accountId}</span> : null}
          </p>
        </div>
        {enabled ? <button ref={toggle} type="button" className={secondary} disabled={pending}
          onClick={() => void save({ action: 'disable', account: enabled })}>Disable</button>
          : account && ready && <Dialog open={confirm} onOpenChange={open => { if (!pending) setConfirm(open); }}>
            <DialogTrigger asChild><button ref={toggle} type="button" className={primary} disabled={pending}>Enable</button></DialogTrigger>
            <DialogContent hideCloseButton className="max-w-[calc(100%-2rem)] sm:max-w-lg"
              onEscapeKeyDown={event => { if (pending) event.preventDefault(); }}
              onInteractOutside={event => { if (pending) event.preventDefault(); }}
              onAfterCloseAutoFocus={() => {
                if (toggle.current && !toggle.current.disabled) toggle.current.focus();
                else accountHeading.current?.focus();
              }}>
              <DialogTitle className="wrap-anywhere">Enable projection for {verified?.username ?? account.accountId}?</DialogTitle>
              <DialogDescription>{managedLabels}</DialogDescription>
              <div className="flex flex-wrap justify-end gap-2">
                <DialogClose asChild><button type="button" className={secondary} disabled={pending}>Cancel</button></DialogClose>
                <button type="button" className={primary} disabled={pending}
                  onClick={() => void save({ action: 'enable', account })}>{pending ? 'Enabling…' : 'Enable projection'}</button>
              </div>
            </DialogContent>
          </Dialog>}
      </div>
      {verified && enabled && !matching && <p role="alert">The JMAP token now verifies {verified.username ?? verified.accountId}. Disable the previous account before enabling this account.</p>}
      {status?.fastmail.status === 'token_missing' && <p>To set up projection, save a JMAP mail token in <a className="underline" href="/settings/plugins/fastmail">Fastmail Configuration</a>, then return here and refresh status.</p>}
      {status?.fastmail.status === 'unavailable' && <p role="alert">GTD could not verify the primary personal account. Check the Fastmail plugin and its JMAP mail token, then refresh status.</p>}
      {verified?.labels === 'projects_missing' && <p>Create a top-level <strong>Projects</strong> label in Fastmail, then refresh status.</p>}
      {verified?.labels === 'unavailable' && <p role="alert">GTD could not verify the managed labels. Check the JMAP mail access and the Active and Projects labels in Fastmail.</p>}
      {enabled && matching && ready && <p className="text-muted-foreground">{status?.lastPass ? passLabels[status.lastPass] : 'Waiting for the first pass.'}</p>}
      {status && <p className="text-muted-foreground">{managedLabels}</p>}
      {status && <form className="grid gap-2 border-t pt-3" onSubmit={event => {
        event.preventDefault();
        if (seconds.success && !pending && seconds.data !== status.pollSeconds)
          void save({ action: 'set_interval', pollSeconds: seconds.data });
      }}>
        <label htmlFor={intervalId} className="font-medium">Mailbox polling interval (seconds)</label>
        <p id={intervalId + '-help'} className="text-muted-foreground">{projectionPollSeconds.min}–{projectionPollSeconds.max} seconds. The default is {projectionPollSeconds.default}. GTD changes queue an immediate check.</p>
        <div className="flex flex-wrap items-center gap-2">
          <input id={intervalId} type="number" min={projectionPollSeconds.min} max={projectionPollSeconds.max} step={1} required value={interval} disabled={pending}
            aria-describedby={intervalId + '-help'} aria-invalid={Boolean(invalid)}
            className="w-28 min-w-0 rounded-md border bg-background px-2 py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onChange={event => setInterval(event.target.value)} />
          <button type="submit" className={secondary} disabled={pending || invalid || seconds.data === status.pollSeconds}>Save interval</button>
        </div>
      </form>}
      {notice && <p role="status">{notice}</p>}
      {error && <p role="alert">{error}</p>}
    </div>
    <div className="flex flex-wrap items-center gap-3">
      <button type="button" className={secondary} disabled={pending} onClick={() => void refresh()}>Refresh status</button>
      <a href={guide} target="_blank" rel="noreferrer" className="rounded-sm underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">Setup guide</a>
    </div>
  </div>;
}

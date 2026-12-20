import { useCallback, useEffect, useRef, useState } from 'react';
import { definePluginApp, useBbNavigate, useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { rpcContract } from './contract.ts';
import { ConnectionAccount, ConnectionAccounts, ConnectionAlert, ConnectionButton, ConnectionDisclosure, ConnectionEmpty, ConnectionFooter, ConnectionGuide, ConnectionHeading, ConnectionLoading, ConnectionSetup } from './connection-ui.tsx';
import { Input } from './components/ui/input.js';
import './connection-ui.css';
import './app.css';
import { JournalPanel } from './journal.tsx';
import { destinationDetail } from './destination.ts';
import { useDestinations } from './use-destinations.ts';
import { bothLibraries, combinedLibraries } from './journal-libraries.ts';
import { PhotoViewForm } from './photo-view-form.tsx';
import { photoViewRenderer } from './photo-view-contract.ts';

const GUIDE = 'https://github.com/mattwynne/pa-bb/blob/main/plugins/photos/README.md';
const HTTP = '/api/v1/plugins/photos/http';
type Status = z.infer<typeof rpcContract.status.output>;
type Entry = { name: string; directory: boolean; size: number | null };
type BrowseView = { listing: string; entries: Entry[]; total: number; path: string[] };
type LibraryChoices = Extract<z.infer<typeof rpcContract.photoLibraries.output>, { ok: true }>;

async function submit(path: string, value: object): Promise<Status> {
  const response = await fetch(`${HTTP}/${path}`, {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });
  const reply = await response.json();
  if (!reply.ok) throw new Error(reply.error);
  return reply.status;
}

function JournalLibrary() {
  const rpc = useRpc<typeof rpcContract>();
  const [choices, setChoices] = useState<LibraryChoices | null>(null);
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [draft, setDraft] = useState('');

  useEffect(() => {
    let active = true;
    void rpc.call('photoLibraries', null).then(result => {
      if (!active) return;
      if (!result.ok) { setError(result.error); return; }
      setChoices(result);
      setDraft(result.selected ?? '');
    }).catch(() => {
      if (active) setError('Could not load your Journal library choices.');
    });
    return () => { active = false; };
  }, [rpc, retry]);

  async function save() {
    setSaving(true);
    setSaved(false);
    try {
      const result = await rpc.call('saveJournalLibrary', { library: draft });
      if (!result.ok) { setError(result.error); return; }
      setChoices(current => current && { ...current, selected: draft });
      setSaved(true);
    } catch {
      setError('Could not confirm the Journal library change.');
    } finally {
      setSaving(false);
    }
  }

  if (error) return <ConnectionAlert>{error} <ConnectionButton onClick={() => {
    setChoices(null);
    setError('');
    setSaved(false);
    setRetry(value => value + 1);
  }}>Reload library choices</ConnectionButton></ConnectionAlert>;
  if (!choices) return <ConnectionLoading>Loading Journal library choices…</ConnectionLoading>;
  if (choices.libraries.length === 0) return <ConnectionEmpty>No photo library is available for Journal.</ConnectionEmpty>;
  return <form className="pa-photos__form" onSubmit={event => {
    event.preventDefault();
    if (!saving && draft !== choices.selected) void save();
  }}>
    <label>
      Journal library
      <select value={draft} disabled={saving || choices.libraries.length === 1} onChange={event => {
        setDraft(event.currentTarget.value);
        setSaved(false);
      }}>
        {combinedLibraries(choices.libraries) && <option value={bothLibraries}>Both Libraries</option>}
        {choices.libraries.map(library => <option key={library.id} value={library.id}>{library.name}</option>)}
      </select>
    </label>
    {choices.libraries.length > 1 && <div className="pa-photos__actions">
      <ConnectionButton type="submit" aria-disabled={saving || draft === choices.selected}>Save library</ConnectionButton>
      <span role="status" className="pa-photos__status">{saving ? 'Saving…' : saved ? 'Journal library saved.' : ''}</span>
    </div>}
  </form>;
}

function ApplePhotos({ state, refresh }: { state: Status['apple']; refresh(): Promise<void> }) {
  const rpc = useRpc<typeof rpcContract>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [view, setView] = useState<BrowseView | null>(null);
  const [preview, setPreview] = useState<{ name: string; url: string } | null>(null);
  const browserHeading = useRef<HTMLHeadingElement>(null);
  const focusBrowser = useRef(false);

  useEffect(() => {
    if (view && focusBrowser.current) { browserHeading.current?.focus(); focusBrowser.current = false; }
  }, [view]);

  async function act(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Try the request again.'); }
    finally { setBusy(false); }
  }

  async function open(index: number | null, root = false) {
    setPreview(null);
    await act(async () => {
      const parent = view && !root ? { listing: view.listing, index } : null;
      const reply = await rpc.call('browse', { parent });
      if (!reply.ok) throw new Error(reply.error);
      const path = !parent || !view ? [] : index === null ? view.path.slice(0, -1) : [...view.path, view.entries[index].name];
      focusBrowser.current = true;
      setView({ ...reply, path });
    });
  }

  async function more() {
    if (!view) return;
    await act(async () => {
      const reply = await rpc.call('page', { listing: view.listing, offset: view.entries.length });
      if (!reply.ok) throw new Error(reply.error);
      setView({ ...view, entries: [...view.entries, ...reply.entries] });
    });
  }

  async function getFile(index: number, mode: 'download' | 'preview') {
    if (!view) return;
    await act(async () => {
      const reply = await rpc.call('download', { listing: view.listing, index, mode });
      if (!reply.ok) throw new Error(reply.error);
      const url = `/api/v1/plugins/icloud/http/photo-download?ticket=${encodeURIComponent(reply.ticket)}`;
      if (mode === 'preview') setPreview({ name: view.entries[index].name, url });
      else {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = view.entries[index].name;
        anchor.referrerPolicy = 'no-referrer';
        anchor.click();
      }
    });
  }

  return <section className="pa-photos__service" aria-label="iCloud Photos">
    <ConnectionHeading title="iCloud Photos" action={state === 'shared' && <ConnectionButton tone="primary" disabled={busy} onClick={() => void open(null, true)}>Browse library</ConnectionButton>} />
    {busy && <p role="status" className="pa-photos__status">Working…</p>}
    {error && <ConnectionAlert>{error}</ConnectionAlert>}
    {state !== 'shared' ? <ConnectionSetup title={state === 'disconnected' ? 'Connect Apple in iCloud' : 'iCloud plugin required'}>
      <p>{state === 'disconnected'
        ? 'Sign in once in iCloud settings, then return here to browse your photo library.'
        : 'Enable or update the iCloud plugin to use its Apple connection for Photos.'}</p>
      <div className="pa-photos__actions">
        <ConnectionGuide href="/plugins/icloud?configure=icloud">Open iCloud settings</ConnectionGuide>
        <ConnectionButton disabled={busy} onClick={() => void act(refresh)}>Refresh connection</ConnectionButton>
      </div>
    </ConnectionSetup> : <>
      {!view && <ConnectionAccounts><ConnectionAccount initial="A" label="iCloud connection" status="Sign-in available" /></ConnectionAccounts>}
      <JournalLibrary />
      {view && <div className="pa-photos__browser" aria-label="Photo library browser">
        <div className="pa-photos__actions">
          {view.path.length > 0 && <ConnectionButton disabled={busy} onClick={() => void open(null)}>Up one level</ConnectionButton>}
          <h4 ref={browserHeading} tabIndex={-1} className="pa-photos__path">{view.path.length ? view.path.join(' / ') : 'Photo libraries'}</h4>
        </div>
        {preview && <figure className="pa-photos__preview"><figcaption className="pa-photos__actions"><span>{preview.name}</span>
          <ConnectionButton onClick={() => setPreview(null)}>Close preview</ConnectionButton></figcaption>
          <img src={preview.url} alt={preview.name} referrerPolicy="no-referrer" onError={() => { setError('This photo could not be opened. Try downloading the original.'); setPreview(null); }} />
        </figure>}
        {view.total === 0 ? <ConnectionEmpty>This location is empty.</ConnectionEmpty> : <ul className="pa-photos__items">
          {view.entries.map((entry, index) => <li key={entry.name}>
            {entry.directory ? <ConnectionButton disabled={busy} aria-label={`Open ${entry.name}`} onClick={() => void open(index)}>{entry.name}</ConnectionButton> : <>
              <span>{entry.name}</span><div className="pa-photos__actions">
                {(/\.(?:jpe?g|png|gif|webp)$/i.test(entry.name)) && <ConnectionButton disabled={busy} aria-label={`Preview ${entry.name}`} onClick={() => void getFile(index, 'preview')}>Preview</ConnectionButton>}
                <ConnectionButton disabled={busy} aria-label={`Download ${entry.name}`} onClick={() => void getFile(index, 'download')}>Download</ConnectionButton>
              </div>
            </>}
          </li>)}
        </ul>}
        {view.entries.length < view.total && <ConnectionButton disabled={busy} onClick={() => void more()}>Show more</ConnectionButton>}
      </div>}
    </>}
  </section>;
}

function Grain({ endpoint, account: signIn, setSignIn, setStatus }: {
  endpoint: string | null; account: Status['grainSignIn']; setSignIn(value: Status['grainSignIn']): void; setStatus(value: Status): void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useBbNavigate();
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState(endpoint ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [verified, setVerified] = useState(false);
  const [handoff, setHandoff] = useState<{ url: string; handled: boolean } | null>(null);
  const [timedOut, setTimedOut] = useState(false);
  const handoffLink = useRef<HTMLAnchorElement>(null);
  const pending = signIn.state === 'signing_in';
  const signedIn = signIn.state === 'signed_in';
  useEffect(() => {
    if (handoff && !handoff.handled) handoffLink.current?.focus();
  }, [handoff]);

  useEffect(() => {
    setTimedOut(false);
    if (!endpoint || !pending) { setHandoff(null); return; }
    const timeout = window.setTimeout(() => setTimedOut(true), 10 * 60_000 + 5_000);
    return () => window.clearTimeout(timeout);
  }, [endpoint, pending]);

  useEffect(() => {
    if (!endpoint || busy) return;
    let current = true;
    let inFlight = false;
    let timer: number | undefined;
    function schedule() {
      if (!timedOut) timer = window.setTimeout(refresh, pending ? 2000 : 20_000);
    }
    async function refresh() {
      if (inFlight) return;
      window.clearTimeout(timer);
      inFlight = true;
      try {
        const value = await rpc.call('grainSignIn', null);
        if (current) setSignIn(value);
      } catch {
        // Retry transient background failures within the sign-in polling window.
      } finally {
        inFlight = false;
        if (current) schedule();
      }
    }
    schedule();
    window.addEventListener('focus', refresh);
    return () => { current = false; window.clearTimeout(timer); window.removeEventListener('focus', refresh); };
  }, [endpoint, rpc, pending, timedOut, busy, setSignIn]);

  async function act(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Try the request again.'); }
    finally { setBusy(false); }
  }

  function beginSignIn() {
    void act(async () => {
      const response = await fetch(`${HTTP}/grain-start`, {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      const result = await response.json();
      if (!result.ok) throw new Error(result.error);
      let handled = false;
      try { handled = navigate.openUrl(result.authorizationUrl); }
      catch { /* The user can still open the link directly. */ }
      // openUrl can report the request was handled even if the web browser
      // blocks the new tab. Keep a direct link for a user-initiated click.
      setHandoff({ url: result.authorizationUrl, handled });
      setSignIn({ state: 'signing_in' });
    });
  }

  return <section className="pa-photos__service" aria-label="Grain">
    <ConnectionHeading title="Grain" action={endpoint && !editing && !signedIn && !pending &&
      <ConnectionButton tone="primary" disabled={busy} onClick={beginSignIn}>
        {signIn.state === 'expired' ? 'Sign in to Grain again' : 'Sign in to Grain'}
      </ConnectionButton>} />
    {error && <ConnectionAlert>{error}</ConnectionAlert>}
    {editing || !endpoint ? <ConnectionSetup title="Connect a Grain MCP server">
      <p>Save the HTTPS MCP endpoint for your Grain instance, then sign in.</p>
      <form className="pa-photos__form" onSubmit={event => {
        event.preventDefault();
        void act(async () => { setStatus(await submit('grain-connect', { endpoint: url })); setEditing(false); setVerified(false); });
      }}>
        <label>MCP endpoint<Input type="url" placeholder="https://photos.example.com/mcp" value={url} onChange={event => setUrl(event.target.value)} maxLength={2048} required /></label>
        <div className="pa-photos__actions"><ConnectionButton type="submit" tone="primary" disabled={busy}>Save endpoint</ConnectionButton>
          {endpoint && <ConnectionButton disabled={busy} onClick={() => { setEditing(false); setError(''); }}>Cancel</ConnectionButton>}</div>
      </form>
    </ConnectionSetup> : <>
      {signedIn ? <ConnectionAccounts><ConnectionAccount initial={signIn.handle[0].toUpperCase()} label={signIn.handle}
        status="Signed in" action={<ConnectionButton disabled={busy} onClick={() => void act(async () => {
          setStatus(await submit('grain-sign-out', {})); setVerified(false);
        })}>Sign out</ConnectionButton>} /></ConnectionAccounts> : <>
        {pending && <>
          <p role="status" className="pa-photos__status">{timedOut ? 'BB stopped checking for sign-in. Cancel to start again.'
            : handoff && !handoff.handled ? 'BB couldn’t open Grain. Use the link to sign in.'
            : 'Complete Grain sign-in in your browser.'}</p>
          <div className="pa-photos__actions pa-photos__sign-in-actions">
            {handoff && !timedOut && <a ref={handoffLink} className="pa-connection__guide" href={handoff.url}
              target="_blank" rel="noopener noreferrer">Open Grain sign-in</a>}
            <ConnectionButton disabled={busy} onClick={() => void act(async () => {
              setStatus(await submit('grain-cancel', {}));
              setHandoff(null);
            })}>Cancel</ConnectionButton>
          </div>
        </>}
        {signIn.state === 'error' && !error && <ConnectionAlert>Grain sign-in didn’t finish. Try again.</ConnectionAlert>}
        {signIn.state === 'expired' && <ConnectionAlert severity="warning">Your Grain session expired.</ConnectionAlert>}
        {signIn.state === 'signed_out' && <p className="pa-photos__status">Sign in to share galleries from Journal.</p>}
      </>}
      <ConnectionDisclosure summary="Manage Grain connection">
        <p className="pa-photos__status">{new URL(endpoint).host}</p>
        <div className="pa-photos__actions">
          <ConnectionButton disabled={busy} onClick={() => void act(async () => {
            setVerified(false);
            const result = await rpc.call('checkGrain', null);
            if (!result.ok) throw new Error(result.error);
            setVerified(true);
          })}>Check connection</ConnectionButton>
          <ConnectionButton disabled={busy} onClick={() => { setUrl(endpoint); setError(''); setEditing(true); }}>Change endpoint</ConnectionButton>
          <ConnectionButton disabled={busy} onClick={() => void act(async () => {
            setStatus(await submit('grain-disconnect', {})); setUrl(''); setVerified(false);
          })}>Remove endpoint</ConnectionButton>
        </div>
        {verified && <p role="status" className="pa-photos__status">MCP connection verified.</p>}
      </ConnectionDisclosure>
    </>}
  </section>;
}

function SharingGroup({ group, account, setStatus }: {
  group: Status['group']; account: Status['grainSignIn']; setStatus(value: Status): void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const { list, error: loadError, refresh } = useDestinations(rpc, account.state === 'signed_in' ? account.handle : null);
  const [choice, setChoice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);
  const options = list?.destinations.filter(item => item.kind === 'group') ?? [];
  const selected = choice ?? list?.defaultId ?? '';

  async function save() {
    if (busy) return;
    const next = options.find(item => item.id === selected && !item.unavailable);
    if (selected && !next) return;
    setBusy(true); setError(''); setSaved(false);
    try {
      setStatus(next ? await submit('group-save', { did: next.id, handle: next.handle }) : await submit('group-clear', {}));
      setChoice(undefined);
      setSaved(true);
      refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not save the default group.'); }
    finally { setBusy(false); }
  }

  return <section className="pa-photos__service" aria-label="Journal sharing">
    <ConnectionHeading title="Journal sharing" />
    {error && <ConnectionAlert>{error}</ConnectionAlert>}
    {loadError && <ConnectionAlert>{loadError} <ConnectionButton onClick={refresh}>Try again</ConnectionButton></ConnectionAlert>}
    {account.state !== 'signed_in' ? <p className="pa-photos__status">Sign in to Grain to choose a default group.</p>
      : !list ? !loadError && <ConnectionLoading>Loading Grain groups…</ConnectionLoading>
      : <form className="pa-photos__form" onSubmit={event => { event.preventDefault(); void save(); }}>
        <label>Default group<select value={selected} disabled={busy || !options.length && !group}
          onChange={event => { setChoice(event.target.value); setSaved(false); }}>
          <option value="">No default group</option>
          {options.map(item => <option key={item.id} value={item.id} disabled={Boolean(item.unavailable)}>
            {item.name}{item.unavailable ? ` · ${destinationDetail(item)}` : ''}
          </option>)}
        </select></label>
        {group && !list.defaultId && <ConnectionAlert severity="warning">The saved group is unavailable on this account.</ConnectionAlert>}
        {!options.length && !group && <ConnectionEmpty>No Grain groups are available on this account.</ConnectionEmpty>}
        <p className="pa-photos__status">Journal uses your last destination when it’s available.</p>
        <div className="pa-photos__actions">
          <ConnectionButton type="submit" disabled={busy || (choice === undefined ? !group || Boolean(list.defaultId) : choice === (list.defaultId ?? ''))}>
            Save default group
          </ConnectionButton>
          {saved && <span role="status" className="pa-photos__status">Default group saved.</span>}
        </div>
      </form>}
    <RecentShares />
  </section>;
}

const shareOutcomeLabels = {
  started: 'Started', shared: 'Shared', failed: 'Failed', uncertain: 'Needs verification', not_sent: 'No attempt found',
};

function RecentShares() {
  const rpc = useRpc<typeof rpcContract>();
  const [shares, setShares] = useState<z.infer<typeof rpcContract.recentShares.output> | null>(null);
  const [error, setError] = useState(false);
  async function refresh() {
    try { setShares(await rpc.call('recentShares', null)); setError(false); }
    catch { setError(true); }
  }
  useEffect(() => { void refresh(); }, []);
  return <ConnectionDisclosure summary="Recent shares">
    {error && <ConnectionAlert>Could not load recent shares. <ConnectionButton onClick={() => void refresh()}>Try again</ConnectionButton></ConnectionAlert>}
    {shares === null ? !error && <ConnectionLoading>Loading recent shares…</ConnectionLoading>
      : shares.length === 0 ? !error && <ConnectionEmpty>No recent shares.</ConnectionEmpty>
      : <ul className="pa-photos__share-history">
        {shares.map(share => <li key={share.operationId}>
          <time dateTime={share.startedAt}>{new Date(share.startedAt).toLocaleString(undefined, {
            dateStyle: 'medium', timeStyle: 'short',
          })}</time>
          <span>{share.photoCount} {share.photoCount === 1 ? 'photo' : 'photos'} · {shareOutcomeLabels[share.outcome]}
            {share.checkOnly ? ' · Status check' : ''}</span>
          {share.destination && <span>{share.destination.name}</span>}
          <span className="pa-photos__operation-id">Operation ID <code>{share.operationId}</code></span>
        </li>)}
      </ul>}
  </ConnectionDisclosure>;
}

function PhotosSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState(false);
  const setGrainSignIn = useCallback((grainSignIn: Status['grainSignIn']) => {
    setStatus(current => current && { ...current, grainSignIn });
  }, []);
  async function refresh() {
    try { setStatus(await rpc.call('status', null)); setError(false); }
    catch { setError(true); }
  }
  useEffect(() => { void refresh(); }, []);
  return <div className="pa-photos">
    {error && <ConnectionAlert>Could not read your Photos settings. <ConnectionButton onClick={() => void refresh()}>Try again</ConnectionButton></ConnectionAlert>}
    {status ? <><ApplePhotos key={status.apple} state={status.apple} refresh={refresh} />
      <Grain endpoint={status.grain} account={status.grainSignIn} setSignIn={setGrainSignIn} setStatus={setStatus} />
      <SharingGroup key={status.grainSignIn.state === 'signed_in' ? status.grainSignIn.handle : ''}
        group={status.group} account={status.grainSignIn} setStatus={next => setStatus(current => current && { ...current, group: next.group })} /></>
      : !error && <ConnectionLoading>Loading settings…</ConnectionLoading>}
    <ConnectionFooter><ConnectionGuide href={GUIDE} /></ConnectionFooter>
  </div>;
}

export default definePluginApp(app => {
  app.slots.pendingInteraction({ id: photoViewRenderer, component: PhotoViewForm });
  app.slots.settingsSection({ id: 'photos-connections', component: PhotosSettings });
  app.slots.navPanel({ id: 'journal', path: 'journal', title: 'Journal', icon: 'BookImage', component: JournalPanel });
});

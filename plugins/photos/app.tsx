import { useEffect, useRef, useState } from 'react';
import { definePluginApp, useRpc } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import type { rpcContract } from './contract.ts';
import { ConnectionAccount, ConnectionAccounts, ConnectionAlert, ConnectionButton, ConnectionDisclosure, ConnectionEmpty, ConnectionFooter, ConnectionGuide, ConnectionHeading, ConnectionSetup } from './connection-ui.tsx';
import './connection-ui.css';
import './app.css';
import { JournalPanel } from './journal.tsx';

const GUIDE = 'https://github.com/mattwynne/pa-bb/blob/main/plugins/photos/README.md';
const HTTP = '/api/v1/plugins/photos/http';
type Group = { handle: string; did: string | null };
type Status = z.infer<typeof rpcContract.status.output>;
type Entry = { name: string; directory: boolean; size: number | null };
type BrowseView = { listing: string; entries: Entry[]; total: number; path: string[] };

async function submit(path: string, value: object): Promise<Status> {
  const response = await fetch(`${HTTP}/${path}`, {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
  });
  const reply = await response.json();
  if (!reply.ok) throw new Error(reply.error);
  return reply.status;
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
        <ConnectionGuide href="/plugins/icloud?configure=icloud">Open iCloud settings ↗</ConnectionGuide>
        <ConnectionButton disabled={busy} onClick={() => void act(refresh)}>Refresh connection</ConnectionButton>
      </div>
    </ConnectionSetup> : <>
      {!view && <ConnectionAccounts><ConnectionAccount initial="A" label="iCloud connection" status="Sign-in available" /></ConnectionAccounts>}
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

function Grain({ endpoint, account, setStatus }: {
  endpoint: string | null; account: Status['grainSignIn']; setStatus(value: Status): void;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState(endpoint ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [verified, setVerified] = useState(false);
  const [signIn, setSignIn] = useState(account);
  useEffect(() => { setSignIn(account); }, [account]);

  useEffect(() => {
    if (!endpoint) return;
    let current = true;
    function refresh() {
      void rpc.call('grainSignIn', null).then(value => { if (current) setSignIn(value); }).catch(() => {});
    }
    const timer = window.setInterval(refresh, signIn.state === 'signing_in' ? 1200 : 20_000);
    window.addEventListener('focus', refresh);
    return () => { current = false; window.clearInterval(timer); window.removeEventListener('focus', refresh); };
  }, [endpoint, rpc, signIn.state]);

  async function act(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Try the request again.'); }
    finally { setBusy(false); }
  }

  function beginSignIn() {
    if (busy) return;
    const tab = window.open('', '_blank');
    if (!tab) { setError('Allow pop-ups for BB, then choose Sign in to Grain again.'); return; }
    tab.opener = null;
    tab.document.title = 'Opening Grain sign-in';
    tab.document.body.textContent = 'Opening Grain sign-in…';
    void act(async () => {
      try {
        const response = await fetch(`${HTTP}/grain-start`, {
          method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: '{}',
        });
        const result = await response.json();
        if (!result.ok) throw new Error(result.error);
        tab.location.replace(result.authorizationUrl);
        setSignIn({ state: 'signing_in' });
      } catch (cause) {
        tab.close();
        throw cause;
      }
    });
  }

  const pending = signIn.state === 'signing_in';
  const signedIn = signIn.state === 'signed_in';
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
        <label>MCP endpoint<input type="url" placeholder="https://photos.example.com/mcp" value={url} onChange={event => setUrl(event.target.value)} maxLength={2048} required /></label>
        <div className="pa-photos__actions"><ConnectionButton type="submit" tone="primary" disabled={busy}>Save endpoint</ConnectionButton>
          {endpoint && <ConnectionButton disabled={busy} onClick={() => { setEditing(false); setError(''); }}>Cancel</ConnectionButton>}</div>
      </form>
    </ConnectionSetup> : <>
      {signedIn ? <ConnectionAccounts><ConnectionAccount initial={signIn.handle[0].toUpperCase()} label={signIn.handle}
        status="Signed in" action={<ConnectionButton disabled={busy} onClick={() => void act(async () => {
          setStatus(await submit('grain-sign-out', {})); setVerified(false);
        })}>Sign out</ConnectionButton>} /></ConnectionAccounts> : <>
        {pending && <p role="status" className="pa-photos__status">Finish signing in in the Grain tab.</p>}
        {signIn.state === 'error' && !error && <ConnectionAlert>Grain sign-in didn’t finish. Try again.</ConnectionAlert>}
        {signIn.state === 'expired' && <p role="status" className="pa-photos__status">Your Grain session expired.</p>}
        {signIn.state === 'signed_out' && <ConnectionEmpty>Sign in to share galleries privately from Journal.</ConnectionEmpty>}
      </>}
      <ConnectionDisclosure summary="Manage Grain connection">
        <p className="pa-photos__status">{new URL(endpoint).host}</p>
        <div className="pa-photos__actions">
          {pending && <ConnectionButton disabled={busy} onClick={beginSignIn}>Restart sign-in</ConnectionButton>}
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

function SharingGroup({ group, setStatus }: { group: Group | null; setStatus(value: Status): void }) {
  const [editing, setEditing] = useState(false);
  const [handle, setHandle] = useState(group?.handle ?? '');
  const [did, setDid] = useState(group?.did ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function act(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true); setError('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Try the request again.'); }
    finally { setBusy(false); }
  }

  return <section className="pa-photos__service" aria-label="Journal sharing">
    <ConnectionHeading title="Journal sharing" />
    {error && <ConnectionAlert>{error}</ConnectionAlert>}
    {editing || !group ? <ConnectionSetup title="Choose a Grain group">
      <p>Journal galleries are shared privately with one Grain group. Enter the group’s handle, and its DID if you know it.</p>
      <form className="pa-photos__form" onSubmit={event => {
        event.preventDefault();
        void act(async () => { setStatus(await submit('group-save', { handle, did: did.trim() || null })); setEditing(false); });
      }}>
        <label>Group handle<input placeholder="family.example.com" value={handle} onChange={event => setHandle(event.target.value)} maxLength={253} autoCapitalize="none" spellCheck={false} required /></label>
        <label>Group DID (optional)<input placeholder="did:plc:…" value={did} onChange={event => setDid(event.target.value)} maxLength={2048} autoCapitalize="none" spellCheck={false} /></label>
        <div className="pa-photos__actions"><ConnectionButton type="submit" tone="primary" disabled={busy}>Save group</ConnectionButton>
          {group && <ConnectionButton disabled={busy} onClick={() => { setEditing(false); setError(''); }}>Cancel</ConnectionButton>}</div>
      </form>
    </ConnectionSetup> : <>
      <ConnectionAccounts><ConnectionAccount initial={group.handle[0].toUpperCase()} label={group.handle} caption={group.did ?? undefined} status="Private group" /></ConnectionAccounts>
      <ConnectionDisclosure summary="Manage group"><div className="pa-photos__actions">
        <ConnectionButton disabled={busy} onClick={() => { setHandle(group.handle); setDid(group.did ?? ''); setError(''); setEditing(true); }}>Change group</ConnectionButton>
        <ConnectionButton disabled={busy} onClick={() => void act(async () => { setStatus(await submit('group-clear', {})); setHandle(''); setDid(''); })}>Remove group</ConnectionButton>
      </div></ConnectionDisclosure>
    </>}
  </section>;
}

function PhotosSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState(false);
  async function refresh() {
    try { setStatus(await rpc.call('status', null)); setError(false); }
    catch { setError(true); }
  }
  useEffect(() => { void refresh(); }, []);
  return <div className="pa-photos">
    {error && <ConnectionAlert>Could not read your Photos settings. <ConnectionButton onClick={() => void refresh()}>Try again</ConnectionButton></ConnectionAlert>}
    {status ? <><ApplePhotos key={status.apple} state={status.apple} refresh={refresh} />
      <Grain endpoint={status.grain} account={status.grainSignIn} setStatus={setStatus} />
      <SharingGroup group={status.group} setStatus={next => setStatus(current => current && { ...current, group: next.group })} /></>
      : !error && <ConnectionEmpty><span role="status">Loading settings…</span></ConnectionEmpty>}
    <ConnectionFooter><ConnectionGuide href={GUIDE} /></ConnectionFooter>
  </div>;
}

export default definePluginApp(app => {
  app.slots.settingsSection({ id: 'photos-connections', component: PhotosSettings });
  app.slots.navPanel({ id: 'journal', path: 'journal', title: 'Journal', icon: 'BookImage', component: JournalPanel });
});

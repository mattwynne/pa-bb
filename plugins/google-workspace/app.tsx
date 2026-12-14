import { useEffect, useState } from 'react';
import * as appSdk from '@get-bb/plugin-sdk/app';
import type { rpcContract } from './contract.js';
import { ConnectionAccount, ConnectionAccounts, ConnectionAlert, ConnectionButton, ConnectionDisclosure, ConnectionEmpty, ConnectionFooter, ConnectionGuide, ConnectionHeading, ConnectionLoading, ConnectionSetup, ConnectionStatus } from './connection-ui.js';
import './connection-ui.css';
import './app.css';

type Status = { configured: boolean; redirectUri: string | null; ready: boolean; error: string | null; accounts: { subject: string; email: string }[] };
const GUIDE = 'https://github.com/mattwynne/pa-bb/blob/main/plugins/google-workspace/README.md';

export function WorkspaceSettings() {
  const rpc = appSdk.useRpc<typeof rpcContract>();
  const [status, setStatus] = useState<Status | null>(null), [error, setError] = useState(''), [busy, setBusy] = useState(false), [copied, setCopied] = useState(false);
  async function load() {
    try { setStatus(await rpc.call('status', null)); setError(''); }
    catch { setError('Could not load Google Workspace settings. Try again.'); }
  }
  useEffect(() => { void load(); }, []);
  async function connect(subject?: string) {
    setBusy(true); setError('');
    try {
      const { url } = subject ? await rpc.call('beginReconnect', { subject }) : await rpc.call('beginConnect', null);
      window.location.assign(url);
    } catch { setError('Could not start Google sign-in. Check the OAuth client and registered callback in the setup guide.'); setBusy(false); }
  }
  async function remove(subject: string, email: string) {
    if (!window.confirm(`Remove ${email} from Workspace? This leaves your Google files, mail and other plugins unchanged.`)) return;
    setBusy(true); setError('');
    try { await rpc.call('removeAccount', { subject }); await load(); }
    catch { setError('Could not remove this Workspace account. Refresh and try again.'); }
    finally { setBusy(false); }
  }
  async function refresh() {
    setBusy(true); setError('');
    try { await rpc.call('refresh', null); await load(); }
    catch { setError('Could not refresh Workspace. Check the connection and backend setup.'); }
    finally { setBusy(false); }
  }
  async function copyCallback(text: string) {
    setBusy(true); setCopied(false); setError('');
    // BB 0.45 has no host clipboard export.
    const copy = appSdk.experimental_copyToClipboard;
    const succeeded = copy
      ? await copy({ text })
      : (await navigator.clipboard?.writeText(text).then(() => true, () => false)) ?? false;
    setCopied(succeeded);
    if (!succeeded) setError('Could not copy. Select and copy the callback URL instead.');
    setBusy(false);
  }
  const redirectUri = status?.redirectUri;
  const callback = <div className="pa-workspace__callback"><code>{redirectUri || 'Configure an HTTPS BB_APP_URL first.'}</code>
    {redirectUri && <ConnectionButton disabled={busy} aria-live="polite" onClick={() => void copyCallback(redirectUri)}>{copied ? 'Copied' : 'Copy'}</ConnectionButton>}</div>;
  const setup = <ConnectionSetup title="Use your existing Google Cloud app">
        <ol>
          <li>Enable the Drive, Docs, Sheets, Calendar and Gmail APIs in your Google Cloud project.</li>
          <li>Add this authorized redirect URI to your existing Web OAuth client:{callback}</li>
          <li>Save your Web OAuth client ID and secret in Configuration above.</li>
          <li>Install <code>uv</code> on the BB server with <code>uvx</code> on the service’s PATH. Workspace starts its pinned backend automatically.</li>
        </ol>
        <p>Then connect an account and approve the requested permissions, including Gmail. No separate MCP login or per-action approval prompts.</p>
        <ConnectionGuide href={GUIDE}>Step-by-step setup guide</ConnectionGuide>
      </ConnectionSetup>;
  return <section className="pa-workspace" aria-label="Google Workspace connections" aria-busy={busy}>
    {status && <ConnectionHeading title={status.accounts.length ? 'Connected accounts' : 'Get started'}
      action={<ConnectionButton tone="primary" disabled={busy || !status.configured} onClick={() => void connect()}>{status.accounts.length ? '+ Add account' : 'Connect account'}</ConnectionButton>} />}
    {error && <ConnectionAlert>{error}{!status && <ConnectionButton onClick={() => void load()}>Try again</ConnectionButton>}</ConnectionAlert>}
    {status?.error && <ConnectionAlert>{status.error}</ConnectionAlert>}
    {status && !status.configured && <ConnectionAlert severity="warning">{redirectUri
      ? 'Save the Web OAuth client in Configuration to connect or reconnect.'
      : 'The callback address is unavailable. Configure an HTTPS BB_APP_URL to connect or reconnect.'}</ConnectionAlert>}
    {!status ? !error && <ConnectionLoading>Loading connections…</ConnectionLoading>
      : status.accounts.length ? <>
        <ConnectionAccounts>{status.accounts.map(account => <ConnectionAccount key={account.subject} initial={account.email[0]?.toUpperCase() || 'G'} label={account.email}
          status="Connected" caption="Drive, Docs, Sheets, Calendar and Gmail" action={<>
            <ConnectionButton disabled={busy || !status.configured} aria-label={`Reconnect ${account.email}`} onClick={() => void connect(account.subject)}>Reconnect</ConnectionButton>
            <ConnectionButton disabled={busy} aria-label={`Remove ${account.email}`} onClick={() => void remove(account.subject, account.email)}>Remove</ConnectionButton>
          </>} />)}</ConnectionAccounts>
        <div className="pa-workspace__status" role="status"><ConnectionStatus tone={busy ? 'muted' : status.ready ? 'success' : 'warning'}>
          {busy ? 'Working…' : status.ready ? 'Workspace tools available.' : 'Workspace tools unavailable. Choose Refresh to check again.'}
        </ConnectionStatus></div>
        {!status.configured && <ConnectionDisclosure summary="Google Cloud setup">{setup}</ConnectionDisclosure>}
      </> : !status.configured ? setup : <ConnectionSetup title="Connect your first account">
        <ConnectionEmpty>No accounts connected.</ConnectionEmpty><p>Confirm this callback is registered on your Web OAuth client, then choose Connect account.</p>{callback}
        <p>Google will ask for access to all five services, including Gmail.</p></ConnectionSetup>}
    <ConnectionFooter>
      {status?.accounts.length ? <ConnectionButton disabled={busy} onClick={() => void refresh()}>{busy ? 'Refreshing…' : 'Refresh'}</ConnectionButton> : null}
      <ConnectionGuide href={GUIDE} />
    </ConnectionFooter>
  </section>;
}
export default appSdk.definePluginApp(app => { app.slots.settingsSection({ id: 'workspace-connections', component: WorkspaceSettings }); });

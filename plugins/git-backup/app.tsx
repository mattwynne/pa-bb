import { definePluginApp, experimental_copyToClipboard, useRpc, useSdk } from '@get-bb/plugin-sdk/app';
import { useEffect, useState } from 'react';
import type { z } from 'zod';
import type { rpcContract } from './contract.js';
import { Alert, AlertDescription } from './components/ui/alert.js';
import { Button } from './components/ui/button.js';
import { Input } from './components/ui/input.js';
import { Textarea } from './components/ui/textarea.js';
import './app.css';

type State = z.infer<typeof rpcContract.status.output>;
type Vaults = z.infer<typeof rpcContract.vaults.output>;
type Draft = { id: string; publicKey?: string; login?: string };
type Preview = z.infer<typeof rpcContract.preview.output>;
type Directory = Awaited<ReturnType<ReturnType<typeof useSdk>['hosts']['directory']>>;

const states: Record<State[number]['state'], string> = {
  starting: 'Preparing backup', delivered: 'Delivered', pending: 'Push pending',
  conflict: 'Conflict needs review', source_unavailable: 'Source unavailable', failed: 'Backup needs attention',
};

function Settings() {
  const rpc = useRpc<typeof rpcContract>();
  const sdk = useSdk();
  const [jobs, setJobs] = useState<State | null>(null);
  const [vaults, setVaults] = useState<Vaults | null>(null);
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<'vault' | 'folder'>('vault');
  const [vaultIndex, setVaultIndex] = useState('');
  const [path, setPath] = useState('');
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [authentication, setAuthentication] = useState<'github' | 'ssh'>('github');
  const [remote, setRemote] = useState('');
  const [branch, setBranch] = useState('main');
  const [exclusions, setExclusions] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function act(action: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await action(); }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Git Backup could not complete this operation.'); }
    finally { setBusy(false); }
  }
  const refresh = async () => setJobs(await rpc.call('status', null));
  useEffect(() => {
    let disposed = false;
    const read = async () => {
      try {
        const result = await rpc.call('status', null);
        if (!disposed) setJobs(result);
      } catch { if (!disposed) setError('Backup status is unavailable. Choose Refresh to check again.'); }
    };
    void read();
    const timer = setInterval(() => void read(), 15_000);
    return () => { disposed = true; clearInterval(timer); };
  }, [rpc]);

  async function browse(next?: string) {
    const { primaryHostId } = await sdk.system.config();
    if (!primaryHostId) throw new Error('The BB host folder browser is unavailable. Enter the host path directly.');
    setDirectory(await sdk.hosts.directory({ hostId: primaryHostId, ...(next ? { path: next } : {}) }));
  }
  function reset() {
    setAdding(false);
    setDraft(null);
    setPreview(null);
    setDirectory(null);
  }
  const selected = vaultIndex === '' ? undefined : vaults?.vaults[Number(vaultIndex)];
  return <section className="pa-git-backup" aria-label="Git backups" aria-busy={busy}>
    {error && <Alert variant="destructive"><AlertDescription>{error}</AlertDescription></Alert>}
    <div className="pa-git-backup-actions">
      {!adding && <Button type="button" disabled={busy} onClick={() => void act(async () => {
        setAdding(true);
        setVaults(await rpc.call('vaults', null));
      })}>Add backup</Button>}
      <Button type="button" variant="outline" disabled={busy} onClick={() => void act(refresh)}>Refresh</Button>
    </div>
    {!jobs ? <p role="status">Checking backups…</p> : jobs.length === 0 && !adding ? <p>Add a folder or connected vault to start a backup.</p> : null}
    {jobs && jobs.length > 0 && <ul className="pa-git-backup-jobs">{jobs.map(job => <li key={job.id}>
      <strong>{job.label}</strong>
      <div>{job.paused ? 'Paused' : states[job.state]}</div>
      <div className="pa-git-backup-meta">{job.destination.remote} · {job.destination.branch}</div>
      <div className="pa-git-backup-meta">Local commit {job.localCommit?.slice(0, 12) ?? 'pending'} · Last push {job.lastPushed ? new Date(job.lastPushed).toLocaleString() : 'pending'}</div>
      <div className="pa-git-backup-actions">
        <Button type="button" variant="outline" disabled={busy || job.paused || job.state === 'conflict'} onClick={() => void act(async () => { await rpc.call('run', { id: job.id }); await refresh(); })}>Back up now</Button>
        <Button type="button" variant="outline" disabled={busy} onClick={() => void act(async () => { await rpc.call('pause', { id: job.id, paused: !job.paused }); await refresh(); })}>{job.paused ? 'Resume' : 'Pause'}</Button>
      </div>
    </li>)}</ul>}
    {adding && <div className="pa-git-backup-form">
      {!draft && <>
        <label>Backup source<select value={kind} onChange={e => setKind(e.target.value as 'vault' | 'folder')}>
          <option value="vault">Connected vault</option>
          <option value="folder">Local folder</option>
        </select></label>
        {kind === 'vault' ? <>
          <label>Connected vault<select value={vaultIndex} onChange={e => setVaultIndex(e.target.value)}>
            <option value="">Choose a vault</option>
            {vaults?.vaults.map((vault, index, list) => <option key={JSON.stringify([vault.id, vault.root])} value={index}>{vault.name}
              {list.filter(other => other.name === vault.name).length > 1 ? ' · ' + (vault.root || vault.id) : ''}</option>)}
          </select></label>
          {!vaults?.vaults.length && <p>Connect a vault in Obsidian settings or choose a local folder.</p>}
        </> : <>
          <label>Folder on the BB host<Input value={path} onChange={e => setPath(e.target.value)} placeholder="/path/to/folder" /></label>
          <Button type="button" variant="outline" disabled={busy} onClick={() => void act(() => browse(path || undefined))}>Browse folders</Button>
          {directory && <div className="pa-git-backup-directory">
            <p>{directory.directory}</p>
            <div className="pa-git-backup-actions">
              <Button type="button" variant="outline" onClick={() => { setPath(directory.directory); setDirectory(null); }}>Use this folder</Button>
              {directory.parent && <Button type="button" variant="outline" disabled={busy} onClick={() => void act(() => browse(directory.parent!))}>Parent folder</Button>}
            </div>
            <ul>{directory.entries.filter(entry => entry.kind === 'directory').map(entry => <li key={entry.path}>
              <Button type="button" variant="ghost" className="h-auto min-h-9 max-w-full whitespace-normal text-start" disabled={busy} onClick={() => void act(() => browse(entry.path))}>{entry.name}</Button>
            </li>)}</ul>
          </div>}
        </>}
        <label>Git authentication<select value={authentication} onChange={e => {
          setAuthentication(e.target.value === 'ssh' ? 'ssh' : 'github'); setRemote('');
        }}>
          <option value="github">GitHub CLI login on the BB server</option>
          <option value="ssh">SSH deploy key</option>
        </select></label>
        <label>{authentication === 'github' ? 'Private GitHub repository' : 'Private Git remote'}
          <Input value={remote} onChange={e => setRemote(e.target.value)} placeholder={authentication === 'github' ? 'owner/repository' : 'git@example.com:owner/repository.git'} />
        </label>
        <label>Branch<Input value={branch} onChange={e => setBranch(e.target.value)} /></label>
        <label>Exclude paths or globs, one per line<Textarea rows={3} value={exclusions} onChange={e => setExclusions(e.target.value)} /></label>
        <Button type="button" disabled={busy || !(kind === 'vault' ? selected : path) || !remote || !branch} onClick={() => void act(async () => {
          if (kind === 'vault' && !selected) return;
          const source = kind === 'vault'
            ? { kind, vaultId: selected!.id, root: selected!.root } as const
            : { kind, path } as const;
          const rules = exclusions.split('\n').map(line => line.trim()).filter(Boolean);
          if (authentication === 'github') {
            const { id, login, preview } = await rpc.call('prepareGitHub', { source, repository: remote, branch, exclusions: rules });
            setDraft({ id, login });
            setPreview(preview);
          } else {
            setDraft(await rpc.call('createKey', { source, destination: { remote, branch }, exclusions: rules }));
          }
        })}>{authentication === 'github' ? 'Preview first snapshot' : 'Generate deploy key'}</Button>
      </>}
      {draft?.publicKey && !preview && <>
        <p>Add this public key to the private repository as a write-enabled deploy key. The BB host needs a trusted SSH host key for the remote.</p>
        <label>Public deploy key<Textarea readOnly rows={3} value={draft.publicKey} /></label>
        <div className="pa-git-backup-actions">
          <Button type="button" variant="outline" disabled={busy} onClick={() => void act(async () => {
            if (!await experimental_copyToClipboard({ text: draft.publicKey! })) {
              throw new Error('Could not copy. Select and copy the public deploy key instead.');
            }
          })}>Copy public key</Button>
          <Button type="button" disabled={busy} onClick={() => void act(async () => setPreview(await rpc.call('preview', { id: draft.id })))}>Preview first snapshot</Button>
        </div>
      </>}
      {draft && preview && <>
        {draft.login && <p>GitHub account {draft.login}</p>}
        <p>{preview.destination.remote} · {preview.destination.branch}</p>
        {preview.changes
          ? <p>{preview.changes.added.length} added · {preview.changes.modified.length} updated · {preview.changes.retained} kept from the branch</p>
          : <p>{preview.includedPaths.length} {preview.includedPaths.length === 1 ? 'file' : 'files'} will be copied to this Git branch.</p>}
        {preview.exclusions.length > 0 && <p>Exclusions: {preview.exclusions.join(', ')}</p>}
        {preview.changes ? <>
          <details><summary>New files</summary><ul>{preview.changes.added.map(file => <li key={file}>{file}</li>)}</ul></details>
          <details><summary>Updated files</summary><ul>{preview.changes.modified.map(file => <li key={file}>{file}</li>)}</ul></details>
        </> : <details><summary>Included files</summary><ul>{preview.includedPaths.map(file => <li key={file}>{file}</li>)}</ul></details>}
        <div className="pa-git-backup-actions">
          <Button type="button" disabled={busy} onClick={() => void act(async () => {
            await rpc.call('enable', { id: draft.id, previewId: preview.id });
            reset();
            await refresh();
          })}>Enable backup</Button>
          <Button type="button" variant="outline" disabled={busy} onClick={() => {
            if (draft.login) { setDraft(null); setPreview(null); }
            else setPreview(null);
          }}>Review again</Button>
        </div>
      </>}
      <Button type="button" variant="ghost" disabled={busy} onClick={reset}>Cancel setup</Button>
    </div>}
  </section>;
}

export default definePluginApp(app => {
  app.slots.settingsSection({ id: 'git-backup-settings', component: Settings });
});

import React, { useEffect, useState } from 'react';
import { experimental_ProviderModelPicker as ProviderModelPicker, useRpc } from '@get-bb/plugin-sdk/app';
import type { ReviewModel, reviewModelRpc } from './review-model-contract.ts';
import { Alert } from './components/ui/alert.tsx';
import { Button } from './components/ui/button.tsx';
import { DelayedLoading } from './components/ui/delayed-loading.tsx';

export function ReviewModelSettings() {
  const rpc = useRpc<typeof reviewModelRpc>();
  const [saved, setSaved] = useState<ReviewModel>();
  const [draft, setDraft] = useState<ReviewModel>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const changed = draft && saved && (draft.providerId !== saved.providerId || draft.model !== saved.model ||
    draft.reasoningLevel !== saved.reasoningLevel || (draft.serviceTier ?? 'default') !== (saved.serviceTier ?? 'default'));

  async function load() {
    setBusy(true);
    setError('');
    try {
      const value = await rpc.call('reviewModelRead', null);
      setSaved(value);
      setDraft(value);
    } catch {
      setError('Could not load the review model. Try again.');
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => { void load(); }, [rpc]);

  async function save() {
    if (!draft || !changed || busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const value = await rpc.call('reviewModelSave', draft);
      setSaved(value);
      setDraft(value);
      setNotice('Review model saved.');
    } catch {
      setSaved(undefined);
      setDraft(undefined);
      setError('Could not confirm the review model. Reload the setting before saving again.');
    } finally {
      setBusy(false);
    }
  }

  return <div className="inbox-review-model">
    {draft && saved ? <div className="inbox-review-model__controls">
      <ProviderModelPicker value={draft} onChange={setDraft} disabled={busy} />
      <Button type="button" size="sm" disabled={busy || !changed} onClick={() => void save()}>
        {busy ? 'Saving…' : 'Save model'}
      </Button>
    </div> : busy ? <p role="status"><DelayedLoading>Loading review model…</DelayedLoading></p> :
      <Button type="button" variant="outline" size="sm" onClick={() => void load()}>Reload setting</Button>}
    {error && <Alert variant="destructive">{error}</Alert>}
    {notice && <p role="status">{notice}</p>}
  </div>;
}

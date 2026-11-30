import React, { useEffect, useRef, useState } from 'react';
import type { PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import type { z } from 'zod';
import { bioReview, bioText } from './person-contract.ts';

type Draft = z.infer<typeof bioReview>;

export function BioForm({ draft, onSave, onCancel }: {
  draft: Draft; onSave: (text: string) => Promise<void>; onCancel: () => void;
}) {
  const [text, setText] = useState(draft.text);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { editor.current?.focus(); }, []);
  const approved = bioText.safeParse(text).data;

  return <form className="gtd-person-form gtd-bio-form" onSubmit={async event => {
    event.preventDefault();
    if (!approved || saving) return;
    setSaving(true); setError(false);
    try { await onSave(approved); }
    catch { setError(true); }
    finally { setSaving(false); }
  }}>
    <label>Bio draft<textarea ref={editor} value={text} maxLength={600} rows={4} disabled={saving}
      onChange={event => setText(event.target.value)} /></label>
    <div>Sources<ul>{draft.sources.map((source, index) => <li key={index}>
      <a href={source.url} target="_blank" rel="noreferrer">{source.title} · {new URL(source.url).hostname}</a>
    </li>)}</ul></div>
    <div className="gtd-bio-actions">
      <button type="submit" disabled={saving || !approved}>{saving ? 'Saving…' : 'Save bio'}</button>
      <button type="button" disabled={saving} onClick={onCancel}>Cancel</button>
    </div>
    {error && <p role="alert">Could not confirm submission. Check the People note before trying again.</p>}
  </form>;
}

export function BioInteraction({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const draft = bioReview.safeParse(interaction.payload).data;
  if (!draft) return <div><p role="alert">Could not open the bio draft.</p><button type="button" onClick={() => void cancel()}>Close</button></div>;
  return <BioForm key={interaction.id} draft={draft} onSave={submit} onCancel={() => void cancel()} />;
}
